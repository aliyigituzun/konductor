# Dashboard Redesign

Status: built 2026-12-09 (all seven delivery steps, uncommitted). What differs from this
spec and what is left is under "Implementation status" at the end. Design canvas:
https://claude.ai/artifact/XB6JXgViUZq9MYNUjTzJbd (three artboards: Now, Tokens, Assets).
The demos and screens are in `docs/design/redesign/`.

This handoff contains:

| File | What it is |
| --- | --- |
| `DASHBOARD_REDESIGN_IMPLEMENTATION.md` | This spec |
| `tokens.css` | Drop-in replacement for `apps/web/src/styles/tokens.css` |
| `demos/now.html`, `demos/assets.html`, `demos/tokens.html` | Static HTML of each artboard. Open in a browser. Reference only: build in React with `tokens.css` |
| `screens/*.png` | Full-page renders of the demos at 1440 px (tokens at 1280 px) |

Suggested location in the repo: `docs/design/redesign/` for the demos and screens, this spec
next to the other `*_IMPLEMENTATION.md` files.

## Why

The current dashboard has three problems:

- **It is GitHub's look.** `tokens.css` is Primer, value for value (`#0969da`, `#1f2328`,
  `#f6f8fa`, 6 px radius, octicons), so it reads as a GitHub settings page.
- **Everything has the same weight.** Every section is a bordered box with a grey header,
  empty or not. The Status tab is four equal boxes, three of them empty.
- **Raw values reach the screen:** `in_progress`, phase id `slice` instead of its title,
  severity `high` in lower case, `Sync: never`, `—` placeholders.

## Principles

1. Colour always means a state. Everything structural is ink on paper.
2. Every state has a shape as well as a colour: diamond = needs a person, ring = open
   decision, square = blocked, filled dot = commit, blue dot = working.
3. Screens lead with what needs a person, then what is running, then history.
4. An empty section collapses to one line. No empty boxes.
5. Show the words people use. Never an enum, id or placeholder dash.
6. One memorable element per screen. On Now it is the score; everything around it stays quiet.

## 1. Tokens and font

1. `cd apps/web && bun add @fontsource-variable/instrument-sans`
2. In `src/main.tsx`, after the existing imports:
   `import "@fontsource-variable/instrument-sans/wdth.css";`
   This variant carries both axes (weight 400 to 700, width 75% to 100%). Self-hosted, so the
   dashboard works offline.
3. Replace `src/styles/tokens.css` with the handoff `tokens.css`.

Verified: with only steps 1 to 3, the app builds and renders in light and dark with no
component changes. Every existing variable name is kept and mapped:

| Existing variable | Now | Light | Dark |
| --- | --- | --- | --- |
| `--bg-app` | Paper | `#f1f2ee` | `#18181d` |
| `--bg-canvas` | Sheet | `#ffffff` | `#212128` |
| `--text-primary` | Ink | `#1c1b22` | `#ecebf2` |
| `--text-secondary` | Graphite | `#5e5d68` | `#a09fab` |
| `--border-subtle` | Rule | `#deded8` | `#33333c` |
| `--accent` | Baton (working, focus, links) | `#3940d8` | `#8c91ff` |
| `--warning` | Amber text (needs a person) | `#9a5b00` | `#e3a142` |
| `--danger` | Brick (blocked, failed) | `#b3261e` | `#f0776b` |
| `--success` | Moss (done, verified) | `#2e7d4f` | `#5fbf86` |
| `--radius` | Controls | `8px` | |

New tokens: `--paper`, `--sheet`, `--ink`, `--graphite`, `--rule`, `--rule-soft`, `--baton`,
`--baton-tint`, `--amber` (fills and glyphs), `--amber-text`, `--amber-ink`, `--amber-tint`,
`--brick`, `--brick-tint`, `--moss`, `--moss-tint`, `--track`, `--tick`, `--radius-sheet`
(12 px), `--radius-pill`, `--space-1` to `--space-7`, `--text-display` (52), `--text-display-sm`
(44), `--text-title` (17), `--text-body` (14), `--text-small` (12.5), `--display-stretch` (75%).
The terminal ANSI palette is unchanged.

Type rules:

- One family: Instrument Sans. Headings: `font-stretch: var(--display-stretch)`, weight 600,
  letter-spacing -0.02em. Body 14/20. Small 12.5/18 in graphite.
