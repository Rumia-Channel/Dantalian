# Tests for .github/scripts/change_scope.py. Stdlib unittest only.
# Run with: python scripts/test_change_scope.py
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT = REPO_ROOT / '.github' / 'scripts' / 'change_scope.py'
sys.path.insert(0, str(SCRIPT.parent))
import change_scope

NL = chr(10)
FEATURE_REF = 'refs/heads/feature-x'
DEVELOP_REF = 'refs/heads/develop'
MASTER_REF = 'refs/heads/master'
PR_REF = 'refs/pull/7/merge'
SHA_A = 'a' * 40
SHA_B = 'b' * 40
ZERO_SHA = '0' * 40


def outputs_for(files, event_name='push', ref=FEATURE_REF):
    result = change_scope.classify_files(files)
    outputs, _reasons = change_scope.build_outputs(result, event_name, ref, False, [])
    return outputs


def run_cli(files, event_name='push', ref=FEATURE_REF, before=SHA_A, after=SHA_B, base_sha=None, head_sha=None, use_before_after=True):
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        files_path = tmp_path / 'files.txt'
        out_path = tmp_path / 'github-output.txt'
        files_path.write_text(NL.join(files) + (NL if files else ''), encoding='utf-8')
        cmd = [sys.executable, str(SCRIPT), '--repo', '.', '--event-name', event_name, '--ref', ref, '--files-file', str(files_path), '--github-output', str(out_path), '--json']
        if use_before_after:
            cmd += ['--before', before, '--after', after]
        if base_sha is not None:
            cmd += ['--base-sha', base_sha]
        if head_sha is not None:
            cmd += ['--head-sha', head_sha]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        if proc.returncode != 0:
            raise AssertionError('cli failed: ' + proc.stdout + proc.stderr)
        payload = json.loads(proc.stdout)
        written = {}
        for line in out_path.read_text(encoding='utf-8').splitlines():
            if '=' in line:
                key, value = line.split('=', 1)
                written[key] = value == 'true'
        return payload, written


