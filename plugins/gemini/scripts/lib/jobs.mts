// ジョブの実行の記録、背景での起動、落ちたジョブの判定、取り消し。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { CompanionError } from "./args.mjs";
import { t } from "./i18n.mjs";
import { PLUGIN_ROOT } from "./paths.mjs";
import { currentProcess, findLeftovers, inspectProcess, spawnedProcess, stopRecordedProcess, waitForExit, waitForLeftovers, type Leftover, type ProcessRef } from "./processes.mjs";
import { appendLog, createJob, currentSession, dropRequest, isActive, isConversationId, isJobId, listJobs, logFile, readResult, takeRequest, updateJob, writeResult, type Job, type JobStatus, type NewJob } from "./state.mjs";

/** 1 回の実行の結果。背景でも前景でも同じもの。 */
export interface Outcome {
  ok: boolean;
  /** --json を付けないときの標準出力。 */
  text: string;
  /** --json を付けないときの標準エラー。 */
  diagnostics: string[];
  /** --json の出力。 */
  payload: Record<string, unknown>;
}

/** 実行の途中経過の受け取り手。 */
export interface Tracker {
  agyStarted(pid: number): void;
  progress(line: string): void;
}

/** 停止時のレビューの hook が companion へ渡す印。このジョブは再開の対象にしない。 */
export const STOP_GATE_ENV = "GEMINI_COMPANION_STOP_GATE";

// 起動の直後に companion が落ち、worker の pid を書けなかったジョブを、落ちたとみなすまでの時間。
const START_GRACE_MS = 60_000;
// 本人だと確かめた結果を使い回す時間。Windows では確かめるたびに 1 秒ほどかかる。
const VERIFIED_MS = 30_000;
const WORKER_EXIT_MS = 3000;
const MAX_LISTED_PIDS = 20;

export const jobTitle = (job: Job) => `Gemini ${{
  review: "Review", "adversarial-review": "Adversarial Review", audit: "Audit", task: "Task", imagine: "Imagine", transfer: "Transfer", "stop-gate": "Stop Gate Review"
}[job.kind]}`;

/** 記録に残す 1 行の説明。 */
export function summarize(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 96 ? `${line.slice(0, 95).replace(/[\uD800-\uDBFF]$/, "")}…` : line;
}

/** 記録に失敗しても実行は続け、最初の 1 回だけ知らせる。 */
function quietly() {
  let reported = false;
  return (action: () => void) => {
    try {
      action();
    } catch (error) {
      if (!reported) console.error(t("diag.record_failed", { message: (error as Error).message }));
      reported = true;
    }
  };
}

async function track(workspace: string, job: Job, body: (tracker: Tracker) => Promise<Outcome>): Promise<Outcome> {
  const attempt = quietly();
  let agy: ProcessRef | null = null;
  const record = () => {
    if (!updateJob(workspace, job.id, () => ({ agy }))) throw new CompanionError(t("err.job_not_found", { job: job.id }), "state");
  };
  const finish = (status: JobStatus, patch: Partial<Job>) => attempt(() => {
    // 取り消し済みの記録は変えない。
    updateJob(workspace, job.id, (current) => isActive(current) ? { status, completedAt: new Date().toISOString(), worker: null, ...(agy ? { agy } : {}), ...patch } : null);
  });
  try {
    const outcome = await body({
      agyStarted: (pid) => {
        agy = spawnedProcess(pid);
        // 背景と再開では、記録の無い agy が残ると止めることも会話を守ることもできないので、依頼を渡さずにやめる。
        if (job.background || job.conversationId) record(); else attempt(record);
        attempt(() => appendLog(workspace, job.id, t("progress.started")));
      },
      progress: (line) => attempt(() => appendLog(workspace, job.id, line))
    });
    const report = outcome.payload as { status?: unknown; sessionId?: unknown; error?: { message?: string } | null; turnStopUnconfirmed?: unknown };
    const status = outcome.ok ? "completed" : report.status === "cancelled" ? "cancelled" : "failed";
    attempt(() => writeResult(workspace, job.id, { status, text: outcome.text, diagnostics: outcome.diagnostics, payload: outcome.payload }));
    finish(status, {
      ...(isConversationId(report.sessionId) ? { conversationId: report.sessionId } : {}),
      errorMessage: outcome.ok ? null : report.error?.message ?? t("job.incomplete"),
      stopUnconfirmed: report.turnStopUnconfirmed === true
    });
    return outcome;
  } catch (error) {
    const guidance = error instanceof CompanionError ? error.guidance : undefined;
    finish("failed", { errorMessage: [(error as Error)?.message ?? String(error), guidance].filter(Boolean).join("\n") });
    throw error;
  }
}

