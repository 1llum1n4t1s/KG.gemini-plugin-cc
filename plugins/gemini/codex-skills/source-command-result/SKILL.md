---
name: source-command-result
description: Show the stored final output of a finished Gemini job in this repository.
disable-model-invocation: true
---

# Gemini result

Read [the shared runtime contract](../../references/codex-runtime.md), then run `bun "--config=<plugin-root>/config/bunfig.toml" --no-env-file <plugin-root>/scripts/gemini-companion.mjs result [job-id]`. Without a job ID it shows the latest finished job. Present the full output without summarizing it: the job ID and status, the complete result, file paths and line numbers, errors and diagnostic lines, and the Gemini conversation ID.
