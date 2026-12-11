import { describe, expect, test } from "bun:test";
import { CodexAppServerDriver } from "./codex-app-server.js";
import { FakeLauncher, collectUntil, testSpec, type FakeProcess } from "./test-helpers.js";

const adapter = { kind: "codex_app_server" as const, argv: ["app-server"], takeover_args: null, options: {} };

/** A scripted `codex app-server`: answers the handshake, thread and turn calls. */
function scriptedCodex(proc: FakeProcess, threadId = "thr_1") {
  proc.onMessage((message) => {
    const { id, method } = message as { id?: number; method?: string };
    if (id === undefined || !method) return;
    switch (method) {
      case "initialize":
        proc.write({ id, result: { userAgent: "codex/1" } });
        return;
      case "thread/start":
      case "thread/resume":
      case "thread/fork":
        proc.write({ id, result: { thread: { id: threadId }, model: "gpt-5.2-codex" } });
        return;
      case "turn/start":
        proc.write({ id, result: { turn: { id: "turn_1", status: "inProgress", items: [] } } });
        return;
      case "turn/interrupt":
        proc.write({ id, result: {} });
        return;
    }
  });
}

describe("CodexAppServerDriver", () => {
  test("handshake, turn, items, usage and approval round-trip", async () => {
    const launcher = new FakeLauncher("/repo", (proc) => scriptedCodex(proc));
    const session = await new CodexAppServerDriver().start(
      testSpec(launcher, adapter, { initial_prompt: "Fix the bug", model: "gpt-5.2-codex", mcp_servers: {
        konductor: { type: "stdio", command: "konductor", args: ["mcp", "serve"], env: { A: "1" } },
      } }),
    );
    const proc = launcher.processes[0]!;
    expect(proc.argv).toEqual(["test-agent", "app-server"]);
    expect(session.harnessSessionId).toBe("thr_1");

    const methods = proc.received.map((m) => m.method);
    expect(methods.slice(0, 3)).toEqual(["initialize", "initialized", "thread/start"]);
    expect(proc.received.every((m) => !("jsonrpc" in m))).toBe(true);
    const start = proc.received.find((m) => m.method === "thread/start")!.params as Record<string, unknown>;
    expect(start).toMatchObject({ cwd: "/repo", approvalPolicy: "untrusted", sandbox: "workspace-write", model: "gpt-5.2-codex" });
    expect(start.config).toEqual({ mcp_servers: { konductor: { command: "konductor", args: ["mcp", "serve"], env: { A: "1" } } } });

    const events = session.events();
    const head = await collectUntil(events, (e) => e.type === "message.user");
    expect(head[0]).toMatchObject({ type: "run.started", kind: "launch", transport: "codex_app_server", harness_session_id: "thr_1" });
    expect(head[1]).toEqual({ type: "model.reported", model: "gpt-5.2-codex" });
    expect(head[2]).toMatchObject({ type: "message.user", text: "Fix the bug", author: "konductor" });

    proc.write({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_1" } } });
    proc.write({ method: "item/agentMessage/delta", params: { threadId: "thr_1", turnId: "turn_1", itemId: "msg_1", delta: "Look" } });
    proc.write({ method: "item/completed", params: { threadId: "thr_1", turnId: "turn_1", item: { type: "agentMessage", id: "msg_1", text: "Looking." } } });
    proc.write({ method: "item/started", params: { threadId: "thr_1", turnId: "turn_1", item: { type: "fileChange", id: "fc_1", changes: [{ path: "src/a.ts", kind: { type: "update" }, diff: "" }], status: "inProgress" } } });
    // A notification for another thread (a subagent) is ignored.
    proc.write({ method: "item/agentMessage/delta", params: { threadId: "other", turnId: "t", itemId: "x", delta: "nope" } });
    proc.write({ id: 99, method: "item/fileChange/requestApproval", params: { threadId: "thr_1", turnId: "turn_1", itemId: "fc_1", startedAtMs: 1 } });

    const mid = await collectUntil(events, (e) => e.type === "permission.requested");
    expect(mid.map((e) => e.type)).toEqual(["message.delta", "message.assistant", "tool.started", "permission.requested"]);
    expect(mid[2]).toMatchObject({ tool_call_id: "fc_1", name: "apply_patch", paths: ["src/a.ts"] });
    expect(mid[3]).toMatchObject({ request_id: "99", tool_name: "apply_patch", summary: "Edit src/a.ts" });

    await session.respondPermission("99", "allow", "acceptForSession");
    await collectUntil(events, (e) => e.type === "permission.resolved");
    await Bun.sleep(5);
    expect(proc.received.find((m) => m.id === 99)).toEqual({ id: 99, result: { decision: "acceptForSession" } });

    proc.write({ method: "item/completed", params: { threadId: "thr_1", turnId: "turn_1", item: { type: "fileChange", id: "fc_1", changes: [], status: "completed" } } });
    proc.write({ method: "item/started", params: { threadId: "thr_1", turnId: "turn_1", item: { type: "commandExecution", id: "cmd_1", command: "bun test", cwd: "/repo", status: "inProgress" } } });
    proc.write({ method: "item/completed", params: { threadId: "thr_1", turnId: "turn_1", item: { type: "commandExecution", id: "cmd_1", command: "bun test", status: "failed", exitCode: 1, aggregatedOutput: "1 fail" } } });
    proc.write({ method: "thread/tokenUsage/updated", params: { threadId: "thr_1", turnId: "turn_1", tokenUsage: { total: { totalTokens: 1500, inputTokens: 1000, cachedInputTokens: 400, cacheWriteInputTokens: 0, outputTokens: 500, reasoningOutputTokens: 100 }, last: {}, modelContextWindow: null } } });
    proc.write({ method: "thread/tokenUsage/updated", params: { threadId: "thr_1", turnId: "turn_1", tokenUsage: { total: { totalTokens: 1700, inputTokens: 1150, cachedInputTokens: 400, cacheWriteInputTokens: 0, outputTokens: 550, reasoningOutputTokens: 100 }, last: {}, modelContextWindow: null } } });
    proc.write({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_1", status: "completed", items: [], error: null } } });

    const tail = await collectUntil(events, (e) => e.type === "turn.completed");
    expect(tail.map((e) => e.type)).toEqual(["tool.completed", "tool.started", "tool.completed", "usage", "usage", "turn.completed"]);
    expect(tail[2]).toMatchObject({ name: "shell", ok: false, output: "1 fail" });
    expect(tail[3]).toMatchObject({ usage: { input_tokens: 600, cache_read_tokens: 400, output_tokens: 500 }, model: "gpt-5.2-codex" });
    expect(tail[4]).toMatchObject({ usage: { input_tokens: 150, cache_read_tokens: 0, output_tokens: 50 } });

    proc.exit(0);
    const end = await collectUntil(events, (e) => e.type === "run.ended");
    expect(end.at(-1)).toMatchObject({ type: "run.ended", outcome: "succeeded", exit_code: 0 });
  });

  test("resume uses thread/resume and interrupt targets the active turn", async () => {
    const launcher = new FakeLauncher("/repo", (proc) => scriptedCodex(proc, "thr_old"));
    const session = await new CodexAppServerDriver().start(
      testSpec(launcher, adapter, { resume_harness_session_id: "thr_old", permission_mode: "bypass" }),
    );
    const proc = launcher.processes[0]!;
    const resume = proc.received.find((m) => m.method === "thread/resume")!.params as Record<string, unknown>;
    expect(resume).toMatchObject({ threadId: "thr_old", approvalPolicy: "never", sandbox: "danger-full-access" });
    const first = await collectUntil(session.events(), (e) => e.type === "run.started");
    expect(first[0]).toMatchObject({ kind: "resume", harness_session_id: "thr_old" });

    await session.send("go");
    await session.interrupt();
    await Bun.sleep(5);
    expect(proc.received.find((m) => m.method === "turn/interrupt")!.params).toEqual({ threadId: "thr_old", turnId: "turn_1" });
  });

  test("fork uses thread/fork; a crash ends the run as failed and cancels open approvals", async () => {
    const launcher = new FakeLauncher("/repo", (proc) => scriptedCodex(proc, "thr_fork"));
    const session = await new CodexAppServerDriver().start(
      testSpec(launcher, adapter, { resume_harness_session_id: "thr_old", fork: true }),
    );
    const proc = launcher.processes[0]!;
    expect(proc.received.some((m) => m.method === "thread/fork")).toBe(true);
    expect(session.harnessSessionId).toBe("thr_fork");

    proc.write({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId: "thr_fork", turnId: "t", itemId: "c", command: "rm -rf build", startedAtMs: 1, environmentId: null } });
    const events = session.events();
    await collectUntil(events, (e) => e.type === "permission.requested");
    proc.stderr.write("panic: boom\n");
    await Bun.sleep(5);
    proc.exit(101);
    const end = await collectUntil(events, (e) => e.type === "run.ended");
    expect(end.map((e) => e.type)).toEqual(["permission.resolved", "run.ended"]);
    expect(end[0]).toMatchObject({ decision: "cancelled" });
    expect(end[1]).toMatchObject({ outcome: "failed", exit_code: 101, error: "panic: boom" });
  });

  test("stop kills the process and ends the run once", async () => {
    const launcher = new FakeLauncher("/repo", (proc) => scriptedCodex(proc));
    const session = await new CodexAppServerDriver().start(testSpec(launcher, adapter));
    await session.stop();
    await session.stop();
    const events = await collectUntil(session.events(), (e) => e.type === "run.ended");
    expect(events.filter((e) => e.type === "run.ended")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ outcome: "stopped" });
    expect(launcher.processes[0]!.killedWith).toBe("SIGTERM");
  });
});
