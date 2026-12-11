# Konductor Usage Guide

## Daily flow

```bash
konductor init
konductor start
konductor agent start --slug blockers --task "Review the current blockers and propose next changes"
konductor agent list
konductor agent read blockers
konductor agent attach blockers
```

`init` creates `konductor.config.json`, adapter MCP configuration, initial status,
runtime directories, and a registry entry. `start` runs the host (the supervisor),
then the dashboard, and opens it; `konductor start --headless` runs only the host,
`konductor start --status` shows what is running, and `konductor stop` stops both.
`konductor host …` and `konductor dashboard` still work for now and point at the new
commands.

Every launch is a session. Harnesses with a structured transport (Claude Code
through the Claude Agent SDK, Codex app-server, ACP agents) report messages, tool
calls, permission requests, and exact token usage as events; others run in a tmux
pane. `agent start` prints the session id. Use `read` for a snapshot, `send` for a
follow-up, and `attach` to take over in a terminal:

```bash
konductor session list
konductor session tail <session> --follow
konductor session send <session> "also update the docs"
konductor session attach <session>     # interactive harness in tmux; detach with Ctrl-b d
konductor session handback <session>   # back to the structured transport
konductor session resume <session> --prompt "continue with the tests"
konductor session fork <session> --seq 42 --title "Try the other approach"
konductor session archive <session>    # stops it and removes its environment
```

A session resumes where it stopped, including after a host restart (it comes back
`suspended`). A fork starts from any point of the log in its own checkout.

## Project memory

Agents search and record project knowledge with the `memory_*` MCP tools, and every
brief starts with the pinned entries and the latest digest. Operators manage it too:

```bash
konductor memory list
konductor memory search "dev server"
konductor memory add --kind gotcha --title "Dev port" --body "The web app runs on 5173."
konductor memory pin <entry>
konductor memory consolidate
```

Consolidation runs on its own (daily, or after 25 new entries; see `memory` in
`konductor.config.json`). It archives expired entries, merges duplicates, and
writes a new digest; set `memory.consolidation_profile_id` to have an agent review
the entries and write the digest instead. It never deletes and never touches pinned
entries.

## Launch options

```bash
konductor agent start \
  --profile <agent-profile> \
  --packs <pack-a,pack-b> \
  --feature <feature-item-id> \
  --provider <provider> \
  --model <model> \
  --worktree \
  --task-file <brief.md>
```

Where a session runs is its environment: `local` (the project checkout), `worktree`
(its own git worktree, also `--worktree`), `docker`, or a remote sandbox (`e2b`,
`daytona`, `modal`) or Claude Managed Agents. Pick one per profile (`environment`)
or per launch in the dashboard; remote kinds need a server instance with a public
URL. `konductor env providers` shows what this host can provision.

An agent profile selects the harness, provider, and model. Konductor discovers
built-in, user, and project adapter manifests across Anthropic, OpenAI, Google, and
other compatible providers. Add user adapter manifests to `~/.konductor/adapters/`.
Prepare a harness's isolated MCP integration with:

```bash
konductor adapters setup <adapter-id>
```

Setup is stored under `KONDUCTOR_HOME/harnesses/<adapter-id>` and injected only into
Konductor-launched sessions. It does not rewrite the harness's normal user or project
configuration. If Claude Code, Codex, Gemini CLI, OpenCode, or Pi is missing,
interactive setup asks for `y/N` permission before installing its official npm package
under `KONDUCTOR_HOME/harnesses/<adapter-id>/runtime`. Managed runtimes do not replace
system binaries. Harness state and authentication are isolated through the harness's
supported configuration environment; subscription users may need to authenticate once
inside each Konductor-managed setup. Pi additionally installs `pi-mcp-adapter` into
its isolated agent directory.

Use `konductor run list`, `run show <id>`, `run logs <id>`, or `run stop <id>` for
durable run records. Use `konductor doctor` when setup, host, adapter, MCP, or
telemetry checks are needed.

## Dashboard

```bash
konductor dashboard
```

The dashboard opens a portfolio of your projects, each showing its phase, what
needs you, and which agents are working. Inside a project:

- Now: the current phase, the agents running now on a shared timeline, and
  everything that needs you: pushes to approve, decisions to make, blockers. Click
  **Decide** to choose an option, add features it should create, and optionally
  hand the chosen option to an agent. The header's amber "need you" count links
  here.
- Plan: features (categories, phase filters, linked decisions) and to-dos (the work
  queue and asset requests). Select some and choose **Start an agent**.
- Agents: start an agent (describe the task, attach to-dos, features or a phase;
  the rest is under Options), the session lists and environments, plus the
  Approvals inbox and project Memory as views.
