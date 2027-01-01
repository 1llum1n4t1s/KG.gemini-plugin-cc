# 変更履歴

## 未リリース

- `review`・`adversarial-review`・`audit`・`rescue`（`task`）に `--background` と `--wait` を追加しました。背景で始めた仕事は、新しい `/gemini:status`・`/gemini:result`・`/gemini:cancel` で確認・取得・取り消しができます。**前景の実行も、依頼の先頭と回答を利用者のデータ領域に記録するようになりました**。
- `rescue`（`task`）に `--resume [id]`・`--resume-last`・`--fresh` を追加しました。同じリポジトリで行った前回の仕事の続きを頼めます。書き込みの許可は引き継ぎません。
- `/gemini:transfer` を追加しました。今の Claude Code の会話を、`agy` で続けられる会話として渡します。会話の文章は Google へ送られます。
- `/gemini:setup` に `--enable-review-gate` と `--disable-review-gate` を追加しました。有効にしたリポジトリでは、Claude が止まるたびに Gemini が変更を調べ、問題があれば作業を続けさせます。既定は無効です。
- Codex のプラグインとしても入れられるようにしました。
- CLI の表示を 9 言語（英語・日本語・中国語の簡体字と繁体字・韓国語・スペイン語・フランス語・ドイツ語・ブラジルのポルトガル語）に対応させました。`GEMINI_PLUGIN_LANGUAGE` で言語を指定できます。
- `review` と `adversarial-review` で、未コミットの変更（ステージ済み・未ステージ・未追跡）をレビューできるようにしました。**未コミットの変更があると、既定でそちらを対象にします**。これまでどおりコミット済みの差分だけを見るには `--scope branch` か `--base <ref>` を付けます。
- `review`・`adversarial-review`・`audit` で `--effort` を使えるようにしました。MCP サーバーでも `scope` と `effort` を渡せます。

## [1.1.0] — 2027-01-01

- Toolport などの MCP クライアントから使える MCP サーバー（`scripts/gemini-mcp.mjs`）を追加しました。`review`・`adversarial_review`・`audit`・`rescue`・`imagine`・`setup` を呼べます。
- 起動前の検査と `task --write` の保護に、`agy` の設定フォルダーの別名（`.agent`・`_agents`・`_agent`）と `plugins.json` を加えました。
- companion が強制終了されても、`agy` が動き続けないようにしました。
- 失敗したときに `agy` が出した理由を表示し、期限切れ・未サインイン・利用枠切れを区別するようにしました。
- 回答が空の `task` を完了として扱わないようにしました。
- `imagine` で画像を保存できなかったとき、`status` を `failed` にし、生成済みの画像の場所を `unsavedPaths` で返すようにしました。
- ファイル一覧を打ち切ったとき、利用者にも知らせるようにしました。
- バイナリの変更を含むブランチが、差分の上限を超えてレビューできなくなる問題を直しました。
- 場所の分からないファイルの読み取りを、未完了として扱うようにしました。
- git の環境変数（`GIT_DIR` など）や色の設定で、レビューの対象や差分が変わらないようにしました。git が古いときは、その旨を表示します。
- サブモジュールの変更が、`.gitmodules` の `ignore` の設定によって知らせずに対象から外れる問題を直しました。
- `agy` が途中で終わったと報告した回答を、完了として扱わないようにしました。
- `setup` が `agy` の版を表示し、中断したらすぐ終わるようにしました。

## [1.0.2] — 2026-12-23

- `task --help` のようにコマンドの後ろへ `--help` / `-h` を付けると、依頼文として Gemini に送らず、使い方を表示するようにしました。

## [1.0.1] — 2026-12-23

- `/gemini:adversarial-review` を追加しました。コミット済みのブランチ差分について、実装の方針・設計の選択・前提を疑う観点でレビューします。
- `/gemini:rescue` と companion の `task --write` を追加しました。作業を Gemini に任せ、頼んだ場合だけ git リポジトリの中のファイルを編集させます。シェルコマンドは使えないので、テストの実行やファイルの削除・改名はできません。
- 承認が要る操作を `agy` が断って途中で終わった実行を、完了ではなく未完了として扱うようにしました。
- `/gemini:imagine` と companion の `imagine` に `--image <path>` を追加しました。PNG・JPEG・WebP を参照画像や編集元として渡せます。繰り返して複数指定できます。
- 既存の `/gemini:setup`・`/gemini:review`・`/gemini:audit`・`/gemini:imagine` を、利用者の入力だけでなく Claude（ほかのスキルの工程を含む）からも呼び出せるようにしました。

## [1.0.0] — 2026-12-23

- 最初の公開版です。
- 動作に必要なランタイムを Bun 1.5.0 以降だけにしました。Node.js では動作を保証しません。
- 画像を生成してワークスペースに保存する `/gemini:imagine` と、companion の `imagine` サブコマンドを追加しました。画像モデルは `agy` が選びます（1.5.32 では Nano Banana 3）。

## [0.1.0]

- 最初の版。`/gemini:setup`・`/gemini:review`（コミット済みのブランチ差分のみ）・`/gemini:audit` と、companion の `task` サブコマンドを追加しました。いずれも読み取り専用で、前景で実行します。
