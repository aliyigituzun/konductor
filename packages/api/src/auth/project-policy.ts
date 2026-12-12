import {
  userParticipates,
  userProjectPermissions,
  type AuthPrincipal,
  type UserPermission,
} from "@konductor/schema";

/**
 * Project-scoped write rules for members (permission sets).
 *
 * The coarse table in `policy.ts` decides whether a role may call a route at all;
 * this one decides, for a project route, which permission the member's set on that
 * project must hold. Administrators skip it. Reads are not listed: any member of
 * the space may read a project. Routes that address a session, environment, token,
 * or approval rather than a project check in their handlers, because the project
 * is only known after a lookup.
 *
 * `participant` means any member a permission set places on the project; `admin`
 * means no member may call it.
 */
export type ProjectRequirement = readonly UserPermission[] | "participant" | "admin";

type Rule = { method: string | string[]; test: RegExp; require: ProjectRequirement };

const P = "^/api/projects?/([^/]+)";

const RULES: Rule[] = [
  // Features, categories, and phases.
  { method: "POST", test: new RegExp(`${P}/features/categories$`), require: ["features.category.add"] },
  { method: ["PUT", "PATCH"], test: new RegExp(`${P}/features/categories(/[^/]+)?$`), require: ["features.category.edit"] },
  { method: "DELETE", test: new RegExp(`${P}/features/categories/[^/]+$`), require: ["features.category.delete"] },
  { method: "POST", test: new RegExp(`${P}/features/phases$`), require: ["features.phase.add"] },
  { method: "PUT", test: new RegExp(`${P}/features/phases$`), require: ["features.phase.edit", "features.phase.reorder"] },
  { method: "POST", test: new RegExp(`${P}/features$`), require: ["features.add"] },
  // GitHub: linking a feature to an issue (or closing it) is a feature edit; importing
  // issues adds features; the repository connection is the administrator's.
  { method: ["POST", "DELETE"], test: new RegExp(`${P}/features/[^/]+/issue(/state)?$`), require: ["features.edit"] },
  { method: ["PUT", "DELETE"], test: new RegExp(`${P}/github$`), require: "admin" },
  { method: "POST", test: new RegExp(`${P}/github/import$`), require: ["features.add"] },
  { method: "POST", test: new RegExp(`${P}/github/resync$`), require: "participant" },
  { method: "POST", test: new RegExp(`${P}/todos/[^/]+/branch$`), require: ["todos.edit"] },
  { method: "PUT", test: new RegExp(`${P}/todos/[^/]+/git$`), require: ["todos.edit"] },
  { method: "PUT", test: new RegExp(`${P}/features/[^/]+(/phases)?$`), require: ["features.edit"] },
  { method: "DELETE", test: new RegExp(`${P}/features/[^/]+$`), require: ["features.delete"] },
  // To-dos.
  { method: "POST", test: new RegExp(`${P}/todos$`), require: ["todos.add"] },
  { method: ["PUT", "PATCH"], test: new RegExp(`${P}/todos/[^/]+$`), require: ["todos.edit"] },
  { method: "DELETE", test: new RegExp(`${P}/todos/[^/]+$`), require: ["todos.delete"] },
  // Decisions.
  { method: "POST", test: new RegExp(`${P}/decisions/[^/]+/resolve$`), require: ["decisions.resolve"] },
  { method: "POST", test: new RegExp(`${P}/decisions$`), require: ["decisions.add"] },
  { method: ["PUT", "PATCH"], test: new RegExp(`${P}/decisions/[^/]+$`), require: ["decisions.edit"] },
  { method: "DELETE", test: new RegExp(`${P}/decisions/[^/]+$`), require: ["decisions.delete"] },
  // Assets.
  { method: "PUT", test: new RegExp(`${P}/assets/settings$`), require: "admin" },
  { method: "POST", test: new RegExp(`${P}/assets/buckets$`), require: ["assets.category.create"] },
  { method: "DELETE", test: new RegExp(`${P}/assets/buckets/[^/]+$`), require: ["assets.category.delete"] },
  { method: "PUT", test: new RegExp(`${P}/assets/buckets/[^/]+/[^/]+$`), require: ["assets.category.edit"] },
  { method: "POST", test: new RegExp(`${P}/assets/items$`), require: ["assets.create"] },
  { method: "POST", test: new RegExp(`${P}/assets/items/[^/]+/request(/resolve)?$`), require: ["assets.create", "assets.edit"] },
  { method: "POST", test: new RegExp(`${P}/assets/items/[^/]+/variations$`), require: ["assets.upload"] },
  { method: "DELETE", test: new RegExp(`${P}/assets/items/[^/]+(/variations/[^/]+)?$`), require: ["assets.delete"] },
  { method: "PUT", test: new RegExp(`${P}/assets/items/[^/]+(/[^/]+){1,3}$`), require: ["assets.edit"] },
  // Agents: launching and configuring.
  { method: "POST", test: new RegExp(`${P}/(runs|sessions)$`), require: ["agents.remote.use"] },
  { method: "POST", test: new RegExp(`${P}/memory/consolidate$`), require: ["agents.remote.use"] },
  { method: "POST", test: new RegExp(`${P}/adapters/[^/]+/setup$`), require: ["agents.remote.harness_downloads.edit"] },
  { method: "POST", test: new RegExp(`${P}/skills/install$`), require: ["agents.remote.skill_repository.edit"] },
  { method: "POST", test: new RegExp(`${P}/telemetry/reset$`), require: "admin" },
  { method: "PUT", test: new RegExp(`${P}/agent-policy$`), require: ["agents.remote.policy.edit", "agents.remote.budgets.edit"] },
  // The workspace route checks which parts changed in its handler (see agentsWorkspaceRequirements).
  { method: "PUT", test: new RegExp(`${P}/agents/workspace$`), require: "participant" },
  // Reviews and previews.
  { method: "POST", test: new RegExp(`${P}/previews(/[^/]+/stop)?$`), require: ["reviews.launch_instance"] },
  { method: "POST", test: new RegExp(`${P}/reviews(/[^/]+/revoke)?$`), require: ["reviews.launch_instance"] },
  { method: "PATCH", test: new RegExp(`${P}/reviews/requests/[^/]+$`), require: "participant" },
  // Project-level feature toggles change what everyone sees.
  { method: "PUT", test: new RegExp(`${P}/config/features$`), require: "admin" },
  { method: "PUT", test: new RegExp(`${P}/modules/[^/]+$`), require: "admin" },
  { method: ["PUT", "DELETE"], test: new RegExp(`${P}/repositories/[^/]+$`), require: "admin" },
  // Docs and memory are shared writing.
  { method: ["PUT", "POST", "PATCH", "DELETE"], test: new RegExp(`${P}/(docs|doc|memory)(/.*)?$`), require: "participant" },
  // Project-scoped token management (Configuration › Access tokens on a project).
  { method: ["POST", "PUT", "PATCH", "DELETE"], test: /^\/api\/config\/project\/([^/]+)\/tokens(\/.*)?$/, require: ["tokens.manage"] },
];

