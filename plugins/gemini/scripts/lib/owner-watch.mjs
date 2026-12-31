// companion が強制終了されたときに agy を止める見張り。
// 標準入力で agy の pid を受け取り、"done" が届かないまま入力が閉じたら、プロセスツリーを止める。
import process from "node:process";
import { killProcessTree } from "./agy.mjs";
// companion と同じシグナルを受けても、agy の停止を見届けるまで終わらない。
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => { });
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin)
    input += chunk;
const [pid, state] = input.split("\n");
if (/^\d+$/.test(pid ?? "") && state !== "done")
    killProcessTree(Number(pid));
process.exit(0);
