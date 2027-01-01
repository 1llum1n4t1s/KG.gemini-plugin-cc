#!/usr/bin/env bun
import path from "node:path";
import process from "node:process";

import { CompanionError } from "./lib/args.mjs";
import { collectBranchReview, displayPath, findGitRoot, gitOutput } from "./lib/git.mjs";
import { runImagine } from "./lib/imagine.mjs";
import { canonical, hasProtectedDirectory, PLUGIN_ROOT, PROTECTED_DIRECTORIES } from "./lib/paths.mjs";
import { diagnosticLines, renderReview } from "./lib/render.mjs";
import { buildReviewPrompt, normalizeLanguageTag, readReviewResult } from "./lib/review.mjs";
import { runSetup } from "./lib/setup.mjs";
import { execute, isIncomplete, readTaskPrompt, resolveDirectory, runReported, type Execution, type Options, type Plan } from "./lib/turn.mjs";
import { EFFORTS, SCOPES, USAGE } from "./lib/usage.mjs";
import { accessGuidance, assertNoAgentConfig } from "./lib/workspace.mjs";
import { collectWorktreeReview } from "./lib/worktree.mjs";

type Command = "review" | "adversarial-review" | "audit" | "task";
const REVIEW_KINDS = { review: "Review", "adversarial-review": "Adversarial Review", audit: "Audit" };

const BRANCH_SCOPE = "The diff covers committed changes only. Files on disk may also contain uncommitted changes; do not report those as part of this change.";
const WORKTREE_SCOPE = "The diff covers uncommitted changes only: first what is staged, then what is unstaged or untracked. Files on disk contain all of them, so a staged change can already be changed again by the unstaged diff; judge the final state. Files listed as not shown are not part of the diff: do not read them, because they can hold decrypted secrets or content from outside the repository, and mention in the summary that they were not reviewed.";

interface TextPlan extends Plan {
  targetLabel: string;
}

async function prepare(command: Command, options: Options, positionals: string[]): Promise<TextPlan> {
  const diffReview = command === "review" || command === "adversarial-review";
  const effort = options.effort as string | undefined;
  if (effort !== undefined) {
    if (!EFFORTS.includes(effort)) throw new CompanionError(`Unsupported --effort: ${effort}. Use one of ${EFFORTS.join(", ")}.`, "invalid-arguments");
  }
  const scope = (options.scope as string | undefined) ?? "auto";
  if (diffReview && !SCOPES.includes(scope)) throw new CompanionError(`Unsupported --scope: ${scope}. Use one of ${SCOPES.join(", ")}.`, "invalid-arguments");
  if (diffReview && scope === "working-tree" && options.base !== undefined) {
    throw new CompanionError("--base compares commits and cannot be used with --scope working-tree.", "invalid-arguments");
  }
  if (command === "audit" && options.base !== undefined) throw new CompanionError("--base cannot be used with audit.", "invalid-arguments");
  const language = options.language === undefined ? undefined : normalizeLanguageTag(options.language as string);

  const cwd = resolveDirectory(options.cwd as string | undefined);
  const request = command === "task" ? await readTaskPrompt(options["prompt-file"] as string | undefined, positionals, cwd) : positionals.join(" ");
  const found = findGitRoot(cwd);
  const gitRoot = found ? path.resolve(found) : null;
  if (!gitRoot && command !== "task") throw new CompanionError(`${command} requires a git repository.`, "git");
  const write = Boolean(options.write);
  if (write && !gitRoot) throw new CompanionError("task --write requires a git repository, so that the changes can be checked and reverted.", "git");
  if (write && hasProtectedDirectory(path.relative(canonical(gitRoot!), canonical(cwd)))) {
    throw new CompanionError(`task --write cannot run in a ${PROTECTED_DIRECTORIES.join(", ")} directory.`, "invalid-arguments");
  }
  // review / audit はリポジトリ全体が対象なのでルートで、task は指定された場所で動かす。
  const agyCwd = command === "task" ? cwd : gitRoot!;
  assertNoAgentConfig(agyCwd, gitRoot ?? agyCwd);

  const target = { cwd: agyCwd, workspace: agyCwd, gitRoot, readRoot: gitRoot ?? agyCwd };
  const { text: access, fileList } = accessGuidance(agyCwd, gitRoot ? agyCwd : null, write);
  if (command === "task") return { ...target, write, fileList, targetLabel: "task", prompt: `${request}\n\n${access}\n` };
  const { omittedFiles, ...input } = diffReview ? collectDiff(gitRoot!, scope, options.base as string | undefined)
    : { targetLabel: "full repository", content: `## Recent Commits\n\n${recentCommits(gitRoot!)}\n`, omittedFiles: [] };
  const prompt = buildReviewPrompt(PLUGIN_ROOT, command, { focus: request, language, access, ...input });
  return { ...target, prompt, fileList, omittedFiles, targetLabel: input.targetLabel, outputSchema: path.join(PLUGIN_ROOT, "schemas", "review-output.schema.json") };
}

