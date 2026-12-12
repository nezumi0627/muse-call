#!/bin/bash
# Idempotent recovery for the Muse Call stack: voice server + mitm + tunnel host.
# Safe to run repeatedly; only starts what is not running.
set -u
cd ~/workspace/muse-call-server

# 1. Voice server (127.0.0.1:8787)
if ! curl -s --noproxy '*' --max-time 3 http://127.0.0.1:8787/healthz >/dev/null 2>&1; then
  echo "starting voice server"
  MUSE_CALL_NICE=${MUSE_CALL_NICE:-5} nohup ./run.sh >> server.log 2>&1 &
  sleep 2
fi

# 2. mitm header-fixing layer (127.0.0.1:8080)
if ! curl -s --noproxy '*' --max-time 3 http://127.0.0.1:8080/ >/dev/null 2>&1; then
  echo "starting mitm"
  # Rebuild CA bundle in case the egress CA rotated.
  cat /etc/ssl/certs/ca-certificates.crt ~/.mitmproxy/mitmproxy-ca-cert.cer \
    > ~/workspace/mitm/ca-bundle.crt 2>/dev/null || true
  nohup ~/workspace/mitm/run-mitm.sh > ~/workspace/mitm/mitm.log 2>&1 &
  sleep 3
fi

# 3. devtunnel host (needs CLI login; see README)
if ! pgrep -f "tunnel-host.js" >/dev/null; then
  echo "starting tunnel host"
  NODE_PATH=~/workspace/tunnely/node_modules \
  NODE_EXTRA_CA_CERTS=~/workspace/mitm/ca-bundle.crt \
    nohup node tunnel-host.js >> tunnel-host.log 2>&1 &
  sleep 5
  tail -5 tunnel-host.log
fi

echo "voice server health:"
curl -s --noproxy '*' --max-time 5 http://127.0.0.1:8787/healthz || echo "NOT RESPONDING"
echo

# 4. Warm up the STT/TTS worker (healthz with a valid Bearer kicks off
#    model warmup in the background) and wait until ready, so the first
#    real call does not pay the cold-start cost.
python3 - <<'PY'
import json, time, urllib.request, pathlib
token = pathlib.Path("token.txt").read_text().strip()
deadline = time.time() + 90
ready = False
while time.time() < deadline:
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:8787/healthz",
            headers={"Authorization": "Bearer " + token},
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            body = json.loads(r.read())
        if body.get("ready"):
            ready = True
            print("worker warm:", body)
            break
    except Exception as e:
        print("warmup poll:", type(e).__name__)
    time.sleep(3)
if not ready:
    print("worker NOT ready after 90s (first request will warm it)")
PY
