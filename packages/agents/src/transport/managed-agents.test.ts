import { describe, expect, test } from "bun:test";
import { ManagedAgentsDriver, type ManagedAgentsClient } from "./managed-agents.js";
import { EventQueue } from "./types.js";
import { FakeLauncher, collectUntil, testSpec } from "./test-helpers.js";

const adapter = { kind: "managed_agents" as const, argv: [], takeover_args: null, options: {} };

function fakeClient(history: Array<Record<string, unknown>> = []) {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const streams: Array<EventQueue<unknown> & { controller: AbortController }> = [];
  const client: ManagedAgentsClient = {
    beta: {
      agents: {
        create: async (params) => {
          calls.push({ op: "agents.create", args: [params] });
          return { id: "agent_1", version: 1 };
        },
      },
      environments: {
        create: async (params) => {
          calls.push({ op: "environments.create", args: [params] });
          return { id: "env_1" };
        },
      },
      sessions: {
        create: async (params) => {
          calls.push({ op: "sessions.create", args: [params] });
          return { id: "sesn_1", status: "idle" };
        },
        events: {
          send: async (id, params) => {
            calls.push({ op: "events.send", args: [id, params] });
            return {};
          },
          stream: async (id) => {
            calls.push({ op: "events.stream", args: [id] });
            const queue = Object.assign(new EventQueue<unknown>(), { controller: new AbortController() });
            streams.push(queue);
            return queue;
          },
          list: async function* (id) {
            calls.push({ op: "events.list", args: [id] });
            for (const event of history) yield event;
          },
        },
      },
    },
  };
  return { client, calls, streams };
}

