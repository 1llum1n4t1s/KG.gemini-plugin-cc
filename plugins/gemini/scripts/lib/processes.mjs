// 記録したプロセスが、今もその番号の持ち主かの確認と停止。pid は使い回されるので、起動時刻も比べる。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { killProcessTree } from "./agy.mjs";
const WINDOWS = process.platform === "win32";
// Windows では開始時刻を自分の時計から求めて記録するので、この差までは同じとみなす。
const START_TOLERANCE_MS = 3000;
const POLL_MS = 100;
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function runText(command, args) {
    // ps の開始時刻が、呼び出した側の言語とタイムゾーンで変わらないようにする。
    const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
    const result = spawnSync(command, args, { encoding: "utf8", env, shell: false, windowsHide: true, timeout: 15_000 });
    return result.status === 0 ? result.stdout.trim() : "";
}
/** macOS などの ps。作業中のリポジトリや PATH に置かれた同名のファイルを起動しないよう、場所を決めておく。 */
export const psText = (args) => runText("/bin/ps", args);
/** Linux の /proc/<pid>/stat の、コマンド名より後ろの項目。先頭は状態。 */
function linuxStat(pid) {
    try {
        const text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        return text.slice(text.lastIndexOf(")") + 2).split(" ");
    }
    catch {
        return null;
    }
}
export function isAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
    }
    catch (error) {
        if (error.code !== "EPERM")
            return false;
    }
    // 親に回収されていないだけの終了済みプロセスは、シグナル 0 を受け付けてしまう。
    if (process.platform === "linux")
        return !/^[ZX]/.test(linuxStat(pid)?.[0] ?? "");
    return WINDOWS || !psText(["-o", "stat=", "-p", String(pid)]).startsWith("Z");
}
function readStart(pid) {
    if (process.platform === "linux") {
        const ticks = linuxStat(pid)?.[19];
        return ticks ? `${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${ticks}` : null;
    }
    if (!WINDOWS)
        return psText(["-o", "lstart=", "-p", String(pid)]) || null;
    // モジュールを読まない書き方にする。pwsh から引き継いだ PSModulePath では、CIM のコマンドを読み込めないことがある。
    const script = `$p = [wmi]"Win32_Process.Handle='${pid}'"; ([DateTimeOffset][Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate)).ToUnixTimeMilliseconds()`;
    const text = powershell(script);
    return /^\d+$/.test(text) ? text : null;
}
function powershell(script) {
    const program = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return runText(program, ["-NoProfile", "-NonInteractive", "-Command", script]);
}
export function currentProcess() {
    return { pid: process.pid, start: WINDOWS ? String(Math.round(Date.now() - process.uptime() * 1000)) : readStart(process.pid) };
}
/** 起動した直後の子プロセス。 */
export function spawnedProcess(pid) {
    return { pid, start: WINDOWS ? String(Date.now()) : readStart(pid) };
}
export function inspectProcess(ref) {
    if (!isAlive(ref.pid))
        return "gone";
    if (!ref.start)
        return "unknown";
    const start = ref.pid === process.pid ? currentProcess().start : readStart(ref.pid);
    if (!start)
        return isAlive(ref.pid) ? "unknown" : "gone";
    const same = WINDOWS ? Math.abs(Number(start) - Number(ref.start)) <= START_TOLERANCE_MS : start === ref.start;
    return same ? "same" : "other";
}
/** 終わるまで待つ。期限までに終わらなければ false。 */
export async function waitForExit(pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (isAlive(pid)) {
        if (Date.now() >= deadline)
            return false;
        await wait(POLL_MS);
    }
    return true;
}
function listWindowsProcesses() {
    const script = `([wmisearcher]'SELECT ProcessId,ParentProcessId,CreationDate,Name FROM Win32_Process').Get() | ForEach-Object { $c = ''; if ($_.CreationDate) { $c = ([DateTimeOffset][Management.ManagementDateTimeConverter]::ToDateTime($_.CreationDate)).ToUnixTimeMilliseconds() }; "$($_.ProcessId) $($_.ParentProcessId) $c $($_.Name)" }`;
    return [...powershell(script).matchAll(/^(\d+) (\d+) (\d*) (.*?)\r?$/gm)]
        .map(([, pid, parent, started, name]) => ({ pid: Number(pid), parent: Number(parent), started: started ? Number(started) : null, name: name }));
}
/**
 * Windows で、止めたプロセスの子孫かもしれないもの。途中の親が先に終わると、どのプロセスの子孫だったかは分からない。
 * そのため最初は、記録したプロセスより後に作られ、親がもう居ないものと、その子孫をすべて挙げる。無関係なものも入りうる。
 * 2 回目からは、前回の分（previous）とその子孫だけを追う。ただし前回の分が 1 つでも消えていれば、その間に生まれて途中の親を失った子孫が居るかもしれないので、
 * 最後に探した時刻（since）より後に作られ、親がもう居ないものも加える。
 * 調べられなければ null。excluded は、この companion の仲間だと分かっているもの。
 */