class ClassifyFilesTest(unittest.TestCase):
    def test_docs_only(self):
        out = outputs_for(['README.md', 'docs/OCI_CONTAINERS.md', 'docs/arch.svg'])
        self.assertTrue(out['docs_only'])
        self.assertFalse(out['samples_only'])
        self.assertFalse(out['full'])
        self.assertFalse(out['deploy_relevant'])
        self.assertTrue(out['run_docs_checks'])
        self.assertFalse(out['run_quadlet'])
        self.assertFalse(out['run_build_bibi'])
        self.assertFalse(out['run_deploy'])
        self.assertFalse(out['run_oci_verify_frontend'])
        self.assertFalse(out['run_oci_publish_server'])

    def test_quadlet_only(self):
        out = outputs_for(['deploy/examples/quadlet/dantalian.container'])
        self.assertTrue(out['samples_only'])
        self.assertFalse(out['docs_only'])
        self.assertTrue(out['quadlet'])
        self.assertFalse(out['deploy_relevant'])
        self.assertTrue(out['run_quadlet'])
        self.assertTrue(out['run_docs_checks'])
        self.assertTrue(out['run_oci_verify_frontend'])
        self.assertFalse(out['run_build_worker'])
        self.assertFalse(out['run_deploy'])

    def test_docs_plus_quadlet_is_samples_only(self):
        out = outputs_for(['README.md', 'deploy/examples/quadlet/dantalian.network', 'scripts/check_quadlet_examples.py'])
        self.assertTrue(out['samples_only'])
        self.assertFalse(out['docs_only'])
        self.assertTrue(out['run_quadlet'])
        self.assertFalse(out['deploy_relevant'])

    def test_frontend_only(self):
        out = outputs_for(['static/css/app-shell.css', 'static/js/theme.js'])
        self.assertTrue(out['frontend'])
        self.assertFalse(out['bibi'])
        self.assertFalse(out['native'])
        self.assertTrue(out['deploy_relevant'])
        self.assertTrue(out['run_build_bibi'])
        self.assertTrue(out['run_build_worker'])
        self.assertFalse(out['run_build_native'])
        self.assertFalse(out['run_build_audio'])
        self.assertFalse(out['run_build_processor_image'])
        self.assertTrue(out['run_oci_verify_frontend'])
        self.assertFalse(out['run_oci_verify_rust'])
        self.assertTrue(out['run_oci_smoke_server'])
        self.assertFalse(out['run_oci_smoke_processor'])
        self.assertFalse(out['run_oci_publish_server'])

    def test_bibi_scripts_only(self):
        out = outputs_for(['scripts/bibi/distribution.mjs', 'scripts/import_bibi.mjs', 'scripts/epub-cache/browser.test.mjs'])
        self.assertTrue(out['bibi'])
        self.assertTrue(out['frontend'])
        self.assertFalse(out['full'])
        self.assertTrue(out['run_build_bibi'])
        self.assertTrue(out['run_build_worker'])
        self.assertFalse(out['run_build_native'])
        self.assertFalse(out['run_build_audio'])

    def test_bibi_lock_is_bibi_and_frontend_not_full(self):
        out = outputs_for(['bibi.lock.json'])
        self.assertTrue(out['bibi'])
        self.assertTrue(out['frontend'])
        self.assertFalse(out['full'])

    def test_native_only(self):
        out = outputs_for(['src/api/books/mod.rs', 'src/main.rs', 'tests/server_profile.rs'])
        self.assertTrue(out['native'])
        self.assertFalse(out['rust_common'])
        self.assertFalse(out['worker'])
        self.assertTrue(out['run_build_native'])
        self.assertFalse(out['run_build_audio'])
        self.assertFalse(out['run_build_worker'])
        self.assertFalse(out['run_build_processor_image'])
        self.assertTrue(out['run_build_bibi'])
        self.assertTrue(out['run_oci_verify_rust'])
        self.assertFalse(out['run_oci_verify_frontend'])
        self.assertTrue(out['run_oci_smoke_server'])
        self.assertFalse(out['run_oci_smoke_processor'])

    def test_worker_only(self):
        out = outputs_for(['worker/src/book_api.rs', 'worker/tests/auth_contract.mjs', 'worker/migrations/0001_series.sql'])
        self.assertTrue(out['worker'])
        self.assertFalse(out['native'])
        self.assertFalse(out['full'])
        self.assertTrue(out['run_build_worker'])
        self.assertTrue(out['run_build_bibi'])
        self.assertFalse(out['run_build_native'])
        self.assertFalse(out['run_build_audio'])
        self.assertFalse(out['run_oci_verify_rust'])
        self.assertFalse(out['run_oci_smoke_server'])
        self.assertFalse(out['run_oci_smoke_processor'])

    def test_worker_cargo_is_worker_only(self):
        out = outputs_for(['worker/Cargo.lock'])
        self.assertTrue(out['worker'])
        self.assertFalse(out['full'])
        self.assertFalse(out['rust_common'])
        self.assertFalse(out['native'])

    def test_container_controller_is_worker(self):
        out = outputs_for(['container/controller.ts'])
        self.assertTrue(out['worker'])
        self.assertFalse(out['processor'])

    def test_processor_only_binary(self):
        out = outputs_for(['src/bin/audio_processor.rs'], event_name='pull_request', ref=PR_REF)
        self.assertTrue(out['processor'])
        self.assertFalse(out['native'])
        self.assertFalse(out['worker'])
        self.assertTrue(out['run_build_audio'])
        self.assertTrue(out['run_build_native'])
        self.assertTrue(out['run_build_processor_image'])
        self.assertFalse(out['run_build_worker'])
        self.assertTrue(out['run_oci_smoke_processor'])
        self.assertFalse(out['run_oci_smoke_server'])
        self.assertFalse(out['run_oci_publish_processor'])
        self.assertFalse(out['run_oci_publish_server'])
        self.assertFalse(out['deploy_ref'])

    def test_container_dockerfile_is_processor_and_docker(self):
        out = outputs_for(['container/Dockerfile', 'container/.dockerignore'])
        self.assertTrue(out['processor'])
        self.assertTrue(out['docker'])
        self.assertFalse(out['native'])
        self.assertFalse(out['full'])
        self.assertTrue(out['run_build_processor_image'])
        self.assertTrue(out['run_oci_smoke_processor'])
        self.assertFalse(out['run_oci_smoke_server'])

    def test_root_dockerfile_is_full(self):
        out = outputs_for(['Dockerfile'])
        self.assertTrue(out['full'])
        self.assertTrue(out['docker'])
        self.assertTrue(out['run_build_native'])
        self.assertTrue(out['run_oci_smoke_server'])
        self.assertTrue(out['run_oci_smoke_processor'])

    def test_shared_rust(self):
        out = outputs_for(['src/lib.rs', 'src/application/book.rs', 'src/audio_codec.rs', 'src/ports/book_repository.rs'])
        self.assertTrue(out['rust_common'])
        self.assertFalse(out['native'])
        self.assertFalse(out['worker'])
        self.assertFalse(out['processor'])
        self.assertFalse(out['full'])
        self.assertTrue(out['run_build_native'])
        self.assertTrue(out['run_build_audio'])
        self.assertTrue(out['run_build_worker'])
        self.assertTrue(out['run_build_processor_image'])
        self.assertTrue(out['run_build_bibi'])
        self.assertTrue(out['run_oci_verify_rust'])
        self.assertTrue(out['run_oci_smoke_server'])
        self.assertTrue(out['run_oci_smoke_processor'])

    def test_cargo_lock_is_full(self):
        out = outputs_for(['Cargo.lock'])
        self.assertTrue(out['full'])
        self.assertTrue(out['deploy_relevant'])
        self.assertTrue(out['run_build_audio'])
        self.assertTrue(out['run_build_worker'])
        self.assertTrue(out['run_oci_verify_rust'])
        self.assertFalse(out['run_deploy'])

    def test_root_cargo_toml_is_full(self):
        out = outputs_for(['Cargo.toml'])
        self.assertTrue(out['full'])
        self.assertTrue(out['bibi'])
        self.assertTrue(out['native'])

    def test_workflow_file_is_full(self):
        out = outputs_for(['.github/workflows/oci.yml'])
        self.assertTrue(out['full'])

    def test_unknown_path_is_full(self):
        out = outputs_for(['mystery/path.txt'])
        self.assertTrue(out['full'])
        self.assertFalse(out['docs_only'])
        self.assertTrue(out['run_build_bibi'])

    def test_unknown_src_file_is_full(self):
        out = outputs_for(['src/brand_new_module.rs'])
        self.assertTrue(out['full'])

    def test_non_text_docs_file_is_full(self):
        out = outputs_for(['docs/run_helper.py'])
        self.assertTrue(out['full'])
        self.assertFalse(out['docs_only'])

    def test_empty_file_list_is_full(self):
        out = outputs_for([])
        self.assertTrue(out['full'])
        self.assertFalse(out['docs_only'])


