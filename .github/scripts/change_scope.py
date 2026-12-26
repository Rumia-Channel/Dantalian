#!/usr/bin/env python3
'''GitHub Actions change classifier for build.yml and oci.yml.

Purpose
-------
Given a GitHub event and a changed-file list (or a git range in a
checkout), classify the change conservatively and emit boolean
outputs for workflow job conditions. Unknown paths and build
manifests classify as full. This module never fails classification
because of an unknown path; a non-zero exit is reserved for bad
command-line usage (for example a missing --files-file).

CLI contract
------------
  python3 .github/scripts/change_scope.py --repo . \
      --event-name push --ref refs/heads/develop \
      --before <sha> --after <sha> \
      [--base-sha X --head-sha Y] [--files-file FILE] \
      [--github-output FILE] [--json]

Range selection
---------------
* push: diff before..after as endpoints (the whole multi-commit
  range). Empty or all-zero before/after (first push) forces full.
  A ref starting with refs/tags/v forces full. A failed git diff
  forces full.
* pull_request: diff base-sha..head-sha (falling back to
  --before/--after when base/head are not supplied).
* workflow_dispatch, schedule and every other or unknown event:
  full, with no git diff attempted.
* --files-file bypasses git only: it supplies newline-delimited,
  repo-relative paths with forward slashes. Event-level forced-full
  rules still apply (unknown event, refs/tags/v* push, and an
  explicitly supplied all-zero range endpoint). Merely omitting a
  range combined with --files-file is not forced full, so test
  harnesses can classify a file list directly.
* An empty changed-file set (empty diff or empty files file)
  forces full. Empty is treated as unknown, hence conservatively.

Outputs
-------
Boolean outputs are written as key=true or key=false lines, in the
fixed OUTPUT_KEYS order, to --github-output or to $GITHUB_OUTPUT
when the flag is absent. Human summary goes to stdout, or to
stderr when --json is given; with --json the stdout payload is a
single machine-parseable JSON object (outputs plus files, reasons,
event_name and ref). Exit status is 0 on success.

Core and category outputs
.........................
full            Any forced-full reason, any root build manifest,
                any .github/** path, or any unknown path. When
                full is true every category below is also true.
docs_only       Non-empty change where every file is documentation
                (README.md, AGENTS.md, docs/** text/image only)
                and full is false.
samples_only    Non-empty change where every file is documentation
                or a Quadlet sample/validator and at least one
                sample file is present, and full is false. Pure
                documentation is docs_only, not samples_only, so
                quadlet validation is not run for docs-only diffs.
deploy_relevant Any code-affecting change. True when full is true
                or any of bibi/frontend/native/worker/processor/
                rust_common/docker is true. Documentation and
                Quadlet samples alone are not deploy relevant.
deploy_ref      Ref is refs/heads/develop, refs/heads/master, a
                refs/tags/v* ref (bare develop/master/v* forms are
                also accepted), and the event is not pull_request.
                The event name is otherwise ignored here: workflows
                MUST additionally gate deploy and publish jobs on
                github.event_name == push (existing publish jobs
                gate on event != pull_request, so a manual
                workflow_dispatch on a deploy ref may publish).
bibi            Bibi host reader inputs: bibi.lock.json,
                scripts/bibi/**, scripts/import_bibi.mjs,
                scripts/install_ci_fonts.mjs, scripts/epub-cache/**.
                Always implies frontend.
quadlet         Any deploy/** sample or the quadlet validator
                scripts (scripts/check_quadlet_examples.py,
                scripts/test_quadlet_examples.sh).
frontend        static/**, package.json, package-lock.json,
                scripts/build_audio_preprocessor.mjs, plus every
                bibi input above.
native          Native-gated Rust: src/main.rs, src/bin/** except
                audio_processor.rs, src/adapters/**, src/api/**,
                src/db/**, src/external/**, the native-only modules
                listed in NATIVE_EXACT_FILES and root tests/*.rs.
                src/bin/audio_processor.rs is processor-only (the
                native test suite compiles/tests it, so run_build_native
                and run_oci_verify_rust include processor, but the
                server image does not compile that binary).
worker          worker/src/**, worker/tests/**, worker/migrations/**,
                worker/ci/**, worker/public/**,
                worker/build_assets.mjs, worker/Cargo.toml,
                worker/Cargo.lock, worker/wrangler*.toml, root
                wrangler*.toml, and container/controller.ts.
                worker/Cargo.* is worker-only: it does not touch
                the root package, whose manifests are full instead.
processor       src/bin/audio_processor.rs, and container/** except
                container/controller.ts (which is worker). Processor
                changes do not set native/server-image categories;
                run_build_native and run_oci_verify_rust still include
                processor because the native test suite compiles/tests
                the audio_processor binary. Server smoke/publish are
                driven by native/server-relevant categories only.
rust_common     Shared Rust linked by native, worker and the
                processor: src/lib.rs, src/audio_codec.rs,
                src/audio_preprocessor.rs, other src/audio_*.rs,
                src/ports/**, src/application/**, src/domain/**,
                src/dlsite*, src/narou*, src/ndl*, src/open_library*,
                src/amazon* and src/server_config.rs. As a category
                it is distinct from native/worker/processor; job
                outputs below expand it to every affected job.
docker          Dockerfile or .dockerignore at the root or in
                container/. A root Dockerfile/.dockerignore is
                also a full trigger; container/Dockerfile is
                processor-triggered instead.

Unlisted paths are full. That includes other scripts/** helpers,
tools/**, tsconfig.container.json, generated worker/build/** or
worker/target/** paths, non-text files under docs/**, and any
unrecognised src/** file (native-only versus shared is not
guessed). Root Cargo.toml, Cargo.lock, build.rs and its inputs
(about.toml, about.hbs, LICENSE, NOTICE,
MODULE_LICENSE_FRAUNHOFER) are full triggers, as is .github/**.

Job convenience outputs
.......................
Let D mean deploy_ref and deploy_relevant are both true. On D the
existing build.yml deploy needs every artifact producer, so all
five run_build_* outputs are forced true on D even for a
worker-only or frontend-only change. OCI publish stays granular
on D: a worker-only deploy does not republish either OCI image.
When full is true every category is true, so every base formula
below fires; publish/deploy still require D (and the workflow
push gate described under deploy_ref).

run_build_bibi            full or bibi or frontend or worker or
                          processor or native or rust_common.
                          Any application code: consumers download
                          the Bibi artifact, so producer skipping
                          must not strand them. OCI-only consumers
                          that do not need Bibi use their own gate.
run_build_native          full or native or processor or
                          rust_common, or D. Frontend-only and
                          bibi-only changes do not need it on PRs.
run_build_audio           full or processor or rust_common, or D.
                          Native-only, worker-only and frontend-only
                          PRs skip the audio release binary.
run_build_worker          full or worker or frontend or
                          rust_common, or D. Bibi implies frontend.
run_build_processor_image full or processor or rust_common or
                          docker, or D.
run_deploy                D. Workflows must also require push.
run_quadlet               quadlet or samples_only or full. Pure
                          docs_only runs docs checks, not quadlet.
run_docs_checks           docs_only or samples_only or full.
run_oci_verify_frontend   full or frontend or quadlet. Bibi
                          implies frontend; samples run here too
                          because the current verify job validates
                          Quadlet examples statically.
run_oci_verify_rust       full or native or processor or
                          rust_common.
run_oci_smoke_server      full or frontend or native or
                          rust_common. Processor-only container
                          changes do not rebuild the server image.
run_oci_smoke_processor   full or processor or rust_common.
run_oci_publish_server    D and (full or frontend or native or
                          rust_common).
run_oci_publish_processor D and (full or processor or
                          rust_common).

On a non-deploy PR or feature push the base formulas apply
unchanged, so for example a native-only PR has run_build_audio
false and a processor-only PR has processor true, run_build_native
and run_oci_verify_rust true, run_oci_smoke_server/publish_server
false and both publish outputs false on a PR.
Docs-only and samples-only changes on a deploy ref have
deploy_relevant false, so no build, deploy or publish job runs;
only run_docs_checks (docs) or run_quadlet plus
run_oci_verify_frontend (samples) fire.
'''

