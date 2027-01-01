// status・result・cancel の表示。
import fs from "node:fs";

import { escapeFormatControls } from "./git.mjs";
import { t } from "./i18n.mjs";
import { jobTitle, sessionJobs } from "./jobs.mjs";
import { isActive, logFile, readReviewGate, type Job, type StoredResult } from "./state.mjs";

const MAX_LISTED_JOBS = 8;
const MAX_PROGRESS_LINES = 4;

export const resumeCommand = (conversationId: string) => `agy --conversation ${conversationId}`;

function duration(from: string, to: string | null): string {
  const seconds = Math.max(0, Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

function progressPreview(file: string): string[] {
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/).filter((line) => /^\[\d{4}-/.test(line))
      .slice(-MAX_PROGRESS_LINES).map((line) => line.replace(/^\[[^\]]*\] /, ""));
  } catch {
    return [];
  }
}

export interface JobView extends Job {
  title: string;
  /** 実行中は今までの、終わっていれば全体の時間。 */
  elapsed: string;
  logFile: string;
  progressPreview: string[];
}

export function viewJob(workspace: string, job: Job): JobView {
  const log = logFile(workspace, job.id);
  return { ...job, title: jobTitle(job), elapsed: duration(job.startedAt ?? job.createdAt, job.completedAt), logFile: log, progressPreview: isActive(job) ? progressPreview(log) : [] };
}

export function buildStatus(workspace: string, jobs: Job[], all: boolean) {
  const listed = all ? jobs : sessionJobs(jobs);
  const view = (job: Job) => viewJob(workspace, job);
  const finished = listed.filter((job) => !isActive(job));
  const stopReviewGate = readReviewGate(workspace);
  return {
    workspaceRoot: workspace,
    config: { stopReviewGate },
    running: listed.filter(isActive).map(view),
    latestFinished: finished[0] ? view(finished[0]) : null,
    recent: finished.slice(1, all ? undefined : MAX_LISTED_JOBS).map(view),
    needsReview: stopReviewGate
  };
}

const plain = (text: string) => escapeFormatControls(text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " "));
const cell = (text: string) => plain(text).replaceAll("|", "\\|");

function activeTable(jobs: JobView[]): string[] {
  const columns = [t("status.job"), t("status.kind"), t("status.status"), t("status.elapsed"), t("status.summary"), t("status.actions")];
  return [
    t("status.active"),
    `| ${columns.join(" | ")} |`,
    `|${" --- |".repeat(columns.length)}`,
    ...jobs.map((job) => `| ${[job.id, job.kind, job.status, job.elapsed, cell(job.summary), `\`/gemini:status ${job.id}\`<br>\`/gemini:cancel ${job.id}\``].join(" | ")} |`)
  ];
}

function jobDetails(job: JobView, single = false): string[] {
  const active = isActive(job);
  const lines = [`- ${job.id} | ${job.status} | ${job.title}`];
  const add = (key: string, value: string) => lines.push(`  ${t("status.line", { label: key, value })}`);
  if (job.summary) add(t("status.summary"), plain(job.summary));
  add(active ? t("status.elapsed") : t("status.duration"), job.elapsed);
  if (job.conversationId) {
    add(t("status.conversation"), job.conversationId);
    add(t("status.resume"), resumeCommand(job.conversationId));
  }
  if (job.errorMessage) add(t("status.error"), plain(job.errorMessage));
  if (single || active || job.status === "failed") add(t("status.log"), job.logFile);
  if (job.stopUnconfirmed) lines.push(`  ${t("status.stop_unconfirmed", { job: job.id })}`);
  if (single && active) add(t("status.cancel"), `/gemini:cancel ${job.id}`);
  if (single && !active) add(t("status.result"), `/gemini:result ${job.id}`);
  if (single && !active && job.write) add(t("status.review"), "/gemini:review");
  if (job.progressPreview.length) lines.push(`  ${t("status.progress")}`, ...job.progressPreview.map((line) => `    ${plain(line)}`));
  return lines;
}

export function renderStatus(report: ReturnType<typeof buildStatus>): string {
  const lines = ["# Gemini Status", "", report.config.stopReviewGate ? t("status.gate_on") : t("status.gate_off"), ""];
  if (report.running.length) lines.push(...activeTable(report.running), "", t("status.live"), ...report.running.flatMap((job) => jobDetails(job)), "");
  if (report.latestFinished) lines.push(t("status.latest"), ...jobDetails(report.latestFinished), "");
  if (report.recent.length) lines.push(t("status.recent"), ...report.recent.flatMap((job) => jobDetails(job)), "");
  if (!report.running.length && !report.latestFinished) lines.push(t("status.none"));
  if (report.needsReview) lines.push(t("status.gate_note"));
  return lines.join("\n").trimEnd();
}

export function renderJob(job: JobView, waitTimedOut: boolean): string {
  return ["# Gemini Job Status", "", ...jobDetails(job, true), ...(waitTimedOut ? ["", t("status.wait_timeout")] : [])].join("\n");
}

export function renderStoredResult(job: Job, stored: StoredResult | null): string {
  const lines = [`# ${jobTitle(job)}`, "", t("status.line", { label: t("status.job"), value: job.id }), t("status.line", { label: t("status.status"), value: job.status })];
  if (job.status !== "completed" && job.errorMessage) lines.push(t("status.line", { label: t("status.error"), value: job.errorMessage }));
  lines.push("", stored ? stored.text.trimEnd() : t("result.none"));
  if (stored?.diagnostics.length) lines.push("", ...stored.diagnostics);
  if (job.conversationId) {
    lines.push("", t("status.line", { label: t("status.conversation"), value: job.conversationId }),
      t("status.line", { label: t("status.resume"), value: resumeCommand(job.conversationId) }));
  }
  return lines.join("\n");
}

export function renderCancel(job: Job, ignored = false): string {
  return ["# Gemini Cancel", "", t(ignored ? "cancel.ignored" : job.status === "cancelled" ? "cancel.done" : "cancel.settled", { job: job.id }), "",
    `- ${jobTitle(job)}${job.summary ? `: ${plain(job.summary)}` : ""}`, `- ${t("cancel.hint")}`].join("\n");
}
