#!/usr/bin/env bash
# Smoke test for the standalone audio_processor binary:
#  - --healthcheck fails without a fresh health file and passes with one
#  - startup sweep removes stale dantalian-audio-* workspaces only
#  - a mock internal-pool API (204 = no job) receives claims at the
#    configured poll interval (no tight loop)
#  - SIGTERM makes the processor exit 0 and remove its health file
#
# Usage: scripts/test_audio_processor_shutdown.sh [path-to-audio_processor]
# The binary defaults to target/release/audio_processor, falling back to
# the debug profile. Set AUDIO_PROCESSOR_BIN to override.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bin="$1"
if [[ -z "$bin" ]]; then
  bin="${AUDIO_PROCESSOR_BIN:-}"
fi
if [[ -z "$bin" ]]; then
  if [[ -x "$repo_root/target/release/audio_processor" ]]; then
    bin="$repo_root/target/release/audio_processor"
  elif [[ -x "$repo_root/target/debug/audio_processor" ]]; then
    bin="$repo_root/target/debug/audio_processor"
  else
    echo "building audio_processor..." >&2
    (cd "$repo_root" && cargo build --release --features native --bin audio_processor)
    bin="$repo_root/target/release/audio_processor"
  fi
fi
[[ -x "$bin" ]] || { echo "FAIL: binary not executable: $bin"; exit 1; }

tmp="$(mktemp -d)"
mock_pid=""
proc_pid=""
cleanup() {
  [[ -n "${proc_pid:-}" ]] && kill "$proc_pid" 2>/dev/null || true
  [[ -n "${mock_pid:-}" ]] && kill "$mock_pid" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

export DANTALIAN_PROCESSOR_TMP_DIR="$tmp"
export DANTALIAN_PROCESSOR_HEALTH_FILE="$tmp/dantalian-audio-processor.health"
export DANTALIAN_PROCESSOR_HEALTH_MAX_AGE_SECONDS=120

echo "== healthcheck without health file must fail =="
if "$bin" --healthcheck; then
  echo "FAIL: --healthcheck passed with no health file"
  exit 1
fi

echo "== healthcheck with fresh health file must pass =="
: > "$DANTALIAN_PROCESSOR_HEALTH_FILE"
"$bin" --healthcheck || { echo "FAIL: --healthcheck rejected a fresh file"; exit 1; }

echo "== healthcheck with stale health file must fail =="
touch -d "@$(( $(date +%s) - 3600 ))" "$DANTALIAN_PROCESSOR_HEALTH_FILE" 2>/dev/null || true
if "$bin" --healthcheck; then
  echo "FAIL: --healthcheck passed with a stale file"
  exit 1
fi
rm -f "$DANTALIAN_PROCESSOR_HEALTH_FILE"

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 not found; skipping mock-API SIGTERM smoke test"
  echo "PASS (healthcheck checks only)"
  exit 0
fi

# Pre-create workspaces: one stale legacy dir (swept by age), one fresh
# legacy dir without a lock marker (kept), and one fresh crash orphan whose
# workspace lock marker exists but is no longer held (swept immediately).
mkdir -p "$tmp/dantalian-audio-stale-old" "$tmp/dantalian-audio-fresh-keep" \
  "$tmp/dantalian-audio-orphan-crashed"
echo x > "$tmp/dantalian-audio-stale-old/payload"
: > "$tmp/dantalian-audio-orphan-crashed/.dantalian-workspace.lock"
touch -d "@$(( $(date +%s) - 7200 ))" "$tmp/dantalian-audio-stale-old" 2>/dev/null || true

port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
claims_log="$tmp/claims.log"
cat > "$tmp/mock_api.py" <<'PY'
import http.server, sys

port = int(sys.argv[1])
log_path = sys.argv[2]

class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(self.path + "\n")
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *args):
        pass

http.server.HTTPServer(("127.0.0.1", port), Handler).serve_forever()
PY
python3 "$tmp/mock_api.py" "$port" "$claims_log" &
mock_pid="$!"

