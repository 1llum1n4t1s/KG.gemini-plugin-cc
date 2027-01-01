#!/usr/bin/env bun
// Stop の hook。/gemini:setup --enable-review-gate で有効にしたワークスペースでだけ、直前のターンの変更を Gemini に調べさせる。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { findAgy, readTimeoutSeconds } from "./lib/agy.mjs";
import { displayPath, findGitRoot } from "./lib/git.mjs";
import { t } from "./lib/i18n.mjs";
import { STOP_GATE_ENV } from "./lib/jobs.mjs";
import { PLUGIN_ROOT } from "./lib/paths.mjs";
import { isAlive } from "./lib/processes.mjs";
import { isActive, listJobs, readReviewGate, resolveWorkspace, SESSION_ENV } from "./lib/state.mjs";
import { collectWorktreeReview } from "./lib/worktree.mjs";

// hooks.json の期限（900 秒）より先に agy が、次に companion が止まるようにして、理由を返せるようにする。
const AGY_TIMEOUT_SECONDS = 13 * 60;
const REVIEW_TIMEOUT_MS = 14 * 60 * 1000;
const MAX_LISTED_OMITTED = 100;

interface HookInput {
  session_id?: string;
  cwd?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string;
}

/** agy は git を実行できないので、未コミットの変更を依頼文に載せる。 */
function uncommittedChanges(cwd: string): string {
  let text: string;
  try {
    const root = findGitRoot(cwd);
    const review = root ? collectWorktreeReview(root) : null;
    // 中身を載せられない変更しか無いときに、変更が無いとは伝えない。
    const omitted = review?.omittedFiles.slice(0, MAX_LISTED_OMITTED).map((item) => `${displayPath(item.path)}: ${item.reason}`).join("\n");
    text = !review ? "This directory is not a git repository." : review.content || (omitted ? `These files may have changed, but their contents cannot be shown:\n${omitted}` : "There are no uncommitted changes.");
  } catch (error) {
    text = `The uncommitted changes could not be collected: ${(error as Error).message}`;
  }
  return `<uncommitted_changes>\n${text}\n</uncommitted_changes>`;
}

function buildPrompt(input: HookInput, cwd: string): string {
  const response = String(input.last_assistant_message ?? "").trim();
  const values: Record<string, string> = {
    CLAUDE_RESPONSE_BLOCK: response ? `Previous Claude response:\n${response}` : "",
    UNCOMMITTED_CHANGES: uncommittedChanges(cwd)
  };
  return fs.readFileSync(path.join(PLUGIN_ROOT, "prompts", "stop-review-gate.md"), "utf8").replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => values[key] ?? "");
}

// 文の先頭にある印。調べる前の発話が、改行なしで回答の前に付くことがある。文の途中の言及は印とみなさない。
const findMark = (answer: string, mark: "BLOCK" | "ALLOW") => new RegExp(`(?:^|[\\r\\n.。!！?？…])\\s*${mark}:([^\\r\\n]*)`).exec(answer);

/**
 * 止める理由。止めなくてよければ null。closing は調べた後の発話で、その最初の行に印があれば、それで決める。
 * 無ければ回答全体から探す。途中の発話も入るので、印はどの文にあってもよく、BLOCK を優先する。
 */
function blockReason(answer: string, closing: string): string | null {
  if (/^\s*ALLOW:/.test(closing)) return null;
  if (/^\s*BLOCK:/.test(closing)) answer = closing;
  const block = findMark(answer, "BLOCK");
  if (block) return t("gate.blocked", { reason: block[1]!.trim() || answer.trim() });
  return findMark(answer, "ALLOW") ? null : t("gate.unexpected");
}

function review(input: HookInput, cwd: string): string | null {
  const result = spawnSync(process.execPath, [`--config=${path.join(PLUGIN_ROOT, "config", "bunfig.toml")}`, "--no-env-file", path.join(PLUGIN_ROOT, "scripts", "gemini-companion.mjs"), "task", "--json"], {
    cwd, input: buildPrompt(input, cwd), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: false, windowsHide: true, timeout: REVIEW_TIMEOUT_MS,
    env: {
      ...process.env, [STOP_GATE_ENV]: "1",
      GEMINI_PLUGIN_TIMEOUT_SECONDS: String(Math.min(readTimeoutSeconds(process.env), AGY_TIMEOUT_SECONDS)),
      ...(input.session_id ? { [SESSION_ENV]: input.session_id } : {})
    }
  });
  let report: any = null;
  try { report = JSON.parse(result.stdout); } catch { /* 下で失敗として扱う。 */ }
  if (result.status !== 0 || typeof report?.finalMessage !== "string") {
    const detail = report?.error?.message ?? (String(result.error?.message ?? result.stderr ?? "").trim() || t("job.incomplete"));
    return t("gate.failed", { detail });
  }
  return blockReason(report.finalMessage, String(report.closingMessage ?? ""));
}

function main(): void {
  const input: HookInput = JSON.parse(fs.readFileSync(0, "utf8").trim() || "{}");
  // この hook が止めた後の続きなら、もう止めない。
  if (input.stop_hook_active) return;
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const workspace = resolveWorkspace(cwd);
  const running = listJobs(workspace).find((job) => isActive(job) && job.sessionId === (input.session_id ?? null) && job.worker && isAlive(job.worker.pid));
  const note = running ? t("gate.job_running", { job: running.id }) : "";
  if (readReviewGate(workspace)) {
    let ready = true;
    try {
      findAgy(process.env, [cwd]);
    } catch (error) {
      ready = false;
      console.error(t("gate.not_ready", { detail: (error as Error).message }));
    }
    const reason = ready ? review(input, cwd) : null;
    if (reason) {
      console.log(JSON.stringify({ decision: "block", reason: [note, reason].filter(Boolean).join(" ") }));
      return;
    }
  }
  if (note) console.error(note);
}

try {
  main();
} catch (error) {
  console.error((error as Error)?.message ?? String(error));
  process.exitCode = 1;
}
