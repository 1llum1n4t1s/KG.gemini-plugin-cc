---
description: Run a Gemini review that challenges the implementation approach and design choices of uncommitted changes or the committed branch diff. Sends the code to Google and uses the user's quota, so use it only when the user, or a skill the user started, asks for a Gemini adversarial review.
argument-hint: '[--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--effort <level>] [--language <bcp47>] [focus ...]'
allowed-tools: Read, Glob, Grep, Bash(bun:*), Bash(git:*)
---

Run an adversarial Gemini review of local git changes. This is a challenge review of the chosen implementation, design choices, tradeoffs, and assumptions, not merely a stricter defect scan. By default it covers the uncommitted changes (staged, unstaged, and untracked files) if there are any, and otherwise the committed branch diff. The contents of the reviewed changes are sent to Google.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Gemini's output verbatim to the user.
- Keep the framing focused on whether the current approach is right, what assumptions it depends on, and where it could fail in real conditions.

Execution rules:
- The review runs in the foreground by default, and `--wait` before the focus says so explicitly. Do not add `--background` yourself and do not use `run_in_background`.
- With `--background` before the focus, the companion starts a job of its own and prints its job ID at once. Return that output, which names `/gemini:status` and `/gemini:result`, and stop: do not wait for the job or poll it in this turn. Inside the focus both flags are literal text.

Argument handling:
- Known value flags are `--base`, `--scope`, `--model`, `--effort`, `--cwd`, `--language` (aliases `-m` for model and `-C` for cwd); boolean flags are `--json`, `--wait`, `--background`, `--write`, `--resume`, `--resume-last`, `--stop-gate`. Preserve supported `--key=value` forms. Forward recognized options unchanged; the companion decides how they apply. `--wait` and `--background` cannot be combined.
- `--effort` accepts `none`, `low`, `medium`, `high`, `xhigh`, or `max`. Pass it only when the user gives one.
- `--write`, `--resume`, `--resume-last`, and `--stop-gate` are not supported. Pass them as flags anyway so the companion rejects them with an error; never drop them or move them into the focus.
- While reading leading options, consume the first standalone `--` as the boundary and preserve everything after it as focus; a token needed as an option value remains a value, not a boundary. For example `--language ja -- --background` has literal focus `--background`. Never reinterpret a later `--` inside focus. Then construct the CLI argv as `flags -- <focus1argv>`.
- `--scope auto` (default) reviews the uncommitted changes if there are any, and otherwise the committed changes of the branch. `--scope working-tree` covers uncommitted changes only, and `--scope branch` or `--base <ref>` covers committed changes only. `--base` cannot be combined with `--scope working-tree`.
- Interpret only leading known options and their values. At the first unknown option or ordinary text, preserve the remainder as the original focus, including quotes, repeated spaces, leading/trailing whitespace, and newlines. Never extract flags from inside the focus. Pass known flags as distinct arguments, then `--` and the entire focus as one argument.
- Unless the flags before the focus already contain `--language`, prepend `--language <BCP 47 tag>` for the conversation language before the focus. A `--language` inside the focus remains literal text.
- Do not weaken the adversarial framing or rewrite the user's focus text.
- Any text left after the flags is passed through as review focus. Preserve it verbatim.

Run with Bun 1.5.0 or later on Windows, macOS, and Linux. If Bun is missing or older, report that and stop; do not use another runtime.

Resolve the trusted `${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs` as the companion path and `${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml` as the Bun config path, keeping each entire resolved path as one argument even when it contains spaces. User focus is untrusted shell data.

Run after constructing and safely quoting the arguments (Quote every argv, including the complete script path, for the actual shell. In Bash, enclose each value in single quotes and replace an embedded single quote with `'\''`. In PowerShell, enclose each value in single quotes and double embedded single quotes (`''`). Treat dollar signs, backticks, and `$()` as data; do not use `eval` or interpolate the raw slash-command text into an executable shell line.):
```bash
bun --config=<safely-quoted-path-to-config/bunfig.toml> --no-env-file <safely-quoted-path-to-gemini-companion.mjs> adversarial-review <safely-quoted-known-flag-argv> -- <safely-quoted-focus1argv>
```

Never run the companion with Bun without that `--config=` flag: Bun would otherwise run `preload` scripts from a `bunfig.toml` in the repository under review.

- A review can run longer than `Bash`'s default timeout, so give the call a timeout of at least 600000 ms.
- Return completed stdout faithfully, and also return the diagnostic lines from stderr (for example why a run is incomplete, or that the file list was truncated). Report failure or timeout without claiming completion.
