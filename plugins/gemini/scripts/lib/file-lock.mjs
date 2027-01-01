// 状態ファイルの排他。codex-plugin-cc の file-lock.mjs から移植した。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import process from "node:process";
import { CompanionError } from "./args.mjs";
import { t } from "./i18n.mjs";
import { isAlive } from "./processes.mjs";
const RETRY_MS = 25;
// Windows では、別のプロセスが開いているか削除している途中のファイルで返る。
const BUSY_CODES = new Set(process.platform === "win32" ? ["EPERM", "EACCES", "EBUSY"] : []);
const codeOf = (error) => error?.code ?? "";
function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
/** 別のプロセスが一時的に開いている間は、ファイル操作をやり直す。 */
export function retryBusy(operation, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            return operation();
        }
        catch (error) {
            if (!BUSY_CODES.has(codeOf(error)) || Date.now() >= deadline)
                throw error;
            sleepSync(RETRY_MS);
        }
    }
}
function readOwner(lockFile) {
    try {
        return { text: fs.readFileSync(lockFile, "utf8"), mtimeMs: fs.statSync(lockFile).mtimeMs };
    }
    catch {
        return null;
    }
}
function removeStaleLock(lockFile, staleMs) {
    const owner = readOwner(lockFile);
    if (!owner)
        return;
    const pid = Number.parseInt(owner.text, 10);
    const age = Date.now() - owner.mtimeMs;
    // 空のファイルは、作ってから書くまでの間に持ち主が止まったもの。
    const abandoned = Number.isInteger(pid) ? !isAlive(pid) : age > 2000;
    if (!abandoned && age <= staleMs)
        return;
    // 先に脇へ移し、その間に別のプロセスが取り直したロックなら元へ戻す。
    const aside = `${lockFile}.${randomUUID()}.tmp`;
    try {
        fs.renameSync(lockFile, aside);
    }
    catch {
        return;
    }
    if (readOwner(aside)?.text !== owner.text) {
        try {
            fs.linkSync(aside, lockFile);
        }
        catch { /* すでに別のプロセスが新しいロックを持っている。 */ }
    }
    fs.rmSync(aside, { force: true });
}
/** 空いていればロックを取って解放用の関数を返す。使用中なら null。 */
function tryLock(lockFile, staleMs) {
    const token = `${process.pid} ${randomUUID()}`;
    try {
        fs.writeFileSync(lockFile, token, { encoding: "utf8", flag: "wx", mode: 0o600 });
    }
    catch (error) {
        if (codeOf(error) !== "EEXIST" && !BUSY_CODES.has(codeOf(error)))
            throw error;
        removeStaleLock(lockFile, staleMs);
        return null;
    }
    return () => {
        if (readOwner(lockFile)?.text !== token)
            return;
        try {
            retryBusy(() => fs.rmSync(lockFile, { force: true }));
        }
        catch { /* このプロセスが終われば、次のプロセスが片付ける。 */ }
    };
}
export function withFileLock(lockFile, action, timeoutMs = 10_000, staleMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    let release = tryLock(lockFile, staleMs);
    while (!release) {
        if (Date.now() >= deadline)
            throw new CompanionError(t("err.state_locked", { file: lockFile }), "state");
        sleepSync(RETRY_MS);
        release = tryLock(lockFile, staleMs);
    }
    try {
        return action();
    }
    finally {
        release();
    }
}