import argparse
import fnmatch
import json
import os
import subprocess
import sys
from pathlib import Path

NL = chr(10)
NUL = chr(0)
BACKSLASH = chr(92)

CATEGORY_KEYS = (
    'bibi', 'quadlet', 'frontend', 'native', 'worker', 'processor',
    'rust_common', 'docker',
)

OUTPUT_KEYS = (
    'full', 'docs_only', 'samples_only', 'deploy_relevant', 'deploy_ref',
    'bibi', 'quadlet', 'frontend', 'native', 'worker', 'processor',
    'rust_common', 'docker',
    'run_build_bibi', 'run_build_native', 'run_build_audio',
    'run_build_worker', 'run_build_processor_image', 'run_deploy',
    'run_quadlet', 'run_docs_checks',
    'run_oci_verify_frontend', 'run_oci_verify_rust',
    'run_oci_smoke_server', 'run_oci_smoke_processor',
    'run_oci_publish_server', 'run_oci_publish_processor',
)

FULL_ROOT_FILES = frozenset({
    'Cargo.toml', 'Cargo.lock', 'build.rs', 'about.toml', 'about.hbs',
    'LICENSE', 'NOTICE', 'MODULE_LICENSE_FRAUNHOFER',
    'Dockerfile', '.dockerignore',
})

