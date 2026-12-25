/**
 * Git pushes seen in a structured session's tool calls, so the host can log them
 * itself instead of asking the agent for progress reports. Terminal (tmux) runs
 * emit no tool events, so they are not covered here.
 */

export type PushedRef = {
  /** Remote branch name, without refs/heads/. */
  branch: string;
  /** Short hashes of the old and new tip; `from` is null for a new branch. */
  from: string | null;
  to: string | null;
  forced: boolean;
};

/** The shell command of a tool call when it runs `git push`, else null. */
export function gitPushCommand(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const raw = (input as Record<string, unknown>)["command"];
  const command = typeof raw === "string" ? raw : Array.isArray(raw) && raw.every((part) => typeof part === "string") ? raw.join(" ") : null;
  if (!command) return null;
  // `git push`, also with options between (`git -C dir push`), but not `git stash push`.
  return /(^|[\s;&|(])git(\s+-{1,2}[\w-]+(=\S+|\s+(?!push\b)\S+)?)*\s+push\b/.test(command) ? command : null;
}

/**
 * Ref updates from `git push` output, e.g.
 *   `   1a2b3c4..5d6e7f8  main -> main`
 *   ` + 1a2b3c4...5d6e7f8 topic -> topic (forced update)`
 *   ` * [new branch]      topic -> topic`
 * Rejected refs (`! [rejected]`) and "Everything up-to-date" yield nothing.
 */
export function parsePushOutput(output: string | null): PushedRef[] {
  if (!output) return [];
  const refs: PushedRef[] = [];
  for (const line of output.split("\n")) {
    const range = /^\s*([+ ])\s*([0-9a-f]{7,40})\.{2,3}([0-9a-f]{7,40})\s+\S+\s+->\s+(\S+)/.exec(line);
    if (range) {
      refs.push({ branch: stripHeads(range[4]!), from: range[2]!, to: range[3]!, forced: range[1] === "+" || line.includes("(forced update)") });
      continue;
    }
    const created = /^\s*\*\s+\[new (?:branch|tag)\]\s+\S+\s+->\s+(\S+)/.exec(line);
    if (created) refs.push({ branch: stripHeads(created[1]!), from: null, to: null, forced: false });
  }
  return refs;
}

function stripHeads(ref: string): string {
  return ref.replace(/^refs\/heads\//, "");
}

/** One feed line for a push: branch, commits, and who prompted the run. */
export function pushMessage(refs: PushedRef[], commits: Map<string, string[]>, author: string | null): string {
  const parts = refs.map((ref) => {
    const lines = commits.get(ref.branch) ?? [];
    const range = ref.from && ref.to ? ` (${ref.from}..${ref.to}${ref.forced ? ", forced" : ""})` : ref.from === null ? " (new branch)" : "";
    const listed = lines.length > 0 ? `: ${lines.slice(0, 5).join("; ")}${lines.length > 5 ? `; +${lines.length - 5} more` : ""}` : "";
    return `${ref.branch}${range}${listed}`;
  });
  return `Pushed ${parts.join(" · ")}${author ? ` for ${author}` : ""}.`;
}
