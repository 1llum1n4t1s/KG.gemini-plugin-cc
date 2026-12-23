# Gemini plugin for Claude Code

Use the Google Antigravity CLI (`agy`) from Claude Code to review code, audit a repository, ask a read-only question, or generate an image.

This project is derived from [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) by way of [KG.grok-plugin-cc](https://github.com/1llum1n4t1s/KG.grok-plugin-cc). It is **not affiliated with, endorsed by, or sponsored by Google**. See [NOTICE](NOTICE).

## Requirements

- The Antigravity CLI (`agy`), installed and signed in. The plugin was written against `agy` 1.5.32.
- Bun 1.5.0 or later.
- `git`.

## Install

```text
/plugin marketplace add 1llum1n4t1s/KG.gemini-plugin-cc
/plugin install gemini@kagayoi-gemini
/gemini:setup
```

## Commands

| Command | What it does |
| --- | --- |
| `/gemini:setup` | Checks the executable and sign-in, and prints the available models and usage. |
| `/gemini:review` | Reviews the **committed** branch diff only. Uncommitted changes are not reviewed. |
| `/gemini:audit` | Audits the whole repository as it exists on disk. |
| `/gemini:imagine` | Generates an image with Nano Banana and saves it in the workspace. |

`review` accepts `--base <ref>`, `--model <slug>`, `--language <bcp47>`, and a free-form focus.

`imagine` accepts `--output <dir>` (default: `gemini-imagine/` in the current directory), `--aspect <w:h>`, `--model <slug>`, and a description:

```text
/gemini:imagine --aspect 16:9 A cat walking on a beach at sunset
```

`agy` chooses the image model and the file name. With `agy` 1.5.32 the image model was Nano Banana 3 (`gemini-nano-banana-3`). `--model` selects the model that drives the run, not the image model. Images count against the quota of the account that `agy` is signed in to. Reference images and editing are not supported.

## Companion CLI

Run it with Bun, from the repository you want to work on. `<plugin>` is the absolute path of `plugins/gemini` (or of the installed plugin).

```text
bun --config=<plugin>/config/bunfig.toml --no-env-file <plugin>/scripts/gemini-companion.mjs <command>
```

**Always pass `--config=` with the bundled empty `bunfig.toml`**. Without it, Bun runs the `preload` scripts of a `bunfig.toml` in the current directory before the companion starts, and `--no-env-file` does not stop that.

```text
setup  [--json]
review [--base <ref>] [--scope auto|branch] [--model <slug>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
audit  [--model <slug>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
task   [--model <slug>] [--effort none|low|medium|high|xhigh|max] [--cwd <dir>] [--prompt-file <path>] [--json] [-- prompt]
imagine [--output <dir>] [--aspect <w:h>] [--model <slug>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- description]
```

All runs are in the foreground, and the model never writes to the workspace. For `imagine`, the companion itself copies the finished images into `--output`. `--write`, `--background`, `--resume`, `--resume-last`, and `--stop-gate` are rejected.

Exit code `0` means the run completed. `1` means it failed or is incomplete: do not treat the answer as approval. Use `--json` to see the reason (`status`, `stopReason`, `error`, `unexpectedTools`, `outsideReads`, `workspaceChanges`, `parseError`). For `imagine`, `images` lists the saved files, and `artifactDirectory` is where `agy` keeps the originals.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `AGY_BIN` | Absolute path of the `agy` executable. |
| `GEMINI_PLUGIN_TIMEOUT_SECONDS` | Time limit for one run. Default: 1800. |

## Read-only protection and its limits

The plugin denies writes, shell commands, network fetches, and MCP tools through a settings file, refuses to start when the workspace contains agent configuration, checks every tool call against an allowlist, and compares the workspace before and after the run. It **cannot prevent** reads outside the workspace; it only detects them afterwards. `imagine` has to allow the image generation subagent, whose own tool calls are not checked, so it runs in an empty temporary directory instead of the workspace. See [DESIGN.md](DESIGN.md) for the full list of limits.

File contents that the model reads, and the diff and file list in the prompt, are sent to the model provider through `agy`.

## Development

```text
bun install --frozen-lockfile
bun run build
bun run check-generated
bun run test
bun run check-version
```

The tests use a fake `agy` and temporary repositories. They never call the real CLI.

## License

Apache-2.0. See [LICENSE](LICENSE).
