import type { GitHubApp, GitHubIssueLink, ProjectGitHubSettings, TodoGit } from "@konductor/schema";
import { SESSION_REQUIRED_EVENT } from "./registry.js";
import { apiErrorFromResponse, apiFetch } from "./errors.js";

/** Client for the GitHub integration: the App, a project's repository, issues, and branches. */

async function request<T>(input: string, init: RequestInit | undefined, fallback: string): Promise<T> {
  const res = await apiFetch(input, init);
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!res.ok) {
    const error = apiErrorFromResponse(res.status, parsed, fallback);
    if (res.status === 401 && error.code === "SESSION_REQUIRED") window.dispatchEvent(new Event(SESSION_REQUIRED_EVENT));
    throw error;
  }
  return parsed as T;
}

function send<T>(method: string, path: string, body: unknown, fallback: string): Promise<T> {
  return request<T>(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, fallback);
}

const project = (id: string) => `/api/project/${encodeURIComponent(id)}`;

export type GitHubDeliverySummary = { id: string; event: string; received_at: string; processed: boolean; error: string | null };

export type GitHubInstanceStatus = {
  mode: "local" | "server";
  public_url: string | null;
  app: GitHubApp | null;
  install_url: string | null;
  installations: Array<{ id: number; account: string | null }>;
  deliveries: GitHubDeliverySummary[];
};

export type ProjectGitHubStatus = {
  settings: ProjectGitHubSettings;
  app: GitHubApp | null;
  credential: "installation" | "not_installed" | "local" | "none";
  member_linked: boolean;
  linked_issues: number;
};

export type GitHubOpenIssue = { number: number; title: string; url: string; labels: string[] };
export type ResyncResult = { issues: number; todos: number; errors: string[] };

export const fetchGitHubInstance = () => request<GitHubInstanceStatus>("/api/github", undefined, "Could not load GitHub status");
export const registerGitHubApp = (owner: string | null) => send<{ url: string }>("POST", "/api/github/app", { owner }, "Could not start GitHub App registration");
export const removeGitHubApp = () => send<{ ok: true }>("DELETE", "/api/github/app", {}, "Could not remove the GitHub App");

export const fetchProjectGitHub = (projectId: string) => request<ProjectGitHubStatus>(`${project(projectId)}/github`, undefined, "Could not load GitHub settings");
export const saveProjectGitHub = (projectId: string, settings: Partial<ProjectGitHubSettings>) =>
  send<{ settings: ProjectGitHubSettings; install_url: string | null }>("PUT", `${project(projectId)}/github`, settings, "Could not save GitHub settings");
export const disconnectProjectGitHub = (projectId: string) => send<{ ok: true }>("DELETE", `${project(projectId)}/github`, {}, "Could not disconnect GitHub");
export const resyncProjectGitHub = (projectId: string) => send<ResyncResult>("POST", `${project(projectId)}/github/resync`, {}, "Could not resync with GitHub");

export const fetchOpenIssues = (projectId: string) => request<{ issues: GitHubOpenIssue[] }>(`${project(projectId)}/github/issues`, undefined, "Could not load issues");
export const importIssues = (projectId: string, input: { numbers: number[]; category_id: string; phase_ids: string[] }) =>
  send<{ imported: Array<{ number: number; feature_item_id: string }> }>("POST", `${project(projectId)}/github/import`, input, "Could not import issues");

export const createFeatureIssue = (projectId: string, featureId: string) =>
  send<{ issue: GitHubIssueLink }>("POST", `${project(projectId)}/features/${encodeURIComponent(featureId)}/issue`, { create: true }, "Could not create the issue");
export const linkFeatureIssue = (projectId: string, featureId: string, reference: string) =>
  send<{ issue: GitHubIssueLink }>("POST", `${project(projectId)}/features/${encodeURIComponent(featureId)}/issue`, { reference }, "Could not link the issue");
export const unlinkFeatureIssue = (projectId: string, featureId: string) =>
  send<{ ok: true }>("DELETE", `${project(projectId)}/features/${encodeURIComponent(featureId)}/issue`, {}, "Could not unlink the issue");
export const setFeatureIssueState = (projectId: string, featureId: string, state: "open" | "closed", stateReason?: "completed" | "not_planned") =>
  send<{ issue: GitHubIssueLink }>("POST", `${project(projectId)}/features/${encodeURIComponent(featureId)}/issue/state`, { state, state_reason: stateReason }, "Could not update the issue");

export const startTodoBranch = (projectId: string, todoId: string) =>
  send<{ git: TodoGit | null }>("POST", `${project(projectId)}/todos/${encodeURIComponent(todoId)}/branch`, {}, "Could not start the branch");
export const setTodoClosesIssue = (projectId: string, todoId: string, closesIssue: boolean) =>
  send<{ git: TodoGit }>("PUT", `${project(projectId)}/todos/${encodeURIComponent(todoId)}/git`, { closes_issue: closesIssue }, "Could not update the to-do");

export const connectGitHubApp = () => send<{ url: string }>("POST", "/api/auth/me/github/connect", {}, "Could not start Connect GitHub");
export const fetchGitHubLinkMode = async () => (await request<{ mode: "app" | "token" }>("/api/auth/me/github/mode", undefined, "Could not load GitHub settings")).mode;
