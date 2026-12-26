#!/usr/bin/env python3
# Reproducible bounded-memory load test for the standalone audio_processor.
#
# Generates a long synthetic WAV chunk-by-chunk (never held whole in memory),
# serves it from a fake path-style S3 server on loopback, hands the job out
# through a fake internal-pool API on loopback, runs the real audio_processor
# binary (or an OCI image under memory/CPU limits), samples RSS/CPU while it
# works, then prints a JSON verdict. Python standard library only; no
# production data, credentials, or non-loopback network access.
#
# See docs/RESOURCE_TESTING.md for usage, sizing, and interpretation.
import argparse
import array
import hashlib
import json
import math
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import wave
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
JOB_ID = '0123456789abcdef0123456789abcdef'
LEASE_TOKEN = 'lease-token-1'
BUCKET = 'loadtest-bucket'
INPUT_KEY = 'audio/loadtest.wav'
OUTPUT_KEY_OPUS = 'audio/encoded/opus/loadtest.opus'
OUTPUT_KEY_AAC = 'audio/encoded/aac/loadtest.aac'
GIB = 1024 * 1024 * 1024
CHUNK = 256 * 1024


class SetupError(Exception):
    pass


def iso_z(moment):
    return moment.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


# ---------------------------------------------------------------------------
# Shared state for the two loopback mock servers
# ---------------------------------------------------------------------------

class LoadTestState:
    def __init__(self, token, codec, input_path, output_path, simulate_lease_lost=False):
        self.token = token
        self.codec = codec
        self.input_path = Path(input_path)
        self.output_path = Path(output_path)
        self.input_key = INPUT_KEY
        self.output_key = OUTPUT_KEY_OPUS if codec == 'opus' else OUTPUT_KEY_AAC
        self.simulate_lease_lost = simulate_lease_lost
        self.lock = threading.Lock()
        self.claimed = False
        self.claim_count = 0
        self.renew_count = 0
        self.processor_id = 'loadtest'
        self.lease_seconds = 900
        self.put_bytes = 0
        self.put_done = False
        self.complete_body = None
        self.fail_body = None
        self.completed_at = None
        self.completed = threading.Event()
        self.failed = threading.Event()

    def make_job(self, status='running', output_size=None, error_summary=None):
        now = datetime.now(timezone.utc)
        finished = iso_z(now) if status in ('completed', 'failed') else None
        return {
            'id': JOB_ID,
            'status': status,
            'input_object_key': self.input_key,
            'output_object_key': self.output_key,
            'codec': self.codec,
            'bitrate_kbps': self.bitrate_kbps,
            'idempotency_key': None,
            'attempt_count': 1,
            'lease_until': iso_z(now + timedelta(seconds=self.lease_seconds)),
            'started_at': iso_z(now),
            'finished_at': finished,
            'next_attempt_at': None,
            'processor_id': self.processor_id,
            'provider_job_id': None,
            'output_size_bytes': output_size,
            'error_summary': error_summary,
            'created_at': iso_z(now),
            'updated_at': iso_z(now),
        }

    def make_claim(self):
        return {'job': self.make_job('running'), 'lease_token': LEASE_TOKEN}


# ---------------------------------------------------------------------------
# HTTP body helpers (Content-Length and chunked, streaming where it matters)
# ---------------------------------------------------------------------------

def iter_chunked(rfile):
    while True:
        line = rfile.readline(65536)
        if not line:
            return
        try:
            size = int(line.split(b';')[0].strip(), 16)
        except ValueError:
            return
        if size == 0:
            while True:
                trailer = rfile.readline(65536)
                if trailer in (b'', b'\r\n', b'\n'):
                    return
        remaining = size
        while remaining > 0:
            chunk = rfile.read(min(CHUNK, remaining))
            if not chunk:
                return
            yield chunk
            remaining -= len(chunk)
        rfile.readline(65536)


def read_body(handler, limit=16 * 1024 * 1024):
    data = bytearray()
    if 'chunked' in (handler.headers.get('Transfer-Encoding') or '').lower():
        for chunk in iter_chunked(handler.rfile):
            data += chunk
            if len(data) > limit:
                break
        return bytes(data)
    remaining = int(handler.headers.get('Content-Length') or 0)
    while remaining > 0:
        chunk = handler.rfile.read(min(CHUNK, remaining, limit + 1 - len(data)))
        if not chunk:
            break
        data += chunk
        remaining -= len(chunk)
    return bytes(data)


