import { listProjectRepositories, removeProjectRepository, RepositoryError, saveProjectRepository } from "@konductor/store";
import { fmt, header, table } from "../ui/format.js";

/** The repositories a project spans: its own, plus others agents may work in. */

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function positional(args: string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index]!.startsWith("--")) { index += 1; continue; }
    values.push(args[index]!);
  }
  return values;
}

async function list(json: boolean): Promise<void> {
  const repositories = await listProjectRepositories(process.cwd());
  if (json) {
    console.log(JSON.stringify(repositories, null, 2));
    return;
  }
  console.log(table(
    repositories.map((repo) => [
      repo.id,
      repo.default_branch,
      repo.exists ? repo.resolved_path : fmt.red(`${repo.resolved_path} (missing)`),
      repo.description || fmt.dim("—"),
    ]),
    ["Repository", "Branch", "Path", "About"],
  ));
}

async function add(args: string[]): Promise<void> {
  const [id, path] = positional(args);
  if (!id || !path) throw new Error("Usage: konductor repos add <id> <path> [--branch <name>] [--description <text>]");
  const branch = option(args, "--branch");
  const description = option(args, "--description");
  const saved = await saveProjectRepository(process.cwd(), {
    id, path, ...(branch ? { default_branch: branch } : {}), ...(description ? { description } : {}),
  });
  console.log(`${fmt.green("✓")} Added ${saved.id}. Launch into it with \`konductor agent start --repo ${saved.id}\`.`);
}

async function remove(args: string[]): Promise<void> {
  const [id] = positional(args);
  if (!id) throw new Error("Usage: konductor repos remove <id>");
  await removeProjectRepository(process.cwd(), id);
  console.log(`${fmt.green("✓")} Removed ${id}. Its files are untouched.`);
}

function help(): void {
  console.log(`
${fmt.bold("konductor repos")}: repositories this project spans

  repos list [--json]                          The project's own repository and any others
  repos add <id> <path> [--branch <name>] [--description <text>]
                                               Add one (path absolute or relative to this repo)
  repos remove <id>                            Forget one; its files are untouched
`);
}

export async function runRepos(args: string[]): Promise<void> {
  const subcommand = args[0] ?? "list";
  if (!args.includes("--json")) console.log(header(`konductor repos ${subcommand}`));
  try {
    switch (subcommand) {
      case "list": await list(args.includes("--json")); break;
      case "add": await add(args.slice(1)); break;
      case "remove": case "rm": await remove(args.slice(1)); break;
      case "help": case "--help": case "-h": help(); break;
      default: throw new Error(`Unknown repos subcommand: ${subcommand}`);
    }
  } catch (error) {
    if (error instanceof RepositoryError) throw new Error(error.message);
    throw error;
  }
}
