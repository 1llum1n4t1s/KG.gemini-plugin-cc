# 設計

Claude Code から Google Antigravity CLI（`agy`）を読み取り専用で呼ぶ。例外は、ファイルの編集を許す `task --write`（`/gemini:rescue`）と、画像の保存を `companion` が行う画像生成（`imagine`）の 2 つである。`companion` が 1 回の前景実行を所有し、状態ファイル・常駐プロセス・hook は持たない。Claude Code の外からは、同じ `companion` を呼ぶ MCP サーバー（`gemini-mcp`）で使える。

## 流れ

1. 引数を解析し、受け付けないフラグはここで失敗にする。
2. ワークスペースの agent 設定を検査する。
3. 依頼文を組み立てる（review と adversarial-review はコミット済みの差分、audit と task はファイル一覧と読み方の案内）。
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

cwd の中のファイルの作成と編集だけを許す。git リポジトリでないとき、cwd が保護するディレクトリ（`.git`・`.gemini`・`.agents` とその別名）の中のときは起動しない。ほかのコマンドは `--write` を受け付けない。以下の `agy` の動作は 1.6.3（Windows）で確認した。

- **層 A:** `write_file(*)` の deny は allow より優先され、編集がすべて止まる。そのため外し、代わりに cwd 直下の保護するディレクトリへの `write_file` を拒否する。コマンド・URL・MCP の拒否は残す。allow は書かない。cwd の中は `agy` の既定で書け、外は承認が要る操作になり、ヘッドレスでは断られる。allow を書くと、`.env` などに対する `agy` 自身の保護も外れる。
- **層 B:** 変えない。
- **層 C:** `write_file` と `edit_file` を追加で許す。パスが cwd と今回の `brain` の外か、保護するディレクトリの中（どの深さでも）なら `outsideWrites` に入れて未完了にする。書いた場所が分からないときも未完了にする。
- **層 D:** cwd の中のファイルの差は `changedFiles` に、それ以外（cwd の外のファイル、HEAD、index、git の設定と hook）は `workspaceChanges` に分け、後者があれば未完了にする。どちらも元には戻さない。

承認が要る操作が断られると、`agy` は会話を途中で終えながら `SUCCESS` を返す。これは `approvalStops` に入れ、読み取り専用の実行も含めて未完了にする。

シェルを許さないので、モデルはテストの実行もファイルの削除・改名もできない。コマンドの書き込み先は制限できず、層 C でも追えないためである。

## 画像生成（imagine）

`agy` は画像生成を内蔵のサブエージェント `image-generator` に任せ、画像を `~/.gemini/antigravity-cli/brain/<sessionId>` の直下に保存する（1.5.32 で確認。画像モデルは `gemini-nano-banana-3` で、選ぶ手段は無い）。層 C のままでは必ず未完了になるため、`imagine` に限って次のように変える。review・audit・task の 4 層は変えない。

- 層 A はそのまま使う。層 D もワークスペースに対して行い、差があれば画像を保存しない。
- 層 C は `generate_image`・`wait`・`send_message`（サーバーの混雑などで失敗したとき、親が `image-generator` へ再試行を頼むのに使う。1.5.32 で確認）と、種類が `image-generator` だけの `invoke_subagent` を追加で許す。種類が分からないもの、他の種類が混ざるもの、`define_subagent` は許可外のままにする。
- サブエージェントの中の操作は追えないので、cwd を空の一時ディレクトリにし、ワークスペースの場所もファイル一覧も渡さない。読み取りを許す場所もそこだけにする。層 B はその一時ディレクトリから、それを含む git ルートまでに対して行う。一時ディレクトリは終了時に消す。
- 参照画像（`--image`）は、先頭のバイトで画像と確かめてから `reference-<番号>` の名前で空の一時ディレクトリへコピーし、そのパスだけを依頼文に書く。元のファイルの場所は渡さず、名前だけを添える。モデルは `image-generator` に `generate_image` の `ImagePaths` として渡させる（1.6.3 で、渡るところまで確認。画像生成の利用枠が尽き、生成結果は未確認）。利用者が名指ししたファイルなので、ワークスペースの外でも受け付ける。渡せないときは、参照なしで生成させない。
- 画像は `companion` が `--output` へコピーする。保存先は、リンクをたどった先がワークスペースの内側で `.git` の外にあることを起動前に確かめる。既存のファイルは上書きしない。
- 画像かどうかは拡張子ではなく先頭のバイトで判定する（PNG・JPEG・WebP）。作り直しの途中の画像も残るため、応答がファイル名を挙げていればそれだけを保存する。
- 完了の条件を満たさないときは保存せず、`status` を `failed` か未完了にし、生成済みの画像の場所を `unsavedPaths` で、会話の場所を `artifactDirectory` で示す。

