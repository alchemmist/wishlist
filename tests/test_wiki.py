"""Offline wiki contracts, also collected by the normal pytest job."""

import tempfile
import unittest
from pathlib import Path

from ci.check_wiki import REQUIRED, ROUTER, check


class WikiTests(unittest.TestCase):
    def test_repository(self):
        self.assertEqual(check(), [])

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.router = self.root / ROUTER
        self.router.parent.mkdir()
        (self.root / 'AGENTS.md').write_text(f'[start]({ROUTER})')
        routes = []
        for name in REQUIRED:
            page = self.root / name
            if page.parent == self.router.parent and page != self.router:
                page.write_text('# Find me\n# Find me')
                routes.append(f'[topic]({page.name}#find-me-1)')
        self.router.write_text('\n'.join(routes))

    def append(self, text):
        with self.router.open('a') as stream:
            stream.write('\n' + text)

    def test_valid_routes_and_examples(self):
        self.append('## Local\n[here](#local) [`source`](../AGENTS.md) [web](https://example.org)\n'
                    '`[example](missing)`\n```md\n[example](missing)\n```')
        self.assertEqual(check(self.root), [])

    def test_bad_links(self):
        self.append('[bad](entities.md#absent) [missing](../app.py) [outside](../../)')
        errors = check(self.root)
        self.assertEqual(len(errors), 3)
        self.assertTrue(any('unknown heading' in error for error in errors))
        self.assertTrue(all(ROUTER + ':' in error for error in errors))

    def test_missing_entry_and_unreachable_cycle(self):
        (self.root / 'AGENTS.md').unlink()
        for page, other in [('a', 'b'), ('b', 'a')]:
            (self.router.parent / f'{page}.md').write_text(f'[cycle]({other}.md)')
        errors = check(self.root)
        self.assertIn('missing AGENTS.md', errors)
        self.assertIn('orphan: llm-wiki/a.md', errors)
        self.assertIn('orphan: llm-wiki/b.md', errors)
