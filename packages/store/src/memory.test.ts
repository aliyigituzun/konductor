import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "konductor-memory-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

// Memory resolves the project through the global registry, so each test runs in a
// child process with an isolated KONDUCTOR_HOME.
async function worker(code: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    import { expect } from "bun:test";
    const repo = ${JSON.stringify(dir)};
    await store.upsertProject({ id: "p1", name: "P", repo_path: repo, last_sync: null, status_path: "", telemetry_path: "", history_dir: "", initialized_at: "2026-09-17T10:00:00.000Z" });
    ${code}
  `], { env: { ...process.env, KONDUCTOR_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
}

test("write, update, FTS search with ranking, filters, last_used_at", async () => {
  await worker(`
    const a = await store.writeMemory("p1", { kind: "convention", title: "Use bun test", body: "Run tests with bun test, never jest.", tags: ["testing"] }, { author: "u1" });
    await store.writeMemory("p1", { kind: "gotcha", title: "Paths contain spaces", body: "Quote the repository path in shell commands.", tags: ["shell"] });
    await store.writeMemory("p1", { kind: "fact", title: "Database", body: "SQLite via bun:sqlite." });
    expect(a.source.author).toBe("u1");
    expect(a.last_used_at).toBeNull();

    const hits = await store.searchMemory("p1", { query: "bun tests" });
    expect(hits[0].id).toBe(a.id);
    expect(hits).toHaveLength(2);
    expect(hits[0].last_used_at).not.toBeNull();
    expect((await store.getMemory("p1", a.id)).last_used_at).toBe(hits[0].last_used_at);
    expect((await store.searchMemory("p1", { query: "shell" })).map((e) => e.title)).toEqual(["Paths contain spaces"]);
    expect(await store.searchMemory("p1", { query: "bun", kinds: ["gotcha"] })).toEqual([]);
    expect(await store.searchMemory("p1", { tags: ["testing"] })).toHaveLength(1);
    expect(await store.searchMemory("p1", { query: '"unbalanced AND (' })).toEqual([]);
    expect(await store.searchMemory("p1", {})).toHaveLength(3);

    const updated = await store.writeMemory("p1", { id: a.id, kind: "convention", title: "Use bun test runner", body: "vitest is not used" });
    expect(updated.created_at).toBe(a.created_at);
    expect((await store.searchMemory("p1", { query: "vitest" }))[0].id).toBe(a.id);
    expect(await store.searchMemory("p1", { query: "jest" })).toEqual([]);
  `);
});

test("supersede, archive, pin, expire, and include_inactive", async () => {
  await worker(`
    const old = await store.writeMemory("p1", { kind: "decision", title: "Use REST", body: "REST for the API" });
    const next = await store.writeMemory("p1", { kind: "decision", title: "Use RPC", body: "RPC for the API", supersedes: [old.id] });
    expect(next.supersedes).toEqual([old.id]);
    expect((await store.getMemory("p1", old.id)).status).toBe("superseded");
    expect((await store.searchMemory("p1", { query: "API" })).map((e) => e.id)).toEqual([next.id]);
    expect(await store.searchMemory("p1", { query: "API", include_inactive: true })).toHaveLength(2);
    await expect(store.writeMemory("p1", { kind: "fact", title: "x", body: "y", supersedes: ["missing"] })).rejects.toThrow();

    const past = "2026-01-01T00:00:00.000Z";
    const expiring = await store.writeMemory("p1", { kind: "fact", title: "Temp", body: "t", expires_at: past });
    const pinned = await store.writeMemory("p1", { kind: "fact", title: "Pinned temp", body: "t", expires_at: past });
    await store.pinMemory("p1", pinned.id);
    const expired = await store.expireMemory("p1", new Date("2026-06-01T00:00:00.000Z"));
    expect(expired.map((e) => e.id)).toEqual([expiring.id]);
    expect((await store.getMemory("p1", pinned.id)).status).toBe("active");
    expect((await store.getMemory("p1", expiring.id)).status).toBe("archived");

    await store.archiveMemory("p1", next.id);
    expect((await store.listMemory("p1", { status: "active" })).map((e) => e.id)).toEqual([pinned.id]);
    expect(await store.listMemory("p1", { pinned: true })).toHaveLength(1);
    expect(await store.listMemory("p1")).toHaveLength(4);
  `);
});

test("exact duplicates merge into the newest, never touching pinned entries", async () => {
  await worker(`
    const first = await store.writeMemory("p1", { kind: "fact", title: "Port", body: "Host listens on 4000", tags: ["a"] });
    await new Promise((r) => setTimeout(r, 5));
    const second = await store.writeMemory("p1", { kind: "fact", title: "  port ", body: "host  listens on 4000", tags: ["b"] });
    const pinned = await store.writeMemory("p1", { kind: "fact", title: "Port", body: "Host listens on 4000" });
    await store.pinMemory("p1", pinned.id);
    const otherKind = await store.writeMemory("p1", { kind: "gotcha", title: "Port", body: "Host listens on 4000" });
    await new Promise((r) => setTimeout(r, 5));
    await store.pinMemory("p1", pinned.id);

    const superseded = await store.mergeExactDuplicates("p1");
    expect(superseded.map((e) => e.id)).toEqual([first.id]);
    const kept = await store.getMemory("p1", second.id);
    expect(kept.supersedes).toEqual([first.id]);
    expect(kept.tags.sort()).toEqual(["a", "b"]);
    expect((await store.getMemory("p1", pinned.id)).status).toBe("active");
    expect((await store.getMemory("p1", otherKind.id)).status).toBe("active");
    expect(await store.mergeExactDuplicates("p1")).toEqual([]);
  `);
});

test("digests are versioned and writes are counted since a point in time", async () => {
  await worker(`
    expect(await store.latestDigest("p1")).toBeNull();
    const since = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    const e = await store.writeMemory("p1", { kind: "fact", title: "A", body: "a" });
    await store.writeMemory("p1", { kind: "fact", title: "B", body: "b" });
    expect(await store.countWritesSince("p1", since)).toBe(2);
    const v1 = await store.writeDigest("p1", "# Memory\\n- A", [e.id]);
    const v2 = await store.writeDigest("p1", "# Memory\\n- A\\n- B", [e.id], "ses_x");
    expect([v1.version, v2.version]).toEqual([1, 2]);
    expect(await store.latestDigest("p1")).toEqual(v2);
    expect(v2.session_id).toBe("ses_x");
    await expect(store.writeMemory("missing", { kind: "fact", title: "x", body: "y" })).rejects.toThrow();
  `);
});
