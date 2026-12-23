// agy を 1 回呼ぶコマンド（review・audit・task・imagine）の共通部分。
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { findAgy, ownDeadlineMs, readTimeoutSeconds, runOwned } from "./agy.mjs";
import { CompanionError, parseCompanionArgs, type ParsedArgs } from "./args.mjs";
import { classifyTurn, TurnRecorder, type ToolPolicy } from "./events.mjs";
import { JsonlFramer } from "./jsonl.mjs";
import { brainDirectory, PLUGIN_ROOT } from "./paths.mjs";
import type { TurnReport } from "./render.mjs";
import { compareSnapshots, takeSnapshot, type Snapshot, type WorkspaceChange } from "./workspace.mjs";

export type Options = ParsedArgs["options"];

// 解析はするが受け付けないフラグ。一覧から外すと本文扱いになり、黙って実行されるため。
const UNSUPPORTED_FLAGS = ["write", "background", "resume", "resume-last", "stop-gate"];

export function resolveDirectory(value: string | undefined): string {
  const directory = path.resolve(value ?? process.cwd());
  if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CompanionError(`Not a directory: ${directory}`, "invalid-arguments");
  }
  return directory;
}

// --prompt-file（cwd 基準）→ 位置引数 → パイプ標準入力の順で選び、空なら失敗にする。
export async function readTaskPrompt(file: string | undefined, positionals: string[], cwd: string): Promise<string> {
  let text = "";
  if (file) {
    try {
      text = fs.readFileSync(path.resolve(cwd, file), "utf8");
    } catch (error) {
      throw new CompanionError(`The prompt file could not be read: ${(error as Error).message}`, "invalid-arguments");
    }
  } else if (positionals.length) {
    text = positionals.join(" ");
  } else if (!process.stdin.isTTY) {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) text += chunk;
  }
  if (!text.trim()) throw new CompanionError("A prompt is required: pass it as arguments, with --prompt-file, or on stdin.", "invalid-arguments");
  return text;
}

function rejectUnsupportedFlags(options: Options): void {
  for (const flag of UNSUPPORTED_FLAGS) {
    if (options[flag]) throw new CompanionError(`--${flag} is not supported: this plugin only runs read-only in the foreground.`, "unsupported-option");
  }
}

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
  /** 構造化結果の schema のパス。 */
  outputSchema?: string;
  policy?: ToolPolicy;
}

function agyArguments(options: Options, outputSchema: string | undefined, timeoutSeconds: number): string[] {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
    "--settings", path.join(PLUGIN_ROOT, "config", "read-only-settings.json")];
  if (options.model) args.push("--model", options.model as string);
  if (options.effort) args.push("--effort", options.effort as string);
  if (outputSchema) args.push("--json-schema", outputSchema);
  args.push("--print-timeout", `${timeoutSeconds}s`);
  return args;
}

export interface Execution {
  report: TurnReport & { sessionId: string | null } & Record<string, unknown>;
  text: string;
  structured: unknown;
}

export async function execute(options: Options, plan: Plan): Promise<Execution> {
  const timeoutSeconds = readTimeoutSeconds(process.env);
  const binary = findAgy(process.env, [plan.workspace, process.cwd()]);
  const before: Snapshot | null = plan.gitRoot ? takeSnapshot(plan.gitRoot) : null;

  const recorder = new TurnRecorder();
  let received = false;
  const framer = new JsonlFramer((line) => { if (recorder.onLine(line)) received = true; });
  const run = await runOwned(binary, agyArguments(options, plan.outputSchema, timeoutSeconds), {
    cwd: plan.cwd,
    input: `${JSON.stringify({ event: "user", message: { content: plan.prompt } })}\n`,
    timeoutMs: ownDeadlineMs(timeoutSeconds),
    onStdout: (chunk) => { framer.push(chunk); return received; }
  });
  framer.flush();

  let workspaceCheck = "skipped";
  let workspaceChanges: WorkspaceChange[] = [];
  if (before) {
    try {
      workspaceChanges = compareSnapshots(before, takeSnapshot(plan.gitRoot!));
      workspaceCheck = "checked";
    } catch {
      workspaceCheck = "failed";
    }
  }
  // 読み取りを許す場所の外で読んでよいのは、agy が今回の会話用に作る場所だけ。
  const brain = brainDirectory(recorder.sessionId);
  const tools = recorder.auditTools(plan.cwd, brain ? [plan.readRoot, brain] : [plan.readRoot], plan.policy);
  const outcome = classifyTurn(run, recorder.result);
  return {
    text: recorder.result?.response ?? recorder.partialText(),
    structured: recorder.result?.structured_output,
    report: {
      status: outcome.status,
      sessionId: recorder.sessionId,
      model: recorder.model ?? (options.model as string | undefined) ?? null,
      ...tools,
      workspaceCheck,
      workspaceChanges,
      stopReason: outcome.stopReason,
      agyStatus: recorder.result?.status ?? null,
      usage: recorder.result?.usage ?? null,
      error: outcome.classification ? { message: outcome.message!, classification: outcome.classification, exitCode: run.exitCode } : null,
      turnStopUnconfirmed: run.turnStopUnconfirmed,
      stderr: run.stderr
    }
  };
}

export function isIncomplete(report: TurnReport): boolean {
  return report.status !== "completed" || report.stopReason !== "end_turn" || report.turnStopUnconfirmed
    || report.unexpectedTools.length > 0 || report.outsideReads.length > 0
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
    workspaceCheck: "skipped",
    workspaceChanges: [],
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

/**
 * 引数を解析して body を実行する。body が false を返すか失敗すれば終了コードを 1 にする。
 * --json では、起動前の失敗も emptyResult を足した同じ形の JSON で返す。
 */
export async function runReported(argv: string[], valueOptions: string[], emptyResult: Record<string, unknown>,
  body: (options: Options, positionals: string[]) => Promise<boolean>): Promise<void> {
  let options: Options = {};
  try {
    const parsed = parseCompanionArgs(argv, valueOptions, ["json", "wait", "fresh", ...UNSUPPORTED_FLAGS]);
    options = parsed.options;
    rejectUnsupportedFlags(options);
    if (!await body(options, parsed.positionals)) process.exitCode = 1;
  } catch (error) {
    if (error instanceof CompanionError) options = error.parsedOptions ?? options;
    if (!options.json) throw error;
    console.log(JSON.stringify(failedReport(options, emptyResult, error), null, 2));
    process.exitCode = 1;
  }
}
