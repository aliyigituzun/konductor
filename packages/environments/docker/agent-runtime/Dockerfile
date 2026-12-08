# Default image for Konductor `docker` environments (and the fallback image for Modal).
#
#   docker build -t ghcr.io/konductor/agent-runtime:latest packages/environments/docker/agent-runtime
#
# The container is started with `--entrypoint sleep ... infinity`; harnesses run through
# `docker exec`. The project worktree is bind-mounted at /workspace. On Linux hosts the
# container runs as the operator's uid, so HOME must be writable by any user.
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
ARG INSTALL_AGENT_CLIS=true

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git openssh-client tmux unzip ripgrep jq procps less \
  && rm -rf /var/lib/apt/lists/*

# Bun, for Konductor's own tooling and bun-based projects.
ENV BUN_INSTALL=/usr/local/bun
RUN curl -fsSL https://bun.sh/install | bash \
  && ln -s /usr/local/bun/bin/bun /usr/local/bin/bun \
  && ln -s /usr/local/bun/bin/bun /usr/local/bin/bunx

# Agent CLIs. Build with --build-arg INSTALL_AGENT_CLIS=false for a slimmer image.
RUN if [ "$INSTALL_AGENT_CLIS" = "true" ]; then \
      npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
      && npm cache clean --force; \
    fi

ENV HOME=/home/agent
RUN mkdir -p /home/agent /workspace \
  && chmod 1777 /home/agent /workspace \
  && git config --system --add safe.directory /workspace \
  && git config --system --add safe.directory '*'

WORKDIR /workspace
CMD ["sleep", "infinity"]