describe("ManagedAgentsDriver", () => {
  test("available() is gated on credentials", async () => {
    const launcher = new FakeLauncher("/repo");
    const saved = { a: process.env.ANTHROPIC_API_KEY, b: process.env.ANTHROPIC_AUTH_TOKEN };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    try {
      expect(await new ManagedAgentsDriver().available(testSpec(launcher, adapter).manifest, launcher)).toBe(false);
      expect(await new ManagedAgentsDriver({ apiKey: "k" }).available(testSpec(launcher, adapter).manifest, launcher)).toBe(true);
    } finally {
      if (saved.a !== undefined) process.env.ANTHROPIC_API_KEY = saved.a;
      if (saved.b !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.b;
    }
  });

  test("provisions once, streams before sending, and maps session events", async () => {
    const fake = fakeClient();
    const provisioned: unknown[] = [];
    const driver = new ManagedAgentsDriver({ client: fake.client, onProvisioned: (ids) => provisioned.push(ids) });
    const session = await driver.start(
      testSpec(new FakeLauncher("/repo"), adapter, {
        initial_prompt: "Ship it",
        mcp_servers: {
          konductor: { type: "http", url: "https://k.example/mcp", headers: {} },
          local: { type: "stdio", command: "x", args: [], env: {} },
        },
      }),
    );
    expect(session.harnessSessionId).toBe("sesn_1");
    expect(provisioned).toEqual([{ agent_id: "agent_1", environment_id: "env_1" }]);
    const agent = fake.calls.find((c) => c.op === "agents.create")!.args[0] as Record<string, unknown>;
    expect(agent.mcp_servers).toEqual([{ type: "url", name: "konductor", url: "https://k.example/mcp" }]);
    expect((agent.tools as Array<Record<string, unknown>>)[0]).toMatchObject({
      type: "agent_toolset_20260401",
      default_config: { permission_policy: { type: "always_ask" } },
    });
    const ops = fake.calls.map((c) => c.op);
    expect(ops.indexOf("events.stream")).toBeLessThan(ops.indexOf("events.send"));
    expect(fake.calls.find((c) => c.op === "events.send")!.args[1]).toEqual({
      events: [{ type: "user.message", content: [{ type: "text", text: "Ship it" }] }],
    });

    const stream = fake.streams[0]!;
    stream.push({ id: "e1", type: "user.message", content: [] });
    stream.push({ id: "e2", type: "agent.message", content: [{ type: "text", text: "On it." }] });
    stream.push({ id: "e3", type: "agent.tool_use", name: "bash", input: { command: "rm -rf dist" }, evaluated_permission: "ask" });
    const events = session.events();
    const first = await collectUntil(events, (e) => e.type === "permission.requested");
    expect(first.map((e) => e.type)).toEqual(["raw", "run.started", "message.user", "message.assistant", "tool.started", "permission.requested"]);
    expect(first[5]).toMatchObject({ request_id: "e3", tool_name: "bash", summary: "bash: rm -rf dist" });

    await session.respondPermission("e3", "deny");
    expect(fake.calls.filter((c) => c.op === "events.send").at(-1)!.args[1]).toEqual({
      events: [{ type: "user.tool_confirmation", tool_use_id: "e3", result: "deny", deny_message: "Denied by the operator." }],
    });

    stream.push({ id: "e4", type: "agent.tool_result", tool_use_id: "e3", is_error: true, content: [{ type: "text", text: "denied" }] });
    stream.push({ id: "e5", type: "span.model_request_end", model_usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 } });
    stream.push({ id: "e6", type: "session.usage", usage: { list_cost: { amount: "1.20", currency: "USD" } } });
    stream.push({ id: "e7", type: "session.usage", usage: { list_cost: { amount: "1.50", currency: "USD" } } });
    stream.push({ id: "e8", type: "session.status_idle", stop_reason: { type: "requires_action" } });
    stream.push({ id: "e9", type: "session.status_idle", stop_reason: { type: "end_turn" } });
    const turn = await collectUntil(events, (e) => e.type === "turn.completed");
    expect(turn.map((e) => e.type)).toEqual(["permission.resolved", "tool.completed", "usage", "usage", "turn.completed"]);
    expect(turn[1]).toMatchObject({ tool_call_id: "e3", name: "bash", ok: false, output: "denied" });
    expect(turn[2]).toMatchObject({ usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 100, cache_write_tokens: 7, cost_usd: null } });
    expect((turn[3] as { usage: { cost_usd: number } }).usage.cost_usd).toBeCloseTo(0.3);

    await session.interrupt();
    expect(fake.calls.filter((c) => c.op === "events.send").at(-1)!.args[1]).toEqual({ events: [{ type: "user.interrupt" }] });

    stream.push({ id: "e10", type: "session.status_terminated" });
    const end = await collectUntil(events, (e) => e.type === "run.ended");
    expect(end.at(-1)).toMatchObject({ outcome: "succeeded" });
  });

  test("resume reuses the session, skips history, and re-surfaces unanswered asks", async () => {
    const fake = fakeClient([
      { id: "h1", type: "agent.message", content: [{ type: "text", text: "old" }] },
      { id: "h2", type: "agent.tool_use", name: "bash", input: { command: "ls" }, evaluated_permission: "ask" },
    ]);
    const session = await new ManagedAgentsDriver({ client: fake.client, agentId: "agent_x", environmentId: "env_x" }).start(
      testSpec(new FakeLauncher("/repo"), adapter, { resume_harness_session_id: "sesn_old" }),
    );
    expect(fake.calls.some((c) => c.op === "sessions.create")).toBe(false);
    const stream = fake.streams[0]!;
    stream.push({ id: "h1", type: "agent.message", content: [{ type: "text", text: "old" }] });
    stream.push({ id: "n1", type: "agent.message", content: [{ type: "text", text: "new" }] });
    const events = await collectUntil(session.events(), (e) => e.type === "message.assistant");
    expect(events.map((e) => e.type)).toEqual(["run.started", "permission.requested", "message.assistant"]);
    expect(events[0]).toMatchObject({ kind: "resume", harness_session_id: "sesn_old" });
    expect(events[1]).toMatchObject({ request_id: "h2" });
    expect(events[2]).toMatchObject({ text: "new" });
  });

  test("a model override uses agent_with_overrides; stop detaches without archiving", async () => {
    const fake = fakeClient();
    const session = await new ManagedAgentsDriver({ client: fake.client, agentId: "agent_x", environmentId: "env_x" }).start(
      testSpec(new FakeLauncher("/repo"), adapter, { model: "claude-sonnet-5-5" }),
    );
    const created = fake.calls.find((c) => c.op === "sessions.create")!.args[0] as Record<string, unknown>;
    expect(created.agent).toEqual({ type: "agent_with_overrides", id: "agent_x", model: "claude-sonnet-5-5" });
    expect(created.environment_id).toBe("env_x");
    await session.stop();
    expect(fake.streams[0]!.controller.signal.aborted).toBe(true);
    const end = await collectUntil(session.events(), (e) => e.type === "run.ended");
    expect(end.at(-1)).toMatchObject({ outcome: "stopped" });
  });
});
