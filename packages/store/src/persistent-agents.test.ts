import { afterEach, beforeEach, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "konductor-persistent-agents-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const STORE_INDEX = fileURLToPath(new URL("./index.ts", import.meta.url));

// Host-database state: each case runs in a child with its own KONDUCTOR_HOME.
async function worker(code: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(STORE_INDEX)};
    import { expect } from "bun:test";
    ${code}
  `], { env: { ...process.env, KONDUCTOR_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
}

test("agents publish versions and roll back", async () => {
  await worker(`
    await store.createPersistentAgent({ id: "mira", project_id: "p1", name: "Mira", soul: "v1 soul" });
    await expect(store.createPersistentAgent({ id: "mira", project_id: "p1", name: "Again" })).rejects.toThrow("already exists");
    const first = await store.publishPersistentAgent("mira", null);
    expect(first.status).toBe("published");
    expect(first.published_version).toBe(1);
    await store.updatePersistentAgent("mira", { soul: "v2 soul" });
    const second = await store.publishPersistentAgent("mira", "u1");
    expect(second.version).toBe(2);
    const rolled = await store.rollbackPersistentAgent("mira", 1, "u1");
    expect(rolled.soul).toBe("v1 soul");
    expect(rolled.version).toBe(3);
    expect((await store.listPersistentAgentVersions("mira")).map((v) => v.version)).toEqual([3, 2, 1]);
  `);
});

test("link tokens are one-time and links follow offboarding", async () => {
  await worker(`
    const { token } = await store.createChatLinkToken("u1", "Ada");
    const account = { channel: "telegram", external_user_id: "42", external_username: "ada" };
    const link = await store.redeemChatLinkToken(token, account);
    expect(link.user_id).toBe("u1");
    expect(await store.redeemChatLinkToken(token, account)).toBeNull();
    expect((await store.getChatLink("telegram", "42")).label).toBe("Ada");
    expect(await store.removeChatLinksForUser("u1")).toBe(1);
    expect(await store.getChatLink("telegram", "42")).toBeNull();
  `);
});

test("threads map chat places to sessions and task runs", async () => {
  await worker(`
    const thread = await store.saveChatThread({ channel: "telegram", bot_id: "tg_1", chat_id: "9", thread_id: "77", agent_id: "mira", project_id: "p1" });
    const again = await store.saveChatThread({ channel: "telegram", bot_id: "tg_1", chat_id: "9", thread_id: "77", agent_id: "mira", project_id: "p1", session_id: "ses_1" });
    expect(again.id).toBe(thread.id);
    expect((await store.findChatThread("tg_1", "9", "77")).session_id).toBe("ses_1");
    expect((await store.listChatThreadsForSession("ses_1")).length).toBe(1);
    expect(await store.findChatThread("tg_1", "9", null)).toBeNull();
  `);
});

test("task runs and pinned template bodies", async () => {
  await worker(`
    const template = { id: "t1", version: "1.0.0", owner: "o", instructions: "x", inputs: {}, context: { paths: [], docs: [], memory: true, connectors: [] },
      skills: [], tools: [], environment: "none", approvals: {}, outputs: ["chat_message"], checks: [], triggers: [{ kind: "manual", raw: "manual" }],
      budget: {}, mode: "gated", max_check_retries: 2, changelog: [], evals: [] };
    const hash = await store.recordTaskTemplateVersion("p1", template);
    expect(await store.recordTaskTemplateVersion("p1", template)).toBe(hash);
    expect((await store.getTaskTemplateVersion("p1", "t1", hash)).version).toBe("1.0.0");
    const run = await store.createTaskRun({ project_id: "p1", template_id: "t1", template_version: "1.0.0", template_hash: hash,
      trigger: { kind: "manual" }, mode: "gated", status: "running" });
    await store.updateTaskRun(run.id, { session_id: "ses_9", status: "succeeded" });
    expect((await store.getTaskRunBySession("ses_9")).id).toBe(run.id);
    expect((await store.listTaskRuns({ project_id: "p1", status: ["succeeded"] })).length).toBe(1);
  `);
});

test("channel secrets are files only the owner reads", async () => {
  await worker(`
    const { stat } = await import("node:fs/promises");
    const { join } = await import("node:path");
    await store.writeChannelSecret("tg_1", "token", "123:abc");
    expect(await store.readChannelSecret("tg_1", "token")).toBe("123:abc");
    expect((await stat(join(store.CHANNEL_SECRETS_DIR, "tg_1", "token"))).mode & 0o777).toBe(0o600);
    await expect(store.writeChannelSecret("../x", "token", "v")).rejects.toThrow("Invalid");
    await store.deleteChatBot("tg_1");
    expect(await store.readChannelSecret("tg_1", "token")).toBeNull();
  `);
});
