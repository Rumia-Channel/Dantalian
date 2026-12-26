# Structural regression tests for .github/workflows/build.yml and oci.yml.
# Stdlib unittest only (text based; no PyYAML dependency).
# Run with: python scripts/test_ci_workflows.py
import re
import shlex
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / '.github' / 'scripts'))
import change_scope

BUILD = REPO_ROOT / '.github' / 'workflows' / 'build.yml'
OCI = REPO_ROOT / '.github' / 'workflows' / 'oci.yml'

def load(path):
    return path.read_text(encoding='utf-8')

def header_of(text):
    return text.split('\njobs:\n', 1)[0]

def job_blocks(text):
    body = text.split('\njobs:\n', 1)[1]
    matches = list(re.finditer(r'(?m)^  ([a-z][\w-]*):\s*$', body))
    blocks = {}
    order = []
    for index, match in enumerate(matches):
        start = match.start()
        end = matches[index + 1].start() if index + 1 < len(matches) else len(body)
        blocks[match.group(1)] = body[start:end]
        order.append(match.group(1))
    return blocks, order

def needs_of(block):
    match = re.search(r'(?m)^    needs: \[(.*)\]\s*$', block)
    if match:
        return [item.strip() for item in match.group(1).split(',') if item.strip()]
    match = re.search(r'(?m)^    needs: ([\w-]+)\s*$', block)
    return [match.group(1)] if match else []

CI_RESULT_ENVS = {
    'RESULT_CHANGES': 'changes',
    'RESULT_BIBI': 'bibi',
    'RESULT_NATIVE': 'native',
    'RESULT_AUDIO': 'audio',
    'RESULT_WORKER': 'worker',
    'RESULT_PROCESSOR_IMAGE': 'processor-image',
    'RESULT_QUADLET': 'quadlet',
    'RESULT_DOCS': 'docs',
    'RESULT_RELEASE': 'release',
    'RESULT_DEVELOP': 'develop',
    'RESULT_STAGING': 'staging',
    'RESULT_PRODUCTION': 'production',
}
CLOUDFLARE_DEPLOY_JOBS = {'develop', 'staging', 'production'}

def ci_result_script(block):
    step = re.search(r'(?ms)^      - name: Check needed job results\n(.*?)(?=^      - |\Z)', block)
    if step is None:
        raise AssertionError('ci-result result step not found')
    run = re.search(r'(?m)^        run: \|\n((?:          .*\n|\n)*)', step.group(0))
    if run is None:
        raise AssertionError('ci-result run script not found')
    lines = []
    for line in run.group(1).splitlines():
        if not line.strip():
            lines.append('')
        else:
            if not line.startswith('          '):
                break
            lines.append(line[10:])
    return '\n'.join(lines)

class WorkflowBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.build_text = load(BUILD)
        cls.oci_text = load(OCI)
        cls.build, cls.build_order = job_blocks(cls.build_text)
        cls.oci, cls.oci_order = job_blocks(cls.oci_text)

    def assertHeaderClean(self, text, label):
        header = header_of(text)
        self.assertNotIn('paths:', header, label + ' must not use workflow-level paths filters')
        self.assertNotIn('paths-ignore', header, label + ' must not use workflow-level paths-ignore')

    def assertChangesJob(self, blocks, label):
        self.assertIn('changes', blocks, label)
        block = blocks['changes']
        self.assertIn('fetch-depth: 0', block, label + ' changes needs full history for git diff')
        for flag in ('--event-name', '--ref', '--before', '--after', '--base-sha', '--head-sha'):
            self.assertIn(flag, block, label + ' classifier flag ' + flag)
        for key in change_scope.OUTPUT_KEYS:
            self.assertIn(key + ':', block, label + ' missing output mapping for ' + key)

    def assertAggregator(self, blocks, order, name, label):
        self.assertIn('ci-result', blocks, label)
        block = blocks['ci-result']
        self.assertIn('name: ' + name, block, label)
        self.assertIn('if: always()', block, label + ' aggregator must always run')
        expected = set(order) - {'ci-result'}
        self.assertEqual(set(needs_of(block)), expected, label + ' aggregator needs must cover every other job')
        self.assertIn('failure|cancelled', block, label + ' aggregator must fail on failure/cancelled')
        self.assertIn('RESULT_CHANGES', block, label)
        self.assertIn('!= "success"', block, label + ' aggregator must fail when changes job did not succeed')

