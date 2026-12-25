# Konductor Design Direction

## Visual Character

Konductor is a calm control room for a game project: it answers "where are we, what
is happening, and what do I need to decide" before it shows any machinery. The
handoff that set this direction, with mockups and demos, is in
[DASHBOARD_REDESIGN_IMPLEMENTATION.md](./DASHBOARD_REDESIGN_IMPLEMENTATION.md) and
`docs/design/redesign/`.

### Core rules

- Type is Instrument Sans (self-hosted variable font). Page and section headings use
  its condensed width (`font-stretch: var(--display-stretch)`); everything else is
  normal width. Mono only for code, branches, file names and terminal output.
- Colour comes from `apps/web/src/styles/tokens.css`: paper (page), sheet
  (surfaces), ink, graphite (secondary text), rule (lines), and four state colours:
  baton for working, amber for needs a person, brick for blocked or failed, moss
  for done. Accent colour is never decoration.
- Every state has a shape as well as a colour (`StatusGlyph`): diamond = approval,
  ring = decision, square = blocker, dot = commit, filled baton dot = working.
- Surfaces are sheets: 12px radius, a soft rule border, no shadow, no grey header
  band. Controls use 8px radii; buttons are 40px (32px small, 44px large); primary
  buttons are ink.
- Copy is sentence case and in words. Never show raw enum values
  (`needs_revision`), ids, or "—" placeholders; use `lib/labels.ts`. An empty
  section is one quiet line, not an empty box.
- Light and dark are first-class; Configuration offers system, light, and dark.
- Shared primitives belong in `styles/ui.css`; component styles are co-located.
  Avoid gradients, large shadows, fake terminal chrome, and decorative animation;
  respect reduced motion.

## Navigation and Surfaces

### Portfolio

A list of project rows: name, current phase and state in words, a small phase bar,
"N need you" in amber, working dots, and the sync time. Its bottom-left Project
Profile switcher is the only place a profile can be switched and the entry point for
Project Profile configuration.

### Project navigation

The header holds the wordmark, a project menu (Project details, Configuration,
other projects, All projects), six tabs (Now, Plan, Agents, Assets, Reviews, Docs),
and on the right an amber "N need you" pill and the account. On small screens the
tabs become one horizontally scrolling row.

- Now leads with the current phase in large condensed type, the summary, and a
  phase bar. Below it, **Running now** (the score: one lane per live session, its
  title, harness and current action at the left, marks on a shared time axis with a
  dashed now line, a legend underneath) sits beside **Needs you** (approvals with
  Review push and Deny, decisions with Decide, blockers). Latest and New assets
  follow; the full update feed and the decisions list are collapsed at the bottom.
  Decision rows open one dialog: open decisions offer option cards, feature links,
  features to create, rationale, and an optional agent hand-off; resolved decisions
  are read-only with their outcome.
- Plan has a Features / To-dos switch under its heading and Start an agent as the
  primary action.
