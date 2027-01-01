---
description: Show the stored final output for a finished Gemini job in this repository
argument-hint: '[job-id]'
disable-model-invocation: true
allowed-tools: Bash(bun:*)
---

!`bun --config="${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" result "$ARGUMENTS"`

Present the full command output to the user. Do not summarize or condense it. Preserve all details including:
- Job ID and status
- The complete result, including verdict, summary, findings, and next steps
- File paths and line numbers exactly as reported
- Any error messages and diagnostic lines, for example why a run is incomplete
- The Gemini conversation ID and the follow-up commands