class BuildWorkflowTest(WorkflowBase):
    def test_triggers_and_concurrency(self):
        header = header_of(self.build_text)
        # Feature pushes run change-scoped validation unless an open PR exists.
        self.assertIn('\n  push:\n', header)
        self.assertNotIn('branches: [develop, master]', header)
        self.assertIn('pull_request:', header)
        self.assertIn("cancel-in-progress: ${{ github.event_name == 'pull_request' }}", header)
        self.assertNotIn("cancel-in-progress: true", header)
        self.assertHeaderClean(self.build_text, 'build.yml')

    def test_feature_push_dedupes_open_pr_and_keeps_deploy_refs(self):
        block = self.build['changes']
        self.assertIn('duplicate_pr_push: ${{ steps.dedupe.outputs.duplicate_pr_push }}', block)
        self.assertIn('gh pr list', block)
        self.assertIn("github.ref != 'refs/heads/develop' && github.ref != 'refs/heads/master'", block)
        for job in ('bibi', 'native', 'audio', 'worker', 'processor-image', 'quadlet', 'docs'):
            self.assertIn("needs.changes.outputs.duplicate_pr_push != 'true'", self.build[job], job)

    def test_job_graph(self):
        self.assertEqual(set(self.build), {'changes','bibi','native','audio','worker','processor-image','quadlet','docs','release','develop','staging','production','ci-result'})
        self.assertChangesJob(self.build, 'build.yml')
        self.assertAggregator(self.build, self.build_order, 'Build CI result', 'build.yml')

    def test_bibi_cache_and_names(self):
        block = self.build['bibi']
        self.assertIn('name: Build verified Bibi reader', block)
        self.assertIn('run_build_bibi', block)
        self.assertIn('bibi-reader-v2-', block)
        for token in ("'bibi.lock.json'", "'scripts/bibi/**'", "'scripts/import_bibi.mjs'", "'scripts/install_ci_fonts.mjs'", "'scripts/epub-cache/**'"):
            self.assertIn(token, block, 'build bibi cache key missing ' + token)
        self.assertIn("steps.bibi-cache.outputs.cache-hit != 'true'", block)

    def test_worker_does_not_need_audio(self):
        block = self.build['worker']
        self.assertEqual(set(needs_of(block)), {'changes', 'bibi'})
        self.assertIn('run_build_worker', block)
        self.assertNotIn('Download audio processor', block)
        self.assertNotIn('docker build --file container/Dockerfile', block)
        self.assertIn('node build_assets.mjs', block)
        self.assertIn('worker-build --release', block)
        self.assertIn("github.event_name == 'push' && (github.ref == 'refs/heads/develop'", block)

    def test_processor_image_job(self):
        block = self.build['processor-image']
        self.assertEqual(set(needs_of(block)), {'changes', 'audio'})
        self.assertIn('run_build_processor_image', block)
        self.assertIn('&download-audio', block)
        self.assertIn('PROCESSOR_SOURCE=prebuilt', block)
        self.assertIn('container/dist', block)
        self.assertEqual(self.build_text.count('*download-audio'), 3)

    def test_deploy_jobs_disabled_but_bodies_preserved(self):
        for job, ref in (('develop', "github.ref == 'refs/heads/develop'"), ('staging', "github.ref == 'refs/heads/master'"), ('production', "startsWith(github.ref, 'refs/tags/v')")):
            block = self.build[job]
            self.assertEqual(set(needs_of(block)), {'changes', 'native', 'worker', 'audio', 'processor-image'}, job)
            self.assertRegex(block, r'(?m)^    if: false\s*$', job + ' must be hard-disabled with if: false')
            self.assertNotRegex(block, r'(?m)^    if: \$', job + ' must not keep an active if expression')
            commented = [line.strip()[2:] for line in block.splitlines() if line.strip().startswith('# if: ${{')]
            self.assertEqual(len(commented), 1, job + ' must keep the original if condition as a comment')
            original = commented[0]
            self.assertIn("if: ${{ !cancelled() && github.event_name == 'push'", original, job)
            self.assertIn(ref, original, job)
            self.assertIn('run_deploy', original, job)
            for producer in ('native', 'worker', 'audio', "needs['processor-image']"):
                self.assertIn(producer + ".result == 'success'", original, job + ' original producer gate ' + producer)
            self.assertIn('VPS + Rootless Podman', block, job + ' must record why it is disabled')
            self.assertNotIn("result != 'failure'", block, job)
            # The deploy body stays in place for future revival.
            for needle in ('worker/build/worker/shim.mjs', 'worker/build/index.js', 'worker/build/index_bg.wasm', 'worker/public/index.html', 'container/dist/audio_processor'):
                self.assertIn(needle, block, job + ' release-file check: ' + needle)
            self.assertIn('*download-audio', block, job)
            self.assertIn('name: worker-release', block, job)
            self.assertIn('npx wrangler deploy --config wrangler.ci.toml', block, job)
            self.assertIn('npx wrangler deploy --config wrangler.audio.ci.toml', block, job)
        self.assertNotIn('Create GitHub release', self.build['production'])
        self.assertNotIn('gh release create', self.build['production'])

    def test_github_release_job_is_independent(self):
        block = self.build['release']
        needs = needs_of(block)
        self.assertEqual(set(needs), {'changes', 'native', 'worker', 'audio', 'processor-image'})
        self.assertNotIn('production', needs, 'release must not wait for the disabled Cloudflare deploy')
        self.assertNotIn('if: false', block)
        self.assertRegex(block, r'(?m)^    if: \$\{\{ !cancelled\(\)')
        self.assertIn("github.event_name == 'push'", block)
        self.assertIn("startsWith(github.ref, 'refs/tags/v')", block)
        self.assertIn('run_deploy', block)
        for producer in ('native', 'worker', 'audio', "needs['processor-image']"):
            self.assertIn(producer + ".result == 'success'", block, 'release producer gate ' + producer)
        self.assertIn('permissions:\n      contents: write', block)
        self.assertIn('fetch-depth: 0', block)
        self.assertIn('name: Verify release tag is based on master', block)
        self.assertIn('git fetch origin master --no-tags', block)
        self.assertIn('git merge-base --is-ancestor "$GITHUB_SHA" origin/master', block)
        self.assertIn('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}', block)
        self.assertIn('gh release create "${{ github.ref_name }}" --generate-notes', block)
        for cloudflare_token in ('CLOUDFLARE_', 'wrangler', '*download-audio', 'worker-release', 'container/dist'):
            self.assertNotIn(cloudflare_token, block, 'release must stay independent of Cloudflare deployment')

    def test_native_and_audio_gates(self):
        self.assertEqual(set(needs_of(self.build['native'])), {'changes', 'bibi'})
        self.assertIn('run_build_native', self.build['native'])
        self.assertIn('run_build_audio', self.build['audio'])
        self.assertIn('cargo build --release --bin audio_processor', self.build['audio'])

    def test_docs_and_quadlet_jobs(self):
        self.assertIn('run_quadlet', self.build['quadlet'])
        self.assertIn('scripts/test_quadlet_examples.sh --static', self.build['quadlet'])
        self.assertIn('run_docs_checks', self.build['docs'])
        self.assertIn('scripts/check_docs_links.py', self.build['docs'])