# Internal-pool route: processor token present, S3_* aliases only, no WASABI_*.
env -u WASABI_BUCKET -u WASABI_ACCESS_KEY_ID -u WASABI_SECRET_ACCESS_KEY \
    -u WASABI_ENDPOINT -u WASABI_REGION \
    DANTALIAN_INTERNAL_API_URL="http://127.0.0.1:$port" \
    DANTALIAN_PROCESSOR_TOKEN="smoke-token" \
    DANTALIAN_PROCESSOR_ID="smoke-processor" \
    DANTALIAN_PROCESSOR_POLL_INTERVAL_SECONDS=2 \
    DANTALIAN_PROCESSOR_POLL_MAX_SECONDS=4 \
    DANTALIAN_PROCESSOR_STALE_WORKSPACE_SECONDS=3600 \
    DANTALIAN_PROCESSOR_SHUTDOWN_GRACE_MS=3000 \
    S3_BUCKET="smoke-bucket" \
    S3_ACCESS_KEY_ID="smoke-access" \
    S3_SECRET_ACCESS_KEY="smoke-secret" \
    S3_ENDPOINT="http://127.0.0.1:9" \
    S3_REGION="us-east-1" \
    "$bin" >"$tmp/processor.log" 2>&1 &
proc_pid="$!"

echo "== waiting for health file and startup sweep =="
for _ in $(seq 1 50); do
  [[ -f "$DANTALIAN_PROCESSOR_HEALTH_FILE" ]] && break
  kill -0 "$proc_pid" 2>/dev/null || { cat "$tmp/processor.log"; echo "FAIL: processor exited early"; exit 1; }
  sleep 0.2
done
[[ -f "$DANTALIAN_PROCESSOR_HEALTH_FILE" ]] || { cat "$tmp/processor.log"; echo "FAIL: health file never appeared"; exit 1; }
"$bin" --healthcheck || { echo "FAIL: --healthcheck rejected the running processor file"; exit 1; }

sleep 1
[[ ! -e "$tmp/dantalian-audio-stale-old" ]] || { echo "FAIL: stale workspace was not swept"; exit 1; }
[[ ! -e "$tmp/dantalian-audio-orphan-crashed" ]] || { echo "FAIL: unlocked crash-orphan workspace was not swept"; exit 1; }
[[ -d "$tmp/dantalian-audio-fresh-keep" ]] || { echo "FAIL: fresh workspace was wrongly swept"; exit 1; }
echo "sweep ok"

echo "== SIGTERM should exit 0, remove health file, not tight-loop =="
sleep 3
kill -TERM "$proc_pid"
exited=""
for _ in $(seq 1 50); do
  kill -0 "$proc_pid" 2>/dev/null || { exited=1; break; }
  sleep 0.2
done
[[ -n "$exited" ]] || { kill -KILL "$proc_pid" 2>/dev/null || true; echo "FAIL: processor ignored SIGTERM"; exit 1; }
set +e
wait "$proc_pid"
status="$?"
set -e
proc_pid=""
[[ "$status" -eq 0 ]] || { cat "$tmp/processor.log"; echo "FAIL: exit status $status (want 0)"; exit 1; }
[[ ! -e "$DANTALIAN_PROCESSOR_HEALTH_FILE" ]] || { echo "FAIL: health file left behind after SIGTERM"; exit 1; }

claim_count="$(wc -l < "$claims_log" 2>/dev/null || echo 0)"
claim_path="$(head -n 1 "$claims_log" 2>/dev/null || true)"
echo "claims=$claim_count first_path=$claim_path"
[[ "$claim_path" == "/api/internal/audio/jobs/claim" ]] || { echo "FAIL: expected internal-pool claim route, got '$claim_path'"; exit 1; }
[[ "$claim_count" -ge 1 && "$claim_count" -le 20 ]] || { echo "FAIL: implausible claim count $claim_count"; exit 1; }

echo "PASS"
