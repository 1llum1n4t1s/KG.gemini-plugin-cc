---
name: source-command-status
description: Show active and recent Gemini jobs for this repository.
disable-model-invocation: true
---

# Gemini status

Read [the shared runtime contract](../../references/codex-runtime.md), then run `bun "--config=<plugin-root>/config/bunfig.toml" --no-env-file <plugin-root>/scripts/gemini-companion.mjs status [job-id] [--wait] [--timeout-ms <ms>] [--all]` with only the arguments the user gave. Without a job ID, present the active and recent jobs as one compact table with their IDs, kinds, statuses, times, summaries, and errors. With a job ID, present the full output. Keep every warning that an agy process may still be running. `--wait` needs a job ID and waits up to 240 seconds by default.
