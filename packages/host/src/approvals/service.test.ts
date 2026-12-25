import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WORKER = fileURLToPath(new URL("./test/service.worker.ts", import.meta.url));
let root: string;
let out: Record<string, any>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "konductor-approvals-"));
  const home = join(root, "home");
  await mkdir(home);
  const proc = Bun.spawn([process.execPath, "run", WORKER], { env: { ...process.env, KONDUCTOR_HOME: home }, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`worker failed (${code}): ${stderr}`);
  out = JSON.parse(stdout.trim().split("\n").at(-1)!);
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

test("only approvers resolve T2 requests", () => {
  expect(out["lu"].allowed).toBe(false);
});

test("the requester never approves their own T2 (separation of duties)", () => {
  expect(out["mo_self"]).toMatchObject({ allowed: false, self: true });
  expect(out["mo_resolve"]).toBe("APPROVAL_FORBIDDEN");
});

test("an administrator may self-approve, and it is flagged", () => {
  expect(out["ada_self_flag"]).toMatchObject({ allowed: true, self: false });
  expect(out["admin_self"]).toEqual({ status: "approved", self_approved: true });
});

test("a denial records who and why, and clears the badge", () => {
  expect(out["denied"]).toMatchObject({ status: "denied", reason: "Not now" });
  expect(out["badge_after"]).toBe(false);
});

test("an inline request approved from the queue answers the waiting harness instead of asking it to retry", () => {
  expect(out["inline"]).toEqual({
    status: "approved",
    answered: [{ requestId: "req-1", decision: "allow" }],
    by: "Ada",
    executed: "Answered inline.",
    retry_sent: false,
  });
});
