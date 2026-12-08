# Konductor Design Direction

## Visual Character

Konductor is a GitHub- and code-editor-like control surface for local
agent-assisted delivery: calm, compact, neutral, and operational. Project state,
blockers, active work, and the relevant terminal context should be easy to scan.

### Core rules

- Use GitHub-like surfaces, borders, underline tabs, tables, and compact controls.
- Use editor-like navigation: a persistent project header, a Status sidebar, and a
  file tree with a line-numbered reader in Project Details.
- Light and dark are first-class themes. CSS variables in
  `apps/web/src/styles/tokens.css` define both palettes. Configuration offers system,
  light, and dark choices; system follows `prefers-color-scheme`.
- Keep the 14px UI type scale, mono type for code and terminal output, 40px data
  rows, 6px radii, and 52px header.
- Prefer labels, counts, and short empty states. Reserve colour for semantic state
  and destructive actions.
- Shared primitives belong in `styles/ui.css`; component styles are co-located.
  Avoid gradients, large shadows, fake terminal chrome, and decorative animation.

## Navigation and Surfaces

### Portfolio

The table-first overview shows project state, blockers, activity, token use, and a
direct path-information affordance. Its bottom-left Project Profile switcher is the
only place a profile can be switched and the entry point for Project Profile
configuration.

### Project navigation

The project header contains underline tabs for Status, Features, To-dos, Agents,
Memory, Assets, Reviews, Docs, and Project Details, plus a configuration control for project-scoped general,
integrations, remote, token, and authentication settings. On small screens, preserve access to all
tabs before adding decoration or secondary controls.

- Status uses a left “On this page” navigator for updates, blockers, decisions,
  dependencies, token use, and activity. Decision rows open one dialog: open
  decisions offer option cards, feature links, features to create, rationale, and an
  optional agent hand-off; resolved decisions are read-only with their outcome.
- Features keeps feature work and its launch context together. Feature phases are
  multi-select filters above the category grid; selecting several phases shows the
  union of their features and hides categories without matches.
