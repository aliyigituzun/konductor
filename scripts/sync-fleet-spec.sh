#!/bin/sh
# Copy the orchestrator's protocol files into Konductor. The orchestrator's
# spec/proto is the source; Konductor never edits its copy.
#   scripts/sync-fleet-spec.sh <path to the orchestrator repository>
set -eu
orch="${1:?usage: scripts/sync-fleet-spec.sh <orchestrator repository>}"
here="$(cd "$(dirname "$0")/.." && pwd)"
dest="$here/packages/environments/fleet-spec"
rm -rf "$dest/orch"
mkdir -p "$dest"
cp -R "$orch/spec/proto/orch" "$dest/orch"
rev="$(git -C "$orch" rev-parse --short HEAD 2>/dev/null || echo unknown)"
printf '%s\n' "$rev" > "$dest/SOURCE"
echo "Copied the fleet spec at $rev into $dest"
