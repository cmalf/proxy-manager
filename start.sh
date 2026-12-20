#!/usr/bin/env bash
# Proxy Manager — start the server and open it in your browser.
# Opt out of auto-open:  NO_OPEN=1 bash start.sh   (or: bash start.sh --no-open)
# Change port:           PORT=3458 bash start.sh  (explicit port is strict)
cd "$(dirname "$0")" || exit 1
exec node server.mjs "$@"
