# Konductor

## Purpose

Konductor is a control surface for agent-assisted software delivery. It keeps project
status, agent work, runs, files, telemetry, and optional managed assets visible in
one operational workspace.

The operator loop is simple:

1. initialize a repository;
2. start the host or dashboard;
3. launch a coding agent for a feature or direct task;
4. inspect progress, terminal output, status, and assets in one place.

## Product Boundaries

Implemented now:

- Bun CLI, host service, React/Vite dashboard, and MCP bridge.
- Project config and status, with SQLite for frequently changing operational
  state.
- Adapter-driven agents: built-in adapters span several provider ecosystems, and user
  and project manifests may extend the set.
- Tmux-backed agent fleet with a dashboard read-and-send mirror and terminal takeover.
- Feature-scoped and direct task launches, worktrees, prompt packs, skills registry,
  run history, telemetry, and file inspection.
- Optional asset library with nested folders, logical assets, variations,
  provenance, usage state, and opt-in agent metadata.
- Access-token identity foundation: one Konductor-managed internal identity per
  project agent profile, project-scoped external MCP tokens, explicit capability
  grants, expiry/revocation, and an authorization audit log.
- Scope configuration for projects and Project Profiles: appearance, GitHub connection,
  access-token management, local user/admin records, authentication readiness, and
  persisted SSH reverse-tunnel plans.
- Preview instances: the host runs a project branch's dev command in its own worktree
  and tmux window on a port drawn from a host-wide preview range, avoiding operator-
  reserved ports; the `/preview/:id/` proxy can serve it through the host port.
- Customer reviews: tokenized review links that frame a preview instance, collect
  pointer-annotated change requests, and list them for the operator.
- GitHub: one primary repository per project, features linked to issues, to-do
  branches with PR and CI state read back from GitHub, and pushes and pull requests
  made by the host as the requesting member through the instance's own GitHub App.
- `/root`: a super-admin route, separate from dashboard sessions, guarded by a
  32-character key generated once by `konductor setup`. It lists persisted project
  spaces and creates new ones, each with its own admin account.
- First-run onboarding: a multi-step wizard shown once per browser before the
  dashboard renders. It sets host-wide feature flags (asset manager, docs/wiki
  manager, customer endpoint) that Configuration › Features can change afterward;
  disabling one hides its dashboard tab everywhere instead of leaving an unused tab
  visible.
- Per-project feature toggles: `konductor.config.json`'s `features` block
  (`wiki_enabled`, `assets_enabled`, `reviews_enabled`) narrows the host-wide flags
  above to a single project, editable from that project's Configuration › Features
  tab. A project's tab only shows when both the host flag and the project's own
  toggle allow it, so different projects and Project Spaces can carry different
  feature sets even though onboarding asks for these once, host-wide.
- Learning project: `konductor setup` scaffolds a small sample project (once, at
  `~/konductor-learning-project`) with seeded status phases/features/to-dos, a
  sample asset bucket, and wiki/assets/reviews all turned on, so a fresh install has
  something to look at immediately. The wiki content itself is a placeholder file
  until Konductor's dedicated wiki content type ships.

Not implemented:

- queues, DAG scheduling, or interactive browser terminals;
- asset submission approval, generated asset previews, and asset-level customer
  feedback workflows;
- persistent project profiles, profile-aware registration, or profile APIs;
- remote MCP transport, remote host exposure, login/session handling, invitations,
  live tunnel supervision, and end-to-end authorization on every host/dashboard
  route.

Progress comes from status phase/item rollups, not telemetry.

## Architecture

### Project state

Each initialized repository owns human-readable configuration and status plus
operational state:

```text
konductor.config.json
.konductor/
  status/current.json
  state.sqlite                    # updates, decisions, telemetry, asset metadata, reviews
  history/
  backups/
  runs/
  assets/files/
```

`konductor.config.json` is currently written as `0.3.0`. The schemas in
`packages/schema` are the source of truth; the store normalizes supported older
formats on read. Status remains a complete JSON snapshot with backups, while SQLite
owns mutable operational records. See [STORAGE.md](./STORAGE.md) for migration,
concurrency, and backup rules.

### Machine-level state

The host state store contains the project registry, authoritative run summaries,
preview instances, host-wide port settings, scope configuration, password-hashed local user records, access-token hashes, and
authorization audit events, plus PID/state/log files, mirrored run logs, protected
internal-token secrets, and isolated harness configuration under
`harnesses/<adapter-id>`. `KONDUCTOR_HOME` can relocate this installation state; all
participating Konductor processes must use the same value.
Missing built-in harnesses can be installed, after explicit operator confirmation,
under `harnesses/<adapter-id>/runtime` without replacing system installations.

### Runtime pieces

- `konductor start` runs the host (process supervisor and HTTP API), then the
  dashboard (served by the host from a current `apps/web/dist`, otherwise the Vite
  dev server), then opens it; `--headless` runs only the host and disables its idle
  shutdown; `konductor stop` stops both; `start --status` reports them. `host` and
  `dashboard` remain as deprecated aliases.
- `konductor agent` and `konductor session` ask that host to create and supervise
  sessions: a harness driven through a structured transport (or tmux) inside an
  environment.
