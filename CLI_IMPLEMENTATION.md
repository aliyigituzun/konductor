# Konductor CLI

## Scope

The CLI initializes projects, supervises coding-agent work, exposes the MCP bridge,
and reports project state. Agents run in tmux panes.

## Commands

### Project and host

- `konductor setup` (also `scripts/setup.sh`, which installs dependencies and builds
  first) is the one-time machine bootstrap: it generates the 32-character root key
  that guards the dashboard's `/root` super-admin route, printing it once and saving
  it mode-600 under `<KONDUCTOR_HOME>/secrets/root.key`. Re-running when a key already
  exists is a no-op; delete the file first to rotate it. It also scaffolds a sample
  "Konductor Learning Project" at `~/konductor-learning-project` (skipped if that
  project already exists) so a fresh install has status, asset, and review content
  to look at immediately.
- `konductor init [--empty] [--allow-everything | --no-allow-everything]` writes `0.3.0` config, an initial agent profile (no
  prompt pack; packs are optional), adapter MCP configuration, runtime directories, initial status, and
  a registry entry. It writes adapter-specific telemetry defaults when applicable. It asks whether the
  project's agents may do everything without approval (`agent_policy.allow_everything`, default no;
  no prompt without a TTY).
- `konductor projects`, `delete`, `status`, `issues`, `stats`, `sync`, and `doctor`
  manage registration and inspect project state. `issues` lists blockers, open and
  resolved decisions (from the project database), dependencies, and risks. `sync` writes bounded history;
  `doctor` checks config, registration, status, MCP setup, adapters, host, and
  telemetry where available.
- `konductor start [--headless] [--foreground] [--dev] [--port <n>] [--bind <addr>]
  [--open|--no-open]` starts the host if it is not running, then the dashboard, then
  opens the browser. The dashboard is served by the host when `apps/web/dist` is
  newer than `apps/web/src`; otherwise (or with `--dev`) the Vite dev server runs
  under `<KONDUCTOR_HOME>/dashboard.pid`. `--headless` starts only the host, keeps it
  up without the idle shutdown, and opens nothing (what `setup --server` service units
  run). `--foreground` stays attached and stops what it started on Ctrl-C. Port and
  bind default to the instance settings, then `host.port`. Binding a non-loopback
  address is refused until authentication is enabled in some configuration scope;
  the native-route token guard is always on for such a bind. It warns when neither
  `KONDUCTOR_TLS_TERMINATED=1` nor `InstanceSettings.tls = terminated_upstream`
  records TLS termination, and when the address is not a wildcard (local tools reach
  the host at 127.0.0.1). `konductor start --status` prints instance mode, host,
  dashboard, and the MCP endpoint (`konductor status` stays the project snapshot).
  `konductor stop` stops the dashboard, then the host.
- `konductor host start|stop|status` and `konductor dashboard [--background|--stop]`
  are deprecated aliases for one release (`start --headless`, `stop`,
  `start --status`, `start --dev [--foreground]`) and print a one-line notice.
- `konductor setup --server` configures a team server: root key, public URL and bind
  address (`InstanceSettings` on the host scope), optional sign-in with a first admin
  (skipping forces a loopback bind and prints an SSH-tunnel recipe), default
  environment and sandbox credentials (host secret refs), an optional `systemd` or
  `launchd` service under `<KONDUCTOR_HOME>/service/`, Caddy/nginx snippets, and next
  steps. Interactive by default; `--public-url`, `--bind host[:port]`, `--tls`,
  `--admin-email`, `--admin-name`, `--admin-password-file`, `--default-environment`,
  `--e2b-key-file`, `--daytona-key-file`, `--modal-token-file`,
  `--anthropic-key-file`, `--service systemd|launchd|none`, `--github-owner <org>`,
  `--no-github`, and `--yes` answer every
  prompt. Idempotent. Plain `konductor setup` is unchanged apart from a hint.
- `konductor connect <url> [--name] [--token <t>|--token-file <path>] [--email]
  [--no-use]` validates `GET /api/instance`, signs in and calls
  `POST /api/auth/cli-token` when no token is given, and saves a `Remote` in
  `<KONDUCTOR_HOME>/remotes.json` with the token in `secrets/remotes/<name>`. The
  server mints two tokens: the member's own (acting for them) and a delegated agent
  token (`secrets/remotes/<name>.agent`) that `mcp serve --remote` uses, so agents on
  the member's machine never hold the member's own token.
- `konductor remote list|use <name>|remove <name>` manages saved remotes; removal
  deletes the local token file.

### Agent fleet

`konductor agent start` launches a task through the host:

