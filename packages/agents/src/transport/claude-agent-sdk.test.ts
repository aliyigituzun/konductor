import { describe, expect, test } from "bun:test";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAgentSdkDriver, type ClaudeQueryFn } from "./claude-agent-sdk.js";
import { EventQueue } from "./types.js";
import { FakeLauncher, collectUntil, testSpec } from "./test-helpers.js";

const adapter = { kind: "claude_agent_sdk" as const, argv: [], takeover_args: ["--resume", "{{session_id}}"], options: {} };

/** Fake `query()`: the test pushes SDK messages; user turns are recorded. */
function fakeQuery() {
  const out = new EventQueue<SDKMessage>();
  const prompts: SDKUserMessage[] = [];
  const state = { options: null as Options | null, interrupts: 0, closed: false, fail: null as Error | null };
  const fn: ClaudeQueryFn = ({ prompt, options }) => {
    state.options = options;
    void (async () => {
      for await (const message of prompt) prompts.push(message);
    })();
    const iterator = async function* () {
      for await (const message of out) {
        if (state.fail) throw state.fail;
        yield message;
      }
      if (state.fail) throw state.fail;
    };
    return Object.assign(iterator(), {
      interrupt: async () => {
        state.interrupts += 1;
      },
      close: () => {
        state.closed = true;
        out.close();
      },
    });
  };
  return { fn, out, prompts, state };
}

const base = { uuid: "00000000-0000-0000-0000-000000000000" as const, session_id: "sess-1" };

function assistant(id: string, content: unknown[], parent: string | null = null): SDKMessage {
  return {
    ...base,
    type: "assistant",
    parent_tool_use_id: parent,
    message: { id, type: "message", role: "assistant", model: "claude-opus-5", content, stop_reason: null, usage: {} },
  } as unknown as SDKMessage;
}

function result(modelUsage: Record<string, unknown>, total: number, subtype = "success"): SDKMessage {
  return {
    ...base,
    type: "result",
    subtype,
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: subtype !== "success",
    num_turns: 1,
    result: "done",
    stop_reason: "end_turn",
    total_cost_usd: total,
    usage: {},
    modelUsage,
    permission_denials: [],
    errors: subtype === "success" ? undefined : ["max turns"],
  } as unknown as SDKMessage;
}

