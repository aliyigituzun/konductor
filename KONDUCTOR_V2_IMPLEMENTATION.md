# Konductor v2: Sessions, Structured Transports, Environments, Remote Instances

This is the specification for the next version of Konductor. It changes how agents
run, where they run, and who can reach them. `IMPLEMENTATION.md` remains the source
of truth for what is built; fold each workstream into it as it lands and delete the
corresponding section here.

The schemas in `packages/schema` are the contracts for everything below. This
document names them; it does not copy them.

## Why

Konductor v1 treats a tmux window as the agent. Everything else is inferred from it:
status comes from a regex classifier over the screen (`packages/agents/src/status.ts`),
token use from an OTLP side-channel that cannot attribute overlapping runs
(`TELEMETRY_SPIKE.md`, `OPEN_QUESTIONS.md`), and an agent lives exactly as long as the
operator's machine keeps that pane alive. A team cannot share an agent, resume it from
another machine, or keep one running while a laptop sleeps.

v2 makes four changes:

1. **Remote instances.** Konductor runs on a server for a team; members use it from
   their own machines through the browser, the CLI, and MCP.
2. **Structured transports.** Agents are driven through their programmatic protocols
   (Claude Agent SDK, Codex app-server, Agent Client Protocol). Status, messages, tool
   calls, permission requests, and token usage arrive as typed events. tmux remains
   only as an "attach and take over" fallback.
3. **Sessions as the core object.** A session is a durable, append-only event log in
   SQLite. It can be resumed, forked, handed between transports, and shared.
4. **Environments.** A session runs in an environment: a local worktree, a Docker
   container, a remote sandbox (E2B, Daytona, Modal), or a hosted runtime (Claude
   Managed Agents). Agents that stay up for a team do not depend on anyone's laptop.

Plus **project memory**: a store agents read and write, consolidated periodically.
Organisation memory is out of scope; the schema reserves a `scope` field for it.

Progress still comes from phase/item rollups. Events make telemetry exact; they do
not make it a progress signal.

## Vocabulary

| Term | Meaning |
|---|---|
| Instance | One Konductor host process and its `KONDUCTOR_HOME`. |
| Local instance | An instance on the operator's own machine, loopback-only. The v1 default. |
| Server instance | An instance on a shared machine, reachable by a team over HTTPS. |
| Remote | A client-side record of a server instance (`konductor connect`). |
| Session | The durable unit of agent work: identity, configuration, and event log. |
| Run | One attachment of a transport to a session: a launch, a resume, or a takeover. |
| Event | One typed, sequenced record appended to a session's log. |
| Transport | How Konductor talks to a harness: `claude_agent_sdk`, `codex_app_server`, `acp`, `managed_agents`, or `tmux`. |
| Environment | Where the harness process and checkout live: `local`, `worktree`, `docker`, `e2b`, `daytona`, `modal`, `managed`. |
| Memory entry | One project-scoped fact, convention, decision, or gotcha agents can read and write. |

---

## Workstream 1: Remote instances

`konductor start`, dual-mode MCP (`packages/mcp`), the `/agent/v1/*` agent API,
Streamable HTTP `/mcp`, and the native-route token guard are implemented; see
"Runtime pieces" and "Access identities and permissions" in
[IMPLEMENTATION.md](./IMPLEMENTATION.md). This section covers the instance model,
setup, and client connection.

### Instance modes, server setup, and onboarding

Implemented; see "Instances: server setup and remotes" in
[IMPLEMENTATION.md](./IMPLEMENTATION.md). Still open here:

- Server instances keep sessions alive without a client (session work). Binding,
  the native-route guard, headless hosting, and the peer-address header are done.
- `konductor remote remove` deletes the local token but does not revoke it on the
  server.

### Members connecting from their machines

- **Browser**: open `public_url`, sign in. Nothing installed.
- **CLI** (connect/remote implemented; `--remote` on other commands open): `konductor connect <url>` signs in (email/password or a pasted access
  token), mints a personal external token with the member's grants, and stores a
  `Remote` (`RemoteSchema`) in `~/.konductor/remotes.json` with the token in the
  client's secrets directory. `konductor remote list|use|remove` manage them.
  `--remote <name>` (or `KONDUCTOR_REMOTE`) makes project, agent, session, and memory
  commands talk to that instance instead of the local host.
- **MCP** (implemented): `konductor mcp serve --remote <name>` runs the remote
  backend; or the agent connects straight to `<public_url>/mcp` with a token
  (`konductor mcp config --remote <name>` prints the block per adapter). Session and
  memory surfaces extend `packages/mcp`: memory tools are registered and backed by
  the store; session routes go in `sessionRoutes()` (`src/agent-api.ts`).
- **Takeover**: `konductor session attach <id> --remote <name>` opens the session's
  takeover terminal over the host's WebSocket, so a member can drive a server-side
  agent from their own terminal (see Workstream 2).
- **Local agents on a member's machine** can register as a session against a server
  instance (environment `local`, owner the member). Such a session is only alive while
  that machine is; the dashboard marks it as member-hosted.

---

## Workstreams 2–5: what is left

Structured transports, sessions and the event log, environments, and project
memory are built and described in `IMPLEMENTATION.md` ("Agent Runs", "Project
Memory"), `STORAGE.md`, and `CLI_IMPLEMENTATION.md`. Not yet built:

- **Transcript catch-up after takeover.** During a tmux takeover only status and
  the terminal are recorded; reading the harness's own session file on hand-back to
  backfill messages and tool calls is not done.
- **Environment `syncBack`.** Providers implement it, but nothing calls it yet:
  there is no "push this session's branch" action in the API, CLI, or dashboard.
- **Resume-time sharing rules.** Project-visible sessions are listable and readable
  by project members; resuming and messaging are gated only by the `runs:manage`
  permission, not by owner or permission sets.
- **Event stream for agents.** The agent API and MCP expose session reads
  (`session_list`, `session_events`, and a message route); there is no streaming
  equivalent for agents.
- **Native-route list filtering.** `/agents` and `/previews` are not yet filtered to
  a token's projects (also in `IMPLEMENTATION.md`, Next Work).

---

## Delivery order

1. **Contracts**: schemas for sessions, events, environments, memory, instance,
   remotes, transport and environment capabilities.
2. **In parallel**: store (tables, migration, event log, resume/fork, memory);
   transports (types, the three structured transports, tmux adapted to the
   contract); environments (package, local, worktree, docker, sandbox providers,
   managed); remote instance (start, setup, connect, bind guard, onboarding).
3. **Host integration** (done): session supervisor, session/memory/environment
   APIs, WebSocket event stream, MCP session and memory tools, consolidation job.
4. **Dashboard**: session timeline, resume/fork/share/takeover, environments
   configuration, memory view, onboarding server path.
5. **Docs**: fold into `IMPLEMENTATION.md`, `STORAGE.md`, `CLI_IMPLEMENTATION.md`,
   `USAGE.md`, `DESIGN.md`; retire the closed parts of `TELEMETRY_SPIKE.md` and
   `OPEN_QUESTIONS.md`.

## Compatibility

- Existing run summaries migrate to one session per run (transport `tmux`, events
  empty, `harness_session_id` null). Nothing is dropped.
- Adapter manifests without `transports` keep working through tmux.
- A local instance with no configuration change behaves as v1, except that adapters
  with a structured transport now use it.
- `KONDUCTOR_HOME` and the project layout stay where they are.
