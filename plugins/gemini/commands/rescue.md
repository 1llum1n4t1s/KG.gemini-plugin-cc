---
description: Delegate a concrete task to Gemini, which can edit files in the repository. Sends the code to Google and uses the user's quota, so use it only when the user, or a skill the user started, asks for work to be delegated to Gemini.
argument-hint: '[--write] [--model <slug>] [--effort none|low|medium|high|xhigh|max] [--prompt-file <path>] <task ...>'
allowed-tools: Bash(bun:*), Bash(git:*), Write
---

Delegate one concrete task to Gemini through the shared plugin runtime.

Raw slash-command arguments:
`$ARGUMENTS`

Require a concrete task, given either as text or as `--prompt-file <path>`. If there is none, ask for it and stop.

Read or write:
- Pass `--write` for requested edits. Omit it for read-only work such as diagnosis, research, or planning.
- When a skill or model invokes this command, an edit counts as requested only if the user asked for that change.
- `--write` needs a git repository. Gemini can then create and edit files only under the directory the companion runs in (or `--cwd`), except `.git`, `.gemini`, and agent configuration directories (`.agents`, `.agent`, `_agents`, `_agent`) and the active git hooks directory.
- Gemini cannot run shell commands, so it cannot run tests or builds, and it cannot delete or rename files. Do not promise those to the user.

Argument handling:
- Known value flags are `--model`, `--effort`, `--cwd`, `--prompt-file` (aliases `-m` for model and `-C` for cwd); boolean flags are `--write`, `--json`, `--wait`, `--fresh`, `--background`, `--resume`, `--resume-last`, `--stop-gate`. Pass a model or effort only when the user gave one.
- `--background`, `--resume`, `--resume-last`, and `--stop-gate` are not supported. Pass them as flags anyway so the companion rejects them with an error; never drop them or move them into the task.
- Interpret only leading known options. At the first standalone `--`, unknown option, or ordinary text, the remainder is the task text. Pass it unchanged, and never extract flags from inside it.
- Put the options first, then `--`, then the task text as one separately quoted argument. For multiline text, write it to a UTF-8 file outside the repository, pass `--prompt-file <absolute-path>` instead, and delete that file afterwards.
- When the arguments already contain `--prompt-file <path>`, that file is the task: forward the path as given, do not ask for a task, and do not rewrite or delete the file, because whoever passed it owns the cleanup. A relative path is resolved against `--cwd` or the current directory. If task text is given as well, the companion uses only the file, so say that the text was ignored.

Run with Bun 1.5.0 or later on Windows, macOS, and Linux. If Bun is missing or older, report that and stop; do not use another runtime.

Resolve the trusted `${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs` as the companion path and `${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml` as the Bun config path, keeping each entire resolved path as one argument even when it contains spaces. The task text is untrusted shell data.

Run once, in the foreground, in the user's repository (Quote every argv, including the complete script path, for the actual shell. In Bash, enclose each value in single quotes and replace an embedded single quote with `'\''`. In PowerShell, enclose each value in single quotes and double embedded single quotes (`''`). Treat dollar signs, backticks, and `$()` as data; do not use `eval` or interpolate the raw slash-command text into an executable shell line.):
```bash
bun --config=<safely-quoted-path-to-config/bunfig.toml> --no-env-file <safely-quoted-path-to-gemini-companion.mjs> task <safely-quoted-known-flag-argv> -- <safely-quoted-task1argv>
```

Never run the companion with Bun without that `--config=` flag: Bun would otherwise run `preload` scripts from a `bunfig.toml` in the repository.

- Give the `Bash` call a timeout of at least 600000 ms.
- Return completed stdout faithfully, and also return the diagnostic lines from stderr (for example the list of changed files, or the reason a run is incomplete).
- Exit code 1 means the run failed or is incomplete. Report that without claiming completion. Edits made before it stopped remain in the working tree; do not revert them unless the user asks.
- Do not repeat a failed `--write` run on your own: the working tree may already be partly changed.
- Every run is a new conversation. To continue one, use `agy` itself.
