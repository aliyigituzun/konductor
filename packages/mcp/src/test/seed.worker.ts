/**
 * Seeds an isolated KONDUCTOR_HOME (the parent sets it): two registered projects and
 * tokens. Prints JSON with the tokens. Run as a child so the store binds to that home.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import * as store from "@konductor/store";
import { TOKEN_ROLE_PERMISSIONS } from "@konductor/schema";

const root = process.argv[2]!;
const out: Record<string, unknown> = {};
for (const id of ["alpha", "beta", "gamma"]) {
  const repo = join(root, id);
  await mkdir(repo, { recursive: true });
  const config = store.normalizeConfig({ project_id: id, project_name: id });
  await store.writeConfig(repo, config);
  await store.writeStatus(repo, {
    schema_version: "0.2.0", project: { id, name: id }, agent: { kind: "test", session_id: null },
    report: { reported_at: "2026-12-01T10:00:00.000Z" }, status: { state: "in_progress", summary: "seed", current_phase_id: null },
    phases: [], issues: { blockers: [], decisions_needed: [], external_dependencies: [], risks: [] }, next_actions: [],
  });
  const paths = store.repoLocal(repo);
  await store.upsertProject({
    id, name: id, repo_path: repo, last_sync: null, active_run_count: 0, status_path: paths.currentStatus,
    telemetry_path: paths.latestTelemetry, history_dir: paths.historyDir, initialized_at: new Date().toISOString(),
  });
  out[`${id}_repo`] = repo;
}
const ids: Record<string, string> = {};
const token = async (name: string, projects: string[], role: "contributor" | "observer" = "contributor") => {
  const issued = await store.createAccessToken({
    kind: "external", name, created_by: "test",
    // Contributors cannot resolve decisions; the contract exercises resolving too.
    grants: projects.map((project_id) => role === "contributor"
      ? { project_id, role: "custom" as const, permissions: [...TOKEN_ROLE_PERMISSIONS.contributor, "decisions.resolve" as const] }
      : { project_id, role }),
  });
  ids[name] = issued.record.id;
  return issued.token;
};
out["alpha"] = await token("Alpha agent", ["alpha"]);
out["beta"] = await token("Beta agent", ["beta"]);
out["second"] = await token("Second agent", ["beta"]);
out["revocable"] = await token("Revocable agent", ["beta"]);
out["multi"] = await token("Multi agent", ["alpha", "beta"]);
out["mcp"] = await token("MCP agent", ["gamma"]);
out["mcp_other"] = await token("Other MCP agent", ["gamma"]);
out["observer"] = await token("Observer", ["beta"], "observer");
out["ids"] = ids;
console.log(JSON.stringify(out));
