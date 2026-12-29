"""Check Wishlist's inline Markdown links and wiki navigation, without network I/O."""

import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
ROUTER = 'llm-wiki/README.md'
REQUIRED = ('AGENTS.md', ROUTER, 'llm-wiki/entities.md', 'llm-wiki/symptoms.md',
            'llm-wiki/maintenance.md')
LINK = re.compile(r'\[[^\]\n]*\]\(([^\s()]+)\)')


def markdown(path):
    """Collect simple ATX heading IDs and inline links outside code examples."""
    headings, links = set(), []
    fence = None
    for number, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
        if fence:
            if line.strip().startswith(fence):
                fence = None
            continue
        marker = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
        if marker:
            fence = marker[1]
            continue
        heading = re.match(r'^ {0,3}#{1,6}\s+(.+)', line)
        if heading:
            base = re.sub(r'[^\w -]', '', heading[1].strip().lower()).replace(' ', '-')
            slug = base
            suffix = 0
            while slug in headings:
                suffix += 1
                slug = f'{base}-{suffix}'
            headings.add(slug)
        line = re.sub(r'`[^`]*`', '', line)
        links.extend((number, match[1]) for match in LINK.finditer(line))
    return headings, links


def check(root=ROOT):
    root = root.resolve()
    wiki = root / 'llm-wiki'
    errors = [f'missing {name}' for name in REQUIRED if not (root / name).is_file()]
    pages = {p: markdown(p) for p in [*root.glob('*.md'), *wiki.rglob('*.md')]}
    edges = {p: set() for p in pages}
    for page, (_, links) in pages.items():
        for number, href in links:
            url = urlsplit(href)
            if url.scheme or url.netloc:
                continue
            target = (page.parent / unquote(url.path)).resolve() if url.path else page
            location = f'{page.relative_to(root)}:{number}: {href}'
            if not target.is_relative_to(root) or not target.exists():
                errors.append(f'{location}: missing or outside repository')
                continue
            if target in pages:
                edges[page].add(target)
                if url.fragment and unquote(url.fragment) not in pages[target][0]:
                    errors.append(f'{location}: unknown heading')
    if root / ROUTER not in edges.get(root / 'AGENTS.md', set()):
        errors.append('AGENTS.md must link to the wiki router')
    pending = [root / ROUTER]
    seen = set()
    while pending:
        page = pending.pop()
        if page not in seen:
            seen.add(page)
            pending.extend(edges.get(page, ()))
    errors.extend(f'orphan: {p.relative_to(root)}' for p in pages.keys() - seen
                  if p.is_relative_to(wiki))
    return sorted(errors)


if __name__ == '__main__':
    problems = check()
    for problem in problems:
        print(problem)
    raise SystemExit(bool(problems))
