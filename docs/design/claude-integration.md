# Claude Code との連携（hook・停止時のレビュー・会話の引き継ぎ）

全体の構成と読み取り専用の不変条件（層 A〜D）は [DESIGN.md](../../DESIGN.md) を参照する。

## hook

`hooks/hooks.json` は Claude Code だけが使う。companion と同じく、同梱の `config/bunfig.toml` を `--config` で渡し、`--no-env-file` を付けて Bun で起動する。Codex は `hooks/hooks.json` を既定で読むので、`.codex-plugin/plugin.json` で空の `hooks/codex-hooks.json` を指定して置き換える。

| hook | すること |
| --- | --- |
| SessionStart | セッションの ID、会話の記録の場所、プラグインのデータの場所を、`CLAUDE_ENV_FILE` を通して以後の Bash へ渡す |
| SessionEnd | そのセッションのジョブを、どのワークスペースのものも止めて記録を消す。与えられる時間が 1.5 秒なので、切り離したプロセスに任せて 0.9 秒で返る。止まったと確かめられないジョブの記録は残す |
| Stop | 停止時のレビューが有効なら行う。無効なら設定を読むだけで、`agy` は起動しない |

## 停止時のレビュー

`setup --enable-review-gate` で、そのワークスペースだけ有効になる。既定は無効である。

- `stop_hook_active` が真なら何もしない。Claude を止めるのは 1 回の停止につき 1 度だけで、無限に続かない。
- 直前の Claude の回答と未コミットの変更を依頼文に載せ、companion の `task --json` を読み取り専用で 1 回動かす。`agy` は git を実行できないので、差分は hook が集める。
- 回答に `BLOCK:` で始まる文があれば、その行の残りを理由にして Claude を続けさせる。`ALLOW:` だけなら止まらせる。調べる前の発話が改行なしで前に付くことがあるので、行の先頭だけでなく文の先頭（`.`・`。`・`!`・`？` などの直後）も認める。文の途中の言及は印とみなさない。最後のツール呼び出しより後の発話（`task --json` の `closingMessage`）が印で始まるときは、それだけで決める。どちらも無いとき、失敗したとき、時間切れのときは、理由を添えて 1 度だけ続けさせる。`agy` が見つからないときは、標準エラーで知らせて止まらせる。
- 期限は `agy` が 13 分、companion が 14 分、hook が 15 分の順に切れる。

## 会話の引き継ぎ（transfer）

`agy` には Claude Code の会話を取り込む機能が無い。そのため、会話の文章を依頼文に載せた読み取り専用の実行を 1 回行い、できた会話の ID と `agy --conversation <id>` を示す。

- 読むのは、リンクをたどった実体が `~/.claude/projects` の中にある `.jsonl` だけである。`--source` が無ければ、SessionStart の hook が渡した今のセッションの記録を使う。
- 取り出すのは、利用者が入力した文章と Claude の文章だけである。ツールの入出力、思考、システムの注入文、圧縮の要約、サブエージェントの分、画像は除く。利用者が始めたのではないターン（`turnOrigin` があり、`human`・`sdk` 以外のもの。通知、自動の継続、別のセッションからの連絡など）の項目も除く。`system-reminder`・`artifact-view-context`・`side-sessions-event`・`ci-monitor-event`・`ide_selection`・`ide_opened_file` は、その部分だけを除く。スラッシュコマンドは入力した形に戻す。
- 上限は 256KiB で、超えるときは古い発言から省き、依頼文と出力の両方に明記する。
- 巻き戻して消した発言も記録には残っているので、含まれることがある。
- 内容は Google へ送られる。モデルから自動では呼ばせない（`disable-model-invocation: true`）。

## 表示言語

CLI の文言は 9 言語（`scripts/locales/*.json`）で、`GEMINI_PLUGIN_LANGUAGE`・`LC_ALL`・`LC_MESSAGES`・`LANG`・OS の設定の順に決める。対応しない言語は英語にする。JSON のキー、`status`・`verdict`・`classification` の値、モデルへの依頼文、`ALLOW:`・`BLOCK:` は訳さない。レビューの文章の言語は、これとは別に `--language` で指定する。
