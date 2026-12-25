import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskTemplateSchema } from "@konductor/schema";
import { cronMatches, parseCron } from "./cron.js";
import { decideToolPermission, installStarter, lintTemplate, listStarters, listTemplateFiles, loadTemplate } from "./templates.js";
import { TelegramAdapter, newBotLink, parseTelegramUpdate, suggestBotUsername } from "./channels/telegram.js";
import { SlackAdapter, slackAppManifest } from "./channels/slack.js";
import { chunkText, type InboundAction, type InboundMessage } from "./channels/types.js";
import { agentMetrics } from "./routes.js";
import { cappedMode, docPath } from "./runner.js";

describe("cron", () => {
  test("fields, ranges, steps and the day rule", () => {
    const monday9 = new Date(2026, 11, 21, 9, 0);
    expect(cronMatches("0 9 * * 1", monday9)).toBe(true);
    expect(cronMatches("0 9 * * 2", monday9)).toBe(false);
    expect(cronMatches("*/15 8-10 * * *", new Date(2026, 11, 21, 10, 45))).toBe(true);
    expect(cronMatches("0 9 1 * 1", monday9)).toBe(true);
    expect(cronMatches("0 9 * * 7", new Date(2026, 11, 20, 9, 0))).toBe(true);
    expect(parseCron("61 * * * *")).toBeNull();
    expect(parseCron("* * *")).toBeNull();
  });

  test("time zones", () => {
    const utc = new Date(Date.UTC(2026, 11, 21, 6, 0));
    expect(cronMatches("0 9 * * *", utc, "Europe/Istanbul")).toBe(true);
    expect(cronMatches("0 9 * * *", utc, "UTC")).toBe(false);
  });
});

describe("tool permissions", () => {
  const rules = { tools: ["konductor.todos.create", "Read", "Bash"], approvals: { "konductor.todos.create": "requester" as const }, mode: "gated" as const };
  test("gated runs ask for writes and allow reads", () => {
    expect(decideToolPermission(rules, "Read")).toBe("allow");
    expect(decideToolPermission(rules, "mcp__konductor__create_todo")).toBeNull();
    expect(decideToolPermission(rules, "Bash")).toBeNull();
    expect(decideToolPermission(rules, "Edit")).toBe("deny");
    expect(decideToolPermission(rules, "mcp__konductor__task_report")).toBe("allow");
  });
  test("autonomous runs ask only where listed; shadow runs never write", () => {
    expect(decideToolPermission({ ...rules, mode: "autonomous" }, "Bash")).toBe("allow");
    expect(decideToolPermission({ ...rules, mode: "autonomous" }, "mcp__konductor__create_todo")).toBeNull();
    expect(decideToolPermission({ ...rules, mode: "shadow" }, "Bash")).toBe("deny");
    expect(decideToolPermission({ ...rules, mode: "shadow" }, "Read")).toBe("allow");
  });
  test("memory writes only when the agent keeps memory", () => {
    const chat = { tools: [], approvals: {}, mode: "autonomous" as const };
    expect(decideToolPermission(chat, "mcp__konductor__memory_write")).toBe("deny");
    expect(decideToolPermission({ ...chat, allowMemoryWrites: true }, "mcp__konductor__memory_write")).toBe("allow");
  });
});

