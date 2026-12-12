import { z } from "zod";
import type { ActionClass } from "./approvals.js";
import type { TokenPermission } from "./access-token.js";

/**
 * Modules: optional areas a project switches on or off. Core is what every
 * installation ships; anything a project can do without is a module. A project
 * with every module off is still a working agent control plane.
 *
 * A module declares what it adds through its manifest, so core can load it
 * without knowing it: storage migrations, routes under
 * `/api/projects/:id/m/<module>/`, MCP tools prefixed with its id, dashboard tabs
 * and a Now card, permissions and action classes, and settings under
 * `modules.<id>` in the project configuration.
 */

export const MODULE_IDS = ["assets", "wiki", "previews", "memory", "github", "usage"] as const;
export const ModuleIdSchema = z.enum(MODULE_IDS);
export type ModuleId = z.infer<typeof ModuleIdSchema>;

/** The core version modules are checked against. Bumped with breaking host changes. */
export const CORE_VERSION = "0.3.0";

export const ModuleManifestSchema = z.object({
  id: ModuleIdSchema,
  name: z.string().min(1),
  /** One sentence for the Modules page. */
  description: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  /** Core versions this module works with, as `>=0.3.0 <0.4.0`. */
  core: z.string().min(1),
  depends_on: z.array(ModuleIdSchema).default([]),
  /** Whether a new project starts with the module on. */
  default_enabled: z.boolean(),
  /** Token permissions the module owns, listed in the catalog only while it is on. */
  permissions: z.array(z.string()).default([]),
  /** Approval action classes the module raises, for example `review.publish`. */
  action_classes: z.array(z.string()).default([]),
  /** Prefix of every MCP tool and /agent/v1 endpoint the module adds. */
  tool_prefix: z.string().regex(/^[a-z]+_$/),
  dashboard: z.object({
    /** Dashboard tabs the module adds; hidden while it is off. */
    tabs: z.array(z.string()).default([]),
    /** The Now card the module contributes, if any. */
    now_card: z.string().nullable().default(null),
  }).default({ tabs: [], now_card: null }),
});
export type ModuleManifest = z.infer<typeof ModuleManifestSchema>;

/** `modules.<id>` in the project configuration. */
export const ProjectModuleSettingsSchema = z.object({
  enabled: z.boolean(),
  /** Module-owned settings; each module validates its own. */
  settings: z.record(z.string(), z.unknown()).default({}),
});
export type ProjectModuleSettings = z.infer<typeof ProjectModuleSettingsSchema>;

export const ProjectModulesSchema = z.object(
  Object.fromEntries(MODULE_IDS.map((id) => [id, ProjectModuleSettingsSchema.optional()])) as Record<
    ModuleId,
    z.ZodOptional<typeof ProjectModuleSettingsSchema>
  >,
);
export type ProjectModules = z.infer<typeof ProjectModulesSchema>;
/** Every module accounted for, as a normalized configuration carries them. */
export type CompleteProjectModules = Record<ModuleId, ProjectModuleSettings>;

const manifest = (value: z.input<typeof ModuleManifestSchema>): ModuleManifest => ModuleManifestSchema.parse(value);
const CORE_RANGE = ">=0.3.0 <0.4.0";

/** The six modules Konductor ships, in the order the Modules page lists them. */
export const BUILTIN_MODULES: readonly ModuleManifest[] = [
  manifest({
    id: "assets",
    name: "Assets",
    description: "Asset library, variations, approvals and asset requests from agents.",
    version: "1.0.0",
    core: CORE_RANGE,
    default_enabled: false,
    permissions: ["assets.read", "assets.write", "assets.delete"] satisfies TokenPermission[],
    action_classes: [],
    tool_prefix: "assets_",
    dashboard: { tabs: ["assets"], now_card: "assets" },
  }),
  manifest({
    id: "wiki",
    name: "Wiki",
    description: "Project docs, the docs workspace, and wiki pages agents read and write.",
    version: "1.0.0",
    core: CORE_RANGE,
    default_enabled: false,
    permissions: ["files.read", "files.write"] satisfies TokenPermission[],
    tool_prefix: "wiki_",
    dashboard: { tabs: ["docs"], now_card: null },
  }),
  manifest({
    id: "previews",
    name: "Previews and reviews",
    description: "Branch previews, customer review links and annotations, following the preview protocol.",
    version: "1.0.0",
    core: CORE_RANGE,
    default_enabled: false,
    permissions: [],
    action_classes: ["review.publish"] satisfies ActionClass[],
    tool_prefix: "previews_",
    dashboard: { tabs: ["reviews"], now_card: "reviews" },
  }),
  manifest({
    id: "memory",
    name: "Memory",
    description: "Project memory, the consolidation job and the Memory view.",
    version: "1.0.0",
    core: CORE_RANGE,
    default_enabled: true,
    tool_prefix: "memory_",
    dashboard: { tabs: [], now_card: null },
  }),
  manifest({
    id: "github",
    name: "GitHub",
    description: "Feature to issue, to-do to branch, and pushes as the requester.",
    version: "1.0.0",
    core: CORE_RANGE,
    default_enabled: false,
    action_classes: ["git.pull_request"] satisfies ActionClass[],
    tool_prefix: "github_",
    dashboard: { tabs: [], now_card: null },
  }),
  manifest({
    id: "usage",
    name: "Usage",
    description: "Token and cost reports, and budgets per project.",
    version: "1.0.0",
    core: CORE_RANGE,
    default_enabled: true,
    action_classes: ["spend.over_budget"] satisfies ActionClass[],
    tool_prefix: "usage_",
    dashboard: { tabs: [], now_card: "usage" },
  }),
];

