import { todoBranchName, type TodoGit } from "@konductor/schema";
import { appendUpdate, getFeatureIssueLink, getProject, readConfig, readTodo, setTodoGit } from "@konductor/store";
import { readerClient } from "./credentials.js";
import { createBranch, createLinkedBranch, getBranchSha, getRepository } from "./ops.js";

// ---- to-do branches ------------------------------------------------------------------------

/**
 * The branch a to-do works on, created on first work: `kd/<issue>-<slug>` linked
 * to the feature's issue when there is one (GraphQL `createLinkedBranch`, so it
 * shows under the issue's Development section), else `kd/<slug>-<shortid>`. GitHub
 * calls are best effort: without a credential the branch is still named and
 * recorded, and the first push creates it.
 */
export async function ensureTodoBranch(
  projectId: string,
  todoId: string,
  input: { requester_user_id: string | null; session_id?: string | null },
): Promise<TodoGit | null> {
  const entry = await getProject(projectId);
  if (!entry) return null;
  const config = await readConfig(entry.repo_path).catch(() => null);
  if (!config?.github.repo) return null;
  const gh = { config, repo: config.github.repo, repo_path: entry.repo_path };
  const todo = await readTodo(gh.repo_path, todoId);
  if (!todo) throw new Error(`To-do ${todoId} not found.`);
  if (todo.git && todo.git.repo.toLowerCase() === gh.repo.toLowerCase() && todo.git.pr?.state !== "merged" && todo.git.pr?.state !== "closed") {
    if (input.session_id && !todo.git.session_ids.includes(input.session_id)) {
      const updated = await setTodoGit(gh.repo_path, todo.id, (current) => ({ git: { ...current.git!, session_ids: [...current.git!.session_ids, input.session_id!] } }));
      return updated.git;
    }
    return todo.git;
  }
  const issue = todo.feature_item_id ? await getFeatureIssueLink(gh.repo_path, todo.feature_item_id) : null;
  const branch = todoBranchName(gh.config.github.branch_prefix, todo, issue?.number ?? null);
  const base = gh.config.default_branch;
  const git: TodoGit = {
    repo: gh.repo, branch, base,
    linked_issue_number: issue?.number ?? null,
    pr: null, checks: null, branch_exists: false, closes_issue: todo.git?.closes_issue ?? false,
    created_by_user_id: input.requester_user_id,
    session_ids: input.session_id ? [input.session_id] : [],
  };
  try {
    const reader = await readerClient(gh.config);
    if (reader) {
      const existing = await getBranchSha(reader.client, gh.repo, branch);
      if (existing) git.branch_exists = true;
      else {
        const repository = await getRepository(reader.client, gh.repo);
        const sha = await getBranchSha(reader.client, gh.repo, base);
        if (sha) {
          if (issue?.node_id) await createLinkedBranch(reader.client, { repo: gh.repo, repository_node_id: repository.node_id, issue_node_id: issue.node_id, branch, sha });
          else await createBranch(reader.client, gh.repo, branch, sha);
          git.branch_exists = true;
        }
      }
    }
  } catch {
    // The branch is recorded either way; the first push creates it.
  }
  await setTodoGit(gh.repo_path, todo.id, () => ({ git }));
  await appendUpdate(gh.repo_path, { kind: "brief", subject: "todo", action: "edited", message: `Branch ${branch} started for "${todo.title}"`, agent: "github", feature_item_id: todo.feature_item_id ?? null });
  return git;
}
