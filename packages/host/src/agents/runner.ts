import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  TERMINAL_TASK_RUN_STATUSES,
  bareToolName,
  validateTaskInputs,
  type Actor,
  type PersistentAgent,
  type SessionEvent,
  type TaskChannelRef,
  type TaskCheckResult,
  type TaskEvalCase,
  type TaskMode,
  type TaskRun,
  type TaskRunOutput,
  type TaskRunTrigger,
  type TaskTemplate,
} from "@konductor/schema";
import {
  createTaskRun,
  getProject,
  getSession,
  getTaskRun,
  getTaskTemplateVersion,
  listTaskRuns,
  readConfig,
  readTodo,
  recordTaskTemplateVersion,
  subscribe,
  updateTaskRun,
} from "@konductor/store";
import { HostApiError } from "../errors.js";
import type { AutoPermission, SessionSupervisor } from "../sessions/supervisor.js";
import { chatMemoryKey, taskBrief } from "./brief.js";
import { decideToolPermission, loadTemplate } from "./templates.js";

/**
 * Runs task templates on the session engine. A run collects its inputs (asking in
 * chat for anything missing), launches a session with the template's brief and tool
 * rules, waits for the agent's `task_report`, runs the checks, hands failures back
 * to the agent up to `max_check_retries` times, writes doc-page outputs, and ends
 * in a report. Every run is pinned to the template body it started from.
 */

export type TaskReport = {
  summary: string;
  outputs: Array<Partial<TaskRunOutput> & { kind: TaskRunOutput["kind"] }>;
  checks: Array<{ name: string; ok: boolean; evidence: string }>;
};

export type TaskRunEvent =
  | { kind: "needs_input"; run: TaskRun; field: string; prompt: string; options: string[] | null }
  | { kind: "started"; run: TaskRun }
  | { kind: "retrying"; run: TaskRun; failures: TaskCheckResult[] }
  | { kind: "finished"; run: TaskRun };

export type StartTaskInput = {
  projectId: string;
  templateId: string;
  inputs?: Record<string, unknown>;
  trigger: Partial<TaskRunTrigger> & { kind: TaskRunTrigger["kind"] };
  agent?: PersistentAgent | null;
  mode?: TaskMode;
  evalCase?: TaskEvalCase | null;
  /** Chat place the run belongs to, for asking inputs and reporting. */
  channel?: TaskChannelRef | null;
  /** Shown in the brief as who asked. */
  requesterLabel?: string | null;
};

type Supervisor = Pick<SessionSupervisor, "launch" | "send" | "stop" | "liveBySession">;

type Watch = {
  runId: string;
  report: TaskReport | null;
  nudged: boolean;
  evaluating: boolean;
  unsubscribe: () => void;
  deadline: ReturnType<typeof setTimeout> | null;
  rules: AutoPermission;
};

export const TASK_REPORT_NUDGE = "You stopped without calling task_report. Call it now with your summary, outputs, and evidence for each check.";

function inputPrompt(template: TaskTemplate, field: string): { prompt: string; options: string[] | null } {
  const spec = template.inputs[field]!;
  const what = spec.description ? `${field} (${spec.description})` : field;
  switch (spec.type) {
    case "files": return { prompt: `Send ${what}${spec.accept?.length ? ` as ${spec.accept.join(", ")}` : ""}.`, options: null };
    case "boolean": return { prompt: `${what}?`, options: ["yes", "no"] };
    case "enum": return { prompt: `Pick ${what}.`, options: spec.options ?? [] };
    default: return { prompt: `What is ${what}?`, options: null };
  }
}

function asReport(input: unknown): TaskReport | null {
  if (!input || typeof input !== "object") return null;
  const value = input as Record<string, unknown>;
  const outputs = Array.isArray(value["outputs"]) ? value["outputs"] : [];
  const checks = Array.isArray(value["checks"]) ? value["checks"] : [];
  return {
    summary: typeof value["summary"] === "string" ? value["summary"] : "",
    outputs: outputs.filter((item): item is TaskReport["outputs"][number] => Boolean(item && typeof item === "object" && typeof (item as { kind?: unknown }).kind === "string")),
    checks: checks
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => ({ name: String(item["name"] ?? ""), ok: item["ok"] === true, evidence: String(item["evidence"] ?? "") })),
  };
}

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const MODE_TRUST = { shadow: 0, gated: 1, autonomous: 2 } as const;

