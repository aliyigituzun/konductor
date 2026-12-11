/**
 * Recognises a commit from a completed shell tool call, so the session log can carry
 * a `git.commit` event. Only what git itself printed is trusted: the summary line
 * `[branch sha] message` (with an optional `(root-commit)`), which `git commit`
 * writes on success. A failed or unparseable call yields nothing.
 */
export interface DetectedCommit {
  sha: string;
  message: string;
  branch: string | null;
}

const SHELL_TOOLS = new Set(["bash", "shell", "exec", "exec_command", "run_shell_command", "local_shell", "terminal"]);

function commandOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  const value = record["command"] ?? record["cmd"] ?? record["script"];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(String).join(" ");
  return "";
}

/** True when a tool call looks like it runs `git commit`. */
export function isGitCommitCall(name: string, input: unknown): boolean {
  if (!SHELL_TOOLS.has(name.toLowerCase())) return false;
  return /\bgit\b(?:\s+-[cC]\s+\S+)*\s+commit\b/.test(commandOf(input));
}

const SUMMARY = /^\[([^\s\]]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\] (.+)$/m;

export function parseCommitOutput(output: string | null): DetectedCommit | null {
  if (!output) return null;
  const match = SUMMARY.exec(output);
  if (!match) return null;
  const branch = match[1]!;
  return { sha: match[2]!, message: match[3]!.trim(), branch: branch === "detached" ? null : branch };
}
