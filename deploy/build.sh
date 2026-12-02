#!/usr/bin/env bash
# Production build for the 2 GB LXC. Run as the mindblown user from anywhere;
# see deploy/README.md ("Updates / redeploys").
#
# - One package at a time: turbo's default parallelism ran the mindmap vite
#   build next to three tsc processes and the OOM killer took vite (exit 137).
# - A bigger V8 heap for vite (mermaid made the bundle large). Override with
#   MINDBLOWN_BUILD_HEAP_MB if the host size changes.
# - The frontend builds into dist.next and is swapped in only on success
#   (packages/mindmap/scripts/build-aside.mjs), so a failed build leaves the
#   running site intact.
# - Any failing package fails this script with a non-zero exit, so the caller
#   does not restart the API on a half-built tree.
set -euo pipefail
cd "$(dirname "$0")/.."

export NODE_OPTIONS="--max-old-space-size=${MINDBLOWN_BUILD_HEAP_MB:-1600}"
# Empty → the frontend uses same-origin requests, which Caddy reverse-proxies.
export VITE_API_URL=""

pnpm exec turbo run build --concurrency=1
