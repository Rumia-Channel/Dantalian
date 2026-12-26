# Resource testing: bounded memory of the standalone Audio Processor

Reproducible load test that proves (or reproduces violations of) bounded memory
when the standalone `audio_processor` binary converts a long synthetic
audiobook through the internal-pool API and an S3-compatible object store.
Everything runs on loopback with throwaway credentials: no production data,
no real Wasabi bucket, and no non-loopback network access are involved.

> The memory figures quoted in [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §7 and
> [NATIVE_SERVER.md](NATIVE_SERVER.md) §5 (server ≤250 MiB, processor
> 384–512 MiB on 1 core) are **design targets, not measurements**. This test
> produces measurements under stated conditions; record the report together
> with binary version, input, and machine before quoting any number.

---

## What the test does

1. **Synthetic input, streamed.** Writes a stereo 16-bit PCM WAV
   (48 kHz by default) into a temp dir chunk by chunk. One 1-second sine chunk
   is built once with `math`/`array` and repeated, so the test harness itself
   never holds the whole WAV in memory. Default length is 600 s (10 min,
   ≈115 MB decimal); `--duration-seconds 60` is a CI smoke size and
   `--duration-seconds 1800` is a 30-minute audiobook-scale run
   (≈346 MB decimal).
2. **Fake S3.** A `ThreadingHTTPServer` on `127.0.0.1` (ephemeral port)
   serves path-style `/{bucket}/{key}` requests, matching the
   `force_path_style(true)` client in `src/bin/audio_processor.rs`:
   `HEAD` returns `Content-Length`/`Content-Type`/`Accept-Ranges`/`ETag` for
   `head_object`, `GET` streams the WAV (with `Range` support) for
   `get_object`, and `PUT` streams the encoded output to a temp file (plain
   `Content-Length` and chunked bodies) for `put_object` built from
   `ByteStream::from_path`. SigV4 headers are accepted and ignored — the
   server is loopback-only and the credentials are throwaway.
3. **Fake internal API.** A second loopback server implements the
   internal-pool routes the processor selects when
   `DANTALIAN_PROCESSOR_TOKEN` is set and `DANTALIAN_AUDIO_JOB_ID` is unset:
   `POST /api/internal/audio/jobs/claim` returns one job
   (`AudioJobClaim` with a 32-hex id, `audio/loadtest.wav` →
   `audio/encoded/opus/loadtest.opus`, codec/bitrate from the CLI) and `204`
   afterwards; `renew` returns the claim (`409` with `--simulate-lease-lost`);
   `complete` returns the completed job with `output_size_bytes` from the
   uploaded object; `fail` returns the failed job. The legacy
   `/api/audio/jobs/*` alias is accepted too. Bearer auth is checked;
   a wrong token gets `401`.
4. **Real processor.** Launches `target/release/audio_processor` (falling
   back to `target/debug`, or `--binary`) with `CONCURRENCY=1`, poll interval
   1 s, small `MIN_FREE_BYTES` (64 MiB), input/temp caps of at least 3 GiB / 4 GiB,
   and loopback `WASABI_*` endpoint/bucket/credentials. Or runs an OCI image
   (below). The smaller `MIN_FREE_BYTES` is a test override; the processor
   still runs the same production preflight (`concurrency × MAX_TEMP_BYTES +
   MIN_FREE_BYTES`), so the harness checks and requires that free space before
   generating its WAV. Do not use these test values in deployment.
5. **Sampling.** While the job runs it samples peak RSS every
   `--sample-interval-seconds` (default 0.1 s): `/proc/<pid>/status` `VmRSS`
   plus child processes and `VmHWM` in direct mode; engine `stats` in
   container mode. It also tracks average CPU (direct mode), whether the
   health file appeared, wall/encode time, output size, and whether the
   processor left `dantalian-audio-*` workspaces behind.
6. **Verdict.** Prints a JSON report and exits `0` only if the job completed,
   output is non-empty, health was observed, workspaces were cleaned up,
   and peak RSS stayed within `--max-rss-mb` (default 512).

Codec: `--codec opus` (default) or `--codec aac`; `--bitrate-kbps` defaults
to 192. AAC needs the `native` feature build (the default for the binary).

---

## Prerequisites

- Linux (host mode reads `/proc`; a full run on the current Windows
  development host is **unverified** — only syntax checks were run there).
  macOS can run the flow but RSS sampling has no `/proc`, so the gate needs
  `--no-rss-gate` there.
- Python 3.8+ standard library only (no pip installs).
- Either a built binary:

  ```sh
  cargo build --release --features native --bin audio_processor
  ```

  or an OCI image containing `audio_processor` (see
  [OCI_CONTAINERS.md](OCI_CONTAINERS.md)).
- Free disk: the real preflight (default `MAX_TEMP_BYTES=4 GiB` +
  `MIN_FREE_BYTES`; the harness uses a 64 MiB headroom) plus the harness's
  synthetic input/output copies and margin (see sizing below). Large synthetic
  inputs (512 MiB and above) need a disk-backed temp area with several GiB
  free (≈4.6–7 GiB+ depending on size); a tmpfs is neither required nor
  recommended.

## Run it

Host (direct binary) mode — CI-friendly smoke, then the standard run:

```sh
python3 scripts/load_test_audio_processor.py --duration-seconds 60
python3 scripts/load_test_audio_processor.py --duration-seconds 600 --max-rss-mb 512
bash scripts/load_test_audio_processor.sh --duration-seconds 600
```

Long audiobook-scale run (30 min of audio):

```sh
python3 scripts/load_test_audio_processor.py --duration-seconds 1800 --max-rss-mb 512 --report loadtest-1800.json
```

Rootless Podman / Docker with hard limits — the loopback mocks are reached
with `--network host` (Linux), and the processor temp dir is a bind-mounted
host directory (the disk-backed equivalent of the generic sample's named
`/work` volume, so the health file and cleanup remain observable):

```sh
podman build -f container/Dockerfile -t dantalian-audio-processor:loadtest .
python3 scripts/load_test_audio_processor.py --podman-image dantalian-audio-processor:loadtest --memory-mb 512 --cpus 1 --duration-seconds 600
```

Without host networking, pass e.g. `--container-network bridge`: the script
then points the processor at `host-gateway`/`host.docker.internal`
(`--add-host ...:host-gateway`) instead of `127.0.0.1`. Rootless Podman and
Docker Desktop differ here; host networking on Linux is the tested shape.
If the container exceeds `--memory-mb` it is OOM-killed, the job never
completes, and the report fails — that is the reproduction signal.

Useful flags: `--binary PATH`, `--timeout-seconds` (default
`max(300, 1.5×duration+300)`), `--once` (processor exits itself when the
queue drains; default is resident mode stopped with SIGTERM after
completion), `--keep-temp`, `--work-dir`, `--report out.json|out.md`,
`--lease-seconds 90` (brings the minimum 30 s heartbeat/renew cadence
within reach of short runs), `--no-rss-gate` (skip the RSS gate, e.g. when
sampling is unavailable).

## Memory and CPU targets (design targets, not results)

| Component | Target | Conditions |
| --- | --- | --- |
| Dantalian server | RSS ≤ 250 MiB | normal operation |
| Audio Processor | RSS 384–512 MiB | 1 core, concurrency 1 |

`--max-rss-mb` (default 512) is a **test gate you choose**, not a claimed
universal measurement. Tighten it (e.g. 384) to check the lower target, or
loosen it while debugging. No measured values are recorded in this repo by
this change; attach the JSON report, binary version/commit, input duration,
codec/bitrate, concurrency, and sampling method to any number you publish.

## Disk sizing

The processor workspace is **disk-backed** (generic sample: named volume
`/work`, `DANTALIAN_PROCESSOR_TMP_DIR=/work`), not tmpfs/memory-backed, so
large inputs do not consume RAM. The downloaded input and the encoded
output sit side by side in the workspace; `MAX_TEMP_BYTES` (default
4 GiB) caps their **combined** size per job, not the whole disk.

Production preflight (before a job starts, the processor requires):

```text
free space ≥ effective_concurrency × MAX_TEMP_BYTES + MIN_FREE_BYTES
```

With defaults (concurrency 1, 4 GiB, 512 MiB) that is **4.5 GiB
(4608 MiB) free**; provision the volume with margin (≥5 GiB recommended).
For concurrency `N`: `N × 4 GiB + 512 MiB`. A 3 GiB input
(`MAX_INPUT_BYTES` default) fits the 4 GiB combined cap only when the
encoded output is at most ~1 GiB; for larger outputs raise
`MAX_TEMP_BYTES` and size the volume to match. The test harness overrides
`MIN_FREE_BYTES`/caps (above), so keep its own needs separate:

- Input: `duration × sample_rate × 2 channels × 2 bytes`
  (600 s @ 48 kHz ≈ 115 MB; 1800 s ≈ 346 MB).
- Output: `bitrate_kbps × 1000 / 8 × duration`
  (192 kbps × 600 s ≈ 14 MB).
- Plus harness copies (its input copy and the uploaded output copy) and
  workdir overhead.

Rule of thumb for the harness: keep at least **MAX_TEMP_BYTES +
MIN_FREE_BYTES + synthetic input + output + 25%** free on the temp
filesystem. The harness now enforces this before generating input (it exits
2 with a setup error otherwise). For real deployments use the preflight
formula above; disk pressure is a retryable failure with 300 s backoff and
processor-side claim pausing, bounded by the server's max 3 attempts
(AUDIO_PROCESSOR.md §1/§4.1; implementation and unit tests landed with the
Quadlet temporary-area change).

### Synthetic input sizes (48 kHz stereo 16-bit WAV = 192,000 bytes/s)

| Target size | `--duration-seconds` | Notes |
| --- | --- | --- |
| ~100 MiB | 546 | 546 × 192,000 ≈ 104.8 MB |
| >512 MiB | 2802 or 2803 | 2802 s ≈ 512.8 MiB; 2803 s crosses 513 MiB |
| ~1 GiB | 5592 | 5592 × 192,000 ≈ 1.00 GiB |
| near 3 GiB (input cap) | 16777 | ≈ the default `MAX_INPUT_BYTES` ceiling; only fits when encoded output stays under the remaining ~1 GiB of the 4 GiB combined cap |

Actual large runs (512 MiB and above, let alone near 3 GiB) were **not
executed** in the current development environment; the duration math
above is arithmetic, not a measured result. Record binary version,
conditions, and the JSON report before quoting any outcome.

## Interpreting the report

| Field | Meaning |
| --- | --- |
| `pass` / `reasons` | Overall verdict and every failed check. |
| `peak_rss_mb` | Highest sampled RSS (process + children, or container memory). Sampling at 0.1 s can miss sub-interval spikes. |
| `peak_hwm_mb` | Kernel-reported peak (`VmHWM`, direct mode only). |
| `avg_cpu_percent` | Mean CPU over the run (direct mode; >100% would mean multi-core use). |
| `encode_seconds` / `elapsed_seconds` | Claim→complete time vs. total wall time. |
| `output_bytes` | Bytes received by the fake S3 `PUT`; must be > 0. |
| `health_file_seen` | The processor heartbeat file appeared during the run. |
| `workspace_cleanup_ok` | No `dantalian-audio-*` dirs remain in the processor temp dir. |
| `processor_log_tail` | Last bytes of processor stderr/stdout for diagnosis. |

Exit codes: `0` pass, `1` test failure, `2` setup error (missing binary,
engine, or disk), `130` interrupted. Temp dirs are removed unless
`--keep-temp`; mocks and the processor/container are always stopped.

## Limits

- The sine input is low-complexity: it exercises streaming decode/encode and
  memory behaviour, but real speech/music (and FLAC/AAC inputs) can cost
  more CPU. Duration, not content realism, is what bounds the memory claim.
- RSS is sampled, not traced; container `stats` is coarser still. Prefer
  `VmHWM`/cgroup `memory.peak` corroboration for publication-grade numbers.
- Renew is only exercised when encoding outlives the heartbeat interval
  (30 s minimum; use `--lease-seconds 90` on short runs).
- Fake S3 ignores SigV4 and multipart; it covers exactly the
  `head_object`/`get_object`/`put_object` calls the processor makes.
- Full runs are Linux-only in practice. On the Windows development host
  only `python -m py_compile` / `bash -n` syntax validation was performed;
  treat a Windows end-to-end run as unverified until someone records one.
- Large-input runs (≥512 MiB synthetic WAV, and the 4.5 GiB preflight
  sizing) have not been executed in this environment; they are documented
  procedures, not measured results.

## Related

- [AUDIO_PROCESSOR.md](AUDIO_PROCESSOR.md) §7 — memory targets and manual checks
- [NATIVE_SERVER.md](NATIVE_SERVER.md) §5 — resource settings
- `scripts/test_audio_processor_shutdown.sh` — health/signal/sweep smoke test