/** 前景で実行し、記録も残す。再開だけは、同じ会話を同時に使わないよう、記録できなければ始めない。 */
export async function runForeground(workspace: string, input: Omit<NewJob, "background" | "worker">, body: (tracker?: Tracker) => Promise<Outcome>): Promise<Outcome> {
  let job: Job;
  try {
    job = createJob(workspace, { ...input, background: false, worker: currentProcess() });
  } catch (error) {
    if (input.conversationId) throw error;
    console.error(t("diag.record_failed", { message: (error as Error).message }));
    return body();
  }
  return track(workspace, job, body);
}

/** 依頼を保存し、それを実行する companion を切り離して起動する。 */
export async function startBackground(workspace: string, input: Omit<NewJob, "background" | "worker">, request: unknown): Promise<Outcome> {
  const job = createJob(workspace, { ...input, background: true, worker: null }, request);
  const log = fs.openSync(logFile(workspace, job.id), "a", 0o600);
  try {
    const child = spawn(process.execPath, [`--config=${path.join(PLUGIN_ROOT, "config", "bunfig.toml")}`, "--no-env-file",
      path.join(PLUGIN_ROOT, "scripts", "gemini-companion.mjs"), "job-worker", workspace, job.id],
    { cwd: process.cwd(), detached: true, shell: false, windowsHide: true, stdio: ["ignore", log, log] });
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
    const worker = spawnedProcess(child.pid!);
    updateJob(workspace, job.id, (current) => current.status === "queued" && !current.worker ? { worker } : null);
  } catch (error) {
    dropRequest(workspace, job.id);
    updateJob(workspace, job.id, (current) => current.status === "queued" ? { status: "failed", completedAt: new Date().toISOString(), errorMessage: (error as Error).message } : null);
    throw error;
  } finally {
    fs.closeSync(log);
  }
  return {
    ok: true,
    text: t("job.started", { title: jobTitle(job), job: job.id }),
    diagnostics: [],
    payload: { jobId: job.id, status: "queued", title: jobTitle(job), summary: job.summary, logFile: logFile(workspace, job.id) }
  };
}

/** 背景の companion の中身。取り消されていれば何もしない。 */
export async function runWorker(workspace: string, id: string, perform: (request: any, tracker: Tracker) => Promise<Outcome>): Promise<void> {
  if (!workspace || !isJobId(id ?? "")) throw new CompanionError(t("err.worker_arguments"), "invalid-arguments");
  const worker = currentProcess();
  let claimed = false;
  const job = updateJob(workspace, id, (current) => {
    claimed = current.status === "queued";
    return claimed ? { status: "running", startedAt: new Date().toISOString(), worker } : null;
  });
  const request = takeRequest(workspace, id);
  if (!job || !claimed) return;
  const outcome = await track(workspace, job, async (tracker) => {
    if (!request) throw new CompanionError(t("err.request_missing"), "state");
    return perform(request, tracker);
  });
  if (!outcome.ok) process.exitCode = 1;
}

const verified = new Map<string, number>();

/** 記録したプロセスが、もう居ないと確かめられたか。分からなければ false。 */
function isLost(ref: ProcessRef): boolean {
  const key = `${ref.pid}:${ref.start}`;
  const fresh = Date.now() - (verified.get(key) ?? -Infinity) < VERIFIED_MS;
  const state = inspectProcess(fresh ? { ...ref, start: null } : ref);
  if (state === "same") verified.set(key, Date.now());
  return state === "gone" || state === "other";
}

