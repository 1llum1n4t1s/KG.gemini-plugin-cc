# 設計

Claude Code から Google Antigravity CLI（`agy`）を読み取り専用で呼ぶ。例外は、ファイルの編集を許す `task --write`（`/gemini:rescue`）と、画像の保存を `companion` が行う画像生成（`imagine`）の 2 つである。1 つの `companion` が 1 回の実行を所有する。既定は前景で、`--background` では切り離した `companion` が同じ処理を 1 回だけ行う。常駐プロセスは持たない。Codex からは `codex-skills/`、その他のクライアントからは同じ `companion` を呼ぶ MCP サーバー（`gemini-mcp`）で使える。

## 流れ

1. 引数を解析し、受け付けないフラグはここで失敗にする。
2. ワークスペースの agent 設定を検査する。
3. 依頼文を組み立てる（review と adversarial-review は未コミットかコミット済みの差分、audit と task はファイル一覧と読み方の案内）。
4. 作業ツリーを記録し、`agy` を stream-json で 1 回起動して stdin に依頼文を 1 行書く。
5. イベントを集約し、ツール利用・終了状態・作業ツリーの差を判定する。

モデルはシェルを使えず、ディレクトリの一覧も検索もできない（`agy` 1.5.32 で確認）。そのためファイル一覧を依頼文に含め、`read_file` で読ませる。一覧は 64KiB で打ち切り、依頼文に明記して、利用者にも件数（`fileList`）と注意を出す。差分は 512KiB を超えると起動しない。バイナリは変わったことだけを載せる。

## 読み取り専用の不変条件

4 層すべてを保つ。`task --write` と `imagine` で変える点は、それぞれの節に書く。

- **A: deny 設定。** `config/read-only-settings.json` で書き込み・コマンド・URL・MCP を拒否する。
- **B: 起動前検査。** `agy` の cwd から git ルートまでの各ディレクトリに `.gemini/config.json` か、`.agents`（別名の `.agent`・`_agents`・`_agent` も同じ）の `hooks.json`・`mcp_config.json`・`plugins.json`・`plugins/<ディレクトリ>` があれば起動しない。別名と `plugins.json` は `agy` 1.6.4 の内蔵の説明文にあるもので、実際に読まれるかは試していない。
- **C: ツールの許可リスト。** `view_file`・`read_file`・`list_dir`・`grep_search`・`find_by_name`・`finish`・`search_web` 以外が使われたら未完了にする。例外は deny 設定による拒否（ERROR で、文面に `Matches user-configured deny rule` を含む）だけで、実行されていないので記録にとどめる。それ以外の ERROR は途中まで実行された可能性があるので許可外にする。サブエージェント（`invoke_subagent`・`define_subagent`・step_type `subagent`）は中の操作を追えないため、状態にかかわらず未完了にする。許可した読み取りのパスは、ERROR（読めていない）を除き、DONE にならないまま終わったものもワークスペース外か調べる。`view_file`・`read_file` が DONE なのにパスを読み取れなければ、許可外として扱う。
- **D: 前後照合。** HEAD・index・git の config と hooks と `info/exclude`・追跡ファイルと ignore されていない未追跡ファイルの種別・サイズ・更新時刻を比べる。差があれば未完了にする。元には戻さない。

読み取りを許す場所はワークスペース（git ルート、git 管理外は cwd）で、例外は `agy` が今回の会話用に作る `~/.gemini/antigravity-cli/brain/<sessionId>` だけである。他の会話の `brain` は外とみなす。sessionId が無いか、パスの 1 要素として使えないときは例外を設けない。

## 書き込みを許す実行（task --write）

cwd の中のファイルの作成と編集だけを許し、シェルは許さない。層ごとの変更点と理由は [docs/design/write-mode.md](docs/design/write-mode.md) にある。

## 画像生成（imagine）

サブエージェント内の操作は追えないため、空の一時ディレクトリで実行し、画像は `companion` が保存する。詳細は [docs/design/image-generation.md](docs/design/image-generation.md) にある。

## ジョブの記録と背景実行

実行はすべて、リポジトリの外の利用者データ領域にワークスペース別で記録する。`status`・`result`・`cancel` と `task --resume` はこの記録を使う。守りと完了の条件は前景と背景で変わらない。次の不変条件を保つ。

- 止めるのは、pid と開始時刻の両方が記録と一致するプロセスだけである。止まったことを確かめられなければ、取り消し済みにしない。`agy` の子孫が残っているかもしれない会話は再開しない。
- 記録の置き場がリンクなら使わない。消すのは、自分が作った名前のファイルだけである。
- 背景の依頼の全文は、実行が始まるまでしか保存しない。
- 壊れた記録や保存の失敗で、他のジョブや回答を失わない。
- 再開できるのは、同じワークスペースで記録した終わった会話だけである。書き込みの許可は引き継がない。

置き場・落ちたジョブの判定・再開の詳細は [docs/design/background-jobs.md](docs/design/background-jobs.md) にある。

## Claude Code との連携

SessionStart・SessionEnd・Stop の hook を持つ。停止時のレビューは既定で無効で、有効にしたワークスペースでだけ `agy` を起動し、1 回の停止につき 1 度しか Claude を続けさせない。`transfer` は Claude の会話の文章だけを `agy` の新しい会話へ渡す。詳細は [docs/design/claude-integration.md](docs/design/claude-integration.md) にある。