describe("templates on disk", () => {
  test("starters parse, install with their skills, and lint", async () => {
    const starters = await listStarters();
    expect(starters.map((item) => item.id).sort()).toEqual(["build-doctor", "playtest-triage", "release-notes"]);
    const repo = await mkdtemp(join(tmpdir(), "konductor-templates-"));
    try {
      const installed = await installStarter(repo, "playtest-triage");
      expect(installed.skills).toEqual(["konductor/skills/playtest-triage/SKILL.md"]);
      await expect(installStarter(repo, "playtest-triage")).rejects.toThrow("already exists");
      const template = await loadTemplate(repo, "playtest-triage");
      expect(template.triggers.map((trigger) => trigger.raw)).toEqual(["command:/triage", "upload:feedback"]);
      const problems = await lintTemplate(repo, template);
      expect(problems).toEqual(["No evals: add five to ten real past examples before running it for real."]);
      expect((await listTemplateFiles(repo))[0]!.error).toBeNull();
      await expect(loadTemplate(repo, "nope")).rejects.toThrow("No task template");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("lint catches approvals for tools that are not allowed", async () => {
    const template = TaskTemplateSchema.parse({ id: "t", version: "1.0.0", owner: "o", tools: ["Read"], approvals: { Bash: "approver" }, checks: [{ command: "true" }] });
    const problems = await lintTemplate(tmpdir(), template);
    expect(problems.some((problem) => problem.includes("Bash"))).toBe(true);
    expect(problems.some((problem) => problem.includes("environment none"))).toBe(true);
  });

  test("a run can be more careful than its template, never more trusting", () => {
    expect(cappedMode("autonomous", "gated")).toBe("gated");
    expect(cappedMode("shadow", "autonomous")).toBe("shadow");
    expect(cappedMode(null, "gated")).toBe("gated");
    expect(cappedMode("gated", "shadow")).toBe("shadow");
  });

  test("doc pages stay under docs/", () => {
    expect(docPath("/repo", "docs/playtests/b12.md")).toBe("/repo/docs/playtests/b12.md");
    expect(docPath("/repo", "docs/../secrets.md")).toBeNull();
    expect(docPath("/repo", "README.md")).toBeNull();
  });
});

describe("telegram", () => {
  const bot = { id: 999, username: "mira_bot" };
  test("private messages are addressed; group messages need a mention, command or reply", () => {
    const dm = parseTelegramUpdate("tg_999", bot, { update_id: 1, message: { message_id: 5, from: { id: 42, first_name: "Ada" }, chat: { id: 42, type: "private" }, text: "hi" } });
    expect(dm?.message?.addressed).toBe(true);
    expect(dm?.message?.chat_type).toBe("direct");
    const quiet = parseTelegramUpdate("tg_999", bot, { update_id: 2, message: { message_id: 6, from: { id: 42, first_name: "Ada" }, chat: { id: -100, type: "supergroup" }, text: "lunch?" } });
    expect(quiet?.message?.addressed).toBe(false);
    const mention = parseTelegramUpdate("tg_999", bot, {
      update_id: 3,
      message: { message_id: 7, from: { id: 42, first_name: "Ada" }, chat: { id: -100, type: "supergroup", is_forum: true }, text: "@mira_bot status?", entities: [{ type: "mention", offset: 0, length: 9 }], message_thread_id: 12, is_topic_message: true },
    });
    expect(mention?.message?.addressed).toBe(true);
    expect(mention?.message?.text).toBe("status?");
    expect(mention?.message?.place).toEqual({ chat_id: "-100", thread_id: "12" });
    const other = parseTelegramUpdate("tg_999", bot, { update_id: 4, message: { message_id: 8, from: { id: 42, first_name: "Ada" }, chat: { id: -100, type: "group" }, text: "/help@other_bot" } });
    expect(other).toBeNull();
  });

  test("stop, buttons and managed bots", () => {
    const stop = parseTelegramUpdate("tg_999", bot, { update_id: 5, stopped_message_generation: { chat: { id: 42, type: "private" }, message_thread_id: 3, draft_id: 77 } });
    expect(stop?.action).toEqual({ kind: "stop", bot_id: "tg_999", place: { chat_id: "42", thread_id: "3" }, stream_id: "77" });
    const created = parseTelegramUpdate("tg_999", bot, { update_id: 6, managed_bot: { user: { id: 42, first_name: "Ada" }, bot: { id: 1234, first_name: "Mira", username: "mira_studio_bot" } } });
    expect(created?.action).toMatchObject({ kind: "bot_created", created: { external_id: "1234", username: "mira_studio_bot" } });
    expect(newBotLink("konductor_mgr_bot", "mira_studio_bot", "Mira K")).toBe("https://t.me/newbot/konductor_mgr_bot/mira_studio_bot?name=Mira%20K");
    expect(suggestBotUsername("mira", "studio")).toBe("mira_studio_bot");
  });

  // Webhook mode: polling would read its cursor from the host database.
  test("the adapter talks Bot API: chunked sends, topics, draft fallback", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      const method = url.split("/").pop()!;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ method, body });
      const result: Record<string, unknown> = {
        getMe: { id: 999, is_bot: true, first_name: "Mira", username: "mira_bot", has_topics_enabled: true },
        sendMessage: { message_id: calls.length },
        createForumTopic: { message_thread_id: 55, name: body["name"] },
      };
      if (method === "sendMessageDraft") return Response.json({ ok: false, description: "Bad Request: drafts are not available" }, { status: 400 });
      return Response.json({ ok: true, result: result[method] ?? true });
    };
    const adapter = new TelegramAdapter({ botId: "tg_999", token: "1:abc", fetcher, webhook: { url: "https://x/channels/telegram/tg_999", secret: "s" } });
    const seen: Array<InboundMessage | InboundAction> = [];
    await adapter.start({ onMessage: async (message) => { seen.push(message); }, onAction: async (action) => { seen.push(action); } });
    expect(adapter.linkUrl("lnk_x")).toBe("https://t.me/mira_bot?start=lnk_x");
    await adapter.send({ chat_id: "42", thread_id: null }, { text: `${"a".repeat(4000)}\n${"b".repeat(200)}` });
    expect(calls.filter((call) => call.method === "sendMessage").length).toBe(2);
    expect(await adapter.openThread("42", "Playtest triage")).toEqual({ chat_id: "42", thread_id: "55" });
    const stream = adapter.stream({ chat_id: "42", thread_id: "55" });
    await stream.update("working");
    await stream.finish({ text: "done" });
    const edits = calls.filter((call) => call.method === "editMessageText");
    expect(edits.at(-1)?.body["text"]).toBe("done");
    await adapter.dispatch({ update_id: 9, message: { message_id: 1, from: { id: 42, first_name: "Ada" }, chat: { id: 42, type: "private" }, text: "/start lnk_abc" } });
    expect((seen[0] as InboundMessage).text).toBe("/start lnk_abc");
    await adapter.stop();
  });

  test("replies go out as HTML; a parse failure is retried once as plain text", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let rejectHtml = false;
    const fetcher = async (url: string, init?: RequestInit) => {
      const method = url.split("/").pop()!;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ method, body });
      if (method === "getMe") return Response.json({ ok: true, result: { id: 999, is_bot: true, first_name: "Mira", username: "mira_bot" } });
      if (rejectHtml && body["parse_mode"] === "HTML") return Response.json({ ok: false, description: "Bad Request: can't parse entities: Unsupported start tag \"x\" at byte offset 3" }, { status: 400 });
      if (method === "sendMessageDraft" && body["message_thread_id"] === 77) return Response.json({ ok: false, description: "Bad Request: drafts are not available" }, { status: 400 });
      return Response.json({ ok: true, result: method === "sendMessage" ? { message_id: calls.length } : true });
    };
    const adapter = new TelegramAdapter({ botId: "tg_999", token: "1:abc", fetcher, webhook: { url: "https://x/channels/telegram/tg_999", secret: "s" } });
    await adapter.start({ onMessage: async () => {}, onAction: async () => {} });
    const place = { chat_id: "42", thread_id: null };

    await adapter.send(place, { text: "**Done**: `a < b` & see [log](https://x.dev)" });
    let last = calls.at(-1)!;
    expect(last.method).toBe("sendMessage");
    expect(last.body["parse_mode"]).toBe("HTML");
    expect(last.body["text"]).toBe("<b>Done</b>: <code>a &lt; b</code> &amp; see <a href=\"https://x.dev\">log</a>");

    // Drafts stream as HTML too; an open code fence mid-stream is closed.
    const stream = adapter.stream(place);
    await stream.update("Here:\n```ts\nconst a = 1;");
    const draft = calls.filter((call) => call.method === "sendMessageDraft").at(-1)!;
    expect(draft.body["parse_mode"]).toBe("HTML");
    expect(draft.body["text"]).toBe("Here:\n<pre><code class=\"language-ts\">const a = 1;</code></pre>");
    await stream.finish({ text: "| a | b |\n|---|---|\n| 1 | 2 |" });
    expect(calls.at(-1)!.body).toMatchObject({ parse_mode: "HTML", text: "<pre>a | b\n--+--\n1 | 2</pre>" });

    // Telegram refuses the HTML: the same call goes again, plain, and nothing is lost.
    rejectHtml = true;
    const before = calls.length;
    const sent = await adapter.send(place, { text: "**Done** & <ok>" });
    const retried = calls.slice(before);
    expect(retried.map((call) => call.method)).toEqual(["sendMessage", "sendMessage"]);
    expect(retried[0]!.body["parse_mode"]).toBe("HTML");
    expect(retried[1]!.body["parse_mode"]).toBeUndefined();
    expect(retried[1]!.body["text"]).toBe("Done & <ok>");
    expect(sent.message_id).toBe(String(calls.length));

    // Edits retry the same way; the edited-message stream fallback uses HTML edits.
    await adapter.edit(place, "5", { text: "_Approved_" });
    expect(calls.slice(-2).map((call) => [call.method, call.body["parse_mode"] ?? null, call.body["text"]])).toEqual([
      ["editMessageText", "HTML", "<i>Approved</i>"],
      ["editMessageText", null, "Approved"],
    ]);
    rejectHtml = false;
    const fallback = adapter.stream({ chat_id: "42", thread_id: "77" });
    await fallback.update("**working**");
    await fallback.finish({ text: "**done**" });
    const edit = calls.filter((call) => call.method === "editMessageText").at(-1)!;
    expect(edit.body).toMatchObject({ parse_mode: "HTML", text: "<b>done</b>" });
    await adapter.stop();
  });

  test("webhooks need the secret header", async () => {
    const adapter = new TelegramAdapter({ botId: "tg_1", token: "1:abc", webhook: { url: "https://x/channels/telegram/tg_1", secret: "s3cret" }, fetcher: async () => Response.json({ ok: true, result: { id: 1, is_bot: true, first_name: "B" } }) });
    await adapter.start({ onMessage: async () => {}, onAction: async () => {} });
    expect((await adapter.handleWebhook(new Request("http://h/", { method: "POST", body: "{}" }))).status).toBe(403);
    expect((await adapter.handleWebhook(new Request("http://h/", { method: "POST", body: "{}", headers: { "x-telegram-bot-api-secret-token": "s3cret" } }))).status).toBe(200);
  });
});

