#!/usr/bin/env bun
import path from "node:path";
import process from "node:process";

import { CompanionError } from "./lib/args.mjs";
import { collectBranchReview, findGitRoot, gitOutput } from "./lib/git.mjs";
import { runImagine } from "./lib/imagine.mjs";
import { canonical, hasProtectedDirectory, PLUGIN_ROOT, PROTECTED_DIRECTORIES } from "./lib/paths.mjs";
import { diagnosticLines, renderReview } from "./lib/render.mjs";
import { buildReviewPrompt, normalizeLanguageTag, readReviewResult } from "./lib/review.mjs";
import { runSetup } from "./lib/setup.mjs";
import { execute, isIncomplete, readTaskPrompt, resolveDirectory, runReported, type Execution, type Options, type Plan } from "./lib/turn.mjs";
import { accessGuidance, assertNoAgentConfig } from "./lib/workspace.mjs";

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const USAGE = `Usage: gemini-companion <command> [options]

  setup  [--json]
  review [--base <ref>] [--scope auto|branch] [--model <slug>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
  adversarial-review  (same options as review)
  audit  [--model <slug>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
  task   [--write] [--model <slug>] [--effort ${EFFORTS.join("|")}] [--cwd <dir>] [--prompt-file <path>] [--json] [-- prompt]
  imagine [--image <path>]... [--output <dir>] [--aspect <w:h>] [--model <slug>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- description]`;

type Command = "review" | "adversarial-review" | "audit" | "task";
const REVIEW_KINDS = { review: "Review", "adversarial-review": "Adversarial Review", audit: "Audit" };

interface TextPlan extends Plan {
  targetLabel: string;
}

async function prepare(command: Command, options: Options, positionals: string[]): Promise<TextPlan> {
  const branchReview = command === "review" || command === "adversarial-review";
  const effort = options.effort as string | undefined;
  if (effort !== undefined) {
    if (command !== "task") throw new CompanionError("--effort is supported only by task.", "unsupported-option");
    if (!EFFORTS.includes(effort)) throw new CompanionError(`Unsupported --effort: ${effort}. Use one of ${EFFORTS.join(", ")}.`, "invalid-arguments");
  }
  const scope = (options.scope as string | undefined) ?? "auto";
  if (branchReview && scope !== "auto" && scope !== "branch") {
    throw new CompanionError(`--scope ${scope} is not supported: ${command} covers committed branch changes only. Use --scope branch or --base <ref>, or run audit.`, "unsupported-option");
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
  if (command === "task") {
    return { ...target, write, targetLabel: "task", prompt: `${request}\n\n${accessGuidance(agyCwd, gitRoot ? agyCwd : null, write)}\n` };
  }
  const branch = branchReview ? collectBranchReview(gitRoot!, options.base as string | undefined) : null;
  const targetLabel = branch ? `branch diff against ${branch.baseRef} (committed changes only)` : "full repository";
  const content = branch?.content ?? `## Recent Commits\n\n${recentCommits(gitRoot!)}\n`;
  const prompt = buildReviewPrompt(PLUGIN_ROOT, command, { focus: request, language, targetLabel, access: accessGuidance(agyCwd, agyCwd), content });
  return { ...target, prompt, targetLabel, outputSchema: path.join(PLUGIN_ROOT, "schemas", "review-output.schema.json") };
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
  if (json) console.log(JSON.stringify({ ...report, finalMessage: text }, null, 2));
  else {
    console.log(text || report.error?.message || report.stderr || "agy returned no output.");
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
