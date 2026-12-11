import { afterEach, describe, expect, test } from "bun:test";
import { atLeast, launchRequest, launchStage, nextStage } from "./launch.js";
import { timeUntil } from "./labels.js";
import { approvalIdOf, startProjectRun } from "./registry.js";
import { createSession } from "./sessions.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const at = "2026-12-10T22:52:35.522Z";

describe("a launch that needs approval", () => {
  const body = JSON.stringify({ error: "This needs approval first (apr_1).", code: "APPROVAL_REQUIRED", details: ["apr_1"] });

  test("is never read as a created session or run", async () => {
    globalThis.fetch = (async () => new Response(body, { status: 202 })) as unknown as typeof fetch;
    for (const attempt of [createSession("p", { prompt: "x" } as never), startProjectRun("p", { prompt: "x" } as never)]) {
      const error = await attempt.then(() => null, (err: unknown) => err);
      expect(approvalIdOf(error)).toBe("apr_1");
    }
  });

  test("other errors carry no approval", () => {
    expect(approvalIdOf(new Error("boom"))).toBeNull();
  });
});

describe("launchStage", () => {
  test("follows the approval, then what running it did", () => {
    expect(launchStage({ status: "pending", execution: null })).toBe("waiting");
    expect(launchStage({ status: "approved", execution: null })).toBe("starting");
    expect(launchStage({ status: "approved", execution: { ok: false, detail: "running", at } })).toBe("starting");
    expect(launchStage({ status: "approved", execution: { ok: true, detail: "Launched.", at } })).toBe("started");
    expect(launchStage({ status: "approved", execution: { ok: false, detail: "tmux is missing", at } })).toBe("failed");
    expect(launchStage({ status: "denied", execution: null })).toBe("denied");
    expect(launchStage({ status: "expired", execution: null })).toBe("expired");
  });
});

describe("pacing", () => {
  test("a finished launch still passes through starting, and holds it", () => {
    expect(nextStage("waiting", "started", 5000)).toEqual({ stage: "starting", inMs: 0 });
    expect(nextStage("starting", "started", 100)).toEqual({ stage: "started", inMs: 1000 });
    expect(nextStage("starting", "failed", 9000)).toEqual({ stage: "failed", inMs: 0 });
    expect(nextStage("waiting", "denied", 0)).toEqual({ stage: "denied", inMs: 0 });
    expect(nextStage("started", "started", 0)).toBeNull();
  });

  test("holds results but not errors", async () => {
    const start = performance.now();
    expect(await atLeast(40, Promise.resolve("ok"))).toBe("ok");
    expect(performance.now() - start).toBeGreaterThanOrEqual(35);
    const failing = performance.now();
    await expect(atLeast(5000, Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(performance.now() - failing).toBeLessThan(1000);
  });
});

test("launchRequest reads the held launch", () => {
  expect(launchRequest({ payload: { environment_kind: "worktree", body: { prompt: " Fix it ", profile_id: "claude" } } }))
    .toEqual({ prompt: "Fix it", profileId: "claude", model: null, environment: "worktree" });
  expect(launchRequest({ payload: {} })).toEqual({ prompt: "", profileId: null, model: null, environment: null });
});

test("timeUntil words an expiry", () => {
  const now = Date.parse(at);
  expect(timeUntil("2026-12-11T22:52:35.522Z", now)).toBe("in 24 hours");
  expect(timeUntil("2026-12-10T22:53:35.522Z", now)).toBe("in 1 minute");
  expect(timeUntil("2026-12-10T22:50:00.000Z", now)).toBe("in under a minute");
});
