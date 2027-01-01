# Codex runtime contract

Resolve the plugin root from the installed skill path and run `bun "--config=<plugin-root>/config/bunfig.toml" --no-env-file <plugin-root>/scripts/gemini-companion.mjs` in the user's repository. This needs Bun 1.5.0 or later; if it is unavailable, report that and stop instead of falling back to Node.js. Never run the companion without that `--config=` flag: Bun would otherwise run `preload` scripts from a `bunfig.toml` in the repository. Quote the whole `--config=…` argument by the same rules as the script path. Pass distinct arguments; do not use a second shell parser. For multiline task text, write a UTF-8 file outside the repository, pass it with `--prompt-file <absolute-path>`, and clean it up according to the host's file policy. Do not expose credentials or configuration contents.

## Quoting

Quote every argv, including the complete script path, for the actual shell. In Bash, enclose each value in single quotes and replace an embedded single quote with `'\''`. In PowerShell, enclose each value in single quotes and double embedded single quotes (`''`). Treat dollar signs, backticks, and `$()` as data. Do not use `eval` or interpolate raw task text into an executable shell line. A confirmed shell parser error occurs before Bun starts and can be corrected; do not claim the request ran.

## Arguments

Known value flags are `--base`, `--scope`, `--model`, `--effort` (none, low, medium, high, xhigh, or max), `--cwd`, `--language`, `--prompt-file` (aliases `-m` for model and `-C` for cwd); boolean flags are `--json`, `--wait`, `--background`, `--write`, `--fresh`, `--resume-last`, `--stop-gate`. `--resume` takes an optional job ID or conversation ID. Preserve supported `--key=value` forms. Forward recognized options unchanged; the companion rejects the ones that a command does not support, so never drop them or move them into the text.

Interpret only leading known options and their values. The first unknown option or ordinary text starts the original focus or task; never extract flags from inside it. Consume the first standalone `--` among the leading options as the boundary and preserve everything after it. A token needed as an option value remains a value, not a boundary. Pass the flags as distinct arguments, then `--`, then the complete text as one argument, for example `review --language ja -- <focus1argv>`. Preserve its quotes, repeated spaces, leading and trailing whitespace, and newlines. The companion prints its usage when `--help` or `-h` is the only non-option argument and no `--` precedes it.

## Foreground and background

A run is in the foreground by default, and `--wait` says so explicitly. Allow at least 600 seconds and wait silently on the same process until it completes. In JSON mode reviews return `reviewText` and `result`, tasks return `finalMessage`, and imagine returns `images`. Return the completed output faithfully, together with the diagnostic lines from stderr. Report failure or timeout without claiming completion.

With `--background` before the text, a review, audit, or task starts as a job of its own, and the companion prints its job ID at once. Use it only when the user asks for it. Return the job ID and stop; do not poll. The user can look it up later with `gemini:source-command-status`, `gemini:source-command-result`, and `gemini:source-command-cancel`. Images run only in the foreground.

The companion names its follow-up commands in the Claude Code form, such as `/gemini:status <id>`. In Codex, use the skill of the same name instead, such as `gemini:source-command-status`.

## Privacy and cost

The reviewed changes, the files that Gemini reads, and the task text are sent to Google, and every run uses the quota of the account that `agy` is signed in to. Run once and do not retry on your own. If setup or sign-in is required, use `gemini:source-command-setup`.
