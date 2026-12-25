import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import {
  TASK_SKILLS_DIRS,
  TASK_TEMPLATES_DIR,
  TaskTemplateSchema,
  taskToolMatches,
  type AutoPermissionDecision,
  type TaskApprover,
  type TaskTemplate,
} from "@konductor/schema";
import { HostApiError } from "../errors.js";

/**
 * Task templates on disk: `konductor/tasks/<id>.yaml` (or `.yml`, `.json`) in the
 * project repository, and the skill folders they name. Loading never caches: a
 * run reads the file it starts from and is pinned to that body by hash.
 */

export type TemplateFile = { path: string; template: TaskTemplate | null; error: string | null };

function parseFile(path: string, text: string): unknown {
  return path.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
}

function describeError(error: unknown): string {
  if (error && typeof error === "object" && "issues" in error) {
    const issues = (error as { issues: Array<{ path: PropertyKey[]; message: string }> }).issues;
    return issues.map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`).join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

export async function listTemplateFiles(repoPath: string): Promise<TemplateFile[]> {
  const dir = join(repoPath, TASK_TEMPLATES_DIR);
  if (!existsSync(dir)) return [];
  const names = (await readdir(dir)).filter((name) => /\.(ya?ml|json)$/.test(name)).sort();
  return Promise.all(names.map(async (name) => {
    const path = join(dir, name);
    try {
      const template = TaskTemplateSchema.parse(parseFile(path, await readFile(path, "utf-8")));
      const stem = name.replace(/\.(ya?ml|json)$/, "");
      if (template.id !== stem) return { path, template: null, error: `The file is named ${stem} but its id is ${template.id}.` };
      return { path, template, error: null };
    } catch (error) {
      return { path, template: null, error: describeError(error) };
    }
  }));
}

export async function loadTemplate(repoPath: string, id: string): Promise<TaskTemplate> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw new HostApiError(`No task template ${id}.`, { status: 404, code: "TASK_TEMPLATE_NOT_FOUND" });
  for (const ext of ["yaml", "yml", "json"]) {
    const path = join(repoPath, TASK_TEMPLATES_DIR, `${id}.${ext}`);
    if (!existsSync(path)) continue;
    try {
      return TaskTemplateSchema.parse(parseFile(path, await readFile(path, "utf-8")));
    } catch (error) {
      throw new HostApiError(`Task template ${id} is invalid: ${describeError(error)}`, { status: 400, code: "TASK_TEMPLATE_INVALID" });
    }
  }
  throw new HostApiError(`No task template ${id} in ${TASK_TEMPLATES_DIR}/.`, {
    status: 404,
    code: "TASK_TEMPLATE_NOT_FOUND",
    hint: "Create one with `konductor tasks init <starter>` or add a YAML file.",
  });
}

/** A skill's SKILL.md, from the first skills folder that has it. */
export async function readSkill(repoPath: string, name: string): Promise<{ path: string; description: string | null; body: string } | null> {
  for (const dir of TASK_SKILLS_DIRS) {
    const path = join(repoPath, dir, name, "SKILL.md");
    const root = resolve(repoPath);
    if (!resolve(path).startsWith(root + sep)) continue;
    if (!existsSync(path)) continue;
    const body = await readFile(path, "utf-8");
    const description = body.match(/^---[\s\S]*?\ndescription:\s*(.+)\n[\s\S]*?---/)?.[1]?.trim() ?? null;
    return { path: join(dir, name, "SKILL.md"), description, body };
  }
  return null;
}

/** Problems that make a template unusable even though it parses. */
export async function lintTemplate(repoPath: string, template: TaskTemplate): Promise<string[]> {
  const problems: string[] = [];
  for (const skill of template.skills) {
    if (!(await readSkill(repoPath, skill))) problems.push(`Skill ${skill} is missing (looked in ${TASK_SKILLS_DIRS.join(", ")}).`);
  }
  for (const trigger of template.triggers) {
    if (trigger.kind === "upload" && !template.inputs[trigger.input]) problems.push(`Trigger ${trigger.raw} names an input the template does not have.`);
    if (trigger.kind === "upload" && template.inputs[trigger.input]?.type !== "files") problems.push(`Trigger ${trigger.raw} needs a files input.`);
  }
  for (const pattern of Object.keys(template.approvals)) {
    if (!template.tools.some((tool) => tool === pattern || taskToolMatches(tool, pattern) || taskToolMatches(pattern, tool))) {
      problems.push(`Approval for ${pattern} names a tool that is not in tools.`);
    }
  }
  if (template.environment === "none" && template.checks.some((check) => check.kind === "command")) {
    problems.push("Command checks need an environment; with environment none they cannot run.");
  }
  if (template.evals.length === 0) problems.push("No evals: add five to ten real past examples before running it for real.");
  return problems;
}

// ---- starter templates ------------------------------------------------------------------

const STARTERS_DIR = join(import.meta.dir, "starters");

export async function listStarters(): Promise<Array<{ id: string; title: string; description: string }>> {
  if (!existsSync(STARTERS_DIR)) return [];
  const names = (await readdir(STARTERS_DIR)).filter((name) => name.endsWith(".yaml")).sort();
  return Promise.all(names.map(async (name) => {
    const template = TaskTemplateSchema.parse(Bun.YAML.parse(await readFile(join(STARTERS_DIR, name), "utf-8")));
    return { id: template.id, title: template.title ?? template.id, description: template.description ?? "" };
  }));
}

/** Copy a starter (and its skills) into the repository. Refuses to overwrite. */
export async function installStarter(repoPath: string, id: string): Promise<{ template: string; skills: string[] }> {
  const source = join(STARTERS_DIR, `${id}.yaml`);
  if (!/^[a-z0-9-]+$/.test(id) || !existsSync(source)) throw new HostApiError(`No starter template ${id}.`, { status: 404, code: "TASK_TEMPLATE_NOT_FOUND" });
  const target = join(repoPath, TASK_TEMPLATES_DIR, `${id}.yaml`);
  if (existsSync(target)) throw new HostApiError(`${TASK_TEMPLATES_DIR}/${id}.yaml already exists.`, { status: 409, code: "TASK_TEMPLATE_INVALID" });
  await mkdir(join(repoPath, TASK_TEMPLATES_DIR), { recursive: true });
  await writeFile(target, await readFile(source, "utf-8"));
  const skills: string[] = [];
  const skillsSource = join(STARTERS_DIR, "skills");
  const template = TaskTemplateSchema.parse(Bun.YAML.parse(await readFile(source, "utf-8")));
  for (const skill of template.skills) {
    const from = join(skillsSource, skill, "SKILL.md");
    const to = join(repoPath, TASK_SKILLS_DIRS[0], skill, "SKILL.md");
    if (!existsSync(from) || existsSync(to)) continue;
    await mkdir(join(repoPath, TASK_SKILLS_DIRS[0], skill), { recursive: true });
    await writeFile(to, await readFile(from, "utf-8"));
    skills.push(join(TASK_SKILLS_DIRS[0], skill, "SKILL.md"));
  }
  return { template: join(TASK_TEMPLATES_DIR, `${id}.yaml`), skills };
}

// ---- permissions -------------------------------------------------------------------------

/** Tools that only read; everything else counts as an action leaving the sandbox. */
const READ_ONLY = new Set([
  "Read", "Glob", "Grep", "LS", "NotebookRead", "TodoWrite", "WebSearch",
  "get_status_schema", "get_current_status", "get_project_context", "get_prompt_pack", "get_run_context",
  "list_decisions", "memory_search", "memory_get", "session_list", "session_events", "usage_report",
  "approval_status", "get_asset_context", "task_report",
]);

/** Konductor tools every run may use: reading its own context and reporting. */
const ALWAYS_ALLOWED = ["task_report", "get_project_context", "get_run_context", "approval_status", "memory_search", "memory_get"];

export function isReadOnlyTool(toolName: string): boolean {
  const bare = toolName.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "");
  return READ_ONLY.has(toolName) || READ_ONLY.has(bare);
}

export type ToolRules = {
  tools: string[];
  approvals: Record<string, TaskApprover>;
  /** gated asks for every write; shadow denies every write; autonomous asks only where listed. */
  mode: "shadow" | "gated" | "autonomous";
  /** Memory writes stay open for persistent agents in conversation. */
  allowMemoryWrites?: boolean;
};

/**
 * The permission answer for one tool call: allow, deny, or null to ask a person
 * (the approval buttons in chat, or the dashboard).
 */
export function decideToolPermission(rules: ToolRules, toolName: string): AutoPermissionDecision {
  const bare = toolName.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "");
  if (ALWAYS_ALLOWED.includes(bare) && toolName !== bare) return "allow";
  if (rules.allowMemoryWrites && bare === "memory_write" && toolName !== bare) return "allow";
  if (!rules.tools.some((pattern) => taskToolMatches(pattern, toolName))) return "deny";
  if (isReadOnlyTool(toolName)) return "allow";
  if (rules.mode === "shadow") return "deny";
  const approver = Object.entries(rules.approvals).find(([pattern]) => taskToolMatches(pattern, toolName))?.[1];
  if (approver === "requester" || approver === "approver") return null;
  if (approver === "none") return "allow";
  return rules.mode === "gated" ? null : "allow";
}
