import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalEnvironmentHandle } from "@konductor/environments";
import { SessionSchema, TodoItemSchema } from "@konductor/schema";
import { pullBody, stampCommits } from "./github.js";

let root: string;
let repo: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "konductor-stamp-"));
  const origin = join(root, "origin.git");
  repo = join(root, "work");
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, "clone", "-q", origin, repo);
  for (const [key, value] of [["user.name", "Agent"], ["user.email", "agent@sandbox"], ["commit.gpgsign", "false"]]) await git(repo, "config", key!, value!);
  await writeFile(join(repo, "README.md"), "base\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "base");
  await git(repo, "push", "-q", "origin", "main");
  await git(repo, "checkout", "-q", "-b", "kd/12-login");
  for (const name of ["a", "b"]) {
    await writeFile(join(repo, `${name}.txt`), `${name}\n`);
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", `add ${name}`);
  }
}, 30_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

test("unpushed agent commits get the requester as author and the Konductor trailers, tree unchanged", async () => {
  const handle = new LocalEnvironmentHandle("env1", repo, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" });
  const treeBefore = await git(repo, "rev-parse", "HEAD^{tree}");
  const trailers = ["Konductor-Session: ses_1", "Konductor-Todo: login", "Requested-by: @mo"];
  const result = await stampCommits(handle, { author: { name: "Mo", email: "9+mo@users.noreply.github.com" }, trailers });
  expect(result).toEqual({ stamped: 2, detail: null });
  expect(await git(repo, "rev-parse", "HEAD^{tree}")).toBe(treeBefore);
  const log = await git(repo, "log", "--format=%an <%ae>|%B%x00", "origin/main..HEAD");
  const commits = log.split("\u0000").map((entry) => entry.trim()).filter(Boolean);
  expect(commits).toHaveLength(2);
  for (const commit of commits) {
    expect(commit.startsWith("Mo <9+mo@users.noreply.github.com>|")).toBe(true);
    for (const trailer of trailers) expect(commit).toContain(trailer);
  }
  // The base commit on origin is never rewritten.
  expect(await git(repo, "log", "-1", "--format=%an", "origin/main")).toBe("Agent");

  // Stamping again is a no-op.
  expect(await stampCommits(handle, { author: { name: "Mo", email: "9+mo@users.noreply.github.com" }, trailers })).toEqual({ stamped: 0, detail: null });
});

test("PR bodies carry the requester, session, and Refs #N by default", () => {
  const session = SessionSchema.parse({
    id: "ses_1", project_id: "p1", profile_id: "claude", adapter_id: "claude_code", title: "Login", transport: "claude_agent_sdk", status: "idle",
    created_at: "2026-12-08T00:00:00.000Z", updated_at: "2026-12-08T00:00:00.000Z",
  });
  const todo = TodoItemSchema.parse({
    id: "login", title: "Login form", status: "todo", description: "Email and SSO.",
    git: { repo: "acme/app", branch: "kd/12-login", base: "main", linked_issue_number: 12 },
  });
  const requester = { display_name: "Mo", github: { login: "mo" } } as never;
  const body = pullBody({ body: "Adds the form.", todo, requester, session, session_url: "https://k.example/?session=ses_1" });
  expect(body).toContain("Adds the form.");
  expect(body).toContain("Email and SSO.");
  expect(body).toContain("Requested by @mo via Konductor");
  expect(body).toContain("Session: https://k.example/?session=ses_1");
  expect(body).toContain("Refs #12");
  expect(pullBody({ body: "", todo: { ...todo, git: { ...todo.git!, closes_issue: true } }, requester: null, session, session_url: null })).toContain("Closes #12");
});