describe("slack", () => {
  test("socket envelopes are acknowledged and become messages and button presses", async () => {
    const sent: string[] = [];
    const listeners: Record<string, (event: { data: string }) => void> = {};
    const socket = { send: (data: string) => sent.push(data), close: () => {}, addEventListener: (type: string, listener: (event: { data: string }) => void) => { listeners[type] = listener; } };
    const fetcher = async (url: string) => {
      const method = url.split("/").pop()!;
      if (method === "auth.test") return Response.json({ ok: true, team_id: "T1", user_id: "UBOT", team: "Studio" });
      if (method === "apps.connections.open") return Response.json({ ok: true, url: "wss://example" });
      return Response.json({ ok: true, ts: "1.1" });
    };
    const adapter = new SlackAdapter({ botId: "slack_t1", botToken: "xoxb-1", appToken: "xapp-1", fetcher, socketFactory: () => socket as unknown as WebSocket });
    const seen: Array<InboundMessage | InboundAction> = [];
    await adapter.start({ onMessage: async (message) => { seen.push(message); }, onAction: async (action) => { seen.push(action); } });
    await adapter.receive(JSON.stringify({ envelope_id: "e1", type: "events_api", payload: { team_id: "T1", event: { type: "app_mention", channel: "C1", user: "U1", text: "<@UBOT> status?", ts: "10.0" } } }));
    await adapter.receive(JSON.stringify({ envelope_id: "e2", type: "events_api", payload: { team_id: "T1", event: { type: "message", channel: "C1", channel_type: "channel", user: "U1", text: "<@UBOT> status?", ts: "10.0" } } }));
    await adapter.receive(JSON.stringify({ envelope_id: "e3", type: "interactive", payload: { type: "block_actions", team_id: "T1", user: { id: "U1" }, channel: { id: "C1" }, message: { ts: "11.0", thread_ts: "10.0" }, actions: [{ action_id: "a", value: "pm:k:a" }] } }));
    expect(sent.map((item) => JSON.parse(item).envelope_id)).toEqual(["e1", "e2", "e3"]);
    expect(seen.length).toBe(2);
    expect(seen[0]).toMatchObject({ text: "status?", addressed: true, from: { external_user_id: "T1:U1" } });
    expect(seen[1]).toMatchObject({ kind: "button", data: "pm:k:a", place: { chat_id: "C1", thread_id: "10.0" } });
  });

  test("replies go out as mrkdwn", async () => {
    const posted: Array<Record<string, unknown>> = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      if (url.endsWith("chat.postMessage")) posted.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, ts: "1.1" });
    };
    const adapter = new SlackAdapter({ botId: "slack_t1", botToken: "xoxb-1", appToken: "xapp-1", fetcher });
    await adapter.send({ chat_id: "C1", thread_id: null }, { text: "**Done**: see [log](https://x.dev) & `a<b`" });
    expect(posted.at(-1)!["text"]).toBe("*Done*: see <https://x.dev|log> &amp; `a&lt;b`");
  });

  test("the manifest asks for Socket Mode and per-agent names", () => {
    const manifest = slackAppManifest() as { settings: { socket_mode_enabled: boolean }; oauth_config: { scopes: { bot: string[] } } };
    expect(manifest.settings.socket_mode_enabled).toBe(true);
    expect(manifest.oauth_config.scopes.bot).toContain("chat:write.customize");
  });
});

