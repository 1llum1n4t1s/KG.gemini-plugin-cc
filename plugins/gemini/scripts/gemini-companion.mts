#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { findAgy, readTimeoutSeconds } from "./lib/agy.mjs";
import { CompanionError } from "./lib/args.mjs";
import { collectBranchReview, displayPath, findGitRoot, gitOutput } from "./lib/git.mjs";
import { t } from "./lib/i18n.mjs";
import { runImagine } from "./lib/imagine.mjs";
import { resolveConversation, runJobCommand } from "./lib/job-commands.mjs";
import { resumeCommand } from "./lib/job-render.mjs";
import { runForeground, runWorker, startBackground, STOP_GATE_ENV, summarize, type Outcome, type Tracker } from "./lib/jobs.mjs";
import { canonical, hasProtectedDirectory, PLUGIN_ROOT, PROTECTED_DIRECTORIES } from "./lib/paths.mjs";
import { describeOmission, diagnosticLines, renderReview } from "./lib/render.mjs";
import { buildReviewPrompt, normalizeLanguageTag, readReviewResult } from "./lib/review.mjs";
import { runSetup } from "./lib/setup.mjs";
import { isConversationId, resolveWorkspace } from "./lib/state.mjs";
import { fitConversation, readConversation, resolveTranscript } from "./lib/transfer.mjs";
import { execute, isIncomplete, readTaskPrompt, resolveDirectory, runReported, type Execution, type Options, type Plan } from "./lib/turn.mjs";
import { EFFORTS, SCOPES, usage } from "./lib/usage.mjs";
import { accessGuidance, assertNoAgentConfig } from "./lib/workspace.mjs";
import { collectWorktreeReview } from "./lib/worktree.mjs";

type Command = "review" | "adversarial-review" | "audit" | "task";
const REVIEW_KINDS = { review: "Review", "adversarial-review": "Adversarial Review", audit: "Audit" };

const BRANCH_SCOPE = "The diff covers committed changes only. Files on disk may also contain uncommitted changes; do not report those as part of this change.";
const WORKTREE_SCOPE = "The diff covers uncommitted changes only: first what is staged, then what is unstaged or untracked. Files on disk contain all of them, so a staged change can already be changed again by the unstaged diff; judge the final state. Files listed as not shown are not part of the diff: do not read them, because they can hold decrypted secrets or content from outside the repository, and mention in the summary that they were not reviewed.";

const CONTINUE_PROMPT = "Continue from the current state of this conversation. Pick the next highest-value step and follow through until the task is resolved.";
const OMITTED_CONTEXT = "The beginning of the conversation was left out because it is too long.";

interface TextPlan extends Plan {
  /** 依頼文ではなく、表示に使う対象の説明。 */
  target: string;
  /** 記録に残す 1 行。 */
  summary: string;
}

function assertEffort(effort: string | undefined): void {
  if (effort !== undefined && !EFFORTS.includes(effort)) throw new CompanionError(t("err.effort", { value: effort, values: EFFORTS.join(", ") }), "invalid-arguments");
}

async function prepare(command: Command, options: Options, positionals: string[]): Promise<TextPlan> {
  const diffReview = command === "review" || command === "adversarial-review";
  assertEffort(options.effort as string | undefined);
  const scope = (options.scope as string | undefined) ?? "auto";
  if (diffReview && !SCOPES.includes(scope)) throw new CompanionError(t("err.scope", { value: scope, values: SCOPES.join(", ") }), "invalid-arguments");
  if (diffReview && scope === "working-tree" && options.base !== undefined) {
    throw new CompanionError(t("err.base_scope"), "invalid-arguments");
  }
  if (command === "audit" && options.base !== undefined) throw new CompanionError(t("err.base_audit"), "invalid-arguments");
  const language = options.language === undefined ? undefined : normalizeLanguageTag(options.language as string);

  const cwd = resolveDirectory(options.cwd as string | undefined);
  const resume = options.resume || options["resume-last"];
  const request = command === "task" ? await readTaskPrompt(options["prompt-file"] as string | undefined, positionals, cwd, resume ? CONTINUE_PROMPT : "") : positionals.join(" ");
  const found = findGitRoot(cwd);
  const gitRoot = found ? path.resolve(found) : null;
  if (!gitRoot && command !== "task") throw new CompanionError(t("err.needs_git", { command }), "git");
  const write = Boolean(options.write);
  if (write && !gitRoot) throw new CompanionError(t("err.write_needs_git"), "git");
  if (write && hasProtectedDirectory(path.relative(canonical(gitRoot!), canonical(cwd)))) {
    throw new CompanionError(t("err.write_directory", { names: PROTECTED_DIRECTORIES.join(", ") }), "invalid-arguments");
  }
  // review / audit はリポジトリ全体が対象なのでルートで、task は指定された場所で動かす。
  const agyCwd = command === "task" ? cwd : gitRoot!;
  assertNoAgentConfig(agyCwd, gitRoot ?? agyCwd);

  const conversation = resume ? resolveConversation(resolveWorkspace(cwd), typeof options.resume === "string" ? options.resume : null) : undefined;
  const base = { cwd: agyCwd, workspace: agyCwd, gitRoot, readRoot: gitRoot ?? agyCwd };
  const { text: access, fileList } = accessGuidance(agyCwd, gitRoot ? agyCwd : null, write);
  if (command === "task") return { ...base, write, fileList, conversation, target: "task", summary: summarize(request), prompt: `${request}\n\n${access}\n` };
  const { omittedFiles, target, ...input } = diffReview ? collectDiff(gitRoot!, scope, options.base as string | undefined)
    : { targetLabel: "full repository", target: t("target.repository"), content: `## Recent Commits\n\n${recentCommits(gitRoot!)}\n`, omittedFiles: [] };
  const prompt = buildReviewPrompt(PLUGIN_ROOT, command, { focus: request, language, access, ...input });
  return { ...base, prompt, fileList, omittedFiles, target, summary: summarize(request.trim() ? `${target}: ${request}` : target), outputSchema: path.join(PLUGIN_ROOT, "schemas", "review-output.schema.json") };
}

