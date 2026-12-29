# Maintain project memory

[Agent policy](../AGENTS.md) · [Router](README.md). `llm-wiki/` is the established internal wiki. Do not fork it into a second docs tree.

1. Start with `git status -sb` and the task route. For unfamiliar terms use [entities](entities.md); for failures use [symptoms](symptoms.md). Verify the relevant implementation, tests, configuration and [decisions](decisions.md). A closed issue is not runtime evidence; an open one can already have merged code.
2. During investigation correct contradictions at the canonical page. Record non-obvious ordering, privacy, compatibility and failure boundaries with links to named handlers and tests. Preserve useful earlier evidence with its revision and conditions. Use `git log -- path`, `git blame` and `git show` for rationale; mark unknown motives. Separate proposed work from observed changes and from current instructions. Never store customer data, raw traces, tokens, QR codes or secrets.
3. Inspect `git diff`, `git diff --cached`, untracked files and `git diff origin/main...HEAD` as applicable. Review architecture, dependencies, configuration, schema, public and internal contracts, product behavior, operations, workflows, tests, failure modes, limitations and decisions. Update owning pages in the same logical change. Link rather than duplicating README setup, CI generation or observability rules. Preserve stable paths, fix inbound links and update aliases, symptoms and task routes when concepts move or disappear. No material impact means no artificial edit.
4. From the router try a realistic task and a failure lookup. Verify instructions against source and run relevant checks. Periodically compare `git ls-files app static services migrations tests .github` with the entity map; inspect changes since the last relevant documentation commit. Keep a sanitized handoff only for real unfinished work.

## Offline checks

From the repository root:

```sh
python3 ci/check_wiki.py
python3 -m unittest discover -s tests -p test_wiki.py
python3 ci/check_language.py
git diff --cached --check
```

The first two use the standard library. The [checker](../ci/check_wiki.py) validates required entry points, reachability from the wiki router and relative inline links (including simple heading fragments) in agent instructions, root guides and wiki pages. Use simple ATX headings and inline relative paths without spaces or parentheses. It is not a Markdown renderer: no remote URL, reference-style link, HTML anchor, prose path or semantic verification. Confirm targets are tracked before publishing. The language guard scans tracked content; stage selectively before running it. Translate edited legacy lines to English rather than expanding the baseline.

[Tests](../tests/test_wiki.py) run under the existing [Quality Graph](../qg.yaml) `unit` pytest node, including a real-tree check. Do not edit generated workflows to add another copy of this check.