- MCP tools live in `packages/mcp`: one registry (`src/tools/*`, one module per tool
  family) written against a `Backend` interface (`src/types.ts`). `LocalBackend`
  reads and writes the checkout and host SQLite; `RemoteBackend` sends the same calls
  to a host's `/agent/v1/*` API. The tools cover project/run context, status/update
  writes, to-dos, decisions, assets (gated by the project's asset policy), and project
  memory. `konductor mcp serve` connects the registry to stdio, locally or (with
  `--host <url>` / `--remote <name>`) against a remote host; the host serves it over
  Streamable HTTP at `/mcp`. `konductor mcp config` prints per-adapter blocks for
  that endpoint.
- The dashboard reads project data and calls the host for live operations.
- `konductor preview` and `konductor ports` manage preview instances and the ports
  they may use.
- `packages/github` talks to GitHub. Server instances receive webhooks at
  `/github/webhook`, and local instances poll while the dashboard is open.
  `konductor github` shows status, resyncs, and links repositories on the host
  machine.

### Access identities and permissions

Access tokens are identities as well as credentials. Internal tokens are created and
rotated by Konductor, bound to exactly one project and agent profile, injected into
host-launched agents, and used to attribute MCP actions. External tokens are shown
once at creation, can expire or be revoked, and carry one or more explicit project
grants. Roles expand to persisted capabilities at issuance so later role changes do
not silently increase an existing token's authority; custom grants support strict
least privilege. Token hashes and audit events live in host SQLite. Recoverable
internal secrets live separately under a mode-restricted host secrets directory.

Two more kinds act for a person. A **delegated** token (`dlg`, contributor rights,
never `decisions.resolve`) is what a member's own agents use; `konductor connect`
mints one next to the member's personal CLI token. On a server, each instance
session gets its own **session-bound internal token** (`ensureSessionToken`),
revoked when the session is archived. Tokens record `on_behalf_of_user_id`, and
authentication intersects the token's grant with that person's current project
permissions on every call (rule R1, `userAllowsTokenPermission` in
`packages/schema/src/permissions.ts`): a disabled or deleted person's tokens stop
working at once, and a narrowed permission set narrows their tokens with it.

Every MCP session must authenticate, and every protected tool call rechecks the token's
current project grant, capability, expiry, and revocation state. Successful tool calls,
not process starts, update token usage. Failed startup and per-call authentication is
also audited. Host-launched profiles receive their internal credential automatically;
independently launched agents must supply a scoped external credential through the
environment or a protected token file. Only an internal token matching the injected
profile may carry run/profile attribution; external credentials cannot claim injected
run, feature, or agent-profile identity.

The host exposes the same tools to agents on other machines through two
token-authenticated surfaces that never use dashboard cookies: the agent API under
`/agent/v1/*` (`GET /session` and `/projects/:id/session` for identity and project
resolution; per project `config`, `context`, `status` GET/PUT, `updates`, `todos`,
`decisions` and `…/resolve`, `assets…`, `memory…`, `actions` for boundary-action
requests; route table in
`packages/mcp/src/agent-api.ts`, each route bound to a tool's capability) and
Streamable HTTP MCP at `/mcp`. Every request re-authenticates the bearer for the
project and capability, applies the asset policy, takes from an in-memory per-token
bucket (default 60 writes and 600 reads a minute, `KONDUCTOR_AGENT_RATE_LIMIT`), and
is audited as `mcp.<tool>`. Bodies are capped at 1 MB, or the 25 MB asset limit in
base64 for uploads. Run context comes from the token alone: an internal token keeps
its agent profile, an external one gets none, and request headers are ignored. A
token granted on one project needs no project id. `/mcp` keeps one session per token
(a new initialize closes the previous one), rejects a request whose bearer does not
match the session's, closes the session once its token is revoked or expires, and
drops sessions idle for an hour; sessions are in memory only.

The host's native CLI routes (`/agents`, `/runs/…`, `/projects/:id/runs|agents|…`,
`/previews…`, `/adapters`, `/health`) stay open on a local loopback host. They are
guarded when the host binds a non-loopback address, or the instance is in server mode
with authentication enabled (`nativeGuardRequired`, `packages/host/src/
guard-policy.ts`). A guarded route accepts the host-local key (a mode-600 secret at
`secrets/host/host-local.key` that the host creates and same-machine processes send:
the CLI, the dashboard API's proxy), a dashboard session with `runs:read` for reads,
or a bearer token whose grant covers the addressed project, run, agent, or preview
with `runs.read`, `runs.launch`, `runs.message`, or `runs.stop`. Unauthenticated
`/health` returns only `{ ok: true }`. `konductor start --bind` refuses a non-loopback
address until authentication is enabled in some scope, and warns when TLS
termination is not recorded. The host stamps `x-konductor-peer-address` from the
socket (dropping any client copy); so does the Vite dev middleware.

### Dashboard sessions and authorization

Local users (`AuthUser` in `packages/schema`) belong to a Project Space and sign in
to the dashboard with email and password. Passwords are salted scrypt hashes. A successful sign-in creates a
server-side session and hands the browser one HttpOnly, SameSite=Lax cookie whose
value is an AES-256-GCM envelope (host-only key under the secrets directory) around
the session id and a random secret; the database stores only the secret's SHA-256,
so neither a copied cookie nor a copied database alone resumes a session. Sessions
expire after 30 days, can be revoked individually or all at once, and die with the
user's disablement. Sign-in attempts are throttled per address and audited alongside
token events.

The shared route table carries one guard. While no configuration scope has enabled
authentication the dashboard stays open, as before. Once any scope enables it, every
`/api` route except sign-in and customer review links needs a live session plus the
permission the policy table (`packages/api/src/auth/policy.ts`) assigns to that
method and path; state-changing requests must also come from the dashboard's own
origin. Roles expand to dashboard permissions (`AUTH_ROLE_PERMISSIONS`): `admin` holds
all of them; `member` holds project, run, file, asset, and review read/write plus
`config:read`, and never `users:manage`, `tokens:manage`, or `projects:delete`.

Beyond the email/password credential, a user record carries a **profile**: the
short `display_name` shown across the dashboard, plus optional `full_name`, a
space-unique lowercase `username`, pronouns, title, location, IANA time zone, and
bio (`AuthUserProfileSchema`). Signed-in users edit their own, as far as
their permission sets allow, through `PATCH /api/auth/me/profile`; administrators edit members of their space through
`PATCH /api/config/project_space/:id/auth/users/:userId/profile`.

**Profile pictures** are uploaded as a raw body to `PUT /api/auth/me/avatar` (PNG,
JPEG, WebP, or GIF, at most 2 MB, type detected from the bytes; SVG is refused) and
served from `GET /api/auth/users/:userId/avatar` to users of the same space. Bytes
go through the `MediaStorage` adapter in `packages/store/src/media-storage.ts`;
only the local adapter is implemented. `KONDUCTOR_MEDIA_STORAGE=s3` selects a stub
that fails every call until an S3 adapter is written.

Each user can link their **own GitHub account**. On an instance with a GitHub App,
Connect GitHub runs the App's OAuth flow (`POST /api/auth/me/github/connect`, then
`GET /api/auth/me/github/callback`) and stores a refreshable App user token. Local
instances without an App accept a personal access token instead (`POST
/api/auth/me/github`). Tokens stay in host secrets and the user record keeps only
the public account and `token_kind`. Pushes and pull requests use this token (see
GitHub Integration). The dashboard shows the uploaded picture first, then the
GitHub avatar, then initials.
The profile surfaces need a session, so they are only available once authentication
is enabled.

Administrators create users from the Project Space configuration. A `member`
carries **permission sets**: each set names a selection from the fine-grained
`UserPermissionSchema` catalog (`packages/schema/src/permissions.ts`; assets, remote
instance agents, features/phases, to-dos, decisions, tokens, reviews) and the
projects it applies to. Within one user a project belongs to at most one set;
`validatePermissionSets` enforces that in the store, the API, and the form.
Administrators carry no sets and have full access. Sets are enforced: after the
coarse check, `packages/api/src/auth/project-policy.ts` maps each project-scoped
write route to the set permission it needs (`decisions.resolve`, `features.add`,
`agents.remote.use`, …), to `participant` (any set covering the project) for
writes with no rule of their own, or to `admin`. Every member reads every project.
The `account.*` permissions (own name, details, picture) sit in the same sets but are
not tied to a project: one set granting them is enough, and the store refuses the
rest with `ACCOUNT_PERMISSION_DENIED`. Sets saved before they existed were given all
three once, on upgrade.
Routes that address a session, token, or approval check in their handlers once
the project is known; the Agents workspace route checks which parts changed. A
member with `tokens.manage` on a project manages that project's tokens. The host's
terminal WebSocket honours the same session, in development through the Vite proxy
and in production directly.

A host can now be bound to a network address behind sign-in, with its native routes
token-guarded (see "Access identities and permissions"). Administrators disable or
remove members from the user list, which offboards them (see "Agent Ownership and
Approvals"); invitation flows are still to come. The only active administrator can be
removed only as the last user, and only with authentication off
(`authUserRemovalBlock`); with another active administrator, anyone can be removed,
including yourself.

### Root route

`/root` is a break-glass super-admin surface, deliberately outside the dashboard
session/permission system above: it exists to create the accounts that system
depends on, so it cannot depend on them itself. `konductor setup` generates a single
32-character key once, under `<KONDUCTOR_HOME>/secrets/root.key` (mode 600), and
prints it exactly once. Posting that key to `/api/root/login` sets a separate,
stateless, AES-256-GCM-sealed session cookie good for 12 hours; there is no per-visit
database row, so revoking every root session means deleting
`<KONDUCTOR_HOME>/secrets/root-session.key` to invalidate the encryption key. Root
login attempts share the dashboard's login throttle.

A project space (`ProjectSpace` in `packages/schema`) is a named, persisted
`project_space` configuration-scope id; `/root` lists existing spaces and creates new
ones, and creating one also creates its first admin (`AuthUser`, scope `project_space`)
in the same call. This does not yet namespace project registration itself — see
"Project Profiles" and "Next Work" below.

### Instances: server setup and remotes

An instance is one host process and its `KONDUCTOR_HOME`. `InstanceSettingsSchema`
(`packages/schema/src/instance.ts`) is stored on the `host`/`local` configuration
scope as `instance` (mode `local`|`server`, `public_url`, bind host/port, `tls`,
`default_environment`, `configured_at`); environment provider settings sit beside it
as `environments` (`EnvironmentProviderSettingsSchema`), holding only secret refs.
`packages/store/src/instance.ts` owns them: `readInstanceSettings`,
`writeInstanceSettings`, `isInstanceConfigured`, `applyServerSetup`, host secrets
(`writeSecret`/`readSecret` → mode-600 files under `secrets/host/`, refs like
`host/e2b-api-key`), and the client remotes file (`<KONDUCTOR_HOME>/remotes.json`,
tokens in `secrets/remotes/<name>`) with `addRemote`, `removeRemote`, `useRemote`,
`listRemotes`, and `resolveRemote(name?)` (argument, else `KONDUCTOR_REMOTE`, else
`current`).

Server setup runs the same steps from `konductor setup --server` and
`POST /api/instance/setup`: root key; public URL and bind; optional sign-in with the
first admin (skipping keeps the bind on loopback); default environment and sandbox
credentials; service unit and proxy snippets (CLI only); next steps. Each step is
idempotent. The endpoint is public in the policy table but checks its own guard: a
root session or a signed-in admin at any time; otherwise only a direct loopback
request (loopback Host, no forwarding headers, and a loopback
`x-konductor-peer-address` when the serving adapter supplies one) while the instance
is unconfigured, or while authentication is still off. When it creates the admin it
also signs the browser in. `GET /api/instance` (public) returns `InstanceInfoSchema`.

Members connect with `konductor connect <url>`: it validates `/api/instance`, signs
in, and calls `POST /api/auth/cli-token`, which mints a personal external token for
the signed-in user granted on every registered project (`administrator` for admins,
`operator` for members) and returns it once. The dashboard wizard offers the
"On a server for my team" path only while `/api/instance` reports unconfigured;
members of a configured server skip onboarding.

### Errors

Every HTTP surface (dashboard API, host, agent API) answers a failure with one
envelope, `ApiErrorBodySchema` in `packages/schema/src/errors.ts`:
`{ error, code, category, hint, details, reference?, run_id? }`. `error` is one
operator-readable sentence, `hint` the next step, `details` per-field or per-item
problems.

`code` is a stable identifier from the catalog `ERROR_CODES` in the same file, which
maps each of the ~235 codes to a category: `invalid`, `unauthenticated`, `forbidden`,
`not_found`, `conflict`, `limit`, `pending` (a 202 waiting on an approval),
`unavailable` (host, tmux, git or GitHub unreachable), `failed` (an operation ran and
failed), and `internal`. A category sets the default HTTP status. `ApiError` and
`HostApiError` accept only catalogued codes, so a new code is a compile error until
it is added, and `errors.test.ts` fails on any `code: "…"` literal that is missing
from the catalog. Codes are never renamed or reused, because the CLI, the dashboard
and external agents match on them. Clients read an unknown code's category from the
HTTP status (`errorCategoryOf`).

Anything thrown that is not an `ApiError`/`HostApiError` is a fault, not an answer:
the response is a generic `INTERNAL_ERROR` (dashboard API), `HOST_ERROR` (host), or
`AGENT_API_ERROR` (agent API) with a `reference` such as `err_3k9x2m7q`. The full
error is written to the process log under that reference. Raw exception messages
(paths, SQL, stack fragments) never reach a response. The agent API's token
failures keep their lowercase `reason` as `code` (`expired`, `revoked`,
`wrong_project`, …); they predate the catalog and agents already match on them.

The dashboard reads every failure through `apps/web/src/lib/errors.ts`: client
helpers throw `ApiError` (with `category` derived from the catalog), a request that
never reaches Konductor becomes `CONNECTION_FAILED`, and a non-JSON 5xx from a proxy
reads as "Konductor is not responding." `formatApiError` produces operator text
(headline, next step, details, `Reference err_…`) and never prints codes. A plain
`Error` is treated as a dashboard bug and shown as "Something went wrong."; checks
the dashboard runs itself (a missing field, a bad URL) throw `InputError`, whose
message is shown as written. How errors look is in [DESIGN.md](./DESIGN.md#errors).

The CLI prints every failed request the same way (`packages/cli/src/commands/errors.ts`):
the message, then the next step, details, the run and log reference, and last the
code with its category, dimmed, for scripts and bug reports. It exits 1.

## Agent Runs

Agent work is organised as **sessions**. A session (`SessionSchema`) is the durable
unit: project, profile, adapter, transport, environment, title, owner and
visibility, the harness's own session id, and an append-only event log in host
SQLite. A **run** (`RunSummarySchema`) is one attachment of a transport to a session:
`launch`, `resume`, `fork`, `takeover`, or `handback` (`run_kind`). Legacy v1 runs
were migrated to one session each (`ses_run_<runId>`).

### Launch

The session supervisor (`packages/host/src/sessions/`) owns every launch, from the
dashboard (`POST /api/projects/:id/sessions`, or the v1 `/api/project/:id/runs`), the
CLI (`konductor agent start`), and consolidation. For each launch it:

1. resolves the profile, adapter, provider/model, selected to-dos and features,
   prompt packs, decision hand-off, and orchestration exactly as v1 did
   (`launch-plan.ts`; same validation codes). To-dos lead the brief; features are
   context. Every brief also carries a "Project Memory" block (below). The brief
   opens with one short preamble (`preamble` in `packages/host/src/prompt.ts`): the
   brief already holds the selected work, so the agent uses Konductor tools only for
   what is missing, records state changes with `update_todo`/`write_status`, and
   writes no progress reports. There are no task types. Prompt packs are optional:
   a run gets one only when it is picked at launch; the others are listed by id and
   `description` so the agent can load one with `get_prompt_pack`. The pack once
   seeded into every project (`konductor-default`) is dropped from configs, and a
   pack's legacy `mcp_reminder` is not added to the brief;
2. picks the environment kind: launch request, else profile `environment`, else the
   instance's `default_environment` once the instance is configured, else
   `worktree` when the request or profile asks for one, else `local`. Remote kinds
   (`e2b`, `daytona`, `modal`, `managed`, `fleet`) are refused with `PUBLIC_URL_REQUIRED`
   when the instance has no `public_url`;
3. provisions the environment through `@konductor/environments` and persists its
   record (`environments.ts`). A `fleet` environment is a `workspace` task on the
   orchestrator's ruler (settings `environments.fleet`: ruler URL and the folder
   `orch-ruler operator` wrote). The ruler places it on a machine, which checks the
   branch out and holds it; the transport's harness then runs there through
   `Ruler.Process`, stdio streamed through the ruler. The task carries the session
   id, so fleet events share the session's trace. While its machine is offline the
   environment is kept: attaching fails with `ENVIRONMENT_UNREACHABLE` until the
   machine is back, and nothing is provisioned in its place. The protocol is the
   orchestrator's spec, copied into `packages/environments/fleet-spec` by
   `scripts/sync-fleet-spec.sh`;
4. selects the transport: launch request or profile pin, else the manifest's
   structured transports in order, else `tmux`. `managed` environments always use
   `managed_agents`;
5. creates the session and run, injects `KONDUCTOR_*` attribution (run, session,
   profile, slug, features, to-dos, decision, source, launch mode, internal token)
   and gives the harness Konductor's MCP server: stdio `konductor mcp serve` for
   `local`/`worktree`, the same inside `docker` pointed at the host, and
   `<public_url>/mcp` with the internal token for remote kinds;
6. starts the transport and pumps its events into the log in small batches
   (consecutive text deltas of one message coalesced), folding them into session
   status and the run's `agent_status` (`StatusTracker`). `run.ended` finalizes the
   run (status, exit code, `ended_at`, milestones; a run without a status write is
   noted in the run log only) and leaves the session `done`, `failed`, or
   `suspended`. A successful `git push` tool call (any tool whose input `command`
   runs `git push`) is logged to the update feed by the host with the pushed
   branches, their commits, and the user who sent the latest message
   (`sessions/git-push.ts`). tmux runs emit no tool events, so their pushes are not
   logged yet.

The Claude Agent SDK transport isolates runs from the machine owner's setup:
`settingSources: ["project"]` (the repo's `.claude/settings.json` and CLAUDE.md
only) with `strictMcpConfig: true` (only the MCP servers Konductor passes), and
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. API-key runs (`ANTHROPIC_API_KEY` set) in
`ask` permission mode get `CLAUDE_CODE_PROMPT_CACHE_TTL=1h`, since an approval wait
often outlasts the default 5-minute cache. Explicit values in the environment win.
Codex and ACP isolation is not yet checked.

`get_project_context` returns only what a brief lacks: project id/name, run
context, important paths, open decisions (summaries), pack ids with descriptions,
and asset access. It carries no config and no pack text, since tool results stay in
the conversation and every later request reads them again.

tmux remains a transport: adapters without a structured transport, a profile
pinned to `tmux`, and takeovers run in a pane. That path keeps v1's isolated harness
config for MCP, the task-file brief with a one-line kickoff sent once the input box
is up, screen-pattern status, and OTLP telemetry.

An orchestrator launch carries a maximum subagent count and a subagent model, both
defaulting from the profile's `orchestration` block. Subagents are the harness's own
(same adapter and provider); the subagent model is validated against the manifest,
the brief gains an "Orchestration" block, and the harness environment gets
`KONDUCTOR_LAUNCH_MODE`, `KONDUCTOR_MAX_SUBAGENTS`, `KONDUCTOR_SUBAGENT_MODEL`, and
the manifest's `subagents.model_env` when declared. The run stores `orchestration`.
On the Claude Agent SDK transport the cap is held by Konductor: SDK hooks
(`PreToolUse` on the `Agent`/`Task` tool, `SubagentStart`/`SubagentStop`) count
running subagents and deny a start past the cap in every permission mode, emitting
`limit.reached` and `subagent.changed`. Elsewhere the cap is advisory (brief and
environment only), and the run's policy says so.

### Agent profiles and run policy

A profile is an execution policy: harness, provider and connection, model, reasoning
`effort`, transport, environment, permission mode, MCP, orchestration defaults,
`limits` (`max_budget_usd` per run, `max_turns` per operator message), and a kickoff
`context` budget (`max_brief_tokens`, `max_file_ref_tokens`). A launch may override
effort and limits for one run (`effort`, `max_budget_usd`, `max_turns` on the launch
body, `--effort`/`--max-budget`/`--max-turns` on the CLI); resumes use the profile's.

`packages/schema/src/profile-policy.ts` holds the shared pieces:

- **Capability registry.** `harnessCapabilities(manifest, transport)` marks model
  selection, effort (and accepted levels), token, cost and context reporting, native
  budget and turn limits, compaction events, MCP, permission prompts, subagents,
  subagent cap, and subagent spend as `supported`, `unsupported`, or `unverified`
  per transport. The adapter catalog returns it per transport.
- **Run policy.** `resolveRunPolicy` turns limits into enforcement levels: `native`
  (the harness stops itself: Claude SDK `maxBudgetUsd`/`maxTurns`), `konductor`
  (the supervisor stops the run once recorded cost reaches the limit; the turn in
  flight may overshoot), `advisory`, or `none`. It also labels token and cost
  accuracy and whether subagent spend is included. The run stores it as `policy`,
  and the startup log prints each limit with its level. Nothing claims a limit the
  transport cannot hold.
- **Preflight.** `validateProfile` reports errors (unknown provider, incompatible or
  disabled connection, unsupported transport pin or effort level) and warnings (MCP
  or a model the transport ignores, limits nothing enforces). The dashboard shows
  them live, the workspace save route refuses errors in added or changed profiles
  (`PROFILE_INVALID`), and the launch plan refuses them before anything starts.
- **Models.** A manifest provider's `models_catalog` names its entry in the public
  models.dev catalog. `adapterCatalog` serves that list in place of the manifest's
  `models`, reduced to models with text output and tool calls, newest first, with
  `models_source` saying where it came from (`packages/agents/src/models/catalog.ts`).
  The reduced copy is cached in `<KONDUCTOR_HOME>/cache/model-catalog.json` for 12 hours and
  refreshed behind the request; offline, the manifest's list stands.
  `KONDUCTOR_MODEL_CATALOG_URL` points elsewhere or turns it `off`.
  `GET /api/project/:id/provider-connections/:connectionId/models` asks a connection's
  own endpoint, using only the key saved for that connection, and keeps what an agent
  can run (`packages/agents/src/models/connection.ts`). A manifest provider narrows its
  list to what the harness runs with `models_match` and `hide_deprecated`, and names the
  provider's usual base URL as `endpoint`. Pi's providers that models.dev does not cover
  are copied from Pi's own data in `packages/agents/src/adapters/pi-models.ts`. Lists never restrict: a
  profile may name any id, and the dashboard marks ids the list does not know.
- **Model in use.** `session.model` is what was asked for; `session.reported_model` is
  what the harness says it runs (`model.reported` events from the Claude, Codex and ACP
  transports). ACP agents whose command takes no model (OpenCode) are set through the
  session's `model` config option on every open. A refused model leaves an error in the
  timeline naming the model that runs instead.
- **Argv.** `parseArgv`/`formatArgv` read extra arguments shell-style (quotes,
  escapes, no expansion).

The Claude SDK transport passes `effort`, reports `context.updated` (live context
occupancy against the model window, separate from cumulative usage) and
`context.compacted`. Codex passes `effort` on `turn/start` and reports occupancy from
`thread/tokenUsage/updated`; both are marked unverified. The session keeps the latest
occupancy as `context`.

The kickoff brief is budgeted (`composePrompt`, `fileRefBlocks` in
`packages/host/src/prompt.ts`): prompt-pack file references are deduplicated,
refused outside the repository, cut at the per-file budget with a marker naming the
file, and once the brief budget is spent the rest are listed by path for the agent to
read. Sizes are estimated at four characters a token. The run stores `kickoff`
(estimate, budgets, and every omission with its reason), and the startup log lists
them.

`agents.max_concurrent_sessions` caps sessions with a live run per project; launch,
resume, and fork past it are refused with `CONCURRENCY_LIMIT_REACHED` (takeover and
hand-back replace a run and are not counted).

### Operating a session

- **Message, interrupt, permissions, stop**: messages go to the live transport; a
  message to a detached session resumes it with that message. Permission requests
  are `permission.requested` events; the operator's answer is recorded on
  `permission.resolved` with who answered. Open requests are cancelled when a run
  ends.
- **Resume**: a new run on the same session. Structured transports resume the
  harness by its session id with the session's usage as `usage_baseline`, so usage
  events stay per-run deltas; the environment is reattached or re-provisioned.
- **Fork at seq N**: a new session with `forked_from`, reading the parent's events up
  to N before its own, in its own environment of the same kind. A fork at the end
  of the log uses the harness's native fork when the transport supports it;
  otherwise the new harness is primed with a transcript built from events ≤ N.
- **Takeover and hand-back**: takeover waits for a turn boundary (or interrupts),
  stops the structured run, appends `transport.handoff`, and starts the harness's
  interactive CLI on the same harness session in a tmux pane inside the
  environment (`run_kind: takeover`). Hand-back stops the pane, appends the reverse
  hand-off, and resumes the structured transport (`run_kind: handback`). Remote CLI
  takeover uses the host's `/runs/:id/attach` WebSocket (keystrokes in, screen out).
  `GET /sessions/:id/takeover` (`TakeoverStatusSchema`) says whether a takeover can
  start, or returns the attach command of a running one, and changes nothing; only
  steerers may read it. Support is checked before the running agent is stopped: the
  environment's `attachSupport()` (E2B, Daytona, Modal and managed refuse with a
  reason; Docker needs tmux in the image), a resumable harness session, and tmux on
  the host. A second takeover returns the same window. A window that has closed is
  `TAKEOVER_TARGET_GONE`, never a dead command.
- **Attach commands**: `attach.command` runs on the machine that owns the tmux
  server; `attach.ssh_command` is the same attach over SSH. It exists only when an
  administrator has saved `instance.ssh_access` (host or alias, user, port,
  container; `PUT /api/config/host/local/ssh`). It is never derived from
  `public_url`, and no keys are stored. Jump hosts and other options belong in an SSH
  alias. When the host itself runs in a container, the container's name is required
  and the command goes through `docker exec`. The SSH user must be the account that
  owns the tmux server, usually the one Konductor runs as.
- **Archive** stops the session and destroys its environment (a dirty worktree is
  kept and the refusal logged). Environments without a host checkout are suspended
  after `idle_suspend_minutes` with nothing attached.
- **Host restart**: tmux panes that survived are re-adopted and dead ones
  finalized; a structured run's harness died with the host, so its session becomes
  `suspended` with an error event and is resumed on demand. Environments that
  survive restarts are reattached lazily on resume. On a clean shutdown tmux runs
  stop and structured sessions detach as `suspended`.

The v1 surfaces are mapped onto sessions: `/agents` and the slug routes (send, read,
explain, respond, stop) address live runs of any transport; `read` on a structured
session returns recent transcript lines and `respond` answers its oldest open
permission request. `/runs/:id` and the run history are unchanged.

### Live stream and APIs

The host streams a session at `/sessions/:id/stream?after=<seq>` and, for the
dashboard, at the same path under `/api`: catch-up pages of `{ events }`, then live
batches, plus `{ session }` whenever the record changes. It honours the dashboard
session cookie like the terminal stream. The dashboard API (`packages/api/src/routes/sessions.ts`)
serves sessions, events, blobs, memory, and environments from the store and forwards
anything that drives a harness to the host. Private sessions are visible to their
owner and admins once authentication is enabled. Agents reach sessions through
`/agent/v1/projects/:id/sessions` and the read-only MCP tools `session_list` and
`session_events`; they see project-visible sessions and their own.

The supervisor also records commits: when a shell tool call that runs `git commit`
completes successfully, it parses git's `[branch sha] message` summary line from the
output and appends a `git.commit` event (`sha`, `message`, `branch`) after the
`tool.completed` event. Now's score draws these as commit marks. Commits made any
other way (a hook, a script that wraps git) are not detected.

## Agent Ownership and Approvals

On a server instance with sign-in (`mode: server` and authentication enabled),
every agent acts for a person and boundary actions wait for people. A local
instance, or a server nobody signs in to, keeps the single-operator behaviour:
the policy below is inactive and `request_action` runs at once.

**Ownership.** The member who launches a session is its requester
(`owner_user_id`). Steering it (messages, permission answers, interrupt, stop,
resume, takeover, hand-back, archive, rename) needs the requester, an
administrator, or `agents.remote.steer` on the project (R4); the dashboard API and
the host's native routes both check it, and a bearer-token caller is whoever its
token acts for, whatever the body claims. Whoever forks a session owns the fork
(R5), and standing grants stay with the parent. Every session event carries an
`actor` (`{ kind: human | agent | system, user_id, token_id, on_behalf_of_user_id,
label }`, R3); per-event actors come from the run (who answered a prompt, who sent
a message, who stopped it). Memory entries record `source.author_user_id`.

**Action classes and tiers.** `packages/schema/src/approvals.ts` names the classes
and their default tiers: T0 allowed (`sandbox.work`, Konductor reads and own
writes), T1 answered by the requester or a steerer (`harness.prompt`,
`network.egress`), T2 answered by an approver who is not the requester
(`git.push.branch`, `git.pull_request`, `review.publish`, `spend.over_budget`,
`provider.escalate`, `environment.host`, `konductor.destructive`,
`external.write`), and T3 never (`git.push.protected`, `self.modify`,
`secrets.read`, which no rule can lower). A project's `agent_policy` in
`konductor.config.json` holds ordered rules (classes, environment kinds, profiles,
requesters, a target glob, a minimum cost, tier, per-rule expiry); the first match
wins (`classifyAction`). `agent_policy.allow_everything` (asked during `konductor
init`, toggled under Approvals → Policy) makes every class T0 except the fixed T3
classes, a matching rule set to T3, and `spend.over_budget`. Harness permission prompts are classified from the tool
call (`packages/host/src/approvals/classify.ts`): git pushes by branch, `gh pr
create`, network tools, reads of Konductor secrets; anything else is sandbox work
in an isolated environment and a harness prompt on the server's own checkout.

**Requests.** An `ApprovalRequest` (SQLite `approvals`) binds the exact payload by
hash. T1 harness prompts are inline: the harness waits up to
`inline_timeout_seconds` (default 300) for the requester's answer, then the prompt
is denied with "Approval `<id>` requested… continue with other work" and the
request becomes deferred. T2 prompts are deferred at once. After a restart, inline
requests become deferred. Requests expire (default 24 hours, per rule) and expiry
counts as a denial. While a session has a deferred request it shows
`waiting_approval`. Agents ask for boundary actions with the `request_action` tool
(`git.push.branch`, `git.pull_request`, `review.publish`; agent API
`POST /projects/:id/actions`) and read them with `approval_status`. Git requests
are bound to the session's branch and current commit and take a branch lease
(`branch_leases`: one session per branch; others fork or wait). On a server, an
instance session's `resolve_decision`, `delete_asset`, `delete_asset_variation`,
and `memory_forget` become `konductor.destructive` requests instead of running.

**Resolution.** Only people resolve, through the dashboard's cookie session
(`/api/approvals/:id/resolve`, forwarded to the host's host-local-only
`/approvals/:id/resolve`) or `konductor approvals approve`, which sends the person
to the dashboard to confirm. Approvers hold `agents.remote.approve` on the project;
the requester never approves their own T2, except an administrator, which is
recorded as `self_approved`. `environment.host` is approved by administrators only.
An approval grants once, for the rest of the session (harness prompts and budget
overruns), or as a standing rule written into `agent_policy` (refused for work
that traces back to a customer review while `forbid_rules_for_customer_work` is
on). Every create, resolve, and run is audited.

**Execution.** The host runs approved requests itself (`packages/host/src/approvals/
executors.ts`): a push re-reads the branch head and, if it moved, supersedes the
request with a fresh one; on a GitHub-connected project it then pushes as the
requester and a pull request is opened as them (see GitHub Integration); `review.publish` starts a preview; a deferred harness
prompt tells the agent to retry (a matching grant then lets that exact call
through); an approved launch starts the session; a destructive tool call runs
with the session's token, rechecking its authority. A person can push a session's
branch from the session view (`POST /api/sessions/:id/push`), bound the same way;
protected branches are refused.

**Environments, budgets, and launches.** Members launch only isolated
environments (`docker`, `e2b`, `daytona`, `modal`, `managed`, `fleet`); `local` and
`worktree` on a server need an administrator or `agents.remote.host_environments`
plus an `environment.host` approval. `permission_mode: bypass` is refused outside
isolated environments. A launch that picks another provider or model than its
profile is `provider.escalate`. Budgets (`agent_policy.budgets`: per session, per
member per UTC day, per project per UTC month, from recorded usage) block new
launches once reached and pause a running session with a `spend.over_budget`
request. The Docker provider refuses to mount the host home, `KONDUCTOR_HOME`, the
root, or any directory containing them.

**Offboarding (R6).** Disabling or removing a member pauses their live sessions,
revokes their tokens and their sessions' tokens, cancels their pending requests,
and reassigns their sessions to the administrator doing it.

## GitHub Integration

One primary repository per project (`konductor.config.json` → `github`). Features
link to issues, to-dos get branches, and delivery state (PR, merge, CI) is read
back from GitHub instead of taken from agent reports. Agents never hold GitHub
credentials. The code is in `packages/github` (client, App auth, OAuth, webhooks,
sync, poller); the host side is in `packages/host/src/approvals/github.ts`.
Decisions and remaining work are in
[GITHUB_INTEGRATION_IMPLEMENTATION.md](./GITHUB_INTEGRATION_IMPLEMENTATION.md).

**Credentials.** A server instance registers its own GitHub App through the
manifest flow: `konductor setup --server` prints a one-hour link, also available
from `konductor github app` or Register GitHub App in Configuration. The host
serves `/github/app/new`, which posts the manifest, and `/github/app/created`,
which stores the App ID, private key, client secret, and webhook secret in host
secrets. The App asks for contents, pull requests, and issues (write), and checks
and metadata (read). It never asks for workflows. Then:

| Action | Credential | GitHub shows |
|---|---|---|
| Push a to-do branch, open its PR | requester's App user token | the requester |
| Create, close, reopen, or rename an issue from the dashboard | signed-in member's token | that member |
| Webhooks, reads, linked branches | installation token | `konductor[bot]` |
| Fallback push (requester not linked) | installation token | `konductor[bot]` |

Local instances have no App: they use `KONDUCTOR_GITHUB_TOKEN`, `GITHUB_TOKEN`, or
`gh auth token`, then a token saved under Configuration › Integrations. Once an
App exists, the operator's own login is never used and stored PATs are refused.

**Features and issues.** `FeatureItem.github_issue` holds repo, number, node id,
URL, title, state, and state reason. It is stored in the project database
(`feature_issue_links`) and overlaid on the status snapshot like to-dos, so a
whole-snapshot write cannot drop it. In the feature view a member can:
- create an issue (title, description, and a backlink; labels by category and phase
  when `label_mapping` is on), or create one automatically when `auto_create_issues`
  is on;
- link an existing issue (`#123` or a URL in the project's repository);
- import open issues as features in a chosen category and phase;
- close, reopen, or unlink the issue.

Badges are Open, Resolved, Won't do, and Reopened. Konductor only suggests status
changes from them, except that a reopened issue moves a done feature back to
`needs_revision`. Marking a feature done offers to close its open issue as
completed. Renames go both ways, last edit wins.

**To-dos and branches.** `TodoItem.git` holds repo, branch, base, linked issue, PR
(number, URL, state, draft), checks, `branch_exists`, `closes_issue`, the creator,
and session IDs. A session launched on exactly one to-do works on that to-do's
branch, as does Start branch in the to-do view. The branch is
`kd/<issue>-<slug>` when the feature has an issue, and is created as a linked
branch (GraphQL `createLinkedBranch`). Otherwise it is `kd/<slug>-<shortid>`; the
prefix is a project setting. In-place (`local`) and `managed` environments keep
their own branch. PR and CI events set to-do status:

| Event | Status | Shown as |
|---|---|---|
| Branch exists | (unchanged) | In progress |
| PR open | `todo` | In review |
| Checks failing on an open PR | `needs_revision` | CI failing |
| PR merged | `done` | Done (verified) |
| PR closed without merge | `needs_revision` | PR closed |
| Branch deleted with no PR | `todo` | Branch removed |

A to-do marked done any other way shows Done (reported).

**Manual checks.** A to-do with `requires_manual_check` needs a person to verify the
result. Agents may set the flag but not clear it, and the MCP server refuses `done`
for such a to-do: the agent finishes at `awaiting_check` with `check_notes` saying
what to verify, and a person closes it from the dashboard. A merged PR moves a
flagged to-do to `awaiting_check` rather than `done`, unless a person has already
closed it. Features have no `awaiting_check`.

**Pushing as the requester.** After approval, the host stamps every unpushed
commit in the environment with the requester as author (GitHub no-reply address)
and the trailers `Konductor-Session`, `Konductor-Todo`, and `Requested-by`. It
checks that the tree is unchanged, then pushes with the requester's token, passed
only in that git command's environment. When the requester has not linked GitHub,
the bot pushes. If that repository also requires signed commits, the changes are
replayed as one signed commit through `createCommitOnBranch`, with
`Co-authored-by` naming the requester. PRs are opened as the requester, titled
from the to-do. The body carries the description, requester, session link, and
`Refs #N`, or `Closes #N` when the to-do's "Merging closes" option is on.

**Agent actions.** `request_action` adds `external.write` with `payload.kind`:
- `issue.comment` comments on the to-do's linked issue (T1, built-in rule
  `github:issue.comment:**`);
- `issue.update` closes, reopens, or retitles it (T2).

Pushes to the to-do branch and PRs stay `git.push.branch` and `git.pull_request`
(T2). Protected branches stay `git.push.protected` (T3). Dashboard actions by
members need no approval.

**Sync.** Server instances receive webhooks at `POST /github/webhook`:
- signatures (`X-Hub-Signature-256`) are verified, and deliveries are deduped on
  `X-GitHub-Delivery` and kept for seven days (`github_deliveries`);
- handled events: `issues`, `pull_request`, `check_suite` and `check_run` (rolled
  up across every run on the commit), `create` and `delete` (branches), `push`
  (trailers tie commits to sessions), and `installation` and
  `installation_repositories` (projects pick up or drop their installation ID).

Local instances poll every 60 seconds while the dashboard is open, using ETag
conditional reads cached in `github_cache`. Every instance resyncs once at
startup and on demand (Resync with GitHub, `konductor github resync`). Each
change is an update-feed entry from `github`.

**Routes.**
- Instance: `GET /api/github` (App, installations, recent deliveries);
  `POST`/`DELETE /api/github/app` (registration link, removal).
- Repository: `GET`/`PUT`/`DELETE /api/project/:id/github` and
  `POST /api/project/:id/github/resync`.
- Issues: `GET /api/project/:id/github/issues` and
  `POST /api/project/:id/github/import`; `POST`/`DELETE
  /api/project/:id/features/:featureId/issue` and `POST .../issue/state`.
- To-dos: `POST /api/project/:id/todos/:todoId/branch` and
  `PUT /api/project/:id/todos/:todoId/git`.

Linking and closing issues need `features.edit`, importing needs `features.add`,
branches need `todos.edit`, and the repository connection is the administrator's.

## Project Memory

Project memory is a per-project store of facts, conventions, decisions, gotchas,
and preferences (`MemoryEntrySchema`) in the project's `state.sqlite`, searchable
through FTS5. Settings live in `konductor.config.json` under `memory`
(`MemorySettingsSchema`).

- **Agents** use `memory_search`, `memory_get`, and `memory_write` (token
  capabilities `memory.read` and `memory.write`; contributors have both);
  `memory_forget` needs `memory.manage` (operators). Reads and writes during a run
  are logged on the session as `memory.accessed` events.
- **Every brief** carries a "Project Memory" block: pinned entries the digest does
  not cover, then the latest digest, capped at `digest_max_chars`, and the workflow
  tells the agent to search before rediscovering and to record durable findings.
- **Operators** browse, add, edit, pin, and archive entries in the dashboard and
  with `konductor memory`.
- **Consolidation** (`packages/host/src/memory/consolidation.ts`) runs per project
  when `consolidate_every_hours` has passed or `consolidate_after_writes` entries
  were written since the last digest, and on demand. It archives expired entries
  and merges exact duplicates, then either writes a deterministic digest (pinned
  first, then by kind, confidence, and recency, capped) or, when
  `consolidation_profile_id` is set, launches a Konductor-owned session ("Memory
  consolidation", project-visible, local environment, `ask` permissions with every
  non-memory tool denied automatically) under a short-lived identity that alone may
  call `memory_write_digest`. Consolidation never deletes and never touches pinned
  entries; digests are versioned.

## Preview Instances and Customer Reviews

A project opts in with a `preview` block in `konductor.config.json`: the dev command
(`{port}` is substituted and the port is also exported under `port_env`), an optional
install command for fresh worktrees, a readiness path, and a timeout. Starting a
preview for a branch checks it out into a sibling worktree (`<repo>-preview-<branch>`;
a branch already checked out somewhere is reused in place), allocates the first free
port in the host's preview range that is neither reserved, held by another live
preview, nor already bound, and runs the command in a tmux window in the project's
session. The host polls the readiness path until the instance is `ready`, then watches
pane liveness; failures keep the pane's last screen as `last_error`. Live previews
keep the host from idling out and are re-adopted after a restart. Stopping leaves the
worktree unless removal is requested.

Port settings are machine-wide and live in the `host`/`local` configuration scope:
a preview range (default 4200–4299) and reserved ranges with labels. Reserving a port
a live preview holds is refused. Configuration › Ports and `konductor ports` edit them.

A review link binds a title, a preview instance, a page list (label + path), an
expiry, and an access mode. `direct` sends the customer's browser to the preview port
on the dashboard's hostname; `proxied` uses `/preview/<id>/…` on the host port (HTTP
and WebSocket), which suits a single exposed port but requires the previewed app to
serve assets relative to that prefix. The token is shown once; only its hash is stored
in the project database. The customer page frames the preview, overlays numbered
pointers, and posts change requests (summary, pointers, viewport, optional name).
Requests appear in the Reviews tab with an operator-managed status. The token is the
only guard on customer routes, consistent with the loopback-only host.

