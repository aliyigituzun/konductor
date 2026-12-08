import { fmt } from "../ui/format.js";
import { stopHostProcess } from "./host-client.js";
import { deprecated, runStart } from "./start.js";

/**
 * Deprecated alias for one release: `konductor host start|stop|status` maps onto
 * `konductor start --headless`, `konductor stop`, and `konductor start --status`.
 */
export async function runHost(args: string[]): Promise<void> {
  const subcommand = args[0] ?? "status";
  const rest = args.slice(1);

  switch (subcommand) {
    case "start":
      deprecated("konductor host start", "konductor start --headless");
      await runStart(["--headless", "--no-open", ...rest]);
      break;
    case "stop": {
      deprecated("konductor host stop", "konductor stop");
      const { pid, wasRunning } = await stopHostProcess();
      if (pid === null) console.log(`${fmt.yellow("!")} No host pid file found.`);
      else if (wasRunning) console.log(`${fmt.green("✓")} Host stopped (pid ${pid})\n`);
      else console.log(`${fmt.yellow("!")} Host pid ${pid} was not running.\n`);
      break;
    }
    case "status":
      deprecated("konductor host status", "konductor start --status");
      await runStart(["--status"]);
      break;
    default:
      console.error(`Unknown host subcommand: ${subcommand}`);
      console.error("Usage: konductor start [--headless] | konductor stop | konductor start --status");
      process.exit(1);
  }
}