- Assets: optional asset library. Approve or reject variations agents made, upload,
  and request assets that aren't made yet.
- Reviews: start a preview of any branch, mint customer review links, and triage the
  change requests customers submit.
- Docs: the project wiki.

Project details (the file browser) and Configuration are in the project menu next
to the project name.

The dashboard terminal mirrors a pane and can send messages, but `konductor session
attach <session>` (or `agent attach <slug>`) remains the way to take over an agent
terminal. **Take over** in a session hands the agent to tmux and gives you the command
to attach; **Attach** shows it again, and **Hand back** returns the agent to the
dashboard. To get a command that works from other computers, save the machine's SSH
address under Configure › Remote on the Project Space. Your computer must be able to
reach that machine over SSH; Konductor does not set that up.

To try the decisions flow on a fresh project, `bun run seed:decisions [repoPath]`
inserts sample open and resolved decisions; re-running it is a no-op.

Open Configuration from the project menu in the header for that project's General,
Integrations, and Access tokens settings. On the portfolio, open the Project Profile
switcher and choose **Configure** for the Project Space, which additionally owns
Remote, Ports, and Authentication:

- General: follow the system theme or choose light/dark explicitly.
- Remote (Project Space): store an SSH reverse-port-forward plan. This is a scaffold
  only; Konductor does not start or supervise the tunnel. While authentication is
  off, this tab suggests enabling it before sharing the dashboard.
- Ports (Project Space): machine-wide. Set the preview range and write down ports
  other services occupy so previews never land on them.
- Access tokens: create external agent credentials, select every project where the
  token is valid, inspect managed internal identities, and revoke external tokens.
- Authentication (Project Space): create the first administrator and additional
  local users, then require authentication. From that moment every dashboard request needs a signed-in
  session: the dashboard shows a sign-in screen, the header gains a sign-out button,
  and customer review links stay public. Members currently hold the same permissions
  as administrators.

Remote readiness cannot be enabled until the scope has an active administrator and
authentication is enabled. Passwords are hashed; external plaintext tokens are shown
only once.

## MCP and assets

MCP configuration follows the selected adapter's format and is kept in Konductor's
isolated harness directory. `konductor mcp serve` is useful for direct debugging.
Every MCP process requires an access token. Konductor injects managed internal tokens
into host-launched profiles automatically; an external agent must receive its own
external token. Konductor rechecks expiry, revocation, project scope, and permission
on every protected MCP call, so revocation takes effect in an already-running session.
Agents can write updates and status through MCP, where Konductor adds the active run
context only when a managed internal token matches the launched profile. External
tokens are attributed to their own token identity and cannot claim a profile through
environment variables.

Every Konductor-launched agent profile has one managed internal access token. The
host injects it into runs, and MCP records the token identity, project, permission,
and action in the authorization audit log. Denied authentication attempts are recorded
too, and token usage counts successful authorized calls rather than process launches.
Reconcile those identities after manual
config edits with:

```bash
konductor tokens sync
```

Create a scoped credential for an external agent and pass it to a local MCP process:

```bash
konductor tokens create --name "Review agent" --role contributor --expires-in 7d
KONDUCTOR_ACCESS_TOKEN='<token>' konductor mcp serve
```

An external token is not another MCP server. Add the Konductor MCP server to the
agent once, then provide its token through the agent's secret/environment facility.
If the client has no secret store, put the token in a user-owned file with mode
`0600` and keep only the file path in the MCP configuration:

```json
{
  "mcpServers": {
    "konductor": {
      "type": "stdio",
      "command": "konductor",
      "args": ["mcp", "serve", "--token-file", "/absolute/private/path/konductor-token"]
    }
  }
}
```

Do not put plaintext tokens in `.mcp.json`, `konductor.config.json`, shell history,
or a repository. Give each external agent a separate token so revocation and audit
attribution remain precise.

Use `konductor tokens list`, `tokens revoke <id>`, and `tokens audit` for lifecycle
and inspection. External plaintext tokens are displayed only at creation. Custom
roles accept repeatable `--permission` flags; run `konductor tokens help` for the
capability list. The same tokens work for agents on other machines; see
"Remote agents" below.

Asset management is disabled by default. Enable it in the Assets tab, choose the
agent profiles that may receive asset context, then create folders and assets.
Folders nest; the breadcrumb at the top of the Assets section shows where you are,
and assets uploaded at the root stay loose there. Deleting a folder removes its
subfolders and drops their assets back to the root.
Each asset may have many variations, and any number may be marked used. Descriptive
metadata reaches an agent only when explicitly exposed. Asset submissions and
approvals are not available yet.

