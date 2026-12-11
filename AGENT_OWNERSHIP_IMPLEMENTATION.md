# Agent Ownership and Approvals: what is left

The design is built and described in [IMPLEMENTATION.md](./IMPLEMENTATION.md)
("Agent Ownership and Approvals", plus the token and authorization sections).
The authoritative contracts are `packages/schema/src/approvals.ts`,
`packages/schema/src/permissions.ts`, and `packages/schema/src/access-token.ts`.
This file keeps the decisions that shaped it and the work that remains.

## Ground rules

1. A remote instance never holds a personal Claude, OpenAI, or other subscription
   login; provider access on a server is an organization API key.
2. Member-hosted agents run on the member's machine with the member's own harness
   and login; Konductor governs only the token they use.
3. An agent never does more than the person it acts for could do through the
   dashboard (R1).
4. Approvals are given by people, through a surface no bearer token reaches.

## Decisions taken

- **When the policy applies.** Only in server mode with authentication enabled. A
  local instance or an unauthenticated server keeps single-operator behaviour.
- **T2 needs a second person.** The requester never approves their own T2. An
  administrator may, and the approval is flagged `self_approved` in the record and
  the audit log.
- **Expiry.** 24 hours by default; rules may set their own `expiry_hours`.
  Expiry denies and never approves.
- **`git.push.branch` stays T2.** Projects that want agent branches pushed freely
  add a rule (for example `git.push.branch`, target `agent/*`, T0) or approve with
  "Always".
- **Host environments on a server.** Allowed for administrators and holders of
  `agents.remote.host_environments`, always as an `environment.host` request that
  only an administrator approves. They run as the host OS user, so isolation is the
  default for members.
- **Agent-written memory is live immediately**, with its author recorded
  (`source.author_user_id`), rather than "proposed" until promoted.
- **Device confirmation is the dashboard.** `konductor approvals approve|deny`
  prints the request's dashboard link and waits; the signed-in browser session is
  what proves who decided. Only a local instance without sign-in resolves
  directly from the CLI.
- **Agents workspace edits map to permissions:** prompt packs →
  `agents.remote.prompt_packs.edit`, skill profiles → `skill_packs.edit`, providers
  and keys → `providers.edit`, profiles and the default profile →
  `agents.remote.policy.edit`.

## Remaining work

1. **Model proxy.** Sandboxed harnesses still receive the provider key in their
   environment. Run a host-side proxy that holds the key, meters usage per session,
   and enforces budgets before the provider is called; give environments only a
   session-scoped proxy credential.
2. **Verify feature reports against git.** To-dos are verified by GitHub: only a
   merged PR makes one Done (verified), and an agent's own "done" shows as Done
   (reported) (see GitHub Integration). Features have no such check yet; a feature
   marked done by an agent is not compared against its to-dos' PRs.
3. **Approval fatigue data.** Track requests per session and approve-without-viewing
   rates, and tune default tiers from them.
4. **Approver coverage.** Warn in server mode when a project has fewer than two
   approvers (`agents.remote.approve` or administrators).
5. **Explicit handover.** Let a requester hand a session to another member, and an
   administrator reassign one, outside offboarding (R5). Offboarding already
   reassigns.
6. **Memory filtering by author** in Agents › Memory, for approvers checking what an
   agent was told.
7. **Usage reports** grouped by requester, profile, and project. Budgets already
   compute this spend; nothing displays it.
8. **Gate `/preview/:id`** for previews started by `review.publish`, so an approved
   preview is not reachable before its review link is issued.
9. **Triggered sessions** (when triggers exist): the trigger's owner is the
   requester, authority is checked when it fires, and offboarding disables it.
10. **Native list routes.** Filter `/agents` and `/previews` to a token's projects.
