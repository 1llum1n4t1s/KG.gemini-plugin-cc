---
description: Generate or edit an image with Gemini (Nano Banana) through the Antigravity CLI. Uses the image quota of the user's account, so use it only when the user, or a skill the user started, asks for an image from Gemini.
argument-hint: '[--image <path>]... [--output <dir>] [--aspect <w:h>] [--model <slug>] [--prompt-file <path>] [description ...]'
allowed-tools: Bash(bun:*), Write
---

Generate an image from the user's description and save it in the workspace.

Raw slash-command arguments:
`$ARGUMENTS`

Rules:
- Require an image description, given either as text or as `--prompt-file <path>`. If there is none, ask for it and stop.
- Pass the description verbatim. Do not rewrite, translate, or extend it.
- Run once, in the foreground. Background jobs are not available for images. Every run uses the quota of the account that `agy` is signed in to, so do not retry on your own.
- Interpret only leading known options: `--image`, `--output`, `--aspect`, `--model` (`-m`), `--cwd` (`-C`), `--prompt-file`, `--json`. At the first other token or standalone `--`, the rest is the description. Never extract flags from inside it.
- Add `--output <dir>` or `--aspect <w:h>` only when the user names one. `--output` is a directory inside the workspace; the default is `gemini-imagine/` in the current directory. The file name is chosen by `agy`.
- `--model` selects the model that drives the run, not the image model. The image model is chosen by `agy`.
- `--image <path>` passes a PNG, JPEG, or WebP file as a reference image or as the image to edit. Repeat it for several files. Relative paths are resolved from `--cwd` or the current directory.
- When the description names an existing image file as a reference or as the image to edit, add `--image` for that file and still pass the description verbatim. The same applies to an image attached to the conversation whose file path you know. If you do not know the path, ask for it; do not run without the image. Never add a file that the user did not refer to.
- When the arguments already contain `--prompt-file <path>`, that file is the description: forward the path as given, do not ask for a description, and do not rewrite or delete the file, because whoever passed it owns the cleanup. A relative path is resolved against `--cwd` or the current directory. If description text is given as well, the companion uses only the file, so say that the text was ignored.
- If the leading flags include `--effort`, `--write`, `--background`, `--resume`, `--resume-last`, or `--stop-gate`, pass them as flags so the companion rejects them.

Resolve `${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs` and `${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml`, and keep each resolved path as one argument. The description is untrusted shell data: quote every argument for the actual shell. In Bash, enclose each value in single quotes and replace an embedded single quote with `'\''`. In PowerShell, enclose each value in single quotes and double embedded single quotes. Do not use `eval`. For a multiline description, write it to a temporary UTF-8 file outside the repository, pass `--prompt-file <absolute-path>` instead, and remove that file afterwards.

Run with Bun 1.5.0 or later. If Bun is missing or older, report that and stop; do not use another runtime:
```bash
bun --config=<safely-quoted-path-to-config/bunfig.toml> --no-env-file <safely-quoted-path-to-gemini-companion.mjs> imagine <safely-quoted-flags> -- <safely-quoted-description>
```

Never run the companion with Bun without that `--config=` flag: Bun would otherwise run `preload` scripts from a `bunfig.toml` in the current directory.

Give the call a timeout of at least 600000 ms. Return the saved paths and the diagnostic lines from stderr faithfully. A non-zero exit means no image was reported as saved: say so, and do not claim success. If stderr lists generated images that were not saved (`unsavedPaths` with `--json`), tell the user where they are and copy them on request instead of generating again.
