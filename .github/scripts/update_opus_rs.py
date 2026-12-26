#!/usr/bin/env python3
"""Helpers for .github/workflows/update-opus-rs.yml.

Only stdlib is used (Python 3.11+ for tomllib). The workflow keeps the
dependency source at upstream restsend/opus-rs branch main and refreshes only
Cargo.lock via `cargo update -p opus-rs`. This script records the locked and
upstream revisions/versions and renders the PR description.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tomllib
import urllib.request
from pathlib import Path

UPSTREAM_REPO = "https://github.com/restsend/opus-rs.git"
UPSTREAM_WEB = "https://github.com/restsend/opus-rs"
UPSTREAM_RAW = "https://raw.githubusercontent.com/restsend/opus-rs"
UPSTREAM_BRANCH = "main"
SHA_RE = re.compile(r"^[0-9a-f]{40}$")


class OpusUpdateError(RuntimeError):
    pass


def normalize_repo_url(url: str) -> str:
    url = url.strip()
    if url.startswith("git+"):
        url = url[4:]
    if url.endswith(".git"):
        url = url[:-4]
    return url.rstrip("/")


def parse_manifest(text: str) -> dict:
    data = tomllib.loads(text)
    dep = data.get("dependencies", {}).get("opus-rs")
    if not isinstance(dep, dict):
        raise OpusUpdateError("Cargo.toml has no [dependencies] opus-rs table")
    return dep


def validate_manifest(dep: dict) -> None:
    git = dep.get("git")
    if not isinstance(git, str) or normalize_repo_url(git) != normalize_repo_url(UPSTREAM_REPO):
        raise OpusUpdateError(
            f"opus-rs must point at upstream {UPSTREAM_REPO} (found {git!r}); refusing automatic update"
        )
    if dep.get("branch") != UPSTREAM_BRANCH:
        raise OpusUpdateError(
            f"opus-rs must track branch={UPSTREAM_BRANCH!r} (found {dep.get('branch')!r}); refusing automatic update"
        )
    if dep.get("optional") is not True:
        raise OpusUpdateError("opus-rs must remain optional = true in Cargo.toml")
    if "rev" in dep or "tag" in dep or "version" in dep:
        raise OpusUpdateError(
            "opus-rs manifest should use git + branch without rev/tag/version (Cargo.lock pins the commit)"
        )


def parse_lock(text: str) -> dict:
    data = tomllib.loads(text)
    for package in data.get("package", []):
        if package.get("name") == "opus-rs":
            source = package.get("source", "")
            version = package.get("version")
            sha = source.rsplit("#", 1)[1] if "#" in source else None
            return {"version": version, "source": source, "sha": sha}
    raise OpusUpdateError("Cargo.lock has no opus-rs package")


def fetch_upstream_sha(repo: str = UPSTREAM_REPO, branch: str = UPSTREAM_BRANCH) -> str:
    result = subprocess.run(
        ["git", "ls-remote", repo, f"refs/heads/{branch}"],
        check=False,
        capture_output=True,
        text=True,
        timeout=60,
    )
    if result.returncode != 0:
        raise OpusUpdateError(f"git ls-remote failed: {result.stderr.strip()}")
    line = result.stdout.strip().splitlines()[0] if result.stdout.strip() else ""
    sha = line.split()[0] if line else ""
    if not SHA_RE.fullmatch(sha):
        raise OpusUpdateError(f"upstream {repo} {branch} SHA unavailable: {result.stdout!r}")
    return sha


def fetch_upstream_version(sha: str) -> str:
    url = f"{UPSTREAM_RAW}/{sha}/Cargo.toml"
    with urllib.request.urlopen(url, timeout=60) as response:
        data = tomllib.loads(response.read().decode("utf-8"))
    version = data.get("package", {}).get("version")
    if not isinstance(version, str) or not version:
        raise OpusUpdateError(f"upstream Cargo.toml at {sha} has no package version")
    return version


def compare_url(old_sha: str | None, new_sha: str) -> str:
    if old_sha and SHA_RE.fullmatch(old_sha):
        return f"{UPSTREAM_WEB}/compare/{old_sha}...{new_sha}"
    return f"{UPSTREAM_WEB}/commit/{new_sha}"


def detect(repo: Path, upstream_sha: str | None = None, upstream_version: str | None = None) -> dict:
    manifest_text = (repo / "Cargo.toml").read_text(encoding="utf-8")
    validate_manifest(parse_manifest(manifest_text))
    lock = parse_lock((repo / "Cargo.lock").read_text(encoding="utf-8"))
    new_sha = upstream_sha or fetch_upstream_sha()
    if not SHA_RE.fullmatch(new_sha):
        raise OpusUpdateError(f"invalid upstream SHA: {new_sha!r}")
    new_version = upstream_version or fetch_upstream_version(new_sha)
    old_sha = lock.get("sha")
    old_version = lock.get("version") or ""
    # Only the lock source/SHA decides whether an update is needed. A version
    # string mismatch with an identical SHA is noisy; Cargo.lock is canonical.
    needs_update = old_sha != new_sha or not lock.get("source", "").startswith(
        f"git+{UPSTREAM_REPO}?branch={UPSTREAM_BRANCH}#"
    )
    return {
        "needs_update": needs_update,
        "old_sha": old_sha or "",
        "old_version": old_version,
        "old_source": lock.get("source", ""),
        "new_sha": new_sha,
        "new_version": new_version,
        "compare_url": compare_url(old_sha, new_sha),
    }


def render_pr_body(info: dict) -> str:
    old = f"v{info['old_version']} ({info['old_sha']})" if info.get("old_sha") else f"(none) {info.get('old_version', '')}"
    return "\n".join(
        [
            "## Upstream opus-rs update",
            "",
            "Automated dependency refresh. **Do not auto-merge**; review and let CI finish first.",
            "",
            f"- Upstream repository/branch: `restsend/opus-rs` @ `{UPSTREAM_BRANCH}`",
            f"- Previous locked opus-rs: {old}",
            f"- Upstream opus-rs: v{info['new_version']} ({info['new_sha']})",
            f"- Upstream compare: {info['compare_url']}",
            f"- Update command: `cargo update -p opus-rs` (only opus-rs and necessary transitive dependencies)",
            f"- Update base / PR target: `develop`",
            "",
            "### Review notes",
            "",
            "- Cargo.toml keeps `git = \"https://github.com/restsend/opus-rs.git\", branch = \"main\"`; Cargo.lock pins the exact SHA so normal CI and production builds stay `--locked`.",
            "- The workflow reuses this update branch/PR instead of opening duplicates.",
            "- Validation is executed against this branch by the existing build/OCI workflows; no production release or merge is performed automatically.",
            "",
        ]
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    d = sub.add_parser("detect")
    d.add_argument("--repo", default=".")
    d.add_argument("--upstream-sha")
    d.add_argument("--upstream-version")
    d.add_argument("--github-output", default=os.environ.get("GITHUB_OUTPUT", ""))
    d.add_argument("--json", action="store_true")
    p = sub.add_parser("pr-body")
    for key in ("new-sha", "new-version", "old-sha", "old-version", "compare-url"):
        p.add_argument(f"--{key}", default="")
    p.add_argument("--output", default="")
    args = parser.parse_args(argv)
    try:
        if args.command == "detect":
            info = detect(Path(args.repo), args.upstream_sha, args.upstream_version)
            lines = [
                f"needs_update={'true' if info['needs_update'] else 'false'}",
                f"old_sha={info['old_sha']}",
                f"old_version={info['old_version']}",
                f"new_sha={info['new_sha']}",
                f"new_version={info['new_version']}",
                f"compare_url={info['compare_url']}",
            ]
            if args.github_output:
                with open(args.github_output, "a", encoding="utf-8") as handle:
                    handle.write("\n".join(lines) + "\n")
            print(json.dumps(info, indent=2) if args.json else "\n".join(lines))
            return 0
        info = {
            "new_sha": args.new_sha,
            "new_version": args.new_version,
            "old_sha": args.old_sha or None,
            "old_version": args.old_version,
            "compare_url": args.compare_url,
        }
        body = render_pr_body(info)
        if args.output:
            Path(args.output).write_text(body, encoding="utf-8")
        else:
            sys.stdout.write(body)
        return 0
    except (OpusUpdateError, OSError, subprocess.SubprocessError) as error:
        print(f"update-opus-rs: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