class OciWorkflowTest(WorkflowBase):
    def test_triggers(self):
        header = header_of(self.oci_text)
        self.assertIn('branches: [develop, master]', header)
        self.assertIn('tags: ["v*"]', header)
        self.assertIn('pull_request:', header)
        self.assertHeaderClean(self.oci_text, 'oci.yml')

    def test_job_graph(self):
        self.assertEqual(set(self.oci), {'changes','bibi','quadlet','docs','verify-frontend','verify-rust','smoke-server','smoke-processor','publish-server','publish-manifest-server','publish-processor','publish-manifest-processor','ci-result'})
        self.assertChangesJob(self.oci, 'oci.yml')
        self.assertAggregator(self.oci, self.oci_order, 'OCI CI result', 'oci.yml')

    def test_bibi_cache_key(self):
        block = self.oci['bibi']
        self.assertIn('bibi-reader-v2-', block)
        for token in ("'bibi.lock.json'", "'scripts/bibi/**'", "'scripts/import_bibi.mjs'", "'scripts/install_ci_fonts.mjs'", "'scripts/epub-cache/**'"):
            self.assertIn(token, block, 'oci bibi cache key missing ' + token)

    def test_verify_split(self):
        frontend = self.oci['verify-frontend']
        self.assertIn('npm run test:spa', frontend)
        self.assertIn('npm run typecheck:container', frontend)
        self.assertNotIn('cargo clippy', frontend)
        self.assertNotIn('cargo test --locked', frontend)
        rust = self.oci['verify-rust']
        self.assertIn('run_oci_verify_rust', rust)
        self.assertIn('cargo clippy --locked', rust)
        self.assertIn('cargo test --locked --features native', rust)
        self.assertIn('cargo fmt --manifest-path worker/Cargo.toml', rust)
        self.assertNotIn('test:spa', rust)

    def test_smoke_split(self):
        server = self.oci['smoke-server']
        self.assertEqual(set(needs_of(server)), {'changes', 'bibi'})
        self.assertIn('SMOKE_ONLY: server', server)
        self.assertIn('run_oci_smoke_server', server)
        processor = self.oci['smoke-processor']
        self.assertEqual(set(needs_of(processor)), {'changes'})
        self.assertIn('SMOKE_ONLY: processor', processor)
        self.assertIn('run_oci_smoke_processor', processor)
        self.assertIn("needs.bibi.result == 'success'", server)
        smoke_script = (REPO_ROOT / 'scripts' / 'smoke_oci.sh').read_text(encoding='utf-8')
        self.assertIn('SMOKE_ONLY', smoke_script)

    def test_publish_push_only_and_needs(self):
        server = self.oci['publish-server']
        self.assertEqual(set(needs_of(server)), {'changes', 'bibi', 'verify-frontend', 'verify-rust', 'smoke-server'})
        self.assertIn("github.event_name == 'push'", server)
        self.assertIn('run_oci_publish_server', server)
        self.assertNotIn("github.event_name != 'pull_request'", server)
        processor = self.oci['publish-processor']
        self.assertEqual(set(needs_of(processor)), {'changes', 'verify-frontend', 'verify-rust', 'smoke-processor'})
        self.assertIn("github.event_name == 'push'", processor)
        self.assertIn('run_oci_publish_processor', processor)
        self.assertNotIn("github.event_name != 'pull_request'", processor)
        self.assertNotIn('Download verified Bibi reader', processor)
        self.assertNotIn('name: bibi-reader', processor)
        self.assertIn('name: bibi-reader', server)
        # Publish must never proceed on skipped-but-not-failed mandatory
        # producers; optional verify halves may legitimately be skipped.
        self.assertIn("needs.bibi.result == 'success'", server)
        self.assertIn("needs['smoke-server'].result == 'success'", server)
        self.assertIn("needs['verify-rust'].result == 'success' || needs['verify-rust'].result == 'skipped'", server)
        self.assertIn("needs['smoke-processor'].result == 'success'", processor)
        self.assertIn("needs['verify-rust'].result == 'success'", processor)
        for block in (server, processor):
            self.assertIn('github.event_name == \'push\'', block)
            self.assertNotIn("result != 'failure'", block)

    def test_manifest_gating(self):
        server = self.oci['publish-manifest-server']
        self.assertEqual(set(needs_of(server)), {'changes', 'publish-server'})
        self.assertIn("needs['publish-server'].result == 'success'", server)
        self.assertIn('dx-${{ matrix.image_key }}-*', server)
        processor = self.oci['publish-manifest-processor']
        self.assertEqual(set(needs_of(processor)), {'changes', 'publish-processor'})
        self.assertIn("needs['publish-processor'].result == 'success'", processor)
        for block in (server, processor):
            self.assertIn('imagetools create', block)
            self.assertIn('packages: write', block)

    def test_no_legacy_job_ids(self):
        for legacy in ('verify:', 'smoke:', 'publish-build:', 'publish-manifest:'):
            self.assertNotIn('\n  ' + legacy, self.oci_text)

