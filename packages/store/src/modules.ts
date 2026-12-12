import type { Database } from "bun:sqlite";
import {
  BUILTIN_MODULES,
  CORE_VERSION,
  completeModules,
  moduleManifest,
  moduleSwitchProblems,
  satisfiesCoreRange,
  type CompleteProjectModules,
  type ModuleId,
  type ModuleManifest,
  type Session,
} from "@konductor/schema";
import { readConfig, writeConfig } from "./config.js";
import { withDatabase } from "./database.js";
import { GLOBAL_DATABASE } from "./paths.js";
import { listSessions } from "./sessions.js";

/**
 * Module storage. Each module owns its tables and lists their migrations here,
 * numbered from 1. Core runs a module's pending migrations, in order and once per
 * project, when the module is switched on; switching it off leaves its data.
 *
 * The tables of modules that predate the contract (assets, previews, memory,
 * GitHub) were created by the core database ladder before modules existed, so
 * their first migration is empty and only records the version.
 */
export type ModuleMigration = { version: number; up: (db: Database) => void };

const NOTHING = () => {};

export const MODULE_MIGRATIONS: Record<ModuleId, ModuleMigration[]> = {
  assets: [{ version: 1, up: NOTHING }],
  wiki: [{ version: 1, up: NOTHING }],
  previews: [{ version: 1, up: NOTHING }],
  memory: [{ version: 1, up: NOTHING }],
  github: [{ version: 1, up: NOTHING }],
  usage: [{
    version: 1,
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS usage_budget_alerts (
        project_id TEXT NOT NULL,
        period TEXT NOT NULL,
        level TEXT NOT NULL,
        fired_at INTEGER NOT NULL,
        PRIMARY KEY(project_id, period, level)
      );
    `),
  }],
};

export class ModuleSwitchError extends Error {
  constructor(message: string, readonly problems: string[]) {
    super(message);
    this.name = "ModuleSwitchError";
  }
}

/** The newest migration a project has run for a module; 0 when none. */
export function moduleSchemaVersion(projectId: string, id: ModuleId): number {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ version: number | null }, [string, string]>(
    "SELECT MAX(version) AS version FROM module_migrations WHERE project_id = ? AND module_id = ?",
  ).get(projectId, id)?.version ?? 0);
}

/** Run a module's pending migrations for a project. Returns the versions applied. */
export function runModuleMigrations(projectId: string, id: ModuleId): number[] {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const done = new Set(db.query<{ version: number }, [string, string]>(
      "SELECT version FROM module_migrations WHERE project_id = ? AND module_id = ?",
    ).all(projectId, id).map((row) => row.version));
    const applied: number[] = [];
    for (const migration of [...MODULE_MIGRATIONS[id]].sort((a, b) => a.version - b.version)) {
      if (done.has(migration.version)) continue;
      migration.up(db);
      db.query("INSERT INTO module_migrations VALUES (?, ?, ?, ?)").run(projectId, id, migration.version, Date.now());
      applied.push(migration.version);
    }
    return applied;
  }).immediate());
}

export type ModuleEntry = ModuleManifest & {
  enabled: boolean;
  settings: Record<string, unknown>;
  /** Newest migration run for this project. */
  schema_version: number;
  /** Whether this core can load the module at all. */
  compatible: boolean;
};

/** Every module, with whether it is on in this project and its settings. */
export async function listProjectModules(cwd: string): Promise<ModuleEntry[]> {
  const config = await readConfig(cwd);
  if (!config) throw new Error("No Konductor configuration in this directory.");
  const modules = completeModules(config.modules ?? {});
  return BUILTIN_MODULES.map((manifest) => ({
    ...manifest,
    enabled: modules[manifest.id].enabled,
    settings: modules[manifest.id].settings,
    schema_version: moduleSchemaVersion(config.project_id, manifest.id),
    compatible: satisfiesCoreRange(CORE_VERSION, manifest.core),
  }));
}

/**
 * Switch a module on or off in one project. Switching on checks the core range
 * and dependencies, then runs pending migrations before the configuration says
 * it is on; switching off only hides it and stops its tools.
 */
export async function setModuleEnabled(cwd: string, id: ModuleId, enabled: boolean): Promise<CompleteProjectModules> {
  const config = await readConfig(cwd);
  if (!config) throw new Error("No Konductor configuration in this directory.");
  const modules = completeModules(config.modules ?? {});
  if (modules[id].enabled === enabled) return modules;
  const manifest = moduleManifest(id);
  const problems = moduleSwitchProblems(modules, id, enabled);
  if (enabled && !satisfiesCoreRange(CORE_VERSION, manifest.core)) {
    problems.push(`${manifest.name} ${manifest.version} needs core ${manifest.core}; this is ${CORE_VERSION}.`);
  }
  if (problems.length) throw new ModuleSwitchError(problems[0]!, problems);
  if (enabled) runModuleMigrations(config.project_id, id);
  const next = { ...modules, [id]: { ...modules[id], enabled } };
  await writeConfig(cwd, { ...config, modules: next });
  return next;
}

/** Replace a module's settings (`modules.<id>.settings`). */
export async function setModuleSettings(cwd: string, id: ModuleId, settings: Record<string, unknown>): Promise<CompleteProjectModules> {
  const config = await readConfig(cwd);
  if (!config) throw new Error("No Konductor configuration in this directory.");
  const modules = completeModules(config.modules ?? {});
  const next = { ...modules, [id]: { ...modules[id], settings } };
  await writeConfig(cwd, { ...config, modules: next });
  return next;
}

// ---- Usage module ---------------------------------------------------------

export type UsageTotals = {
  sessions: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** Sum of the costs harnesses reported; sessions without a cost add nothing. */
  cost_usd: number;
  /** Sessions whose harness reported no cost, so `cost_usd` is a floor. */
  sessions_without_cost: number;
};

export type UsageReport = {
  project_id: string;
  period: string;
  totals: UsageTotals;
  by_profile: Array<UsageTotals & { profile_id: string | null }>;
  by_model: Array<UsageTotals & { model: string | null }>;
  budget: {
    monthly_usd: number | null;
    /** `ok` below 80%, `warning` from 80%, `over` from 100%; `none` without a budget. */
    state: "none" | "ok" | "warning" | "over";
    remaining_usd: number | null;
  };
};

const emptyTotals = (): UsageTotals => ({
  sessions: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, sessions_without_cost: 0,
});

function add(totals: UsageTotals, session: Session): void {
  totals.sessions += 1;
  totals.input_tokens += session.usage.input_tokens;
  totals.output_tokens += session.usage.output_tokens;
  totals.cache_read_tokens += session.usage.cache_read_tokens;
  totals.cache_write_tokens += session.usage.cache_write_tokens;
  if (session.usage.cost_usd === null) totals.sessions_without_cost += 1;
  else totals.cost_usd += session.usage.cost_usd;
}

function group<K extends string | null>(sessions: Session[], key: (session: Session) => K) {
  const groups = new Map<K, UsageTotals>();
  for (const session of sessions) {
    const id = key(session);
    if (!groups.has(id)) groups.set(id, emptyTotals());
    add(groups.get(id)!, session);
  }
  return [...groups.entries()].sort((a, b) => b[1].cost_usd - a[1].cost_usd || b[1].output_tokens - a[1].output_tokens);
}

/** The month a timestamp falls in, as `YYYY-MM` (UTC). */
export function usagePeriod(at: Date | string = new Date()): string {
  return new Date(at).toISOString().slice(0, 7);
}

/** Read `modules.usage.settings.monthly_budget_usd`; anything else means no budget. */
export function monthlyBudget(settings: Record<string, unknown>): number | null {
  const value = settings["monthly_budget_usd"];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Usage for one project and month, from the sessions started in it. */
export async function usageReport(projectId: string, settings: Record<string, unknown>, period = usagePeriod()): Promise<UsageReport> {
  const sessions = (await listSessions(projectId)).filter((session) => usagePeriod(session.created_at) === period);
  const totals = emptyTotals();
  for (const session of sessions) add(totals, session);
  const monthly = monthlyBudget(settings);
  const share = monthly === null ? null : totals.cost_usd / monthly;
  return {
    project_id: projectId,
    period,
    totals,
    by_profile: group(sessions, (session) => session.profile_id ?? null).map(([profile_id, value]) => ({ profile_id, ...value })),
    by_model: group(sessions, (session) => session.reported_model ?? session.model ?? null).map(([model, value]) => ({ model, ...value })),
    budget: {
      monthly_usd: monthly,
      state: share === null ? "none" : share >= 1 ? "over" : share >= 0.8 ? "warning" : "ok",
      remaining_usd: monthly === null ? null : Math.max(0, monthly - totals.cost_usd),
    },
  };
}

/**
 * Record that a budget level was reached this period. True the first time only,
 * so a caller raises one alert per level and month.
 */
export function recordBudgetAlert(projectId: string, period: string, level: "warning" | "over"): boolean {
  runModuleMigrations(projectId, "usage");
  return withDatabase(GLOBAL_DATABASE, (db) => db.query(
    "INSERT OR IGNORE INTO usage_budget_alerts VALUES (?, ?, ?, ?)",
  ).run(projectId, period, level, Date.now()).changes > 0);
}
