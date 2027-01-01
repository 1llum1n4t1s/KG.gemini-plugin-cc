---
name: source-command-imagine
description: Explicitly ask Gemini to generate an image and save it in the workspace.
disable-model-invocation: true
---

# Imagine with Gemini

Read [the shared runtime contract](../../references/codex-runtime.md). Require an image description. Run `bun "--config=<plugin-root>/config/bunfig.toml" --no-env-file <plugin-root>/scripts/gemini-companion.mjs imagine --json <flags> -- <description1argv>` once in the foreground as specified in that contract. Pass the description verbatim; do not rewrite, translate, or extend it. Images use the quota of the account that `agy` is signed in to, so do not retry on your own.

- Preserve explicit `--model`, `--aspect <w:h>`, `--output <dir>`, `--image <path>`, and `--cwd` values. `--model` selects the model that drives the run, not the image model, which `agy` chooses.
- `--output` is a directory inside the workspace (default: `gemini-imagine/`). `agy` chooses the file name and format, so read the saved paths from `images`.
- Pass each reference image, or the image to edit, as `--image <path>` (repeatable; PNG, JPEG, or WebP). Relative paths are resolved from the `--cwd` workspace, a file outside the workspace is also accepted, and the original is not changed. Never add a file that the user did not refer to.
- A non-zero exit means no image was reported as saved. If the result lists `unsavedPaths`, tell the user where those files are and copy them on request instead of generating again.
