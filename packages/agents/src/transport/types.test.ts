import { describe, expect, test } from "bun:test";
import type { AgentTransportDriver } from "./types.js";
import {
  EventQueue,
  StatusTracker,
  derivedStatus,
  extractPaths,
  selectTransport,
  takeoverArgv,
  transportCandidates,
} from "./types.js";
import { FakeLauncher, testManifest } from "./test-helpers.js";
import { builtinAdapters } from "../adapters/builtin.js";
import { paneArgvFor, tmuxArgvFor } from "./tmux-driver.js";

describe("EventQueue", () => {
  test("delivers pushed items in order and ends after close", async () => {
    const queue = new EventQueue<number>();
    queue.push(1);
    const pending = queue.next();
    queue.push(2);
    queue.close();
    queue.push(3);
    const seen: number[] = [];
    for await (const value of queue) seen.push(value);
    expect((await pending).value).toBe(1);
    expect(seen).toEqual([2]);
  });

  test("a waiting consumer is released by close", async () => {
    const queue = new EventQueue<string>();
    const next = queue.next();
    queue.close();
    expect((await next).done).toBe(true);
  });
});

describe("derivedStatus", () => {
  test("follows the spec table", () => {
    expect(derivedStatus({ type: "run.started", kind: "launch", transport: "acp", harness_session_id: null })).toBe("starting");
    expect(derivedStatus({ type: "message.delta", message_id: "m", text: "x" })).toBe("working");
    expect(derivedStatus({ type: "tool.started", tool_call_id: "t", name: "Bash", paths: [] })).toBe("working");
    expect(derivedStatus({ type: "turn.completed", stop_reason: null })).toBe("idle");
    expect(
      derivedStatus({ type: "permission.requested", request_id: "r", tool_name: null, summary: "s", options: [] }),
    ).toBe("blocked");
    expect(derivedStatus({ type: "run.ended", outcome: "succeeded", exit_code: 0, error: null })).toBe("done");
    expect(derivedStatus({ type: "run.ended", outcome: "failed", exit_code: 1, error: "x" })).toBe("dead");
    expect(derivedStatus({ type: "usage", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null }, model: null })).toBeNull();
  });

  test("StatusTracker stays blocked until every permission resolves", () => {
    const tracker = new StatusTracker();
    tracker.apply({ type: "permission.requested", request_id: "a", tool_name: null, summary: "", options: [] });
    expect(tracker.apply({ type: "tool.started", tool_call_id: "t", name: "x", paths: [] })).toBe("blocked");
    expect(
      tracker.apply({ type: "permission.resolved", request_id: "a", decision: "allow", option_id: null, by: null }),
    ).toBe("working");
    expect(tracker.apply({ type: "turn.completed", stop_reason: null })).toBe("idle");
  });
});

describe("extractPaths", () => {
  test("finds common path keys", () => {
    expect(extractPaths({ file_path: "/a.ts" })).toEqual(["/a.ts"]);
    expect(extractPaths({ notebook_path: "n.ipynb", path: "dir" }).sort()).toEqual(["dir", "n.ipynb"]);
    expect(extractPaths({ edits: [{ file_path: "x.ts" }] })).toEqual(["x.ts"]);
    expect(extractPaths({ command: "ls" })).toEqual([]);
    expect(extractPaths(null)).toEqual([]);
  });
});

describe("transport selection", () => {
  const manifest = testManifest({
    transports: [
      { kind: "acp", argv: ["--acp"] },
      { kind: "claude_agent_sdk" },
    ],
  });
  const fake = (kind: AgentTransportDriver["kind"], available: boolean): AgentTransportDriver => ({
    kind,
    capabilities: {
      resume: true,
      native_fork: false,
      interrupt: true,
      permission_prompts: true,
      usage_events: true,
      tool_events: true,
      takeover: true,
    },
    available: async () => available,
    start: async () => {
      throw new Error("unused");
    },
  });

  test("candidates honour a pin and end with tmux", () => {
    expect(transportCandidates(manifest).map((c) => c.kind)).toEqual(["acp", "claude_agent_sdk", "tmux"]);
    expect(transportCandidates(manifest, "claude_agent_sdk").map((c) => c.kind)).toEqual(["claude_agent_sdk", "tmux"]);
    expect(transportCandidates(manifest, "tmux").map((c) => c.kind)).toEqual(["tmux"]);
  });

  test("first available structured transport wins, else tmux", async () => {
    const launcher = new FakeLauncher("/repo");
    const drivers = { acp: fake("acp", false), claude_agent_sdk: fake("claude_agent_sdk", true), tmux: fake("tmux", true) };
    const chosen = await selectTransport(manifest, null, { launcher, drivers });
    expect(chosen.driver.kind).toBe("claude_agent_sdk");
    expect(chosen.adapter_transport?.kind).toBe("claude_agent_sdk");

    const fallback = await selectTransport(manifest, null, {
      launcher,
      drivers: { ...drivers, claude_agent_sdk: fake("claude_agent_sdk", false) },
    });
    expect(fallback.driver.kind).toBe("tmux");
    expect(fallback.adapter_transport).toBeNull();
  });
});

describe("takeover", () => {
  test("builds the interactive resume argv", () => {
    const claude = builtinAdapters().find((a) => a.id === "claude_code")!;
    expect(takeoverArgv(claude, claude.transports[0], "abc")).toEqual(["claude", "--resume", "abc"]);
    const codex = builtinAdapters().find((a) => a.id === "codex")!;
    expect(takeoverArgv(codex, codex.transports[0], "t1", "/opt/codex")).toEqual(["/opt/codex", "resume", "t1"]);
    expect(takeoverArgv(testManifest(), null, "x")).toBeNull();
  });

  test("built-in manifests declare their structured transports", () => {
    const kinds = Object.fromEntries(builtinAdapters().map((a) => [a.id, a.transports.map((t) => t.kind)]));
    expect(kinds.claude_code).toEqual(["claude_agent_sdk"]);
    expect(kinds.codex).toEqual(["codex_app_server"]);
    expect(kinds.gemini_cli).toEqual(["acp"]);
    expect(kinds.opencode).toEqual(["acp"]);
    expect(kinds.pi).toEqual([]);
  });

  test("tmux pane argv uses takeover for resumes and wraps non-local environments", () => {
    const claude = builtinAdapters().find((a) => a.id === "claude_code")!;
    const launcher = new FakeLauncher("/repo");
    const spec = {
      session_id: "s",
      run_id: "r",
      manifest: claude,
      adapter_transport: claude.transports[0]!,
      launcher,
      env: {},
      model: null,
      provider: null,
      initial_prompt: null,
      mcp_servers: {},
      permission_mode: "ask" as const,
      resume_harness_session_id: "h1",
    };
    expect(tmuxArgvFor(spec)).toEqual(["claude", "--resume", "h1"]);
    expect(paneArgvFor(launcher, ["claude"])).toEqual(["claude"]);
    const remote = {
      workdir: "/w",
      spawn: launcher.spawn.bind(launcher),
      takeoverCommand: (argv: string[]) => ["docker", "exec", "-it", "c1", ...argv],
    };
    expect(paneArgvFor(remote, ["claude"])).toEqual(["docker", "exec", "-it", "c1", "claude"]);
    expect(paneArgvFor({ workdir: "/w", spawn: launcher.spawn.bind(launcher) }, ["claude"])).toBeNull();
  });
});
