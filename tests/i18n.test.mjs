// 9 言語の辞書の整合と、言語の決め方。
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { SUPPORTED_LANGUAGES, detectLanguage, matchLanguageTag, t } from "../plugins/gemini/scripts/lib/i18n.mjs";
import { renderReview } from "../plugins/gemini/scripts/lib/render.mjs";
const scriptsDirectory = fileURLToPath(new URL("../plugins/gemini/scripts/", import.meta.url));
const localesDirectory = path.join(scriptsDirectory, "locales");
const dictionary = (tag) => JSON.parse(fs.readFileSync(path.join(localesDirectory, `${tag}.json`), "utf8"));
const placeholders = (text) => [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(match => match[1]).sort();
/** 表示言語を一時的に差し替える。同期処理の間だけ有効で、必ず元に戻す。 */
function withLanguage(language, run) {
    const previous = process.env.GEMINI_PLUGIN_LANGUAGE;
    process.env.GEMINI_PLUGIN_LANGUAGE = language;
    try {
        return run();
    }
    finally {
        if (previous === undefined)
            delete process.env.GEMINI_PLUGIN_LANGUAGE;
        else
            process.env.GEMINI_PLUGIN_LANGUAGE = previous;
    }
}
describe("dictionary files", () => {
    it("the supported languages", () => {
        assert.deepEqual([...SUPPORTED_LANGUAGES].sort(), ["de", "en", "es", "fr", "ja", "ko", "pt-BR", "zh-CN", "zh-TW"]);
    });
    it("exactly one dictionary per language and no stray locale files", () => {
        assert.deepEqual(fs.readdirSync(localesDirectory).sort(), SUPPORTED_LANGUAGES.map(tag => `${tag}.json`).sort());
    });
    for (const tag of SUPPORTED_LANGUAGES) {
        if (tag !== "en") {
            it(`${tag} shares the English key set`, () => {
                assert.deepEqual(Object.keys(dictionary(tag)).sort(), Object.keys(dictionary("en")).sort());
            });
        }
        it(`${tag} has non-empty strings with the English placeholders`, () => {
            const english = dictionary("en");
            for (const [key, text] of Object.entries(dictionary(tag))) {
                assert.equal(typeof text, "string", `${tag}.${key}`);
                assert.ok(text.trim(), `${tag}.${key} is empty`);
                assert.deepEqual(placeholders(text), placeholders(english[key]), `${tag}.${key}: placeholders differ from en`);
            }
        });
    }
    it("keys referenced by the code exist in the dictionary", () => {
        const keys = new Set(Object.keys(dictionary("en")));
        for (const key of usedKeys())
            assert.ok(keys.has(key), `code references missing key ${key}`);
    });
    it("no dictionary key is unused", () => {
        const used = usedKeys();
        for (const key of Object.keys(dictionary("en")))
            assert.ok(used.has(key), `dictionary key ${key} is not referenced by the code`);
    });
});
function usedKeys() {
    const sources = fs.readdirSync(scriptsDirectory, { recursive: true }).filter(file => file.endsWith(".mts")).sort().map(file => fs.readFileSync(path.join(scriptsDirectory, file), "utf8")).join("\n");
    return new Set([...sources.matchAll(/"((?:cancel|change|cli|diag|err|gate|guide|imagine|job|omit|progress|result|review|setup|status|target|transfer|turn)\.(?!md")[a-z_]+)"/g)].map(match => match[1]));
}
describe("matchLanguageTag", () => {
    const matched = [
        ["a bare language", "ja", "ja"], ["a POSIX locale with encoding", "ja_JP.UTF-8", "ja"], ["English", "en_US.UTF-8", "en"], ["Korean", "ko-KR", "ko"],
        ["Spanish", "es-MX", "es"], ["French", "fr_CA", "fr"], ["German", "de-AT", "de"],
        ["a modifier after @", "de_DE@euro", "de"], ["upper case", "JA", "ja"], ["surrounding spaces", " ko ", "ko"],
        ["bare Chinese", "zh", "zh-CN"], ["Simplified script", "zh-Hans", "zh-CN"], ["mainland China", "zh-CN", "zh-CN"], ["Singapore", "zh_SG", "zh-CN"], ["Simplified with region", "zh-Hans-CN", "zh-CN"],
        ["Traditional script", "zh-Hant", "zh-TW"], ["Taiwan", "zh-TW", "zh-TW"], ["Hong Kong", "zh_HK.UTF-8", "zh-TW"], ["Macao", "zh-MO", "zh-TW"], ["Traditional script wins over region", "zh-Hant-CN", "zh-TW"], ["Simplified script wins over region", "zh-Hans-TW", "zh-CN"],
        ["bare Portuguese", "pt", "pt-BR"], ["Brazil", "pt-BR", "pt-BR"], ["Portugal", "pt_PT", "pt-BR"],
        ["a Windows Traditional Chinese name", "Chinese (Traditional)_Taiwan.950", "zh-TW"], ["a Windows Simplified Chinese name", "Chinese (Simplified)_China.936", "zh-CN"], ["a Windows Hong Kong name", "Chinese (Traditional)_Hong Kong SAR.950", "zh-TW"],
        ["a Windows Japanese name", "Japanese_Japan.932", "ja"], ["a Windows Korean name", "Korean_Korea.949", "ko"], ["a Windows Spanish name", "Spanish_Spain.1252", "es"], ["a Windows French name", "French_France.1252", "fr"], ["a Windows German name", "German_Germany.1252", "de"], ["a Windows Portuguese name", "Portuguese_Brazil.1252", "pt-BR"],
        ["an unsupported language", "it_IT", "en"]
    ];
    for (const [name, input, expected] of matched) {
        it(`${name}: ${JSON.stringify(input)}`, () => {
            assert.equal(matchLanguageTag(input), expected);
        });
    }
    for (const [name, input] of [["C", "C"], ["POSIX", "POSIX"], ["C with encoding", "C.UTF-8"], ["an empty string", ""], ["spaces", "  "], ["undefined", undefined], ["null", null]]) {
        it(`${name} is no evidence`, () => {
            assert.equal(matchLanguageTag(input), null);
        });
    }
});
describe("detectLanguage", () => {
    it("GEMINI_PLUGIN_LANGUAGE wins over everything", () => {
        assert.equal(detectLanguage({ GEMINI_PLUGIN_LANGUAGE: "de", LC_ALL: "ja_JP.UTF-8", LANG: "fr_FR" }), "de");
    });
    it("LC_ALL wins over LC_MESSAGES and LANG", () => {
        assert.equal(detectLanguage({ LC_ALL: "ko_KR.UTF-8", LC_MESSAGES: "ja", LANG: "fr" }), "ko");
    });
    it("LC_MESSAGES wins over LANG", () => {
        assert.equal(detectLanguage({ LC_MESSAGES: "es_ES", LANG: "fr" }), "es");
    });
    it("LANG alone", () => {
        assert.equal(detectLanguage({ LANG: "pt_BR.UTF-8" }), "pt-BR");
    });
    it("empty, C and POSIX fall through to the next variable", () => {
        assert.equal(detectLanguage({ GEMINI_PLUGIN_LANGUAGE: "", LC_ALL: "C", LC_MESSAGES: "POSIX", LANG: "zh_TW.UTF-8" }), "zh-TW");
    });
    it("an unsupported language settles on English without reading later variables", () => {
        assert.equal(detectLanguage({ LC_ALL: "it_IT.UTF-8", LANG: "ja_JP.UTF-8" }), "en");
    });
});
describe("t", () => {
    it("English with a value", () => {
        assert.equal(t("review.verdict", { verdict: "approve" }, "en"), "Verdict: approve");
    });
    it("Japanese with a value", () => {
        assert.equal(t("review.verdict", { verdict: "approve" }, "ja"), "判定: approve");
    });
    it("a placeholder without a value is kept", () => {
        assert.equal(t("review.verdict", {}, "en"), "Verdict: {verdict}");
    });
    it("a non-string value is converted", () => {
        assert.equal(t("review.verdict", { verdict: 42 }, "en"), "Verdict: 42");
    });
    it("a value that looks like a placeholder is not expanded again", () => {
        assert.equal(t("review.verdict", { verdict: "{verdict}" }, "en"), "Verdict: {verdict}");
    });
    it("an inherited property name is not a value", () => {
        assert.equal(t("review.verdict", {}, "en"), t("review.verdict", Object.create({ verdict: "inherited" }), "en"));
    });
    it("an unknown key is returned as is", () => {
        assert.equal(t("no.such.key", {}, "de"), "no.such.key");
    });
    it("a language without a dictionary falls back to English", () => {
        assert.equal(t("review.verdict", { verdict: "ok" }, "xx"), "Verdict: ok");
    });
    it("the language defaults to the environment", () => {
        assert.equal(withLanguage("ja", () => t("review.verdict", { verdict: "ok" })), "判定: ok");
    });
});
describe("display language reaches the output", () => {
    const result = { verdict: "needs-attention", summary: "S", next_steps: ["N"], findings: [{ severity: "high", title: "T", body: "B", file: "a.ts", line_start: 1, line_end: 2, confidence: 0.9, recommendation: "R" }] };
    it("a review keeps the verdict, severity and location verbatim", () => {
        const output = withLanguage("ja", () => renderReview({ kind: "Review", targetLabel: t("target.repository") }, result, null, ""));
        assert.equal(output, "# Gemini Review\n\n対象: リポジトリ全体\n判定: needs-attention\n\nS\n\n指摘:\n- [high] T (a.ts:1-2)\n  B\n  推奨する対応: R\n\n次の手順:\n- N");
    });
    const companion = path.join(scriptsDirectory, "gemini-companion.mjs");
    const run = (args, env) => spawnSync(process.execPath, ["--no-env-file", companion, ...args], {
        encoding: "utf8", timeout: 15000, cwd: os.tmpdir(), windowsHide: true,
        env: { ...process.env, GEMINI_PLUGIN_LANGUAGE: "", LC_ALL: "", LC_MESSAGES: "", LANG: "", AGY_BIN: path.join(scriptsDirectory, "no-such-agy.exe"), GEMINI_COMPANION_DATA: path.join(os.tmpdir(), "gemini-i18n-test-unused"), ...env }
    });
    it("help follows GEMINI_PLUGIN_LANGUAGE", () => {
        const japanese = run(["help"], { GEMINI_PLUGIN_LANGUAGE: "ja" });
        assert.equal(japanese.status, 0, japanese.stderr);
        assert.match(japanese.stdout, /^使い方: gemini-companion <コマンド>/);
    });
    it("errors follow the language, but classifications do not", () => {
        assert.match(run(["review", "--stop-gate"], { LANG: "de_DE.UTF-8" }).stderr, /^--stop-gate wird von diesem Befehl nicht unterstützt\./);
        const report = JSON.parse(run(["setup", "--json"], { LC_ALL: "ja_JP.UTF-8" }).stdout);
        assert.equal(report.authenticated, false);
        const task = JSON.parse(run(["audit", "--json", "--stop-gate"], { LC_ALL: "ja_JP.UTF-8" }).stdout);
        assert.equal(task.error.classification, "unsupported-option");
        assert.equal(task.error.message, "--stop-gate は、このコマンドでは使えません。");
    });
});