DOC_ROOT_FILES = frozenset({'README.md', 'AGENTS.md'})
DOC_EXTENSIONS = frozenset({
    '.md', '.markdown', '.txt', '.rst', '.adoc', '.png', '.jpg',
    '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico', '.avif',
})

SAMPLE_FILES = frozenset({
    'scripts/check_quadlet_examples.py',
    'scripts/test_quadlet_examples.sh',
})

BIBI_FILES = frozenset({
    'bibi.lock.json', 'scripts/import_bibi.mjs',
    'scripts/install_ci_fonts.mjs',
})
BIBI_PREFIXES = ('scripts/bibi/', 'scripts/epub-cache/')

FRONTEND_FILES = frozenset({
    'package.json', 'package-lock.json',
    'scripts/build_audio_preprocessor.mjs',
})

NATIVE_EXACT_FILES = frozenset({
    'src/main.rs', 'src/auth.rs', 'src/backup.rs', 'src/epub.rs',
    'src/http_security.rs', 'src/media_sync.rs',
    'src/migration_reverse.rs', 'src/server_tasks.rs',
    'src/db_models.rs', 'src/audio_encoding.rs',
})
NATIVE_PREFIXES = ('src/adapters/', 'src/api/', 'src/db/', 'src/external/')

COMMON_EXACT_FILES = frozenset({
    'src/lib.rs', 'src/audio_codec.rs', 'src/audio_preprocessor.rs',
    'src/server_config.rs',
})
COMMON_PREFIXES = (
    'src/ports/', 'src/application/', 'src/domain/', 'src/dlsite/',
    'src/open_library/', 'src/amazon/',
)
COMMON_STEMS = frozenset({'dlsite', 'open_library', 'amazon'})

WORKER_EXACT_FILES = frozenset({
    'worker/build_assets.mjs', 'worker/Cargo.toml', 'worker/Cargo.lock',
})
WORKER_PREFIXES = (
    'worker/src/', 'worker/tests/', 'worker/migrations/', 'worker/ci/',
    'worker/public/',
)


def _is_zero_sha(value):
    text = (value or '').strip()
    return bool(text) and set(text) == {'0'}


def _is_missing(value):
    return not (value or '').strip()


def _normalize_path(raw):
    path = (raw or '').strip().replace(BACKSLASH, '/')
    while path.startswith('./'):
        path = path[2:]
    return path.lstrip('/')


