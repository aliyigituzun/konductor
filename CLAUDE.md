# CLAUDE.md

## Documentation

Read [IMPLEMENTATION.md](./IMPLEMENTATION.md) first. It is the single source of
truth for the product, architecture, implemented capabilities, and next work.

Open another document only when its narrower detail is needed:

- [KONDUCTOR_V2_IMPLEMENTATION.md](./KONDUCTOR_V2_IMPLEMENTATION.md) for the v2 plan
  (sessions, transports, environments, remote instances, memory) not yet built
- [AGENT_OWNERSHIP_IMPLEMENTATION.md](./AGENT_OWNERSHIP_IMPLEMENTATION.md) for the
  decisions behind agent ownership and approvals, and what is left of it
- [GITHUB_INTEGRATION_IMPLEMENTATION.md](./GITHUB_INTEGRATION_IMPLEMENTATION.md) for
  the decisions behind the GitHub integration, and what is left of it
- [PERSISTENT_AGENTS_IMPLEMENTATION.md](./PERSISTENT_AGENTS_IMPLEMENTATION.md) for task
  templates, persistent agents in chat (Telegram, Slack), and what is left of them
- [CLI_IMPLEMENTATION.md](./CLI_IMPLEMENTATION.md) for command behavior
- [DESIGN.md](./DESIGN.md) for dashboard behavior and visual rules
- [DASHBOARD_REDESIGN_IMPLEMENTATION.md](./DASHBOARD_REDESIGN_IMPLEMENTATION.md) for the
  redesign handoff behind the current dashboard, and what is left of it
- [STORAGE.md](./STORAGE.md) for SQLite ownership, migration, and backup details
- [USAGE.md](./USAGE.md) for the operator workflow
- [TELEMETRY_SPIKE.md](./TELEMETRY_SPIKE.md) for telemetry validation

The schemas in `packages/schema` are authoritative contracts. Do not maintain
hand-written schema copies in project documentation.

## Product Principles

- Progress comes from phase/item rollups, not telemetry.
- Source schemas and documented storage boundaries take precedence over duplicated
  prose contracts.
- Keep orchestration state explicit and inspectable across agent adapters.
- Dashboard copy is for operators. Developer-side explanations (implementation
  notes, ordering rules, rationale) belong in code comments or docs, never in the
  frontend.
