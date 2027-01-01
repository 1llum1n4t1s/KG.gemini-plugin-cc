// 読み取り専用の git 実行と、コミット済みブランチ差分の収集。未コミットの差分は worktree.mts で集める。
// 引数の組み立てと branch 比較は grok-plugin-cc の git.mts / git-parse.mts から移植した。
// 作業ツリーと比較するコマンド（status、引数なしの diff など）は clean/process filter を実行するので使わない。
import { spawnSync } from "node:child_process";
import process from "node:process";

import { findExecutable } from "./agy.mjs";
import { CompanionError } from "./args.mjs";

// 子 git にも継承される -c とフラグで、設定由来の外部実行を抑える。
const GLOBAL_ARGS = [
  "--no-pager", "--no-optional-locks", "--no-lazy-fetch",
  "-c", "core.fsmonitor=false", "-c", "log.showSignature=false",
  "-c", "format.pretty=medium", "-c", "log.diffMerges=off", "-c", "diff.submodule=short",
  "-c", "core.quotePath=false"
];
// git の hook などから起動されたときに引き継ぐと、cwd と別のリポジトリを対象にしてしまう。
const REPOSITORY_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"];
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const MAX_DIFF_BYTES = 512 * 1024;

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  tooLarge: boolean;
}

export interface GitOptions {
  maxBuffer?: number;
  input?: string;
  /** 引き継がない環境変数を除いたあとに足す。 */
  env?: Record<string, string>;
}

export function runGit(cwd: string, args: string[], options: GitOptions = {}): GitResult {
  const binary = findExecutable("git", process.env, [cwd, process.cwd()]);
  if (!binary) throw new CompanionError("git was not found on PATH.", "git");
  const [command, ...rest] = args;
  // .gitmodules の ignore = all などでサブモジュールの変更が一覧から消えると、対象外だと知らせられない。
  const diffFlags = command === "diff" || command === "log" ? ["--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none"] : [];
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const name of REPOSITORY_VARIABLES) delete env[name];
  Object.assign(env, options.env);
  const result = spawnSync(binary, [...GLOBAL_ARGS, command!, ...diffFlags, ...rest], {
    cwd, encoding: "utf8", input: options.input ?? "", maxBuffer: options.maxBuffer ?? MAX_OUTPUT_BYTES, shell: false, windowsHide: true, env
  });
  const tooLarge = (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS";
  if (result.error && !tooLarge) throw new CompanionError(`git could not run: ${result.error.message}`, "git");
  if (/unknown option[^\r\n]*--no-lazy-fetch/.test(result.stderr ?? "")) {
    throw new CompanionError("git is too old: it does not support --no-lazy-fetch. Install git 2.45 or later.", "git");
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", tooLarge };
}

export function gitOutput(cwd: string, args: string[], options: GitOptions = {}): string {
  const result = runGit(cwd, args, options);
  if (result.tooLarge || result.status !== 0) {
    throw new CompanionError(`git ${args.join(" ")} failed: ${result.tooLarge ? "output too large" : result.stderr.trim() || `exit code ${result.status ?? "none"}`}`, "git");
  }
  return result.stdout;
}

/** リポジトリのルートを返す。git 管理外なら null。 */
export function findGitRoot(cwd: string): string | null {
  const result = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (result.status === 0) return result.stdout.trim();
  if (/^fatal: not a git repository(?:[ (:]|$)/m.test(result.stderr)) return null;
  throw new CompanionError(`git repository lookup failed: ${result.stderr.trim()}`, "git");
}

/** 双方向制御やゼロ幅の書式文字を見える形にする。 */
export function escapeFormatControls(text: string): string {
  return text.replace(/[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029\uFEFF]/g,
    (char) => `\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}`);
}

/** 一覧に 1 行で載せるパス。 */
export function displayPath(file: string): string {
  return escapeFormatControls(/[\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file);
}

/** 差分の本文。バイナリの中身はモデルが読めず上限だけを使うので、変わったことだけを示す。 */
export function readDiff(root: string, args: string[], tooLargeMessage: string, options: GitOptions = {}): string {
  const diff = runGit(root, ["diff", "--submodule=short", ...args], { ...options, maxBuffer: MAX_DIFF_BYTES + 1 });
  if (diff.tooLarge || Buffer.byteLength(diff.stdout) > MAX_DIFF_BYTES) throw new CompanionError(tooLargeMessage, "input-too-large");
  if (diff.status !== 0) throw new CompanionError(`git diff failed: ${diff.stderr.trim()}`, "git");
  return diff.stdout;
}

function detectDefaultBranch(root: string): string {
  const symbolic = runGit(root, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  const remoteHead = symbolic.stdout.trim();
  if (symbolic.status === 0 && remoteHead.startsWith("refs/remotes/origin/")) return remoteHead.slice("refs/remotes/".length);
  for (const candidate of ["main", "master", "trunk"]) {
    if (runGit(root, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]).status === 0) return candidate;
    if (runGit(root, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]).status === 0) return `origin/${candidate}`;
  }
  throw new CompanionError("The default branch could not be detected. Pass --base <ref>.", "git");
}

interface BranchReview {
  baseRef: string;
  content: string;
}

export function section(title: string, body: string): string {
  return [`## ${title}`, "", body.trim() ? body : "(none)", ""].join("\n");
}

/** base との merge-base から HEAD までのコミット済み差分を集める。 */
export function collectBranchReview(root: string, base?: string): BranchReview {
  const baseRef = base ?? detectDefaultBranch(root);
  const commit = (ref: string) => gitOutput(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  const head = commit("HEAD");
  const mergeBase = gitOutput(root, ["merge-base", head, commit(baseRef)]).trim();
  const range = `${mergeBase}..${head}`;

  // raw の object 比較は内容を変換しない。サブモジュールは中身を読めないので失敗にする。
  const raw = gitOutput(root, ["diff", "--raw", "--no-renames", "-z", range]).split("\0").filter(Boolean);
  if (!raw.length) throw new CompanionError(`There are no committed changes between ${baseRef} and HEAD to review.`, "no-changes");
  if (raw.some((record) => /^:(?:160000 \d{6}|\d{6} 160000) /.test(record))) {
    throw new CompanionError("The comparison contains submodule changes, which cannot be reviewed completely.", "git");
  }
  const diff = readDiff(root, [range], `The branch diff exceeds ${MAX_DIFF_BYTES / 1024} KiB. Review a smaller range with --base.`);

  return {
    baseRef,
    content: escapeFormatControls([
      section("Commit Log", gitOutput(root, ["log", "--oneline", "--decorate", range]).trim()),
      section("Diff Stat", gitOutput(root, ["diff", "--stat", range]).trim()),
      section("Branch Diff", diff)
    ].join("\n"))
  };
}