/** Any other write under a project falls back to participation. */
const FALLBACK = new RegExp(`${P}(/.*)?$`);

export type ProjectRoute = { projectId: string; require: ProjectRequirement };

export function projectRequirement(method: string, pathname: string): ProjectRoute | null {
  if (method === "GET" || method === "HEAD") return null;
  for (const rule of RULES) {
    const methods = Array.isArray(rule.method) ? rule.method : [rule.method];
    if (!methods.includes(method)) continue;
    const match = pathname.match(rule.test);
    if (match) return { projectId: decodeURIComponent(match[1]!), require: rule.require };
  }
  const match = pathname.match(FALLBACK);
  // Deleting a project stays with the coarse projects:delete permission.
  if (match && !(method === "DELETE" && /^\/api\/project\/[^/]+$/.test(pathname))) {
    return { projectId: decodeURIComponent(match[1]!), require: "participant" };
  }
  return null;
}

export function memberSatisfies(principal: AuthPrincipal, projectId: string, require: ProjectRequirement): boolean {
  const user = principal.user;
  if (user.role === "admin") return user.status !== "disabled";
  if (require === "admin") return false;
  if (require === "participant") return userParticipates(user, projectId);
  const held = userProjectPermissions(user, projectId);
  return require.some((permission) => held.has(permission));
}

/** One permission on one project, for handler-level checks. Null principal = auth off. */
export function principalHas(principal: AuthPrincipal | null, projectId: string, permission: UserPermission): boolean {
  if (!principal) return true;
  return memberSatisfies(principal, projectId, [permission]);
}

export function describeRequirement(require: ProjectRequirement): string {
  if (require === "admin") return "an administrator";
  if (require === "participant") return "a permission set on this project";
  return require.length === 1 ? `the ${require[0]} permission on this project` : `one of ${require.join(", ")} on this project`;
}