## Dashboard

The portfolio lists each project as one row: its current phase and state in words,
a phase bar, how many things need the operator, which agents are working, and when
it last synced. A project has six tabs, addressed as `?tab=` (with `&view=` inside
Plan and Agents):

- Now (`now`): the project's current state on one page. A phase header (current
  phase title, the snapshot summary, a bar of every phase weighted by its feature
  count); **Running now**, the score: each live session as a lane on a time axis
  (two hours back, stretched to the oldest live session, at most eight) with its
  tool calls, commits (`git.commit` events), approval requests and failures as
  marks; **Needs you**, pending approvals (with Review and Deny), open decisions and
  blockers, each shaped by its kind; **Latest**, the newest updates and what the
  project waits on; **New assets** when the library is on; and the full update
  feed and decisions list, collapsed, at the bottom.
- Plan (`plan`, views `features` and `todos`): feature categories with phase
  filtering, plus the to-do queue (imminent, per phase, unscheduled) and its asset
  requests. Selecting features or to-dos and choosing **Start an agent** opens the
  Agents composer with them attached (`?features=` / `?todos=`).
- Agents (`agents`, views `sessions`, `approvals`, `memory`): the composer (a
  prompt, attached to-dos, features or a phase, the profile and model, and the rest of
  the launch settings folded under Options), active and completed sessions, environments, model usage
  and activity; the approvals inbox; project memory.
