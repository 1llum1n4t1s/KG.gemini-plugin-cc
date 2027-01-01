// agy の探索と、所有するプロセスの起動・期限・停止。
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { CompanionError } from "./args.mjs";
import { t } from "./i18n.mjs";
import { isInside, PLUGIN_ROOT } from "./paths.mjs";
const WINDOWS = process.platform === "win32";
const DEFAULT_TIMEOUT_SECONDS = 30 * 60;
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
const RESULT_GRACE_MS = 10_000;
const STOP_CONFIRM_MS = 5_000;
const DRAIN_MS = 2_000;
const STDERR_TAIL_BYTES = 64 * 1024;
function isFile(file) {
    try {
        if (!fs.statSync(file).isFile())
            return false;
        if (!WINDOWS)
            fs.accessSync(file, fs.constants.X_OK);
        return true;
    }
    catch {
        return false;
    }
}
function realPath(target) {
    try {
        return fs.realpathSync.native(target);
    }
    catch {
        return null;
    }
}
// .git を持つ最も近い祖先（無ければそのディレクトリ自身）。git を探す前にも使うので、git は呼ばない。
function workspaceRoot(cwd) {
    const start = realPath(cwd) ?? path.resolve(cwd);
    for (let directory = start;; directory = path.dirname(directory)) {
        if (fs.existsSync(path.join(directory, ".git")))
            return directory;
        if (path.dirname(directory) === directory)
            return start;
    }
}
/**
 * PATH から実行ファイルを探す。相対ディレクトリと、作業中のワークスペースの内側は、リポジトリに
 * 置かれた同名ファイルを起動しないため対象外にする。Windows は .exe だけ。
 */
export function findExecutable(name, env, cwds) {
    const file = WINDOWS ? `${name}.exe` : name;
    const roots = cwds.map(workspaceRoot);
    for (const entry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
        const directory = entry.replace(/^"(.*)"$/, "$1");
        if (!directory || !path.isAbsolute(directory))
            continue;
        const real = realPath(directory);
        if (real === null || roots.some((root) => isInside(real, root)))
            continue;
        const candidate = path.join(directory, file);
        if (isFile(candidate))
            return candidate;
    }
    return null;
}
export function findAgy(env, cwds) {
    const guidance = t("guide.install");
    const override = env.AGY_BIN;
    if (override) {
        if (!path.isAbsolute(override) || !isFile(override) || (WINDOWS && path.extname(override).toLowerCase() !== ".exe")) {
            throw new CompanionError(t("err.agy_bin", { suffix: WINDOWS ? " (.exe)" : "" }), "agy-not-found", guidance);
        }
        return override;
    }
    if (WINDOWS && env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA)) {
        const installed = path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe");
        if (isFile(installed))
            return installed;
    }
    const found = findExecutable("agy", env, cwds);
    if (!found)
        throw new CompanionError(t("err.agy_missing"), "agy-not-found", guidance);
    return found;
}
export function readTimeoutSeconds(env) {
    const raw = env.GEMINI_PLUGIN_TIMEOUT_SECONDS;
    if (!raw)
        return DEFAULT_TIMEOUT_SECONDS;
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) > MAX_TIMEOUT_SECONDS) {
        throw new CompanionError(t("err.timeout_variable", { max: MAX_TIMEOUT_SECONDS }), "invalid-arguments");
    }
    return Number(raw);
}
/** companion 側の期限。agy の --print-timeout が先に効くよう少し長くする。 */
export function ownDeadlineMs(seconds) {
    return (seconds + Math.min(10, seconds)) * 1000;
}
/** pid を先頭とするプロセスツリー（POSIX はプロセスグループ）を強制終了し、止められたかを返す。 */
export function killProcessTree(pid) {
    if (WINDOWS) {
        const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
        const result = spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true, timeout: 10_000, stdio: "ignore" });
        return !result.error && result.status === 0;
    }
    try {
        process.kill(-pid, "SIGKILL");
        return true;
    }
    catch {
        return false;
    }
}
export function killTree(child) {
    if (!child.pid)
        return true;
    if (killProcessTree(child.pid))
        return true;
    child.kill("SIGKILL");
    return false;
}
/**
 * companion が強制終了されても agy を残さないための見張りを起動する。
 * companion ごと止められないよう切り離す。起動できなくても、通常の停止には影響しない。
 */
