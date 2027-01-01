---
description: Cancel an active Gemini job in this repository
argument-hint: '[job-id] [--ignore-leftovers]'
disable-model-invocation: true
allowed-tools: Bash(bun:*)
---

!`bun --config="${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" cancel "$ARGUMENTS"`

Present the command output to the user. If it says that the job could not be confirmed as stopped, report that and the listed process IDs, and do not claim that the job was cancelled. Do not stop those processes yourself. If it suggests `--ignore-leftovers`, pass that on to the user, and add the option only when the user asks for it after seeing the list.