export function findOrphans(ref, processes, previous = null, excluded = [], self = process.pid, since = null) {
    const known = new Map(processes.map((item) => [item.pid, item]));
    const start = Number(ref.start || NaN);
    // 自分が入っていない一覧は、途中までしか取れていない。
    if (!Number.isFinite(start) || !known.has(self))
        return null;
    // どのプロセスも記録より新しければ、Windows を起動し直した後なので、何も残っていない。
    if (Math.min(...processes.map((item) => item.started ?? Infinity)) > start + START_TOLERANCE_MS)
        return [];
    const parentOf = (item) => {
        const parent = known.get(item.parent);
        // 子より新しい親は、pid を使い回した別のプロセス。
        return parent && (parent.started === null || item.started === null || parent.started <= item.started) ? parent : null;
    };
    // この companion を起動したシェルなども、親が先に終わっていることがある。
    const skipped = new Set(excluded);
    for (let item = known.get(self) ?? null; item; item = parentOf(item)) {
        if (skipped.has(item.pid))
            break;
        skipped.add(item.pid);
    }
    const vanished = since !== null && previous?.some((old) => known.get(old.pid)?.started !== old.started);
    const orphanedAfter = (item, time) => (item.started ?? Infinity) >= time - START_TOLERANCE_MS && !parentOf(item);
    const suspicious = (item) => previous
        ? (vanished && orphanedAfter(item, since)) || previous.some((old) => (item.pid === old.pid && item.started === old.started) || (item.parent === old.pid && !parentOf(item) && (item.started ?? Infinity) >= (old.started ?? 0)))
        : orphanedAfter(item, start);
    const candidates = processes.filter((item) => item.pid > 4 && !skipped.has(item.pid));
    const left = new Set(candidates.filter(suspicious));
    for (let size = -1; size !== left.size;) {
        size = left.size;
        for (const item of candidates) {
            const parent = parentOf(item);
            if (parent && left.has(parent))
                left.add(item);
        }
    }
    return [...left].map(({ pid, started, name }) => ({ pid, started, name }));
}
/** POSIX のプロセスグループに残っているプロセス。調べられなければ null。 */
function groupMembers(group) {
    if (process.platform === "linux") {
        try {
            return fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number).flatMap((pid) => {
                const stat = linuxStat(pid);
                return stat && Number(stat[2]) === group && !/^[ZX]/.test(stat[0]) ? [{ pid, started: null, name: processName(pid) }] : [];
            });
        }
        catch {
            return null;
        }
    }
    const lines = psText(["-A", "-o", "pid=,pgid=,stat=,comm="]).split("\n").map((line) => line.trim().split(/\s+/));
    if (!lines.some(([pid]) => Number(pid) === process.pid))
        return null;
    return lines.filter(([, pgid, stat]) => Number(pgid) === group && !stat?.startsWith("Z")).map(([pid, , , ...name]) => ({ pid: Number(pid), started: null, name: path.basename(name.join(" ")) }));
}
function processName(pid) {
    try {
        return fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    }
    catch {
        return "?";
    }
}
/** 記録したプロセスと、残っているかもしれない子孫。空なら、残りは見つからなかった。調べられなければ null。 */
export function findLeftovers(ref, previous = null, excluded = [], since = null) {
    const state = inspectProcess(ref);
    if (state === "unknown")
        return null;
    if (state === "same")
        return [{ pid: ref.pid, started: null, name: "agy" }];
    if (WINDOWS)
        return findOrphans(ref, listWindowsProcesses(), previous, excluded, process.pid, since);
    // グループに誰かが残っている間、その番号は新しいプロセスに使われない。
    return state === "other" ? [] : groupMembers(ref.pid);
}
/** 強制終了したグループの全員が消えるまでは、少し待つ。 */
export async function waitForLeftovers(ref, previous, excluded, since) {
    for (let attempt = 0;; attempt += 1) {
        const left = findLeftovers(ref, previous, excluded, since);
        if (WINDOWS || !left?.length || attempt === 20)
            return left;
        await wait(POLL_MS);
    }
}
/** 記録したプロセスだと確かめられたときだけ、ツリーごと止める。 */
export async function stopRecordedProcess(ref) {
    const state = inspectProcess(ref);
    if (state !== "same")
        return state === "unknown" ? "no" : "process";
    const killed = killProcessTree(ref.pid);
    if (!killed && !WINDOWS) {
        // プロセスグループの先頭でないとき。
        try {
            process.kill(ref.pid, "SIGKILL");
        }
        catch { /* 下の確認で判定する。 */ }
    }
    if (!await waitForExit(ref.pid, 5000))
        return "no";
    // POSIX では、グループに残りが居ないことを後から確かめられる。
    if (!WINDOWS)
        return "process";
    return killed ? "tree" : "partial";
}
