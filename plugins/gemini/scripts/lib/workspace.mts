// ワークスペース側の読み取り専用の守り（層 B の事前検査と層 D の前後照合）と、モデルへ渡すファイル一覧。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { CompanionError } from "./args.mjs";
import { escapeFormatControls, findGitRoot, gitOutput, runGit } from "./git.mjs";

const MAX_LISTING_BYTES = 64 * 1024;
const MAX_CHANGES = 50;

/** agy が読み込む設定がワークスペースにあると deny を迂回できるので、起動しない（層 B）。 */
export function assertNoAgentConfig(cwd: string, root: string): void {
  const stop = fs.realpathSync.native(root);
  let directory = fs.realpathSync.native(cwd);
  for (;;) {
    const found = [".agents/hooks.json", ".agents/mcp_config.json", ".gemini/config.json"]
      .map((name) => path.join(directory, name)).filter((file) => fs.existsSync(file));
    const plugins = path.join(directory, ".agents", "plugins");
    if (fs.existsSync(plugins) && fs.statSync(plugins).isDirectory()) {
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
  return gitOutput(cwd, ["ls-files", "-co", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
}

/**
 * ヘッドレスの agy はファイルの一覧も検索もできないため、読むべきパスを依頼文に含める。
 * listingCwd が null（git 管理外）のときは一覧を付けない。
 */
export function accessGuidance(agyCwd: string, listingCwd: string | null): string {
  const lines = [
    "<workspace_access>",
    "This session is read-only. Shell commands are denied, and you cannot list or search directories.",
    "Do not use run_command, any file write or edit tool, schedule, or subagents.",
    `The workspace directory is ${agyCwd}. Do not read files outside it.`,
    "Read files with read_file, passing absolute paths."
  ];
  if (listingCwd) {
    const files = listFiles(listingCwd);
    const shown: string[] = [];
    let bytes = 0;
    for (const file of files) {
      const line = escapeFormatControls(/[\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file);
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > MAX_LISTING_BYTES) break;
      shown.push(line);
    }
    lines.push("", "Files (tracked and untracked, ignored files excluded), relative to the workspace directory:", ...shown);
    if (shown.length < files.length) lines.push(`[File list truncated: showing ${shown.length} of ${files.length} files.]`);
  }
  lines.push("</workspace_access>");
  return lines.join("\n");
}

export interface Snapshot {
  head: string;
  index: Map<string, string>;
  files: Map<string, string>;
}

export interface WorkspaceChange {
  path: string;
  change: "added" | "removed" | "modified";
}

function stat(file: string): string | null {
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stats) return null;
  const type = stats.isFile() ? "file" : stats.isSymbolicLink() ? "link" : stats.isDirectory() ? "directory" : "other";
  return `${type}:${stats.size}:${stats.mtimeMs}`;
}

function contentHash(file: string): string | null {
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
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
  const add = (label: string, value: string | null) => { if (value !== null) files.set(label, value); };
  for (const name of listFiles(root)) add(name, stat(path.join(root, name)));
  const [config, worktreeConfig, exclude, hooks] = gitOutput(root, ["rev-parse", "--git-path", "config", "--git-path", "config.worktree", "--git-path", "info/exclude", "--git-path", "hooks"])
    .split("\n").map((line) => path.resolve(root, line.trim()));
  add(".git/config", contentHash(config!));
  add(".git/config.worktree", contentHash(worktreeConfig!));
  add(".git/info/exclude", contentHash(exclude!));
  if (fs.statSync(hooks!, { throwIfNoEntry: false })?.isDirectory()) {
    for (const name of fs.readdirSync(hooks!)) add(`.git/hooks/${name}`, contentHash(path.join(hooks!, name)));
  }
  return { head: head.status === 0 ? head.stdout.trim() : "", index, files };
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
  compareMaps(before.index, after.index, changes);
  return [...changes].slice(0, MAX_CHANGES).map(([name, change]) => ({ path: name, change }));
}
