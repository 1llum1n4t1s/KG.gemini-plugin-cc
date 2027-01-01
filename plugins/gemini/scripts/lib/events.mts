// agy の stream-json イベントの集約と、ツール利用・終了状態の判定。
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import type { RunResult } from "./agy.mjs";
import { escapeFormatControls } from "./git.mjs";
import { t } from "./i18n.mjs";
import { canonical, hasProtectedDirectory, isInside } from "./paths.mjs";

/** 読み取り専用とみなすツール（不変条件の層 C）。 */
const ALLOWED_TOOLS: ReadonlySet<string> = new Set(["view_file", "read_file", "list_dir", "grep_search", "find_by_name", "finish", "search_web"]);
/** 既定の許可リストに足すもの。imagine だけが使う。 */
export interface ToolPolicy {
  tools: ReadonlySet<string>;
  subagentTypes: ReadonlySet<string>;
}
/** task --write だけが使う。中身を書く場所は auditTools の writeRoot で別に調べる。 */
const WRITE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file"]);
export const WRITE_POLICY: ToolPolicy = { tools: WRITE_TOOLS, subagentTypes: new Set() };
export const IMAGINE_POLICY: ToolPolicy = { tools: new Set(["generate_image", "send_message", "wait"]), subagentTypes: new Set(["image-generator"]) };
const READ_ONLY_POLICY: ToolPolicy = { tools: new Set(), subagentTypes: new Set() };
// deny 設定が実行前に止めたときの文面。これ以外の ERROR は、途中まで実行された可能性がある。
const DENIED_BY_RULE = "Matches user-configured deny rule";
// 規則で決まらず承認が要る操作を、ヘッドレスの agy が自動で断ったときの文面。そこで会話も終わる。
const APPROVAL_REFUSED = "user denied permission";
/** 必ずパスを取るツール。パスが読み取れなければ、どこを読んだか確かめられない。 */
const FILE_READ_TOOLS: ReadonlySet<string> = new Set(["view_file", "read_file"]);
const PATH_PARAMETERS = ["Path", "AbsolutePath", "DirectoryPath", "SearchPath", "SearchDirectory"];

export interface AgyResult {
  conversation_id?: string;
  status?: string;
  response?: string;
  structured_output?: unknown;
  usage?: unknown;
  error?: unknown;
  /** 途中で終わった理由。最後まで答えたときは無い。 */
  finished_reason?: unknown;
}

interface ToolStep {
  tool: string;
  subagent: boolean;
  subagentTypes: Set<string>;
  state: string;
  message: string;
  paths: Set<string>;
}

interface ToolAudit {
  permissionDenials: string[];
  unexpectedTools: string[];
  outsideReads: string[];
  /** 書き込みを許さない場所への書き込み。task --write 以外では常に空。 */
  outsideWrites: string[];
  /** 承認が要るとして断られ、会話が途中で終わった操作。 */
  approvalStops: string[];
  /** DONE と報告された、許した場所への書き込み。中断した会話では実際に書いていないこともある。 */
  reportedWrites: string[];
}

function resolveToolPath(raw: string, relativeBase: string): string {
  let target = raw;
  if (raw.startsWith("file:")) {
    try { target = fileURLToPath(raw); } catch { /* 解釈できない URI は文字列のまま判定する。 */ }
  } else if (raw === "~" || /^~[\\/]/.test(raw)) {
    target = path.join(os.homedir(), raw.slice(1));
  }
  return canonical(path.resolve(relativeBase, target));
}

/** root の内側で、git と agent の設定（どの深さでも）の外か。 */
function isWritable(target: string, root: string): boolean {
  return isInside(target, root) && !hasProtectedDirectory(path.relative(root, target));
}

export class TurnRecorder {
  sessionId: string | null = null;
  model: string | null = null;
  result: AgyResult | null = null;
  #steps = new Map<string, ToolStep>();
  #texts = new Map<string, string>();
  /** 最後のツール呼び出しより後の発話。最後がツールなら、その前の発話。 */
  #closing = new Set<string>();
  #toolSinceText = false;
  #onTool: ((tool: string) => void) | undefined;

