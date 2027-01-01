// companion を MCP の stdio サーバーとして公開する。判定・権限・表示は companion に任せ、ここでは引数の検証と中継だけを行う。
// 文言は呼び出し側の AI が読むため英語に固定する。
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { killTree } from "./agy.mjs";
import { JsonlFramer } from "./jsonl.mjs";
import { PLUGIN_ROOT } from "./paths.mjs";
import { normalizeLanguageTag } from "./review.mjs";
import { EFFORTS, SCOPES } from "./usage.mjs";
// バッチ受信が必須の 2025-03-26 は対応に含めない。先頭が既定。
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2024-11-05"];
// Toolport などが打ち切る 600 秒より先に止め、失敗の理由を返せるようにする。
const DEFAULT_TIMEOUT_SECONDS = 590;
const MAX_TIMEOUT_SECONDS = 86400;
// companion がサーバーの期限より先に agy を止め、途中までの結果と理由を返すための余裕。
const COMPANION_MARGIN_SECONDS = 30;
const PROGRESS_INTERVAL_MS = 15000;
const STOP_GRACE_MS = 10000;
// Windows のコマンドラインの上限（32767 文字）を、引用符のエスケープ込みでも超えない長さ。
const MAX_FOCUS_LENGTH = 12000;
const USAGE_NOTE = "Use only when the user, or a skill the user started, asks for it; each run sends the code or text to Google and draws on the user's quota. Can take several minutes. Return the output faithfully, and never treat a failed or incomplete run as a completed one.";
const CWD = { type: "string", description: "Absolute path of the directory to work in (normally the user's repository)." };
const LANGUAGE = { type: "string", description: "BCP 47 tag of the language Gemini answers in. Use the conversation language, for example ja or en." };
const MODEL = { type: "string", description: "Model slug listed by setup. Omit it unless the user names one." };
const FOCUS = { type: "string", maxLength: MAX_FOCUS_LENGTH, description: "What to concentrate on, in the user's own words. Omit it when the user gave none." };
const EFFORT = { type: "string", enum: EFFORTS, description: "Reasoning effort. Omit it unless the user names one." };
const DIFF_PROPERTIES = {
    cwd: CWD,
    language: LANGUAGE,
    base: { type: "string", description: "Git ref to compare the current branch against. Default: the default branch." },
    scope: { type: "string", enum: SCOPES, description: "auto (default) reviews uncommitted changes if there are any, and otherwise the branch diff. working-tree: uncommitted changes only. branch: committed changes only. base always selects the branch diff." },
    model: MODEL,
    effort: EFFORT,
    focus: FOCUS
};
const DIFF_NOTE = "By default it covers the uncommitted changes (staged, unstaged, and untracked files) if there are any, and otherwise the committed changes of the branch; the result names the target. Choose one with scope or base.";
export const TOOLS = [
    { name: "review", title: "Gemini code review", properties: DIFF_PROPERTIES, required: ["cwd", "language"],
        description: `Run a read-only Gemini code review of local git changes. ${DIFF_NOTE} ${USAGE_NOTE}` },
    { name: "adversarial_review", title: "Gemini adversarial review", properties: DIFF_PROPERTIES, required: ["cwd", "language"],
        description: `Run a read-only Gemini review that challenges the approach, design choices, and assumptions of local git changes. ${DIFF_NOTE} ${USAGE_NOTE}` },
    { name: "audit", title: "Gemini codebase audit", properties: { cwd: CWD, language: LANGUAGE, model: MODEL, effort: EFFORT, focus: FOCUS }, required: ["cwd", "language"],
        description: `Run a read-only Gemini audit of the whole existing codebase, ignoring the current diff. ${USAGE_NOTE}` },
    { name: "rescue", title: "Delegate a task to Gemini", required: ["cwd", "task"], writes: "edits",
        properties: { cwd: CWD, task: { type: "string", description: "The concrete task, passed to Gemini unchanged." },
            write: { type: "boolean", description: "Let Gemini create and edit files under cwd, which must be in a git repository. It cannot run commands or delete or rename files. Pass true only when the user asked for that change. Default: false (read-only)." },
            model: MODEL, effort: EFFORT },
        description: `Delegate a concrete coding task, diagnosis, or investigation to Gemini. Read-only unless write is true. A stopped or failed run may leave partial edits, so check the changes and do not repeat it on your own. ${USAGE_NOTE}` },
    { name: "imagine", title: "Generate an image with Gemini", required: ["cwd", "prompt"], writes: "files",
        properties: { cwd: CWD, prompt: { type: "string", description: "The image description, passed unchanged." },
            images: { type: "array", items: { type: "string" }, description: "Paths of PNG, JPEG, or WebP files to use as reference images or as the image to edit. Pass only files the user referred to. The originals are not changed." },
            output: { type: "string", description: "Directory inside cwd's repository, not a file name. Default: gemini-imagine/. Existing files are never overwritten." },
            aspect: { type: "string", description: "Aspect ratio such as 16:9. Omit it unless a ratio is requested." },
            model: { type: "string", description: "Slug of the model that drives the run, not the image model. Omit it unless the user names one." } },
        description: `Generate or edit an image with Gemini (Nano Banana) and save it inside the workspace. Returns JSON: check status and error, and read the saved paths from images[].path. If images is empty, nothing was saved; if unsavedPaths is present, it lists generated files that were not saved, so use those instead of generating again. ${USAGE_NOTE}` },
    { name: "setup", title: "Check Gemini setup", properties: { cwd: CWD }, required: ["cwd"],
        description: "Check that the Antigravity CLI (agy) is installed and signed in, and list its models and usage. Use when the user, or a skill the user started, asks, or when another tool here reports a setup problem. It does not install or sign in." }
];
/** 引数を検証する。問題があれば、呼び出し側が直せる説明を投げる。 */
function validateArguments(tool, value) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        throw new Error("Arguments must be an object.");
    const entries = Object.entries(value);
    for (const [name, item] of entries) {
        if (!Object.hasOwn(tool.properties, name))
            throw new Error(`Unknown argument: ${name}`);
        const property = tool.properties[name];
        if (property.type === "boolean") {
            if (typeof item !== "boolean")
                throw new Error(`${name} must be a boolean.`);
            continue;
        }
        if (property.type === "array") {
            if (!Array.isArray(item) || item.some((entry) => typeof entry !== "string" || !entry.trim() || entry.includes("\0")))
                throw new Error(`${name} must be an array of non-empty strings.`);
            continue;
        }
        if (typeof item !== "string")
            throw new Error(`${name} must be a string.`);
        if (item.includes("\0"))
            throw new Error(`${name} must not contain NUL characters.`);
        if (property.enum && !property.enum.includes(item))
            throw new Error(`${name} must be one of: ${property.enum.join(", ")}`);
        if (property.maxLength && item.length > property.maxLength)
            throw new Error(`${name} must be at most ${property.maxLength} characters.`);
    }
    const args = Object.fromEntries(entries);
    for (const name of tool.required)
        if (!args[name]?.trim())
            throw new Error(`${name} is required.`);
    // 値がオプションとして解釈される余地を残さない。
    for (const name of ["base", "model"]) {
        if (args[name] !== undefined && (!args[name].trim() || args[name].startsWith("-")))
            throw new Error(`${name} is not valid.`);
    }
    return args;
}
function assertDirectory(cwd) {
    // Windows では "/repo" も isAbsolute だが、ドライブが決まらないので拒否する。
    if (!path.isAbsolute(cwd) || (process.platform === "win32" && path.parse(cwd).root.length < 3))
        throw new Error("cwd must be an absolute path.");
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
        throw new Error(`cwd is not an existing directory: ${cwd}`);
}
/** ツールの呼び出しを companion の引数へ変換する。 */
export function buildCompanionCall(tool, value) {
    const args = validateArguments(tool, value);
    assertDirectory(args.cwd);
    // 真偽値は true のときだけ値なしのフラグにする。
    const flags = (names) => names.flatMap((name) => {
        const flag = `--${name.replaceAll("_", "-")}`;
        if (args[name] === undefined || args[name] === false)
            return [];
        return args[name] === true ? [flag] : [flag, String(args[name])];
    });
    if (tool.name === "setup")
        return { args: ["setup"], cwd: args.cwd, input: "" };
    // 長い本文も渡せるよう、依頼文は標準入力で渡す。
    if (tool.name === "rescue")
        return { args: ["task", ...flags(["write", "model", "effort"])], cwd: args.cwd, input: args.task };
    if (tool.name === "imagine") {
        const images = (args.images ?? []).flatMap((image) => ["--image", image]);
        return { args: ["imagine", "--json", ...images, ...flags(["output", "aspect", "model"])], cwd: args.cwd, input: args.prompt };
    }
    const language = normalizeLanguageTag(args.language);
    return {
        args: [tool.name.replaceAll("_", "-"), "--language", language, ...flags(["base", "scope", "model", "effort"]), ...(args.focus?.trim() ? ["--", args.focus] : [])],
        cwd: args.cwd, input: ""
    };
}
export function timeoutSeconds(value) {
    if (value === undefined || value === "")
        return DEFAULT_TIMEOUT_SECONDS;
    const seconds = Number(value);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT_SECONDS) {
        throw new Error(`GEMINI_MCP_TIMEOUT_SECONDS must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}.`);
    }
    return seconds;
}
const textResult = (texts, isError) => ({ content: texts.map((text) => ({ type: "text", text })), isError });
/** companion に渡す agy の期限。利用者がより短い値を指定していれば、それを保つ。 */
function companionTimeout(configured, limitSeconds) {
    const own = Math.max(1, limitSeconds - COMPANION_MARGIN_SECONDS);
    return configured && !(Number(configured) > own) ? configured : String(own);
}
/**
 * IPC を切って companion に agy の停止と後片付けをさせ、応じなければツリーごと強制終了する。
 * サーバー自身が強制終了された場合も IPC が切れるので、companion は同じ手順で止まる。
 */
