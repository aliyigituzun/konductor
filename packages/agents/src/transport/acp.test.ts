import { describe, expect, test } from "bun:test";
import { AcpDriver } from "./acp.js";
import { FakeLauncher, collectUntil, testSpec, type FakeProcess } from "./test-helpers.js";

const adapter = {
  kind: "acp" as const,
  argv: ["--acp", "--model", "{{model}}"],
  takeover_args: ["--resume", "{{session_id}}"],
  options: {},
};

type Caps = { loadSession?: boolean; resume?: boolean; systemPrompt?: boolean };

/** A scripted ACP agent. Prompts stay open until the test calls `finishPrompt`. */
function scriptedAgent(proc: FakeProcess, caps: Caps = {}) {
  const state = { promptIds: [] as number[] };
  proc.onMessage((message) => {
    const { id, method, params } = message as { id?: number; method?: string; params?: Record<string, unknown> };
    if (!method || id === undefined) return;
    switch (method) {
      case "initialize":
        proc.write({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: caps.loadSession ?? false,
              mcpCapabilities: { http: true, sse: false },
              sessionCapabilities: {
                ...(caps.resume ? { resume: {} } : {}),
                ...(caps.systemPrompt ? { systemPrompt: {} } : {}),
              },
            },
          },
        });
        return;
      case "session/new":
        proc.write({ jsonrpc: "2.0", id, result: { sessionId: "acp_1" } });
        return;
      case "session/load":
        // History replay arrives before the response and must not be re-emitted.
        proc.write({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: params?.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" } } },
        });
        setTimeout(() => proc.write({ jsonrpc: "2.0", id, result: {} }), 5);
        return;
      case "session/resume":
        proc.write({ jsonrpc: "2.0", id, result: {} });
        return;
      case "session/prompt":
        state.promptIds.push(id);
        return;
    }
  });
  return state;
}