  /** onTool はツールが呼ばれるたびに 1 回呼ぶ。 */
  constructor(onTool?: (tool: string) => void) {
    this.#onTool = onTool;
  }

  /** 1 行を取り込む。result を受け取った行では true を返す。 */
  onLine(line: string): boolean {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return false;
    }
    if (event?.event === "init") {
      this.sessionId = event.conversation_id ?? this.sessionId;
      this.model = event.init?.model ?? this.model;
    } else if (event?.event === "step_update" && event.step_update) {
      this.#onStep(event.step_update);
    } else if (event?.event === "result" && event.result) {
      this.result = event.result;
      this.sessionId = event.result.conversation_id ?? this.sessionId;
      return true;
    }
    return false;
  }

  #onStep(step: any): void {
    const key = `${step.conversation_id ?? ""}:${step.step_index}`;
    if (typeof step.text_delta === "string" && step.step_type === "agent_response") {
      this.#texts.set(key, (this.#texts.get(key) ?? "") + step.text_delta);
      if (step.text_delta.trim() && !this.#closing.has(key)) {
        if (this.#toolSinceText) this.#closing.clear();
        this.#toolSinceText = false;
        this.#closing.add(key);
      }
    }
    const isTool = step.step_type === "tool" || step.step_type === "subagent" || step.tool_name || step.tool_info;
    if (!isTool) return;
    const tool = step.tool_name || step.tool_info?.name || (step.step_type === "subagent" ? "invoke_subagent" : "unknown");
    if (!this.#steps.has(key)) {
      this.#toolSinceText = true;
      this.#onTool?.(String(tool));
    }
    const record = this.#steps.get(key) ?? { tool, subagent: false, subagentTypes: new Set<string>(), state: "", message: "", paths: new Set<string>() };
    record.tool = tool;
    record.subagent ||= step.step_type === "subagent" || tool === "invoke_subagent" || tool === "define_subagent";
    for (const subagent of step.subagent_info?.subagents ?? []) record.subagentTypes.add(String(subagent?.type_name ?? ""));
    record.state = step.state ?? record.state;
    record.message = step.tool_info?.error?.message ?? record.message;
    for (const name of PATH_PARAMETERS) {
      const value = step.tool_info?.parameters?.[name];
      if (typeof value === "string" && value) record.paths.add(value);
    }
    this.#steps.set(key, record);
  }

  /** result が無いときに返せる、途中までの発話。 */
  partialText(): string {
    return [...this.#texts.values()].join("\n");
  }

  /** 調べた後の最後の発話。result の response には、調べる前の発話が区切りなしで付くことがある。 */
  closingText(): string {
    return [...this.#closing].map((key) => this.#texts.get(key)).join("\n");
  }

  /**
   * ツール利用を判定する。deny 設定による拒否は実行されていないので記録だけにする。
   * サブエージェントは中の操作を追えないので、状態にかかわらず許可外にする。
   * 例外は policy が種類を挙げたサブエージェントの起動だけ。
   * relativeBase は agy の cwd、roots は読み取りを許すディレクトリ。書き込みは relativeBase と brain だけに許す。
   */
  auditTools(relativeBase: string, roots: string[], policy: ToolPolicy = READ_ONLY_POLICY, brain: string | null = null): ToolAudit {
    const permissionDenials: string[] = [];
    const unexpectedTools = new Set<string>();
    const outsideReads = new Set<string>();
    const outsideWrites = new Set<string>();
    const approvalStops: string[] = [];
    const reportedWrites = new Set<string>();
    const allowedRoots = roots.map(canonical);
    const writeRoot = canonical(relativeBase);
    const writeBrain = brain && canonical(brain);
    for (const step of this.#steps.values()) {
      if (step.subagent && step.tool === "invoke_subagent" && step.subagentTypes.size > 0
        && [...step.subagentTypes].every((type) => policy.subagentTypes.has(type))) continue;
      if (step.subagent || !(ALLOWED_TOOLS.has(step.tool) || policy.tools.has(step.tool))) {
        if (!step.subagent && step.state === "ERROR" && step.message.includes(DENIED_BY_RULE)) permissionDenials.push(`${step.tool}: ${step.message}`);
        else unexpectedTools.add(step.tool);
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
        if (!step.paths.size) unexpectedTools.add(step.tool);
        for (const raw of step.paths) {
          const resolved = resolveToolPath(raw, relativeBase);
          if (writeBrain && isInside(resolved, writeBrain)) continue;
          if (!isWritable(resolved, writeRoot)) outsideWrites.add(resolved);
          else if (step.state === "DONE") reportedWrites.add(resolved);
        }
        continue;
      }
      // ERROR は読めていない。DONE にならないまま終わった読み取りは、読めた可能性があるので検査する。
      if (step.state === "ERROR") continue;
      if (step.state === "DONE" && !step.paths.size && FILE_READ_TOOLS.has(step.tool)) unexpectedTools.add(step.tool);
      for (const raw of step.paths) {
        const resolved = resolveToolPath(raw, relativeBase);
        if (!allowedRoots.some((root) => isInside(resolved, root))) outsideReads.add(resolved);
      }
    }
    return { permissionDenials, unexpectedTools: [...unexpectedTools], outsideReads: [...outsideReads], outsideWrites: [...outsideWrites], approvalStops, reportedWrites: [...reportedWrites] };
  }
}

interface TurnOutcome {
  status: "completed" | "cancelled" | "failed" | "unknown";
  stopReason: "end_turn" | "cancelled" | null;
  classification: string | null;
  message: string | null;
  guidance?: string;
}

const PRINT_TIMEOUT = /print timeout after/i;
/** 利用者の操作が要る失敗。agy のエラー文だけを調べ、モデルの回答は調べない。 */
const KNOWN_FAILURES: { pattern: RegExp; classification: string; guidance: () => string }[] = [
  // 「not signed in to MCP server …」は agy 自身のサインインとは別の話。
  { pattern: /not signed in(?! to )|not logged in|UNAUTHENTICATED/i, classification: "not-authenticated",
    guidance: () => t("guide.sign_in") },
  { pattern: /exhausted your (?:quota|capacity)|usage limit reached|quota exceeded|RESOURCE_EXHAUSTED/i, classification: "quota-exhausted",
    guidance: () => t("guide.quota") }
];

/** 失敗の理由として見せる stderr の末尾。agy が AGY_ERROR の行を出していれば、それだけにする。 */
function stderrDetail(stderr: string): string {
  const lines = stripVTControlCharacters(stderr).split(/\r?\n/)
    .map((line) => line.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim()).filter(Boolean);
  const reported = lines.filter((line) => line.startsWith("AGY_ERROR:")).at(-1);
  return escapeFormatControls((reported ?? lines.slice(-5).join("\n")).slice(0, 2000));
}

function resultErrorMessage(result: AgyResult): string | null {
  const error = result.error as any;
  if (typeof error === "string") return error || null;
  return typeof error?.message === "string" ? error.message : null;
}

type FinishedRun = Pick<RunResult, "exitCode" | "stderr" | "timedOut" | "interrupted" | "stoppedAfterResult" | "spawnError">;

export function classifyTurn(run: FinishedRun, result: AgyResult | null): TurnOutcome {
  const outcome = classifyStatus(run, result);
  if (outcome.status === "completed" || run.timedOut || run.interrupted || run.spawnError) return outcome;
  // 普段は agy 自身の期限（--print-timeout）が companion の期限より先に効く。
  if (PRINT_TIMEOUT.test(run.stderr) || result?.finished_reason === "print_timeout") return classifyStatus({ ...run, timedOut: true }, result);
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

function classifyStatus(run: FinishedRun, result: AgyResult | null): TurnOutcome {
  if (run.timedOut) return { status: "failed", stopReason: "cancelled", classification: "timeout", message: t("turn.timeout") };
  if (run.interrupted) return { status: "cancelled", stopReason: "cancelled", classification: "interrupted", message: t("turn.interrupted") };
  if (run.spawnError) return { status: "failed", stopReason: null, classification: "agy-start-failed", message: t("turn.start_failed", { message: run.spawnError.message }) };
  if (!result) return { status: "failed", stopReason: null, classification: "no-result", message: t("turn.no_result", { code: run.exitCode ?? "none" }) };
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
