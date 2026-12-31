# MCP サーバー（gemini-mcp）

全体の構成と読み取り専用の不変条件（層 A〜D）は [DESIGN.md](../../DESIGN.md) を参照する。

stdio の MCP サーバーで、依存パッケージは無い。ツールは `review`・`adversarial_review`・`audit`・`rescue`・`imagine`・`setup` で、呼び出しごとに companion を子プロセスとして 1 回動かし、標準出力と標準エラーを返す。終了コードが 0 でなければ `isError` にする。守りと完了の条件は companion のものをそのまま使い、サーバーでは緩めない。

- 引数はサーバーで検査し、配列のまま companion へ渡す。依頼文と画像の説明は標準入力で渡す。
- 時間切れ（既定 590 秒、`GEMINI_MCP_TIMEOUT_SECONDS`）・取り消し・切断では、IPC を切って companion に `agy` を止めさせる。10 秒で終わらなければツリーごと強制終了する。サーバー自体が消えたときも IPC が切れるので、同じ手順で止まる（Windows では companion も一緒に止まることがあり、その場合は imagine の一時ディレクトリが残る）。
- `agy` の期限はサーバーより 30 秒短くし、途中までの結果と理由を返せるようにする。`GEMINI_PLUGIN_TIMEOUT_SECONDS` がより短ければ、それを使う。
- 実行中は 15 秒ごとに進捗を通知する（クライアントが `progressToken` を渡したとき）。
