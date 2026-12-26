#!/usr/bin/env bash
# Smoke test for the Dantalian OCI images (server + audio processor).
#
# Usage:
#   DANTALIAN_IMAGE=dantalian:smoke PROCESSOR_IMAGE=dantalian-audio-processor:smoke \
#     bash scripts/smoke_oci.sh
#
# Environment:
#   CONTAINER_ENGINE   docker | podman (default: auto-detect docker, then podman)
#   DANTALIAN_IMAGE    server image   (default: dantalian:smoke)
#   PROCESSOR_IMAGE    processor image (default: dantalian-audio-processor:smoke)
#   SMOKE_API_TOKEN    bearer token for the local-profile server (default: generated)
#   SMOKE_PORT         host loopback port for the server (default: 13000)
#   SMOKE_TIMEOUT      seconds to wait for /healthz (default: 60)
#   SMOKE_ONLY         all (default) | server | processor: run only the
#                      selected image's checks (CI smoke split jobs).
#
# The server is exercised with DANTALIAN_PROFILE=local and a throwaway token on
# a throwaway volume: no Wasabi/S3 and no production secrets are involved.
# The processor is checked via its `audio_processor --healthcheck` CLI. A full
# ONCE-mode job smoke needs a mock internal API + object store and is out of
# scope here (see docs); set SMOKE_PROCESSOR_ONCE_URL to additionally run the
# processor once against a caller-provided API base URL -- it is expected to
# fail cleanly (non-zero, no hang) when the mock is not actually implemented.
set -euo pipefail

DANTALIAN_IMAGE="${DANTALIAN_IMAGE:-dantalian:smoke}"
PROCESSOR_IMAGE="${PROCESSOR_IMAGE:-dantalian-audio-processor:smoke}"
SMOKE_PORT="${SMOKE_PORT:-13000}"
SMOKE_TIMEOUT="${SMOKE_TIMEOUT:-60}"
SMOKE_API_TOKEN="${SMOKE_API_TOKEN:-dantalian-smoke-token-$(date +%s)-$$}"
BASE_URL="http://127.0.0.1:${SMOKE_PORT}"

ENGINE="${CONTAINER_ENGINE:-}"
if [ -z "$ENGINE" ]; then
  if command -v docker >/dev/null 2>&1; then ENGINE=docker;
  elif command -v podman >/dev/null 2>&1; then ENGINE=podman;
  else echo "smoke: neither docker nor podman found" >&2; exit 1; fi
fi
command -v curl >/dev/null 2>&1 || { echo "smoke: curl is required on the host" >&2; exit 1; }

RUN_ID="dantalian-smoke-$$"
VOLUME_NAME="${RUN_ID}-data"
WORK_VOLUME_NAME="${RUN_ID}-audio-tmp"
SMOKE_ONLY="${SMOKE_ONLY:-all}"
case "$SMOKE_ONLY" in
  server|processor|all) ;;
  *) echo "smoke: SMOKE_ONLY must be server, processor or all (got: $SMOKE_ONLY)" >&2; exit 2 ;;
esac

