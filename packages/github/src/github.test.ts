import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  commitTrailers,
  featureIssueBadge,
  issueReference,
  noReplyEmail,
  parseIssueReference,
  todoBranchName,
  todoGitLabel,
  todoStatusAfterGit,
  todoStatusFromGit,
  TodoGitSchema,
} from "@konductor/schema";
import { appJwt, appManifest, needsRefresh, signWebhook, verifyWebhookSignature } from "./app.js";
import { rollupChecks } from "./ops.js";
import { parseTrailers } from "./sync.js";

describe("App auth", () => {
  test("the App JWT is RS256, verifies with the public key, and is short-lived", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwt = appJwt(42, privateKey.export({ type: "pkcs1", format: "pem" }).toString(), 1_000_000);
    const [header, payload, signature] = jwt.split(".");
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${header}.${payload}`);
    expect(verifier.verify(publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({ iat: 999_940, exp: 1_000_540, iss: "42" });
  });

  test("webhook signatures verify only with the right secret and body", () => {
    const body = '{"action":"opened"}';
    const signature = signWebhook("s3cret", body);
    expect(verifyWebhookSignature("s3cret", body, signature)).toBe(true);
    expect(verifyWebhookSignature("other", body, signature)).toBe(false);
    expect(verifyWebhookSignature("s3cret", body + " ", signature)).toBe(false);
    expect(verifyWebhookSignature("s3cret", body, null)).toBe(false);
    expect(verifyWebhookSignature("s3cret", body, "sha1=abc")).toBe(false);
  });

  test("user tokens refresh shortly before expiry, and only with a refresh token", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    const soon = { access_token: "a", expires_at: "2026-12-08T12:03:00.000Z", refresh_token: "r", refresh_token_expires_at: null };
    expect(needsRefresh(soon, now)).toBe(true);
    expect(needsRefresh({ ...soon, refresh_token: null }, now)).toBe(false);
    expect(needsRefresh({ ...soon, expires_at: "2026-12-08T20:00:00.000Z" }, now)).toBe(false);
  });

  test("the manifest never asks for workflows and points webhooks at the public URL", () => {
    const manifest = appManifest("https://konductor.example.com/") as { default_permissions: Record<string, string>; hook_attributes: { url: string } };
    expect(manifest.default_permissions["workflows"]).toBeUndefined();
    expect(manifest.default_permissions).toMatchObject({ contents: "write", pull_requests: "write", issues: "write", checks: "read", metadata: "read" });
    expect(manifest.hook_attributes.url).toBe("https://konductor.example.com/github/webhook");
  });
});

describe("derived state", () => {
  const git = TodoGitSchema.parse({ repo: "acme/app", branch: "kd/12-login", base: "main" });

  test("issue badges", () => {
    const base = { repo: "acme/app", number: 1, url: "https://github.com/acme/app/issues/1", synced_at: "2026-12-08T00:00:00.000Z", node_id: null, title: null };
    expect(featureIssueBadge({ ...base, state: "open", state_reason: null })).toBe("open");
    expect(featureIssueBadge({ ...base, state: "open", state_reason: "reopened" })).toBe("reopened");
    expect(featureIssueBadge({ ...base, state: "closed", state_reason: "completed" })).toBe("resolved");
    expect(featureIssueBadge({ ...base, state: "closed", state_reason: "not_planned" })).toBe("wont_do");
  });

  test("to-do status follows the PR, and only a merge makes it done", () => {
    expect(todoStatusFromGit(git)).toBeNull();
    expect(todoStatusFromGit({ ...git, pr: { number: 3, url: "https://github.com/acme/app/pull/3", state: "open", draft: false } })).toBe("todo");
    expect(todoStatusFromGit({ ...git, checks: "failing", pr: { number: 3, url: "https://github.com/acme/app/pull/3", state: "open", draft: false } })).toBe("needs_revision");
    expect(todoStatusFromGit({ ...git, pr: { number: 3, url: "https://github.com/acme/app/pull/3", state: "closed", draft: false } })).toBe("needs_revision");
    expect(todoStatusFromGit({ ...git, pr: { number: 3, url: "https://github.com/acme/app/pull/3", state: "merged", draft: false } })).toBe("done");
  });

  test("a to-do that needs a manual check waits for it after the merge", () => {
    const merged = { ...git, pr: { number: 3, url: "https://github.com/acme/app/pull/3", state: "merged" as const, draft: false } };
    const open = { ...git, pr: { number: 3, url: "https://github.com/acme/app/pull/3", state: "open" as const, draft: false } };
    expect(todoStatusAfterGit({ status: "todo", requires_manual_check: true }, merged)).toBe("awaiting_check");
    expect(todoStatusAfterGit({ status: "done", requires_manual_check: true }, merged)).toBe("done");
    expect(todoStatusAfterGit({ status: "awaiting_check", requires_manual_check: true }, open)).toBe("awaiting_check");
    expect(todoStatusAfterGit({ status: "todo", requires_manual_check: false }, merged)).toBe("done");
  });

  test("done (reported) until a merged PR verifies it", () => {
    expect(todoGitLabel("done", null)).toBe("done_reported");
    expect(todoGitLabel("done", git)).toBe("done_reported");
    expect(todoGitLabel("done", { ...git, pr: { number: 3, url: "https://github.com/acme/app/pull/3", state: "merged", draft: false } })).toBe("done_verified");
    expect(todoGitLabel("todo", git)).toBe("in_progress");
    expect(todoGitLabel("todo", { ...git, branch_exists: false })).toBe("branch_removed");
    expect(todoGitLabel("todo", null)).toBeNull();
  });

  test("branch names, issue references, trailers, and no-reply addresses", () => {
    expect(todoBranchName("kd/", { id: "login-form", title: "Login form: email + SSO" }, 12)).toBe("kd/12-login-form-email-sso");
    expect(todoBranchName("kd/", { id: "todo-abc123", title: "Fix it" }, null)).toBe("kd/fix-it-abc123");
    expect(issueReference({ linked_issue_number: 7, closes_issue: false })).toBe("Refs #7");
    expect(issueReference({ linked_issue_number: 7, closes_issue: true })).toBe("Closes #7");
    expect(issueReference({ linked_issue_number: null, closes_issue: true })).toBeNull();
    expect(commitTrailers({ session_id: "s1", todo_id: "t1", requested_by_login: "mo" })).toEqual(["Konductor-Session: s1", "Konductor-Todo: t1", "Requested-by: @mo"]);
    expect(noReplyEmail({ id: 9, login: "mo" })).toBe("9+mo@users.noreply.github.com");
  });

  test("issue references parse from #N, owner/name#N, and URLs", () => {
    expect(parseIssueReference("#12", "acme/app")).toEqual({ repo: "acme/app", number: 12 });
    expect(parseIssueReference("12", "acme/app")).toEqual({ repo: "acme/app", number: 12 });
    expect(parseIssueReference("other/lib#4", "acme/app")).toEqual({ repo: "other/lib", number: 4 });
    expect(parseIssueReference("https://github.com/acme/app/issues/99", null)).toEqual({ repo: "acme/app", number: 99 });
    expect(parseIssueReference("#12", null)).toBeNull();
    expect(parseIssueReference("nonsense", "acme/app")).toBeNull();
  });

  test("checks roll up: any failure fails, anything running is pending", () => {
    expect(rollupChecks([])).toBeNull();
    expect(rollupChecks([{ status: "completed", conclusion: "success" }, { status: "in_progress", conclusion: null }])).toBe("pending");
    expect(rollupChecks([{ status: "completed", conclusion: "success" }, { status: "in_progress", conclusion: null }, { status: "completed", conclusion: "failure" }])).toBe("failing");
    expect(rollupChecks([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "skipped" }])).toBe("passing");
  });

  test("trailers parse from the last paragraph of a commit message", () => {
    expect(parseTrailers("Add login\n\nBody text.\n\nKonductor-Session: s1\nKonductor-Todo: t1\nRequested-by: @mo")).toEqual({
      "Requested-by": "@mo", "Konductor-Todo": "t1", "Konductor-Session": "s1",
    });
    expect(parseTrailers("Plain message")).toEqual({});
  });
});

const WORKER = fileURLToPath(new URL("./test/sync.worker.ts", import.meta.url));
let root: string;
let out: Record<string, any>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "konductor-github-"));
  const home = join(root, "home");
  await mkdir(home);
  const proc = Bun.spawn([process.execPath, "run", WORKER, root], { env: { ...process.env, KONDUCTOR_HOME: home, KONDUCTOR_GITHUB_NO_GH: "1", KONDUCTOR_GITHUB_TOKEN: "", GITHUB_TOKEN: "", GH_TOKEN: "" }, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`worker failed (${code}): ${stderr}`);
  out = JSON.parse(stdout.trim().split("\n").at(-1)!);
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("sync", () => {
  test("webhooks need a valid signature and are deduped by delivery id", () => {
    expect(out["bad_signature"]).toBe(401);
    expect(out["first"]).toMatchObject({ status: 200, body: { detail: "Applied to 1 project(s)." } });
    expect(out["replay"]).toMatchObject({ status: 200, body: { detail: "Already processed." } });
    expect(out["deliveries"]).toBe(1);
  });

  test("issue links survive whole-snapshot writes and pick up GitHub state", () => {
    expect(out["after_rewrite"]).toMatchObject({ number: 12, state: "closed", state_reason: "completed" });
    expect(out["feature_status_after_close"]).toBe("todo");
  });

  test("a reopened issue moves a done feature back to needs revision", () => {
    expect(out["reopened"]).toMatchObject({ status: "needs_revision", github_issue: { state: "open", state_reason: "reopened" } });
  });

  test("a GitHub title edit renames the feature", () => {
    expect(out["renamed"]).toBe("Sign in with SSO");
  });

  test("PR and CI events drive to-do status", () => {
    expect(out["pr_opened"]).toMatchObject({ status: "todo", git: { pr: { number: 5, state: "open" } } });
    expect(out["ci_failing"]).toMatchObject({ status: "needs_revision", git: { checks: "failing" } });
    expect(out["merged"]).toMatchObject({ status: "done", git: { pr: { state: "merged" } } });
  });

  test("trailers tie pushed commits to sessions; branch deletion without a PR is reported", () => {
    expect(out["sessions"]).toEqual(["sess-1"]);
    expect(out["branch_removed"]).toMatchObject({ status: "todo", git: { branch_exists: false } });
  });

  test("resync reads with conditional requests and applies what changed", () => {
    expect(out["resync"]).toMatchObject({ issues: 1, errors: [] });
    expect(out["resync_again"]).toMatchObject({ issues: 0, errors: [] });
    expect(out["resync_etag_sent"]).toBe(true);
    expect(out["feed"]).toContain("Issue #12 closed as completed");
  });
});
