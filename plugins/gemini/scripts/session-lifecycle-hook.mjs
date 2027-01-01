#!/usr/bin/env bun
// SessionStart: セッションの ID と、会話の記録・プラグインのデータの場所を、以後の Bash へ渡す。
// SessionEnd: そのセッションのジョブを止めて、記録を消す。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { cancelJob, currentJobs } from "./lib/jobs.mjs";
import { PLUGIN_ROOT } from "./lib/paths.mjs";
import { DATA_ENV, hasRecords, isActive, listJobs, removeJob, SESSION_ENV, sessionWorkspaces } from "./lib/state.mjs";
import { TRANSCRIPT_ENV } from "./lib/transfer.mjs";
// SessionEnd の hook に許される時間は 1.5 秒。その中で返り、残りは切り離したプロセスに任せる。
const SESSION_END_WAIT_MS = 900;
function exportVariable(name, value) {
    const file = process.env.CLAUDE_ENV_FILE;
    if (!file || typeof value !== "string" || !value)
        return;
    const line = `export ${name}='${value.replaceAll("'", `'"'"'`)}'`;
    // SessionStart は再開・クリア・圧縮でも動くので、同じ値は足さない。
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (current.split(/\r?\n/).filter((entry) => entry.startsWith(`export ${name}=`)).at(-1) !== line)
        fs.appendFileSync(file, `${line}\n`);
}
/** 記録を探して止める処理は長くかかることがあるので、切り離したプロセスで行う。 */
async function endSession(session) {
    if (!session || !hasRecords())
        return;
    const child = spawn(process.execPath, [`--config=${path.join(PLUGIN_ROOT, "config", "bunfig.toml")}`, "--no-env-file", fileURLToPath(import.meta.url), "cleanup", session], { cwd: os.tmpdir(), detached: true, shell: false, windowsHide: true, stdio: "ignore" });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, SESSION_END_WAIT_MS);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    child.unref();
}
async function cleanUp(workspace, session) {
    await Promise.all(currentJobs(workspace).filter((job) => job.sessionId === session).map(async (job) => {
        try {
            if (isActive(job) || job.stopUnconfirmed)
                await cancelJob(workspace, job);
        }
        catch {
            // 止めたと確かめられないジョブは、後から探せるように記録を残す。
            const left = listJobs(workspace).find((item) => item.id === job.id);
            if (left && (isActive(left) || left.stopUnconfirmed))
                return;
        }
        removeJob(workspace, job.id);
    }));
}
async function main() {
    const [event, ended] = process.argv.slice(2);
    // 同じセッションが、別のワークスペースで始めたジョブもある。
    if (event === "cleanup")
        return void await Promise.allSettled(sessionWorkspaces(ended).map((workspace) => cleanUp(workspace, ended)));
    const input = JSON.parse(fs.readFileSync(0, "utf8").trim() || "{}");
    if (event === "SessionStart") {
        exportVariable(SESSION_ENV, input.session_id);
        exportVariable(TRANSCRIPT_ENV, input.transcript_path);
        exportVariable(DATA_ENV, process.env.CLAUDE_PLUGIN_DATA);
    }
    else if (event === "SessionEnd") {
        await endSession(input.session_id || process.env[SESSION_ENV] || "");
    }
}
main().catch((error) => {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
});
