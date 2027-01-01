# Gemini plugin for Claude Code and Codex

Use the Google Antigravity CLI (`agy`) from Claude Code or Codex to review code, audit a repository, delegate a task, or generate an image.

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

In Codex:

```text
codex plugin marketplace add 1llum1n4t1s/KG.gemini-plugin-cc
codex plugin add gemini@kagayoi-gemini
```

Codex offers the same functions as skills, such as `gemini:source-command-review`, except `transfer` and the stop-time review gate, which need Claude Code.

## Commands

| Command | What it does |
| --- | --- |
| `/gemini:setup` | Checks the executable and sign-in, and prints the available models and usage. Also turns the stop-time review gate on or off. |
| `/gemini:review` | Reviews your uncommitted changes (staged, unstaged, and untracked files) if there are any, and otherwise the committed branch diff. |
| `/gemini:adversarial-review` | Reviews the same changes, but challenges the approach, tradeoffs, and assumptions. |
| `/gemini:audit` | Audits the whole repository as it exists on disk. |
| `/gemini:rescue` | Delegates a task to Gemini. It can edit files in the repository when you ask for changes. |
| `/gemini:imagine` | Generates an image with Nano Banana, optionally from reference images, and saves it in the workspace. |
| `/gemini:status` | Lists the active and recent jobs of this repository, or shows one job. |
| `/gemini:result` | Shows the stored answer of a finished job. |
| `/gemini:cancel` | Stops an active job. |
| `/gemini:transfer` | Passes the current Claude Code conversation to a new Gemini conversation that you can continue. |

Claude can also run the first six commands itself. Their descriptions tell it to do so only when you, or a skill you started, ask for them; `setup` may also run when `agy` is missing or not signed in. `status`, `result`, `cancel`, and `transfer` run only when you type them.

`review` and `adversarial-review` accept `--scope auto|working-tree|branch`, `--base <ref>`, `--model <slug>`, `--effort <level>`, `--language <bcp47>`, and a free-form focus. `audit` accepts the same options except `--scope` and `--base`. The result names what was reviewed. To review committed changes while you have uncommitted ones, pass `--scope branch` or `--base <ref>`:

```text
/gemini:review
/gemini:review --scope branch
/gemini:review --base develop --effort high Check the error handling
```

A review of uncommitted changes leaves out the contents of some files and lists them in the output: untracked files over 512 KiB, tracked files over 32 MiB, changes beyond 256 MiB in total, linked folders, nested repositories, submodules with a new commit or uncommitted changes, and files that use a git content filter such as Git LFS or git-crypt.

`rescue` accepts `--write`, `--resume [<id>]`, `--resume-last`, `--fresh`, `--model <slug>`, `--effort <level>`, and a task. With `--write`, Gemini can create and edit files under the current directory of a git repository. It cannot run commands, so it cannot run tests or delete or rename files:

```text
/gemini:rescue Find out why the login test is flaky
/gemini:rescue --write Fix the off-by-one error in src/range.ts
/gemini:rescue --resume Now check the other callers
```

Every task is a new conversation unless you resume one. `--resume` and `--resume-last` continue the latest finished task of this session, and `--resume <id>` continues the one with that job ID or conversation ID. Only conversations recorded in the same repository can be resumed. Write access is not carried over: add `--write` again if the follow-up has to edit files.

`imagine` accepts `--image <path>` (a reference image, or the image to edit; repeatable), `--output <dir>` (default: `gemini-imagine/` in the current directory), `--aspect <w:h>`, `--model <slug>`, and a description:

```text
/gemini:imagine --aspect 16:9 A cat walking on a beach at sunset
/gemini:imagine --image logo.png Change the background to light blue
```

`agy` chooses the image model and the file name. With `agy` 1.5.32 the image model was Nano Banana 3 (`gemini-nano-banana-3`). `--model` selects the model that drives the run, not the image model. Images count against the quota of the account that `agy` is signed in to. Reference images must be PNG, JPEG, or WebP files. They are sent to Google, and the originals are never changed.

### Background jobs

`review`, `adversarial-review`, `audit`, and `rescue` run in the foreground by default. With `--background` they start as a separate job and return at once:

```text
/gemini:audit --background
/gemini:status
/gemini:result
/gemini:cancel audit-mjv3k2-1a2b3c
```

`/gemini:status <id> --wait` waits for a job for up to 240 seconds; change that with `--timeout-ms`. Without an ID, `status` shows the jobs of the current session, and `--all` shows every job of the repository. `cancel` stops only processes that it can identify as the job's own. If it cannot confirm that they and the programs they started have stopped, it says so and lists the processes that may be left over, which can include unrelated ones. Until that is settled, the conversation cannot be resumed: end the processes of that job or restart the computer, then run `cancel` again. If the listed processes have nothing to do with the job, run `cancel <id> --ignore-leftovers`, which stops nothing and only allows the conversation again. You can also start a new conversation with `--fresh`.

Jobs that belong to a Claude Code session are stopped, and their records deleted, when that session ends, including those started in another repository. A conversation can still be continued with `agy --conversation <id>`.

### Stop-time review gate

