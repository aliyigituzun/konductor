import { listRemotes, removeRemote, useRemote } from "@konductor/store";
import { fmt, header } from "../ui/format.js";

const USAGE = "Usage: konductor remote list | use <name> | remove <name>";

export async function runRemote(args: string[]): Promise<void> {
  const [sub, name] = args;
  switch (sub) {
    case undefined:
    case "list":
    case "ls": {
      const { current, remotes } = await listRemotes();
      console.log(header("konductor remotes"));
      if (remotes.length === 0) {
        console.log(`No remotes. Add one with ${fmt.bold("konductor connect <url>")}.`);
        return;
      }
      for (const remote of remotes) {
        const marker = remote.name === current ? fmt.green("*") : " ";
        const who = remote.user_email ? fmt.dim(` ${remote.user_email}`) : "";
        console.log(`${marker} ${fmt.bold(remote.name)}  ${remote.url}${who}`);
      }
      return;
    }
    case "use": {
      if (!name) throw new Error(USAGE);
      const remote = await useRemote(name);
      console.log(`${fmt.green("✓")} Using ${fmt.bold(remote.name)} (${remote.url}).`);
      return;
    }
    case "remove":
    case "rm": {
      if (!name) throw new Error(USAGE);
      if (!(await removeRemote(name))) throw new Error(`No remote named ${name}.`);
      console.log(`${fmt.green("✓")} Removed ${name} and its token.`);
      return;
    }
    default:
      throw new Error(USAGE);
  }
}
