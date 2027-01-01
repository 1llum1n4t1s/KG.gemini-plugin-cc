---
name: source-command-setup
description: Check Antigravity CLI installation, sign-in, models, and usage.
disable-model-invocation: true
---

# Gemini setup

Read [the shared runtime contract](../../references/codex-runtime.md), then run `bun "--config=<plugin-root>/config/bunfig.toml" --no-env-file <plugin-root>/scripts/gemini-companion.mjs setup --json` as specified in that contract. Present all checks faithfully, including the models and the usage. If `agy` is missing or not signed in, preserve the guidance from the helper. Do not install or authenticate automatically.

The stop-time review gate (`--enable-review-gate`, `--disable-review-gate`) works only in Claude Code. Do not turn it on from Codex.