class CliTest(unittest.TestCase):
    def test_first_push_zero_before_is_full(self):
        payload, written = run_cli(['README.md'], before=ZERO_SHA)
        self.assertTrue(payload['full'])
        self.assertTrue(written['full'])
        self.assertFalse(payload['docs_only'])
        self.assertIn('zero-range-endpoint', payload['reasons'])

    def test_tag_push_is_full(self):
        payload, _written = run_cli(['docs/OCI_CONTAINERS.md'], ref='refs/tags/v1.2.3')
        self.assertTrue(payload['full'])
        self.assertTrue(payload['deploy_ref'])
        self.assertTrue(payload['run_deploy'])
        self.assertTrue(payload['run_oci_publish_server'])
        self.assertTrue(payload['run_oci_publish_processor'])
        self.assertIn('tag-push', payload['reasons'])

    def test_workflow_dispatch_is_full(self):
        payload, _written = run_cli(['README.md'], event_name='workflow_dispatch', ref=DEVELOP_REF)
        self.assertTrue(payload['full'])
        self.assertTrue(payload['run_build_bibi'])
        self.assertTrue(payload['run_build_native'])
        self.assertFalse(payload['docs_only'])

    def test_deploy_ref_docs_only_never_deploys(self):
        payload, _written = run_cli(['README.md', 'AGENTS.md'], ref=DEVELOP_REF)
        self.assertTrue(payload['docs_only'])
        self.assertFalse(payload['deploy_relevant'])
        self.assertTrue(payload['deploy_ref'])
        self.assertFalse(payload['run_deploy'])
        self.assertFalse(payload['run_build_bibi'])
        self.assertFalse(payload['run_build_native'])
        self.assertFalse(payload['run_build_audio'])
        self.assertFalse(payload['run_build_worker'])
        self.assertFalse(payload['run_build_processor_image'])
        self.assertFalse(payload['run_oci_publish_server'])
        self.assertFalse(payload['run_oci_publish_processor'])

    def test_deploy_ref_native_runs_all_build_producers(self):
        payload, _written = run_cli(['src/api/series.rs'], ref=DEVELOP_REF)
        self.assertTrue(payload['run_deploy'])
        self.assertTrue(payload['run_build_bibi'])
        self.assertTrue(payload['run_build_native'])
        self.assertTrue(payload['run_build_audio'])
        self.assertTrue(payload['run_build_worker'])
        self.assertTrue(payload['run_build_processor_image'])
        self.assertTrue(payload['run_oci_publish_server'])
        self.assertFalse(payload['run_oci_publish_processor'])
        self.assertFalse(payload['run_oci_smoke_processor'])

    def test_deploy_ref_frontend_runs_all_build_producers(self):
        payload, _written = run_cli(['static/js/theme.js'], ref=MASTER_REF)
        self.assertTrue(payload['run_deploy'])
        self.assertTrue(payload['run_build_audio'])
        self.assertTrue(payload['run_build_native'])
        self.assertTrue(payload['run_oci_publish_server'])
        self.assertFalse(payload['run_oci_publish_processor'])

    def test_deploy_ref_worker_only_publishes_no_oci_image(self):
        payload, _written = run_cli(['worker/src/lib.rs'], ref=DEVELOP_REF)
        self.assertTrue(payload['run_deploy'])
        self.assertTrue(payload['run_build_audio'])
        self.assertTrue(payload['run_build_processor_image'])
        self.assertFalse(payload['run_oci_publish_server'])
        self.assertFalse(payload['run_oci_publish_processor'])

    def test_pr_native_skips_audio(self):
        payload, _written = run_cli(['src/db/books.rs'], event_name='pull_request', ref=PR_REF, base_sha=SHA_A, head_sha=SHA_B, use_before_after=False)
        self.assertTrue(payload['native'])
        self.assertFalse(payload['run_build_audio'])
        self.assertFalse(payload['deploy_ref'])
        self.assertFalse(payload['run_oci_publish_server'])

    def test_pr_processor_native_and_no_publish(self):
        payload, _written = run_cli(['src/bin/audio_processor.rs'], event_name='pull_request', ref=PR_REF, base_sha=SHA_A, head_sha=SHA_B, use_before_after=False)
        self.assertTrue(payload['processor'])
        self.assertFalse(payload['native'])
        self.assertTrue(payload['run_build_native'])
        self.assertTrue(payload['run_oci_verify_rust'])
        self.assertTrue(payload['run_oci_smoke_processor'])
        self.assertFalse(payload['run_oci_smoke_server'])
        self.assertFalse(payload['run_oci_publish_server'])
        self.assertFalse(payload['run_oci_publish_processor'])
        self.assertFalse(payload['run_deploy'])

    def test_github_output_env_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            files_path = tmp_path / 'files.txt'
            out_path = tmp_path / 'env-output.txt'
            files_path.write_text('static/index.html' + NL, encoding='utf-8')
            env = dict(os.environ)
            env['GITHUB_OUTPUT'] = str(out_path)
            cmd = [sys.executable, str(SCRIPT), '--repo', '.', '--event-name', 'push', '--ref', FEATURE_REF, '--before', SHA_A, '--after', SHA_B, '--files-file', str(files_path), '--json']
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30, env=env)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn('frontend=true', out_path.read_text(encoding='utf-8'))
            self.assertTrue(json.loads(proc.stdout)['frontend'])

    def test_missing_files_file_is_bad_cli(self):
        cmd = [sys.executable, str(SCRIPT), '--repo', '.', '--event-name', 'push', '--ref', FEATURE_REF, '--files-file', 'does-not-exist-change-scope.txt']
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        self.assertNotEqual(proc.returncode, 0)


