// ワークスペース側の読み取り専用の守り（層 B の事前検査と層 D の前後照合）と、モデルへ渡すファイル一覧。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { CompanionError } from "./args.mjs";
import { escapeFormatControls, findGitRoot, gitOutput, runGit } from "./git.mjs";
import { AGENT_DIRECTORIES, hasProtectedDirectory, isInside, PROTECTED_DIRECTORIES } from "./paths.mjs";

const MAX_LISTING_BYTES = 64 * 1024;
const AGENT_CONFIG_FILES = [".gemini/config.json",
  ...AGENT_DIRECTORIES.flatMap((name) => ["hooks.json", "mcp_config.json", "plugins.json"].map((file) => `${name}/${file}`))];

/** agy が読み込む設定がワークスペースにあると deny を迂回できるので、起動しない（層 B）。 */
export function assertNoAgentConfig(cwd: string, root: string): void {
  const stop = fs.realpathSync.native(root);
  let directory = fs.realpathSync.native(cwd);
  for (;;) {
    const found = AGENT_CONFIG_FILES.map((name) => path.join(directory, name)).filter((file) => fs.existsSync(file));
    for (const agent of AGENT_DIRECTORIES) {
      const plugins = path.join(directory, agent, "plugins");
      if (!fs.statSync(plugins, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const name of fs.readdirSync(plugins)) {
        const entry = path.join(plugins, name);
        if (fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory()) found.push(entry);
      }
    }
    if (found.length) {
      throw new CompanionError(`agy was not started because the workspace contains agent configuration: ${found.join(", ")}`, "workspace-agent-config",
        "Remove or move that configuration, or run from a checkout without it.");
    }
    const parent = path.dirname(directory);
    if (path.relative(stop, directory) === "" || parent === directory) return;
    directory = parent;
  }
}

/** imagine の cwd にする空のディレクトリを作る。祖先に agent 設定があれば、消してから失敗にする。 */
export function createScratchDirectory(parent: string): string {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync.native(parent), "gemini-imagine-"));
  try {
    assertNoAgentConfig(scratch, findGitRoot(scratch) ?? scratch);
  } catch (error) {
    fs.rmdirSync(scratch);
    throw error;
  }
  return scratch;
}

function listFiles(cwd: string): string[] {
  // 競合中のファイルは段階ごとに出るので、重複を除く。
  return [...new Set(gitOutput(cwd, ["ls-files", "-co", "--exclude-standard", "-z"]).split("\0").filter(Boolean))];
}

export interface FileList {
  shown: number;
  total: number;
}

/**
 * ヘッドレスの agy はファイルの一覧も検索もできないため、読むべきパスを依頼文に含める。
 * listingCwd が null（git 管理外）のときは一覧を付けない。
 */
export function accessGuidance(agyCwd: string, listingCwd: string | null, writable = false): { text: string; fileList: FileList | null } {
  const lines = [
    "<workspace_access>",
    ...(writable ? [
      "You may create and edit files in the workspace directory with write_file and edit_file, passing absolute paths. Change only what the task needs.",
      "Shell commands are denied, and you cannot list or search directories. You cannot delete, rename, or run anything.",
      "Do not use run_command, schedule, or subagents.",
      `Do not write outside the workspace directory, in ${PROTECTED_DIRECTORIES.join(", ")} directories, or in the active git hooks directory. Such a write makes the run fail.`,
      "The working tree may already contain the user's uncommitted changes. Keep them.",
      "In the final answer, list the files you changed, the commands the user should run to verify the change, and anything you could not do."
    ] : [
      "This session is read-only. Shell commands are denied, and you cannot list or search directories.",
      "Do not use run_command, any file write or edit tool, schedule, or subagents."
    ]),
    `The workspace directory is ${agyCwd}. Do not read files outside it.`,
    "Read files with read_file, passing absolute paths."
  ];
  let fileList: FileList | null = null;
  if (listingCwd) {
    const files = listFiles(listingCwd).filter((file) => lstat(path.join(listingCwd, file)));
    const shown: string[] = [];
    let bytes = 0;
    for (const file of files) {
      const line = escapeFormatControls(/[\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file);
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > MAX_LISTING_BYTES) break;
      shown.push(line);
    }
    lines.push("", "Files (tracked and untracked, ignored files excluded), relative to the workspace directory:", ...shown);
    fileList = { shown: shown.length, total: files.length };
    if (shown.length < files.length) lines.push(`[File list truncated: showing ${shown.length} of ${files.length} files.]`);
  }
  lines.push("</workspace_access>");
  return { text: lines.join("\n"), fileList };
}