## プロセスの所有

companion は `agy` を 1 つ起動し、期限・シグナル・結果を返した後の居残り（10 秒）でプロセスツリーを止める。POSIX では `agy` の終了時にも、残った子孫をプロセスグループごと止める。companion が強制終了されたときのために、切り離した見張り（`owner-watch`）を 1 つ起動する。見張りは標準入力で `agy` の pid を受け取り、終了の知らせ（`done`）が届かないまま入力が閉じたら、そのツリーを止めて終わる。

## 失敗の理由

結果が無いか失敗したときは、`agy` の stderr の末尾（`AGY_ERROR:` の行があればそれだけ）を `error.message` に含める。`agy` のエラー文から、期限切れ（`timeout`）・未サインイン（`not-authenticated`）・利用枠切れ（`quota-exhausted`）を区別し、次にすることを添える。文面は `agy` 1.6.4 の内蔵の文言に合わせたもので、実際に起こして確かめてはいない。モデルの回答は判定に使わない。

## MCP サーバー（gemini-mcp）

stdio の MCP サーバーで、依存パッケージは無い。ツールは `review`・`adversarial_review`・`audit`・`rescue`・`imagine`・`setup` で、呼び出しごとに companion を子プロセスとして 1 回動かし、標準出力と標準エラーを返す。終了コードが 0 でなければ `isError` にする。守りと完了の条件は companion のものをそのまま使い、サーバーでは緩めない。

- 引数はサーバーで検査し、配列のまま companion へ渡す。依頼文と画像の説明は標準入力で渡す。
- 時間切れ（既定 590 秒、`GEMINI_MCP_TIMEOUT_SECONDS`）・取り消し・切断では、IPC を切って companion に `agy` を止めさせる。10 秒で終わらなければツリーごと強制終了する。サーバー自体が消えたときも IPC が切れるので、同じ手順で止まる（Windows では companion も一緒に止まることがあり、その場合は imagine の一時ディレクトリが残る）。
- `agy` の期限はサーバーより 30 秒短くし、途中までの結果と理由を返せるようにする。`GEMINI_PLUGIN_TIMEOUT_SECONDS` がより短ければ、それを使う。
- 実行中は 15 秒ごとに進捗を通知する（クライアントが `progressToken` を渡したとき）。

## 起動する実行ファイル

- `agy` と `git` を PATH から探すときは、相対ディレクトリと、realpath がワークスペース（`.git` を持つ祖先、無ければ cwd）の内側になる項目を除く。そのため git 管理外のホームなどで実行すると、その下の PATH 項目も使わない。`AGY_BIN` は、Windows では `.exe` だけを受け付ける。
- Bun は作業フォルダーの `bunfig.toml` の `preload` をスクリプトより先に実行し、`--no-env-file` では止まらない。Bun で companion を起動するときは、同梱の `config/bunfig.toml` を `--config=<絶対パス>` で必ず指定する。

git の比較は object 間だけを使う。作業ツリーと比較するコマンドは clean/process filter を実行するため使わない。`GIT_DIR` などリポジトリの場所を変える環境変数は引き継がない。`--no-lazy-fetch` が要るので、git は 2.45 以降とする。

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
- 層 B の検査と `agy` の起動の間に作られた設定は検出できない。
- Windows では、`agy` が先に終了して子孫だけが残った場合、子孫を止められない（`turnStopUnconfirmed`）。
- companion と見張りが同時に強制終了されると、`agy` が残ることがある。