def git(repo, *args):
    proc = subprocess.run(['git', '-C', str(repo)] + list(args), capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        raise AssertionError('git failed: ' + proc.stdout + proc.stderr)
    return proc.stdout.strip()


def run_git_cli(repo, event_name, ref, base, head, base_flag, head_flag):
    cmd = [sys.executable, str(SCRIPT), '--repo', str(repo), '--event-name', event_name, '--ref', ref, base_flag, base, head_flag, head, '--json']
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        raise AssertionError('cli failed: ' + proc.stdout + proc.stderr)
    return json.loads(proc.stdout)


@unittest.skipUnless(shutil.which('git'), 'git not available')
class GitRangeTest(unittest.TestCase):
    def make_repo(self, root):
        repo = Path(root) / 'repo'
        repo.mkdir()
        git(repo, 'init', '-q')
        git(repo, 'config', 'user.email', 'test@example.com')
        git(repo, 'config', 'user.name', 'Change Scope Test')
        (repo / 'README.md').write_text('one' + NL, encoding='utf-8')
        git(repo, 'add', '.')
        git(repo, 'commit', '-qm', 'first')
        first = git(repo, 'rev-parse', 'HEAD')
        api_dir = repo / 'src' / 'api'
        api_dir.mkdir(parents=True)
        (api_dir / 'series.rs').write_text('native' + NL, encoding='utf-8')
        git(repo, 'add', '.')
        git(repo, 'commit', '-qm', 'second')
        second = git(repo, 'rev-parse', 'HEAD')
        static_dir = repo / 'static'
        static_dir.mkdir()
        (static_dir / 'index.html').write_text('frontend' + NL, encoding='utf-8')
        git(repo, 'add', '.')
        git(repo, 'commit', '-qm', 'third')
        third = git(repo, 'rev-parse', 'HEAD')
        return repo, first, second, third

    def test_push_multi_commit_range(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, first, _second, third = self.make_repo(tmp)
            payload = run_git_cli(repo, 'push', FEATURE_REF, first, third, '--before', '--after')
            self.assertEqual(set(payload['files']), {'src/api/series.rs', 'static/index.html'})
            self.assertTrue(payload['native'])
            self.assertTrue(payload['frontend'])
            self.assertFalse(payload['full'])

    def test_pull_request_range(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, first, second, _third = self.make_repo(tmp)
            payload = run_git_cli(repo, 'pull_request', PR_REF, first, second, '--base-sha', '--head-sha')
            self.assertEqual(payload['files'], ['src/api/series.rs'])
            self.assertTrue(payload['native'])
            self.assertFalse(payload['frontend'])

    def test_git_diff_failure_is_full(self):
        with tempfile.TemporaryDirectory() as tmp:
            payload = run_git_cli(Path(tmp) / 'not-a-repo', 'push', FEATURE_REF, SHA_A, SHA_B, '--before', '--after')
            self.assertTrue(payload['full'])
            self.assertIn('git-diff-failed', payload['reasons'])


if __name__ == '__main__':
    unittest.main()
