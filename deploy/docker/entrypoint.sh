#!/bin/sh
# Runs the Konductor host in the foreground as the container's main process.
#
# First start: configures the instance as a server with sign-in, from
# KONDUCTOR_PUBLIC_URL, KONDUCTOR_ADMIN_EMAIL and KONDUCTOR_ADMIN_PASSWORD_FILE.
# The host refuses a non-loopback bind until sign-in is on, so this must run first.
set -eu

port="${KONDUCTOR_PORT:-4096}"
mkdir -p "$KONDUCTOR_HOME/host"

# A pid file left by the previous container can name a live pid in this one.
rm -f "$KONDUCTOR_HOME/host/host.pid"

if [ ! -f "$KONDUCTOR_HOME/.docker-setup-done" ]; then
  : "${KONDUCTOR_PUBLIC_URL:?set KONDUCTOR_PUBLIC_URL, e.g. https://konductor.example.com}"
  : "${KONDUCTOR_ADMIN_EMAIL:?set KONDUCTOR_ADMIN_EMAIL for the first admin}"
  : "${KONDUCTOR_ADMIN_PASSWORD_FILE:?set KONDUCTOR_ADMIN_PASSWORD_FILE (a mounted secret)}"
  konductor setup --server --yes \
    --public-url "$KONDUCTOR_PUBLIC_URL" \
    --bind "0.0.0.0:$port" \
    --tls terminated_upstream \
    --admin-email "$KONDUCTOR_ADMIN_EMAIL" \
    --admin-name "${KONDUCTOR_ADMIN_NAME:-Admin}" \
    --admin-password-file "$KONDUCTOR_ADMIN_PASSWORD_FILE" \
    --default-environment "${KONDUCTOR_DEFAULT_ENVIRONMENT:-worktree}" \
    --service none --no-github
  touch "$KONDUCTOR_HOME/.docker-setup-done"
fi

if [ "$#" -gt 0 ]; then exec "$@"; fi
exec konductor start --headless --foreground --bind 0.0.0.0 --port "$port"