/** auto は、--base が無く未コミットの変更があれば作業ツリーを、無ければブランチの差分を対象にする。 */
function collectDiff(gitRoot: string, scope: string, base: string | undefined) {
  const worktree = scope === "branch" || base !== undefined ? null : collectWorktreeReview(gitRoot);
  if (worktree?.content) {
    return { targetLabel: "uncommitted changes (staged, unstaged, and untracked)", diffScope: WORKTREE_SCOPE, content: worktree.content, omittedFiles: worktree.omittedFiles };
  }
  const omittedFiles = worktree?.omittedFiles ?? [];
  const note = omittedFiles.length ? ` ${omittedFiles.length} uncommitted file(s) may have changed but cannot be included, for example ${displayPath(omittedFiles[0]!.path)}: ${omittedFiles[0]!.reason}.` : "";
  if (scope === "working-tree") throw new CompanionError(`There are no uncommitted changes to review.${note}`, "no-changes");
  try {
    const branch = collectBranchReview(gitRoot, base);
    return { targetLabel: `branch diff against ${branch.baseRef} (committed changes only)`, diffScope: BRANCH_SCOPE, content: branch.content, omittedFiles };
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

/** 表示して、完了したかどうかを返す。 */
function reportTask({ report, text }: Execution, json: boolean): boolean {
  if (!text.trim() && !isIncomplete(report) && !report.changedFiles.length && !report.unlistedWrites.length) {
    report.status = "failed";
    report.error = { message: "agy finished without returning an answer.", classification: "empty-response", exitCode: null };
  }
  if (json) console.log(JSON.stringify({ ...report, finalMessage: text }, null, 2));
  else {
    console.log(text || report.error?.message || "agy returned no output.");
    for (const line of diagnosticLines(report)) console.error(line);
  }
  return !isIncomplete(report);
}

function reportReview({ report, text, structured }: Execution, json: boolean, meta: { kind: string; targetLabel: string }): boolean {
  const { result, parseError } = readReviewResult(structured, text);
  const incomplete = isIncomplete(report) || parseError !== null || result?.verdict === "incomplete";
  if (incomplete && result) result.verdict = "incomplete";
  if (json) console.log(JSON.stringify({ ...report, reviewText: text, result, parseError }, null, 2));
  else {
    console.log(renderReview(meta, result, parseError, text));
    for (const line of diagnosticLines(report)) console.error(line);
  }
  return !incomplete;
}

function runTextCommand(command: Command, argv: string[]): Promise<void> {
  const task = command === "task";
  const values = task ? ["model", "effort", "cwd", "prompt-file"] : ["model", "effort", "cwd", "base", "scope", "language"];
  const emptyResult = task ? { finalMessage: "" } : { reviewText: "", result: null, parseError: null };
  return runReported(argv, values, emptyResult, async (options, positionals) => {
    const plan = await prepare(command, options, positionals);
    const execution = await execute(options, plan);
    const json = Boolean(options.json);
    return command === "task" ? reportTask(execution, json)
      : reportReview(execution, json, { kind: REVIEW_KINDS[command], targetLabel: plan.targetLabel });
  }, task);
}

async function main(): Promise<void> {
  const [command, ...argv] = process.argv.slice(2);
  if (!command || ["help", "--help", "-h"].includes(command)) { console.log(USAGE); return; }
  if (command === "setup") return runSetup(argv);
  if (command === "imagine") return runImagine(argv);
  if (command === "task" || Object.hasOwn(REVIEW_KINDS, command)) return runTextCommand(command as Command, argv);
  throw new CompanionError(`Unknown command: ${command}\n${USAGE}`, "invalid-arguments");
}

main().catch((error) => {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
});