export interface Snapshot {
  head: string;
  index: Map<string, string>;
  files: Map<string, string>;
  /** git の config・hooks・info/exclude。 */
  gitFiles: Map<string, string>;
}

export interface WorkspaceChange {
  path: string;
  change: "added" | "removed" | "modified";
}

/** 無ければ null。追跡中のフォルダーがファイルに置き換わっていると、POSIX では ENOTDIR になる。 */
function lstat(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false }) ?? null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
}

function stat(file: string): string | null {
  const stats = lstat(file);
  if (!stats) return null;
  const type = stats.isFile() ? "file" : stats.isSymbolicLink() ? "link" : stats.isDirectory() ? "directory" : "other";
  return `${type}:${stats.size}:${stats.mtimeMs}`;
}

function contentHash(file: string): string | null {
  const stats = lstat(file);
  if (!stats) return null;
  if (!stats.isFile()) return stat(file);
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** HEAD、index、git の config・hooks・info/exclude、作業ツリーの lstat を記録する（層 D）。 */
export function takeSnapshot(root: string): Snapshot {
  const head = runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const index = new Map<string, string>();
  for (const record of gitOutput(root, ["ls-files", "--stage", "-z"]).split("\0").filter(Boolean)) {
    const separator = record.indexOf("\t");
    const name = record.slice(separator + 1);
    index.set(name, `${index.get(name) ?? ""}${record.slice(0, separator)};`);
  }
  const files = new Map<string, string>();
  for (const name of listFiles(root)) {
    const value = stat(path.join(root, name));
    if (value !== null) files.set(name, value);
  }
  const gitFiles = new Map<string, string>();
  const add = (label: string, value: string | null) => { if (value !== null) gitFiles.set(label, value); };
  const [config, worktreeConfig, exclude, hooks] = gitOutput(root, ["rev-parse", "--git-path", "config", "--git-path", "config.worktree", "--git-path", "info/exclude", "--git-path", "hooks"])
    .split("\n").map((line) => path.resolve(root, line.trim()));
  add(".git/config", contentHash(config!));
  add(".git/config.worktree", contentHash(worktreeConfig!));
  add(".git/info/exclude", contentHash(exclude!));
  if (fs.statSync(hooks!, { throwIfNoEntry: false })?.isDirectory()) {
    // core.hooksPath が作業ツリーの中を指すこともあるので、実際の場所を示す。
    const inside = isInside(hooks!, root);
    const label = inside ? path.relative(root, hooks!).split(path.sep).join("/") : ".git/hooks";
    for (const name of fs.readdirSync(hooks!)) add(`${label}/${name}`, contentHash(path.join(hooks!, name)));
  }
  return { head: head.status === 0 ? head.stdout.trim() : "", index, files, gitFiles };
}

function compareMaps(before: Map<string, string>, after: Map<string, string>, changes: Map<string, WorkspaceChange["change"]>): void {
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(name) === after.get(name) || changes.has(name)) continue;
    changes.set(name, !before.has(name) ? "added" : !after.has(name) ? "removed" : "modified");
  }
}

export function compareSnapshots(before: Snapshot, after: Snapshot): WorkspaceChange[] {
  const changes = new Map<string, WorkspaceChange["change"]>();
  if (before.head !== after.head) changes.set("HEAD", "modified");
  compareMaps(before.files, after.files, changes);
  compareMaps(before.gitFiles, after.gitFiles, changes);
  compareMaps(before.index, after.index, changes);
  return [...changes].map(([name, change]) => ({ path: name, change }));
}

/**
 * 書き込みを許した実行の差を、cwd の中のファイルの変更（changed）と、それ以外（unexpected）に分ける。
 * HEAD・index・git の設定は、書き込みを許しても変わらないはずなので unexpected にする。
 */
export function splitChanges(before: Snapshot, after: Snapshot, root: string, cwd: string): { changed: WorkspaceChange[]; unexpected: WorkspaceChange[] } {
  const writeRoot = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(cwd));
  const allowed = ({ path: name }: WorkspaceChange) =>
    isInside(path.resolve(root, name), path.resolve(root, writeRoot)) && !hasProtectedDirectory(name);
  const none = { head: "", index: new Map(), gitFiles: new Map() };
  const files = compareSnapshots({ ...before, ...none }, { ...after, ...none });
  const metadata = compareSnapshots({ ...before, files: new Map() }, { ...after, files: new Map() });
  return { changed: files.filter(allowed), unexpected: [...metadata, ...files.filter((item) => !allowed(item))] };
}
