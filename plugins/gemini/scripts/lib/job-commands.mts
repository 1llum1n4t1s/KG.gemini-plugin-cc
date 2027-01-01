// status・result・cancel コマンドと、再開する会話の選択。
import { CompanionError, parseCompanionArgs } from "./args.mjs";
import { t } from "./i18n.mjs";
import { buildStatus, renderCancel, renderJob, renderStatus, renderStoredResult, viewJob } from "./job-render.mjs";
import { cancelJob, currentJobs, findJob, ignoreLeftovers, jobTitle, sessionJobs, type Outcome } from "./jobs.mjs";
import { wait } from "./processes.mjs";
import { conversationBusy, isActive, isConversationId, listJobs, readResult, resolveWorkspace, type Job } from "./state.mjs";
import { printOutcome, resolveDirectory, type Options } from "./turn.mjs";
import { usage } from "./usage.mjs";

const DEFAULT_WAIT_MS = 240_000;
const POLL_MS = 1000;

const shown = (text: string, payload: object): Outcome => ({ ok: true, text, diagnostics: [], payload: payload as Record<string, unknown> });

async function waitForJob(workspace: string, job: Job, timeoutMs: number): Promise<Job> {
  const deadline = Date.now() + timeoutMs;
  while (isActive(job) && Date.now() < deadline) {
    await wait(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
    job = findJob(currentJobs(workspace), job.id);
  }
  return job;
}

async function status(workspace: string, reference: string | undefined, options: Options): Promise<Outcome> {
  const timeoutMs = options["timeout-ms"] === undefined ? DEFAULT_WAIT_MS : Number(options["timeout-ms"] || NaN);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) throw new CompanionError(t("err.timeout_ms"), "invalid-arguments");
  const jobs = currentJobs(workspace);
  if (!reference) {
    if (options.wait) throw new CompanionError(t("err.wait_needs_job"), "invalid-arguments");
    const report = buildStatus(workspace, jobs, Boolean(options.all));
    return shown(renderStatus(report), report);
  }
  let job = findJob(jobs, reference);
  if (options.wait) job = await waitForJob(workspace, job, timeoutMs);
  const waitTimedOut = Boolean(options.wait) && isActive(job);
  const view = viewJob(workspace, job);
  return shown(renderJob(view, waitTimedOut), { workspaceRoot: workspace, job: view, ...(options.wait ? { waitTimedOut, timeoutMs } : {}) });
}

async function result(workspace: string, reference: string | undefined): Promise<Outcome> {
  const jobs = currentJobs(workspace);
  const listed = sessionJobs(jobs);
  const job = reference ? findJob(jobs, reference) : listed.find((item) => !isActive(item)) ?? listed[0];
  if (!job) throw new CompanionError(t("err.no_finished_job"), "job-not-found");
  if (isActive(job)) throw new CompanionError(t("err.job_active", { job: job.id, status: job.status }), "job-active");
  const stored = readResult(workspace, job.id);
  return shown(renderStoredResult(job, stored), { job: viewJob(workspace, job), result: stored?.payload ?? null });
}

async function cancel(workspace: string, reference: string | undefined, ignore: boolean): Promise<Outcome> {
  if (ignore && !reference) throw new CompanionError(t("err.ignore_needs_job"), "invalid-arguments");
  const unconfirmed = new Set(listJobs(workspace).filter((job) => job.stopUnconfirmed).map((job) => job.id));
  const jobs = currentJobs(workspace);
  // 終わっていても、agy が残っているかもしれないものは止められる。
  const open = jobs.filter((job) => isActive(job) || job.stopUnconfirmed);
  // 今の確認で、残りが見つからなかったもの。
  const settled = jobs.filter((job) => unconfirmed.has(job.id) && !open.includes(job));
  const candidates = reference ? [] : sessionJobs(open.length ? open : settled);
  if (candidates.length > 1) throw new CompanionError(t("err.cancel_choose"), "invalid-arguments");
  const job = reference ? findJob(jobs, reference) : candidates[0];
  if (!job) throw new CompanionError(t("err.nothing_to_cancel"), "job-not-found");
  if (settled.includes(job)) return shown(renderCancel(job), { jobId: job.id, status: job.status, title: jobTitle(job) });
  if (!open.includes(job)) throw new CompanionError(t("err.cancel_finished", { job: job.id }), "job-finished");
  const ignored = ignore ? ignoreLeftovers(workspace, job) : null;
  if (ignored) return shown(renderCancel(ignored, true), { jobId: job.id, status: ignored.status, title: jobTitle(job), leftoversIgnored: true });
  const cancelled = await cancelJob(workspace, job);
  return shown(renderCancel(cancelled), { jobId: job.id, status: cancelled.status, title: jobTitle(job) });
}