const usage = (input: number, output: number, read: number, write: number, cost: number) => ({
  "claude-opus-5": {
    inputTokens: input,
    outputTokens: output,
    cacheReadInputTokens: read,
    cacheCreationInputTokens: write,
    webSearchRequests: 0,
    costUSD: cost,
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
});

describe("ClaudeAgentSdkDriver", () => {
  test("maps SDK messages, permissions, and usage deltas", async () => {
    const fake = fakeQuery();
    const launcher = new FakeLauncher("/repo");
    const session = await new ClaudeAgentSdkDriver({ query: fake.fn }).start(
      testSpec(launcher, adapter, {
        initial_prompt: "Fix it",
        model: "claude-opus-5",
        system_prompt_append: "Brief",
        mcp_servers: { konductor: { type: "http", url: "http://h/mcp", headers: { Authorization: "Bearer x" } } },
      }),
    );
    const options = fake.state.options!;
    expect(options.cwd).toBe("/repo");
    expect(options.model).toBe("claude-opus-5");
    expect(options.permissionMode).toBe("default");
    expect(options.includePartialMessages).toBe(true);
    expect(options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "Brief" });
    expect(options.mcpServers).toEqual({ konductor: { type: "http", url: "http://h/mcp", headers: { Authorization: "Bearer x" } } });
    expect(options.sessionId).toBe(session.harnessSessionId!);
    expect(options.resume).toBeUndefined();
    expect(typeof options.spawnClaudeCodeProcess).toBe("function");
    expect(options.pathToClaudeCodeExecutable).toBeUndefined();

    const events = session.events();
    const head = await collectUntil(events, (e) => e.type === "message.user");
    expect(head[0]).toMatchObject({ type: "run.started", kind: "launch", harness_session_id: session.harnessSessionId });
    await Bun.sleep(1);
    expect(fake.prompts[0]).toMatchObject({ type: "user", message: { role: "user", content: "Fix it" } });

    fake.out.push({ ...base, type: "system", subtype: "init", model: "claude-opus-5" } as unknown as SDKMessage);
    fake.out.push({ ...base, type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_1" } } } as unknown as SDKMessage);
    fake.out.push({ ...base, type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Rea" } } } as unknown as SDKMessage);
    fake.out.push(assistant("msg_1", [{ type: "thinking", thinking: "plan" }]));
    fake.out.push(assistant("msg_1", [{ type: "text", text: "Reading." }]));
    fake.out.push(assistant("msg_1", [{ type: "tool_use", id: "toolu_1", name: "Edit", input: { file_path: "/repo/a.ts", old_string: "a", new_string: "b" } }]));

    const mid = await collectUntil(events, (e) => e.type === "tool.started");
    expect(mid.map((e) => e.type)).toEqual(["message.delta", "thinking", "message.assistant", "tool.started"]);
    expect(mid[0]).toMatchObject({ message_id: "msg_1", text: "Rea" });
    expect(mid[3]).toMatchObject({ tool_call_id: "toolu_1", name: "Edit", paths: ["/repo/a.ts"] });

    // canUseTool → permission.requested → respondPermission → PermissionResult.
    const ac = new AbortController();
    const decision = options.canUseTool!(
      "Edit",
      { file_path: "/repo/a.ts" },
      { signal: ac.signal, toolUseID: "toolu_1", requestId: "req_1", suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] },
    );
    const ask = await collectUntil(events, (e) => e.type === "permission.requested");
    expect(ask[0]).toMatchObject({
      request_id: "req_1",
      tool_name: "Edit",
      summary: "Edit: /repo/a.ts",
      options: [{ id: "allow" }, { id: "allow_always" }, { id: "deny" }],
    });
    await session.respondPermission("req_1", "allow", "allow_always");
    expect(await decision).toMatchObject({
      behavior: "allow",
      updatedInput: { file_path: "/repo/a.ts" },
      updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
    });

    fake.out.push({
      ...base,
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "ok" }] }] },
    } as unknown as SDKMessage);
    fake.out.push(result(usage(100, 50, 1000, 200, 0.5), 0.5));
    const turn1 = await collectUntil(events, (e) => e.type === "turn.completed");
    expect(turn1.map((e) => e.type)).toEqual(["permission.resolved", "tool.completed", "usage", "turn.completed"]);
    expect(turn1[1]).toMatchObject({ tool_call_id: "toolu_1", name: "Edit", ok: true, output: "ok" });
    expect(turn1[2]).toMatchObject({
      usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 1000, cache_write_tokens: 200, cost_usd: 0.5 },
      model: "claude-opus-5",
    });

    // Second turn: running totals → deltas.
    await session.send("More", "ali");
    fake.out.push(result(usage(130, 80, 1500, 200, 0.75), 0.75));
    const turn2 = await collectUntil(events, (e) => e.type === "turn.completed");
    expect(turn2[0]).toMatchObject({ type: "message.user", text: "More", author: "ali" });
    expect(turn2[1]).toMatchObject({
      usage: { input_tokens: 30, output_tokens: 30, cache_read_tokens: 500, cache_write_tokens: 0, cost_usd: 0.25 },
    });

    await session.interrupt();
    expect(fake.state.interrupts).toBe(1);

    fake.out.close();
    const end = await collectUntil(events, (e) => e.type === "run.ended");
    expect(end.at(-1)).toMatchObject({ outcome: "succeeded" });
  });

  test("resume keeps the harness id and subtracts the restored usage baseline", async () => {
    const fake = fakeQuery();
    const session = await new ClaudeAgentSdkDriver({ query: fake.fn }).start(
      testSpec(new FakeLauncher("/repo"), adapter, {
        resume_harness_session_id: "old-session",
        permission_mode: "bypass",
        usage_baseline: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 1000, cache_write_tokens: 200, cost_usd: 0.5 },
      }),
    );
    const options = fake.state.options!;
    expect(options.resume).toBe("old-session");
    expect(options.forkSession).toBeUndefined();
    expect(options.sessionId).toBeUndefined();
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    expect(options.canUseTool).toBeUndefined();
    expect(session.harnessSessionId).toBe("old-session");

    fake.out.push(result(usage(110, 60, 1100, 200, 0.6), 0.6));
    const events = await collectUntil(session.events(), (e) => e.type === "turn.completed");
    expect(events[0]).toMatchObject({ type: "run.started", kind: "resume", harness_session_id: "old-session" });
    expect(events[1]).toMatchObject({ usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 100, cache_write_tokens: 0 } });
    expect((events[1] as { usage: { cost_usd: number } }).usage.cost_usd).toBeCloseTo(0.1);
  });

  test("fork passes forkSession with a fresh session id", async () => {
    const fake = fakeQuery();
    const session = await new ClaudeAgentSdkDriver({ query: fake.fn }).start(
      testSpec(new FakeLauncher("/repo"), adapter, { resume_harness_session_id: "parent", fork: true }),
    );
    const options = fake.state.options!;
    expect(options.resume).toBe("parent");
    expect(options.forkSession).toBe(true);
    expect(options.sessionId).toBe(session.harnessSessionId!);
    expect(session.harnessSessionId).not.toBe("parent");
    const first = await collectUntil(session.events(), (e) => e.type === "run.started");
    expect(first[0]).toMatchObject({ kind: "fork" });
  });

  test("spawnClaudeCodeProcess routes the CLI through the launcher", async () => {
    const fake = fakeQuery();
    const launcher = new FakeLauncher("/env/work");
    await new ClaudeAgentSdkDriver({ query: fake.fn }).start(testSpec(launcher, adapter));
    const spawned = fake.state.options!.spawnClaudeCodeProcess!({
      command: "claude",
      args: ["--output-format", "stream-json"],
      cwd: "/env/work",
      env: { A: "1", B: undefined },
      signal: new AbortController().signal,
    });
    expect(launcher.processes[0]!.argv).toEqual(["claude", "--output-format", "stream-json"]);
    const exits: Array<number | null> = [];
    spawned.on("exit", (code) => exits.push(code));
    launcher.processes[0]!.exit(0);
    await Bun.sleep(1);
    expect(exits).toEqual([0]);
    expect(spawned.exitCode).toBe(0);
  });

  test("an SDK failure ends the run as failed; stop is idempotent", async () => {
    const fake = fakeQuery();
    const session = await new ClaudeAgentSdkDriver({ query: fake.fn }).start(testSpec(new FakeLauncher("/repo"), adapter));
    const pending = session.events();
    fake.state.fail = new Error("Claude Code process exited with code 1");
    fake.out.push(result({}, 0));
    const events = await collectUntil(pending, (e) => e.type === "run.ended");
    expect(events.at(-2)).toMatchObject({ type: "error", fatal: true });
    expect(events.at(-1)).toMatchObject({ outcome: "failed" });

    const other = fakeQuery();
    const s2 = await new ClaudeAgentSdkDriver({ query: other.fn }).start(testSpec(new FakeLauncher("/repo"), adapter));
    await s2.stop();
    await s2.stop();
    const ended = await collectUntil(s2.events(), (e) => e.type === "run.ended");
    expect(ended.filter((e) => e.type === "run.ended")).toEqual([{ type: "run.ended", outcome: "stopped", exit_code: null, error: null }]);
    expect(other.state.closed).toBe(true);
  });
});
