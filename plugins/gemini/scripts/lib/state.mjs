// ジョブの記録と設定の保存。利用者のデータ領域に、ワークスペースごとのディレクトリを作る。
// 記録は 1 ジョブ 1 ファイルなので、壊れたファイルがあっても他のジョブには影響しない。
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { CompanionError } from "./args.mjs";
import { retryBusy, withFileLock } from "./file-lock.mjs";
import { findGitRoot } from "./git.mjs";
import { t } from "./i18n.mjs";
import { canonical, isInside } from "./paths.mjs";
/** SessionStart の hook が渡す値。CLAUDE_PLUGIN_DATA は他のプラグインも Bash へ渡すことがあるので、専用の名前を優先する。 */
export const DATA_ENV = "GEMINI_COMPANION_DATA";
export const SESSION_ENV = "GEMINI_COMPANION_SESSION_ID";
const MAX_FINISHED_JOBS = 50;
/** 書きかけの一時ファイルと読めない記録を、使用中ではないとみなすまでの時間。 */
const LEFTOVER_MS = 24 * 60 * 60 * 1000;
export const JOB_KINDS = ["review", "adversarial-review", "audit", "task", "imagine", "transfer", "stop-gate"];
const JOB_STATUSES = ["queued", "running", "completed", "failed", "cancelled"];
const JOB_ID = new RegExp(`^(?:${JOB_KINDS.join("|")})-[0-9a-z]+-[0-9a-f]{6}$`);
export const isActive = (job) => job.status === "queued" || job.status === "running";
export const isJobId = (text) => JOB_ID.test(text);
export const isConversationId = (value) => typeof value === "string" && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(value);
export const currentSession = () => process.env[SESSION_ENV] || null;
export function resolveWorkspace(cwd) {
    let root = null;
    try {
        root = findGitRoot(cwd);
    }
    catch { /* git が使えなくても、そのディレクトリの記録は扱える。 */ }
    return canonical(root ?? cwd);
}
/** 共有の一時ディレクトリでは、他の利用者が先に作った場所やリンクを使わない。 */
function temporaryRoot() {
    const uid = process.getuid?.();
    const root = path.join(canonical(os.tmpdir()), uid === undefined ? "gemini-companion" : `gemini-companion-${uid}`);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const stats = fs.lstatSync(root);
    if (!stats.isDirectory() || (uid !== undefined && stats.uid !== uid))
        throw new CompanionError(t("err.state_unsafe", { directory: root }), "state");
    if (uid !== undefined && stats.mode & 0o077)
        fs.chmodSync(root, 0o700);
    return root;
}
/** ワークスペースごとのディレクトリを並べる場所。 */
function statesRoot() {
    const data = process.env[DATA_ENV] || process.env.CLAUDE_PLUGIN_DATA;
    return path.join(data && path.isAbsolute(data) ? data : temporaryRoot(), "state");
}
export function stateDirectory(workspace) {
    const slug = path.basename(workspace).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 40) || "workspace";
    return path.join(statesRoot(), `${slug}-${createHash("sha256").update(workspace).digest("hex").slice(0, 16)}`);
}
/** リンクなどの、普通のディレクトリではないもの。 */
function isForeign(directory) {
    try {
        const stats = fs.lstatSync(directory, { throwIfNoEntry: false });
        return stats !== undefined && !stats.isDirectory();
    }
    catch {
        return false;
    }
}
/** リンクの先にある無関係なファイルを読み書き・削除しないよう、使う前に毎回確かめる。 */
function checkedDirectory(workspace) {
    const directory = stateDirectory(workspace);
    const foreign = [path.dirname(directory), directory, path.join(directory, "jobs")].find(isForeign);
    if (foreign)
        throw new CompanionError(t("err.state_unsafe", { directory: foreign }), "state");
    return directory;
}
const jobsDirectory = (workspace) => path.join(checkedDirectory(workspace), "jobs");
const jobFile = (workspace, id, suffix) => path.join(jobsDirectory(workspace), `${id}${suffix}`);
export const logFile = (workspace, id) => jobFile(workspace, id, ".log");
/** 途中まで書いたファイルを他のプロセスに見せない。 */
function writeJson(file, value) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
        retryBusy(() => fs.renameSync(temporary, file));
    }
    catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}
