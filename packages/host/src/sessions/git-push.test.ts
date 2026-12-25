import { expect, test } from "bun:test";
import { gitPushCommand, parsePushOutput, pushMessage } from "./git-push.js";

test("git push commands are recognised in string and argv form, other git commands are not", () => {
  expect(gitPushCommand({ command: "git push origin main" })).toBe("git push origin main");
  expect(gitPushCommand({ command: "npm test && git push -u origin topic" })).not.toBeNull();
  expect(gitPushCommand({ command: "git -C repo push" })).not.toBeNull();
  expect(gitPushCommand({ command: ["git", "push", "--force-with-lease"] })).not.toBeNull();
  expect(gitPushCommand({ command: "git stash push -m wip" })).toBeNull();
  expect(gitPushCommand({ command: "git status" })).toBeNull();
  expect(gitPushCommand({ query: "git push" })).toBeNull();
  expect(gitPushCommand(null)).toBeNull();
});

test("push output yields updated, forced and new refs; rejected and up-to-date yield nothing", () => {
  const output = [
    "To github.com:acme/app.git",
    "   1a2b3c4..5d6e7f8  main -> main",
    " + 0aa11bb...9cc88dd topic -> topic (forced update)",
    " * [new branch]      feature/x -> feature/x",
    " ! [rejected]        stale -> stale (non-fast-forward)",
  ].join("\n");
  expect(parsePushOutput(output)).toEqual([
    { branch: "main", from: "1a2b3c4", to: "5d6e7f8", forced: false },
    { branch: "topic", from: "0aa11bb", to: "9cc88dd", forced: true },
    { branch: "feature/x", from: null, to: null, forced: false },
  ]);
  expect(parsePushOutput("Everything up-to-date")).toEqual([]);
  expect(parsePushOutput(null)).toEqual([]);
});

test("the feed line names branches, commits and who prompted the run", () => {
  const refs = parsePushOutput("   1a2b3c4..5d6e7f8  main -> main\n * [new branch]      x -> x");
  const commits = new Map([["main", ["5d6e7f8 Fix login", "4c4c4c4 Add test"]]]);
  expect(pushMessage(refs, commits, "ali")).toBe("Pushed main (1a2b3c4..5d6e7f8): 5d6e7f8 Fix login; 4c4c4c4 Add test · x (new branch) for ali.");
  expect(pushMessage(refs.slice(0, 1), new Map(), null)).toBe("Pushed main (1a2b3c4..5d6e7f8).");
});
