---
name: run-kg-gemini-plugin-cc
description: KG.gemini-plugin-cc（Claude Code から Antigravity CLI を使うプラグイン）の companion の起動・実行・ビルド・テスト・動作確認。利用枠を使わずに review などを試すときに使う。
---

Bun で動く CLI（`plugins/gemini/scripts/gemini-companion.mjs`）。画面はない。`.claude/skills/run-kg-gemini-plugin-cc/driver.mjs` が fake agy と使い捨ての git リポジトリで動かす。パスはリポジトリ直下からの相対。

## セットアップとビルド

Bun 1.5.0 以降。`.mjs` は `.mts` からの生成物で Git 管理されている。

```bash
bun install --frozen-lockfile
bun run build
bun run check-generated
```

## 実行（driver）

```bash
bun .claude/skills/run-kg-gemini-plugin-cc/driver.mjs
```

`help`、`setup`、ブランチ差分の `review` を通し、`smoke OK` で終わる。

同じ環境で任意の引数を実行:

```bash
bun .claude/skills/run-kg-gemini-plugin-cc/driver.mjs run audit --json
```

## 実物の確認（利用枠を使わない範囲）

```bash
bun plugins/gemini/scripts/gemini-companion.mjs help
bun plugins/gemini/scripts/gemini-companion.mjs setup --json
```

`setup` は実物の agy のサインイン・モデル・利用量を読むだけ。`review`・`adversarial-review`・`audit`・`task`・`imagine` を driver なしで実行すると、コードが Google に送られ利用枠を使う。

## テスト

```bash
bun --no-env-file --no-install test ./tests/companion.test.mjs -t "help"
```