- Assets (`assets`): the asset library when enabled (see Asset Manager).
- Reviews (`reviews`): preview instances per branch, review links, and customer
  change requests.
- Docs (`docs`): a Markdown-first project wiki rooted in `docs/`, with visual editing
  and rendered preview. See [WIKI_DOCS_IMPLEMENTATION.md](./WIKI_DOCS_IMPLEMENTATION.md).

The header shows the project switcher (Project details, Configuration, other
projects), the tabs, and a **need you** count (pending approvals, open decisions and
blockers) that links to Now's Needs you list. Project details (`?info=1`) is the
read-only repository file browser. Older links keep working: `tab=status` opens Now,
`tab=features` and `tab=todos` open the matching Plan view, `tab=approvals` and
`tab=memory` open the matching Agents view, and `tab=files` opens Project details.
The dashboard never shows raw enum values or empty "—" cells; a render test
enforces this for Now and Plan.

The portfolio Project Profile menu and each project header also open a scoped
configuration surface. General appearance, GitHub, and external access
tokens exist per project or Project Profile; remote planning, port settings, and
local authentication users belong to the Project Profile (space) only, and the API
refuses them for a project scope. Users and settings created under the older
per-project scope were moved into the `personal` space by database version 7. The
GitHub section shows the instance's App and, for a project, its repository settings
(see GitHub Integration); a scope-level personal access token remains as the local
instance's fallback credential and is refused once an App exists. Token creation can grant one credential to one or more registered projects.