- `font-variant-numeric: tabular-nums` is set on `body`, so times and counts line up.
- Monospace only for code, terminals and file contents. Never for labels.
- No all-caps labels, no labels above headings.

Shape rules:

- Radius 8 on buttons, inputs, chips. 12 on sheets. Full round only on the "need you" pill.
- One border weight (1 px, `--rule`). Shadows only on popovers and dialogs.
- Section headers lose their grey band: title sits on the sheet, `--text-title`, weight 600,
  with a quiet count beside it.

## 2. Shared components

**`StatusGlyph`** (`components/StatusGlyph.tsx`): `kind: "approval" | "decision" | "blocker" |
"commit" | "working" | "done"`. 14 px inline SVG. Shapes as in Principles; `role="img"` with an
`aria-label` when it stands alone, `aria-hidden` when a text label sits beside it.

**`label()` helpers** (`lib/labels.ts`): one place that turns stored values into words.

| Stored | Shown |
| --- | --- |
| project state `todo` | Not started |
| `in_progress` | In progress |
| `blocked` | Blocked |
| `done` | Done |
| `paused` / `cancelled` | Paused / Cancelled |
| feature `needs_revision` | Needs changes |
| severity `low` / `medium` / `high` / `critical` | Low / Medium / High / Critical |
| `current_phase_id` | That phase's `title` |
| sync time `null` | Not synced yet |
| any missing value | Leave the cell empty (no `—`) |

Add a test that renders every tab with fixture data and asserts no text node matches
`/\b[a-z]+_[a-z_]+\b/` outside code, file names and branch names.

**Section** (`styles/ui.css`): replace the bordered-box-with-grey-header pattern with a sheet
(`--sheet`, 1 px `--rule`, `--radius-sheet`, padding 20/24) whose title is plain text. An
empty section renders as one line of text in graphite with no box.

## 3. Navigation

`components/Header.tsx` goes from nine tabs to six, left aligned after the project name:

| New tab | Replaces | Query param |
| --- | --- | --- |
| Now | Status | `?tab=now` |
| Plan | Features, To-dos | `?tab=plan&view=features` or `view=todos` |
| Agents | Agents, Memory | `?tab=agents`, Memory as `view=memory` |
| Assets | Assets | `?tab=assets` |
| Reviews | Reviews | `?tab=reviews` |
| Docs | Docs | `?tab=docs` |

- Project Details moves into the project switcher menu ("Project details"), still behind
  `docs_manager_enabled`.
- Old params redirect: `status` to `now`, `features` and `todos` to `plan`, `memory` to
  `agents&view=memory`, `files` to `info=1`.
- Header right side: the **need-you pill** (amber tint, amber diamond, "3 need you"), then
  the avatar. The pill links to the Needs you list on Now. Hidden when the count is 0.
- `StatusStrip` is removed. Phase and blockers live on Now; agent count lives in the score.

## 4. Now (replaces Status)

Demo: `demos/now.html`. Width: `max-width: 1280px`, padding 40/32/64, sections 32 apart.

### 4.1 Phase header

- Left: current phase **title** as the page heading (`--text-display`, condensed), then
  `status.summary` (16/24, max 60ch).
- Right: the phase bar. One segment per phase, widths proportional to the phase's feature
  count (minimum 2 units). Done phases fill ink; the current one fills baton to its share of
  done features; later ones stay `--rule`. Under each: title (600) and one line: "Done",
  "2 of 6 features done", "Not started".
- The bar is one `role="img"` with an `aria-label` reading all phases in order.

### 4.2 Running now (the score)

The memorable element. Each live or recently finished session is a lane on one shared time
axis.

**Data**

- Sessions: `GET /api/projects/:id/sessions`. Show sessions that are running or waiting, plus
  sessions that ended inside the window. Most recently active first, at most 6 lanes, then
  "Show 3 more".
- Events: `GET /api/sessions/:sid/events`, live through `useSessionStream`.
- Window: from 2 hours ago to now, extended back to the earliest running session's start,
  capped at 8 hours. Axis labels every 30 minutes, plus "Now" in baton at the right.

**Marks** (from session events)

| Event | Mark |
| --- | --- |
| `run.started` to `run.ended` (or now) | Lane track: 2 px `--track`; working sessions use baton on a `--baton-tint` band |
| `tool.started` | 1 px tick, 10 px tall, `--tick` (baton on working lanes) |
| commit | 10 px ink dot. **There is no commit event yet.** Add `git.commit { sha, message, branch }`, emitted when a `tool.completed` is a git commit, or when a push webhook lands (GitHub integration spec). Until then, leave commits out |
| `permission.requested` without a matching `permission.resolved` | 14 px amber diamond with a 2 px sheet-coloured ring |
| `error` with `fatal: true` | 10 px brick square |
| session still working | 12 px baton dot at the now line |