function readJson(file) {
    try {
        return JSON.parse(retryBusy(() => fs.readFileSync(file, "utf8")));
    }
    catch {
        return null;
    }
}
function remove(file) {
    retryBusy(() => fs.rmSync(file, { force: true }));
}
function locked(workspace, action) {
    const directory = checkedDirectory(workspace);
    fs.mkdirSync(path.join(directory, "jobs"), { recursive: true, mode: 0o700 });
    return withFileLock(path.join(directory, "state.lock"), action);
}
const isText = (value) => typeof value === "string";
const isOptional = (value, check) => value === null || check(value);
const isProcess = (value) => Number.isInteger(value?.pid) && value.pid > 0 && isOptional(value.start, isText);
const isLeftover = (value) => Number.isInteger(value?.pid) && value.pid > 0 && isOptional(value.started, Number.isFinite) && isText(value.name);
/** 形が違う記録は無いものとして扱う。pid などを確かめずに使わないため。 */
function readJob(workspace, id) {
    const job = readJson(jobFile(workspace, id, ".json"));
    return job && job.id === id && job.workspace === workspace && JOB_KINDS.includes(job.kind) && JOB_STATUSES.includes(job.status)
        && isText(job.summary) && isText(job.createdAt) && Number.isFinite(Date.parse(job.createdAt))
        && [job.startedAt, job.completedAt, job.sessionId, job.errorMessage].every((value) => isOptional(value, isText))
        && isOptional(job.conversationId, isConversationId) && isOptional(job.worker, isProcess) && isOptional(job.agy, isProcess)
        && isOptional(job.leftovers, (value) => Array.isArray(value) && value.every(isLeftover)) && isOptional(job.leftoversAt, Number.isFinite)
        && [job.background, job.write, job.stopUnconfirmed].every((value) => typeof value === "boolean") ? job : null;
}
function readNames(directory) {
    try {
        return fs.readdirSync(directory);
    }
    catch {
        return []; /* まだ記録が無い。 */
    }
}
const jobIds = (directory) => readNames(directory).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).filter(isJobId);
/** そのセッションのジョブがあるワークスペース。リンクはたどらない。 */
export function sessionWorkspaces(session) {
    const root = statesRoot();
    if (isForeign(root))
        return [];
    const found = new Set();
    for (const name of readNames(root)) {
        const directory = path.join(root, name);
        if (isForeign(directory) || isForeign(path.join(directory, "jobs")))
            continue;
        for (const id of jobIds(path.join(directory, "jobs"))) {
            const job = readJson(path.join(directory, "jobs", `${id}.json`));
            if (job?.sessionId === session && isText(job.workspace) && stateDirectory(job.workspace) === directory)
                found.add(job.workspace);
        }
    }
    return [...found];
}
/** まだ 1 度も記録していなければ false。 */
export const hasRecords = () => readNames(statesRoot()).length > 0;
/**
 * 置き場がリポジトリの中にあると、自分の記録が照合・ファイル一覧・差分に出てしまう。それを除くための判定を返す。
 * base は git が返すパスの基準。今のワークスペースの分だけを除き、置き場がリンクなら何も除かない。
 */