export async function runJobCommand(command: "status" | "result" | "cancel", argv: string[]): Promise<void> {
  let options: Options = {};
  try {
    const parsed = parseJobArgs(command, argv);
    options = parsed.options;
    if (parsed.help) { console.log(usage()); return; }
    if (parsed.references.length > 1) throw new CompanionError(t("err.job_argument", { argument: parsed.references[1] }), "invalid-arguments");
    const workspace = resolveWorkspace(resolveDirectory(options.cwd as string | undefined));
    const [reference] = parsed.references;
    printOutcome(command === "status" ? await status(workspace, reference, options) : command === "result" ? await result(workspace, reference) : await cancel(workspace, reference, Boolean(options["ignore-leftovers"])), Boolean(options.json));
  } catch (error) {
    if (error instanceof CompanionError) options = error.parsedOptions ?? options;
    if (!options.json) throw error;
    const classification = error instanceof CompanionError ? error.classification : "companion-error";
    printOutcome({ ok: false, text: "", diagnostics: [], payload: { status: "failed", error: { message: (error as Error).message, classification, exitCode: null } } }, true);
  }
}

/** 本文が無いコマンドなので、ジョブの ID の後ろに書いたオプションも読む。ホストは引数全体を 1 引数で渡すことがある。 */
function parseJobArgs(command: string, argv: string[]) {
  const values = command === "status" ? ["cwd", "timeout-ms"] : ["cwd"];
  const booleans = command === "status" ? ["json", "wait", "all"] : command === "cancel" ? ["json", "ignore-leftovers"] : ["json"];
  let rest = argv.length === 1 && !argv[0]!.startsWith("-") ? argv[0]!.split(/\s+/).filter(Boolean) : argv;
  const options: Options = {};
  const references: string[] = [];
  for (;;) {
    const parsed = parseCompanionArgs(rest, values, booleans);
    Object.assign(options, parsed.options);
    const [reference, ...after] = parsed.positionals;
    if (parsed.help || reference === undefined) return { options, references, help: parsed.help };
    if (reference.startsWith("-")) throw Object.assign(new CompanionError(t("err.job_argument", { argument: reference }), "invalid-arguments"), { parsedOptions: { json: after.includes("--json"), ...options } });
    if (reference.trim()) references.push(reference);
    rest = after;
  }
}

/** 同じワークスペースで記録した、終わった task と transfer の会話から選ぶ。 */
export function resolveConversation(workspace: string, target: string | null): string {
  const jobs = currentJobs(workspace).filter((job) => job.kind === "task" || job.kind === "transfer");
  const busy = (job: Job) => isActive(job) || job.stopUnconfirmed;
  const candidates = target === null ? sessionJobs(jobs) : jobs.filter((job) => job.id === target || job.conversationId === target);
  // 指定が無いときは、実行中のものだけで止める。停止未確認は、選んだ会話のものだけを見る。
  const active = candidates.find(target === null ? isActive : busy);
  if (active) throw conversationBusy(active);
  const found = candidates.find((job) => isConversationId(job.conversationId))?.conversationId;
  const unconfirmed = found && jobs.find((job) => job.conversationId === found && busy(job));
  if (unconfirmed) throw conversationBusy(unconfirmed);
  if (!found) throw new CompanionError(target === null ? t("err.nothing_to_resume") : t("err.conversation_unknown", { id: target }), "conversation-not-found");
  return found;
}