The now line is a 1.5 px dashed baton line through every lane.

**Lane label column (220 px)**

- Line 1 (600): session title, or the linked to-do title.
- Line 2 (small, graphite): `<requester first name>, <adapter name> in <environment>`, for
  example "Mira, Claude Code in Docker".
- Line 3 (small, 600, state colour):
  - waiting: the permission summary ("Wants to push");
  - working: the last tool summary ("Editing arena_collision.gd");
  - finished: "Done" plus the last status summary;
  - failed: "Stopped: <error message>".

Clicking a lane opens the existing `SessionDialog`.

**Header:** "Running now" plus a quiet count: "3 agents, 1 waiting on you".

**Legend** under the lanes: Commit, Tool call, Needs approval, Working.

**Empty state:** one line: "No agents running. Start one from a to-do, or" plus the button
"Start an agent".

**Accessibility:** lanes are a `<ul>`. Each `<li>` has an `aria-label` that summarises it
("Tune stamina drain, Mira, Claude Code in Docker, waiting: wants to push"). Marks are
`aria-hidden`.

**Motion:** a new mark fades in over 150 ms. Nothing moves on its own otherwise. Respect
`prefers-reduced-motion`.

### 4.3 Needs you

A sheet beside the score (`flex: 1 1 340px`; the score is `flex: 999 1 640px`, so the sheet
drops below the score on narrow screens).

Items, in this order, oldest first within each group:

1. **Approvals:** pending `permission.requested` events today; `ApprovalRequest` records
   once the ownership spec lands. Title is the action ("Push kd/12-stamina-drain"). Meta:
   "For <requester>, <age>. <evidence>" ("3 commits, checks passing"). Actions: "Review push"
   (primary) and "Deny".
2. **Decisions:** open decisions. Title is the question. Meta: "Raised by <session or
   person>. Holds up <n> to-dos." Action: "Decide" (opens `DecisionDialog`).
3. **Blockers:** `issues.blockers`. Title is the summary. Meta: "<owner> since <weekday or
   date>. Blocks <feature title>." No action button.

Header: "Needs you" plus the count. **Empty state:** "Nothing needs you right now."

### 4.4 Latest and New assets

- **Latest** (left, `flex: 999 1 560px`): the last 5 update-feed entries as a two-column
  grid. Time in graphite (56 px column), then one sentence, separated by rules, with no box.
- **New assets** (right, `flex: 1 1 340px`): the last 4 assets as square thumbnails, then one
  line naming them, with "<n> waiting for approval" when there are any. Link: "Open library".
  Hidden when the asset manager is off.

**Model usage** moves to the Agents tab.

## 5. Assets

Demo: `demos/assets.html`.

- Heading "Assets" (`--text-display-sm`), then one line: "148 files. 2 variations wait for
  approval, 1 asset is requested." Search field on the right: "Search by name, feature or
  tag".
- **Filters:** one row of toggle buttons with counts: All, Sprites, Textures, Audio, Models,
  and "Needs approval" with an amber diamond. Selected: ink fill, white text,
  `aria-pressed="true"`. Hide a type with a count of 0.
- **Grid:** `repeat(auto-fill, minmax(150px, 1fr))`, gap 20/16. Tile: square thumbnail
  (radius 10), name (600), one line of meta.
  - Variations waiting: amber diamond in the thumbnail's top right, meta in amber text
    ("Variation 3 needs approval").
  - Requested but not made: dashed `--border-strong` outline, "Not made yet" inside, meta
    "Requested by <session>".
  - Selected: 2 px baton outline, 3 px offset.
  - Audio shows a waveform, models a turntable still, sprite sheets their first frame.
- **Detail panel** (`aside`, `flex: 1 1 340px`):
  - name, then size and format ("512 × 512 PNG");
  - a 4:3 preview, then the variations row (selected one with a baton border);
  - a key/value list: Feature, Made by ("Asset librarian, for Mira"), From (prompt pack and
    reference), Reviews (customer comments);
  - actions "Approve variation 3" (primary) and "Request changes".
- **Asset manager off:** replace today's full configuration form with one line, "The asset
  library is off for this project.", and the button "Turn on the asset library", which
  opens the existing configuration.

