// agy を 1 回呼ぶコマンド（review・audit・task・imagine）の共通部分。
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { findAgy, ownDeadlineMs, readTimeoutSeconds, runOwned } from "./agy.mjs";
import { CompanionError, parseCompanionArgs, type ParsedArgs } from "./args.mjs";
import { classifyTurn, TurnRecorder, WRITE_POLICY, type ToolPolicy } from "./events.mjs";
import { t } from "./i18n.mjs";
import type { Outcome, Tracker } from "./jobs.mjs";
import { JsonlFramer } from "./jsonl.mjs";
import { brainDirectory, canonical, PLUGIN_ROOT, PROTECTED_DIRECTORIES } from "./paths.mjs";
import type { TurnReport } from "./render.mjs";
import { isJobId } from "./state.mjs";
import { usage } from "./usage.mjs";
import { compareSnapshots, splitChanges, takeSnapshot, type FileList, type Snapshot, type WorkspaceChange } from "./workspace.mjs";
import type { OmittedFile } from "./worktree.mjs";

export type Options = ParsedArgs["options"];

/** コマンドごとに受け付ける、実行のしかたのフラグ。 */
export interface Modes {
  background?: boolean;
  write?: boolean;
  resume?: boolean;
}
const MAX_CHANGES = 50;

const READ_ONLY_SETTINGS = path.join(PLUGIN_ROOT, "config", "read-only-settings.json");

export function resolveDirectory(value: string | undefined): string {
  const directory = path.resolve(value ?? process.cwd());
  if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CompanionError(t("err.not_directory", { path: directory }), "invalid-arguments");
  }
  return directory;
}

// --prompt-file（cwd 基準）→ 位置引数 → パイプ標準入力の順で選ぶ。空なら fallback を使い、それも無ければ失敗にする。
export async function readTaskPrompt(file: string | undefined, positionals: string[], cwd: string, fallback = ""): Promise<string> {
  let text = "";
  if (file) {
    try {
      text = fs.readFileSync(path.resolve(cwd, file), "utf8");
    } catch (error) {
      throw new CompanionError(t("err.prompt_file", { message: (error as Error).message }), "invalid-arguments");
    }
  } else if (positionals.length) {
    text = positionals.join(" ");
  } else if (!process.stdin.isTTY) {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) text += chunk;
  }
  if (!text.trim() && fallback) return fallback;
  if (!text.trim()) throw new CompanionError(t("err.prompt_missing"), "invalid-arguments");
  return text;
}

// 受け付けないコマンドでも解析はする。本文扱いになり、黙って実行されるのを防ぐため。
function checkModes(options: Options, modes: Modes): void {
  const unsupported = ["stop-gate", ...modes.background ? [] : ["background"], ...modes.resume ? [] : ["resume", "resume-last"]];
  for (const flag of unsupported) {
    if (options[flag]) throw new CompanionError(t("err.unsupported_flag", { flag }), "unsupported-option");
  }
  if (options.write && !modes.write) throw new CompanionError(t("err.write_task_only"), "unsupported-option");
  if (options.background && options.wait) throw new CompanionError(t("err.background_or_wait"), "invalid-arguments");
  if (options.fresh && (options.resume || options["resume-last"])) throw new CompanionError(t("err.resume_or_fresh"), "invalid-arguments");
}

