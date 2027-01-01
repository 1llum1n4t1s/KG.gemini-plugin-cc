---
name: source-command-audit
description: Ask Gemini for a read-only audit of the entire repository, independent of the current diff.
disable-model-invocation: true
---

# Gemini repository audit

Read [the shared runtime contract](../../references/codex-runtime.md), then invoke the companion's `audit` subcommand. This workflow is review-only: do not fix findings or edit files.

- Accept `--model <slug>`, `--effort <level>`, `--language <bcp47>`, `--wait` or `--background`, and optional focus text.
- Unless supplied, add `--language` for the conversation language before the focus text.
- Preserve the focus text exactly. Without one, the companion applies its built-in risk-directed deep-audit focus. Do not add audit criteria the user did not request.
- Run `bun "--config=<plugin-root>/config/bunfig.toml" --no-env-file <plugin-root>/scripts/gemini-companion.mjs audit <flags> -- <focus1argv>` as specified in the shared runtime contract.
- Return completed stdout and the diagnostic lines from stderr faithfully. Report failure, timeout, or an incomplete run; never treat those as approval.
