# 変更履歴

## 未リリース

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