export function ownRecords(base) {
    let directory;
    try {
        directory = checkedDirectory(resolveWorkspace(base));
    }
    catch {
        return () => false;
    }
    const root = canonical(base);
    const prefixes = [canonical(directory), path.resolve(directory)].filter((item) => isInside(item, root) && item !== root)
        .map((item) => `${path.relative(root, item).split(path.sep).join("/")}/`);
    return (name) => prefixes.some((prefix) => name.startsWith(prefix));
}
/** 新しい順。 */
export function listJobs(workspace) {
    return jobIds(jobsDirectory(workspace)).map((id) => readJob(workspace, id)).filter((job) => job !== null)
        .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || (left.id < right.id ? 1 : -1));
}
export function removeJob(workspace, id) {
    // 記録を最後に消す。途中で失敗しても、次に消す機会が残る。
    for (const suffix of [".request.json", ".result.json", ".log", ".json"])
        remove(jobFile(workspace, id, suffix));
}
/** このモジュールが jobs に作るファイル。ほかの名前のものには触らない。 */
const RECORD_FILE = /^(.+?)\.(?:log|(?:request\.|result\.)?json(?:\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.tmp))?)$/;
/** 終わったジョブを新しい順に残し、あふれた分と、持ち主の記録が読めないファイルを消す。ロックの中で呼ぶ。 */
function prune(workspace) {
    const jobs = listJobs(workspace);
    for (const job of jobs.filter((item) => !isActive(item) && !item.stopUnconfirmed).slice(MAX_FINISHED_JOBS))
        removeJob(workspace, job.id);
    const known = new Set(jobs.map((job) => job.id));
    const directory = jobsDirectory(workspace);
    for (const name of fs.readdirSync(directory)) {
        const file = path.join(directory, name);
        const [, id, temporary] = RECORD_FILE.exec(name) ?? [];
        if (!id || !isJobId(id) || (known.has(id) && !temporary))
            continue;
        const stats = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stats?.isFile() && Date.now() - stats.mtimeMs > LEFTOVER_MS)
            remove(file);
    }
}
/** その会話を今は続けられない理由。 */
export const conversationBusy = (job) => new CompanionError(t(isActive(job) ? "err.conversation_busy" : "err.conversation_unconfirmed", { job: job.id }), "conversation-busy");
export function createJob(workspace, input, request) {
    const now = new Date().toISOString();
    const job = {
        ...input, workspace, id: `${input.kind}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`, status: input.background ? "queued" : "running",
        sessionId: currentSession(), createdAt: now, startedAt: input.background ? null : now, completedAt: null, agy: null, errorMessage: null, stopUnconfirmed: false, leftovers: null, leftoversAt: null
    };
    return locked(workspace, () => {
        const user = input.conversationId && listJobs(workspace).find((other) => other.conversationId === input.conversationId && (isActive(other) || other.stopUnconfirmed));
        if (user)
            throw conversationBusy(user);
        try {
            prune(workspace);
        }
        catch { /* 片付けられなくても、新しい記録は作れる。 */ }
        if (request !== undefined)
            writeJson(jobFile(workspace, job.id, ".request.json"), request);
        writeJson(jobFile(workspace, job.id, ".json"), job);
        return job;
    });
}
/** change が null を返したら変えない。今の記録を返し、記録が無ければ null。 */
export function updateJob(workspace, id, change) {
    return locked(workspace, () => {
        const job = readJob(workspace, id);
        const patch = job && change(job);
        if (!patch)
            return job;
        const next = { ...job, ...patch };
        writeJson(jobFile(workspace, id, ".json"), next);
        return next;
    });
}
/** 依頼を読み、保存した分を消す。 */
export function takeRequest(workspace, id) {
    const request = readJson(jobFile(workspace, id, ".request.json"));
    dropRequest(workspace, id);
    return request;
}
export function dropRequest(workspace, id) {
    remove(jobFile(workspace, id, ".request.json"));
}
export function writeResult(workspace, id, result) {
    writeJson(jobFile(workspace, id, ".result.json"), result);
}
export function readResult(workspace, id) {
    const result = readJson(jobFile(workspace, id, ".result.json"));
    return result && JOB_STATUSES.includes(result.status) && isText(result.text) && Array.isArray(result.diagnostics) && result.diagnostics.every(isText)
        && result.payload && typeof result.payload === "object" ? result : null;
}
export function appendLog(workspace, id, line) {
    fs.appendFileSync(logFile(workspace, id), `[${new Date().toISOString()}] ${line}\n`, { mode: 0o600 });
}
export function readReviewGate(workspace) {
    return readJson(path.join(checkedDirectory(workspace), "config.json"))?.stopReviewGate === true;
}
export function writeReviewGate(workspace, enabled) {
    locked(workspace, () => writeJson(path.join(checkedDirectory(workspace), "config.json"), { stopReviewGate: enabled }));
}
