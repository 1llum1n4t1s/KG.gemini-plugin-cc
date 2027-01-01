// 使い方の表示。
export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
export const SCOPES = ["auto", "working-tree", "branch"];
export const USAGE = `Usage: gemini-companion <command> [options]

  setup  [--json]
  review [--base <ref>] [--scope ${SCOPES.join("|")}] [--model <slug>] [--effort <level>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
  adversarial-review  (same options as review)
  audit  [--model <slug>] [--effort <level>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
  task   [--write] [--model <slug>] [--effort <level>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- prompt]
  imagine [--image <path>]... [--output <dir>] [--aspect <w:h>] [--model <slug>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- description]

<level>: ${EFFORTS.join(", ")}`;