/** auto は、--base が無く未コミットの変更があれば作業ツリーを、無ければブランチの差分を対象にする。 */
function collectDiff(gitRoot: string, scope: string, base: string | undefined) {
  const worktree = scope === "branch" || base !== undefined ? null : collectWorktreeReview(gitRoot);
  if (worktree?.content) {
    return { targetLabel: "uncommitted changes (staged, unstaged, and untracked)", target: t("target.worktree"), diffScope: WORKTREE_SCOPE, content: worktree.content, omittedFiles: worktree.omittedFiles };
  }
  const omittedFiles = worktree?.omittedFiles ?? [];
  const note = omittedFiles.length ? ` ${t("err.omitted_note", { count: omittedFiles.length, path: displayPath(omittedFiles[0]!.path), reason: describeOmission(omittedFiles[0]!.reason) })}` : "";
  if (scope === "working-tree") throw new CompanionError(`${t("err.no_changes")}${note}`, "no-changes");
  try {
    const branch = collectBranchReview(gitRoot, base);
    return { targetLabel: `branch diff against ${branch.baseRef} (committed changes only)`, target: t("target.branch", { base: branch.baseRef }), diffScope: BRANCH_SCOPE, content: branch.content, omittedFiles };
  } catch (error) {
    if (note && error instanceof CompanionError) error.message += note;
    throw error;
  }
}

function recentCommits(gitRoot: string): string {
  try {
    return gitOutput(gitRoot, ["log", "--oneline", "--decorate", "-n", "15"]).trim() || "(none)";
  } catch {
    return "(none)";
  }
}

function taskOutcome({ report, text, closing }: Execution): Outcome {
  if (!text.trim() && !isIncomplete(report) && !report.changedFiles.length && !report.unlistedWrites.length) {
    report.status = "failed";
    report.error = { message: t("err.empty_response"), classification: "empty-response", exitCode: null };
  }
  return {
    ok: !isIncomplete(report),
    text: text || report.error?.message || t("review.no_output"),
    diagnostics: diagnosticLines(report),
    payload: { ...report, finalMessage: text, closingMessage: closing }
  };
}

function reviewOutcome({ report, text, structured }: Execution, kind: string, target: string): Outcome {
  const { result, parseError } = readReviewResult(structured, text);
  const incomplete = isIncomplete(report) || parseError !== null || result?.verdict === "incomplete";
  if (incomplete && result) result.verdict = "incomplete";
  return {
    ok: !incomplete,
    text: renderReview({ kind, targetLabel: target }, result, parseError, text),
    diagnostics: diagnosticLines(report),
    payload: { ...report, reviewText: text, result, parseError }
  };
}

/** agy を 1 回動かす。前景と背景で同じ処理を通る。 */
async function perform(command: Command, options: Options, plan: TextPlan, tracker?: Tracker): Promise<Outcome> {
  const execution = await execute(options, plan, tracker);
  return command === "task" ? taskOutcome(execution) : reviewOutcome(execution, REVIEW_KINDS[command], plan.target);
}