// 本文を ID と読み違えないよう、agy の会話かジョブの ID の形をした引数だけを --resume の値にする。
const isResumeTarget = (next: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(next) || isJobId(next);

export interface Plan {
  /** agy の cwd。 */
  cwd: string;
  /** PATH から agy を探すときに内側を除くワークスペース。 */
  workspace: string;
  /** 前後照合の対象。git 管理外なら null で、照合しない。 */
  gitRoot: string | null;
  /** 読み取りを許すディレクトリ。 */
  readRoot: string;
  prompt: string;
  /** 依頼文に載せたファイル一覧の件数。 */
  fileList?: FileList | null;
  /** 未コミットの変更のうち、差分に載せられなかったもの。 */
  omittedFiles?: OmittedFile[];
  /** 構造化結果の schema のパス。 */
  outputSchema?: string;
  policy?: ToolPolicy;
  /** cwd の中のファイルの作成と編集を許す。gitRoot が要る。 */
  write?: boolean;
  /** 続ける agy の会話。 */
  conversation?: string;
}

/**
 * 書き込みを許すときの設定。write_file(*) の deny は allow より優先されて全部止まるので外し、
 * cwd の外は agy の既定（承認が要る操作を、ヘッドレスでは断る）に任せる。
 */
function writeSettings(cwd: string): string {
  const settings = JSON.parse(fs.readFileSync(READ_ONLY_SETTINGS, "utf8")) as { permissions: { deny: string[] } };
  settings.permissions.deny = settings.permissions.deny.filter((rule) => rule !== "write_file(*)")
    .concat(PROTECTED_DIRECTORIES.map((name) => `write_file(${path.join(cwd, name)})`));
  return JSON.stringify(settings);
}

function agyArguments(options: Options, { outputSchema, write, cwd, conversation }: Plan, timeoutSeconds: number): string[] {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
    "--settings", write ? writeSettings(cwd) : READ_ONLY_SETTINGS];
  if (conversation) args.push("--conversation", conversation);
  if (options.model) args.push("--model", options.model as string);
  if (options.effort) args.push("--effort", options.effort as string);
  if (outputSchema) args.push("--json-schema", outputSchema);
  args.push("--print-timeout", `${timeoutSeconds}s`);
  return args;
}

export interface Execution {
  report: TurnReport & { sessionId: string | null } & Record<string, unknown>;
  text: string;
  /** 最後のツール呼び出しより後の発話だけ。 */
  closing: string;
  structured: unknown;
}

export async function execute(options: Options, plan: Plan, tracker?: Tracker): Promise<Execution> {
  const timeoutSeconds = readTimeoutSeconds(process.env);
  const binary = findAgy(process.env, [plan.workspace, process.cwd()]);
  const before: Snapshot | null = plan.gitRoot ? takeSnapshot(plan.gitRoot) : null;

  const recorder = new TurnRecorder((tool) => tracker?.progress(t("progress.tool", { tool })));
  let received = false;
  const framer = new JsonlFramer((line) => { if (recorder.onLine(line)) received = true; });
  const run = await runOwned(binary, agyArguments(options, plan, timeoutSeconds), {
    cwd: plan.cwd,
    input: `${JSON.stringify({ event: "user", message: { content: plan.prompt } })}\n`,
    timeoutMs: ownDeadlineMs(timeoutSeconds),
    onStart: (pid) => tracker?.agyStarted(pid),
    onStdout: (chunk) => { framer.push(chunk); return received; }
  });
  framer.flush();

  let workspaceCheck = "skipped";
  let workspaceChanges: WorkspaceChange[] = [];
  let workspaceChangeCount = 0;
  let changedFiles: WorkspaceChange[] = [];
  if (before) {
    try {
      const after = takeSnapshot(plan.gitRoot!);
      if (plan.write) ({ changed: changedFiles, unexpected: workspaceChanges } = splitChanges(before, after, plan.gitRoot!, plan.cwd));
      else workspaceChanges = compareSnapshots(before, after);
      workspaceChangeCount = workspaceChanges.length;
      workspaceChanges = workspaceChanges.slice(0, MAX_CHANGES);
      workspaceCheck = "checked";
    } catch {
      workspaceCheck = "failed";
    }
  }
  // 読み取りを許す場所の外で読んでよいのは、agy が今回の会話用に作る場所だけ。
  const brain = brainDirectory(recorder.sessionId);
  const { reportedWrites, ...tools } = recorder.auditTools(plan.cwd, brain ? [plan.readRoot, brain] : [plan.readRoot], plan.write ? WRITE_POLICY : plan.policy, brain);
  const listed = new Set(changedFiles.map((item) => canonical(path.join(plan.gitRoot!, item.path))));
  let outcome = classifyTurn(run, recorder.result);
  // 別の会話で答えたなら、頼んだ続きではない。
  if (outcome.status === "completed" && plan.conversation && recorder.sessionId !== plan.conversation) {
    outcome = { status: "failed", stopReason: null, classification: "conversation-mismatch", message: t("err.conversation_mismatch", { expected: plan.conversation, actual: recorder.sessionId ?? "-" }) };
  }
  return {
    text: recorder.result?.response?.trim() ? recorder.result.response : recorder.partialText(),
    closing: recorder.closingText(),
    structured: recorder.result?.structured_output,
    report: {
      status: outcome.status,
      sessionId: recorder.sessionId,
      model: recorder.model ?? (options.model as string | undefined) ?? null,
      ...tools,
      workspaceCheck,
      workspaceChanges,
      workspaceChangeCount,
      fileList: plan.fileList ?? null,
      omittedFiles: plan.omittedFiles ?? [],
      changedFiles,
      unlistedWrites: reportedWrites.filter((file) => !listed.has(file)),
      stopReason: outcome.stopReason,
      agyStatus: recorder.result?.status ?? null,
      usage: recorder.result?.usage ?? null,
      error: outcome.classification ? { message: outcome.message!, classification: outcome.classification, exitCode: run.exitCode, ...(outcome.guidance ? { guidance: outcome.guidance } : {}) } : null,
      turnStopUnconfirmed: run.turnStopUnconfirmed,
      stderr: run.stderr
    }
  };
}

