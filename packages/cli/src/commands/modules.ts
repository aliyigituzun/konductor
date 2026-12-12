import { isModuleId, type ModuleId } from "@konductor/schema";
import { ModuleSwitchError, listProjectModules, readConfig, setModuleEnabled, usagePeriod, usageReport } from "@konductor/store";
import { fmt, header, table } from "../ui/format.js";

/** Switch a project's modules on and off, and read the Usage module's report. */

function moduleArg(args: string[], verb: string): ModuleId {
  const id = args.find((arg) => !arg.startsWith("--"));
  if (!isModuleId(id)) throw new Error(`Usage: konductor modules ${verb} <assets|wiki|previews|memory|github|usage>`);
  return id;
}

async function list(json: boolean): Promise<void> {
  const modules = await listProjectModules(process.cwd());
  if (json) {
    console.log(JSON.stringify(modules, null, 2));
    return;
  }
  console.log(table(
    modules.map((entry) => [
      entry.id,
      entry.enabled ? fmt.green("on") : fmt.dim("off"),
      entry.version,
      entry.description,
    ]),
    ["Module", "State", "Version", "Adds"],
  ));
}

async function toggle(args: string[], enabled: boolean): Promise<void> {
  const id = moduleArg(args, enabled ? "enable" : "disable");
  try {
    await setModuleEnabled(process.cwd(), id, enabled);
  } catch (error) {
    if (error instanceof ModuleSwitchError) throw new Error(error.problems.join("\n"));
    throw error;
  }
  console.log(enabled
    ? `${fmt.green("✓")} ${id} is on. Its tabs and agent tools appear in this project.`
    : `${fmt.green("✓")} ${id} is off. Its tabs and agent tools are hidden; its data is kept.`);
}

async function usage(args: string[]): Promise<void> {
  const config = await readConfig(process.cwd());
  if (!config) throw new Error("No Konductor configuration here. Run `konductor init` first.");
  const index = args.indexOf("--period");
  const period = index >= 0 ? args[index + 1] ?? usagePeriod() : usagePeriod();
  if (!/^\d{4}-\d{2}$/.test(period)) throw new Error("--period must look like 2026-12.");
  const report = await usageReport(config.project_id, config.agent_policy.budgets.project_monthly_usd ?? null, period);
  if (args.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const { totals, budget } = report;
  const uncosted = totals.sessions_without_cost ? fmt.dim(` (${totals.sessions_without_cost} without a reported cost)`) : "";
  console.log(`${fmt.bold(period)}: ${totals.sessions} session(s), $${totals.cost_usd.toFixed(2)}${uncosted}`);
  if (budget.monthly_usd !== null) {
    console.log(`Budget: $${budget.monthly_usd.toFixed(2)} a month, $${(budget.remaining_usd ?? 0).toFixed(2)} left (${budget.state})`);
  }
  if (report.by_profile.length) {
    console.log(table(
      report.by_profile.map((row) => [row.profile_id ?? "—", String(row.sessions), String(row.input_tokens), String(row.output_tokens), `$${row.cost_usd.toFixed(2)}`]),
      ["Profile", "Sessions", "Input", "Output", "Cost"],
    ));
  }
}

function help(): void {
  console.log(`
${fmt.bold("konductor modules")}: optional areas, switched on or off per project

  modules list [--json]          Every module and whether it is on here
  modules enable <module>        Switch a module on (runs its storage migrations)
  modules disable <module>       Switch a module off (hides it; keeps its data)
  modules usage [--period YYYY-MM] [--json]
                                 The Usage module's report for a month
`);
}

export async function runModules(args: string[]): Promise<void> {
  const subcommand = args[0] ?? "list";
  if (!args.includes("--json")) console.log(header(`konductor modules ${subcommand}`));
  switch (subcommand) {
    case "list": await list(args.includes("--json")); break;
    case "enable": await toggle(args.slice(1), true); break;
    case "disable": await toggle(args.slice(1), false); break;
    case "usage": await usage(args.slice(1)); break;
    case "help":
    case "--help":
    case "-h": help(); break;
    default: throw new Error(`Unknown modules subcommand: ${subcommand}`);
  }
}