function runTextCommand(command: Command, argv: string[]): Promise<void> {
  const task = command === "task";
  const values = task ? ["model", "effort", "cwd", "prompt-file"] : ["model", "effort", "cwd", "base", "scope", "language"];
  const emptyResult = task ? { finalMessage: "", closingMessage: "" } : { reviewText: "", result: null, parseError: null };
  // 停止時のレビューの hook が付ける印。agy には渡さない。
  const stopGate = task && Boolean(process.env[STOP_GATE_ENV]);
  delete process.env[STOP_GATE_ENV];
  return runReported(argv, values, emptyResult, async (options, positionals) => {
    const plan = await prepare(command, options, positionals);
    const workspace = resolveWorkspace(plan.cwd);
    const job = { kind: stopGate ? "stop-gate" as const : command, write: Boolean(plan.write), summary: stopGate ? t("job.stop_gate") : plan.summary, conversationId: plan.conversation ?? null };
    if (!options.background) return runForeground(workspace, job, (tracker) => perform(command, options, plan, tracker));
    // 起動できない理由は、切り離す前に知らせる。
    readTimeoutSeconds(process.env);
    findAgy(process.env, [plan.workspace, process.cwd()]);
    return startBackground(workspace, job, { command, options: { model: options.model, effort: options.effort }, plan });
  }, { background: true, write: task, resume: task });
}

async function runJobWorker([workspace, id]: string[]): Promise<void> {
  await runWorker(workspace!, id!, ({ command, options, plan }: { command: Command; options: Options; plan: TextPlan }, tracker) => {
    // 切り離してから起動するまでの間に置かれた設定も見逃さない。
    assertNoAgentConfig(plan.cwd, plan.readRoot);
    return perform(command, options, plan, tracker);
  });
}

function runTransfer(argv: string[]): Promise<void> {
  return runReported(argv, ["model", "effort", "cwd", "source"], { finalMessage: "", resumeCommand: null, omittedMessages: 0 }, async (options, positionals) => {
    // 引数が無いとき、コマンドは空の 1 引数を渡す。
    const unknown = positionals.find((argument) => argument.trim());
    if (unknown) throw new CompanionError(t("err.transfer_argument", { argument: unknown }), "invalid-arguments");
    assertEffort(options.effort as string | undefined);
    const cwd = resolveDirectory(options.cwd as string | undefined);
    const source = resolveTranscript(cwd, options.source as string | undefined);
    const conversation = fitConversation(readConversation(source));
    if (!conversation.text) throw new CompanionError(t("err.transcript_empty", { file: source }), "invalid-arguments");
    const found = findGitRoot(cwd);
    const gitRoot = found ? path.resolve(found) : null;
    assertNoAgentConfig(cwd, gitRoot ?? cwd);
    const { text: access, fileList } = accessGuidance(cwd, null);
    const omission = conversation.omitted || conversation.truncated ? OMITTED_CONTEXT : "";
    const prompt = fs.readFileSync(path.join(PLUGIN_ROOT, "prompts", "transfer.md"), "utf8")
      .replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => ({ WORKSPACE_ACCESS: access, OMISSION: omission, CONVERSATION: conversation.text } as Record<string, string>)[key] ?? "");
    const plan: Plan = { cwd, workspace: cwd, gitRoot, readRoot: gitRoot ?? cwd, prompt, fileList };
    const job = { kind: "transfer" as const, write: false, summary: t("job.transfer"), conversationId: null };
    return runForeground(resolveWorkspace(cwd), job, async (tracker) => {
      const execution = await execute(options, plan, tracker);
      const outcome = taskOutcome(execution);
      const id = execution.report.sessionId;
      const resumable = outcome.ok && isConversationId(id);
      if (outcome.ok && !resumable) {
        execution.report.status = "failed";
        execution.report.error = { message: t("err.no_conversation"), classification: "no-conversation", exitCode: null };
      }
      const lines = resumable ? [t("transfer.done"), t("status.line", { label: t("status.conversation"), value: id }), t("status.line", { label: t("status.resume"), value: resumeCommand(id) }), t("transfer.continue")]
        : [t("transfer.failed"), execution.report.error?.message ?? ""].filter(Boolean);
      if (conversation.omitted) lines.push(t("transfer.omitted", { count: conversation.omitted }));
      if (conversation.truncated) lines.push(t("transfer.truncated"));
      return {
        ok: resumable, text: lines.join("\n"), diagnostics: outcome.diagnostics,
        payload: { ...execution.report, finalMessage: execution.text, resumeCommand: resumable ? resumeCommand(id) : null, omittedMessages: conversation.omitted }
      };
    });
  });
}

async function main(): Promise<void> {
  const [command, ...argv] = process.argv.slice(2);
  if (!command || ["help", "--help", "-h"].includes(command)) { console.log(usage()); return; }
  if (command === "setup") return runSetup(argv);
  if (command === "imagine") return runImagine(argv);
  if (command === "transfer") return runTransfer(argv);
  if (command === "status" || command === "result" || command === "cancel") return runJobCommand(command, argv);
  if (command === "job-worker") return runJobWorker(argv);
  if (command === "task" || Object.hasOwn(REVIEW_KINDS, command)) return runTextCommand(command as Command, argv);
  throw new CompanionError(`${t("err.unknown_command", { command })}\n${usage()}`, "invalid-arguments");
}

main().catch((error) => {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
});
