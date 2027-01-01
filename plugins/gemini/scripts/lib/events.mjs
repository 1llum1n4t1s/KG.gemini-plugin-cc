// agy の stream-json イベントの集約と、ツール利用・終了状態の判定。
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { escapeFormatControls } from "./git.mjs";
import { t } from "./i18n.mjs";
import { canonical, hasProtectedDirectory, isInside } from "./paths.mjs";
/** 読み取り専用とみなすツール（不変条件の層 C）。 */
const ALLOWED_TOOLS = new Set(["view_file", "read_file", "list_dir", "grep_search", "find_by_name", "finish", "search_web"]);
/** task --write だけが使う。中身を書く場所は auditTools の writeRoot で別に調べる。 */
const WRITE_TOOLS = new Set(["write_file", "edit_file"]);
export const WRITE_POLICY = { tools: WRITE_TOOLS, subagentTypes: new Set() };
export const IMAGINE_POLICY = { tools: new Set(["generate_image", "send_message", "wait"]), subagentTypes: new Set(["image-generator"]) };
const READ_ONLY_POLICY = { tools: new Set(), subagentTypes: new Set() };
// deny 設定が実行前に止めたときの文面。これ以外の ERROR は、途中まで実行された可能性がある。
const DENIED_BY_RULE = "Matches user-configured deny rule";
// 規則で決まらず承認が要る操作を、ヘッドレスの agy が自動で断ったときの文面。そこで会話も終わる。
const APPROVAL_REFUSED = "user denied permission";
/** 必ずパスを取るツール。パスが読み取れなければ、どこを読んだか確かめられない。 */
const FILE_READ_TOOLS = new Set(["view_file", "read_file"]);
const PATH_PARAMETERS = ["Path", "AbsolutePath", "DirectoryPath", "SearchPath", "SearchDirectory"];
function resolveToolPath(raw, relativeBase) {
    let target = raw;
    if (raw.startsWith("file:")) {
        try {
            target = fileURLToPath(raw);
        }
        catch { /* 解釈できない URI は文字列のまま判定する。 */ }
    }
    else if (raw === "~" || /^~[\\/]/.test(raw)) {
        target = path.join(os.homedir(), raw.slice(1));
    }
    return canonical(path.resolve(relativeBase, target));
}
/** root の内側で、git と agent の設定（どの深さでも）の外か。 */
function isWritable(target, root) {
    return isInside(target, root) && !hasProtectedDirectory(path.relative(root, target));
}
export class TurnRecorder {
    sessionId = null;
    model = null;
    result = null;
    #steps = new Map();
    #texts = new Map();
    /** 最後のツール呼び出しより後の発話。最後がツールなら、その前の発話。 */
    #closing = new Set();
    #toolSinceText = false;
    #onTool;
    /** onTool はツールが呼ばれるたびに 1 回呼ぶ。 */
    constructor(onTool) {
        this.#onTool = onTool;
    }
    /** 1 行を取り込む。result を受け取った行では true を返す。 */
    onLine(line) {
        let event;
        try {
            event = JSON.parse(line);
        }
        catch {
            return false;
        }
        if (event?.event === "init") {
            this.sessionId = event.conversation_id ?? this.sessionId;
            this.model = event.init?.model ?? this.model;
        }
        else if (event?.event === "step_update" && event.step_update) {
            this.#onStep(event.step_update);
        }
        else if (event?.event === "result" && event.result) {
            this.result = event.result;
            this.sessionId = event.result.conversation_id ?? this.sessionId;
            return true;
        }
        return false;
    }
    #onStep(step) {
        const key = `${step.conversation_id ?? ""}:${step.step_index}`;
        if (typeof step.text_delta === "string" && step.step_type === "agent_response") {
            this.#texts.set(key, (this.#texts.get(key) ?? "") + step.text_delta);
            if (step.text_delta.trim() && !this.#closing.has(key)) {
                if (this.#toolSinceText)
                    this.#closing.clear();
                this.#toolSinceText = false;
                this.#closing.add(key);
            }
        }
        const isTool = step.step_type === "tool" || step.step_type === "subagent" || step.tool_name || step.tool_info;
        if (!isTool)
            return;
        const tool = step.tool_name || step.tool_info?.name || (step.step_type === "subagent" ? "invoke_subagent" : "unknown");
        if (!this.#steps.has(key)) {
            this.#toolSinceText = true;
            this.#onTool?.(String(tool));
        }
        const record = this.#steps.get(key) ?? { tool, subagent: false, subagentTypes: new Set(), state: "", message: "", paths: new Set() };
        record.tool = tool;
        record.subagent ||= step.step_type === "subagent" || tool === "invoke_subagent" || tool === "define_subagent";
        for (const subagent of step.subagent_info?.subagents ?? [])
            record.subagentTypes.add(String(subagent?.type_name ?? ""));
        record.state = step.state ?? record.state;
        record.message = step.tool_info?.error?.message ?? record.message;
        for (const name of PATH_PARAMETERS) {
            const value = step.tool_info?.parameters?.[name];
            if (typeof value === "string" && value)
                record.paths.add(value);
        }
        this.#steps.set(key, record);
    }
    /** result が無いときに返せる、途中までの発話。 */
    partialText() {
        return [...this.#texts.values()].join("\n");
    }
    /** 調べた後の最後の発話。result の response には、調べる前の発話が区切りなしで付くことがある。 */
    closingText() {
        return [...this.#closing].map((key) => this.#texts.get(key)).join("\n");
    }
    /**
     * ツール利用を判定する。deny 設定による拒否は実行されていないので記録だけにする。
     * サブエージェントは中の操作を追えないので、状態にかかわらず許可外にする。
     * 例外は policy が種類を挙げたサブエージェントの起動だけ。
     * relativeBase は agy の cwd、roots は読み取りを許すディレクトリ。書き込みは relativeBase と brain だけに許す。
     */
    auditTools(relativeBase, roots, policy = READ_ONLY_POLICY, brain = null) {
        const permissionDenials = [];
        const unexpectedTools = new Set();
        const outsideReads = new Set();
        const outsideWrites = new Set();
        const approvalStops = [];
        const reportedWrites = new Set();
        const allowedRoots = roots.map(canonical);
        const writeRoot = canonical(relativeBase);
        const writeBrain = brain && canonical(brain);
        for (const step of this.#steps.values()) {
            if (step.subagent && step.tool === "invoke_subagent" && step.subagentTypes.size > 0
                && [...step.subagentTypes].every((type) => policy.subagentTypes.has(type)))
                continue;
            if (step.subagent || !(ALLOWED_TOOLS.has(step.tool) || policy.tools.has(step.tool))) {
                if (!step.subagent && step.state === "ERROR" && step.message.includes(DENIED_BY_RULE))
                    permissionDenials.push(`${step.tool}: ${step.message}`);
                else
                    unexpectedTools.add(step.tool);
                continue;
            }
            if (step.state === "ERROR" && step.message.includes(APPROVAL_REFUSED)) {
                approvalStops.push(`${step.tool}: ${step.message}`);
                continue;
            }
            if (WRITE_TOOLS.has(step.tool)) {
                // deny 設定による拒否のほかは、ERROR でも途中まで書いた可能性があるので場所を調べる。
                if (step.state === "ERROR" && step.message.includes(DENIED_BY_RULE)) {
                    permissionDenials.push(`${step.tool}: ${step.message}`);
                    continue;
                }
                // 書いた場所が分からなければ、許した場所かどうかを確かめられない。
                if (!step.paths.size)
                    unexpectedTools.add(step.tool);
                for (const raw of step.paths) {
                    const resolved = resolveToolPath(raw, relativeBase);
                    if (writeBrain && isInside(resolved, writeBrain))
                        continue;
                    if (!isWritable(resolved, writeRoot))
                        outsideWrites.add(resolved);
                    else if (step.state === "DONE")
                        reportedWrites.add(resolved);
                }
                continue;
            }
            // ERROR は読めていない。DONE にならないまま終わった読み取りは、読めた可能性があるので検査する。
            if (step.state === "ERROR")
                continue;
            if (step.state === "DONE" && !step.paths.size && FILE_READ_TOOLS.has(step.tool))
                unexpectedTools.add(step.tool);
            for (const raw of step.paths) {
                const resolved = resolveToolPath(raw, relativeBase);
                if (!allowedRoots.some((root) => isInside(resolved, root)))
                    outsideReads.add(resolved);
            }
        }
        return { permissionDenials, unexpectedTools: [...unexpectedTools], outsideReads: [...outsideReads], outsideWrites: [...outsideWrites], approvalStops, reportedWrites: [...reportedWrites] };
    }
}
const PRINT_TIMEOUT = /print timeout after/i;
/** 利用者の操作が要る失敗。agy のエラー文だけを調べ、モデルの回答は調べない。 */
const KNOWN_FAILURES = [
    // 「not signed in to MCP server …」は agy 自身のサインインとは別の話。
    { pattern: /not signed in(?! to )|not logged in|UNAUTHENTICATED/i, classification: "not-authenticated",
        guidance: () => t("guide.sign_in") },
    { pattern: /exhausted your (?:quota|capacity)|usage limit reached|quota exceeded|RESOURCE_EXHAUSTED/i, classification: "quota-exhausted",
        guidance: () => t("guide.quota") }
];
/** 失敗の理由として見せる stderr の末尾。agy が AGY_ERROR の行を出していれば、それだけにする。 */
function stderrDetail(stderr) {
    const lines = stripVTControlCharacters(stderr).split(/\r?\n/)
        .map((line) => line.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim()).filter(Boolean);
    const reported = lines.filter((line) => line.startsWith("AGY_ERROR:")).at(-1);
    return escapeFormatControls((reported ?? lines.slice(-5).join("\n")).slice(0, 2000));
}
function resultErrorMessage(result) {
    const error = result.error;
    if (typeof error === "string")
        return error || null;
    return typeof error?.message === "string" ? error.message : null;
}
export function classifyTurn(run, result) {
    const outcome = classifyStatus(run, result);
    if (outcome.status === "completed" || run.timedOut || run.interrupted || run.spawnError)
        return outcome;
    // 普段は agy 自身の期限（--print-timeout）が companion の期限より先に効く。
    if (PRINT_TIMEOUT.test(run.stderr) || result?.finished_reason === "print_timeout")
        return classifyStatus({ ...run, timedOut: true }, result);
    const stderr = stderrDetail(run.stderr);
    // agy が理由を返していれば、それで決める。stderr の末尾には別件の警告も混ざる。
    const reason = result && resultErrorMessage(result);
    const evidence = stderr.startsWith("AGY_ERROR:") ? `${reason ?? ""}\n${stderr}` : reason ?? stderr;
    const known = KNOWN_FAILURES.find(({ pattern }) => pattern.test(evidence));
    return {
        ...outcome,
        message: stderr ? `${outcome.message}\n${stderr}` : outcome.message,
        ...(known ? { classification: known.classification, guidance: known.guidance() } : {})
    };
}
function classifyStatus(run, result) {
    if (run.timedOut)
        return { status: "failed", stopReason: "cancelled", classification: "timeout", message: t("turn.timeout") };
    if (run.interrupted)
        return { status: "cancelled", stopReason: "cancelled", classification: "interrupted", message: t("turn.interrupted") };
    if (run.spawnError)
        return { status: "failed", stopReason: null, classification: "agy-start-failed", message: t("turn.start_failed", { message: run.spawnError.message }) };
    if (!result)
        return { status: "failed", stopReason: null, classification: "no-result", message: t("turn.no_result", { code: run.exitCode ?? "none" }) };
    const detail = resultErrorMessage(result);
    const message = detail ?? t("turn.status", { status: result.status ?? "none" });
    const cutShort = typeof result.finished_reason === "string" ? result.finished_reason : "";
    switch (result.status) {
        case "SUCCESS":
            if (cutShort) {
                return { status: "failed", stopReason: null, classification: "agy-error", message: detail ?? t("turn.cut_short", { reason: escapeFormatControls(cutShort.slice(0, 200)) }) };
            }
            return run.exitCode === 0
                ? { status: "completed", stopReason: "end_turn", classification: null, message: null }
                : { status: "failed", stopReason: null, classification: "agy-exit", message: detail ?? (run.stoppedAfterResult ? t("turn.not_exited") : t("turn.exit_code", { code: run.exitCode ?? "none" })) };
        case "CANCELED":
        case "INTERRUPTED":
            return { status: "cancelled", stopReason: "cancelled", classification: "cancelled", message };
        case "ERROR":
        case "INVALID":
            return { status: "failed", stopReason: null, classification: "agy-error", message };
        default:
            return { status: "unknown", stopReason: null, classification: "agy-unfinished", message };
    }
}
