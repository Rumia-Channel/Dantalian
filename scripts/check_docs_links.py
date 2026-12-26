#!/usr/bin/env python3
'''Check that relative Markdown links in docs resolve to existing files.

Scans README.md, docs/**/*.md and deploy/examples/quadlet/README.md for
inline links/images. External (scheme:) and fragment-only targets are
skipped. Root-absolute targets (/x/y) resolve against the repo root.
Two pre-existing stale links in docs/BIBI_INTEGRATION.md are allowlisted
(they point at removed static/reader paths); any new broken link fails.
Usage: python3 scripts/check_docs_links.py [--repo PATH]
'''
import argparse
import re
import sys
import urllib.parse
from pathlib import Path

LINK_RE = re.compile(r'!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)')
SCHEME_RE = re.compile(r'^[a-zA-Z][a-zA-Z0-9+.-]*:')

# (repo-relative posix file, link target as written) -> reason
ALLOWLIST = {
    ('docs/BIBI_INTEGRATION.md', '../static/reader/index.html'):
        'pre-existing stale path (reader moved to static/vendor/bibi)',
    ('docs/BIBI_INTEGRATION.md', '../static/js/reader.js'):
        'pre-existing stale path (reader scripts moved under static/js/reader/)',
}

def _posix(path):
    return path.as_posix() if hasattr(path, 'as_posix') else str(path).replace(chr(92), '/')

def default_files(root):
    files = [root / 'README.md']
    files.extend(sorted(root.glob('docs/**/*.md')))
    quadlet = root / 'deploy/examples/quadlet/README.md'
    if quadlet.is_file():
        files.append(quadlet)
    return [f for f in files if f.is_file()]

def check_files(root, files):
    root = Path(root)
    broken = []
    allowed = []
    for path in files:
        absolute = Path(path) if Path(path).is_absolute() else root / path
        try:
            rel = _posix(absolute.relative_to(root))
        except ValueError:
            rel = _posix(Path(path))
        text = absolute.read_text(encoding='utf-8', errors='replace')
        for match in LINK_RE.finditer(text):
            target = match.group(1).strip().strip('<>')
            if not target or target.startswith('#') or SCHEME_RE.match(target):
                continue
            decoded = urllib.parse.unquote(target.split('#')[0].split('?')[0])
            if not decoded:
                continue
            if decoded.startswith('/'):
                resolved = root / decoded.lstrip('/')
            else:
                resolved = absolute.parent / decoded
            if not resolved.exists():
                entry = (rel, target)
                if entry in ALLOWLIST:
                    allowed.append(entry)
                else:
                    broken.append(entry)
    return broken, allowed

def main(argv=None):
    parser = argparse.ArgumentParser(description='Check documentation links resolve.')
    parser.add_argument('--repo', default='.')
    args = parser.parse_args(argv)
    root = Path(args.repo).resolve()
    files = default_files(root)
    broken, allowed = check_files(root, files)
    for rel, target in allowed:
        print(f'warning: allowlisted broken link {rel} -> {target}')
    for rel, target in broken:
        print(f'ERROR: broken link {rel} -> {target}', file=sys.stderr)
    if broken:
        print(f'check_docs_links: {len(broken)} broken link(s) in {len(files)} files', file=sys.stderr)
        return 1
    print(f'check_docs_links: ok ({len(files)} files, {len(allowed)} allowlisted)')
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
