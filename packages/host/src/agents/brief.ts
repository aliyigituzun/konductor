import { searchMemory } from "@konductor/store";
import type { KonductorConfig, MemoryEntry, PersistentAgent, TaskEvalCase, TaskMode, TaskTemplate } from "@konductor/schema";
import { projectMemoryBlock } from "../prompt.js";
import { readSkill } from "./templates.js";

/**
 * Briefs for persistent agents: one for a task-template run, one for a free-form
 * conversation. Both open with the agent's identity, carry the memory scopes it
 * reads (agent, chat, project), and stay short: structure lives in the template.
 */

const SKILL_INLINE_CHARS = 8000;

export function chatMemoryKey(botId: string, chatId: string): string {
  return `${botId}:${chatId}`;
}

function entries(title: string, list: MemoryEntry[]): string | null {
  if (list.length === 0) return null;
  return [`### ${title}`, ...list.slice(0, 15).map((entry) => `- ${entry.title}: ${entry.body.replace(/\s+/g, " ").slice(0, 400)}`)].join("\n");
}

/** Memory the agent reads: its own entries, this chat's, then the project digest. */
export async function agentMemoryBlock(input: { projectId: string; agent: PersistentAgent | null; chatKey: string | null; config: KonductorConfig | null }): Promise<string> {
  const parts: string[] = [];
  const { agent } = input;
  try {
    if (agent?.memory.agent) {
      const own = entries(`Your memory (tag agent:${agent.id})`, await searchMemory(input.projectId, { tags: [`agent:${agent.id}`], limit: 15 }));
      if (own) parts.push(own);
    }
    if (agent?.memory.chat && input.chatKey) {
      const chat = entries(`This chat (tag chat:${input.chatKey})`, await searchMemory(input.projectId, { tags: [`chat:${input.chatKey}`], limit: 15 }));
      if (chat) parts.push(chat);
    }
  } catch {
    // Memory is a module; when it is off there is nothing to read.
  }
  if (!agent || agent.memory.project) {
    const project = await projectMemoryBlock(input.projectId, input.config?.memory);
    if (project) parts.push(project);
  }
  if (agent) {
    parts.push([
      "To remember something, call memory_write with tags:",
      `- agent:${agent.id} for what you should know everywhere`,
      ...(input.chatKey ? [`- chat:${input.chatKey} for what only matters in this chat`] : []),
      "- no agent or chat tag for facts about the project itself.",
    ].join("\n"));
  }
  return parts.length ? ["## Memory", ...parts].join("\n\n") : "";
}

function identityBlock(agent: PersistentAgent | null): string | null {
  if (!agent) return null;
  return [`You are ${agent.name}, a persistent Konductor agent.`, agent.soul.trim()].filter(Boolean).join("\n\n");
}

function modeLine(mode: TaskMode): string {
  switch (mode) {
    case "shadow": return "Shadow run: work out the outputs and report them, but create nothing. Every write is refused; describe what you would create in task_report.";
    case "gated": return "Gated run: every action that changes something waits for a person's approval. Ask once, then continue with other work while you wait.";
    case "autonomous": return "Autonomous run: approvals are needed only where the template lists them.";
  }
}

const OUTPUT_HOWTO: Record<string, string> = {
  todo: "todo: create it with create_todo and report its id as ref.",
  doc_page: "doc_page: put the Markdown in text and a path under docs/ in ref; Konductor writes the file.",
  pull_request: "pull_request: push your branch and ask with request_action (git.pull_request); report the PR URL.",
  chat_message: "chat_message: put the message in text; Konductor posts it where the run started.",
  decision: "decision: create it with create_decision and report its id as ref.",
  preview: "preview: ask with request_action (review.publish) and report the preview id.",
  asset_variation: "asset_variation: add it with add_asset_variation and report its id.",
};

function inputValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => `\n  - ${String(item)}`).join("");
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.includes("\n") ? `\n${text.split("\n").map((line) => `  ${line}`).join("\n")}` : ` ${text}`;
}

