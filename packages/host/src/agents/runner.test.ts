import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "konductor-task-runner-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

test("a task run collects inputs, retries a failed check, and succeeds with its outputs", async () => {
  const worker = fileURLToPath(new URL("./test/runner.worker.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, worker], {
    env: { ...process.env, KONDUCTOR_HOME: join(dir, "home"), TEST_REPO: join(dir, "repo") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
  expect(exit).toBe(0);
}, 30_000);
