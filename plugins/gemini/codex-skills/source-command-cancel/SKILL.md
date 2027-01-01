---
name: source-command-cancel
description: Cancel an active Gemini job in this repository.
disable-model-invocation: true
---

# Gemini cancel

Read [the shared runtime contract](../../references/codex-runtime.md), then run `bun "--config=<plugin-root>/config/bunfig.toml" --no-env-file <plugin-root>/scripts/gemini-companion.mjs cancel [job-id] [--ignore-leftovers]`. Without a job ID it cancels the only active job, and fails if there is more than one. If the output says that the job could not be confirmed as stopped, report that and the listed process IDs, and do not claim that the job was cancelled. Do not stop those processes yourself. If it suggests `--ignore-leftovers`, pass that on to the user, and add the option only when the user asks for it after seeing the list.