cleanup() {
  "$ENGINE" rm -f "$RUN_ID" "${RUN_ID}-proc-health" >/dev/null 2>&1 || true
  "$ENGINE" volume rm -f "$VOLUME_NAME" "$WORK_VOLUME_NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() { echo "smoke: FAIL: $*" >&2; exit 1; }
pass() { echo "smoke: ok: $*"; }

http_status() { # url [auth-header]
  if [ "$#" -ge 2 ]; then
    curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $2" "$1" || true
  else
    curl -s -o /dev/null -w '%{http_code}' "$1" || true
  fi
}

echo "smoke: engine=$ENGINE server=$DANTALIAN_IMAGE processor=$PROCESSOR_IMAGE"

# --- Image filesystem contract: non-root uid/gid 10001 owns writable dirs ---
if [ "$SMOKE_ONLY" != "processor" ]; then
"$ENGINE" run --rm --entrypoint /bin/sh "$DANTALIAN_IMAGE" -c '
  test "$(id -u):$(id -g)" = "10001:10001" &&
  for d in /data /cache /config; do
    test -d "$d" && test -r "$d" && test -w "$d" &&
      test "$(stat -c "%u:%g" "$d")" = "10001:10001" || exit 1
  done
' || fail "server image must run as 10001 and own writable /data /cache /config"
pass "server image: uid/gid 10001 owns /data /cache /config"
fi

if [ "$SMOKE_ONLY" != "server" ]; then

"$ENGINE" run --rm --entrypoint /bin/sh "$PROCESSOR_IMAGE" -c '
  test "$(id -u):$(id -g)" = "10001:10001" &&
  test -d /work && test -r /work && test -w /work &&
  test "$(stat -c "%u:%g" /work)" = "10001:10001" &&
  test -d /tmp && test -w /tmp &&
  touch /work/.smoke-write && test -f /work/.smoke-write && rm /work/.smoke-write
' || fail "processor image must run as 10001 and own writable /work (plus writable /tmp)"
pass "processor image: uid/gid 10001 owns writable /work"

# A fresh named volume mounted at /work must inherit image-dir ownership; this
# does not rely on chmod 777 or a recursive host chown.
"$ENGINE" volume create "$WORK_VOLUME_NAME" >/dev/null
"$ENGINE" run --rm -v "$WORK_VOLUME_NAME:/work" --entrypoint /bin/sh "$PROCESSOR_IMAGE" -c '
  test "$(stat -c "%u:%g" /work)" = "10001:10001" &&
  touch /work/.smoke-volume-write && test -f /work/.smoke-volume-write && rm /work/.smoke-volume-write
' || fail "fresh named volume at /work is not writable/owned by 10001"
pass "processor image: fresh named /work volume owned/writable by 10001"

# --- Audio processor: --healthcheck CLI (no API/object-store required) ---
# With no running instance the health file is absent, so the CLI must exit 1
# (not crash with 126/127 or hang).
set +e
"$ENGINE" run --rm "$PROCESSOR_IMAGE" --healthcheck >/dev/null 2>&1
health_rc=$?
set -e
if [ "$health_rc" -eq 1 ]; then
  pass "audio_processor --healthcheck reports absent health file (exit 1)"
else
  fail "audio_processor --healthcheck without running instance exited $health_rc (expected 1)"
fi
# Positive path: a running instance touches the health file; the CLI must see it.
"$ENGINE" run -d --name "${RUN_ID}-proc-health" --entrypoint /bin/sh \
  "$PROCESSOR_IMAGE" -c 'touch "$DANTALIAN_PROCESSOR_HEALTH_FILE"; sleep 60' >/dev/null
sleep 1
if "$ENGINE" exec "${RUN_ID}-proc-health" /usr/local/bin/audio_processor --healthcheck >/dev/null 2>&1; then
  pass "audio_processor --healthcheck accepts a fresh health file"
else
  fail "audio_processor --healthcheck rejected a fresh health file"
fi
"$ENGINE" rm -f "${RUN_ID}-proc-health" >/dev/null 2>&1 || true
fi

if [ "$SMOKE_ONLY" != "processor" ]; then

# --- Server: local profile + throwaway token on a throwaway volume ---
"$ENGINE" volume create "$VOLUME_NAME" >/dev/null
"$ENGINE" run -d --name "$RUN_ID" \
  -e DANTALIAN_PROFILE=local \
  -e DANTALIAN_STORAGE_BACKEND=local \
  -e DATA_DIR=/data \
  -e BIND_ADDR=0.0.0.0 \
  -e PORT=3000 \
  -e DANTALIAN_API_TOKEN="$SMOKE_API_TOKEN" \
  -v "$VOLUME_NAME:/data" \
  -p "127.0.0.1:${SMOKE_PORT}:3000" \
  "$DANTALIAN_IMAGE" >/dev/null

deadline=$(( $(date +%s) + SMOKE_TIMEOUT ))
until [ "$(http_status "${BASE_URL}/healthz")" = "200" ]; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "smoke: server logs (last 100 lines):" >&2
    "$ENGINE" logs --tail 100 "$RUN_ID" >&2 || true
    fail "server did not answer /healthz within ${SMOKE_TIMEOUT}s"
  fi
  sleep 2
done
pass "/healthz -> 200"

[ "$(http_status "${BASE_URL}/readyz")" = "200" ] || fail "/readyz did not return 200"
pass "/readyz -> 200"

version_body="$(curl -fsS "${BASE_URL}/version" || true)"
[ -n "$version_body" ] || fail "/version returned an empty body"
echo "smoke: /version -> $version_body"

anon_status="$(http_status "${BASE_URL}/api/system/status")"
case "$anon_status" in
  401|403) pass "/api/system/status without token -> $anon_status" ;;
  *) fail "/api/system/status without token -> $anon_status (expected 401/403)" ;;
esac

auth_status="$(http_status "${BASE_URL}/api/system/status" "$SMOKE_API_TOKEN")"
[ "$auth_status" = "200" ] || fail "/api/system/status with token -> $auth_status (expected 200)"
pass "/api/system/status with bearer token -> 200"
fi

# --- Optional: processor ONCE against a caller-provided API ---
if [ "$SMOKE_ONLY" != "server" ] && [ -n "${SMOKE_PROCESSOR_ONCE_URL:-}" ]; then
  set +e
  timeout 30 "$ENGINE" run --rm \
    -e DANTALIAN_INTERNAL_API_URL="$SMOKE_PROCESSOR_ONCE_URL" \
    -e DANTALIAN_PROCESSOR_TOKEN="$SMOKE_API_TOKEN" \
    -e DANTALIAN_PROCESSOR_ONCE=1 \
    "$PROCESSOR_IMAGE" >/dev/null 2>&1
  rc=$?
  set -e
  echo "smoke: processor ONCE-mode run against mock API exited $rc (informational only)"
fi

echo "smoke: PASS"