function startOwnerWatch() {
    try {
        const watch = spawn(process.execPath, [`--config=${path.join(PLUGIN_ROOT, "config", "bunfig.toml")}`, "--no-env-file", path.join(PLUGIN_ROOT, "scripts", "lib", "owner-watch.mjs")], { cwd: PLUGIN_ROOT, shell: false, windowsHide: true, detached: true, stdio: ["pipe", "ignore", "ignore"] });
        watch.on("error", () => { });
        watch.stdin.on("error", () => { });
        watch.unref();
        return watch;
    }
    catch {
        return null;
    }
}
/** 子プロセスを 1 つ起動し、終了するまで所有する。期限超過とシグナルではプロセスツリーを止める。 */
export function runOwned(binary, args, options) {
    return new Promise((resolve, reject) => {
        const result = { exitCode: null, stderr: "", timedOut: false, interrupted: false, turnStopUnconfirmed: false, stoppedAfterResult: false, spawnError: null };
        const watch = startOwnerWatch();
        let child;
        try {
            child = spawn(binary, args, { cwd: options.cwd, shell: false, windowsHide: true, detached: !WINDOWS, stdio: ["pipe", "pipe", "pipe"] });
        }
        catch (error) {
            watch?.stdin.end();
            resolve({ ...result, spawnError: error });
            return;
        }
        let refused = null;
        if (child.pid) {
            watch?.stdin.write(`${child.pid}\n`);
            try {
                options.onStart?.(child.pid);
            }
            catch (error) {
                refused = { error };
            }
        }
        const timers = [];
        const later = (ms, action) => {
            const timer = setTimeout(action, ms);
            timers.push(timer);
            return timer;
        };
        const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
        let tail = Buffer.alloc(0);
        let done = false;
        let exited = false;
        let stopping = false;
        let received = false;
        let truncated = false;
        const finish = () => {
            if (done)
                return;
            done = true;
            for (const timer of timers)
                clearTimeout(timer);
            for (const signal of signals)
                process.removeListener(signal, onSignal);
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
            // 止まったと確かめられなければ "done" を送らず、見張りにもう一度止めさせる。
            watch?.stdin.end(exited ? "done\n" : undefined);
            // 末尾だけを残したときは、文字の途中から始まることがある。
            result.stderr = truncated ? tail.toString("utf8").replace(/^\uFFFD+/, "") : tail.toString("utf8");
            if (refused)
                reject(refused.error);
            else
                resolve(result);
        };
        const stop = () => {
            if (stopping || exited)
                return;
            stopping = true;
            // Windows で一部の子孫を止められないと、agy 本体が終わっても残っている恐れがある。
            if (!killTree(child) && WINDOWS)
                result.turnStopUnconfirmed = true;
            later(STOP_CONFIRM_MS, () => {
                if (exited)
                    return;
                result.turnStopUnconfirmed = true;
                finish();
            });
        };
        const onSignal = () => {
            result.interrupted = true;
            stop();
        };
        for (const signal of signals)
            process.on(signal, onSignal);
        const deadline = later(options.timeoutMs, () => {
            result.timedOut = true;
            stop();
        });
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
            if (options.onStdout(chunk) === true && !received) {
                received = true;
                clearTimeout(deadline);
                later(RESULT_GRACE_MS, () => {
                    if (exited)
                        return;
                    result.stoppedAfterResult = true;
                    stop();
                });
            }
        });
        child.stderr.on("data", (chunk) => {
            tail = Buffer.concat([tail, chunk]);
            if (tail.length > STDERR_TAIL_BYTES) {
                truncated = true;
                tail = tail.subarray(tail.length - STDERR_TAIL_BYTES);
            }
        });
        child.on("error", (error) => {
            if (child.pid)
                return;
            result.spawnError = error;
            finish();
        });
        child.on("exit", (code) => {
            exited = true;
            result.exitCode = code;
            // agy が残した子孫も止める。Windows では終了済みの pid が再利用され得るので、taskkill を送らない。
            if (!WINDOWS && child.pid)
                killProcessTree(child.pid);
            // 子孫が出力パイプを握ったままだと close が来ない。その場合は停止未確認にする。
            later(DRAIN_MS, () => {
                result.turnStopUnconfirmed = true;
                finish();
            });
        });
        child.on("close", finish);
        // 相手が読む前に終了した場合の EPIPE は、終了コード側で扱う。
        child.stdin.on("error", () => { });
        if (refused)
            stop();
        else
            child.stdin.end(options.input ?? "");
    });
}