class ReferencedScriptsTest(WorkflowBase):
    def test_referenced_scripts_exist(self):
        pattern = re.compile(r'(?:\.github/scripts|scripts)/[A-Za-z0-9_./-]+')
        for label, text in (('build.yml', self.build_text), ('oci.yml', self.oci_text)):
            for token in sorted(set(pattern.findall(text))):
                self.assertTrue((REPO_ROOT / token).exists(), label + ' references missing path: ' + token)

    def test_classifier_script_exists(self):
        script = REPO_ROOT / '.github' / 'scripts' / 'change_scope.py'
        self.assertTrue(script.is_file())
        for key in change_scope.OUTPUT_KEYS:
            self.assertIn(key, self.build_text)
            self.assertIn(key, self.oci_text)

@unittest.skipUnless(shutil.which('bash'), 'bash not available')
class BuildCiResultBehaviorTest(WorkflowBase):
    def run_aggregator(self, **overrides):
        results = {key: 'success' for key in CI_RESULT_ENVS}
        results.update(overrides)
        # Export inside the script too: on Windows, a WSL/Git Bash child may not
        # receive arbitrary POSIX environment variable names from subprocess.
        exports = '\n'.join(
            'export ' + key + '=' + shlex.quote(value)
            for key, value in results.items()
        )
        script = exports + '\n' + ci_result_script(self.build['ci-result'])
        return subprocess.run(
            ['bash', '-s'],
            # Pass bytes so Windows does not translate LF to CRLF for bash.
            input=script.encode('utf-8'),
            capture_output=True,
            timeout=30,
        )

    def test_intentional_skips_are_normal(self):
        cloudflare_skipped = {
            key: 'skipped' for key, job in CI_RESULT_ENVS.items()
            if job in CLOUDFLARE_DEPLOY_JOBS
        }
        # Normal push/PR runs: release is not tagged, and Cloudflare deploys are disabled.
        proc = self.run_aggregator(RESULT_RELEASE='skipped', **cloudflare_skipped)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        # Official v* tag push: release succeeds, Cloudflare deploys remain skipped.
        proc = self.run_aggregator(RESULT_RELEASE='success', **cloudflare_skipped)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_any_needed_job_failure_or_cancelled_still_fails(self):
        for key, job in CI_RESULT_ENVS.items():
            for outcome in ('failure', 'cancelled'):
                with self.subTest(job=job, outcome=outcome):
                    proc = self.run_aggregator(**{key: outcome})
                    self.assertNotEqual(proc.returncode, 0, job + ' ' + outcome + ' must fail the aggregate')

    def test_changes_must_succeed_and_unknown_result_fails(self):
        for outcome in ('skipped', 'failure', 'cancelled'):
            with self.subTest(changes=outcome):
                proc = self.run_aggregator(RESULT_CHANGES=outcome)
                self.assertNotEqual(proc.returncode, 0, 'changes ' + outcome + ' must fail the aggregate')
        for outcome in ('', 'neutral', 'unexpected'):
            with self.subTest(release=outcome):
                proc = self.run_aggregator(RESULT_RELEASE=outcome)
                self.assertNotEqual(proc.returncode, 0, 'unexpected release result must fail the aggregate')

if __name__ == '__main__':
    unittest.main()