The visual direction and interaction constraints live in [DESIGN.md](./DESIGN.md).

## Decisions

A decision is a SQLite-backed project record (`Decision` in `packages/schema`), not a
snapshot field: a title and question, an impact, optional context and owner, a list
of options, links to any number of feature items, and, once resolved, an outcome.
Agents raise decisions through MCP (`create_decision`) instead of choosing themselves;
operators record them in the dashboard; the legacy `issues.decisions_needed` list is
imported once and mirrored from `write_status` for older agents.

Resolving picks one option and records the rationale, who resolved it, and when. An
option may declare features it creates when chosen; the operator can edit that list
before resolving, and each created feature lands in the chosen category and phase and
is linked back to the decision. The operator may also hand the chosen option to an
agent: the run launches with `decision_id`, the host adds a "Decision Hand-off" block
(question, chosen option, rationale, rejected options, linked and created features)
to the brief, and the run id is stored on the outcome. A failed launch leaves the
decision resolved and reports the error. Features show their linked decisions and
outcomes, and any agent launched for a feature sees those decisions in its brief.

## Asset Manager

Asset management is off by default per project. Enabling it selects the agent
profiles that may receive asset instructions; disabling it stops injection and keeps
the existing library intact.

- A folder (`AssetBucket`) carries placement instructions, accepted types, upload
  protection, an eight-color visual accent, and opt-in descriptive metadata. Folders
  nest through `parent_id`; `null` marks a root folder. Built-in presets are no
  relation, page based, type based, and custom.