def stream_body_to_file(handler, destination):
    total = 0
    digest = hashlib.sha256()
    with open(destination, 'wb') as out:
        if 'chunked' in (handler.headers.get('Transfer-Encoding') or '').lower():
            chunks = iter_chunked(handler.rfile)
        else:
            remaining = int(handler.headers.get('Content-Length') or 0)
            if remaining > 0:
                def length_chunks():
                    left = remaining
                    while left > 0:
                        piece = handler.rfile.read(min(CHUNK, left))
                        if not piece:
                            return
                        yield piece
                        left -= len(piece)
                chunks = length_chunks()
            else:
                def eof_chunks():
                    while True:
                        piece = handler.rfile.read(CHUNK)
                        if not piece:
                            return
                        yield piece
                chunks = eof_chunks()
                handler.close_connection = True
        for chunk in chunks:
            out.write(chunk)
            digest.update(chunk)
            total += len(chunk)
    return total, digest.hexdigest()


def parse_range(value, size):
    if not value or not value.startswith('bytes=') or size <= 0:
        return None
    spec = value[6:].split(',')[0].strip()
    try:
        if spec.startswith('-'):
            suffix = int(spec[1:])
            if suffix <= 0:
                return None
            return (max(0, size - suffix), size - 1)
        start_text, _, end_text = spec.partition('-')
        start = int(start_text)
        end = int(end_text) if end_text else size - 1
    except ValueError:
        return None
    if start >= size or end < start:
        return None
    return (start, min(end, size - 1))


# ---------------------------------------------------------------------------
# Fake S3 (path-style, matching force_path_style(true) in audio_processor.rs;
# calls used there: head_object, get_object, put_object)
# ---------------------------------------------------------------------------