export function isIncomplete(report: TurnReport): boolean {
  return report.status !== "completed" || report.stopReason !== "end_turn" || report.turnStopUnconfirmed
    || report.unexpectedTools.length > 0 || report.outsideReads.length > 0
    || report.outsideWrites.length > 0 || report.approvalStops.length > 0
    || report.workspaceChanges.length > 0 || report.workspaceCheck === "failed";
}

function failedReport(options: Options, emptyResult: Record<string, unknown>, error: unknown): Record<string, unknown> {
  const failure = error instanceof CompanionError ? error : null;
  return {
    status: "failed",
    sessionId: null,
    model: options.model ?? null,
    ...emptyResult,
    permissionDenials: [],
    unexpectedTools: [],
    outsideReads: [],
    outsideWrites: [],
    approvalStops: [],
    workspaceCheck: "skipped",
    workspaceChanges: [],
    workspaceChangeCount: 0,
    fileList: null,
    omittedFiles: [],
    changedFiles: [],
    unlistedWrites: [],
    stopReason: null,
    agyStatus: null,
    usage: null,
    error: {
      message: (error as Error)?.message ?? String(error),
      classification: failure?.classification ?? "companion-error",
      exitCode: null,
      ...(failure?.guidance ? { guidance: failure.guidance } : {})
    },
    turnStopUnconfirmed: false,
    stderr: ""
  };
}

/** 結果を表示する。未完了なら終了コードを 1 にする。 */
export function printOutcome(outcome: Outcome, json: boolean): void {
  if (json) console.log(JSON.stringify(outcome.payload, null, 2));
  else {
    console.log(outcome.text);
    for (const line of outcome.diagnostics) console.error(line);
  }
  if (!outcome.ok) process.exitCode = 1;
}

/**
 * 引数を解析して body を実行し、結果を表示する。
 * --json では、起動前の失敗も emptyResult を足した同じ形の JSON で返す。
 */
export async function runReported(argv: string[], valueOptions: string[], emptyResult: Record<string, unknown>,
  body: (options: Options, positionals: string[]) => Promise<Outcome>, modes: Modes = {}): Promise<void> {
  let options: Options = {};
  try {
    const parsed = parseCompanionArgs(argv, valueOptions, ["json", "wait", "fresh", "write", "background", "resume-last", "stop-gate"], { resume: isResumeTarget });
    if (parsed.help) { console.log(usage()); return; }
    options = parsed.options;
    checkModes(options, modes);
    printOutcome(await body(options, parsed.positionals), Boolean(options.json));
  } catch (error) {
    if (error instanceof CompanionError) options = error.parsedOptions ?? options;
    if (!options.json) throw error;
    console.log(JSON.stringify(failedReport(options, emptyResult, error), null, 2));
    process.exitCode = 1;
  }
}