- The reserved `uncategorized` bucket holds loose assets at the library root. It is
  never shown as a folder, cannot be moved or deleted, and is the fallback when a
  folder is deleted: deleting a folder removes its whole subtree and moves every
  asset in it to the root.
- A logical asset belongs to one folder and has one or more independently managed
  variations. Several variations may be marked used at the same time. Assets and
  folders can be moved; a folder cannot be moved into itself or a descendant.
  Managed file paths are not rewritten on move.
- Variations record file details, hash, size, approval, author, and originating
  run/profile. User uploads begin approved; agent-created variations begin pending.
- Folder and asset descriptions, tags, and fields reach agents only when their own
  `expose_to_agents` setting is on. Technical variation data remains available to
  enabled agents.
- Managed copies stay under `.konductor/assets/files`; source paths and served files
  are constrained to project-managed roots. Uploads are capped at 25 MB.
- An asset may exist without files. An **asset request** marks an asset (empty or
  not) as still needed: it is a to-do with `kind: "asset_request"` and
  `requested_asset_id`, optionally placed in feature phases, so it schedules and
  launches like other work and appears in an agent's brief with the asset's routes.
  The library never stores request state; an asset is requested while an open
  request to-do names it, and at most one may be open per asset. An operator upload
  to the asset resolves the request; agent uploads (which start pending) do not, and
  the operator can resolve explicitly. Deleting the asset deletes its request
  to-dos. Agents raise requests with the `request_asset` MCP tool and see open
  requests in `get_asset_context`.

