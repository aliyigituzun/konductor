import {
  isModuleEnabled,
  isModuleId,
  moduleManifest,
  type ModuleId,
  type RegistryEntry,
} from "@konductor/schema";
import {
  ModuleSwitchError,
  listProjectModules,
  readConfig,
  setModuleEnabled,
  setModuleSettings,
  usagePeriod,
  usageReport,
} from "@konductor/store";
import { ApiError, json, readJsonBody, type RouteContext, type Router } from "../router.js";
import { requireProject } from "./projects.js";

/**
 * The module host's HTTP side. `/api/projects/:id/modules` lists modules and
 * switches them; each module's own routes live under `/api/projects/:id/m/<module>/`
 * and answer 404 while the module is off in that project.
 */

export type ModuleRouteContext = RouteContext & { project: RegistryEntry };

export type ModuleRoute = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Relative to `/api/projects/:id/m/<module>`; "" is the module's root. */
  path: string;
  handler: (ctx: ModuleRouteContext) => Promise<Response> | Response;
};

/** Routes each module adds. Modules whose areas predate the host keep their old paths too. */
export const MODULE_ROUTES: Partial<Record<ModuleId, ModuleRoute[]>> = {
  usage: [
    {
      method: "GET",
      path: "/report",
      handler: async ({ project, url }) => {
        const period = url.searchParams.get("period") ?? usagePeriod();
        if (!/^\d{4}-\d{2}$/.test(period)) {
          throw new ApiError("period must look like 2026-12.", { status: 400, code: "MODULE_SETTINGS_INVALID" });
        }
        const config = await readConfig(project.repo_path);
        return json(await usageReport(project.id, config?.agent_policy.budgets.project_monthly_usd ?? null, period));
      },
    },
  ],
};

async function requireModuleOn(projectId: string, id: ModuleId): Promise<RegistryEntry> {
  const project = await requireProject(projectId);
  const config = await readConfig(project.repo_path);
  if (!isModuleEnabled(config?.modules, id)) {
    throw new ApiError(`${moduleManifest(id).name} is switched off in this project.`, {
      status: 404,
      code: "MODULE_DISABLED",
      hint: `Switch it on with \`konductor modules enable ${id}\` or in project configuration.`,
    });
  }
  return project;
}

function moduleParam(value: string | undefined): ModuleId {
  if (!isModuleId(value)) throw new ApiError(`No module called ${value}.`, { status: 404, code: "MODULE_NOT_FOUND" });
  return value;
}

export function registerModuleRoutes(router: Router): void {
  router.get("/api/projects/:id/modules", async ({ params }) => {
    const project = await requireProject(params["id"]!);
    return json({ modules: await listProjectModules(project.repo_path) });
  });

  router.put("/api/projects/:id/modules/:module", async ({ params, request }) => {
    const project = await requireProject(params["id"]!);
    const id = moduleParam(params["module"]);
    const body = await readJsonBody<{ enabled?: unknown; settings?: unknown }>(request);
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      throw new ApiError("enabled must be true or false.", { status: 400, code: "MODULE_SETTINGS_INVALID" });
    }
    if (body.settings !== undefined && (typeof body.settings !== "object" || body.settings === null || Array.isArray(body.settings))) {
      throw new ApiError("settings must be an object.", { status: 400, code: "MODULE_SETTINGS_INVALID" });
    }
    try {
      if (body.settings !== undefined) await setModuleSettings(project.repo_path, id, body.settings as Record<string, unknown>);
      if (body.enabled !== undefined) await setModuleEnabled(project.repo_path, id, body.enabled);
    } catch (error) {
      if (error instanceof ModuleSwitchError) {
        throw new ApiError(error.message, { status: 409, code: "MODULE_SWITCH_REFUSED", details: error.problems });
      }
      throw error;
    }
    const modules = await listProjectModules(project.repo_path);
    return json(modules.find((entry) => entry.id === id));
  });

  for (const [id, routes] of Object.entries(MODULE_ROUTES) as Array<[ModuleId, ModuleRoute[]]>) {
    for (const route of routes) {
      router.add(route.method, `/api/projects/:id/m/${id}${route.path}`, async (ctx) => {
        const project = await requireModuleOn(ctx.params["id"]!, id);
        return route.handler({ ...ctx, project });
      });
    }
  }
}
