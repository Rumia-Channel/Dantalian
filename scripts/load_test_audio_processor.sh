#!/usr/bin/env bash
# Wrapper for the bounded-memory audio_processor load test.
# Builds the release binary when missing (unless SKIP_BUILD=1 or image mode),
# picks python3/python, and forwards all arguments to the Python script.
#
# Usage examples:
#   bash scripts/load_test_audio_processor.sh --duration-seconds 60
#   bash scripts/load_test_audio_processor.sh --duration-seconds 1800 --max-rss-mb 512
#   bash scripts/load_test_audio_processor.sh --podman-image dantalian-audio-processor:test --memory-mb 512 --cpus 1
# Environment overrides: AUDIO_PROCESSOR_BIN, SKIP_BUILD=1, PYTHON_BIN
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script="$repo_root/scripts/load_test_audio_processor.py"

py_bin="${PYTHON_BIN:-}"
if [[ -z "$py_bin" ]]; then
  if command -v python3 >/dev/null 2>&1; then py_bin=python3;
  elif command -v python >/dev/null 2>&1; then py_bin=python;
  else echo "loadtest: python3 not found" >&2; exit 2; fi
fi

image_mode=0
for arg in "$@"; do
  case "$arg" in --podman-image*) image_mode=1 ;; esac
done

bin="${AUDIO_PROCESSOR_BIN:-}"
if [[ "$image_mode" -eq 0 ]]; then
  if [[ -z "$bin" ]]; then
    if [[ -x "$repo_root/target/release/audio_processor" ]]; then
      bin="$repo_root/target/release/audio_processor"
    elif [[ -x "$repo_root/target/debug/audio_processor" ]]; then
      bin="$repo_root/target/debug/audio_processor"
    fi
  fi
  if [[ -z "$bin" || ! -x "$bin" ]]; then
    if [[ "${SKIP_BUILD:-0}" == "1" ]]; then
      echo "loadtest: binary missing and SKIP_BUILD=1; build it first:" >&2
      echo "  cargo build --release --features native --bin audio_processor" >&2
      exit 2
    fi
    echo "loadtest: building audio_processor (release)..." >&2
    (cd "$repo_root" && cargo build --release --features native --bin audio_processor)
    bin="$repo_root/target/release/audio_processor"
  fi
  exec "$py_bin" "$script" --binary "$bin" "$@"
else
  exec "$py_bin" "$script" "$@"
fi