def make_s3_handler(state):
    class S3Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        server_version = 'DantalianFakeS3/1.0'

        def log_message(self, fmt, *args):
            return

        def _parse_key(self):
            parsed = urllib.parse.urlparse(self.path)
            parts = [p for p in urllib.parse.unquote(parsed.path).split('/') if p]
            if len(parts) < 2:
                return None, None
            return parts[0], '/'.join(parts[1:])

        def _resolve(self, key):
            if key == state.input_key and state.input_path.is_file():
                return state.input_path, 'audio/wav'
            if key == state.output_key and state.put_done and state.output_path.is_file():
                ctype = 'audio/ogg' if state.codec == 'opus' else 'audio/aac'
                return state.output_path, ctype
            return None, None

        def _plain(self, status, body):
            self.send_response(status)
            self.send_header('Content-Type', 'text/plain')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('x-amz-request-id', 'loadtest')
            self.end_headers()
            if self.command != 'HEAD' and body:
                self.wfile.write(body)

        def _head_or_get(self, head_only):
            bucket, key = self._parse_key()
            if bucket != BUCKET:
                self._plain(404, b'NoSuchBucket')
                return
            path, ctype = self._resolve(key)
            if path is None:
                self._plain(404, b'NoSuchKey')
                return
            size = path.stat().st_size
            etag = '"%x"' % size
            start, end = 0, size - 1
            status = 200
            if not head_only:
                found = parse_range(self.headers.get('Range'), size)
                if found is not None:
                    start, end = found
                    status = 206
            length = end - start + 1 if size else 0
            self.send_response(status)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(length))
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('ETag', etag)
            self.send_header('x-amz-request-id', 'loadtest')
            if status == 206:
                self.send_header('Content-Range', 'bytes %d-%d/%d' % (start, end, size))
            self.end_headers()
            if head_only or length == 0:
                return
            with open(path, 'rb') as src:
                src.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = src.read(min(CHUNK, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)

        def do_HEAD(self):
            self._head_or_get(True)

        def do_GET(self):
            self._head_or_get(False)

        def do_PUT(self):
            bucket, key = self._parse_key()
            if bucket != BUCKET or key != state.output_key:
                self._plain(404, b'NotFound')
                return
            total, digest = stream_body_to_file(self, state.output_path)
            with state.lock:
                state.put_bytes = total
                state.put_done = True
            self.send_response(200)
            self.send_header('ETag', '"%s"' % digest[:32])
            self.send_header('Content-Length', '0')
            self.send_header('x-amz-request-id', 'loadtest')
            self.end_headers()

        def do_DELETE(self):
            bucket, key = self._parse_key()
            if bucket != BUCKET:
                self._plain(404, b'NoSuchBucket')
                return
            with state.lock:
                if key == state.output_key:
                    state.put_done = False
                    state.put_bytes = 0
            if key == state.output_key:
                try:
                    state.output_path.unlink()
                except FileNotFoundError:
                    pass
            self.send_response(204)
            self.send_header('Content-Length', '0')
            self.send_header('x-amz-request-id', 'loadtest')
            self.end_headers()

    return S3Handler


# ---------------------------------------------------------------------------
# Fake internal API (internal-pool routes; legacy pool alias also accepted)
# ---------------------------------------------------------------------------

def make_api_handler(state):
    class ApiHandler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        server_version = 'DantalianFakeApi/1.0'

        def log_message(self, fmt, *args):
            return

        def _json(self, status, obj):
            body = json.dumps(obj).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _empty(self, status):
            self.send_response(status)
            self.send_header('Content-Length', '0')
            self.end_headers()

        def do_POST(self):
            if self.headers.get('Authorization') != 'Bearer ' + state.token:
                self._json(401, {'error': 'unauthorized'})
                return
            parsed = urllib.parse.urlparse(self.path)
            parts = [p for p in parsed.path.split('/') if p]
            op = parts[-1] if parts else ''
            known = ('claim', 'renew', 'complete', 'fail')
            if op not in known or 'audio' not in parts or 'jobs' not in parts:
                self._json(404, {'error': 'not found'})
                return
            raw = read_body(self)
            try:
                payload = json.loads(raw.decode('utf-8')) if raw else {}
            except (ValueError, UnicodeDecodeError):
                payload = {}
            if op == 'claim':
                with state.lock:
                    state.claim_count += 1
                    if state.claimed:
                        already = True
                    else:
                        already = False
                        state.claimed = True
                        pid = payload.get('processor_id')
                        if isinstance(pid, str) and pid:
                            state.processor_id = pid
                        lease = payload.get('lease_seconds')
                        if isinstance(lease, int) and lease > 0:
                            state.lease_seconds = lease
                if already:
                    self._empty(204)
                else:
                    self._json(200, state.make_claim())
                return
            if op == 'renew':
                with state.lock:
                    state.renew_count += 1
                if state.simulate_lease_lost:
                    self._json(409, {'error': 'lease lost'})
                else:
                    self._json(200, state.make_claim())
                return
            if op == 'complete':
                with state.lock:
                    state.complete_body = payload
                    size = state.put_bytes
                    if not size and state.output_path.is_file():
                        size = state.output_path.stat().st_size
                    state.completed_at = time.monotonic()
                state.completed.set()
                self._json(200, state.make_job('completed', output_size=size))
                return
            if op == 'fail':
                failure = payload.get('failure') if isinstance(payload, dict) else None
                summary = None
                if isinstance(failure, dict):
                    summary = failure.get('error_summary')
                with state.lock:
                    state.fail_body = payload
                state.failed.set()
                self._json(200, state.make_job('failed', error_summary=summary))
                return

        def do_GET(self):
            self._json(404, {'error': 'not found'})

    return ApiHandler


def start_server(handler):
    server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05})
    thread.daemon = True
    thread.start()
    return server, server.server_address[1]


# ---------------------------------------------------------------------------
# Synthetic WAV generation (one 1-second chunk built once, then repeated)
# ---------------------------------------------------------------------------

def generate_wav(path, duration_seconds, sample_rate):
    path.parent.mkdir(parents=True, exist_ok=True)
    samples = array.array('h')
    omega = 2.0 * math.pi * 440.0 / float(sample_rate)
    for index in range(sample_rate):
        value = int(12000 * math.sin(omega * index))
        quieter = int(6000 * math.sin(omega * index))
        samples.append(value)
        samples.append(quieter)
    if sys.byteorder == 'big':
        samples.byteswap()
    chunk = samples.tobytes()
    del samples
    remaining = int(duration_seconds)
    with wave.open(str(path), 'wb') as writer:
        writer.setnchannels(2)
        writer.setsampwidth(2)
        writer.setframerate(sample_rate)
        while remaining > 0:
            writer.writeframes(chunk)
            remaining -= 1
    return path.stat().st_size


# ---------------------------------------------------------------------------
# RSS / CPU sampling (Linux /proc; container stats via the engine CLI)
# ---------------------------------------------------------------------------

def read_status_kb(pid, field):
    try:
        with open('/proc/%d/status' % pid, 'r', encoding='utf-8') as fh:
            for line in fh:
                if line.startswith(field + ':'):
                    parts = line.split()
                    return int(parts[1]) if len(parts) >= 2 else None
    except (OSError, ValueError, IndexError):
        return None
    return None