## プロセスの所有

companion は `agy` を 1 つ起動し、期限・シグナル・結果を返した後の居残り（10 秒）でプロセスツリーを止める。POSIX では `agy` の終了時にも、残った子孫をプロセスグループごと止める。companion が強制終了されたときのために、切り離した見張り（`owner-watch`）を 1 つ起動する。見張りは標準入力で `agy` の pid を受け取り、終了の知らせ（`done`）が届かないまま入力が閉じたら、そのツリーを止めて終わる。

## 失敗の理由

結果が無いか失敗したときは、`agy` の stderr の末尾（`AGY_ERROR:` の行があればそれだけ）を `error.message` に含める。`agy` のエラー文から、期限切れ（`timeout`）・未サインイン（`not-authenticated`）・利用枠切れ（`quota-exhausted`）を区別し、次にすることを添える。文面は `agy` 1.6.4 の内蔵の文言に合わせたもので、実際に起こして確かめてはいない。モデルの回答は判定に使わない。

## MCP サーバー（gemini-mcp）

呼び出しごとに companion を子プロセスとして 1 回動かし、守りと完了の条件は緩めない。引数の扱いと停止の手順は [docs/design/mcp-server.md](docs/design/mcp-server.md) にある。

## 起動する実行ファイル

- `agy` と `git` を PATH から探すときは、相対ディレクトリと、realpath がワークスペース（`.git` を持つ祖先、無ければ cwd）の内側になる項目を除く。そのため git 管理外のホームなどで実行すると、その下の PATH 項目も使わない。`AGY_BIN` は、Windows では `.exe` だけを受け付ける。
- Bun は作業フォルダーの `bunfig.toml` の `preload` をスクリプトより先に実行し、`--no-env-file` では止まらない。Bun で companion を起動するときは、同梱の `config/bunfig.toml` を `--config=<絶対パス>` で必ず指定する。

git の比較は object 間だけを使う。作業ツリーと比較するコマンドは clean/process filter を実行するため使わない。未コミットの差分の集め方は [docs/design/uncommitted-review.md](docs/design/uncommitted-review.md) にある。`GIT_DIR` などリポジトリの場所を変える環境変数は引き継がない。`--no-lazy-fetch` が要るので、git は 2.45 以降とする。

## 完了の条件

`agy` の status が `SUCCESS` で終了コード 0、かつ停止未確認・許可外ツール・ワークスペース外の読み取り・許していない場所への書き込み・承認待ちによる中断・作業ツリーの変化（`task --write` の `changedFiles` を除く）が無いこと。task はさらに、回答かファイルの変更があること。imagine はさらに、画像を 1 枚以上保存できたこと。review・adversarial-review・audit はさらに、構造化結果が有効で verdict が `incomplete` でないこと。それ以外は終了コード 1 で、有効な構造化結果があれば verdict を `incomplete` に書き換える。

## 限界

- ワークスペース外の読み取りは deny では防げず、事後に検出するだけである。読んだ内容はすでにモデルへ送られている。検出するのはツールのパス引数だけで、`search_web` に含まれた内容は検査しない。
- ignore されたパスとワークスペース外への書き込みは、層 D では検出できない。
- `task --write` でも、`agy` はシステムの一時ディレクトリへの書き込みを承認なしで許す。防げず、`outsideWrites` で検出するだけである。
- `task --write` が変えたファイルのうち、ignore されたものと、サブモジュールや入れ子のリポジトリの中のものは `changedFiles` に出ない。`agy` の報告をもとに `unlistedWrites` で示すが、`agy` は中断した会話で書いていないものも報告することがある。実行中に利用者が変えたファイルは、区別できずに `changedFiles` に入る。
- 層 B は git ルートより上と、利用者のホームにある `agy` の設定を調べない。git 管理外では cwd だけを調べる。
- 層 D は実行中に利用者や別のプロセスが行った変更も区別せず、差として報告する。
- git 管理外の task は作業ツリーを照合しない（`workspaceCheck: "skipped"`）。
- `imagine` のサブエージェントが行った操作は検査しない。ワークスペース外の読み取りがあっても検出できない。
- 未コミットの変更のうち、filter の対象や大きいファイルなどは差分に載せられず、`omittedFiles` で示すだけである。サブモジュールは、中に未コミットの変更があることだけを示す。
- 層 B の検査と `agy` の起動の間に作られた設定は検出できない。
- Windows では、`agy` が先に終了して子孫だけが残った場合、子孫を止められない（`turnStopUnconfirmed`）。
- companion と見張りが同時に強制終了されると、`agy` が残ることがある。背景のジョブなら `status` が知らせ、`cancel` で止められる。`agy` が先に終わって子孫だけが残ったときは、`cancel` は止めずに pid を示す。
- Windows の `cancel` は強制終了になる。`agy` が書いている途中のファイルは、途中の内容で残ることがある。
- ジョブの記録には依頼の先頭 96 字・回答・変えたファイルの名前が残る。暗号化はしない。
- 再開した会話には、前回までにモデルへ送った内容が残っている。前回読めた場所が今回の対象の外でも、その内容は消えない。
