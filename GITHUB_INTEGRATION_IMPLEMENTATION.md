# GitHub Integration

What is built is described in [IMPLEMENTATION.md](./IMPLEMENTATION.md) under
"GitHub Integration". This file records the decisions behind it and what is left.
The contracts are in `packages/schema/src/github.ts`.

## Decisions

The spec left these open. Each was decided as below; change them here first if
the product changes its mind.

- **Bot push when the requester has not linked GitHub: yes.** The host falls back to
  the App's installation token, so GitHub shows `konductor[bot]`. The commits still
  carry `Requested-by`, and the PR body names the requester. The approval record
  says the push was a fallback.
- **Signed-commit repositories: recreate as one bot commit.** Konductor cannot sign
  as a member. When the default branch requires signed commits and the push falls
  back to the bot, the host replays the branch's new changes through GraphQL
  `createCommitOnBranch` (GitHub signs it). The requester is named in the
  `Requested-by` and `Co-authored-by` trailers. A member who has linked GitHub
  pushes as themselves, and their own signing setup applies.
- **Auto-create issues: a project setting, off by default.** It is asked together
  with "Link features to issues" when the repository is connected, and only
  applies while linking is on.
- **Close the issue when the last to-do merges: offer only.** The feature view
  suggests it; a person clicks Close. `Closes #N` in a PR is opt-in per to-do
  ("Merging closes #N"); `Refs #N` is the default.
- **Sub-issues: no.** One feature, one issue. To-dos are branches, not issues.
- **One App per server.** Each server instance registers its own App through the
  manifest flow (`konductor setup --server`, `konductor github app`, or Register
  GitHub App in Configuration). Its private key, client secret, and webhook secret
  stay in host secrets. Konductor does not publish a shared App.
- **Stored PATs are retired once an App exists.** Members then connect through the
  App (OAuth with refreshable user tokens). The PAT routes refuse with
  `GITHUB_APP_REQUIRED`, and existing PAT files are ignored. Local instances keep
  using the operator's `gh` login (or `KONDUCTOR_GITHUB_TOKEN`/`GITHUB_TOKEN`),
  then a token saved in Configuration › Integrations.
- **Commit identity is stamped at push time, not at commit time.** Agents commit
  however their harness does. Before anything leaves the environment, the host
  rewrites the unpushed range so each commit has the requester as author (no-reply
  address) and the Konductor trailers, and checks that the tree is unchanged.
  Nothing in the agent's checkout (hooks, config) has to be trusted. A range with
  merge commits is pushed unstamped and the approval says so.
- **Konductor suggests, GitHub decides delivery.** Issue state only suggests feature
  changes, with one exception: a reopened issue moves a done feature back to
  `needs_revision`. PR events set to-do status, and only a merged PR makes a to-do
  done. An agent's own "done" shows as Done (reported) until then.
- **Titles: last edit wins.** A rename in the dashboard renames the issue; an edit
  on GitHub renames the feature through the sync. Both appear in the update feed.

## Remaining work

1. **Live verification.** Everything was tested against a fake GitHub (signed
   webhooks, conditional reads, a real git repository for commit stamping). The
   App manifest flow, OAuth, `createLinkedBranch`, and `createCommitOnBranch` have
   not yet been run against github.com.
2. **Per-to-do base branch.** Branches start from the project's default branch.
   The spec allows a to-do to name another base; there is no field or UI for it yet.
3. **Preview link in PR bodies.** PR bodies carry the requester, the session link,
   and the issue reference, but not the branch's preview URL.
4. **Label mapping on import.** Labels are applied to issues Konductor opens.
   Mapping labels back to category and phase when importing issues is not built.
5. **Agent-created issues.** Agents can comment on (T1) and close, reopen, or
   retitle (T2) their to-do's linked issue through `request_action`. They cannot
   open a new issue.
6. **Agent title edits.** Feature renames made through MCP `write_status` do not
   reach GitHub; only dashboard renames do.
7. **Ruleset helper.** The spec recommends a ruleset on the default branch (PRs
   required, no force pushes). Konductor already refuses pushes to protected
   branches; it does not check or create the ruleset.
8. **Remote `konductor github`.** The command works on the host machine only. From
   a member's machine, use the dashboard.
9. **Out of scope** (per spec): Linear and Jira, Projects boards, two-way comment
   sync, multi-repository features, non-git VCS.
