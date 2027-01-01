// --json を付けないときの表示。
import { displayPath } from "./git.mjs";
import { t } from "./i18n.mjs";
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

const CHANGES = { added: "change.added", removed: "change.removed", modified: "change.modified" };
// 理由は依頼文と --json にも英語のまま載るので、表示するときだけ訳す。
const OMISSIONS = new Map([
  ["the file name is not valid UTF-8", "omit.name"], ["not a regular file", "omit.not_regular"], ["the file could not be read", "omit.unreadable"],
  ["a submodule change", "omit.submodule"], ["a nested git repository", "omit.repository"], ["a linked folder", "omit.linked"]
]);

export function describeOmission(reason: string): string {
  const size = /^the changed files exceed (\d+) MiB in total$/.exec(reason)?.[1];
  const key = OMISSIONS.get(reason);
  return size ? t("omit.too_large", { size }) : key ? t(key) : reason;
}

const withMore = (items: string, count: number) => count > 0 ? t("diag.and_more", { items, count }) : items;
const describeChanges = (changes: WorkspaceChange[]) => changes.map((item) => t(CHANGES[item.change], { path: item.path })).join(", ");

/** 本文の後に stderr へ出す診断。終了コード 1 の理由を追えるようにする。 */
export function diagnosticLines(report: TurnReport): string[] {
  const lines: string[] = [];
  if (report.status !== "completed") {
    if (report.stopReason !== "end_turn") lines.push(t("diag.incomplete_turn", { status: report.status, reason: report.stopReason ?? "unknown" }));
    if (report.error) lines.push(t("diag.error", { message: report.error.message }));
    if (report.error?.guidance) lines.push(report.error.guidance);
  }
  if (report.turnStopUnconfirmed) lines.push(t("diag.stop_unconfirmed"));
  if (report.permissionDenials.length) lines.push(t("diag.denied", { count: report.permissionDenials.length }));
  if (report.unexpectedTools.length) lines.push(t("diag.unexpected_tools", { tools: report.unexpectedTools.join(", ") }));
  if (report.outsideReads.length) lines.push(t("diag.outside_reads", { files: report.outsideReads.join(", ") }));
  if (report.outsideWrites.length) lines.push(t("diag.outside_writes", { files: report.outsideWrites.join(", ") }));
  if (report.approvalStops.length) lines.push(t("diag.approval_stops", { calls: report.approvalStops.join("; ") }));
  if (report.workspaceChanges.length) lines.push(t("diag.workspace_changed", { files: withMore(describeChanges(report.workspaceChanges), report.workspaceChangeCount - report.workspaceChanges.length) }));
  if (report.changedFiles.length) lines.push(t("diag.changed_files", { files: describeChanges(report.changedFiles) }));
  if (report.unlistedWrites.length) lines.push(t("diag.unlisted_writes", { files: report.unlistedWrites.join(", ") }));
  if (report.workspaceCheck === "failed") lines.push(t("diag.check_failed"));
  if (report.fileList && report.fileList.shown < report.fileList.total) {
    lines.push(t("diag.file_list", { shown: report.fileList.shown, total: report.fileList.total }));
  }
  if (report.omittedFiles.length) {
    const shown = report.omittedFiles.slice(0, MAX_OMITTED).map((item) => `${displayPath(item.path)} (${describeOmission(item.reason)})`).join(", ");
    lines.push(t("diag.omitted", { files: withMore(shown, report.omittedFiles.length - MAX_OMITTED) }));
  }
  return lines;
}

export function renderReview(meta: { kind: string; targetLabel: string }, result: ReviewResult | null, parseError: string | null, rawText: string): string {
  const lines = [`# Gemini ${meta.kind}`, "", t("review.target", { target: meta.targetLabel })];
  if (!result) {
    lines.push("", t("review.unstructured"), "", `- ${parseError}`);
    if (rawText.trim()) lines.push("", t("review.raw"), "", "````text", rawText.trimEnd(), "````");
    return lines.join("\n");
  }
  lines.push(t("review.verdict", { verdict: result.verdict }), "", result.summary.trim(), "");
  if (result.verdict === "incomplete") lines.push(t("review.incomplete"), "");
  if (!result.findings.length) {
    lines.push(result.verdict === "incomplete" ? t("review.no_verified") : t("review.no_material"));
  } else {
    lines.push(t("review.findings"));
    const rank = ["critical", "high", "medium", "low"];
    for (const finding of [...result.findings].sort((left, right) => rank.indexOf(left.severity) - rank.indexOf(right.severity))) {
      const range = finding.line_end === finding.line_start ? `${finding.line_start}` : `${finding.line_start}-${finding.line_end}`;
      lines.push(`- [${finding.severity}] ${finding.title.trim()} (${finding.file.trim()}:${range})`, `  ${finding.body.trim()}`);
      if (finding.recommendation.trim()) lines.push(`  ${t("review.recommendation", { text: finding.recommendation.trim() })}`);
    }
  }
  if (result.next_steps.length) lines.push("", t("review.next_steps"), ...result.next_steps.map((step) => `- ${step.trim()}`));
  return lines.join("\n");
}