`/gemini:setup --enable-review-gate` turns on a review each time Claude stops in this repository; `--disable-review-gate` turns it off. It is off by default. Gemini gets Claude's last answer and the uncommitted changes, and if it finds a problem that should be fixed first, Claude continues with that reason. It sends Claude back at most once per stop. Every review uses your quota and can take several minutes, so turn it on only where you want that.

### Transferring a conversation

`/gemini:transfer` passes the current conversation to a new Gemini conversation and prints its ID, `agy --conversation <id>`, and how to continue it with `/gemini:rescue --resume`. `--source <claude-jsonl>` selects another transcript inside `~/.claude/projects`.

**The text of the conversation is sent to Google.** Only what you and Claude wrote is included, not tool calls, tool results, reasoning, or subagents. Messages that you rewound may still be included. If the conversation exceeds 256 KiB, the oldest messages are left out, and the output says how many.

## Companion CLI

Run it with Bun, from the repository you want to work on. `<plugin>` is the absolute path of `plugins/gemini` (or of the installed plugin).

```text
bun --config=<plugin>/config/bunfig.toml --no-env-file <plugin>/scripts/gemini-companion.mjs <command>
```

**Always pass `--config=` with the bundled empty `bunfig.toml`**. Without it, Bun runs the `preload` scripts of a `bunfig.toml` in the current directory before the companion starts, and `--no-env-file` does not stop that.

```text
setup  [--enable-review-gate|--disable-review-gate] [--json]
review [--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <slug>] [--effort <level>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
adversarial-review  (same options as review)
audit  [--wait|--background] [--model <slug>] [--effort <level>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
task   [--wait|--background] [--write] [--resume [<id>]|--resume-last|--fresh] [--model <slug>] [--effort <level>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- prompt]
imagine [--image <path>]... [--output <dir>] [--aspect <w:h>] [--model <slug>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- description]
transfer [--source <claude-jsonl>] [--model <slug>] [--effort <level>] [--cwd <dir>] [--json]
status [job-id] [--wait] [--timeout-ms <ms>] [--all] [--cwd <dir>] [--json]
result [job-id] [--cwd <dir>] [--json]
cancel [job-id] [--ignore-leftovers] [--cwd <dir>] [--json]
```

`<level>` is `none`, `low`, `medium`, `high`, `xhigh`, or `max`. Add `--help` as the last option of any command to print this usage without starting `agy`.

The model writes to the workspace only with `task --write`. For `imagine`, the companion itself copies the finished images into `--output`. Commands reject the options that they do not support, such as `--background` and `--resume` for `imagine`.

With `--background`, exit code `0` means only that the job started. `status` and `result` print the stored state and exit with `0` even if that job failed, so check `job.status` in their `--json` output.

Exit code `0` means the run completed. `1` means it failed or is incomplete: do not treat the answer as approval. Use `--json` to see the reason (`status`, `stopReason`, `error`, `unexpectedTools`, `outsideReads`, `outsideWrites`, `approvalStops`, `workspaceChanges`, `workspaceCheck`, `turnStopUnconfirmed`, `parseError`). `omittedFiles` lists uncommitted files that the reviewed diff leaves out. For `task --write`, `changedFiles` lists the edited files that git can see; an incomplete run does not revert them. For `imagine`, `images` lists the saved files, `unsavedPaths` lists generated files that were not saved, and `artifactDirectory` is where `agy` keeps the originals.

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
| `GEMINI_PLUGIN_LANGUAGE` | Display language: `de`, `en`, `es`, `fr`, `ja`, `ko`, `pt-BR`, `zh-CN`, or `zh-TW`. By default it follows `LC_ALL`, `LC_MESSAGES`, `LANG`, and then the OS. It does not change the language of reviews; use `--language` for that. |
| `GEMINI_COMPANION_DATA` | Absolute path of the directory for job records. The plugin sets it in Claude Code sessions. |

## Read-only protection and its limits

The plugin denies writes, shell commands, network fetches, and MCP tools through a settings file, refuses to start when the workspace contains agent configuration, checks every tool call against an allowlist, and compares the workspace before and after the run. It **cannot prevent** reads outside the workspace; it only detects them afterwards. `imagine` has to allow the image generation subagent, whose own tool calls are not checked, so it runs in an empty temporary directory instead of the workspace. `task --write` allows file edits under the current directory only: `agy` refuses other locations, except the system temporary directory, where a write is only detected afterwards. Edits to ignored files or inside submodules do not appear in `changedFiles`; they are listed separately in `unlistedWrites`, as reported by `agy`. See [DESIGN.md](DESIGN.md) for the full list of limits.

File contents that the model reads, and the diff and file list in the prompt, are sent to the model provider through `agy`. With uncommitted changes, the diff includes the contents of untracked files that `.gitignore` does not exclude.

Every run is recorded outside the repository so that `status`, `result`, and `--resume` work: the plugin's data directory in Claude Code, or a `gemini-companion` directory in the system temporary directory elsewhere. A record holds the first 96 characters of the request, the answer, and the names of changed files. The full request of a background job is stored only until the job starts. The latest 50 finished jobs of each repository are kept. If that directory is a link, it is not used and runs are not recorded. Records are not encrypted; on macOS and Linux only your user can read them.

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
