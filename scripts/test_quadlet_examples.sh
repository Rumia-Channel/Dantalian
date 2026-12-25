#!/usr/bin/env bash
# Validate the generic Dantalian Quadlet examples.
#
# Default / --static:
#   Runs scripts/check_quadlet_examples.py (pure Python, no Podman required).
#
# --generator-dryrun (or --all):
#   Additionally runs the installed Podman Quadlet generator in dry-run mode
#   against ONLY this repository's example directory (QUADLET_UNIT_DIRS), which
#   does not modify the user's systemd units. If the generator is not installed
#   (e.g. a minimal CI runner), this optional check is reported as skipped.
#
# Live rootless Podman/systemd checks (requiring operator-provided images,
# secrets, and a disposable Linux user session) are intentionally not automated
# here; see deploy/examples/quadlet/README.md and docs/OCI_CONTAINERS.md.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mode="${1:---static}"

cd "$root"
python3 scripts/check_quadlet_examples.py

if [[ "$mode" != "--generator-dryrun" && "$mode" != "--all" && "$mode" != "--static" ]]; then
  echo "usage: $0 [--static|--generator-dryrun|--all]" >&2
  exit 2
fi

if [[ "$mode" == "--generator-dryrun" || "$mode" == "--all" ]]; then
  generator=""
  for candidate in \
    /usr/lib/systemd/system-generators/podman-system-generator \
    /usr/libexec/podman/quadlet; do
    if [[ -x "$candidate" ]]; then
      generator="$candidate"
      break
    fi
  done
  if [[ -z "$generator" ]]; then
    echo "SKIP: Podman Quadlet generator not installed; static validation already passed."
    exit 0
  fi
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "Running Quadlet generator dry-run with $generator ..."
  if [[ "$generator" == */podman-system-generator ]]; then
    if ! QUADLET_UNIT_DIRS="$root/deploy/examples/quadlet" \
      "$generator" --user --dryrun >"$tmp/stdout" 2>"$tmp/stderr"; then
      echo "FAIL: Quadlet generator dry-run failed:"
      cat "$tmp/stdout" "$tmp/stderr" >&2
      exit 1
    fi
  else
    if ! XDG_CONFIG_HOME="$tmp/xdg" "$generator" -dryrun -user >"$tmp/stdout" 2>"$tmp/stderr"; then
      echo "FAIL: legacy quadlet -dryrun failed:"
      cat "$tmp/stdout" "$tmp/stderr" >&2
      exit 1
    fi
  fi
  if grep -Eiq "(^|[^a-z])(error|fatal)([^a-z]|$)" "$tmp/stderr"; then
    echo "FAIL: Quadlet generator reported errors:"
    cat "$tmp/stderr" >&2
    exit 1
  fi
  echo "Quadlet generator dry-run completed without errors."
fi