Implemented operator APIs cover settings, folders (create, move, settings, metadata,
recursive delete), items (create with or without an upload, move, metadata, delete),
requests (raise, resolve), variations, and content. `PUT
.../assets/items/:asset/variations/:variation` takes `used` and/or `approval`
(`approved`, `refused`); the Assets tab's **Approve variation N** sets it approved
and used, and **Request changes** refuses it and opens an asset request.

The Assets tab is a grid of square tiles with media-type filters (Images, Audio,
Video, Models, Documents, Other), **Not made yet** (assets without files) and
**Needs approval** (a pending agent variation); the top level lists folders and then
every asset, and a folder narrows the grid to itself. Selecting a tile opens a side
panel with the preview, the variations, and approve, request-changes, move and
delete actions; **Manage files** opens the full asset editor.

Asset submissions, generated asset previews, external analytics, and public asset
APIs are deliberately deferred; customer review of running branches
lives in the Reviews tab, not in the asset library.

## Project Profiles

A Project Profile is an account-like overview context, not an agent profile. The
portfolio has an overview-only switcher that can create and switch in-memory browser
prototype contexts, including an empty profile state. Configuration values can be
stored against a Project Profile id, but profile membership itself does not currently
persist, move registrations, namespace host data, or change project files.

When persistence is implemented, migration must adopt the existing registry into one
default profile without changing project IDs, paths, run history, or repository data.
Project movement must change registry membership only, never silently copy or delete
repositories. The profile switcher must stay off project, agent, asset, and review
screens.

