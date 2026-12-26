#!/usr/bin/env python3
"""Unit tests for .github/scripts/update_opus_rs.py (offline, stdlib only)."""

from __future__ import annotations

import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODULE_PATH = ROOT / ".github" / "scripts" / "update_opus_rs.py"
SPEC = importlib.util.spec_from_file_location("update_opus_rs", MODULE_PATH)
assert SPEC and SPEC.loader
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)

SAMPLE_NEW_SHA = "91f7e8651f6a758b8a2e892b8641b6b2f53a220c"
SAMPLE_OLD_SHA = "a04201ec5fdf4575931be4086737d2ddb33f24aa"


def manifest(dep_line: str) -> str:
    return "[package]\nname = \"dantalian\"\nversion = \"0.1.0\"\n\n[dependencies]\n" + dep_line + "\n"


def lock(sha: str, version: str = "0.1.42", repo: str = mod.UPSTREAM_REPO) -> str:
    return (
        "version = 4\n\n[[package]]\nname = \"opus-rs\"\n"
        f"version = \"{version}\"\n"
        f"source = \"git+{repo}?branch=main#{sha}\"\n"
        "dependencies = [\"fearless_simd\"]\n"
    )


VALID_DEP = (
    'opus-rs = { git = "https://github.com/restsend/opus-rs.git", '
    'branch = "main", optional = true }'
)


