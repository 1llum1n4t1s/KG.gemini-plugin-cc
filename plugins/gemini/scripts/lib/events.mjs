// agy の stream-json イベントの集約と、ツール利用・終了状態の判定。
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonical, isInside } from "./paths.mjs";
/** 読み取り専用とみなすツール（不変条件の層 C）。 */
const ALLOWED_TOOLS = new Set(["view_file", "read_file", "list_dir", "grep_search", "find_by_name", "finish", "search_web"]);
export const IMAGINE_POLICY = { tools: new Set(["generate_image", "send_message", "wait"]), subagentTypes: new Set(["image-generator"]) };
const READ_ONLY_POLICY = { tools: new Set(), subagentTypes: new Set() };
// deny 設定が実行前に止めたときの文面。これ以外の ERROR は、途中まで実行された可能性がある。
const DENIED_BY_RULE = "Matches user-configured deny rule";
const PATH_PARAMETERS = ["Path", "AbsolutePath", "DirectoryPath", "SearchPath", "SearchDirectory"];
export class TurnRecorder {
    sessionId = null;
    model = null;
    result = null;
    #steps = new Map();
    #texts = new Map();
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
        }
        const isTool = step.step_type === "tool" || step.step_type === "subagent" || step.tool_name || step.tool_info;
        if (!isTool)
            return;
        const tool = step.tool_name || step.tool_info?.name || (step.step_type === "subagent" ? "invoke_subagent" : "unknown");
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
    /**
     * ツール利用を判定する。deny 設定による拒否は実行されていないので記録だけにする。
     * サブエージェントは中の操作を追えないので、状態にかかわらず許可外にする。
     * 例外は policy が種類を挙げたサブエージェントの起動だけ。
     * relativeBase は agy の cwd、roots は読み取りを許すディレクトリ。
     */
    auditTools(relativeBase, roots, policy = READ_ONLY_POLICY) {
        const permissionDenials = [];
        const unexpectedTools = new Set();
        const outsideReads = new Set();
        const allowedRoots = roots.map(canonical);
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
            // ERROR は読めていない。DONE にならないまま終わった読み取りは、読めた可能性があるので検査する。
            if (step.state === "ERROR")
                continue;
            for (const raw of step.paths) {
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
                const resolved = canonical(path.resolve(relativeBase, target));
                if (!allowedRoots.some((root) => isInside(resolved, root)))
                    outsideReads.add(resolved);
            }
        }
        return { permissionDenials, unexpectedTools: [...unexpectedTools], outsideReads: [...outsideReads] };
    }
}
function resultErrorMessage(result) {
    const error = result.error;
    if (typeof error === "string")
        return error || null;
    return typeof error?.message === "string" ? error.message : null;
}
export function classifyTurn(run, result) {
    if (run.timedOut)
        return { status: "failed", stopReason: "cancelled", classification: "timeout", message: "agy did not finish before the time limit." };
    if (run.interrupted)
        return { status: "cancelled", stopReason: "cancelled", classification: "interrupted", message: "The run was interrupted." };
    if (run.spawnError)
        return { status: "failed", stopReason: null, classification: "agy-start-failed", message: `agy could not be started: ${run.spawnError.message}` };
    if (!result)
        return { status: "failed", stopReason: null, classification: "no-result", message: `agy exited without a result (exit code ${run.exitCode ?? "none"}).` };
    const detail = resultErrorMessage(result);
    const message = detail ?? `agy finished with status ${result.status ?? "none"}.`;
    switch (result.status) {
        case "SUCCESS":
            return run.exitCode === 0
                ? { status: "completed", stopReason: "end_turn", classification: null, message: null }
                : { status: "failed", stopReason: null, classification: "agy-exit", message: detail ?? `agy reported success but exited with code ${run.exitCode ?? "none"}.` };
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