def _is_wrangler_toml(path):
    base = path.rsplit('/', 1)[-1]
    if not fnmatch.fnmatchcase(base, 'wrangler*.toml'):
        return False
    return '/' not in path or path.startswith('worker/')


def _is_docker_path(path):
    base = path.rsplit('/', 1)[-1]
    return base == '.dockerignore' or base == 'Dockerfile' or base.startswith('Dockerfile.')


def _common_stem(path):
    if not path.startswith('src/'):
        return False
    first = path[4:].split('/', 1)[0]
    stem = first[:-3] if first.endswith('.rs') else first
    return stem.startswith('ndl') or stem.startswith('narou') or stem in COMMON_STEMS


def classify_one(path):
    # Returns (category set, full trigger). Categories are the output
    # category names plus the internal doc and sample markers.
    if not path or path.startswith('/') or '..' in path.split('/'):
        return set(), True
    if path.startswith('.github/') or path == '.github':
        return set(), True
    if path in FULL_ROOT_FILES:
        cats = {'docker'} if _is_docker_path(path) else set()
        return cats, True
    if path in BIBI_FILES:
        return {'bibi', 'frontend'}, False
    if path.startswith(BIBI_PREFIXES):
        return {'bibi', 'frontend'}, False
    if path.startswith('deploy/') or path in SAMPLE_FILES:
        return {'sample', 'quadlet'}, False
    if path in DOC_ROOT_FILES:
        return {'doc'}, False
    if path.startswith('docs/'):
        suffix = Path(path).suffix.lower()
        if suffix in DOC_EXTENSIONS:
            return {'doc'}, False
        return set(), True
    if path == 'container/controller.ts':
        return {'worker'}, False
    if path.startswith('container/'):
        cats = {'processor'}
        if _is_docker_path(path):
            cats.add('docker')
        return cats, False
    if path.startswith('static/vendor/bibi/'):
        return {'bibi', 'frontend'}, False
    if path.startswith('static/') or path in FRONTEND_FILES:
        return {'frontend'}, False
    if path in WORKER_EXACT_FILES or path.startswith(WORKER_PREFIXES):
        return {'worker'}, False
    if _is_wrangler_toml(path):
        return {'worker'}, False
    if path == 'src/bin/audio_processor.rs':
        return {'processor'}, False
    if path in NATIVE_EXACT_FILES or path.startswith(NATIVE_PREFIXES):
        return {'native'}, False
    if path.startswith('src/bin/'):
        return {'native'}, False
    if path.startswith('tests/') and path.endswith('.rs') and path.count('/') == 1:
        return {'native'}, False
    if path in COMMON_EXACT_FILES or path.startswith(COMMON_PREFIXES):
        return {'rust_common'}, False
    if _common_stem(path):
        return {'rust_common'}, False
    if path.startswith('src/audio_') and path.endswith('.rs') and path.count('/') == 1:
        return {'rust_common'}, False
    return set(), True


def classify_files(files):
    normalized = []
    seen = set()
    for raw in files or []:
        path = _normalize_path(raw)
        if path and path not in seen:
            seen.add(path)
            normalized.append(path)
    union = set()
    full_trigger = False
    full_paths = []
    all_doc = bool(normalized)
    all_doc_or_sample = bool(normalized)
    has_sample = False
    for path in normalized:
        cats, trigger = classify_one(path)
        union |= cats
        if trigger:
            full_trigger = True
            full_paths.append(path)
        if not cats <= {'doc'}:
            all_doc = False
        if not cats <= {'doc', 'sample', 'quadlet'}:
            all_doc_or_sample = False
        if 'sample' in cats:
            has_sample = True
    return {
        'files': normalized,
        'categories': union,
        'full_trigger': full_trigger,
        'full_paths': full_paths,
        'docs_only': all_doc and not full_trigger,
        'samples_only': all_doc_or_sample and has_sample and not full_trigger,
    }


