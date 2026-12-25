# Task templates and persistent agents

What is built, the decisions behind it, and what is left. The schemas in
`packages/schema/src/task-template.ts` and `persistent-agent.ts` are the contracts.

## Task templates

A template is a versioned package in the repo at `konductor/tasks/<id>.yaml`.
It has typed inputs, context, skills, tools, approvals, outputs, checks, triggers,
a budget, a mode, and evals. Skills are `SKILL.md` files under `konductor/skills/<name>/`
(or `.claude/skills/<name>/`).

- **Pinning.** Every run records the template's version and the hash of its body in
  `task_template_versions`. Retries, the report and evals read that body, not the file,
  so editing a template never changes a run in flight.
- **Inputs.** `validateTaskInputs` checks types and enum options. A run started from
  chat asks for each missing input in its thread, with buttons for enum options. A run
  started without a chat fails at once on missing inputs, and no run is recorded.
- **Tools.** Names are SDK tool names or Konductor aliases (`konductor.todos.create`,
  and so on, in `KONDUCTOR_TOOL_ALIASES`). `decideToolPermission` decides each request:
  - Konductor reads and `task_report` are always allowed.
  - Tools the template does not list are denied.
  - Read-only tools are allowed.
  - In `shadow` mode, writes are denied.
  - A tool listed under `approvals`, or any write in `gated` mode, goes to the approval
    flow: dashboard approval records in server mode, or a harness permission prompt
    relayed to chat in local mode.
  - In `autonomous` mode, everything else is allowed.
- **Outputs and checks.** The agent ends a run by calling the MCP tool `task_report`
  (summary, outputs, check results with evidence). The host reads that call from the
  session's `tool.started` event. Then:
  - Criterion checks need evidence in the report.
  - Command checks run in the session's environment.
  - To-do outputs must exist.
  - Doc pages must stay under `docs/` and are written by the host.
  - Failures go back to the session as one message, up to `max_check_retries` times.
  - A turn that ends without a report is nudged once, then fails.
- **Triggers.** `manual`, `command:/x` in chat, `schedule:<cron>` (an agent's schedules,
  checked every 30 s in the agent's time zone), `upload:<input>` (a file sent in chat
  fills that input) and `event:<name>` (`POST /projects/:id/task-events`).
- **Evals.** `POST /projects/:id/task-templates/:t/evals` replays each eval case in shadow
  mode, one at a time. Results and the pass rate are kept per template version.
- **Starters.** Three starters are bundled in `packages/host/src/agents/starters`:
  `playtest-triage`, `build-doctor` and `release-notes`. `konductor tasks init <id>`
  copies one and its skill into the repo.

## Persistent agents

A persistent agent is a named, long-lived agent that people talk to in chat. Its parts:

- **Identity:** name, SOUL text, avatar.
- **Home:** a home project and an agent profile.
- **Channels:** its bots and chats.
- **Work:** tasks, schedules and free-form chat.
- **Limits:** access (tools and environment), people, manners, budget and memory.

It lives in the host database (`persistent_agents`). Every publish keeps a version in
`persistent_agent_versions`, so `rollback` publishes an old body again.

- **Lifecycle.** `draft → testing → published ⇄ paused`; `suspended` is an admin stop;
  `retired` is final. Only `testing` (owner only) and `published` agents listen.
  Publishing refuses agents without a channel, with missing bots or templates, or whose
  profile bypasses permissions. Editing a published agent applies at once; a version is
  recorded only on publish.
- **Who may talk.** Only linked Konductor members. With sign-in on, they must also take
  part in the project, and an agent can list specific talkers. A member links their account
  with a one-time token (`konductor bots link`): `/start <token>` on Telegram, or
  `link <token>` to the Slack app. Tokens are stored hashed and expire after 15 minutes.
  Offboarding a member removes their links.
- **Conversations.** A direct message starts or continues a session, in its own topic per
  conversation where Telegram topics are on. In groups the agent answers mentions,
  commands and replies (`mention_only`), or reads everything and answers only when useful
  (`watch`).
- **Memory.** Uses project memory with the tags `agent:<id>` and `chat:<bot>:<chat>`.
  Memory writes are allowed only when the agent's memory settings turn them on.
- **Budget.** Per run, per day and per month, from session costs. A run past the per-run
  budget is stopped; an agent past its daily or monthly budget refuses new work.

## Channels

`ChannelAdapter` (`packages/host/src/agents/channels/types.ts`) is the only surface the
runtime uses: start/stop, send, edit, stream, openThread, askApproval, linkUrl, ack,
download. Nothing in the runtime knows which platform it talks to.

Agents write Markdown (the conversation brief says so, small tables included).
`channels/format.ts` parses it once and renders Telegram HTML (`parse_mode: "HTML"`,
tables as aligned `<pre>` blocks, chunked under 4096 characters without splitting a tag
or entity) or Slack mrkdwn. Unfinished markup in a streamed draft stays literal, and an
open code fence is closed. If Telegram refuses the HTML, the call is retried once as
plain text.

- **Telegram** (`telegram.ts`):
  - Long polling locally (offset kept in `chat_cursors`). A webhook with a secret header
    when the instance has a public URL (`POST /channels/telegram/:bot`, the only public
    route).
  - Replies stream as `sendMessageDraft` drafts with a stop button. Where drafts aren't
    available, they fall back to an edited message with a Stop button.
  - Approvals are inline buttons: ephemeral in groups, so only the approver sees them.
  - Managed bots: a manager bot with Bot Management Mode creates one bot per agent from a
    `t.me/newbot/<manager>/<username>` link. The host gets the new bot's token with
    `getManagedBotToken` when the `managed_bot` update arrives.
- **Slack** (`slack.ts`):
  - One app per workspace, created from `slackAppManifest()`, over Socket Mode, so no
    public endpoint is needed.
  - Each agent posts under its own name and icon (`chat:write.customize`).
  - Threads are root messages; streaming edits one message.

Bot tokens never touch the database. They are files under
`~/.konductor/secrets/channels/<bot>/` with mode 0600.

## Surfaces

- **Host routes** (`packages/host/src/agents/routes.ts`): all host-local; changes to
  agents and bots need an administrator when sign-in is on.
- **Dashboard API proxies:** `packages/api/src/routes/persistent-agents.ts`.
- **Dashboard:** Agents › Chat agents (agents, bots, chat accounts, an agent's page) and
  Agents › Tasks (templates, starters, runs and their reports); see DESIGN.md.
- **CLI:** `konductor persistent`, `konductor bots`, `konductor tasks`
  (`packages/cli/src/commands/agents.ts`). `konductor agents` was already an alias for
  `konductor agent` (live sessions), so the new command is `persistent`.

## Not built yet

- `approver_user_ids` on an agent is not enforced beyond the instance's approval policy.
- Remote CLI (bearer tokens) cannot manage agents or bots; the routes are host-local.
- Large files through Konductor links: files are downloaded into the session, up to
  the Bot API's 20 MB.
- Slack files, and Slack modals for inputs: inputs are asked in the thread.
