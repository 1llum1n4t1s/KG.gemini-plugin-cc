---
description: Transfer the current Claude Code conversation into a resumable Gemini conversation. Sends the conversation text to Google.
argument-hint: '[--source <claude-jsonl>]'
disable-model-invocation: true
allowed-tools: Bash(bun:*)
---

!`bun --config="${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" transfer "$ARGUMENTS"`

Present the command output to the user exactly as returned. Preserve the Gemini conversation ID and the `agy --conversation <id>` command.
