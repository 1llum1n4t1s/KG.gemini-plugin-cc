// --json を付けないときの表示。
import { displayPath } from "./git.mjs";
import type { ReviewResult } from "./review.mjs";
import type { FileList, WorkspaceChange } from "./workspace.mjs";
import type { OmittedFile } from "./worktree.mjs";

export interface TurnReport {
  status: string;
  stopReason: string | null;
  permissionDenials: string[];
  unexpectedTools: string[];
  outsideReads: string[];
  outsideWrites: string[];
  approvalStops: string[];
  workspaceCheck: string;
  workspaceChanges: WorkspaceChange[];
  /** workspaceChanges は件数を絞るので、元の件数。 */
  workspaceChangeCount: number;
  fileList: FileList | null;
  /** 未コミットの変更のうち、中身を依頼文に載せられなかったもの。 */
  omittedFiles: OmittedFile[];
  /** 書き込みを許した実行で変わったファイル。 */
  changedFiles: WorkspaceChange[];
  /** agy が書いたと報告したが、照合の一覧に出ないファイル（ignore されたもの、サブモジュールの中など）。 */
  unlistedWrites: string[];
  turnStopUnconfirmed: boolean;
  error: { message: string; classification: string; exitCode: number | null; guidance?: string } | null;
}

const MAX_OMITTED = 20;

const describeChanges = (changes: WorkspaceChange[]) => changes.map((item) => `${item.change} ${item.path}`).join(", ");

/** 本文の後に stderr へ出す診断。終了コード 1 の理由を追えるようにする。 */
export function diagnosticLines(report: TurnReport): string[] {
  const lines: string[] = [];
  if (report.status !== "completed") {
    if (report.stopReason !== "end_turn") lines.push(`The turn did not complete (status: ${report.status}, stop reason: ${report.stopReason ?? "unknown"}).`);
    if (report.error) lines.push(`Error: ${report.error.message}`);
    if (report.error?.guidance) lines.push(report.error.guidance);
  }
  if (report.turnStopUnconfirmed) lines.push("The agy process could not be confirmed as stopped. Check for leftover processes.");
  if (report.permissionDenials.length) lines.push(`${report.permissionDenials.length} tool call(s) were denied and not executed.`);
  if (report.unexpectedTools.length) lines.push(`Tools outside the allowlist were used and not confirmed as denied: ${report.unexpectedTools.join(", ")}`);
  if (report.outsideReads.length) lines.push(`Files outside the workspace were read: ${report.outsideReads.join(", ")}`);
  if (report.outsideWrites.length) lines.push(`Files that must not be written were targeted: ${report.outsideWrites.join(", ")}`);
  if (report.approvalStops.length) lines.push(`agy stopped early because a tool call needed approval: ${report.approvalStops.join("; ")}`);
  if (report.workspaceChanges.length) lines.push(`The workspace changed during the run (not reverted): ${describeChanges(report.workspaceChanges)}${report.workspaceChangeCount > report.workspaceChanges.length ? `, and ${report.workspaceChangeCount - report.workspaceChanges.length} more` : ""}`);
  if (report.changedFiles.length) lines.push(`Changed files: ${describeChanges(report.changedFiles)}`);
  if (report.unlistedWrites.length) lines.push(`Writes that agy reported but the workspace comparison does not show (ignored files, submodules, or unchanged files): ${report.unlistedWrites.join(", ")}`);
  if (report.workspaceCheck === "failed") lines.push("The workspace could not be checked after the run.");
  if (report.fileList && report.fileList.shown < report.fileList.total) {
    lines.push(`Gemini was given only ${report.fileList.shown} of ${report.fileList.total} file names, so parts of the repository may not have been examined. Name the important paths in the request to cover them.`);
  }
  if (report.omittedFiles.length) {
    const shown = report.omittedFiles.slice(0, MAX_OMITTED).map((item) => `${displayPath(item.path)} (${item.reason})`).join(", ");
    lines.push(`Uncommitted files that may have changed but were not reviewed: ${shown}${report.omittedFiles.length > MAX_OMITTED ? `, and ${report.omittedFiles.length - MAX_OMITTED} more` : ""}`);
  }
  return lines;
}

export function renderReview(meta: { kind: string; targetLabel: string }, result: ReviewResult | null, parseError: string | null, rawText: string): string {
  const lines = [`# Gemini ${meta.kind}`, "", `Target: ${meta.targetLabel}`];
  if (!result) {
    lines.push("", "agy did not return a valid structured result. Do not treat this run as approval.", "", `- ${parseError}`);
    if (rawText.trim()) lines.push("", "Raw response:", "", "````text", rawText.trimEnd(), "````");
    return lines.join("\n");
  }
  lines.push(`Verdict: ${result.verdict}`, "", result.summary.trim(), "");
  if (result.verdict === "incomplete") lines.push("This run is incomplete. Do not treat it as approval.", "");
  if (!result.findings.length) {
    lines.push(result.verdict === "incomplete" ? "No verified findings." : "No material findings.");
  } else {
    lines.push("Findings:");
    const rank = ["critical", "high", "medium", "low"];
    for (const finding of [...result.findings].sort((left, right) => rank.indexOf(left.severity) - rank.indexOf(right.severity))) {
      const range = finding.line_end === finding.line_start ? `${finding.line_start}` : `${finding.line_start}-${finding.line_end}`;
      lines.push(`- [${finding.severity}] ${finding.title.trim()} (${finding.file.trim()}:${range})`, `  ${finding.body.trim()}`);
      if (finding.recommendation.trim()) lines.push(`  Recommendation: ${finding.recommendation.trim()}`);
    }
  }
  if (result.next_steps.length) lines.push("", "Next steps:", ...result.next_steps.map((step) => `- ${step.trim()}`));
  return lines.join("\n");
}
