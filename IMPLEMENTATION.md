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

### Access identities and permissions

Access tokens are identities as well as credentials. Internal tokens are created and
rotated by Konductor, bound to exactly one project and agent profile, injected into
host-launched agents, and used to attribute MCP actions. External tokens are shown
once at creation, can expire or be revoked, and carry one or more explicit project
grants. Roles expand to persisted capabilities at issuance so later role changes do
not silently increase an existing token's authority; custom grants support strict
least privilege. Token hashes and audit events live in host SQLite. Recoverable
internal secrets live separately under a mode-restricted host secrets directory.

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
`decisions` and `…/resolve`, `assets…`, `memory…`; route table in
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
origin. Roles expand to dashboard permissions (`AUTH_ROLE_PERMISSIONS`); today both
`admin` and `member` expand to the full set, so the enforcement path is exercised
while no capability is withheld yet.

Beyond the email/password credential, a user record carries a **profile**: the
short `display_name` shown across the dashboard, plus optional `full_name`, a
space-unique lowercase `username`, pronouns, title, location, IANA time zone, and
bio (`AuthUserProfileSchema`). Signed-in users edit their own through
`PATCH /api/auth/me/profile`; administrators edit members of their space through
`PATCH /api/config/project_space/:id/auth/users/:userId/profile`.

**Profile pictures** are uploaded as a raw body to `PUT /api/auth/me/avatar` (PNG,
JPEG, WebP, or GIF, at most 2 MB, type detected from the bytes; SVG is refused) and
served from `GET /api/auth/users/:userId/avatar` to users of the same space. Bytes
go through the `MediaStorage` adapter in `packages/store/src/media-storage.ts`;
only the local adapter is implemented. `KONDUCTOR_MEDIA_STORAGE=s3` selects a stub
that fails every call until an S3 adapter is written.

Each user can link their **own GitHub account** (`POST`/`DELETE /api/auth/me/github`)
with a personal access token. Konductor verifies it against GitHub, keeps the token
in host secrets, and stores only the public account on the user. This is separate
from the scope-level GitHub integration, and nothing uses either token yet. The
dashboard shows the uploaded picture first, then the GitHub avatar, then initials.
The profile surfaces need a session, so they are only available once authentication
is enabled.

Administrators create users from the Project Space configuration. A `member`
carries **permission sets**: each set names a selection from the fine-grained
`UserPermissionSchema` catalog (`packages/schema/src/permissions.ts`; assets, remote
instance agents, features/phases, to-dos, decisions, tokens, reviews) and the
projects it applies to. Within one user a project belongs to at most one set;
`validatePermissionSets` enforces that in the store, the API, and the form.
Administrators carry no sets and have full access. Sets are stored and editable but
not yet enforced: route guards still use the coarse `AuthPermissionSchema` above,
and binding the catalog to those guards is the next step. The host's terminal WebSocket honours the same
session, in development through the Vite proxy and in production directly.

A host can now be bound to a network address behind sign-in, with its native routes
token-guarded (see "Access identities and permissions"); invitation flows and the
enforcement of member permission sets are still to come.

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
   context. Every brief also carries a "Project Memory" block (below);
2. picks the environment kind: launch request, else profile `environment`, else the
   instance's `default_environment` once the instance is configured, else
   `worktree` when the request or profile asks for one, else `local`. Remote kinds
   (`e2b`, `daytona`, `modal`, `managed`) are refused with `PUBLIC_URL_REQUIRED`
   when the instance has no `public_url`;
3. provisions the environment through `@konductor/environments` and persists its
   record (`environments.ts`);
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
   run (status, exit code, `ended_at`, milestones, the "succeeded but never wrote
   status" warning) and leaves the session `done`, `failed`, or `suspended`.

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

The portfolio provides project-level status, activity, token usage, and path
inspection. A project has these tabs:

- Status: updates, phases, blockers, decisions, dependencies, tokens, and activity.
- Features: feature categories, multi-phase feature filtering, feature-bound launches,
  and the decisions linked to each feature.
- Agents: harness-first launch, profiles, prompt packs, skills, active fleet, and
  completed work. A launch can take several to-dos and features; choosing a phase
  pre-selects its open to-dos and unfinished features, which the operator then
  adjusts. A Single agent / Orchestrator selector switches the launch mode; the
  orchestrator tab adds max subagents and subagent model, seeded from the profile.
- To-dos: the operational queue (imminent, per phase, unscheduled) with a second
  view for asset requests, which are hidden from the main queue.
- Assets: optional managed asset workspace, including asset requests.
- Reviews: preview instances per branch, review links, and customer change requests.
- Docs: a Markdown-first project wiki rooted in `docs/`, with visual editing and
  rendered preview. See [WIKI_DOCS_IMPLEMENTATION.md](./WIKI_DOCS_IMPLEMENTATION.md)
  for the delivery plan and boundaries.
- Project Details: read-only repository file browser and reader.

The portfolio Project Profile menu and each project header also open a scoped
configuration surface. General appearance, a GitHub connection, and external access
tokens exist per project or Project Profile; remote planning, port settings, and
local authentication users belong to the Project Profile (space) only, and the API
refuses them for a project scope. Users and settings created under the older
per-project scope were moved into the `personal` space by database version 7. GitHub uses a verified personal access token kept
in host-only secret storage; only the connected account metadata is retained in scope
configuration. Token creation can grant one credential to one or more registered projects.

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
requests (raise, resolve), variations, and content.
Asset submissions, approval decisions, generated asset previews, external analytics,
and public asset APIs are deliberately deferred; customer review of running branches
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

## Next Work

Konductor v2's remaining items are in [KONDUCTOR_V2_IMPLEMENTATION.md](./KONDUCTOR_V2_IMPLEMENTATION.md);
sessions, structured transports, environments, and project memory are built and
described above.

1. Stabilize and verify adapter invocation behavior, especially unverified adapters.
2. Turn Project Profiles from a browser prototype into explicit persisted registry
   namespaces, with safe migration and CLI/API support.
3. Build an asset submission and operator-approval workflow; harden customer review
   links (rate limiting, per-viewer identity) before exposing a host publicly.
4. Improve terminal mirroring within the explicit operator-control model.
5. Complete shared-host deployment: narrow member permissions (enforce permission
   sets; filter the native list routes `/agents` and `/previews` to a token's
   projects), then add user/invitation ownership, host-owned file APIs, the dashboard
   Remote tab's MCP endpoint display, and a deliberate multi-machine storage design.
   The native-route token guard, the agent API, `/mcp`, and remote `mcp serve` are
   built.