## Customer previews and reviews

Add a `preview` block to `konductor.config.json` so Konductor knows how to run the
project. `{port}` is substituted and the port is also exported as `PORT`:

```json
"preview": {
  "command": "cd apps/web && bun --bun vite --port {port} --strictPort",
  "install_command": "bun install --frozen-lockfile",
  "ready_path": "/"
}
```

In the Reviews tab choose **New preview**, pick a branch, and start it. The host
checks the branch out into a sibling worktree, picks a free port from the preview
range, and runs the command in a tmux window named `preview-<id>`; **Output** shows
the pane. Then **New review link**: give it a title, the preview, the pages the
customer should look at, and an expiry. The link is shown once. Direct access sends
the customer to the preview port on this machine's hostname; the host proxy serves it
under `/preview/<id>/` on the host port instead (the app must serve assets relative
to that prefix). The customer places numbered pointers over the framed app and
submits change requests, which appear under **Change requests** with a status you
control. From the CLI, `konductor preview start --branch <name>`, `preview list`, and
`preview stop <id>` do the same, and `konductor ports` manages the range and
reservations.

## Running Konductor on a server

Use this when a team shares one Konductor on a machine it can reach.

```sh
konductor setup --server
```

Setup asks for, in order: the public URL members open, the bind address, whether to
turn on sign-in and create the first admin, the default environment agents run in,
optional sandbox credentials (E2B, Daytona, Modal, Anthropic), and whether to write a
`systemd` (Linux) or `launchd` (macOS) service that runs `konductor start --headless`.
It prints the root key once, Caddy and nginx reverse-proxy snippets for TLS, and the
next steps. Re-running it is safe.

Every prompt has a flag, so provisioning scripts can run it unattended:

```sh
konductor setup --server --yes \
  --public-url https://konductor.example.com --bind 127.0.0.1:4096 \
  --admin-email admin@example.com --admin-name Admin \
  --admin-password-file /root/konductor-admin-password \
  --default-environment docker --e2b-key-file /root/e2b.key --service systemd
```

`--service` writes the unit under `<KONDUCTOR_HOME>/service/` and prints the commands
to enable it; with `--yes` on the matching platform it also installs and starts it.
Sandbox keys are stored as mode-600 files under `<KONDUCTOR_HOME>/secrets/host/`;
configuration keeps only their refs.

Skipping the admin keeps sign-in off, and the host then only listens on 127.0.0.1.
Reach it over an SSH tunnel: `ssh -N -L 4096:127.0.0.1:4096 you@server`, then open
`http://127.0.0.1:4096`.

The same setup is available in the dashboard's first-run wizard: choose **On a server
for my team**. It is offered only while the instance is unconfigured, and the setup
endpoint accepts it only from a browser on the server itself (loopback, no proxy), a
root session, or a signed-in admin.

## Connecting from your machine

- **Browser**: open the public URL and sign in. Nothing to install.
- **CLI**: `konductor connect https://konductor.example.com` checks the instance,
  asks for your email and password, and creates a personal access token for this
  machine (granted on the server's projects at your account's role, and never more
  than your account may do right now), plus a narrower agent token for the agents you
  run here. Both are stored mode-600 under `<KONDUCTOR_HOME>/secrets/remotes/`; the remote itself is
  recorded in `<KONDUCTOR_HOME>/remotes.json`. Use `--token-file <path>` (or
  `--token`) to paste an existing token instead, `--name` to pick the remote name,
  and `--no-use` to keep the current remote.
- `konductor remote list`, `remote use <name>`, and `remote remove <name>` manage
  saved remotes. `KONDUCTOR_REMOTE=<name>` selects one for a single command.
- **MCP**: agents reach the server at `<public URL>/mcp` with a token.
  `konductor mcp serve --remote <name>` uses the agent token, which can write status,
  updates, decisions, and memory for you but never resolve decisions or approvals.

## Approvals on a server

On a server with sign-in, agents act for the person who started them and wait for
people at the boundary. What needs approval is set per project under **Approvals ›
Policy**; out of the box:

- Work inside an isolated environment (Docker, E2B, Daytona, Modal, managed) runs.
- Harness prompts on the server's own checkout and network access ask the person
  who started the session (or anyone allowed to steer it). If nobody answers within
  five minutes, the agent is told to carry on and the request waits in the inbox.
- Pushing a branch, opening a pull request, publishing a customer preview, spending
  past a budget, switching provider or model, launching on the server's own
  checkout, and destructive Konductor actions need an approver who is not the
  requester (an administrator approving their own is flagged).