```bash
konductor agent start --slug login --task "Fix the failing login tests"
```

It accepts `--task` or `--task-file`, plus `--profile`, `--packs`, `--feature`,
`--slug`, `--provider`, `--model`, and `--worktree`. `--orchestrate` launches the
agent as an orchestrator; `--max-subagents <n>` (1–32) and `--subagent-model <id>`
override the profile's `orchestration` defaults. `--effort <level>`,
`--max-budget <usd>`, and `--max-turns <n>` override the profile's reasoning effort
and run limits for this run only; the startup log says how each is enforced on the
transport the host picked (see "Agent profiles and run policy" in IMPLEMENTATION.md).
The selected adapter manifest validates the provider/model (and the subagent model)
and controls the harness invocation.

Every launch creates a session; `agent start` prints its id and the transport the
host chose (a structured transport when the adapter declares one, otherwise tmux).
`konductor agent list|send|read|status|explain|stop|attach` addresses live runs by
slug, whatever their transport; `attach` on a structured run takes the session over
(below). The host re-adopts surviving tmux windows after a restart and finalizes
records for missing ones; structured sessions come back `suspended`.

### Sessions, memory, environments

`konductor session list [--status a,b]|show|tail [--after n] [--follow]|send|resume
[--prompt]|fork --seq n [--title] [--prompt] [--no-start]|attach|handback|stop|archive`
works on sessions. `tail --follow` reads the host's session WebSocket. `attach`
takes the session over in a terminal: locally it runs `tmux attach`; with
`--remote` it opens the host's takeover WebSocket in raw mode (Ctrl-] detaches).
Hand back with `session handback`.

`konductor memory list [--status …|all] [--kind k]|search <q>|add --kind --title
--body [--tags]|pin <id> [--off]|archive <id>|consolidate` manages project memory;
`konductor env list|providers` lists the project's environments and which kinds
this host can provision.

All of these take `--project <id>` and `--remote <name>` (or `KONDUCTOR_REMOTE`);
with a remote they call that server with the remote's bearer token, otherwise the
local host, starting it when needed.

`konductor adapters list|show|setup` reports built-in, user, and project adapter
manifests and prepares their isolated MCP integration. Setup state lives under
`KONDUCTOR_HOME/harnesses/<adapter-id>` and is injected only into Konductor-launched
processes. When Claude Code, Codex, Gemini CLI, OpenCode, or Pi is absent, the
interactive command requires explicit `y/N` approval before installing its official
npm package under that harness directory. Runtime state is redirected into the same
Konductor-owned area through each harness's supported environment. Pi setup also
installs `pi-mcp-adapter` in its isolated `PI_CODING_AGENT_DIR`.
The built-in set spans several provider ecosystems; the command is the current
authoritative inventory.

### Approvals

`konductor approvals list [--all]|show <id>|approve <id> [--scope once|session|rule]
[--reason <text>]|deny <id> [--reason <text>]` works on agent requests waiting for a
person. `list` shows pending requests unless `--all`. With sign-in on (or with
`--remote`), `approve` and `deny` print the request's dashboard link and wait up
to 15 minutes for the outcome: the decision is made in the browser, where the
person is signed in. A local instance without sign-in resolves directly. Reading
works with `--remote` and the member's own token; resolving never takes a token.

### GitHub

`konductor github` runs on the host machine against its own store, because GitHub
setup is the operator's job, like `setup --server`. From another machine, use the
dashboard.

- `status` shows the App (server) or the local credential, each connected
  project's repository and credential, and the last webhook deliveries.
- `resync [--project <id>]` re-reads linked issues and to-do branches, PRs, and
  checks, and reports errors per project.
- `link <owner/name> [--link-features] [--auto-create-issues] [--branch-prefix <p>]
  [--label-mapping]` connects the current project to its primary repository and
  looks up the App installation. `unlink` disconnects it.
- `app [--owner <org>]` prints a one-hour link that registers this server's GitHub
  App through the manifest flow. It needs server mode with a public URL.

`setup --server` prints the same link once a public URL is set, unless you pass
`--no-github`; `--github-owner` registers the App under an organization.

### Previews and ports

`konductor preview start --branch <name> [--project <id>]` asks the host to run the
project's `preview.command` for that branch in a worktree on a free preview port;
`preview list` and `preview stop <id> [--remove-worktree]` inspect and end them.
`konductor ports list|reserve <port|a-b> [--label]|release <port|a-b>|range <a-b>`
edits the machine-wide port settings the allocator consults; they need no host.

### Run records

`konductor run start|list|show|logs|stop` launches or inspects durable run records.
Run data includes selected profile, feature binding, command, sanitized environment,
terminal log, lifecycle timestamps, and update/status counters.