def _is_deploy_ref(ref, event_name):
    if (event_name or '') == 'pull_request':
        return False
    value = (ref or '').strip()
    if value in ('develop', 'master') or value.startswith('v') and '/' not in value:
        return True
    return value in ('refs/heads/develop', 'refs/heads/master') or value.startswith('refs/tags/v')


def build_outputs(classification, event_name, ref, forced_full, reasons):
    files = classification['files']
    cats = set(classification['categories'])
    all_reasons = list(reasons or [])
    if classification['full_trigger'] and classification['full_paths']:
        shown = classification['full_paths'][:20]
        all_reasons.append('unknown-or-manifest:' + ','.join(shown))
    full = bool(forced_full or classification['full_trigger'] or not files)
    if not files and 'empty-diff' not in all_reasons:
        all_reasons.append('empty-diff')
    values = {key: False for key in OUTPUT_KEYS}
    if full:
        for key in CATEGORY_KEYS:
            cats.add(key)
    else:
        for key in CATEGORY_KEYS:
            values[key] = key in cats
    if full:
        for key in CATEGORY_KEYS:
            values[key] = True
    values['full'] = full
    values['docs_only'] = bool(classification['docs_only'] and not full)
    values['samples_only'] = bool(classification['samples_only'] and not full)
    deploy_ref = _is_deploy_ref(ref, event_name)
    values['deploy_ref'] = deploy_ref
    values['deploy_relevant'] = bool(full or any(values[key] for key in (
        'bibi', 'frontend', 'native', 'worker', 'processor',
        'rust_common', 'docker')))
    deploy_gate = deploy_ref and values['deploy_relevant']
    values['run_build_bibi'] = bool(full or values['bibi'] or values['frontend'] or values['worker'] or values['processor'] or values['native'] or values['rust_common'] or deploy_gate)
    values['run_build_native'] = bool(full or values['native'] or values['processor'] or values['rust_common'] or deploy_gate)
    values['run_build_audio'] = bool(full or values['processor'] or values['rust_common'] or deploy_gate)
    values['run_build_worker'] = bool(full or values['worker'] or values['frontend'] or values['rust_common'] or deploy_gate)
    values['run_build_processor_image'] = bool(full or values['processor'] or values['rust_common'] or values['docker'] or deploy_gate)
    values['run_deploy'] = bool(deploy_gate)
    values['run_quadlet'] = bool(values['quadlet'] or values['samples_only'] or full)
    values['run_docs_checks'] = bool(values['docs_only'] or values['samples_only'] or full)
    values['run_oci_verify_frontend'] = bool(full or values['frontend'] or values['quadlet'])
    values['run_oci_verify_rust'] = bool(full or values['native'] or values['processor'] or values['rust_common'])
    values['run_oci_smoke_server'] = bool(full or values['frontend'] or values['native'] or values['rust_common'])
    values['run_oci_smoke_processor'] = bool(full or values['processor'] or values['rust_common'])
    values['run_oci_publish_server'] = bool(deploy_gate and (full or values['frontend'] or values['native'] or values['rust_common']))
    values['run_oci_publish_processor'] = bool(deploy_gate and (full or values['processor'] or values['rust_common']))
    ordered = {key: bool(values[key]) for key in OUTPUT_KEYS}
    return ordered, all_reasons


def _read_files_file(path):
    text = Path(path).read_text(encoding='utf-8')
    return [line for line in text.splitlines() if line.strip()]


