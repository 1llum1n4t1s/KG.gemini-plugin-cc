// 引数の解析と、利用者へ返す失敗の型。grok-plugin-cc の args.mts から移植した。
import { t } from "./i18n.mjs";
/** 起動前後の失敗。classification は --json の error にそのまま出す。 */
export class CompanionError extends Error {
    classification;
    guidance;
    /** 引数の解析に失敗した場合に、それより前で読めたオプション。--json の指定を知るために使う。 */
    parsedOptions;
    constructor(message, classification, guidance) {
        super(message);
        this.classification = classification;
        this.guidance = guidance;
    }
}
// 短いオプションの別名。
const SHORT_ALIASES = { C: "cwd", m: "model" };
// 繰り返し指定でき、値を配列で返すオプション。
const REPEATABLE = new Set(["image"]);
/**
 * 最初の非オプション（未知のオプションを含む）が出た時点で解析を打ち切り、残りを丸ごと本文にする。
 * 本文中の `--write` などをフラグとして解釈しないため。
 * 最後の引数が `--help` / `-h` のときだけ使い方の要求とみなす。後ろに文章が続けば本文のまま扱う。
 */
function parseArgs(argv, valueOptions, booleanOptions, optionalOptions) {
    const values = new Set(valueOptions);
    const optional = new Map(Object.entries(optionalOptions));
    const booleans = new Set(booleanOptions);
    const options = {};
    const positionals = [];
    let help = false;
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (token === "--") {
            positionals.push(...argv.slice(index + 1));
            break;
        }
        const long = token.startsWith("--");
        const separator = long ? token.indexOf("=") : -1;
        const name = token.slice(long ? 2 : 1, separator === -1 ? undefined : separator);
        const inline = separator === -1 ? undefined : token.slice(separator + 1);
        const key = SHORT_ALIASES[name] ?? name;
        const isOption = token.startsWith("-") && token !== "-";
        const missing = () => Object.assign(new CompanionError(t("err.missing_value", { option: token }), "invalid-arguments"), { parsedOptions: options });
        // 空の値は指定が無いのと同じ扱いになり、--resume= が新しい会話を始めるなど、頼んだことと違う動きになる。
        if (isOption && inline?.trim() === "" && (booleans.has(key) || optional.has(key) || values.has(key)))
            throw missing();
        if (isOption && booleans.has(key)) {
            options[key] = inline === undefined ? true : inline !== "false";
        }
        else if (isOption && optional.has(key)) {
            const next = argv[index + 1];
            const takesNext = inline === undefined && next !== undefined && optional.get(key)(next);
            options[key] = inline ?? (takesNext ? next : true);
            if (takesNext)
                index += 1;
        }
        else if (isOption && values.has(key)) {
            const value = inline ?? argv[index + 1];
            if (!value?.trim())
                throw missing();
            options[key] = REPEATABLE.has(key) ? [...(options[key] ?? []), value] : value;
            if (inline === undefined)
                index += 1;
        }
        else {
            help = index === argv.length - 1 && (token === "--help" || token === "-h");
            positionals.push(...argv.slice(index));
            break;
        }
    }
    return { options, positionals, help };
}
function splitRawArgumentString(raw) {
    const tokens = [];
    let current = "";
    let quote = null;
    let quoted = false;
    for (let index = 0; index < raw.length; index += 1) {
        const character = raw[index];
        if (character === "\\") {
            const next = raw[index + 1];
            // Windows のパス区切りは通常文字として保つ。引用符・空白・バックスラッシュを
            // 明示的に escape した場合だけ escape と解釈する。
            if (next !== undefined && (next === "\\" || next === quote || (!quote && (next === "\"" || next === "'" || /\s/.test(next))))) {
                current += next;
                index += 1;
            }
            else {
                current += character;
            }
        }
        else if (quote) {
            if (character === quote)
                quote = null;
            else
                current += character;
        }
        else if (character === "'" || character === "\"") {
            quote = character;
            quoted = true;
        }
        else if (/\s/.test(character)) {
            if (current || quoted)
                tokens.push(current);
            current = "";
            quoted = false;
        }
        else {
            current += character;
        }
    }
    if (current || quoted)
        tokens.push(current);
    return tokens;
}
/**
 * ホストが `--language ja --wait "focus"` のような生の引数列を 1 引数で渡す場合に備え、
 * 先頭語が既知オプションである単一引数だけ分割する。それ以外の依頼文は原文のまま保つ。
 */
export function parseCompanionArgs(argv, valueOptions, booleanOptions, optionalOptions = {}) {
    const known = new Set([...valueOptions, ...booleanOptions, ...Object.keys(optionalOptions)].map((name) => `--${name}`).concat(Object.keys(SHORT_ALIASES).map((name) => `-${name}`)));
    const firstWord = argv.length === 1 ? (argv[0].trimStart().split(/\s/, 1)[0] ?? "").replace(/=.*$/s, "") : "";
    const args = argv.length === 1 && known.has(firstWord) ? splitRawArgumentString(argv[0]) : argv;
    return parseArgs(args, valueOptions, booleanOptions, optionalOptions);
}
