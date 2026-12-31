# Gemini plugin for Claude Code

Use the Google Antigravity CLI (`agy`) from Claude Code to review code, audit a repository, delegate a task, or generate an image.

This project is derived from [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) by way of [KG.grok-plugin-cc](https://github.com/1llum1n4t1s/KG.grok-plugin-cc). It is **not affiliated with, endorsed by, or sponsored by Google**. See [NOTICE](NOTICE).

## Requirements

- The Antigravity CLI (`agy`), installed and signed in. The plugin was written against `agy` 1.5.32 to 1.6.3.
- Bun 1.5.0 or later.
- `git` 2.45 or later.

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
| `/gemini:adversarial-review` | Reviews the same committed diff, but challenges the approach, tradeoffs, and assumptions. |
| `/gemini:audit` | Audits the whole repository as it exists on disk. |
| `/gemini:rescue` | Delegates a task to Gemini. It can edit files in the repository when you ask for changes. |
| `/gemini:imagine` | Generates an image with Nano Banana, optionally from reference images, and saves it in the workspace. |

Claude can also run these commands itself. Their descriptions tell it to do so only when you, or a skill you started, ask for them; `setup` may also run when `agy` is missing or not signed in.

`review` and `adversarial-review` accept `--base <ref>`, `--model <slug>`, `--language <bcp47>`, and a free-form focus.

`rescue` accepts `--write`, `--model <slug>`, `--effort <level>`, and a task. With `--write`, Gemini can create and edit files under the current directory of a git repository. It cannot run commands, so it cannot run tests or delete or rename files:

```text
/gemini:rescue Find out why the login test is flaky
/gemini:rescue --write Fix the off-by-one error in src/range.ts
```

`imagine` accepts `--image <path>` (a reference image, or the image to edit; repeatable), `--output <dir>` (default: `gemini-imagine/` in the current directory), `--aspect <w:h>`, `--model <slug>`, and a description:

```text
/gemini:imagine --aspect 16:9 A cat walking on a beach at sunset
/gemini:imagine --image logo.png Change the background to light blue
```

`agy` chooses the image model and the file name. With `agy` 1.5.32 the image model was Nano Banana 3 (`gemini-nano-banana-3`). `--model` selects the model that drives the run, not the image model. Images count against the quota of the account that `agy` is signed in to. Reference images must be PNG, JPEG, or WebP files. They are sent to Google, and the originals are never changed.

## Companion CLI

Run it with Bun, from the repository you want to work on. `<plugin>` is the absolute path of `plugins/gemini` (or of the installed plugin).

```text
bun --config=<plugin>/config/bunfig.toml --no-env-file <plugin>/scripts/gemini-companion.mjs <command>
```

**Always pass `--config=` with the bundled empty `bunfig.toml`**. Without it, Bun runs the `preload` scripts of a `bunfig.toml` in the current directory before the companion starts, and `--no-env-file` does not stop that.

```text
setup  [--json]
review [--base <ref>] [--scope auto|branch] [--model <slug>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
adversarial-review  (same options as review)
audit  [--model <slug>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
task   [--write] [--model <slug>] [--effort none|low|medium|high|xhigh|max] [--cwd <dir>] [--prompt-file <path>] [--json] [-- prompt]
imagine [--image <path>]... [--output <dir>] [--aspect <w:h>] [--model <slug>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- description]
```

Add `--help` as the last option of any command to print this usage without starting `agy`.

All runs are in the foreground, and the model writes to the workspace only with `task --write`. For `imagine`, the companion itself copies the finished images into `--output`. `--background`, `--resume`, `--resume-last`, and `--stop-gate` are rejected, and so is `--write` for every other command.

Exit code `0` means the run completed. `1` means it failed or is incomplete: do not treat the answer as approval. Use `--json` to see the reason (`status`, `stopReason`, `error`, `unexpectedTools`, `outsideReads`, `outsideWrites`, `approvalStops`, `workspaceChanges`, `workspaceCheck`, `turnStopUnconfirmed`, `parseError`). For `task --write`, `changedFiles` lists the edited files that git can see; an incomplete run does not revert them. For `imagine`, `images` lists the saved files, `unsavedPaths` lists generated files that were not saved, and `artifactDirectory` is where `agy` keeps the originals.

## MCP server

`scripts/gemini-mcp.mjs` is a stdio MCP server for other clients, such as an MCP gateway. It offers `review`, `adversarial_review`, `audit`, `rescue`, `imagine`, and `setup`, and runs the companion once per call with the same protection and exit rules. Every tool takes `cwd`, an absolute path.

```json
{
  "command": "bun",
  "args": ["--config=<plugin>/config/bunfig.toml", "--no-env-file", "<plugin>/scripts/gemini-mcp.mjs"]
}
```

A run can take several minutes, so set the client's tool timeout to 600 seconds or more. The server stops a run after 590 seconds by default. Cancelling a call or closing the connection also stops `agy`.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `AGY_BIN` | Absolute path of the `agy` executable (an `.exe` file on Windows). |
| `GEMINI_PLUGIN_TIMEOUT_SECONDS` | Time limit for one run. Default: 1800. |
| `GEMINI_MCP_TIMEOUT_SECONDS` | Time limit for one MCP tool call. Default: 590. |

## Read-only protection and its limits

The plugin denies writes, shell commands, network fetches, and MCP tools through a settings file, refuses to start when the workspace contains agent configuration, checks every tool call against an allowlist, and compares the workspace before and after the run. It **cannot prevent** reads outside the workspace; it only detects them afterwards. `imagine` has to allow the image generation subagent, whose own tool calls are not checked, so it runs in an empty temporary directory instead of the workspace. `task --write` allows file edits under the current directory only: `agy` refuses other locations, except the system temporary directory, where a write is only detected afterwards. Edits to ignored files or inside submodules do not appear in `changedFiles`; they are listed separately in `unlistedWrites`, as reported by `agy`. See [DESIGN.md](DESIGN.md) for the full list of limits.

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