- Agents is the operator console: harness-first launch, configuration, active fleet,
  and completed tasks. The launch column is wide enough for the profile readout
  and context chips; a phase select seeds the to-do and feature pickers. A Single
  agent / Orchestrator segmented selector sits centered in the launch header;
  the orchestrator's max-subagent and subagent-model fields appear only on that
  tab, and history rows mark orchestrator runs with their limit. With a session-capable
  host the launch form adds Environment (default first; unavailable kinds disabled
  with their reason), Transport (Auto, the adapter's structured transports, tmux),
  and Visibility (Project / Private, only once authentication is on). The right
  column lists sessions, not runs: Active and Completed (title, status, profile ·
  adapter · transport · environment, owner when signed in, last activity, tokens;
  `~` marks tmux estimates), then the project's Environments with Suspend, Resume,
  and Destroy. Completed hides archived sessions behind an Archived toggle; with
  authentication on, Active has an All / Mine switch. A host without sessions keeps
  the legacy Live agents and run history lists.
- Memory shows the current digest (version, age, entry count, Consolidate now with
  a one-line result) above a searchable entry list filtered by kind, tags, and
  status. Rows carry kind, title, Pinned, tags, confidence, author, and a Source
  session link, with Pin, Edit, and Archive; Add opens the same editor as Edit.
- To-dos has a To-dos / Asset requests segmented switch in its header. Asset
  requests never mix into the work queue; the request view reuses the same phase
  groups, status control, editor, and Start agent panel, and points to the Assets
  tab for raising new requests.
- Assets is an integrated project workspace, never a separate studio.
- Reviews stacks three sections: preview instances (branch, port, status, output),
  review links (shown once, then listed with state), and change requests with an
  inline status control. The customer page at `/review/:token` frames the preview,
  keeps the page list and pointer inspector at the sides, and never shows operator
  controls.
- Project Details uses a lazy file tree and a readable markdown, image, PDF, or text
  viewer. Hide `.git`, `node_modules`, and build output.

### Agent inspection

Surface the harness, project, tmux pane, branch, status, and attach command. The
dashboard terminal is a read-and-send mirror, not a full browser terminal. Keep
inspection clear and utilitarian.

### Session view

A session opens in one large dialog deep-linked by `?session=<id>` from any project
tab. The header shows the title (click to rename), status, stream state (Live,
Reconnecting, Polling), profile · adapter · model · transport · environment ·
branch, and a "Forked from <parent> at #seq" link per ancestor. Actions appear only
when they apply: Shared (with sign-in), Terminal (an active tmux run), Take over /
Hand back, Interrupt (working), Stop (live), Resume (suspended, done, failed), and
Archive (not live).

The timeline is a compact log keyed by `#seq`: user and agent messages render
markdown, thinking and terminal output are collapsed, tool calls show name and
input summary with output (full blob loaded on expand), approvals carry inline
Allow / Deny (or the harness's options), and status, run, hand-off, memory, and
error lines stay one muted row. A turn line carries that turn's tokens. Inherited
fork events are dimmed above a dashed "Fork point" divider. Hovering a message,
tool, or turn row shows "Fork from here", which asks for a title and an optional
first message. Unanswered approvals are repeated in a bar above the composer; the
composer sends to a live session and resumes any other. Long logs render the last
200 items with "Show earlier" / "Load earlier". Take over shows the attach command
and opens the terminal mirror.

### Asset manager

The locked state explains what enabling the feature does. The active workspace is
a drive-style explorer: the section header is a breadcrumb (`Assets › 3D ›
Characters`) whose segments navigate up, the body lists child folders before the
assets of the current folder, and the page grows downward rather than scrolling
inside the section. Loose assets appear inline at the root; the word
"Uncategorized" is never shown. Folder tools (instruction, agent-upload lock, color,
metadata, move, delete) sit in a single row under the header only while inside a
folder. The color selector offers eight common accents and the chosen accent marks the
folder icon. Assets and folders move through a destination picker, not drag and drop.
`+ Request` sits beside `+ Upload`; its dialog takes folder, name, note, phases, and
optional files. A requested asset carries a `Requested` tag, and one without files
shows a `REQUESTED` tile instead of `EMPTY`. The detail dialog shows the request's
note and phases with `Resolve request`, or a `Request asset` action when none is
open. Asset approval queues and public asset sharing remain placeholders, not implied
functionality.

### Project profiles

Project Profiles are account-like portfolio contexts and must not be confused with
agent profiles. The current switcher is an overview-only browser prototype. It must
not appear in a project header or on project, agent, asset, or review pages.

### Onboarding

The first-run wizard opens with **Where is this Konductor running?** while the
instance is unconfigured: **On this computer** keeps the local flow; **On a server
for my team** adds server address, sign-in (first admin), and environment steps
before the shared feature steps. Sign-in is a checked option, never forced; turning
it off explains the SSH-tunnel route in one line. Members of a configured team
server skip the wizard and land on sign-in. Keep each step to one fieldset, terse
labels, and inline validation; setup errors show above the actions.

### Configuration additions

- Environments (Project Space and host dialogs; always the host's settings):
  default environment, a provider availability list, one panel per provider with
  an enable toggle and its fields (Docker image and network; E2B template; Daytona
  URL and image; Modal app and image), and write-only credential fields that show
  "Saved" when a secret is stored. A Git access panel holds the deploy token.
- Remote on a server instance shows the team server's `konductor connect <url>`
  line and MCP endpoint, each with Copy, and suggests Set up authentication while
  sign-in is off; it never blocks. Local instances keep the SSH tunnel plan.
- Model usage on Status shows exact session totals first and labels terminal-run
  telemetry as estimated.

## Interaction Guidance

- Use clear utilitarian buttons and subtle hover states.
- Make current action, failure, and recovery information obvious.
- Keep destructive actions explicit and semantic red.
- Do not hide agent state behind nested interactions or marketing-style hero blocks.