export async function taskBrief(input: {
  repoPath: string;
  projectId: string;
  config: KonductorConfig | null;
  template: TaskTemplate;
  inputs: Record<string, unknown>;
  mode: TaskMode;
  agent: PersistentAgent | null;
  chatKey: string | null;
  requester: string | null;
  evalCase?: TaskEvalCase | null;
}): Promise<string> {
  const { template } = input;
  const sections: string[] = [];
  const identity = identityBlock(input.agent);
  if (identity) sections.push(identity);
  sections.push([
    `# Task: ${template.title ?? template.id} (${template.id} v${template.version})`,
    template.description ?? "",
    input.requester ? `Requested by ${input.requester}.` : "",
    template.instructions.trim(),
  ].filter(Boolean).join("\n\n"));

  const inputLines = Object.entries(input.inputs).map(([name, value]) => {
    const field = template.inputs[name];
    return `- ${name}${field?.description ? ` (${field.description})` : ""}:${inputValue(value)}`;
  });
  if (inputLines.length) sections.push(["## Inputs", ...inputLines].join("\n"));

  const context: string[] = [];
  if (template.context.paths.length) context.push(`Read first: ${template.context.paths.join(", ")}`);
  if (template.context.docs.length) context.push(`Docs pages: ${template.context.docs.join(", ")}`);
  if (template.context.connectors.length) context.push(`Connectors this task expects: ${template.context.connectors.join(", ")}`);
  if (context.length) sections.push(["## Context", ...context.map((line) => `- ${line}`)].join("\n"));

  for (const name of template.skills) {
    const skill = await readSkill(input.repoPath, name);
    if (!skill) continue;
    sections.push(skill.body.length <= SKILL_INLINE_CHARS
      ? `## Skill: ${name}\n${skill.body.trim()}`
      : `## Skill: ${name}\nRead ${skill.path} before you start${skill.description ? ` (${skill.description})` : ""}.`);
  }

  sections.push([
    "## What you may do",
    modeLine(input.mode),
    `Tools: ${template.tools.length ? template.tools.join(", ") : "none beyond reading your context"}. Anything else is refused.`,
    template.environment === "none" ? "There is no workspace for this task: do not edit files or run commands." : `You work in a ${template.environment} environment.`,
    template.budget.usd ? `Budget: about $${template.budget.usd}.` : "",
    template.budget.minutes ? `Time: ${template.budget.minutes} minutes, then the run is stopped.` : "",
  ].filter(Boolean).join("\n"));

  sections.push(["## Outputs", ...template.outputs.map((kind) => `- ${OUTPUT_HOWTO[kind] ?? kind}`)].join("\n"));

  const criteria = [
    ...template.checks.filter((check) => check.kind === "criterion").map((check) => check.name),
    ...(input.evalCase?.expect ?? []),
  ];
  const commands = template.checks.filter((check) => check.kind === "command").map((check) => check.kind === "command" ? check.command : "");
  if (criteria.length || commands.length) {
    sections.push([
      "## Checks",
      ...criteria.map((name) => `- ${name} (prove it with evidence)`),
      ...commands.map((command) => `- Konductor runs \`${command}\` after you report; it must pass.`),
    ].join("\n"));
  }

  sections.push([
    "## Finish",
    "When the work is done, call task_report once with a summary, every output, and for each check: its name exactly as listed, ok, and evidence. Do not write progress reports anywhere else.",
  ].join("\n"));

  const memory = await agentMemoryBlock({ projectId: input.projectId, agent: input.agent, chatKey: input.chatKey, config: input.config });
  if (template.context.memory && memory) sections.push(memory);
  return sections.join("\n\n");
}

export async function conversationBrief(input: {
  projectId: string;
  config: KonductorConfig | null;
  agent: PersistentAgent;
  chatKey: string;
  chatTitle: string | null;
  channel: string;
  tasks: Array<{ id: string; title: string; command: string | null }>;
  author: string;
  message: string;
}): Promise<string> {
  const { agent } = input;
  const sections = [
    identityBlock(agent)!,
    [
      "## How you work",
      `You talk with people in ${input.channel}${input.chatTitle ? ` (${input.chatTitle})` : ""}. Replies are chat messages, so keep them chat-sized.`,
      "Write Markdown: **bold**, _italic_, `code`, fenced code blocks, links, bullet lists, and small tables (a few short columns; they show as monospace on a phone). Konductor converts it for the chat app. Skip headings in short answers.",
      "Answer from what you know and can read. Say so when something needs a person or a task run.",
      `Tools you may use: ${agent.access.tools.join(", ") || "none beyond reading your context"}. Anything else is refused.`,
      agent.access.environment === "none" ? "You have no workspace: do not edit files or run commands." : "",
    ].filter(Boolean).join("\n"),
  ];
  if (input.tasks.length) {
    sections.push([
      "## Tasks you can run",
      "When a request matches one, tell the person the command; the run happens in its own thread with checks and a report.",
      ...input.tasks.map((task) => `- ${task.title}${task.command ? ` (/${task.command})` : ` (/run ${task.id})`}`),
    ].join("\n"));
  }
  const memory = await agentMemoryBlock({ projectId: input.projectId, agent, chatKey: input.chatKey, config: input.config });
  if (memory) sections.push(memory);
  sections.push(`## Message from ${input.author}\n${input.message}`);
  return sections.join("\n\n");
}
