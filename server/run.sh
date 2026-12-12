#!/usr/bin/env bash
# Start the Muse Call voice server in the foreground.
#   ./run.sh                      # foreground (Ctrl-C to stop)
#   nohup ./run.sh >> server.log 2>&1 &   # background
# Env: MUSE_CALL_PORT (8787), MUSE_CALL_HOST (127.0.0.1),
#      MUSE_CALL_TOKEN / MUSE_CALL_TOKEN_FILE, MUSE_CALL_WORKER,
#      MUSE_CALL_WORKER_PYTHON, MUSE_CALL_VAD_* (see README)
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -f token.txt ] && [ -z "${MUSE_CALL_TOKEN:-}" ]; then
  echo "no token.txt; generating one (value not printed)" >&2
  python3 gen_token.py
fi
exec python3 server.py "$@"