function update(proc: FakeProcess, update: Record<string, unknown>, sessionId = "acp_1") {
  proc.write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

describe("AcpDriver", () => {
  test("new session, streamed turn, tool calls and permission round-trip", async () => {
    let state!: ReturnType<typeof scriptedAgent>;
    const launcher = new FakeLauncher("/repo", (proc) => (state = scriptedAgent(proc, { systemPrompt: true })));
    const session = await new AcpDriver().start(
      testSpec(launcher, adapter, {
        model: "gemini-2.5-pro",
        initial_prompt: "Do it",
        system_prompt_append: "Brief",
        mcp_servers: {
          konductor: { type: "stdio", command: "konductor", args: ["mcp"], env: { T: "x" } },
          remote: { type: "http", url: "https://k/mcp", headers: { Authorization: "Bearer t" } },
        },
      }),
    );
    const proc = launcher.processes[0]!;
    expect(proc.argv).toEqual(["test-agent", "--acp", "--model", "gemini-2.5-pro"]);
    expect(proc.received[0]).toMatchObject({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: 1 } });
    const created = proc.received.find((m) => m.method === "session/new")!.params as Record<string, unknown>;
    expect(created.cwd).toBe("/repo");
    expect(created.mcpServers).toEqual([
      { name: "konductor", command: "konductor", args: ["mcp"], env: [{ name: "T", value: "x" }] },
      { type: "http", name: "remote", url: "https://k/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ]);
    expect(created.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: "Brief" }] });
    await Bun.sleep(5);
    const prompt = proc.received.find((m) => m.method === "session/prompt")!.params;
    expect(prompt).toEqual({ sessionId: "acp_1", prompt: [{ type: "text", text: "Do it" }] });

    update(proc, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm" } });
    update(proc, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Read" } });
    update(proc, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ing." } });
    update(proc, {
      sessionUpdate: "tool_call",
      toolCallId: "tc_1",
      title: "Edit src/x.ts",
      kind: "edit",
      status: "pending",
      locations: [{ path: "/repo/src/x.ts" }],
      rawInput: { file_path: "/repo/src/x.ts" },
    });
    proc.write({
      jsonrpc: "2.0",
      id: 50,
      method: "session/request_permission",
      params: {
        sessionId: "acp_1",
        toolCall: { toolCallId: "tc_1", title: "Edit src/x.ts", kind: "edit" },
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "always", name: "Always", kind: "allow_always" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      },
    });

    const events = session.events();
    const first = await collectUntil(events, (e) => e.type === "permission.requested");
    expect(first.map((e) => e.type)).toEqual([
      "run.started",
      "message.user",
      "thinking",
      "message.delta",
      "message.delta",
      "message.assistant",
      "tool.started",
      "permission.requested",
    ]);
    expect(first[5]).toMatchObject({ text: "Reading." });
    expect(first[6]).toMatchObject({ tool_call_id: "tc_1", name: "Edit src/x.ts", paths: ["/repo/src/x.ts"] });
    expect(first[7]).toMatchObject({
      request_id: "acp-50",
      options: [
        { id: "yes", label: "Allow" },
        { id: "always", label: "Always" },
        { id: "no", label: "Reject" },
      ],
    });

    await session.respondPermission("acp-50", "deny");
    await Bun.sleep(5);
    expect(proc.received.find((m) => m.id === 50)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "no" } } });

    update(proc, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_1",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "rejected" } }],
    });
    update(proc, { sessionUpdate: "usage_update", used: 1000, size: 200000, cost: { amount: 0.25, currency: "USD" } });
    proc.write({ jsonrpc: "2.0", id: state.promptIds[0], result: { stopReason: "end_turn" } });

    const rest = await collectUntil(events, (e) => e.type === "turn.completed");
    expect(rest.map((e) => e.type)).toEqual(["permission.resolved", "tool.completed", "usage", "raw", "turn.completed"]);
    expect(rest[0]).toMatchObject({ decision: "deny", option_id: "no" });
    expect(rest[1]).toMatchObject({ ok: false, output: "rejected" });
    expect(rest[2]).toMatchObject({ usage: { cost_usd: 0.25, input_tokens: 0 } });
    expect(rest[4]).toMatchObject({ stop_reason: "end_turn" });

    proc.exit(0);
    const end = await collectUntil(events, (e) => e.type === "run.ended");
    expect(end.at(-1)).toMatchObject({ outcome: "succeeded" });
  });

  test("resume via session/load suppresses replayed history", async () => {
    const launcher = new FakeLauncher("/repo", (proc) => scriptedAgent(proc, { loadSession: true }));
    const session = await new AcpDriver().start(testSpec(launcher, adapter, { resume_harness_session_id: "acp_old" }));
    expect(session.harnessSessionId).toBe("acp_old");
    const proc = launcher.processes[0]!;
    expect(proc.argv).toEqual(["test-agent", "--acp"]);
    update(proc, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "new" } }, "acp_old");
    const events = await collectUntil(session.events(), (e) => e.type === "message.delta");
    expect(events.map((e) => e.type)).toEqual(["run.started", "message.delta"]);
    expect(events[0]).toMatchObject({ kind: "resume", harness_session_id: "acp_old" });
    expect(events[1]).toMatchObject({ text: "new" });
  });

  test("prefers session/resume when advertised; fails clearly when resume is unsupported", async () => {
    const launcher = new FakeLauncher("/repo", (proc) => scriptedAgent(proc, { resume: true, loadSession: true }));
    await new AcpDriver().start(testSpec(launcher, adapter, { resume_harness_session_id: "acp_old" }));
    expect(launcher.processes[0]!.received.some((m) => m.method === "session/resume")).toBe(true);

    const bare = new FakeLauncher("/repo", (proc) => scriptedAgent(proc));
    const session = await new AcpDriver().start(testSpec(bare, adapter, { resume_harness_session_id: "acp_old" }));
    const events = await collectUntil(session.events(), (e) => e.type === "run.ended");
    expect(events.at(-1)).toMatchObject({ outcome: "failed" });
  });

  test("interrupt sends session/cancel and answers open permission requests with cancelled", async () => {
    const launcher = new FakeLauncher("/repo", (proc) => scriptedAgent(proc));
    const session = await new AcpDriver().start(testSpec(launcher, adapter));
    const proc = launcher.processes[0]!;
    proc.write({
      jsonrpc: "2.0",
      id: 9,
      method: "session/request_permission",
      params: { sessionId: "acp_1", toolCall: { toolCallId: "t", title: "Run ls", kind: "execute" }, options: [{ optionId: "ok", name: "OK", kind: "allow_once" }] },
    });
    await collectUntil(session.events(), (e) => e.type === "permission.requested");
    await session.interrupt();
    await Bun.sleep(5);
    expect(proc.received.find((m) => m.method === "session/cancel")).toMatchObject({ params: { sessionId: "acp_1" } });
    expect(proc.received.find((m) => m.id === 9)).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
  });

  test("bypass mode answers permission prompts automatically and logs the decision", async () => {
    const launcher = new FakeLauncher("/repo", (proc) => scriptedAgent(proc));
    const session = await new AcpDriver().start(testSpec(launcher, adapter, { permission_mode: "bypass" }));
    const proc = launcher.processes[0]!;
    proc.write({
      jsonrpc: "2.0",
      id: 3,
      method: "session/request_permission",
      params: { sessionId: "acp_1", toolCall: { toolCallId: "t", title: "Run ls" }, options: [{ optionId: "ok", name: "OK", kind: "allow_once" }] },
    });
    const events = await collectUntil(session.events(), (e) => e.type === "permission.resolved");
    expect(events.at(-1)).toMatchObject({ decision: "allow", option_id: "ok", by: "konductor" });
    await Bun.sleep(5);
    expect(proc.received.find((m) => m.id === 3)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "ok" } } });
  });

  test("refuses fs and terminal requests (capabilities declared false)", async () => {
    const launcher = new FakeLauncher("/repo", (proc) => scriptedAgent(proc));
    await new AcpDriver().start(testSpec(launcher, adapter));
    const proc = launcher.processes[0]!;
    proc.write({ jsonrpc: "2.0", id: 11, method: "fs/read_text_file", params: { sessionId: "acp_1", path: "/etc/passwd" } });
    await Bun.sleep(5);
    expect(proc.received.find((m) => m.id === 11)).toMatchObject({ error: { code: -32601 } });
  });
});