def child_pids(pid):
    found = []
    try:
        task_root = Path('/proc/%d/task' % pid)
        for task in task_root.iterdir():
            try:
                text = (task / 'children').read_text(encoding='utf-8')
                found.extend(int(piece) for piece in text.split())
            except (OSError, ValueError):
                continue
    except OSError:
        return []
    return found


def total_rss_kb(pid):
    own = read_status_kb(pid, 'VmRSS')
    if own is None:
        return None
    total = own
    for child in child_pids(pid):
        value = read_status_kb(child, 'VmRSS')
        if value:
            total += value
    return total


def cpu_ticks(pid):
    try:
        with open('/proc/%d/stat' % pid, 'r', encoding='utf-8') as fh:
            text = fh.read()
        rest = text[text.rindex(')') + 2:].split()
        return int(rest[11]) + int(rest[12])
    except (OSError, ValueError, IndexError):
        return None


def parse_memory_token(token):
    token = token.strip()
    units = [('GiB', 1024 ** 3), ('MiB', 1024 ** 2), ('KiB', 1024), ('GB', 1000 ** 3),
             ('MB', 1000 ** 2), ('KB', 1000), ('B', 1)]
    for suffix, multiplier in units:
        if token.endswith(suffix):
            try:
                return float(token[:-len(suffix)]) * multiplier
            except ValueError:
                return None
    return None