- Pushing to the default branch, reading Konductor's secrets, and changing an
  agent's own permissions are never allowed.

Agents ask with the `request_action` tool, for example to push their branch. The
push is bound to the commit they asked about: if the branch moves before someone
approves, a new request replaces it. Approve from **Agents › Approvals** (once, for
the rest of the session, or always), or from a terminal:

```sh
konductor approvals list
konductor approvals approve apr_… --scope once   # opens the dashboard to confirm
```

Members launch only isolated environments. Budgets (per session, per member per
day, per project per month) stop new launches when reached and pause a running
session until someone approves the overrun. Disabling or removing a member pauses
their sessions, revokes their tokens, cancels their requests, and hands their
sessions to you.

## GitHub

Connect a project to its repository under **Configuration › Integrations ›
GitHub**, or from the project directory on the host:

```sh
konductor github link acme/app --link-features
```

On a server, register the instance's GitHub App first. `konductor setup --server`
prints the link, and `konductor github app` prints a fresh one. GitHub creates the
App and then asks which repositories to install it on. Each member then clicks
**Connect GitHub** in their profile, so their pushes and pull requests show as
them. On your own machine there is no App: Konductor uses your `gh` login.

With **Link features to issues** on, each feature can create or link one issue,
and **Import issues** turns open issues into features. Closing an issue on GitHub
suggests marking the feature done; reopening it moves a done feature back to
needs revision. Marking a feature done offers to close its issue.

Starting an agent on a single to-do puts it on that to-do's branch
(`kd/<issue>-<title>`); **Start branch** does the same without an agent. Agents
hold no GitHub credentials. When an approved push or pull request runs, Konductor
does it as the person who started the session. Each commit names that person and
carries `Konductor-Session`, `Konductor-Todo`, and `Requested-by` trailers. If the
person has not connected GitHub, the App's bot pushes instead. To-dos then follow
GitHub: In review, CI failing, PR closed, and Done (verified) once the PR merges.
A to-do an agent marked done without a merged PR shows Done (reported).

Servers get changes by webhook. Your machine checks every minute while the
dashboard is open. **Resync with GitHub** (or `konductor github resync`) re-reads
everything; `konductor github status` shows recent webhook deliveries.

## Remote agents

An agent that does not run on the Konductor host still gets the full tool set. Every
call is checked on the host against the token's project grant and capabilities,
audited, and rate limited (60 writes a minute per token by default;
`KONDUCTOR_AGENT_RATE_LIMIT` changes it, `0` turns it off). Run context always comes
from the token, never from the agent's environment.

**Direct HTTP (no Konductor install on the agent's machine).** Point the agent at
`<host URL>/mcp` and give it a token. Print ready-made blocks for each agent:

```sh
konductor mcp config --remote team            # after `konductor connect`
konductor mcp config --host https://konductor.example.com --project my-app
```

The blocks read the token from `KONDUCTOR_ACCESS_TOKEN`; export it in the agent's
environment. A token granted on one project needs no `--project`.

**Through the local CLI (stdio).** If the agent's machine has Konductor installed:

```sh
konductor mcp serve --remote team
KONDUCTOR_ACCESS_TOKEN_FILE=~/.konductor-token konductor mcp serve --host https://konductor.example.com
```

Uploading assets from a remote agent sends the file from the agent's working
directory to the host.

**SSH tunnel instead of exposing the host.** Keep the host on loopback and forward
its port; `/mcp` and the agent API ride along:

```sh
ssh -N -L 4096:127.0.0.1:4096 you@server
konductor mcp config --host http://127.0.0.1:4096
```

**Binding the host to the network.** `konductor start --bind 0.0.0.0` is refused
until sign-in is enabled (Configuration, or `konductor setup --server`). On such a
host, and on a server-mode instance with sign-in, the CLI-only routes (agents, runs,
previews) require a token, a signed-in session, or the host's own local key, so
commands on the server itself keep working. Terminate TLS in front of the host (a
reverse proxy or tunnel) and record it with `KONDUCTOR_TLS_TERMINATED=1` or
`konductor setup --server --tls terminated_upstream`; otherwise `start` warns.

## Data and documents

Project config/status live in the repository; mutable operational records use
SQLite. See [STORAGE.md](./STORAGE.md) before upgrading, relocating
`KONDUCTOR_HOME`, or backing up an active installation.

[IMPLEMENTATION.md](./IMPLEMENTATION.md) is the product and architecture source of
truth. Use [CLI_IMPLEMENTATION.md](./CLI_IMPLEMENTATION.md) for command details and
[DESIGN.md](./DESIGN.md) for dashboard direction.