/** A run may be more careful than its template, never more trusting. */
export function cappedMode(requested: TaskMode | null, allowed: TaskMode): TaskMode {
  if (!requested) return allowed;
  return MODE_TRUST[requested] <= MODE_TRUST[allowed] ? requested : allowed;
}

export class TaskRunner {
  private readonly watches = new Map<string, Watch>();
  private listeners: Array<(event: TaskRunEvent) => Promise<void> | void> = [];

  constructor(private readonly supervisor: Supervisor, private readonly options: {
    /** Refuse a launch over an agent's daily or monthly budget; returns the reason. */
    budgetGuard?: (agent: PersistentAgent) => Promise<string | null>;
  } = {}) {}

  onEvent(listener: (event: TaskRunEvent) => Promise<void> | void): () => void {
    this.listeners.push(listener);
    return () => { this.listeners = this.listeners.filter((item) => item !== listener); };
  }

  private async emit(event: TaskRunEvent): Promise<void> {
    for (const listener of this.listeners) {
      try {
        await listener(event);
      } catch (error) {
        process.stderr.write(`[konductor tasks] listener failed: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  }

  /** Tool rules of a live task session, so a resumed run keeps them. */
  sessionPermissions(sessionId: string): AutoPermission | null {
    return this.watches.get(sessionId)?.rules ?? null;
  }

  isTaskSession(sessionId: string): boolean {
    return this.watches.has(sessionId);
  }

  private async repo(projectId: string): Promise<{ repoPath: string; config: Awaited<ReturnType<typeof readConfig>> }> {
    const entry = await getProject(projectId);
    if (!entry) throw new HostApiError(`Project ${projectId} not found.`, { status: 404, code: "PROJECT_NOT_FOUND" });
    return { repoPath: entry.repo_path, config: await readConfig(entry.repo_path) };
  }

  private async pinned(run: TaskRun): Promise<TaskTemplate> {
    const template = await getTaskTemplateVersion(run.project_id, run.template_id, run.template_hash);
    if (!template) throw new HostApiError(`The template body run ${run.id} was pinned to is gone.`, { status: 409, code: "TASK_TEMPLATE_NOT_FOUND" });
    return template;
  }

  async start(input: StartTaskInput): Promise<TaskRun> {
    const { repoPath } = await this.repo(input.projectId);
    const template = await loadTemplate(repoPath, input.templateId);
    if (input.agent && !input.agent.tasks.includes(template.id) && input.trigger.kind !== "manual" && input.trigger.kind !== "eval") {
      throw new HostApiError(`${input.agent.name} does not run ${template.id}.`, { status: 403, code: "TASK_TEMPLATE_NOT_FOUND" });
    }
    const hash = await recordTaskTemplateVersion(input.projectId, template);
    const checked = validateTaskInputs(template, input.inputs ?? {});
    if (checked.errors.length) {
      throw new HostApiError(checked.errors.join(" "), { status: 400, code: "TASK_INPUTS_INVALID" });
    }
    // Without a chat to ask in, missing inputs are the caller's mistake, not a run.
    if (checked.missing.length && !(input.channel ?? input.trigger.channel)) {
      throw new HostApiError(`Missing inputs: ${checked.missing.join(", ")}.`, { status: 400, code: "TASK_INPUTS_INVALID" });
    }
    let run = await createTaskRun({
      project_id: input.projectId,
      template_id: template.id,
      template_version: template.version,
      template_hash: hash,
      agent_id: input.agent?.id ?? null,
      trigger: {
        kind: input.trigger.kind,
        user_id: input.trigger.user_id ?? null,
        label: input.trigger.label ?? input.requesterLabel ?? null,
        channel: input.channel ?? input.trigger.channel ?? null,
      },
      mode: cappedMode(input.mode ?? null, input.evalCase ? "shadow" : template.mode),
      inputs: checked.values,
      missing_inputs: checked.missing,
      status: checked.missing.length ? "collecting_inputs" : "running",
      eval_case: input.evalCase?.name ?? null,
    });
    if (checked.missing.length) {
      const field = checked.missing[0]!;
      await this.emit({ kind: "needs_input", run, field, ...inputPrompt(template, field) });
      return run;
    }
    return this.launch(run, template, input.agent ?? null, input.evalCase ?? null);
  }

  /** Answers to a run's questions in chat; launches once nothing required is missing. */
  async provideInputs(runId: string, values: Record<string, unknown>, agent: PersistentAgent | null): Promise<{ run: TaskRun; errors: string[] }> {
    const run = await getTaskRun(runId);
    if (!run) throw new HostApiError(`Task run ${runId} not found.`, { status: 404, code: "TASK_RUN_NOT_FOUND" });
    if (run.status !== "collecting_inputs") return { run, errors: [] };
    const template = await this.pinned(run);
    const checked = validateTaskInputs(template, { ...run.inputs, ...values });
    if (checked.errors.length) return { run, errors: checked.errors };
    const next = (await updateTaskRun(runId, { inputs: checked.values, missing_inputs: checked.missing }))!;
    if (checked.missing.length) {
      const field = checked.missing[0]!;
      await this.emit({ kind: "needs_input", run: next, field, ...inputPrompt(template, field) });
      return { run: next, errors: [] };
    }
    return { run: await this.launch((await updateTaskRun(runId, { status: "running" }))!, template, agent, null), errors: [] };
  }

  private async launch(run: TaskRun, template: TaskTemplate, agent: PersistentAgent | null, evalCase: TaskEvalCase | null): Promise<TaskRun> {
    const { repoPath, config } = await this.repo(run.project_id);
    if (agent && this.options.budgetGuard) {
      const refusal = await this.options.budgetGuard(agent);
      if (refusal) return this.finish(run.id, { status: "failed", error: refusal });
    }
    const channel = run.trigger.channel;
    const rules: AutoPermission = (request) => decideToolPermission(
      { tools: template.tools, approvals: template.approvals, mode: run.mode },
      request.tool_name ?? "",
    );
    const actor: Actor | null = run.trigger.user_id || run.trigger.label
      ? { kind: "human", user_id: run.trigger.user_id, token_id: null, on_behalf_of_user_id: null, label: run.trigger.label }
      : null;
    const budgets = [template.budget.usd, agent?.budget.per_run_usd ?? undefined].filter((value): value is number => typeof value === "number");
    const profileId = template.profile_id ?? agent?.profile_id ?? undefined;
    let sessionId: string;
    try {
      const brief = await taskBrief({
        repoPath,
        projectId: run.project_id,
        config,
        template,
        inputs: run.inputs,
        mode: run.mode,
        agent,
        chatKey: channel ? chatMemoryKey(channel.bot_id, channel.chat_id) : null,
        requester: run.trigger.label,
        evalCase,
      });
      const { session } = await this.supervisor.launch(run.project_id, {
        ...(profileId ? { profile_id: profileId } : {}),
        prompt: `Task ${template.id} v${template.version}`,
        title: `${template.title ?? template.id}${evalCase ? ` · eval ${evalCase.name}` : ""}`,
        visibility: "project",
        owner_user_id: run.trigger.user_id,
        actor,
        source: "dashboard",
        // `none` leaves the kind to the profile or instance default; tools stay closed.
        ...(template.environment !== "none" ? { environment_kind: template.environment } : {}),
        ...(budgets.length ? { max_budget_usd: Math.min(...budgets) } : {}),
      }, { brief, permissionMode: "ask", autoPermission: rules, actor });
      sessionId = session.id;
    } catch (error) {
      return this.finish(run.id, { status: "failed", error: error instanceof Error ? error.message : String(error) });
    }
    const started = (await updateTaskRun(run.id, { session_id: sessionId, status: "running", started_at: new Date().toISOString() }))!;
    this.watch(started, rules, template);
    await this.emit({ kind: "started", run: started });
    return started;
  }

  private watch(run: TaskRun, rules: AutoPermission, template: TaskTemplate): void {
    const sessionId = run.session_id!;
    const watch: Watch = {
      runId: run.id,
      report: null,
      nudged: false,
      evaluating: false,
      rules,
      unsubscribe: () => {},
      deadline: template.budget.minutes
        ? setTimeout(() => void this.timeUp(run.id), template.budget.minutes * 60_000)
        : null,
    };
    watch.unsubscribe = subscribe(sessionId, (events) => void this.onEvents(sessionId, events));
    this.watches.set(sessionId, watch);
  }

  private unwatch(sessionId: string): void {
    const watch = this.watches.get(sessionId);
    if (!watch) return;
    watch.unsubscribe();
    if (watch.deadline) clearTimeout(watch.deadline);
    this.watches.delete(sessionId);
  }

  private async timeUp(runId: string): Promise<void> {
    const run = await getTaskRun(runId);
    if (!run || TERMINAL_TASK_RUN_STATUSES.includes(run.status) || !run.session_id) return;
    this.unwatch(run.session_id);
    await this.supervisor.stop(run.session_id, "suspend").catch(() => {});
    await this.finish(runId, { status: "failed", error: "The run used its time budget." });
  }

  private async onEvents(sessionId: string, events: SessionEvent[]): Promise<void> {
    const watch = this.watches.get(sessionId);
    if (!watch) return;
    for (const event of events) {
      const payload = event.payload;
      if (payload.type === "tool.started" && bareToolName(payload.name) === "task_report") {
        watch.report = asReport(payload.input);
      }
      if (payload.type === "turn.completed" && !watch.evaluating) {
        if (watch.report) {
          watch.evaluating = true;
          const report = watch.report;
          watch.report = null;
          await this.evaluate(sessionId, watch.runId, report).finally(() => { watch.evaluating = false; });
        } else if (!watch.nudged) {
          watch.nudged = true;
          await this.supervisor.send(sessionId, TASK_REPORT_NUDGE, "konductor").catch(() => {});
        } else {
          this.unwatch(sessionId);
          await this.supervisor.stop(sessionId, "suspend").catch(() => {});
          await this.finish(watch.runId, { status: "failed", error: "The agent finished without reporting." });
        }
      }
      // A takeover hands the run to a person's terminal; the watch stays.
      if (payload.type === "run.ended" && payload.outcome !== "handed_off" && !watch.evaluating) {
        const run = await getTaskRun(watch.runId);
        if (run && !TERMINAL_TASK_RUN_STATUSES.includes(run.status)) {
          this.unwatch(sessionId);
          await this.finish(watch.runId, payload.outcome === "stopped"
            ? { status: "stopped" }
            : { status: "failed", error: payload.error ?? "The session ended before the run reported." });
        }
      }
    }
  }

  /** Run the checks against a report; retry, fail, or finish the run. */
  async evaluate(sessionId: string, runId: string, report: TaskReport): Promise<TaskRun | null> {
    const run = await getTaskRun(runId);
    if (!run || TERMINAL_TASK_RUN_STATUSES.includes(run.status)) return run;
    await updateTaskRun(runId, { status: "checking" });
    const template = await this.pinned(run);
    const { repoPath } = await this.repo(run.project_id);
    const results: TaskCheckResult[] = [];
    const evalCase = run.eval_case ? template.evals.find((item) => item.name === run.eval_case) ?? null : null;
    const criteria = [
      ...template.checks.filter((check) => check.kind === "criterion").map((check) => check.name),
      ...(evalCase?.expect ?? []),
    ];
    for (const name of criteria) {
      const claim = report.checks.find((item) => normalize(item.name) === normalize(name));
      results.push(claim && claim.ok && claim.evidence.trim()
        ? { name, kind: "criterion", ok: true, detail: claim.evidence.slice(0, 1000) }
        : { name, kind: "criterion", ok: false, detail: claim ? (claim.ok ? "No evidence given." : claim.evidence || "The agent says it does not hold.") : "Not reported." });
    }
    const live = this.supervisor.liveBySession(sessionId);
    for (const check of template.checks) {
      if (check.kind !== "command") continue;
      const environment = live?.environment;
      if (!environment) {
        results.push({ name: check.name, kind: "command", ok: false, detail: "No environment to run the command in." });
        continue;
      }
      const result = await environment.handle.exec(["sh", "-c", check.command], {
        ...(environment.record.workdir ? { cwd: environment.record.workdir } : {}),
        timeoutMs: check.timeout_seconds * 1000,
      }).catch((error: unknown) => ({ code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) }));
      const output = `${result.stdout}\n${result.stderr}`.trim();
      results.push({ name: check.name, kind: "command", ok: result.code === 0, detail: `exit ${result.code ?? "?"}${output ? `\n${output.slice(-1200)}` : ""}` });
    }
    const outputs: TaskRunOutput[] = report.outputs.map((output) => ({
      kind: output.kind,
      ref: output.ref ?? null,
      title: output.title ?? null,
      url: output.url ?? null,
      text: output.text ?? null,
    }));
    if (run.mode !== "shadow") {
      for (const output of outputs.filter((item) => item.kind === "todo" && item.ref)) {
        const exists = await readTodo(repoPath, output.ref!).catch(() => null);
        if (!exists) results.push({ name: `to-do ${output.ref} exists`, kind: "criterion", ok: false, detail: "No such to-do." });
      }
    }
    for (const output of outputs.filter((item) => item.kind === "doc_page")) {
      if (!output.ref || !docPath(repoPath, output.ref)) results.push({ name: `doc page ${output.ref ?? "(no path)"}`, kind: "criterion", ok: false, detail: "Doc pages need a Markdown path under docs/." });
    }
    const unexpected = outputs.filter((output) => !template.outputs.includes(output.kind));
    if (unexpected.length) results.push({ name: "outputs match the template", kind: "criterion", ok: false, detail: `Not expected: ${unexpected.map((item) => item.kind).join(", ")}.` });

    const failures = results.filter((result) => !result.ok);
    if (failures.length && run.attempts < template.max_check_retries) {
      const retrying = (await updateTaskRun(runId, { status: "retrying", attempts: run.attempts + 1, checks: results, summary: report.summary }))!;
      await this.emit({ kind: "retrying", run: retrying, failures });
      await this.supervisor.send(sessionId, [
        "Some checks did not pass. Fix these, then call task_report again:",
        ...failures.map((failure) => `- ${failure.name}: ${failure.detail.split("\n").slice(0, 8).join("\n  ")}`),
      ].join("\n"), "konductor").catch(() => {});
      await updateTaskRun(runId, { status: "running" });
      return retrying;
    }
    this.unwatch(sessionId);
    if (!failures.length && run.mode !== "shadow") {
      for (const output of outputs.filter((item) => item.kind === "doc_page" && item.text)) {
        const path = docPath(repoPath, output.ref!)!;
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, output.text!.endsWith("\n") ? output.text! : `${output.text}\n`);
      }
    }
    const session = await getSession(sessionId);
    await this.supervisor.stop(sessionId, "suspend").catch(() => {});
    return this.finish(runId, {
      status: failures.length ? "failed" : "succeeded",
      checks: results,
      outputs,
      summary: report.summary,
      error: failures.length ? `${failures.length} check${failures.length === 1 ? "" : "s"} failed.` : null,
      cost_usd: session?.usage.cost_usd ?? null,
    });
  }

  private async finish(runId: string, patch: Partial<TaskRun>): Promise<TaskRun> {
    const run = (await updateTaskRun(runId, { ...patch, ended_at: new Date().toISOString() }))!;
    await this.emit({ kind: "finished", run });
    return run;
  }

  async stopRun(runId: string, actor: Actor | null = null): Promise<TaskRun> {
    const run = await getTaskRun(runId);
    if (!run) throw new HostApiError(`Task run ${runId} not found.`, { status: 404, code: "TASK_RUN_NOT_FOUND" });
    if (TERMINAL_TASK_RUN_STATUSES.includes(run.status)) return run;
    if (run.session_id) {
      this.unwatch(run.session_id);
      await this.supervisor.stop(run.session_id, "suspend", actor).catch(() => {});
    }
    return this.finish(runId, { status: "stopped" });
  }

  /** After a restart no run is being watched: open runs with a session end as failed. */
  async recover(): Promise<void> {
    for (const run of await listTaskRuns({ status: ["running", "checking", "retrying"], limit: 1000 })) {
      await updateTaskRun(run.id, { status: "failed", error: "The host restarted during this run.", ended_at: new Date().toISOString() });
    }
  }

  stopAll(): void {
    for (const sessionId of [...this.watches.keys()]) this.unwatch(sessionId);
  }
}

/** A doc page path under `docs/`, ending in .md, inside the repository; null otherwise. */
export function docPath(repoPath: string, ref: string): string | null {
  if (!/^docs\/.+\.md$/i.test(ref)) return null;
  const root = resolve(repoPath);
  const path = resolve(root, ref);
  if (!path.startsWith(join(root, "docs") + sep)) return null;
  return path;
}

