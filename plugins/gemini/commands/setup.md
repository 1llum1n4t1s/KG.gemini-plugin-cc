---
description: Check Antigravity CLI installation, sign-in, models, and usage. Use it when the user, or a skill the user started, asks for this check, or when another gemini command reports that agy is missing or not signed in.
allowed-tools: Bash(bun:*)
---

Run the setup check and report all checks faithfully. Run it with Bun 1.5.0 or later on Windows, macOS, and Linux. If Bun is missing or older, report that and stop; do not use another runtime:

```bash
bun --config="${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" setup
```

Never run the companion with Bun without that `--config=` flag: Bun would otherwise run `preload` scripts from a `bunfig.toml` in the current directory.

Follow the helper's install and sign-in guidance; do not install or authenticate automatically.

Allow at least 120000 ms. Report failure or timeout without claiming completion.