## 6. Screens not mocked yet

Apply the tokens, section style, labels and glyphs. Then:

- **Plan:** Features and To-dos under one tab with a two-option toggle. Keep the feature
  category columns. Drop the per-category "Open" button (the title is the link). Remove the
  right-hand "Start agent" and "Features" panels. Put "New feature" and "Start an agent" in
  the page header.
- **Agents:** replace `LaunchAgentForm`'s ten fields with a composer:
  - one large field, "What should an agent do?";
  - chips to attach a to-do, feature or phase;
  - profile, environment, transport and prompt packs under "Options", collapsed by default.

  Below it: the session list, then Model usage.
- **Portfolio:** one row per project, wider first column:
  - project name, current phase title and state in words;
  - a small phase bar;
  - the need-you count with a diamond, and running agents as baton dots.

  Drop the Deps and Input tokens columns from the default view.

## 7. Copy

- Sentence case everywhere. No all caps, no em dashes, no `→` on links or buttons.
- Buttons say what happens: "Review push", "Deny", "Decide", "Approve variation 3",
  "Request changes", "Start an agent", "Turn on the asset library", "Open library".
- An action keeps its name through the flow: a "Deny" button produces a "Denied" toast.
- Errors say what happened and how to fix it, without apology. For example: "Host is offline.
  Start it with `konductor host start`."
- Empty states invite the next step ("Nothing needs you right now.", "No agents running.
  Start one from a to-do, or").

## 8. Accessibility checks

- Text contrast 4.5:1 or better in both themes. Measured: graphite on sheet 6.5:1, moss 5.1:1, amber text 5.4:1, dark-theme tertiary 4.9:1. Amber text uses
  `--amber-text`, never `--amber`.
- Focus ring: 2 px baton, 2 px offset (set in `tokens.css`).
- Buttons are at least 40 px tall, 44 px for primary actions in Needs you and the asset panel.
- Every status has a shape, so nothing depends on colour alone.
- At 390 px wide: the nav wraps, the score and Needs you stack, and the asset grid drops to
  2 columns.

## Delivery order

Each step is one PR with light and dark screenshots at 1440 px and 390 px.

1. Font and `tokens.css` (section 1). No component changes.
2. `labels.ts`, `StatusGlyph`, the section style, and the no-raw-enum test (section 2).
3. Navigation 9 to 6 with redirects, the need-you pill, `StatusStrip` removed (section 3).
4. Now: phase header and Needs you, then Latest and New assets (4.1, 4.3, 4.4).
5. Now: the score (4.2), with the `git.commit` event if the GitHub integration is not in yet.
6. Assets (section 5).
7. Plan, the Agents composer and Portfolio (section 6).

## Implementation status

Built: tokens and font, `labels.ts`, `StatusGlyph`, toasts, the sheet section style,
the no-raw-values render test (`components/now/no-raw-values.test.tsx`), six-tab
navigation with legacy redirects and the need-you pill, Now (phase header, the score,
Needs you, Latest, New assets), the `git.commit` session event, the Assets redesign
with variation approval (`PUT .../variations/:id` now takes `approval`), Plan, the
Agents composer, and the Portfolio rows.

Where the build differs from the spec, on purpose:

- Asset type filters come from each variation's media type (Images, Audio, Video,
  Models, Documents, Other), because the library has no sprite/texture kind.
- Approvals and Memory are views inside Agents (`?tab=agents&view=approvals`), not
  separate tabs; the need-you pill links to Now's Needs you list.
- Now keeps the full update feed and the decisions list, collapsed, under Latest, so
  nothing that the old Status tab showed is lost.
- Small buttons (`k-btn--sm`) are 32 px for dense rows and toolbars; every primary
  action is 40 px or more, 44 px in Needs you and the asset panel.
- The asset grid's top level lists folders and then every asset, so "All N" matches
  what is shown.
- Commits are detected from shell tool calls that run `git commit`; commits made by
  hooks or wrapper scripts do not appear on the score.

Left:

- The To-dos view still has its right-hand Start agent panel; fold it into the Plan
  header's Start an agent like Features.
- Lanes show "you" only for the current user's sessions; other owners' names need a
  user lookup on Now.
- The Configuration dialog, session dialog and Reviews tab only received the tokens
  and section style; they have not been reworked against the principles.
- Light and dark screenshots at 1440 and 390 px were checked by hand, not stored.
