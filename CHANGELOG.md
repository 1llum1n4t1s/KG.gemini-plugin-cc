# 変更履歴

## 未リリース

- 動作に必要なランタイムを Bun 1.5.0 以降だけにしました。Node.js では動作を保証しません。
- 画像を生成してワークスペースに保存する `/gemini:imagine` と、companion の `imagine` サブコマンドを追加しました。画像モデルは `agy` が選びます（1.5.32 では Nano Banana 3）。

## [0.1.0]

- 最初の版。`/gemini:setup`・`/gemini:review`（コミット済みのブランチ差分のみ）・`/gemini:audit` と、companion の `task` サブコマンドを追加しました。いずれも読み取り専用で、前景で実行します。