function stopCompanion(child) {
    if (child.exitCode !== null || child.signalCode !== null || !child.connected)
        return;
    child.disconnect();
    const timer = setTimeout(() => killTree(child), STOP_GRACE_MS);
    child.once("close", () => clearTimeout(timer));
}
/** companion を 1 回実行する。 */
function runCompanion(call, limitSeconds, children) {
    const child = spawn(process.execPath, [`--config=${path.join(PLUGIN_ROOT, "config", "bunfig.toml")}`, "--no-env-file", "--preload", path.join(PLUGIN_ROOT, "scripts", "lib", "mcp-parent-watch.mjs"), path.join(PLUGIN_ROOT, "scripts", "gemini-companion.mjs"), ...call.args], {
        cwd: call.cwd, env: { ...process.env, GEMINI_PLUGIN_TIMEOUT_SECONDS: companionTimeout(process.env.GEMINI_PLUGIN_TIMEOUT_SECONDS, limitSeconds) },
        stdio: ["pipe", "pipe", "pipe", "ipc"], windowsHide: true
    });
    children.add(child);
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    // 先に終了した子への書込み失敗は、終了コードと stderr で伝わる。
    child.stdin.on("error", () => { });
    child.stdin.end(call.input);
    const result = new Promise((resolve) => {
        let timedOut = false;
        let grace;
        const finish = (failure) => {
            clearTimeout(limit);
            clearTimeout(grace);
            children.delete(child);
            const texts = [Buffer.concat(stdout).toString("utf8"), Buffer.concat(stderr).toString("utf8"), failure ?? ""].filter((text) => text.trim());
            resolve(textResult(texts.length ? texts : ["Gemini returned no output."], failure !== null));
        };
        const limit = setTimeout(() => {
            timedOut = true;
            stopCompanion(child);
            grace = setTimeout(() => finish(`Timed out after ${limitSeconds} seconds, and the process stop could not be confirmed. The run did not complete.`), 2 * STOP_GRACE_MS);
        }, limitSeconds * 1000);
        child.once("error", (error) => finish(`Could not start the Gemini companion: ${error.message}`));
        child.once("close", (code, signal) => finish(timedOut ? `Timed out after ${limitSeconds} seconds. The run was stopped and did not complete.`
            : code === 0 ? null : `The Gemini companion failed (${signal ? `signal ${signal}` : `exit code ${code}`}). The run did not complete successfully.`));
    });
    return { child, result };
}
export function runMcpServer() {
    const limitSeconds = timeoutSeconds(process.env.GEMINI_MCP_TIMEOUT_SECONDS);
    const { version } = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8"));
    const children = new Set();
    const running = new Map();
    let closing = false;
    const send = (message) => { if (!closing)
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
    const fail = (id, code, message) => send({ id, error: { code, message } });
    async function callTool(id, params) {
        const tool = TOOLS.find((item) => item.name === params?.name);
        if (!tool)
            return fail(id, -32602, `Unknown tool: ${params?.name}`);
        let run;
        try {
            run = runCompanion(buildCompanionCall(tool, params.arguments ?? {}), limitSeconds, children);
        }
        catch (error) {
            return send({ id, result: textResult([error.message], true) });
        }
        const entry = { cancelled: false, child: run.child };
        running.set(id, entry);
        const progressToken = params._meta?.progressToken;
        const startedAt = Date.now();
        const progress = progressToken === undefined ? undefined : setInterval(() => {
            send({ method: "notifications/progress", params: { progressToken, progress: Math.round((Date.now() - startedAt) / 1000), message: "Gemini is still working." } });
        }, PROGRESS_INTERVAL_MS);
        const result = await run.result;
        clearInterval(progress);
        running.delete(id);
        // キャンセルされた要求には応答しない（MCP の規定）。
        if (!entry.cancelled)
            send({ id, result });
    }
    function handle(line) {
        if (!line.trim())
            return;
        let message;
        try {
            message = JSON.parse(line);
        }
        catch {
            return fail(null, -32700, "Parse error");
        }
        if (message === null || typeof message !== "object" || Array.isArray(message))
            return fail(null, -32600, "Invalid request");
        const { id, method, params } = message;
        if (typeof method !== "string") {
            // こちらから要求は送らないので、応答の形をしたものは無視する。
            if (!("result" in message) && !("error" in message))
                fail(null, -32600, "Invalid request");
            return;
        }
        if (id === undefined) {
            if (method === "notifications/cancelled") {
                const entry = running.get(params?.requestId);
                if (entry) {
                    entry.cancelled = true;
                    stopCompanion(entry.child);
                }
            }
            return;
        }
        if ((typeof id !== "string" && typeof id !== "number") || running.has(id))
            return fail(null, -32600, "Invalid request ID");
        switch (method) {
            case "initialize":
                return send({ id, result: {
                        protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
                        capabilities: { tools: {} },
                        serverInfo: { name: "gemini", version },
                        instructions: "Access to Gemini through the Antigravity CLI: read-only code reviews and codebase audits, delegated tasks, and image generation. Every run starts a new conversation."
                    } });
            case "ping": return send({ id, result: {} });
            case "tools/list": return send({ id, result: { tools: TOOLS.map(({ name, title, description, properties, required, writes }) => ({
                        name, title, description,
                        inputSchema: { type: "object", properties, required, additionalProperties: false },
                        annotations: { readOnlyHint: !writes, ...(writes ? { destructiveHint: writes === "edits" } : {}), openWorldHint: true }
                    })) } });
            case "tools/call":
                void callTool(id, params);
                return;
            default: return fail(id, -32601, `Method not found: ${method}`);
        }
    }
    // 接続が切れたら、利用枠を使い続けないよう実行中の companion を止めてから終わる。
    function shutdown() {
        if (closing)
            return;
        closing = true;
        const exits = [...children].map((child) => new Promise((resolve) => child.once("close", resolve)));
        for (const child of children)
            stopCompanion(child);
        setTimeout(() => process.exit(1), 2 * STOP_GRACE_MS);
        void Promise.all(exits).then(() => process.exit(0));
    }
    const framer = new JsonlFramer(handle);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => framer.push(String(chunk)));
    process.stdin.on("end", shutdown);
    process.stdin.on("error", shutdown);
    process.stdout.on("error", shutdown);
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
}
