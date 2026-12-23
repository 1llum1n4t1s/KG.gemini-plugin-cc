# リポジトリ作業規約

- 利用者向け手順は [README.md](README.md)、不変条件と限界は [DESIGN.md](DESIGN.md) を参照する。
- 配布実装は `plugins/gemini/`。TypeScript の正本は `.mts`。`.mjs` は `bun run build` の生成物で直接編集せず、Git で管理する。
- ランタイムは配布・開発とも Bun 1.5.0 以降だけ。Node.js は使わない。PowerShell・Windows バッチは実装に使わない。
- 実装変更後は `bun run build`、`bun run check-generated`、`bun run test`、`bun run check-version` を実行する。
- テストは fake agy とリポジトリ外の一時ディレクトリを使う。実物の `agy` は呼ばない。
- 読み取り専用の 4 層（DESIGN.md）を弱める変更をしない。
