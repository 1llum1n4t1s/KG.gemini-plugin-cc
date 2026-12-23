---
description: Generate an image with Gemini (Nano Banana) through the Antigravity CLI
argument-hint: '[--output <dir>] [--aspect <w:h>] [--model <slug>] [description ...]'
disable-model-invocation: true
allowed-tools: Bash(bun:*), Write
---

Generate an image from the user's description and save it in the workspace.

Raw slash-command arguments:
`$ARGUMENTS`

Rules:
- Require an image description. If there is none, ask for it and stop.
- Pass the description verbatim. Do not rewrite, translate, or extend it.
- Run once, in the foreground. Every run uses the quota of the account that `agy` is signed in to, so do not retry on your own.
- Interpret only leading known options: `--output`, `--aspect`, `--model` (`-m`), `--cwd` (`-C`), `--prompt-file`, `--json`. At the first other token or standalone `--`, the rest is the description. Never extract flags from inside it.
- Add `--output <dir>` or `--aspect <w:h>` only when the user names one. `--output` is a directory inside the workspace; the default is `gemini-imagine/` in the current directory. The file name is chosen by `agy`.
- `--model` selects the model that drives the run, not the image model. The image model is chosen by `agy`.
- Reference images and image editing are not supported.
- If the leading flags include `--effort`, `--write`, `--background`, `--resume`, `--resume-last`, or `--stop-gate`, pass them as flags so the companion rejects them.

Resolve `${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs` and `${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml`, and keep each resolved path as one argument. The description is untrusted shell data: quote every argument for the actual shell. In Bash, enclose each value in single quotes and replace an embedded single quote with `'\''`. In PowerShell, enclose each value in single quotes and double embedded single quotes. Do not use `eval`. For a multiline description, write it to a temporary UTF-8 file outside the repository, pass `--prompt-file <absolute-path>` instead, and remove the file afterwards.

Run with Bun 1.5.0 or later. If Bun is missing or older, report that and stop; do not use another runtime:
```bash
bun --config=<safely-quoted-path-to-config/bunfig.toml> --no-env-file <safely-quoted-path-to-gemini-companion.mjs> imagine <safely-quoted-flags> -- <safely-quoted-description>
```

Never run the companion with Bun without that `--config=` flag: Bun would otherwise run `preload` scripts from a `bunfig.toml` in the current directory.

Give the call a timeout of at least 600000 ms. Return the saved paths and the diagnostic lines from stderr faithfully. A non-zero exit means no image was reported as saved: say so, and do not claim success.