- Plan's Features view: feature phases are
  multi-select filters above the category grid; selecting several phases shows the
  union of their features and hides categories without matches. On a project
  connected to GitHub, feature rows carry the issue chip (`#12 Open`, Resolved,
  Won't do, Reopened; it links to the issue), and the selected feature shows a
  GitHub issue block. That block has Create issue, a `#123 or issue URL` field
  with Link, and once linked Close issue / Reopen and Unlink. A one-line callout
  under it carries the suggestion, never an automatic change: resolved issue → mark
  done, or a mismatch while to-dos are unmerged; not planned → remove; every to-do
  merged → close the issue. Saving a feature as done with an open issue asks to
  close it as completed.
- To-dos on a GitHub-connected project carry chips under the title: the state (In
  progress, In review, CI failing, PR closed, Branch removed, Done (verified) in
  green, Done (reported) in muted grey), then `PR #N` (linked) or the branch name
  in mono, then a CI chip while a PR is open. The selected to-do's side panel shows
  the same chips with Start branch before a branch exists, and "Merging closes
  #N" once the branch is tied to an issue. Chip colours use the status tokens only:
  accent for in-flight, success for verified or passing, warning for pending or
  reopened, danger for failing or closed.
- Agents has a Sessions / Chat agents / Tasks / Approvals / Memory switch. Sessions starts with the
  composer: a large "What should an agent do?" box, To-dos, Features and Phase
  attachments (a phase seeds the pickers), the Profile and the Model it will run
  (picking another model applies to that run only), and everything else folded under
  Options with a one-line summary; Start an agent is the large primary button. Under
  Options, a Single agent / Orchestrator selector switches the mode; the
  orchestrator's max-subagent and subagent-model fields appear only on that
  tab, and history rows mark orchestrator runs with their limit. With a session-capable
  host the launch form adds Environment (default first; unavailable kinds disabled
  with their reason), Transport (Auto, the adapter's structured transports, tmux),
  and Visibility (Project / Private, only once authentication is on). Below the
  composer come the session lists, not runs: Active and Completed (title, status, profile ·
  adapter · transport · environment, owner when signed in, last activity, tokens;
  `~` marks tmux estimates), then the project's Environments with Suspend, Resume,
  and Destroy. Rows lead with a state glyph, then title and state, the task the run was
  given, the error when it failed, and one muted meta line. Completed folds (remembered
  per browser), shows ten rows until Show all, puts Archive on every finished row (it asks
  first only when an environment would be destroyed), and hides archived sessions behind
  an Archived toggle; with
  authentication on, Active has an All / Mine switch. A host without sessions keeps
  the legacy Live agents and run history lists.
- A launch that needs approval opens one dialog (`LaunchApprovalDialog`), never an error:
  Requested, Approval, Running as steps, what will run, then Approve and start (with
  Always for administrators) or Deny, or the reason someone else has to decide. It
  follows the launch and opens the session once it runs. Stages hold for about a second
  at most so they can be read; failures of the request itself show at once. Closing it
  leaves the request in Approvals, and Review on Now opens it again.
- Approvals (Agents view) has three sections. Waiting lists pending requests: tier, class,
  summary, requester, Session link, provenance tags, age and expiry, the exact
  payload, then Reason, a grant select (Once, This session where it applies,
  Always), Approve, and Deny. History (collapsed) shows status, who decided,
  Self-approved, the grant, and what running it did. Policy (collapsed) edits the
  three budgets, the inline wait, expiry, the customer-work switch, and the rule
  table (classes, target, tier, note, Remove; add by class, target, and tier),
  with Save in its header once something changed. `?approval=<id>` scrolls to and
  outlines that request; `/?approval=<id>` (the CLI's link) redirects there.
  Rows refresh every few seconds.
- Chat agents (Agents view) lists the project's persistent agents (name, state tag,
  bots, tasks, runs and success rate) with New agent (name, handle, personality and
  rules, profile, tasks), then Bots (state, error in red, what each bot is for, Connect
  Telegram bot, Connect Slack app with its manifest, Disable / Enable, Remove; tokens
  are password fields and never shown again), then Chat accounts: Link my chat account
  shows the one-time code with Copy, its expiry, Open in Telegram per bot, and a line
  for pasting the code into a chat that already exists, above the linked accounts with
  Unlink. `?agent=<id>` opens an agent's page: state, the lifecycle buttons its state
  allows (Test in private, Publish, Pause, Resume, Suspend, Retire, Delete for drafts
  and retired agents), what keeps it from listening in an amber callout, run metrics,
  then Identity, Work, Bots and chats, Access, Budget, Schedules and People with one
  sticky Save changes bar, recent runs (each opens its report), and Versions with Roll
  back to this.
- Tasks (Agents view) lists the project's task templates (title, version, mode,
  triggers, inputs, owner, problems in amber, files that cannot be read in red) with
  Start run (a field per input, Run as an agent, and a mode no more trusting than the
  template's), Starters to add to the project, and Runs. `?run=<id>` opens a run's
  report: how it started, mode, duration, cost, summary, outputs, checks, inputs, Open
  session, and Stop run while it is live.
- Memory (Agents view) shows the current digest (version, age, entry count, Consolidate now with
  a one-line result) above a searchable entry list filtered by kind, tags, and
  status. Rows carry kind, title, Pinned, tags, confidence, author, and a Source
  session link, with Pin, Edit, and Archive; Add opens the same editor as Edit.
- Plan's To-dos view has a Work / Asset requests switch in its header. Asset
  requests never mix into the work queue; the request view reuses the same phase
  groups, status control, editor, and Start agent panel, and points to the Assets
  tab for raising new requests.
- Reviews stacks three sections: preview instances (branch, port, status, output),
  review links (shown once, then listed with state), and change requests with an
  inline status control. The customer page at `/review/:token` frames the preview,
  keeps the page list and pointer inspector at the sides, and never shows operator
  controls.
- Project details (`?info=1`, from the project menu) uses a lazy file tree and a readable markdown, image, PDF, or text
  viewer. Hide `.git`, `node_modules`, and build output.

### Agent inspection

Surface the harness, project, tmux pane, branch, status, and attach command. The
dashboard terminal is a read-and-send mirror, not a full browser terminal. Keep
inspection clear and utilitarian.

### Model choice

A model is always shown with its provider, by name with its id beside it. Nothing
chosen reads "Harness default". The field opens a searchable list (name, id, context
window, "retiring"), with the list's source under the search box; typing an id that is
not listed offers "Use …" and leaves a warning on the field. Agent configuration has a
Models tab listing every provider's models per harness.

In a session, the composer repeats the provider and model in use. When the harness runs
something other than what was asked for, a warning says which: "Running X, not Y".

### Session view

A session opens in one large dialog deep-linked by `?session=<id>` from any project
tab. The header shows the title (click to rename), status, stream state (Live,
Reconnecting, Polling), profile · adapter · provider · model · transport · environment ·
branch, and a "Forked from <parent> at #seq" link per ancestor. Actions appear only
when they apply: Shared (with sign-in), Terminal and Attach (an active tmux
run), Take over / Hand back, Interrupt (working), Stop (live), Resume (suspended, done, failed), Push
(the session has a branch; the result shows in a callout), and Archive (not live).
A session waiting on a deferred request shows a warning callout, "Waiting on
approval · Approvals", and its row in the session list carries a "Waiting on you" tag.

A finished session without events (migrated from a run that predates the event log)
shows its run record instead: start, duration, exit code, task, error, and the host log
from `GET /api/sessions/:sid/logs`. The stream state is hidden once a session has ended.

The timeline is a compact log keyed by `#seq`: user and agent messages render
markdown, thinking and terminal output are collapsed, tool calls show name and
input summary with output (full blob loaded on expand), approvals carry inline
Allow / Deny (or the harness's options), and status, run, hand-off, memory,
approval request/decision/run, and error lines stay one muted row (red when a
request was denied or failed to run). A turn line carries that turn's tokens. Inherited
fork events are dimmed above a dashed "Fork point" divider. Hovering a message,
tool, or turn row shows "Fork from here", which asks for a title and an optional
first message. Unanswered approvals are repeated in a bar above the composer; the
composer sends to a live session and resumes any other. Long logs render the last
200 items with "Show earlier" / "Load earlier". Take over opens a
compact dialog (540px, a card on phones too), never the terminal mirror: what will
happen, the "Network access required" warning, then Start takeover. Once the agent is
in tmux the dialog shows the SSH command (when an SSH address is saved) and the
on-machine command, each with Copy and a one-line reach reminder. The warning shows in
both steps, SSH saved or not. Attach reopens the dialog without restarting anything.
An environment with no terminal shows "Takeover unavailable" and the reason.

### Asset manager

Off, the tab is one line and a "Turn on the asset library" button that reveals the
preset choice. On, the page heading carries a one-line summary and a search box;
filter buttons (All, media types present, Not made yet, Needs approval with a
diamond) sit beside Upload, Request an asset and New folder. The top level lists
folders, then every asset; inside a folder, crumbs navigate up and the folder tools
(instruction, agent-upload lock, colour, details, move, delete) sit in one row.

Assets are square tiles with the name and one line under them: the kind and
variation count, "Variation N needs approval" in amber with a diamond flag on the
tile, or a dashed "Not made yet" tile. Selecting a tile opens a side panel: a large
preview, the variations as small tiles (pending ones flagged), folder, maker and
status, then Approve variation N (primary), Request changes, Manage files, Move and
Delete. Manage files opens the full asset editor dialog, which keeps the request
note and phases, Resolve request, and per-variation controls. Assets and folders
move through a destination picker, not drag and drop. Public asset sharing remains
a placeholder, not implied functionality.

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
- Authentication (Project Space): turning sign-in on or off confirms first.
- Users (Project Space): every user has Remove, and everyone other than you has
  Disable / Enable; both confirm first, because they offboard the user. Removing the
  only active administrator shows a notice under their row instead: remove all other
  users first, or, for the last user, turn off authentication first. A disabled member's
  role tag reads "disabled".
- Model usage on Agents › Sessions shows exact session totals first and labels terminal-run
  telemetry as estimated.
- Integrations › GitHub: on a server, a GitHub App panel shows the App (linked),
  where it is installed, Install on repositories, Remove (admins), and the last
  five webhook deliveries, with errors in red. Without an App, admins get
  Register GitHub App, disabled until a public URL is set. A project scope adds a
  Repository panel:
  - one line on the credential (installation, not installed, or the local gh login);
  - Primary repository (`owner/name`);
  - toggles: Link features to issues, Open an issue for every new feature (only
    while linking is on), and Label issues by category and phase;
  - Branch prefix;
  - Connect repository / Save, Resync with GitHub, Import issues (a dialog: open
    issues as checkboxes, then Category and Phase), and Disconnect.

  The personal-access-token block appears only on local instances.
- Profile › GitHub: on an instance with an App, a single Connect GitHub button
  leaves for GitHub and comes back to the profile with "GitHub connected." (or why
  it failed). Local instances keep the token field.

## Interaction Guidance

- Use clear utilitarian buttons and subtle hover states.
- Make current action, failure, and recovery information obvious.
- Keep destructive actions explicit and semantic red.
- Do not hide agent state behind nested interactions or marketing-style hero blocks.

### Errors

Errors speak to the operator: what happened, then what to do. Never show an error
code, an HTTP status, a "Hint:" label, a stack trace, or a browser message such as
"Failed to fetch". Copy comes from `formatApiError`/`describeError`
(`apps/web/src/lib/errors.ts`); the contract behind it is in
[IMPLEMENTATION.md](./IMPLEMENTATION.md#errors).

- **Inline** (`ErrorNotice`): a failed save, load, or launch inside a form, dialog,
  or section. A brick-tint block with the blocked square, a bold headline, then the
  next step and any per-item details in graphite. Internal errors add
  `Reference err_…` in mono, selectable, to quote when reporting. It can carry Try
  again (for retryable categories: unavailable, failed, internal, limit) and Dismiss.
  Place it above the form's actions.
- **Whole page or panel** (`ErrorState`): a page that could not load at all. A
  centred, condensed headline, one line of detail, Try again and All projects.
  Missing projects, categories and unknown routes use the not-found version
  ("This project doesn't exist"), with no retry.
- **Crash** (`AppErrorBoundary`): a render error replaces the page, not the app,
  with "This page stopped working" and Reload. The header stays usable, and moving
  to another page clears it.
- **Toast**: a background action that failed after its control is gone. The
  headline is bold, and the next step sits under it in regular weight.
- **Field validation** stays a short red line under the field (`k-error`).
- **Sign-in** names the problem without saying which half was wrong ("Wrong email
  or password"), clears the password, and outlines both fields.
- Can't reach the host reads "Can't reach Konductor." with the fix ("Check that the
  host is running…"), whatever the browser reported.
