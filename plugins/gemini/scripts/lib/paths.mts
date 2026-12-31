// パスの正規化と包含判定、プラグインと agy の決まった場所。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** agy がワークスペースの設定（hook・MCP・プラグイン）を読むディレクトリ。.agents のほかは別名。 */
export const AGENT_DIRECTORIES = [".agents", ".agent", "_agents", "_agent"];

/** task --write でも書かせないディレクトリ。git の設定・hook と、次回の agy が読む設定。 */
export const PROTECTED_DIRECTORIES = [".git", ...AGENT_DIRECTORIES, ".gemini"];

/** 相対パスのどこかに保護するディレクトリがあるか。Windows は要素の末尾のドットと空白を無視して開くので、落として比べる。 */
export function hasProtectedDirectory(relative: string): boolean {
  return relative.split(/[\\/]/).some((name) => PROTECTED_DIRECTORIES.includes(name.replace(/[. ]+$/, "").toLowerCase()));
}

// 存在しないパスは、存在する祖先まで実体化してから残りを足す（短いファイル名やリンクの表記差を揃える）。
export function canonical(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(canonical(parent), path.basename(resolved));
  }
}

export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** agy が会話ごとに作る場所。ID がパスの 1 要素として使えないときは null。 */
export function brainDirectory(session: string | null): string | null {
  return typeof session === "string" && /^[A-Za-z0-9_-]+$/.test(session)
    ? path.join(os.homedir(), ".gemini", "antigravity-cli", "brain", session) : null;
}