def container_memory_bytes(engine, name):
    try:
        done = subprocess.run([engine, 'stats', '--no-stream', '--format', 'json', name],
                              capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0 or not done.stdout.strip():
        return None
    candidates = [done.stdout.strip()] + done.stdout.strip().splitlines()
    for candidate in candidates:
        try:
            parsed = json.loads(candidate)
        except ValueError:
            continue
        entries = parsed if isinstance(parsed, list) else [parsed]
        for entry in entries:
            if isinstance(entry, dict) and entry.get('MemUsage'):
                first = str(entry['MemUsage']).split('/')[0]
                value = parse_memory_token(first)
                if value is not None:
                    return value
    return None


def container_exit_code(engine, name, fallback):
    try:
        done = subprocess.run([engine, 'inspect', '--format', '{{.State.ExitCode}}', name],
                              capture_output=True, text=True, timeout=10)
        if done.returncode == 0:
            return int(done.stdout.strip())
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    return fallback


# ---------------------------------------------------------------------------
# Process lifecycle helpers
# ---------------------------------------------------------------------------

def terminate_direct(proc, grace_seconds=15):
    if proc.poll() is not None:
        return proc.returncode
    try:
        if os.name == 'posix':
            os.killpg(proc.pid, signal.SIGTERM)
        else:
            proc.terminate()
    except (ProcessLookupError, PermissionError, OSError):
        try:
            proc.terminate()
        except OSError:
            pass
    try:
        return proc.wait(timeout=grace_seconds)
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            return proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            return proc.poll()


def terminate_container(engine, name, proc, grace_seconds=15):
    exit_code = proc.poll()
    if exit_code is None:
        try:
            subprocess.run([engine, 'stop', '-t', str(int(grace_seconds)), name],
                           capture_output=True, text=True, timeout=grace_seconds + 15)
        except (OSError, subprocess.SubprocessError):
            pass
        try:
            exit_code = proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            try:
                subprocess.run([engine, 'rm', '-f', name], capture_output=True, timeout=15)
            except (OSError, subprocess.SubprocessError):
                pass
            exit_code = proc.poll()
    inspected = container_exit_code(engine, name, exit_code)
    try:
        subprocess.run([engine, 'rm', '-f', name], capture_output=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        pass
    return inspected


def resolve_binary(explicit):
    if explicit:
        return Path(explicit).expanduser().resolve()
    exe = '.exe' if os.name == 'nt' else ''
    for profile in ('release', 'debug'):
        candidate = REPO_ROOT / 'target' / profile / ('audio_processor' + exe)
        if candidate.is_file():
            return candidate.resolve()
    return None


def detect_engine(requested):
    if requested != 'auto':
        path = shutil.which(requested)
        if path is None:
            raise SetupError('container engine not found: ' + requested)
        return path
    for name in ('podman', 'docker'):
        path = shutil.which(name)
        if path is not None:
            return path
    raise SetupError('neither podman nor docker found on PATH')


def build_processor_env(args, api_port, s3_port, proc_tmp, input_size, endpoint_host):
    env = dict(os.environ)
    for key in list(env):
        if key.startswith('DANTALIAN_') or key.startswith('WASABI_') or key.startswith('S3_'):
            del env[key]
    output_estimate = int(args.bitrate_kbps) * 1000 // 8 * int(args.duration_seconds)
    env.update({
        'DANTALIAN_INTERNAL_API_URL': 'http://%s:%d' % (endpoint_host, api_port),
        'DANTALIAN_PROCESSOR_TOKEN': args.token,
        'DANTALIAN_PROCESSOR_ID': 'loadtest',
        'DANTALIAN_PROCESSOR_TMP_DIR': str(proc_tmp),
        'DANTALIAN_PROCESSOR_HEALTH_FILE': str(Path(proc_tmp) / 'health'),
        'DANTALIAN_PROCESSOR_CONCURRENCY': '1',
        'DANTALIAN_PROCESSOR_LEASE_SECONDS': str(args.lease_seconds),
        'DANTALIAN_PROCESSOR_MAX_INPUT_BYTES': str(max(3 * GIB, input_size * 2)),
        'DANTALIAN_PROCESSOR_MAX_TEMP_BYTES': str(max(4 * GIB, input_size * 3 + output_estimate)),  # keep in sync with disk precheck below
        'DANTALIAN_PROCESSOR_MIN_FREE_BYTES': str(int(args.min_free_mb) * 1024 * 1024),
        'DANTALIAN_PROCESSOR_POLL_INTERVAL_SECONDS': '1',
        'DANTALIAN_PROCESSOR_POLL_MAX_SECONDS': '2',
        'WASABI_ENDPOINT': 'http://%s:%d' % (endpoint_host, s3_port),
        'WASABI_REGION': 'us-east-1',
        'WASABI_BUCKET': BUCKET,
        'WASABI_ACCESS_KEY_ID': 'loadtest',
        'WASABI_SECRET_ACCESS_KEY': 'loadtest',
        'RUST_LOG': 'warn',
    })
    if args.once:
        env['DANTALIAN_PROCESSOR_ONCE'] = '1'
    return env


# ---------------------------------------------------------------------------
# Main load-test run
# ---------------------------------------------------------------------------

def run_loadtest(args, workdir):
    proc_tmp = workdir / 'proc'
    proc_tmp.mkdir(parents=True, exist_ok=True)
    input_path = workdir / 's3-input.wav'
    output_path = workdir / 's3-output.bin'
    health_host_path = proc_tmp / 'health'
    binary = None
    engine = None
    container_name = None
    if args.podman_image:
        engine = detect_engine(args.container_engine)
    else:
        binary = resolve_binary(args.binary)
        if binary is None or not binary.is_file():
            raise SetupError(
                'audio_processor binary not found; build with: '
                + 'cargo build --release --features native --bin audio_processor '
                + '(or pass --binary / --podman-image)')
        if os.name == 'posix' and not os.access(binary, os.X_OK):
            raise SetupError('audio_processor binary is not executable: ' + str(binary))
    expected_input = int(args.duration_seconds) * int(args.sample_rate) * 4
    output_estimate = int(args.bitrate_kbps) * 1000 // 8 * int(args.duration_seconds)
    # The processor preflights concurrency x MAX_TEMP_BYTES + MIN_FREE_BYTES on
    # its workspace volume. The harness also stages the synthetic input and
    # output artefacts on the same filesystem here, so require headroom for all
    # of them before generating the WAV (otherwise the processor would fail
    # fast with disk pressure and the RSS measurement would be meaningless).
    max_temp_for_run = max(4 * GIB, expected_input * 3 + output_estimate)
    needed = max_temp_for_run + int(args.min_free_mb) * 1024 * 1024 + expected_input + output_estimate
    try:
        free = shutil.disk_usage(workdir).free
    except OSError:
        free = None
    if free is not None and free < needed:
        raise SetupError(
            'insufficient free disk for load test (processor preflight needs MAX_TEMP_BYTES + MIN_FREE_BYTES on the workspace filesystem, '
            + 'plus synthetic input/output here): need about %d bytes, have %d' % (needed, free))
    input_size = generate_wav(input_path, args.duration_seconds, args.sample_rate)
    state = LoadTestState(args.token, args.codec, input_path, output_path,
                          simulate_lease_lost=args.simulate_lease_lost)
    state.bitrate_kbps = int(args.bitrate_kbps)
    api_server = None
    s3_server = None
    proc = None
    log_path = workdir / 'processor.log'
    peak_rss_mb = None
    peak_hwm_mb = None
    samples = 0
    health_seen = False
    first_ticks = None
    last_ticks = None
    clock_ticks = 100
    try:
        clock_ticks = os.sysconf('SC_CLK_TCK')
    except (ValueError, OSError):
        clock_ticks = 100
    try:
        api_server, api_port = start_server(make_api_handler(state))
        s3_server, s3_port = start_server(make_s3_handler(state))
        container_mode = bool(args.podman_image)
        endpoint_host = '127.0.0.1'
        container_proc_tmp = str(proc_tmp)
        if container_mode:
            container_proc_tmp = '/dantalian-loadtest-tmp'
            if args.container_network != 'host':
                if Path(engine).name.startswith('podman'):
                    endpoint_host = 'host-gateway'
                else:
                    endpoint_host = 'host.docker.internal'
        env = build_processor_env(args, api_port, s3_port, container_proc_tmp,
                                  input_size, endpoint_host)
        log_fh = open(log_path, 'wb')
        launched_at = time.monotonic()
        try:
            if container_mode:
                container_name = 'dantalian-loadtest-%d' % os.getpid()
                cmd = [engine, 'run', '--rm', '--name', container_name,
                       '--memory', '%dm' % int(args.memory_mb),
                       '--cpus', str(args.cpus),
                       '--network', args.container_network]
                if args.container_network != 'host':
                    if Path(engine).name.startswith('podman'):
                        cmd += ['--add-host', 'host-gateway:host-gateway']
                    else:
                        cmd += ['--add-host', 'host.docker.internal:host-gateway']
                cmd += ['--volume', '%s:%s' % (proc_tmp, container_proc_tmp)]
                for key in sorted(env):
                    cmd += ['-e', '%s=%s' % (key, env[key])]
                cmd += [args.podman_image]
                proc = subprocess.Popen(cmd, stdout=log_fh, stderr=subprocess.STDOUT,
                                        env=dict(os.environ))
            else:
                proc = subprocess.Popen([str(binary)], stdout=log_fh,
                                        stderr=subprocess.STDOUT, env=env,
                                        start_new_session=(os.name == 'posix'))
        finally:
            log_fh.close()
        timeout = args.timeout_seconds
        if timeout is None:
            timeout = max(300, int(args.duration_seconds * 1.5) + 300)
        deadline = launched_at + float(timeout)

        def sample():
            nonlocal peak_rss_mb, peak_hwm_mb, samples, health_seen, first_ticks, last_ticks
            if health_host_path.exists():
                health_seen = True
            rss_mb = None
            hwm_mb = None
            if container_mode:
                value = container_memory_bytes(engine, container_name)
                if value is not None:
                    rss_mb = value / (1024 * 1024)
            else:
                total_kb = total_rss_kb(proc.pid)
                if total_kb is not None:
                    rss_mb = total_kb / 1024.0
                hwm_kb = read_status_kb(proc.pid, 'VmHWM')
                if hwm_kb is not None:
                    hwm_mb = hwm_kb / 1024.0
                tick_value = cpu_ticks(proc.pid)
                if tick_value is not None:
                    if first_ticks is None:
                        first_ticks = tick_value
                    last_ticks = tick_value
            if rss_mb is not None:
                samples += 1
                peak_rss_mb = rss_mb if peak_rss_mb is None else max(peak_rss_mb, rss_mb)
            if hwm_mb is not None:
                peak_hwm_mb = hwm_mb if peak_hwm_mb is None else max(peak_hwm_mb, hwm_mb)

        while time.monotonic() < deadline:
            sample()
            if state.completed.is_set() or state.failed.is_set():
                break
            if proc.poll() is not None:
                break
            time.sleep(max(0.01, float(args.sample_interval_seconds)))
        sample()
        ended_at = time.monotonic()
        encode_elapsed = None
        if state.completed_at is not None:
            encode_elapsed = state.completed_at - launched_at
        timed_out = not (state.completed.is_set() or state.failed.is_set())
        if container_mode:
            exit_code = terminate_container(engine, container_name, proc)
        else:
            exit_code = terminate_direct(proc)
        try:
            log_tail = log_path.read_text(encoding='utf-8', errors='replace')[-3000:]
        except OSError:
            log_tail = ''
    finally:
        if proc is not None and proc.poll() is None:
            try:
                if container_mode:
                    terminate_container(engine, container_name, proc)
                else:
                    terminate_direct(proc)
            except Exception:
                pass
        for server in (api_server, s3_server):
            if server is not None:
                try:
                    server.shutdown()
                    server.server_close()
                except Exception:
                    pass
    output_size = state.put_bytes
    if not output_size and output_path.is_file():
        output_size = output_path.stat().st_size
    leftovers = []
    try:
        leftovers = sorted(entry.name for entry in proc_tmp.iterdir()
                           if entry.name.startswith('dantalian-audio-'))
    except OSError:
        leftovers = []
    cleanup_ok = not leftovers
    cpu_percent = None
    if first_ticks is not None and last_ticks is not None:
        span = ended_at - launched_at
        if span > 0:
            cpu_percent = round((last_ticks - first_ticks) / clock_ticks / span * 100.0, 1)
    reasons = []
    if state.failed.is_set():
        detail = ''
        if isinstance(state.fail_body, dict):
            failure = state.fail_body.get('failure') or {}
            if isinstance(failure, dict):
                detail = str(failure.get('error_summary') or '')
        reasons.append('processor reported job failure' + (': ' + detail if detail else ''))
    elif not state.completed.is_set():
        reasons.append('processor did not report completion before the deadline')
    if state.completed.is_set() and output_size <= 0:
        reasons.append('encoded output is empty')
    if not args.no_rss_gate:
        if peak_rss_mb is None:
            reasons.append('peak RSS was not measured (needs Linux /proc or container stats; use --no-rss-gate to skip)')
        elif peak_rss_mb > float(args.max_rss_mb):
            reasons.append('peak RSS %.1f MiB exceeds gate %.1f MiB' % (peak_rss_mb, args.max_rss_mb))
    if not health_seen:
        reasons.append('health file was never observed during the run')
    if not cleanup_ok:
        reasons.append('leftover processor workspaces: ' + ', '.join(leftovers))
    if state.completed.is_set() and exit_code not in (0, None):
        reasons.append('processor exit code %s after successful completion' % exit_code)
    report = {
        'pass': not reasons,
        'reasons': reasons,
        'mode': 'container' if args.podman_image else 'direct',
        'binary': str(binary) if binary else None,
        'image': args.podman_image or None,
        'memory_limit_mb': int(args.memory_mb) if args.podman_image else None,
        'cpus': str(args.cpus) if args.podman_image else None,
        'duration_seconds': int(args.duration_seconds),
        'sample_rate': int(args.sample_rate),
        'codec': args.codec,
        'bitrate_kbps': int(args.bitrate_kbps),
        'input_bytes': input_size,
        'output_bytes': int(output_size),
        'elapsed_seconds': round(ended_at - launched_at, 2),
        'encode_seconds': round(encode_elapsed, 2) if encode_elapsed is not None else None,
        'peak_rss_mb': round(peak_rss_mb, 2) if peak_rss_mb is not None else None,
        'peak_hwm_mb': round(peak_hwm_mb, 2) if peak_hwm_mb is not None else None,
        'max_rss_mb_gate': float(args.max_rss_mb),
        'rss_gate_enforced': not args.no_rss_gate,
        'avg_cpu_percent': cpu_percent,
        'samples': samples,
        'processor_exit_code': exit_code,
        'timed_out': bool(timed_out),
        'health_file_seen': bool(health_seen),
        'workspace_cleanup_ok': bool(cleanup_ok),
        'claim_count': state.claim_count,
        'renew_count': state.renew_count,
        'work_dir': str(workdir),
        'processor_log_tail': log_tail,
    }
    return report, (0 if report['pass'] else 1)


def write_report(report, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.suffix.lower() == '.md':
        lines = ['# Audio Processor load-test report', '',
                 '| Field | Value |', '| --- | --- |',
                 '| pass | %s |' % report['pass']]
        for key in ('mode', 'duration_seconds', 'codec', 'input_bytes', 'output_bytes',
                    'elapsed_seconds', 'peak_rss_mb', 'max_rss_mb_gate', 'processor_exit_code',
                    'health_file_seen', 'workspace_cleanup_ok'):
            lines.append('| %s | %s |' % (key, report.get(key)))
        lines.append('')
        for reason in report.get('reasons', []):
            lines.append('- FAIL: ' + reason)
        destination.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    else:
        destination.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')


def build_parser():
    parser = argparse.ArgumentParser(
        description='Bounded-memory load test for the standalone audio_processor (loopback mocks only)')
    parser.add_argument('--duration-seconds', type=int, default=600,
                        help='synthetic WAV length in seconds (default 600; use 60 for smoke, 1800 for a long audiobook)')
    parser.add_argument('--sample-rate', type=int, default=48000)
    parser.add_argument('--codec', choices=('opus', 'aac'), default='opus')
    parser.add_argument('--bitrate-kbps', type=int, default=192)
    parser.add_argument('--binary', default=None,
                        help='path to audio_processor (default: target/release, then target/debug)')
    parser.add_argument('--podman-image', default=None,
                        help='run the processor from this OCI image instead of a host binary')
    parser.add_argument('--container-engine', choices=('auto', 'podman', 'docker'), default='auto')
    parser.add_argument('--container-network', default='host',
                        help='container network mode (default host; see docs/RESOURCE_TESTING.md)')
    parser.add_argument('--memory-mb', type=int, default=512,
                        help='container memory limit in MiB (image mode)')
    parser.add_argument('--cpus', default='1', help='container CPU limit (image mode)')
    parser.add_argument('--max-rss-mb', type=float, default=512,
                        help='peak RSS gate in MiB; exceeding it fails the test')
    parser.add_argument('--no-rss-gate', action='store_true',
                        help='do not fail when peak RSS is unmeasured or over the gate')
    parser.add_argument('--timeout-seconds', type=float, default=None,
                        help='overall deadline (default: max(300, 1.5x duration + 300))')
    parser.add_argument('--sample-interval-seconds', type=float, default=0.1)
    parser.add_argument('--min-free-mb', type=int, default=64,
                        help='DANTALIAN_PROCESSOR_MIN_FREE_BYTES for the test (default 64 MiB)')
    parser.add_argument('--lease-seconds', type=int, default=900,
                        help='requested lease; 90 makes the mock renew path reachable sooner')
    parser.add_argument('--token', default='loadtest-token')
    parser.add_argument('--once', action='store_true',
                        help='set DANTALIAN_PROCESSOR_ONCE=1 (processor exits itself when drained)')
    parser.add_argument('--simulate-lease-lost', action='store_true',
                        help='mock API answers renew with 409')
    parser.add_argument('--work-dir', default=None,
                        help='working directory (default: fresh temp dir, removed afterwards)')
    parser.add_argument('--keep-temp', action='store_true',
                        help='keep the working directory after the run')
    parser.add_argument('--report', default=None,
                        help='also write the report to this path (.md writes Markdown, else JSON)')
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.duration_seconds <= 0 or args.sample_rate <= 0:
        parser.error('--duration-seconds and --sample-rate must be positive')
    if args.podman_image and args.binary:
        parser.error('--binary and --podman-image are mutually exclusive')
    existed_before = bool(args.work_dir) and Path(args.work_dir).exists()
    if args.work_dir:
        workdir = Path(args.work_dir).expanduser().resolve()
        workdir.mkdir(parents=True, exist_ok=True)
        owned = not existed_before
    else:
        workdir = Path(tempfile.mkdtemp(prefix='dantalian-loadtest-')).resolve()
        owned = True
    report = None
    code = 1
    try:
        report, code = run_loadtest(args, workdir)
    except SetupError as exc:
        report = {'pass': False, 'reasons': [str(exc)], 'work_dir': str(workdir)}
        code = 2
        print('loadtest: setup error: ' + str(exc), file=sys.stderr)
    except KeyboardInterrupt:
        report = {'pass': False, 'reasons': ['interrupted by user'], 'work_dir': str(workdir)}
        code = 130
    report_path = None
    if args.report:
        report_path = Path(args.report).expanduser().resolve()
        will_clean = owned and not args.keep_temp
        try:
            inside = report_path.is_relative_to(workdir)
        except AttributeError:
            inside = str(report_path).startswith(str(workdir) + os.sep)
        if will_clean and inside:
            relocated = (Path.cwd() / report_path.name).resolve()
            print('loadtest: report inside work dir; writing to ' + str(relocated), file=sys.stderr)
            report_path = relocated
    if report_path is not None:
        try:
            write_report(report, report_path)
        except OSError as exc:
            print('loadtest: could not write report: ' + str(exc), file=sys.stderr)
            if code == 0:
                code = 1
    print(json.dumps(report, indent=2))
    if owned and not args.keep_temp:
        shutil.rmtree(workdir, ignore_errors=True)
    return code


if __name__ == '__main__':
    sys.exit(main())
