---
name: source-command-rescue
description: Explicitly delegate investigation, fixes, or a second opinion to Gemini.
disable-model-invocation: true
---

# Gemini rescue

Read [the shared runtime contract](../../references/codex-runtime.md). Require a concrete task and invoke `bun "--config=<plugin-root>/config/bunfig.toml" --no-env-file <plugin-root>/scripts/gemini-companion.mjs task --json <flags> -- <task1argv>` once as specified in that contract. Preserve the task language and explicit `--model` and `--effort` values. Return `finalMessage`, `changedFiles`, and any error faithfully.

- Use `--write` for requested edits; omit it for review, diagnosis, or research. It needs a git repository, and Gemini can edit files only under the current directory (or `--cwd`). Gemini cannot run commands, so it cannot run tests or delete or rename files.
- Edits made by a failed or incomplete run remain in the working tree. Do not revert them or repeat the run on your own.
- Use `--background` only when the user asks for it, and then return the job ID and stop.
- Every run is a new conversation unless `--resume`, `--resume <id>`, or `--resume-last` is given. Without an ID, the latest finished task in this repository is continued, and the task text may be empty. Add `--resume` only when the user asks to follow up on the previous Gemini task. Write access is not inherited: pass `--write` again when the continued task has to edit files.
