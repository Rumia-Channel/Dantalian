# Tests for scripts/check_docs_links.py. Stdlib unittest only.
# Run with: python scripts/test_check_docs_links.py
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / 'scripts'))
import check_docs_links

class CheckDocsLinksTest(unittest.TestCase):
    def make_repo(self, files):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for rel, text in files.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding='utf-8')
        return root

    def test_valid_relative_and_fragment_links_pass(self):
        root = self.make_repo({
            'README.md': '[docs](docs/a.md) [ext](https://example.com/x) [anchor](#top)',
            'docs/a.md': '[back](../README.md#intro) [img](pic.png)',
            'docs/pic.png': 'x',
        })
        broken, allowed = check_docs_links.check_files(root, check_docs_links.default_files(root))
        self.assertEqual(broken, [])
        self.assertEqual(allowed, [])

    def test_broken_link_is_reported(self):
        root = self.make_repo({
            'README.md': '[missing](docs/nope.md)',
            'docs/a.md': 'ok',
        })
        broken, _allowed = check_docs_links.check_files(root, check_docs_links.default_files(root))
        self.assertEqual(broken, [('README.md', 'docs/nope.md')])

    def test_allowlisted_bibi_links_are_not_broken(self):
        root = self.make_repo({
            'README.md': 'ok',
            'docs/BIBI_INTEGRATION.md': '[r](../static/reader/index.html) [j](../static/js/reader.js)',
        })
        broken, allowed = check_docs_links.check_files(root, check_docs_links.default_files(root))
        self.assertEqual(broken, [])
        self.assertEqual(len(allowed), 2)

    def test_root_absolute_link_resolves_against_repo(self):
        root = self.make_repo({
            'README.md': '[lic](/LICENSE)',
            'LICENSE': 'x',
        })
        broken, _allowed = check_docs_links.check_files(root, check_docs_links.default_files(root))
        self.assertEqual(broken, [])

if __name__ == '__main__':
    unittest.main()
