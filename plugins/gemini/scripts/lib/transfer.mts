// transfer コマンド。Claude Code の会話の記録から利用者と Claude の文章だけを取り出し、agy の新しい会話へ渡す。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { CompanionError } from "./args.mjs";
import { t } from "./i18n.mjs";
import { isInside } from "./paths.mjs";

/** SessionStart の hook が渡す、今のセッションの記録の場所。 */
export const TRANSCRIPT_ENV = "GEMINI_COMPANION_TRANSCRIPT_PATH";
export const MAX_TRANSFER_BYTES = 256 * 1024;

const PROJECTS_DIRECTORY = path.join(os.homedir(), ".claude", "projects");

export interface ConversationMessage {
  role: "user" | "assistant";
  text: string;
}

/** ~/.claude/projects の中の .jsonl だけを受け付ける。リンクは実体の場所で判定する。 */
export function resolveTranscript(cwd: string, source: string | undefined): string {
  const requested = source || process.env[TRANSCRIPT_ENV];
  if (!requested) throw new CompanionError(t("err.transcript_unknown"), "invalid-arguments");
  const file = /^~[\\/]/.test(requested) ? path.join(os.homedir(), requested.slice(2)) : path.resolve(cwd, requested);
  let real: string;
  try {
    real = fs.realpathSync.native(file);
    if (!fs.statSync(real).isFile()) throw new Error();
  } catch {
    throw new CompanionError(t("err.transcript_missing", { file }), "invalid-arguments");
  }
  if (path.extname(real).toLowerCase() !== ".jsonl") throw new CompanionError(t("err.transcript_type", { file }), "invalid-arguments");
  let projects: string | null = null;
  try { projects = fs.realpathSync.native(PROJECTS_DIRECTORY); } catch { /* 無ければ、どのファイルも範囲外。 */ }
  if (!projects || !isInside(real, projects)) throw new CompanionError(t("err.transcript_outside", { directory: PROJECTS_DIRECTORY, file }), "invalid-arguments");
  return real;
}

// Claude Code が利用者の発言として記録する、コマンドの出力や通知。
const INJECTED = /^\s*(?:<(?:command-|local-command-|bash-|task-notification|side-sessions-event|ci-monitor-event|user-memory-input|ide_)|\[Request interrupted by user)/;

// 利用者の文章と同じ項目に足されることがある注入文。閉じていないものは、利用者が名前を書いただけのことがある。
const INJECTED_PART = /<(artifact-view-context|side-sessions-event|ci-monitor-event|ide_selection|ide_opened_file)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g;
// 利用者が始めたターン。ほか（通知、自動の継続、別のセッションからの連絡、予定の実行など）は利用者の入力ではない。
const USER_TURNS: unknown[] = [undefined, null, "human", "sdk"];

/** 利用者が入力した文章だけにする。スラッシュコマンドは、入力した形に戻す。 */
function userText(raw: string): string {
  const text = raw.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g, "").replace(INJECTED_PART, "").trim();
  if (!INJECTED.test(text)) return text;
  const name = /<command-name>\s*([\s\S]*?)\s*<\/command-name>/.exec(text)?.[1];
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  return name && args ? `${name} ${args}` : "";
}

function toMessage(entry: any): ConversationMessage | null {
  const role = entry?.type;
  if ((role !== "user" && role !== "assistant") || entry.message?.role !== role) return null;
  // サブエージェントの分、本文に見せない注入、圧縮の要約、API のエラー、通知。
  if (entry.isSidechain || entry.isMeta || entry.isCompactSummary || entry.isVisibleInTranscriptOnly || entry.isApiErrorMessage) return null;
  if (entry.message.model === "<synthetic>" || (entry.origin?.kind && entry.origin.kind !== "human")) return null;
  if (role === "user" && !USER_TURNS.includes(entry.turnOrigin)) return null;
  const { content } = entry.message;
  const blocks = typeof content === "string" ? [content]
    : Array.isArray(content) ? content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text as string) : [];
  const text = blocks.map((block) => role === "user" ? userText(block) : block.trim()).filter(Boolean).join("\n\n");
  return text ? { role, text } : null;
}

/** 壊れた行（書いている途中の最後の行など）は飛ばす。 */
export function readConversation(file: string): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { continue; }
    const message = toMessage(entry);
    if (!message) continue;
    const last = messages.at(-1);
    if (last?.role === message.role) last.text += `\n\n${message.text}`;
    else messages.push(message);
  }
  return messages;
}

const heading = ({ role }: ConversationMessage) => role === "user" ? "## User" : "## Claude";

/** 上限に収まるよう、新しいほうから残す。最後の 1 件だけで超えるときは、その末尾を残す。 */
export function fitConversation(messages: ConversationMessage[], maxBytes = MAX_TRANSFER_BYTES): { text: string; omitted: number; truncated: boolean } {
  const kept: string[] = [];
  let size = 0;
  for (const message of [...messages].reverse()) {
    const section = `${heading(message)}\n\n${message.text}\n`;
    const bytes = Buffer.byteLength(section) + 1;
    if (size + bytes > maxBytes) break;
    size += bytes;
    kept.unshift(section);
  }
  if (kept.length || !messages.length) return { text: kept.join("\n"), omitted: messages.length - kept.length, truncated: false };
  const last = messages.at(-1)!;
  const bytes = Buffer.from(last.text);
  const tail = bytes.subarray(Math.max(0, bytes.length - maxBytes + 64)).toString("utf8").replace(/^\uFFFD+/, "");
  return { text: `${heading(last)}\n\n[...]\n${tail}\n`, omitted: messages.length - 1, truncated: true };
}
