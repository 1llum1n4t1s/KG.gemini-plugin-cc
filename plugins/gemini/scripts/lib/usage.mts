// 使い方の表示。
import { t } from "./i18n.mjs";

export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
export const SCOPES = ["auto", "working-tree", "branch"];

export function usage(): string {
  return `${t("cli.usage")}

  setup  [--enable-review-gate|--disable-review-gate] [--json]
  review [--wait|--background] [--base <ref>] [--scope ${SCOPES.join("|")}] [--model <slug>] [--effort <level>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
  adversarial-review  (${t("cli.same_options", { command: "review" })})
  audit  [--wait|--background] [--model <slug>] [--effort <level>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
  task   [--wait|--background] [--write] [--resume [<id>]|--resume-last|--fresh] [--model <slug>] [--effort <level>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- prompt]
  imagine [--image <path>]... [--output <dir>] [--aspect <w:h>] [--model <slug>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- description]
  transfer [--source <claude-jsonl>] [--model <slug>] [--effort <level>] [--cwd <dir>] [--json]
  status [job-id] [--wait] [--timeout-ms <ms>] [--all] [--cwd <dir>] [--json]
  result [job-id] [--cwd <dir>] [--json]
  cancel [job-id] [--ignore-leftovers] [--cwd <dir>] [--json]

<level>: ${EFFORTS.join(", ")}`;
}
