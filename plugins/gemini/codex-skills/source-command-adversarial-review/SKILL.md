---
name: source-command-adversarial-review
description: Read-only Gemini review challenging the approach, design, and ship-or-no-ship decision.
disable-model-invocation: true
---

# Gemini adversarial review

Read [the shared runtime contract](../../references/codex-runtime.md), then invoke the companion's `adversarial-review` subcommand. This workflow is review-only: do not fix findings or edit files.

- Accept `--base <ref>`, `--scope auto|working-tree|branch`, `--model <slug>`, `--effort <level>`, `--language <bcp47>`, `--wait` or `--background`, and optional focus text.
- `auto` (default) reviews the uncommitted changes if there are any, and otherwise the committed branch diff. `--scope working-tree` covers uncommitted changes only; `--scope branch` or `--base <ref>` covers committed changes only. Use `gemini:source-command-audit` for a whole-repository review.
- Unless supplied, add `--language` for the conversation language before the focus text.
- Preserve the focus text exactly. Do not weaken or supplement the adversarial framing.
- Run `bun "--config=<plugin-root>/config/bunfig.toml" --no-env-file <plugin-root>/scripts/gemini-companion.mjs adversarial-review <flags> -- <focus1argv>` as specified in the shared runtime contract.
- Return completed stdout and the diagnostic lines from stderr faithfully. Report failure, timeout, or an incomplete run; never treat those as approval.
