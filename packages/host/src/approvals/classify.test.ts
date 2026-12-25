import { describe, expect, test } from "bun:test";
import { classifyHarnessAction, protectedBranches, pushTarget } from "./classify.js";

const base = { environment_kind: "docker" as const, protected_branches: ["main", "master"], session_branch: "agent/fix" };
const bash = (command: string, extra: Partial<Parameters<typeof classifyHarnessAction>[0]> = {}) =>
  classifyHarnessAction({ ...base, tool_name: "Bash", tool_input: { command }, ...extra });

describe("pushTarget", () => {
  test("reads the destination branch and force flags", () => {
    expect(pushTarget("git push origin feature")).toEqual({ branch: "feature", force: false });
    expect(pushTarget("git push -u origin HEAD:refs/heads/main")).toEqual({ branch: "main", force: false });
    expect(pushTarget("git push --force origin +topic")).toEqual({ branch: "topic", force: true });
    expect(pushTarget("git push")).toEqual({ branch: null, force: false });
    expect(pushTarget("npm test && git -C repo push origin x")).toEqual({ branch: "x", force: false });
    expect(pushTarget("git status")).toBeNull();
  });
});

describe("classifyHarnessAction", () => {
  test("ordinary work is sandbox work in isolation and a prompt on the host", () => {
    expect(bash("npm test").class).toBe("sandbox.work");
    expect(bash("npm test", { environment_kind: "worktree" }).class).toBe("harness.prompt");
    expect(classifyHarnessAction({ ...base, environment_kind: "local", tool_name: "Edit", tool_input: { file_path: "a.ts" } }).class).toBe("harness.prompt");
  });

  test("pushes split by branch", () => {
    expect(bash("git push origin agent/fix")).toMatchObject({ class: "git.push.branch", target: "agent/fix" });
    expect(bash("git push")).toMatchObject({ class: "git.push.branch", target: "agent/fix" });
    expect(bash("git push origin main").class).toBe("git.push.protected");
    expect(bash("git push --force", { session_branch: null }).class).toBe("git.push.protected");
  });

  test("secrets, pull requests, and egress get their own classes", () => {
    expect(bash("cat ~/.konductor/secrets/host/host-local.key").class).toBe("secrets.read");
    expect(bash("gh pr create --fill").class).toBe("git.pull_request");
    expect(bash("curl -s https://example.com/x")).toMatchObject({ class: "network.egress", target: "example.com" });
    expect(classifyHarnessAction({ ...base, tool_name: "WebFetch", tool_input: { url: "https://docs.example.org/a" } }))
      .toMatchObject({ class: "network.egress", target: "docs.example.org" });
  });
});

test("protectedBranches always includes main and master", () => {
  expect(protectedBranches("develop")).toEqual(["develop", "main", "master"]);
  expect(protectedBranches(null)).toEqual(["main", "master"]);
});

test("global git options do not hide a push", () => {
  expect(pushTarget("git -c user.name=x -C ../repo --no-pager push origin main")).toEqual({ branch: "main", force: false });
  expect(bash("git -C /work push origin main").class).toBe("git.push.protected");
});

test("Konductor's own MCP tools are classed by what they do; destructive ones stay prompts", () => {
  const classOf = (tool_name: string) => classifyHarnessAction({ tool_name, tool_input: {}, environment_kind: "worktree", protected_branches: ["main"], session_branch: null }).class;
  expect(classOf("mcp__konductor__get_current_status")).toBe("konductor.read");
  expect(classOf("mcp__konductor__get_project_context")).toBe("konductor.read");
  expect(classOf("mcp__konductor__update_todo")).toBe("konductor.write.own");
  expect(classOf("mcp__konductor__write_status")).toBe("konductor.write.own");
  expect(classOf("mcp__konductor__resolve_decision")).toBe("harness.prompt");
  expect(classOf("mcp__konductor__delete_asset")).toBe("harness.prompt");
  expect(classOf("mcp__konductor__memory_forget")).toBe("harness.prompt");
  expect(classOf("mcp__konductor__no_such_tool")).toBe("harness.prompt");
  expect(classOf("mcp__other__get_current_status")).toBe("harness.prompt");
});
