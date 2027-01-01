---
description: Check Antigravity CLI installation, sign-in, models, and usage, and turn the stop-time review gate on or off. Use it when the user, or a skill the user started, asks for this check, or when another gemini command reports that agy is missing or not signed in.
argument-hint: '[--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(bun:*)
---

Raw slash-command arguments:
`$ARGUMENTS`

Run the setup check and report all checks faithfully. Run it with Bun 1.5.0 or later on Windows, macOS, and Linux. If Bun is missing or older, report that and stop; do not use another runtime:

```bash
bun --config="${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" setup [--enable-review-gate|--disable-review-gate]
```

Pass `--enable-review-gate` or `--disable-review-gate` only when the user gave it. No other arguments are needed. The gate belongs to this repository and is off by default. While it is on, every time Claude stops, a Gemini review sends Claude's last answer and the uncommitted changes to Google and uses the user's quota. Say so when you turn it on.

Never run the companion with Bun without that `--config=` flag: Bun would otherwise run `preload` scripts from a `bunfig.toml` in the current directory.

Follow the helper's install and sign-in guidance; do not install or authenticate automatically.

Allow at least 120000 ms. Report failure or timeout without claiming completion.
