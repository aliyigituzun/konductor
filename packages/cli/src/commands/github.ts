import { ProjectGitHubSettingsSchema } from "@konductor/schema";
import {
  createGitHubAppSetupState,
  listGitHubDeliveries,
  readConfig,
  readGitHubApp,
  readGitHubAppInfo,
  readInstanceSettings,
  readRegistry,
  writeConfig,
} from "@konductor/store";
import { findRepoInstallation, localToken, readerClient, resyncAll } from "@konductor/github";
import { fmt, relativeTime, table } from "../ui/format.js";

/**
 * `konductor github status|resync|link|app`. Runs on the host machine against its
 * own store: GitHub setup is the operator's job, like `setup --server`.
 */

const USAGE = [
  "Usage:",
  "  konductor github status              App, connected projects, recent webhook deliveries",
  "  konductor github resync [--project <id>]",
  "                                       Re-read linked issues, branches, PRs, and checks",
  "  konductor github link <owner/name>   Connect this project to its primary repository",
  "      [--link-features] [--auto-create-issues] [--branch-prefix <p>] [--label-mapping]",
  "  konductor github unlink              Disconnect this project",
  "  konductor github app [--owner <org>] Print the link that registers this server's GitHub App",
].join("\n");

function option(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? null : null;
}

function fail(message: string): never {
  console.error(fmt.red(message));
  process.exit(1);
}

/** The manifest-flow link for this server, or null when it has no public URL. */
export async function githubAppRegistrationLink(owner: string | null): Promise<string | null> {
  const settings = readInstanceSettings();
  if (settings.mode !== "server" || !settings.public_url) return null;
  const state = await createGitHubAppSetupState(owner);
  return `${settings.public_url.replace(/\/+$/, "")}/github/app/new?state=${state}`;
}

async function status(): Promise<void> {
  const app = await readGitHubAppInfo();
  const settings = readInstanceSettings();
  if (app) console.log(`${fmt.green("✓")} GitHub App ${fmt.bold(app.slug)} (${fmt.dim(app.html_url)})`);
  else if (settings.mode === "server") console.log(`${fmt.yellow("!")} No GitHub App yet. Register one with ${fmt.bold("konductor github app")}.`);
  else console.log(`${fmt.dim("Local instance:")} GitHub calls use ${localToken() ? "your gh login" : fmt.yellow("no credential (run `gh auth login`)")}, polled every 60s while the dashboard is open.`);

  const registry = await readRegistry();
  const rows: string[][] = [];
  for (const entry of registry.projects) {
    const config = await readConfig(entry.repo_path).catch(() => null);
    if (!config?.github.repo) continue;
    const reader = await readerClient(config).catch(() => null);
    const credential = app ? (config.github.installation_id ? "installation" : fmt.yellow("not installed")) : reader ? "local" : fmt.yellow("none");
    rows.push([entry.id, config.github.repo, credential, config.github.link_features ? "yes" : "no", config.github.branch_prefix]);
  }
  console.log("");
  console.log(rows.length > 0 ? table(rows, ["PROJECT", "REPOSITORY", "CREDENTIAL", "ISSUES", "PREFIX"]) : fmt.dim("No project is connected to GitHub."));

  if (app) {
    const deliveries = await listGitHubDeliveries(10);
    console.log("");
    console.log(deliveries.length > 0
      ? table(deliveries.map((delivery) => [delivery.event, relativeTime(new Date(delivery.received_at).toISOString()), delivery.error ? fmt.red(delivery.error.slice(0, 60)) : delivery.processed_at ? fmt.green("applied") : fmt.yellow("pending")]), ["EVENT", "RECEIVED", "RESULT"])
      : fmt.dim("No webhook deliveries yet."));
  }
}

async function resync(args: string[]): Promise<void> {
  const projectId = option(args, "--project");
  const results = await resyncAll(projectId ? { project_id: projectId } : undefined);
  if (results.length === 0) fail("No connected project to resync.");
  for (const result of results) {
    const mark = result.errors.length > 0 ? fmt.yellow("!") : fmt.green("✓");
    console.log(`${mark} ${result.project_id} (${result.repo}): ${result.issues} issue(s), ${result.todos} to-do branch(es) refreshed.`);
    for (const error of result.errors) console.log(`    ${fmt.dim(error)}`);
  }
}

async function link(args: string[]): Promise<void> {
  const repo = args.find((arg, index) => index > 0 && !arg.startsWith("--") && !args[index - 1]?.startsWith("--branch"));
  if (!repo) fail("Name the repository: konductor github link <owner/name>.");
  const config = await readConfig(process.cwd());
  if (!config) fail("Run this inside a Konductor project.");
  const parsed = ProjectGitHubSettingsSchema.safeParse({
    ...config.github,
    repo,
    link_features: args.includes("--link-features") || config.github.link_features,
    auto_create_issues: args.includes("--auto-create-issues") || config.github.auto_create_issues,
    label_mapping: args.includes("--label-mapping") || config.github.label_mapping,
    branch_prefix: option(args, "--branch-prefix") ?? config.github.branch_prefix,
  });
  if (!parsed.success) fail(parsed.error.issues[0]?.message ?? "Invalid settings.");
  const next = parsed.data;
  const app = await readGitHubApp();
  if (app) next.installation_id = await findRepoInstallation(app, repo).catch(() => null);
  await writeConfig(process.cwd(), { ...config, github: next });
  console.log(`${fmt.green("✓")} ${config.project_id} → ${fmt.bold(repo)}${next.link_features ? " (features link to issues)" : ""}`);
  if (app && !next.installation_id) console.log(`  ${fmt.yellow("!")} The App is not installed on ${repo} yet: ${fmt.cyan(`${app.html_url.replace(/\/+$/, "")}/installations/new`)}`);
}

async function unlink(): Promise<void> {
  const config = await readConfig(process.cwd());
  if (!config) fail("Run this inside a Konductor project.");
  await writeConfig(process.cwd(), { ...config, github: ProjectGitHubSettingsSchema.parse({}) });
  console.log(`${fmt.green("✓")} ${config.project_id} is no longer connected to GitHub.`);
}

export async function runGitHub(args: string[]): Promise<void> {
  const sub = args[0];
  switch (sub) {
    case "status":
      return status();
    case "resync":
      return resync(args);
    case "link":
      return link(args);
    case "unlink":
      return unlink();
    case "app": {
      if (await readGitHubApp()) {
        console.log(`This server already has a GitHub App. Remove it from the dashboard (Configuration → GitHub) to register another.`);
        return;
      }
      const url = await githubAppRegistrationLink(option(args, "--owner"));
      if (!url) fail("Register a GitHub App on a server instance with a public URL (konductor setup --server).");
      console.log(`Open this link in a browser signed in to GitHub (valid for an hour):\n\n  ${fmt.cyan(url)}\n`);
      console.log(fmt.dim("GitHub creates the App, then asks where to install it. Webhooks arrive at /github/webhook."));
      return;
    }
    default:
      console.log(USAGE);
  }
}