## Task Templates and Persistent Agents

Task templates (`konductor/tasks/<id>.yaml`) are versioned, typed task packages that
each run pins. Persistent agents are named agents that members talk to in Telegram or
Slack, through bots the customer owns. The details are in
[PERSISTENT_AGENTS_IMPLEMENTATION.md](./PERSISTENT_AGENTS_IMPLEMENTATION.md).

## Next Work

Konductor v2's remaining items are in [KONDUCTOR_V2_IMPLEMENTATION.md](./KONDUCTOR_V2_IMPLEMENTATION.md);
sessions, structured transports, environments, and project memory are built and
described above.

1. Stabilize and verify adapter invocation behavior, especially unverified adapters.
2. Turn Project Profiles from a browser prototype into explicit persisted registry
   namespaces, with safe migration and CLI/API support.
3. Build an asset submission workflow; harden customer review
   links (rate limiting, per-viewer identity) before exposing a host publicly.
4. Improve terminal mirroring within the explicit operator-control model.
5. Complete shared-host deployment: filter the native list routes `/agents` and
   `/previews` to a token's projects, then add invitations, host-owned file APIs, the
   dashboard Remote tab's MCP endpoint display, and a deliberate multi-machine
   storage design. Role narrowing, permission-set enforcement, the native-route token
   guard, the agent API, `/mcp`, and remote `mcp serve` are built.
6. Finish agent ownership: the host-side model proxy so provider keys stay out of
   environments, and the other remaining items in
   [AGENT_OWNERSHIP_IMPLEMENTATION.md](./AGENT_OWNERSHIP_IMPLEMENTATION.md).
7. Verify the GitHub integration against github.com (App manifest, OAuth, linked
   branches, signed bot commits), then the remaining items in
   [GITHUB_INTEGRATION_IMPLEMENTATION.md](./GITHUB_INTEGRATION_IMPLEMENTATION.md).
8. Finish the dashboard redesign items listed in
   [DASHBOARD_REDESIGN_IMPLEMENTATION.md](./DASHBOARD_REDESIGN_IMPLEMENTATION.md).
9. Agent profiles, remaining from the 2026-12-11 engineering brief: verify Codex
   `effort` and occupancy fields against a live app-server; a Konductor-owned
   scheduler that queues (not only refuses) launches past the session cap, and a
   per-child run graph for subagents; a compaction strategy for long sessions;
   per-child spend attribution on transports other than the Claude SDK.
