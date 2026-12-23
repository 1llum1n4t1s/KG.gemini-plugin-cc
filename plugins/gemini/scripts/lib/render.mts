// --json を付けないときの表示。
import type { ReviewResult } from "./review.mjs";
import type { WorkspaceChange } from "./workspace.mjs";

export interface TurnReport {
  status: string;
  stopReason: string | null;
  permissionDenials: string[];
  unexpectedTools: string[];
  outsideReads: string[];
  workspaceCheck: string;
  workspaceChanges: WorkspaceChange[];
  turnStopUnconfirmed: boolean;
  error: { message: string; classification: string; exitCode: number | null; guidance?: string } | null;
}

/** 本文の後に stderr へ出す診断。終了コード 1 の理由を追えるようにする。 */
export function diagnosticLines(report: TurnReport): string[] {
  const lines: string[] = [];
  if (report.status !== "completed") {
    lines.push(`The turn did not complete (status: ${report.status}, stop reason: ${report.stopReason ?? "unknown"}).`);
    if (report.error) lines.push(`Error: ${report.error.message}`);
    if (report.error?.guidance) lines.push(report.error.guidance);
  }
  if (report.turnStopUnconfirmed) lines.push("The agy process could not be confirmed as stopped. Check for leftover processes.");
  if (report.permissionDenials.length) lines.push(`${report.permissionDenials.length} tool call(s) were denied and not executed.`);
  if (report.unexpectedTools.length) lines.push(`Tools outside the read-only allowlist were used and not confirmed as denied: ${report.unexpectedTools.join(", ")}`);
  if (report.outsideReads.length) lines.push(`Files outside the workspace were read: ${report.outsideReads.join(", ")}`);
  if (report.workspaceChanges.length) lines.push(`The workspace changed during the run (not reverted): ${report.workspaceChanges.map((item) => `${item.change} ${item.path}`).join(", ")}`);
  if (report.workspaceCheck === "failed") lines.push("The workspace could not be checked after the run.");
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