def _git_diff(repo, base, head):
    try:
        proc = subprocess.run(
            ['git', '-C', str(repo), 'diff', '--name-only', '-z', base, head],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    text = proc.stdout.decode('utf-8', errors='replace')
    return [part for part in text.split(NUL) if part.strip()]


def _event_range(args, event_name):
    if event_name == 'pull_request':
        return args.base_sha or args.before, args.head_sha or args.after
    return args.before or args.base_sha, args.after or args.head_sha


def collect_files(args):
    # Returns (files or None, forced_full, reasons). None means the
    # caller must still classify an empty list as full; reasons say why.
    event_name = args.event_name or ''
    reasons = []
    if args.files_file:
        try:
            files = _read_files_file(args.files_file)
        except OSError as exc:
            raise SystemExit(f'cannot read --files-file: {exc}') from exc
        if event_name not in ('push', 'pull_request'):
            return files, True, reasons + [f'unknown-event:{event_name or "empty"}']
        base, head = _event_range(args, event_name)
        if event_name == 'push' and (args.ref or '').startswith('refs/tags/v'):
            return files, True, reasons + ['tag-push']
        if _is_zero_sha(base) or _is_zero_sha(head):
            return files, True, reasons + ['zero-range-endpoint']
        return files, False, reasons
    if event_name not in ('push', 'pull_request'):
        return [], True, [f'unknown-event:{event_name or "empty"}']
    base, head = _event_range(args, event_name)
    if event_name == 'push' and (args.ref or '').startswith('refs/tags/v'):
        reasons.append('tag-push')
    if _is_zero_sha(base) or _is_zero_sha(head):
        return [], True, reasons + ['zero-range-endpoint']
    if _is_missing(base) or _is_missing(head):
        return [], True, reasons + ['missing-range']
    files = _git_diff(args.repo, base.strip(), head.strip())
    if files is None:
        return [], True, reasons + ['git-diff-failed']
    return files, bool(reasons), reasons


def _bool_text(value):
    return 'true' if value else 'false'


def _human_summary(outputs, payload):
    lines = [
        f"change-scope: event={payload['event_name']} ref={payload['ref']} files={len(payload['files'])} full={_bool_text(outputs['full'])}",
        'outputs:',
    ]
    lines.extend(f'{key}={_bool_text(outputs[key])}' for key in OUTPUT_KEYS)
    if payload['files']:
        lines.append('files:')
        lines.extend('  ' + name for name in payload['files'])
    if payload['reasons']:
        lines.append('reasons: ' + ', '.join(payload['reasons']))
    return NL.join(lines)


def _write_github_output(path, outputs):
    target = Path(path)
    if target.parent and not target.parent.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
    text = NL.join(f'{key}={_bool_text(outputs[key])}' for key in OUTPUT_KEYS) + NL
    with target.open('a', encoding='utf-8', newline=NL) as handle:
        handle.write(text)


def build_parser():
    parser = argparse.ArgumentParser(description='Classify changed files for GitHub Actions job gating.')
    parser.add_argument('--repo', default='.')
    parser.add_argument('--event-name', default=os.environ.get('GITHUB_EVENT_NAME', ''))
    parser.add_argument('--ref', default=os.environ.get('GITHUB_REF', ''))
    parser.add_argument('--before', default='')
    parser.add_argument('--after', default='')
    parser.add_argument('--base-sha', default='')
    parser.add_argument('--head-sha', default='')
    parser.add_argument('--files-file', default='')
    parser.add_argument('--github-output', default='')
    parser.add_argument('--json', action='store_true', dest='json_flag')
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        files, forced_full, reasons = collect_files(args)
    except SystemExit as exc:
        parser.error(str(exc))
        return 2
    classification = classify_files(files)
    outputs, all_reasons = build_outputs(classification, args.event_name, args.ref, forced_full, reasons)
    payload = dict(outputs)
    payload['files'] = classification['files']
    payload['reasons'] = all_reasons
    payload['event_name'] = args.event_name or ''
    payload['ref'] = args.ref or ''
    output_path = args.github_output or os.environ.get('GITHUB_OUTPUT', '')
    if output_path:
        try:
            _write_github_output(output_path, outputs)
        except OSError as exc:
            parser.error(f'cannot write --github-output: {exc}')
            return 2
    summary = _human_summary(outputs, payload)
    if args.json_flag:
        print(summary, file=sys.stderr)
        print(json.dumps(payload, indent=2, sort_keys=False))
    else:
        print(summary)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
