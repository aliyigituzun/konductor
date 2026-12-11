import { describe, expect, test } from "bun:test";
import { isGitCommitCall, parseCommitOutput } from "./git-commit.js";

describe("git commit detection", () => {
  test("recognises shell calls that commit", () => {
    expect(isGitCommitCall("Bash", { command: "git add -A && git commit -m 'Tune drain'" })).toBe(true);
    expect(isGitCommitCall("exec_command", { cmd: ["git", "-c", "user.name=x", "commit", "-m", "x"] })).toBe(true);
    expect(isGitCommitCall("Bash", { command: "git status" })).toBe(false);
    expect(isGitCommitCall("Read", { command: "git commit" })).toBe(false);
  });

  test("parses git's summary line", () => {
    expect(parseCommitOutput("[kd/12-stamina-drain 3f2a9c1] Tune stamina drain\n 2 files changed")).toEqual({ sha: "3f2a9c1", message: "Tune stamina drain", branch: "kd/12-stamina-drain" });
    expect(parseCommitOutput("[main (root-commit) abcdef0] Initial commit")).toEqual({ sha: "abcdef0", message: "Initial commit", branch: "main" });
    expect(parseCommitOutput("nothing to commit, working tree clean")).toBeNull();
    expect(parseCommitOutput(null)).toBeNull();
  });
});