const BY_ID = new Map(BUILTIN_MODULES.map((entry) => [entry.id, entry]));

export function moduleManifest(id: ModuleId): ModuleManifest {
  return BY_ID.get(id)!;
}

export function isModuleId(value: unknown): value is ModuleId {
  return typeof value === "string" && (MODULE_IDS as readonly string[]).includes(value);
}

/** Settings a new project starts with: every module at its manifest default. */
export function defaultProjectModules(): CompleteProjectModules {
  return Object.fromEntries(
    BUILTIN_MODULES.map((entry) => [entry.id, { enabled: entry.default_enabled, settings: {} }]),
  ) as CompleteProjectModules;
}

/** The project switches that predate modules, as they appear in old configuration files. */
export type LegacyProjectSwitches = {
  features?: { wiki_enabled?: boolean | undefined; assets_enabled?: boolean | undefined; reviews_enabled?: boolean | undefined } | null | undefined;
  github?: { repo?: unknown } | null | undefined;
};

/**
 * `modules.<id>` for a configuration written before modules existed. Projects keep
 * what they had: the old per-project switches defaulted to on, so Assets, Wiki and
 * Previews stay on unless a switch turned them off; GitHub stays on when a
 * repository was linked; Memory and Usage were always on.
 */
export function migrateLegacySwitches(legacy: LegacyProjectSwitches): CompleteProjectModules {
  const features = legacy.features ?? {};
  const on = (value: boolean | undefined) => ({ enabled: value ?? true, settings: {} });
  return {
    assets: on(features.assets_enabled),
    wiki: on(features.wiki_enabled),
    previews: on(features.reviews_enabled),
    memory: { enabled: true, settings: {} },
    github: { enabled: Boolean(legacy.github?.repo), settings: {} },
    usage: { enabled: true, settings: {} },
  };
}

/** Fill in any module a configuration does not mention, at its manifest default. */
export function completeModules(modules: ProjectModules): CompleteProjectModules {
  const defaults = defaultProjectModules();
  return Object.fromEntries(
    MODULE_IDS.map((id) => [id, modules[id] ?? defaults[id]]),
  ) as CompleteProjectModules;
}

/** Whether a module is on, given a configuration's `modules` block (absent: its default). */
export function isModuleEnabled(modules: ProjectModules | null | undefined, id: ModuleId): boolean {
  return modules?.[id]?.enabled ?? moduleManifest(id).default_enabled;
}

export function enabledModules(modules: ProjectModules | null | undefined): ModuleId[] {
  return MODULE_IDS.filter((id) => isModuleEnabled(modules, id));
}

/**
 * Problems with switching `id` on or off: modules it needs that are off, or, when
 * switching off, modules that are on and need it. Empty means the change is allowed.
 */
export function moduleSwitchProblems(modules: ProjectModules | null | undefined, id: ModuleId, enable: boolean): string[] {
  if (enable) {
    return moduleManifest(id).depends_on
      .filter((dependency) => !isModuleEnabled(modules, dependency))
      .map((dependency) => `${moduleManifest(id).name} needs ${moduleManifest(dependency).name}; switch that on first.`);
  }
  return BUILTIN_MODULES
    .filter((other) => other.depends_on.includes(id) && isModuleEnabled(modules, other.id))
    .map((other) => `${other.name} needs ${moduleManifest(id).name}; switch it off first.`);
}

/** Whether `version` satisfies a range made of `>=`, `>`, `<=`, `<` and `=` clauses. */
export function satisfiesCoreRange(version: string, range: string): boolean {
  const parse = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10));
  const compare = (a: number[], b: number[]) => {
    for (let index = 0; index < 3; index += 1) {
      const diff = (a[index] ?? 0) - (b[index] ?? 0);
      if (diff !== 0) return Math.sign(diff);
    }
    return 0;
  };
  const current = parse(version);
  return range.trim().split(/\s+/).every((clause) => {
    const match = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(clause);
    if (!match) return false;
    const order = compare(current, parse(match[2]!));
    switch (match[1] ?? "=") {
      case ">=": return order >= 0;
      case ">": return order > 0;
      case "<=": return order <= 0;
      case "<": return order < 0;
      default: return order === 0;
    }
  });
}

/** The module whose prefix a tool or /agent/v1 endpoint name carries, if any. */
export function moduleOfTool(name: string): ModuleId | null {
  for (const entry of BUILTIN_MODULES) {
    if (name.startsWith(entry.tool_prefix)) return entry.id;
  }
  return null;
}