const unsettled = new Map<string, number>();

const CONFIRMED = { stopUnconfirmed: false, leftovers: null, leftoversAt: null };

/** ほかの背景のジョブの companion も親が先に終わるので、残った子孫とは数えない。 */
const activeWorkers = (workspace: string) => listJobs(workspace).filter(isActive).flatMap((job) => job.worker?.pid ?? []);

/** agy か子孫が残っているかもしれないか。時間がかかるので、残っていた結果はしばらく使い回す。 */
function checkStopped(workspace: string, job: Job, agy: ProcessRef): Pick<Job, "stopUnconfirmed" | "leftovers" | "leftoversAt"> {
  const key = `${agy.pid}:${agy.start}`;
  if (Date.now() - (unsettled.get(key) ?? -Infinity) < VERIFIED_MS) return { stopUnconfirmed: true, leftovers: job.leftovers, leftoversAt: job.leftoversAt };
  const at = Date.now();
  const left = findLeftovers(agy, job.leftovers, activeWorkers(workspace), job.leftoversAt);
  if (left?.length === 0) return CONFIRMED;
  unsettled.set(key, Date.now());
  return { stopUnconfirmed: true, ...traced(job, agy, left, at) };
}

/** 次に追う分。agy 自身がまだ動いている間は、そこから何が残るか決まらない。 */
export function traced(job: Pick<Job, "leftovers" | "leftoversAt">, agy: ProcessRef | null, left: Leftover[] | null, at: number): Pick<Job, "leftovers" | "leftoversAt"> {
  const { leftovers, leftoversAt } = job;
  if (!agy || !left || left.some((item) => item.pid === agy.pid)) return { leftovers, leftoversAt };
  // 前回の分が全部残っている間は、親を失った子孫を探していないので、時刻を進めない。
  const unchanged = leftovers?.every((old) => left.some((item) => item.pid === old.pid && item.started === old.started));
  return { leftovers: left, leftoversAt: unchanged ? leftoversAt : at };
}

/** 記録を読み、companion が落ちたジョブを失敗にする。 */
export function currentJobs(workspace: string): Job[] {
  return listJobs(workspace).map((job) => {
    if (!isActive(job)) {
      // 後から止まったことを確かめられた。
      if (!job.stopUnconfirmed || !job.agy) return job;
      const checked = checkStopped(workspace, job, job.agy);
      return updateJob(workspace, job.id, () => checked) ?? job;
    }
    if (job.worker ? !isLost(job.worker) : Date.now() - Date.parse(job.createdAt) < START_GRACE_MS) return job;
    dropRequest(workspace, job.id);
    // 結果を書いた後、記録を書く前に落ちたなら、結果のほうを採る。
    const stored = readResult(workspace, job.id);
    const report = stored?.payload as { sessionId?: unknown; error?: { message?: unknown } | null; turnStopUnconfirmed?: unknown } | undefined;
    const message = report?.error?.message;
    // companion が止まったことを確かめて結果を書いていれば、それを信じる。
    const stop = job.agy && report?.turnStopUnconfirmed !== false ? checkStopped(workspace, job, job.agy) : { stopUnconfirmed: false };
    return updateJob(workspace, job.id, (current) => isActive(current) ? {
      status: stored?.status ?? "failed",
      completedAt: new Date().toISOString(),
      worker: null,
      ...(isConversationId(report?.sessionId) ? { conversationId: report.sessionId } : {}),
      errorMessage: stored?.status === "completed" ? null : typeof message === "string" ? message : stored ? t("job.incomplete") : t("job.lost"),
      ...stop
    } : null) ?? job;
  });
}

/** セッションが分かっていれば、その分と、セッションの無い分（MCP など）に絞る。 */
export function sessionJobs(jobs: Job[]): Job[] {
  const session = currentSession();
  return session ? jobs.filter((job) => job.sessionId === session || job.sessionId === null) : jobs;
}

