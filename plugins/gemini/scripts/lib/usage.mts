// 使い方の表示。
export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
export const USAGE = `Usage: gemini-companion <command> [options]

  setup  [--json]
  review [--base <ref>] [--scope auto|branch] [--model <slug>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
  adversarial-review  (same options as review)
  audit  [--model <slug>] [--cwd <dir>] [--language <bcp47>] [--json] [-- focus]
  task   [--write] [--model <slug>] [--effort ${EFFORTS.join("|")}] [--cwd <dir>] [--prompt-file <path>] [--json] [-- prompt]
  imagine [--image <path>]... [--output <dir>] [--aspect <w:h>] [--model <slug>] [--cwd <dir>] [--prompt-file <path>] [--json] [-- description]`;