class UpdateOpusTests(unittest.TestCase):
    def write_repo(self, manifest_text: str, lock_text: str) -> tempfile.TemporaryDirectory:
        tmp = tempfile.TemporaryDirectory()
        root = Path(tmp.name)
        (root / "Cargo.toml").write_text(manifest_text, encoding="utf-8")
        (root / "Cargo.lock").write_text(lock_text, encoding="utf-8")
        return tmp

    def test_manifest_requires_upstream_main_optional(self) -> None:
        dep = mod.parse_manifest(manifest(VALID_DEP))
        mod.validate_manifest(dep)
        with self.assertRaises(mod.OpusUpdateError):
            mod.validate_manifest(mod.parse_manifest(manifest(
                'opus-rs = { git = "https://github.com/Rumia-Channel/opus-rs.git", branch = "main", optional = true }'
            )))
        with self.assertRaises(mod.OpusUpdateError):
            mod.validate_manifest(mod.parse_manifest(manifest(
                'opus-rs = { git = "https://github.com/restsend/opus-rs.git", branch = "develop", optional = true }'
            )))
        with self.assertRaises(mod.OpusUpdateError):
            mod.validate_manifest(mod.parse_manifest(manifest(
                'opus-rs = { git = "https://github.com/restsend/opus-rs.git", branch = "main", optional = false }'
            )))
        with self.assertRaises(mod.OpusUpdateError):
            mod.validate_manifest(mod.parse_manifest(manifest(
                'opus-rs = { git = "https://github.com/restsend/opus-rs.git", branch = "main", optional = true, rev = "deadbeef" }'
            )))

    def test_parse_lock_extracts_sha_version_and_source(self) -> None:
        parsed = mod.parse_lock(lock(SAMPLE_NEW_SHA))
        self.assertEqual(parsed["version"], "0.1.42")
        self.assertEqual(parsed["sha"], SAMPLE_NEW_SHA)
        self.assertIn("restsend/opus-rs", parsed["source"])
        with self.assertRaises(mod.OpusUpdateError):
            mod.parse_lock('version = 4\n[[package]]\nname = "other"\n')

    def test_detect_up_to_date_and_outdated(self) -> None:
        tmp = self.write_repo(manifest(VALID_DEP), lock(SAMPLE_NEW_SHA))
        try:
            info = mod.detect(Path(tmp.name), upstream_sha=SAMPLE_NEW_SHA, upstream_version="0.1.42")
            self.assertFalse(info["needs_update"])
            self.assertEqual(info["old_sha"], SAMPLE_NEW_SHA)
            self.assertEqual(info["new_version"], "0.1.42")
            self.assertIn(f"{SAMPLE_NEW_SHA}...{SAMPLE_NEW_SHA}", info["compare_url"])
        finally:
            tmp.cleanup()
        tmp = self.write_repo(manifest(VALID_DEP), lock(SAMPLE_OLD_SHA, "0.1.32"))
        try:
            info = mod.detect(Path(tmp.name), upstream_sha=SAMPLE_NEW_SHA, upstream_version="0.1.42")
            self.assertTrue(info["needs_update"])
            self.assertEqual(info["old_sha"], SAMPLE_OLD_SHA)
            self.assertEqual(info["old_version"], "0.1.32")
            self.assertEqual(
                info["compare_url"],
                f"{mod.UPSTREAM_WEB}/compare/{SAMPLE_OLD_SHA}...{SAMPLE_NEW_SHA}",
            )
        finally:
            tmp.cleanup()

    def test_compare_url_falls_back_to_commit_without_known_old_sha(self) -> None:
        self.assertEqual(mod.compare_url(None, SAMPLE_NEW_SHA), f"{mod.UPSTREAM_WEB}/commit/{SAMPLE_NEW_SHA}")
        self.assertEqual(mod.compare_url("not-a-sha", SAMPLE_NEW_SHA), f"{mod.UPSTREAM_WEB}/commit/{SAMPLE_NEW_SHA}")

    def test_pr_body_contains_versions_shas_compare_and_no_automerge(self) -> None:
        info = {
            "old_sha": SAMPLE_OLD_SHA,
            "old_version": "0.1.32",
            "new_sha": SAMPLE_NEW_SHA,
            "new_version": "0.1.42",
            "compare_url": f"{mod.UPSTREAM_WEB}/compare/{SAMPLE_OLD_SHA}...{SAMPLE_NEW_SHA}",
        }
        body = mod.render_pr_body(info)
        for expected in ("v0.1.32", "v0.1.42", SAMPLE_OLD_SHA, SAMPLE_NEW_SHA, info["compare_url"], "cargo update -p opus-rs", "develop"):
            self.assertIn(expected, body)
        self.assertIn("Do not auto-merge", body)

    def test_cli_detect_offline_writes_github_output(self) -> None:
        tmp = self.write_repo(manifest(VALID_DEP), lock(SAMPLE_OLD_SHA, "0.1.32"))
        try:
            out_file = Path(tmp.name) / "github_output.txt"
            result = subprocess.run(
                [
                    sys.executable,
                    str(MODULE_PATH),
                    "detect",
                    "--repo",
                    tmp.name,
                    "--upstream-sha",
                    SAMPLE_NEW_SHA,
                    "--upstream-version",
                    "0.1.42",
                    "--github-output",
                    str(out_file),
                    "--json",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            import json
            payload = json.loads(result.stdout)
            self.assertTrue(payload["needs_update"])
            self.assertEqual(payload["new_sha"], SAMPLE_NEW_SHA)
            output = out_file.read_text(encoding="utf-8")
            self.assertIn("needs_update=true", output)
            self.assertIn(f"new_sha={SAMPLE_NEW_SHA}", output)
            self.assertIn(f"old_sha={SAMPLE_OLD_SHA}", output)
            self.assertIn("new_version=0.1.42", output)
            self.assertIn("compare_url=", output)
        finally:
            tmp.cleanup()

    def test_cli_rejects_fork_manifest_without_update(self) -> None:
        tmp = self.write_repo(manifest(
            'opus-rs = { git = "https://github.com/Rumia-Channel/opus-rs.git", branch = "main", optional = true }'
        ), lock(SAMPLE_NEW_SHA))
        try:
            result = subprocess.run(
                [sys.executable, str(MODULE_PATH), "detect", "--repo", tmp.name,
                 "--upstream-sha", SAMPLE_NEW_SHA, "--upstream-version", "0.1.42"],
                capture_output=True, text=True, check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("must point at upstream", result.stderr)
        finally:
            tmp.cleanup()


if __name__ == "__main__":
    unittest.main()
