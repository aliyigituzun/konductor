# Konductor Open Questions

These are the practical unknowns that remain in Konductor's current delivery model.

| Priority | Question | Why It Matters | Current Working Assumption |
| --- | --- | --- | --- |
| High | How consistently do adapters load their MCP configuration? | Agent runs depend on MCP discovery to write status and updates automatically. | Keep adapter configuration explicit and preserve manual `konductor mcp serve` as the fallback. |
| Medium | How much OTLP telemetry can be attributed to one tmux run when several overlap? | Only tmux runs still use OTLP; structured sessions report exact per-run usage as events. | Treat tmux telemetry as best-effort; prefer structured transports. |
| Medium | Does the transcript catch up after a terminal takeover? | During a tmux takeover only status and screen are recorded; hand-back resumes the harness session but the structured log does not replay what happened in the terminal. | Accept the gap; the harness itself keeps the full context. |
| Medium | Which host operations belong in the dashboard versus the CLI? | Service lifecycle and recovery need clear ownership. | Keep lifecycle controls explicit while the host contract evolves. |
| Medium | Should prompt packs stay inline in `konductor.config.json`, or move to referenced files by default? | Larger prompt packs make config harder to read and may grow over time. | Keep prompt packs inline by default and allow optional file references. |
| Medium | How should approval volume be measured? | If T1 and T2 requests are frequent, people approve without reading. | Keep the default tiers; record decisions in the audit log and tune once there is data. |
| Medium | Should agent-written memory be "proposed" until a person promotes it? | One member's agent can steer every agent through memory. | Live immediately, with the author recorded; revisit with author filtering. |
| Medium | Does commit stamping at push time hold up with real agent histories? | Rewriting the unpushed range is how every commit gets the requester and trailers; merge commits are pushed unstamped. | Keep stamping at push time; watch for ranges left unstamped in approval results. |
| Medium | Should label mapping also work in reverse on import? | Imported issues land in one chosen category and phase. | Labels go out on issues Konductor opens only. |
| Low | Do we want stop/retry semantics for past runs in the dashboard, or is re-launch enough? | This changes how much orchestration state needs to be modeled. | Re-launch is enough for now; explicit retry workflows can wait. |

## Resolved

- Agent adapters are the supported runner boundary.
- Per-run token attribution: structured transports stamp every usage event with its
  session and run.
- The dashboard terminal is a read-and-send mirror, not a complete terminal emulator.
- Feature launches are single-item only.
- Prompt packs are first-class Konductor config, not just labels.
- Project path inspection is part of the dashboard.
- Approvals: T2 needs a second person (an administrator's own is allowed and
  flagged), requests expire after 24 hours by default, `git.push.branch` stays T2,
  host environments on a server are administrator-approved only, and the CLI
  resolves through the dashboard. See
  [AGENT_OWNERSHIP_IMPLEMENTATION.md](./AGENT_OWNERSHIP_IMPLEMENTATION.md).
- GitHub: the bot pushes when the requester has not linked GitHub; signed-commit
  repos get one bot commit through `createCommitOnBranch`; auto-creating issues is a
  setting, off by default; closing the issue after the last merge is offered, not
  automatic; no sub-issues; one App per server; stored PATs are retired once an App
  exists. See [GITHUB_INTEGRATION_IMPLEMENTATION.md](./GITHUB_INTEGRATION_IMPLEMENTATION.md).
