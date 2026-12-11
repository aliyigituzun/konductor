# Konductor server image: the host (HTTP API, MCP, agent supervisor) serving the
# built dashboard, plus the tools host-launched agents need (git, tmux, harness CLIs).
#
#   docker compose -f compose.yaml up -d --build
#
# State lives in two volumes: /home/konductor (KONDUCTOR_HOME at ~/.konductor, harness
# logins such as ~/.claude and ~/.codex, git/ssh config) and /workspace (project
# checkouts the host registers and agents work in).

FROM oven/bun:1.3-debian AS build
WORKDIR /src
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY apps/web/package.json apps/web/package.json
COPY packages/agents/package.json packages/agents/package.json
COPY packages/api/package.json packages/api/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/environments/package.json packages/environments/package.json
COPY packages/github/package.json packages/github/package.json
COPY packages/host/package.json packages/host/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY packages/schema/package.json packages/schema/package.json
COPY packages/store/package.json packages/store/package.json
COPY packages/telemetry/package.json packages/telemetry/package.json
RUN bun install --frozen-lockfile
COPY . .
RUN cd apps/web && bun --bun vite build

FROM node:22-bookworm-slim
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx
ARG INSTALL_AGENT_CLIS=true
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    tini bash ca-certificates curl git openssh-client tmux ripgrep jq procps less unzip \
  && rm -rf /var/lib/apt/lists/*

RUN if [ "$INSTALL_AGENT_CLIS" = "true" ]; then \
      npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
      && npm cache clean --force; \
    fi

RUN groupadd --gid 10001 konductor \
  && useradd --uid 10001 --gid 10001 --home-dir /home/konductor --create-home --shell /bin/bash konductor \
  && install -d -o konductor -g konductor /workspace \
  && git config --system --add safe.directory '*'

WORKDIR /opt/konductor
COPY --from=build /src /opt/konductor
RUN printf '#!/bin/sh\nexec bun /opt/konductor/packages/cli/src/index.ts "$@"\n' > /usr/local/bin/konductor \
  && chmod 755 /usr/local/bin/konductor
COPY deploy/docker/entrypoint.sh /usr/local/bin/konductor-entrypoint
RUN chmod 755 /usr/local/bin/konductor-entrypoint

ENV HOME=/home/konductor \
    KONDUCTOR_HOME=/home/konductor/.konductor \
    KONDUCTOR_DASHBOARD_DIR=/opt/konductor/apps/web/dist \
    KONDUCTOR_TLS_TERMINATED=1 \
    KONDUCTOR_PORT=4096
USER 10001:10001
WORKDIR /workspace
EXPOSE 4096
ENTRYPOINT ["tini", "--", "konductor-entrypoint"]