describe("misc", () => {
  test("chunking keeps lines together", () => {
    expect(chunkText("a\nb", 10)).toEqual(["a\nb"]);
    const chunks = chunkText(`${"x".repeat(8)}\n${"y".repeat(8)}`, 10);
    expect(chunks).toEqual(["x".repeat(8), "y".repeat(8)]);
  });

  test("metrics", () => {
    const base = { project_id: "p", template_id: "t", template_version: "1.0.0", template_hash: "h", agent_id: "a", session_id: null, trigger: { kind: "manual" as const, user_id: null, label: null, channel: null }, mode: "gated" as const, inputs: {}, missing_inputs: [], checks: [], outputs: [], summary: null, error: null, eval_case: null, created_at: new Date().toISOString(), started_at: "2026-12-01T00:00:00.000Z", ended_at: "2026-12-01T00:10:00.000Z" };
    const metrics = agentMetrics([
      { ...base, id: "1", status: "succeeded", attempts: 0, cost_usd: 1 },
      { ...base, id: "2", status: "succeeded", attempts: 1, cost_usd: 3 },
      { ...base, id: "3", status: "failed", attempts: 2, cost_usd: null },
    ]);
    expect(metrics["success_rate"]).toBeCloseTo(2 / 3);
    expect(metrics["first_try_rate"]).toBe(0.5);
    expect(metrics["cost_per_successful_run_usd"]).toBe(2);
    expect(metrics["median_minutes"]).toBe(10);
    void readFile;
  });
});
