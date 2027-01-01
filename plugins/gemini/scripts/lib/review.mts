// review / adversarial-review / audit のプロンプト組み立てと、構造化結果の取り出し・検証。
import fs from "node:fs";
import path from "node:path";

import { CompanionError } from "./args.mjs";
import { t } from "./i18n.mjs";

const DEFAULT_AUDIT_FOCUS = "Map the architecture and trace the highest-risk execution paths, trust boundaries, failure paths, concurrency, and tests.";

/** BCP 47 言語タグを検証して正規化する（grok-plugin-cc の language.mts と同じ規則）。 */
export function normalizeLanguageTag(language: string): string {
  const invalid = () => new CompanionError(t("err.language", { tag: language }), "invalid-arguments");
  if (/[^A-Za-z0-9-]/.test(language)) throw invalid();
  const tag = language.toLowerCase();
  // RFC 5646 の祖父タグと、Intl が扱わない extlang・private-use を許容する。
  const grandfathered = new Set([
    "en-gb-oed", "i-ami", "i-bnn", "i-default", "i-enochian", "i-hak", "i-klingon",
    "i-lux", "i-mingo", "i-navajo", "i-pwn", "i-tao", "i-tay", "i-tsu",
    "sgn-be-fr", "sgn-be-nl", "sgn-ch-de", "art-lojban", "cel-gaulish", "no-bok",
    "no-nyn", "zh-guoyu", "zh-hakka", "zh-min", "zh-min-nan", "zh-xiang"
  ]);
  const langtag = /^(?:[a-z]{2,3}(?:-[a-z]{3}){0,3}|[a-z]{4}|[a-z]{5,8})(?:-[a-z]{4})?(?:-(?:[a-z]{2}|[0-9]{3}))?(?<variants>(?:-(?:[a-z0-9]{5,8}|[0-9][a-z0-9]{3}))*)(?<extensions>(?:-[0-9a-wy-z](?:-[a-z0-9]{2,8})+)*)(?:-x(?:-[a-z0-9]{1,8})+)?$/;
  const match = langtag.exec(tag);
  if (!grandfathered.has(tag) && !/^x(?:-[a-z0-9]{1,8})+$/.test(tag)) {
    if (!match) throw invalid();
    const variants = match.groups!.variants!.split("-").filter(Boolean);
    const singletons = Array.from(match.groups!.extensions!.matchAll(/-([0-9a-wy-z])(?:-[a-z0-9]{2,8})+/g), (item) => item[1]);
    if (new Set(variants).size !== variants.length || new Set(singletons).size !== singletons.length) throw invalid();
  }
  try { return new Intl.Locale(language).toString(); } catch { return tag; }
}

function languageRule(language: string | undefined, focus: string): string {
  const fields = "every human-readable field (summary, finding titles and bodies, recommendations, next steps)";
  if (language) return `Write ${fields} in the language identified by the BCP 47 tag "${language}".`;
  return focus ? `Write ${fields} in the same language as the user focus above.` : `Write ${fields} in English.`;
}

interface PromptInput {
  focus: string;
  language: string | undefined;
  targetLabel: string;
  /** 差分が何を含むか。audit では使わない。 */
  diffScope?: string;
  access: string;
  content: string;
}

export function buildReviewPrompt(root: string, command: "review" | "adversarial-review" | "audit", input: PromptInput): string {
  const template = fs.readFileSync(path.join(root, "prompts", `${command}.md`), "utf8");
  const focus = input.focus.trim();
  const variables: Record<string, string> = {
    TARGET_LABEL: input.targetLabel,
    DIFF_SCOPE: input.diffScope ?? "",
    USER_FOCUS: focus ? input.focus : command === "audit" ? DEFAULT_AUDIT_FOCUS : "No extra focus provided.",
    RESPONSE_LANGUAGE_RULE: languageRule(input.language, focus),
    WORKSPACE_ACCESS: input.access,
    REVIEW_INPUT: input.content
  };
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => Object.hasOwn(variables, key) ? variables[key]! : "");
}

// 開き括弧の位置から対応する閉じ括弧を探す。JSON 文字列内の括弧は数えない。
function closingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (character === "\\") index += 1;
      else if (character === "\"") inString = false;
    } else if (character === "\"") inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) return index;
  }
  return -1;
}

/** 本文に含まれる最後の JSON オブジェクトを返す。response には途中の発話も連結されるため末尾側を採る。 */
function extractLastJsonObject(text: string): unknown {
  let found: unknown;
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    const end = closingBrace(text, start);
    if (end === -1) continue;
    try {
      found = JSON.parse(text.slice(start, end + 1));
      start = end;
    } catch {
      // この位置は JSON ではないので、次の開き括弧から探し直す。
    }
  }
  return found;
}

interface Finding {
  severity: "critical" | "high" | "medium" | "low";
  title: string;
  body: string;
  file: string;
  line_start: number;
  line_end: number;
  confidence: number;
  recommendation: string;
}

export interface ReviewResult {
  verdict: "approve" | "needs-attention" | "incomplete";
  summary: string;
  findings: Finding[];
  next_steps: string[];
}

const SEVERITIES = ["critical", "high", "medium", "low"];
const FINDING_FIELDS = new Set(["severity", "title", "body", "file", "line_start", "line_end", "confidence", "recommendation"]);
const isText = (value: unknown) => typeof value === "string" && Boolean(value.trim());

function findingProblem(finding: any): string | null {
  if (!finding || typeof finding !== "object" || Array.isArray(finding)) return "is not an object";
  if (Object.keys(finding).some((field) => !FINDING_FIELDS.has(field))) return "has an unexpected property";
  for (const field of ["title", "body", "file"]) if (!isText(finding[field])) return `has an invalid ${field}`;
  if (typeof finding.recommendation !== "string") return "has an invalid recommendation";
  if (!SEVERITIES.includes(finding.severity)) return "has an invalid severity";
  if (!Number.isInteger(finding.line_start) || finding.line_start < 1 || !Number.isInteger(finding.line_end) || finding.line_end < finding.line_start) {
    return "has an invalid line range";
  }
  if (typeof finding.confidence !== "number" || finding.confidence < 0 || finding.confidence > 1) return "has an invalid confidence";
  return null;
}

function validateReviewResult(data: any): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "The result is not a JSON object.";
  if (Object.keys(data).some((field) => !["verdict", "summary", "findings", "next_steps"].includes(field))) return "The result has an unexpected property.";
  if (!["approve", "needs-attention", "incomplete"].includes(data.verdict)) return "The verdict is missing or invalid.";
  if (!isText(data.summary)) return "The summary is missing.";
  if (!Array.isArray(data.findings)) return "The findings array is missing.";
  if (!Array.isArray(data.next_steps) || !data.next_steps.every(isText)) return "The next_steps array is missing or invalid.";
  for (let index = 0; index < data.findings.length; index += 1) {
    const problem = findingProblem(data.findings[index]);
    if (problem) return `Finding ${index + 1} ${problem}.`;
  }
  return null;
}

/** structured_output（agy が schema 検証済み）を最優先し、無ければ本文から取り出す。 */
export function readReviewResult(structured: unknown, response: string): { result: ReviewResult | null; parseError: string | null } {
  const data = structured && typeof structured === "object" ? structured : extractLastJsonObject(response);
  if (data === undefined) return { result: null, parseError: response.trim() ? t("review.no_json") : t("review.no_output") };
  const problem = validateReviewResult(data);
  return problem ? { result: null, parseError: t("review.invalid", { problem }) } : { result: data as ReviewResult, parseError: null };
}