/** id か、1 つに決まる先頭部分で探す。 */
export function findJob(jobs: Job[], reference: string): Job {
  const matches = jobs.filter((job) => job.id === reference);
  if (!matches.length) matches.push(...jobs.filter((job) => job.id.startsWith(reference)));
  if (matches.length > 1) throw new CompanionError(t("err.job_ambiguous", { job: reference }), "invalid-arguments");
  if (!matches.length) throw new CompanionError(t("err.job_not_found", { job: reference }), "job-not-found");
  return matches[0]!;
}

/** 残りは無関係だと利用者が判断したジョブの、停止未確認を外す。プロセスには触らない。agy 自身が居るかもしれなければ外さず、null を返す。 */
export function ignoreLeftovers(workspace: string, job: Job): Job | null {
  if (isActive(job) || (job.agy && ["same", "unknown"].includes(inspectProcess(job.agy)))) return null;
  return updateJob(workspace, job.id, (current) => isActive(current) ? null : CONFIRMED);
}

/**
 * agy と companion を止めて、取り消し済みにする。
 * 本人だと確かめられないプロセスには触らない。止まったと確かめられなければ、記録を変えずに失敗にする。
 */
export async function cancelJob(workspace: string, job: Job): Promise<Job> {
  const finished = !isActive(job);
  const cancelled = (): Partial<Job> => finished ? CONFIRMED : ({ status: "cancelled", completedAt: new Date().toISOString(), worker: null, errorMessage: t("job.cancelled"), ...CONFIRMED });
  // 始まる前なら、これで worker は実行をやめる。
  const queued = updateJob(workspace, job.id, (current) => current.status === "queued" ? { ...cancelled(), worker: current.worker } : null);
  dropRequest(workspace, job.id);
  let agy = queued?.agy ?? job.agy;
  const worker = queued?.worker ?? job.worker;
  let agyStop = agy && await stopRecordedProcess(agy);
  // agy が止まれば companion は自分で終わり、途中までの結果と、変えたファイルの一覧を残す。
  const exited = worker && agy && agyStop !== "no" && inspectProcess(worker) === "same" && await waitForExit(worker.pid, WORKER_EXIT_MS);
  const workerStopped = !worker || exited || await stopRecordedProcess(worker) !== "no";
  const latest = listJobs(workspace).find((item) => item.id === job.id);
  if (!agy && latest?.agy) {
    // companion を止めるまでの間に起動していた分。
    agy = latest.agy;
    agyStop = await stopRecordedProcess(agy);
  }
  // companion が、止まったことを自分で確かめて終わっていれば、もう調べなくてよい。ここで子孫を止め損ねたことは、companion には分からない。
  const settled = agyStop !== "partial" && !finished && latest && !isActive(latest) && !latest.stopUnconfirmed;
  const at = Date.now();
  const left = agyStop === "tree" || settled ? [] : agy ? await waitForLeftovers(agy, job.leftovers, activeWorkers(workspace), job.leftoversAt) : finished ? null : [];
  if (!workerStopped || left?.length !== 0) {
    const names = [worker, agy].filter((ref) => ref && ["same", "unknown"].includes(inspectProcess(ref))).map((ref) => String(ref!.pid));
    names.push(...(left ?? []).filter((item) => !names.includes(String(item.pid))).map((item) => `${item.pid} (${item.name})`));
    const next = traced(job, agy, left, at);
    updateJob(workspace, job.id, (current) => isActive(current) ? next : { stopUnconfirmed: true, ...next });
    const pids = names.length > MAX_LISTED_PIDS ? [...names.slice(0, MAX_LISTED_PIDS), "…"] : names;
    throw new CompanionError(t("err.cancel_unconfirmed", { job: job.id, pids: pids.join(", ") || "-" }), "stop-unconfirmed");
  }
  // 取り消す直前に答えが出ていれば、それを残す。
  const result = updateJob(workspace, job.id, (current) => !finished && current.status === "completed" ? null : cancelled());
  if (!finished && result?.status === "completed") throw new CompanionError(t("err.cancel_finished", { job: job.id }), "job-finished");
  return result ?? job;
}