### MCP and telemetry

`konductor mcp serve` exposes project context, run context, status schema/current
status, status/update writes, SQLite-backed to-do lifecycle tools (`create_todo`,
`update_todo`; setting status to `done` closes a to-do), decision tools (`list_decisions`, `create_decision`,
`resolve_decision`, guarded by `decisions.read`/`decisions.write`), and conditionally
enabled asset tools (`get_asset_context` also lists open asset requests;
`request_asset` creates an empty asset plus its request to-do, optionally placed in
phases), project memory (`memory_search`, `memory_get`, `memory_write`,
`memory_forget`; `memory_write_digest` only for the consolidation identity), and
read-only session tools (`session_list`, `session_events`). Run metadata is stamped
onto MCP writes; the OTLP receiver is started only for tmux runs, since structured
transports report usage as session events. `konductor telemetry start|stop|status` controls the
OpenTelemetry receiver.

`konductor tokens list|create|revoke|sync|audit` manages access identities. `sync`
maintains one internal token per configured agent profile. `create` issues an
external token bound to a project and a persisted role/capability set; the plaintext
is shown once. `mcp serve` accepts it through `KONDUCTOR_ACCESS_TOKEN`,
`KONDUCTOR_ACCESS_TOKEN_FILE`, or `--token-file`; it revalidates expiry, revocation,
project scope, and capability for every protected tool call and records allowed/denied
authorization events. Usage counters advance per successful authorized call. External
tokens cannot adopt run/profile attribution from caller-controlled environment values.
Every MCP session requires a token. Host-launched profiles receive their managed
internal credential automatically; independently launched agents must supply an
external credential. Tokenless stdio sessions fail before the MCP transport starts.

`mcp serve` is dual-mode. With `--remote <name>` (or `KONDUCTOR_REMOTE`) it uses a
saved remote's URL and token; with `--host <url>` (or `KONDUCTOR_HOST_URL`) it talks
to that host with the token from the usual sources. Either way the tools run against
`RemoteBackend`: HTTP calls to the host's `/agent/v1/*` API, where the host
authenticates, authorizes, audits, and stamps attribution. `--project <id>` (or
`KONDUCTOR_PROJECT_ID`, or the remote's default) names the project; a token granted
on exactly one project needs none. A merely "current" remote never switches mode,
so host-launched agents keep serving their own checkout. Remote `create_asset` and
`add_asset_variation` read the file under the client's working directory and send
its bytes. Project memory tools (`memory_search`, `memory_get`, `memory_write`,
`memory_forget`) are listed alongside the others.

`konductor mcp config [--remote <name>|--host <url>] [--project <id>] [--adapter
<id>]` prints the `/mcp` endpoint and a configuration block per adapter: Claude Code
`.mcp.json` (`type: http`), Codex `config.toml` (`bearer_token_env_var`), Gemini CLI
`settings.json` (`httpUrl`), OpenCode `opencode.json` (`type: remote`), and the stdio
`konductor mcp serve …` command. Blocks reference `KONDUCTOR_ACCESS_TOKEN`; no token
is printed. Without a remote or host it uses the instance's public URL, else the
local host.

## Errors

A failed request prints one block to stderr and exits 1:

```
✗ Session ses_bad not found.
  Check the id with `konductor session list`.
  · per-item detail, when there is one
  reference err_3k9x2m7q        (internal errors only)
  SESSION_NOT_FOUND · not found
```

The last line is the code from the shared catalog (`ERROR_CODES` in
`packages/schema/src/errors.ts`) and its category. Scripts should match on the code,
never on the message. See [IMPLEMENTATION.md](./IMPLEMENTATION.md#errors).

## Storage and lifecycle

The repository keeps configuration, status snapshots, logs, managed asset bytes, and
`.konductor/state.sqlite` for updates, telemetry, and asset metadata. The user-level
Konductor database keeps the registry, authoritative run summaries, token hashes,
and authorization audit; its host directory keeps host state and mirrored run logs.
`KONDUCTOR_HOME/secrets/tokens` holds recoverable internal agent credentials with
restrictive modes. `KONDUCTOR_HOME/harnesses` owns
adapter-specific MCP setup without changing the harnesses' normal local config.

For a launch, the host resolves profile, prompt packs, feature context, overrides,
and optional worktree; creates a run record and tmux pane; injects run context; then
captures output and final status. Repository files remain authoritative for project
configuration/status; host SQLite is authoritative for run summaries.

See [STORAGE.md](./STORAGE.md) for migration, backup, and concurrency details.
