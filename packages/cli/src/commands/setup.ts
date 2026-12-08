import { ensureRootKey, rootKeyPath, GLOBAL_DIR } from "@konductor/store";
import { runServerSetup } from "./setup-server.js";
import { fmt, header } from "../ui/format.js";
import { createLearningProject, LEARNING_PROJECT_DIR } from "./demo.js";

/**
 * One-time machine bootstrap: generates the 32-character root key that guards
 * `/root`, the super-admin route for creating admin accounts and project spaces.
 * Safe to re-run — an existing key is left untouched and never re-printed.
 */
export async function runSetup(args: string[] = []): Promise<void> {
  if (args.includes("--server")) {
    await runServerSetup(args);
    return;
  }
  console.log(header("konductor setup"));
  console.log(`${fmt.dim("home:")} ${GLOBAL_DIR}\n`);

  const { created, key } = ensureRootKey();
  if (created && key) {
    console.log(`${fmt.green("✓")} Generated the root key.`);
    console.log(`  ${fmt.bold("This is shown once. Store it somewhere safe.")}\n`);
    console.log(`  ${fmt.cyan(key)}\n`);
    console.log(`  It is also saved to ${fmt.dim(rootKeyPath())} (mode 600).`);
  } else {
    console.log(`${fmt.green("✓")} Root key already exists at ${fmt.dim(rootKeyPath())}.`);
    console.log(`  Delete that file and re-run ${fmt.bold("konductor setup")} to rotate it.`);
  }

  try {
    const demo = await createLearningProject();
    if (demo.created) {
      console.log(`${fmt.green("✓")} Created a sample project to look around: ${fmt.dim(demo.dir)}`);
    } else {
      console.log(`${fmt.green("✓")} Sample project already exists at ${fmt.dim(LEARNING_PROJECT_DIR)}.`);
    }
  } catch (error) {
    console.log(
      `${fmt.yellow("!")} Could not create the sample project: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  console.log(`\nNext steps:`);
  console.log(`  1. ${fmt.bold("konductor host start")}   — start the host daemon`);
  console.log(`  2. ${fmt.bold("konductor dashboard")}    — open the dashboard`);
  console.log(`  3. Visit ${fmt.cyan("/root")} in the dashboard and enter the root key above`);
  console.log(`     to create your first admin account and project space.`);
  console.log(`\nSetting up a shared server for a team? Run ${fmt.bold("konductor setup --server")}.\n`);
}
