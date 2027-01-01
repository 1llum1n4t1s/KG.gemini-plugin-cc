// MCP サーバーを fake agy で丸ごと動かす。実物の agy は呼ばない。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCompanionCall, timeoutSeconds, TOOLS } from "../plugins/gemini/scripts/lib/mcp-server.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.resolve(here, "..", "plugins", "gemini");
const cwd = os.tmpdir();
const build = (name, args) => buildCompanionCall(TOOLS.find((tool) => tool.name === name), args);
let temp = "";
let repo = "";
let env = {};
const scenarioFile = () => path.join(temp, "scenario.json");
const recordFile = () => path.join(temp, "record.json");
const pidFile = () => path.join(temp, "pid");
const scenario = (value) => fs.writeFileSync(scenarioFile(), JSON.stringify(value));
const answer = (fields = {}) => ({ events: [{ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: "done", ...fields } }] });
before(() => {
    temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-test-")));
    repo = path.join(temp, "repo");
    fs.mkdirSync(repo);
    const gitConfig = path.join(temp, "gitconfig");
    fs.writeFileSync(gitConfig, "[user]\n\tname = test\n\temail = test@example.invalid\n");
    const source = path.join(here, "fixtures", "fake-agy.mjs");
    const agy = path.join(temp, process.platform === "win32" ? "agy.exe" : "agy.mjs");
    if (process.platform === "win32") {
        const built = spawnSync(process.execPath, ["build", "--compile", source, "--outfile", agy], { cwd: temp, encoding: "utf8" });
        assert.equal(built.status, 0, built.stderr || String(built.error));
    }
    else {
        fs.copyFileSync(source, agy);
        fs.chmodSync(agy, 0o755);
    }
    env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", AGY_BIN: agy, FAKE_AGY_SCENARIO: scenarioFile(), FAKE_AGY_RECORD: recordFile(),
        GEMINI_PLUGIN_LANGUAGE: "en", GEMINI_COMPANION_DATA: path.join(temp, "data") };
    delete env.GEMINI_COMPANION_SESSION_ID;
    delete env.GEMINI_PLUGIN_TIMEOUT_SECONDS;
    delete env.GEMINI_MCP_TIMEOUT_SECONDS;
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "init"]]) {
        const result = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
    }
});
after(() => remove(temp));
/** 止めたばかりのプロセスが作業フォルダーを離すまで、Windows では消せない。 */
function remove(directory) {
    return until(() => {
        try {
            fs.rmSync(directory, { recursive: true, force: true });
            return true;
        }
        catch {
            return false;
        }
    });
}
function connect(extraEnv = {}) {
    const child = spawn(process.execPath, ["--no-env-file", path.join(plugin, "scripts", "gemini-mcp.mjs")], { env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const messages = [];
    const waiting = new Set();
    let buffered = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
        const lines = (buffered + chunk).split("\n");
        buffered = lines.pop();
        messages.push(...lines.map((line) => JSON.parse(line)));
        for (const check of waiting)
            check();
    });
    const closed = new Promise((resolve) => child.once("close", resolve));
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const response = (id) => new Promise((resolve) => {
        const check = () => {
            const found = messages.find((message) => message.id === id);
            if (found) {
                waiting.delete(check);
                resolve(found);
            }
        };
        waiting.add(check);
        check();
    });
    const request = (id, method, params) => { send({ id, method, params }); return response(id); };
    return { child, closed, messages, send, response, request, call: (id, name, args) => request(id, "tools/call", { name, arguments: { cwd: repo, ...args } }) };
}
async function until(read) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
        const value = read();
        if (value)
            return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("condition not met in time");
}
const isGone = (pid) => { try {
    process.kill(pid, 0);
    return false;
}
catch {
    return true;
} };
const hangingPid = () => until(() => fs.existsSync(pidFile()) ? Number(fs.readFileSync(pidFile(), "utf8")) : 0);
test("arguments become separate argv entries and long text goes to stdin", () => {
    const focus = "--write  \"quoted\"\n--base x ";
    assert.deepEqual(build("adversarial_review", { cwd, language: "ja", base: "main", model: "m", focus }).args, ["adversarial-review", "--language", "ja", "--base", "main", "--model", "m", "--", focus]);
    assert.deepEqual(build("review", { cwd, language: "ja", scope: "working-tree", effort: "low" }).args, ["review", "--language", "ja", "--scope", "working-tree", "--effort", "low"]);
    assert.deepEqual(build("audit", { cwd, language: "ja", effort: "max" }).args, ["audit", "--language", "ja", "--effort", "max"]);
    assert.deepEqual(build("audit", { cwd, language: "en", focus: " " }).args, ["audit", "--language", "en"]);
    assert.deepEqual(build("setup", { cwd }), { args: ["setup"], cwd, input: "" });
    assert.deepEqual(build("rescue", { cwd, task: focus }), { args: ["task"], cwd, input: focus });
    assert.deepEqual(build("rescue", { cwd, task: "x", write: true, effort: "high" }).args, ["task", "--write", "--effort", "high"]);
    assert.deepEqual(build("imagine", { cwd, prompt: "--write", images: ["a.png", "--b.png"], output: "out", aspect: "16:9" }), { args: ["imagine", "--json", "--image", "a.png", "--image", "--b.png", "--output", "out", "--aspect", "16:9"], cwd, input: "--write" });
});
test("invalid arguments are rejected before the companion starts", () => {
    const valid = { cwd, language: "ja" };
    for (const [name, args, message] of [
        ["review", { cwd }, /language is required/],
        ["review", { ...valid, cwd: "relative" }, /absolute path/],
        ["review", { ...valid, cwd: path.join(cwd, "gemini-mcp-missing") }, /not an existing directory/],
        ["review", { ...valid, language: "not a tag" }, /not a tag/],
        ["review", { ...valid, write: true }, /Unknown argument: write/],
        ["review", { ...valid, base: "--output=x" }, /base is not valid/],
        ["review", { ...valid, scope: "staged" }, /scope must be one of/],
        ["audit", { ...valid, scope: "branch" }, /Unknown argument: scope/],
        ["review", { ...valid, focus: "a\0b" }, /NUL/],
        ["review", { ...valid, focus: "a".repeat(12001) }, /at most 12000/],
        ["review", [], /must be an object/],
        ["rescue", { cwd, task: "x", write: "true" }, /write must be a boolean/],
        ["rescue", { cwd, task: "x", effort: "huge" }, /effort must be one of/],
        ["imagine", { cwd, prompt: "x", images: "a.png" }, /images must be an array/],
        ["imagine", { cwd, prompt: "x", images: [""] }, /images must be an array/]
    ])
        assert.throws(() => build(name, args), message);
    assert.equal(timeoutSeconds(undefined), 590);
    for (const value of ["0", "1.5", "abc", "86401"])
        assert.throws(() => timeoutSeconds(value), /GEMINI_MCP_TIMEOUT_SECONDS/);
});
test("the handshake, tool list, and errors follow MCP", async () => {
    const client = connect();
    try {
        const initialized = await client.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
        assert.equal(initialized.result.protocolVersion, "2025-06-18");
        assert.equal((await client.request(2, "initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion, "2025-11-25");
        client.send({ method: "notifications/initialized" });
        const { tools } = (await client.request(3, "tools/list")).result;
        assert.deepEqual(tools.map((tool) => [tool.name, tool.annotations.readOnlyHint, tool.annotations.destructiveHint]), [
            ["review", true, undefined], ["adversarial_review", true, undefined], ["audit", true, undefined],
            ["rescue", false, true], ["imagine", false, false], ["setup", true, undefined]
        ]);
        assert.deepEqual((await client.request(4, "ping")).result, {});
        assert.equal((await client.request(5, "resources/list")).error.code, -32601);
        assert.equal((await client.call(6, "task", {})).error.code, -32602);
        assert.equal((await client.call(7, "review", { cwd: "relative", language: "en" })).result.isError, true);
        client.child.stdin.write("{broken\n");
        assert.equal((await client.response(null)).error.code, -32700);
    }
    finally {
        client.child.stdin.end();
    }
    assert.equal(await client.closed, 0);
});
test("tool calls return the answer, report failures, and pass a shorter time limit to agy", async () => {
    const client = connect();
    try {
        scenario({ ...answer({ response: "調べました" }), writeFiles: [] });
        const task = await client.call(1, "rescue", { task: "原因を調べて --write" });
        assert.equal(task.result.isError, false, JSON.stringify(task));
        assert.match(task.result.content[0].text, /調べました/);
        const record = JSON.parse(fs.readFileSync(recordFile(), "utf8"));
        assert.match(JSON.parse(record.stdin).message.content, /^原因を調べて --write/);
        assert.equal(record.args.at(-1), "560s");
        scenario({ ...answer(), writeFiles: [path.join(repo, "made.txt")] });
        const denied = await client.call(2, "rescue", { task: "make a file" });
        assert.equal(denied.result.isError, true, "a read-only run that changed the workspace is not a success");
        fs.rmSync(path.join(repo, "made.txt"));
        const written = await client.call(3, "rescue", { task: "make a file", write: true });
        assert.equal(written.result.isError, false, JSON.stringify(written));
        assert.match(JSON.stringify(written.result.content), /made\.txt/);
        fs.rmSync(path.join(repo, "made.txt"));
        scenario(answer());
        const image = await client.call(4, "imagine", { prompt: "a cat" });
        assert.equal(image.result.isError, true);
        assert.equal(JSON.parse(image.result.content[0].text).error.classification, "no-image");
    }
    finally {
        client.child.stdin.end();
    }
    assert.equal(await client.closed, 0);
});
test("cancel, time limit, disconnect, and a killed server all stop agy", { timeout: 60000 }, async () => {
    const hang = () => { fs.rmSync(pidFile(), { force: true }); scenario({ hangPidFile: pidFile() }); };
    const start = (client, id) => { hang(); client.send({ id, method: "tools/call", params: { name: "imagine", arguments: { cwd: repo, prompt: "x" } } }); return hangingPid(); };
    const client = connect();
    const cancelled = await start(client, 1);
    const scratch = JSON.parse(fs.readFileSync(recordFile(), "utf8")).cwd;
    client.send({ method: "notifications/cancelled", params: { requestId: 1 } });
    await until(() => isGone(cancelled));
    await until(() => !fs.existsSync(scratch));
    assert.deepEqual((await client.request(2, "ping")).result, {});
    assert.equal(client.messages.some((message) => message.id === 1), false);
    const disconnected = await start(client, 3);
    client.child.stdin.end();
    assert.equal(await client.closed, 0);
    await until(() => isGone(disconnected));
    const checking = connect();
    fs.rmSync(pidFile(), { force: true });
    scenario({ versionPidFile: pidFile() });
    checking.send({ id: 1, method: "tools/call", params: { name: "setup", arguments: { cwd: repo } } });
    const probing = await hangingPid();
    checking.child.stdin.end();
    assert.equal(await checking.closed, 0);
    await until(() => isGone(probing));
    assert.equal(fs.existsSync(`${pidFile()}.next`), false, "a stopped setup must not start the next agy command");
    const limited = connect({ GEMINI_MCP_TIMEOUT_SECONDS: "33", GEMINI_PLUGIN_TIMEOUT_SECONDS: "1800" });
    const timedOut = await start(limited, 1);
    assert.equal(JSON.parse(fs.readFileSync(recordFile(), "utf8")).args.at(-1), "3s");
    const report = await limited.response(1);
    assert.equal(report.result.isError, true);
    assert.equal(JSON.parse(report.result.content[0].text).status === "completed", false);
    await until(() => isGone(timedOut));
    const orphaned = await start(limited, 2);
    limited.child.kill("SIGKILL");
    await until(() => isGone(orphaned));
    // Windows では companion もサーバーと一緒に止まり、空の作業フォルダーを片付けられない。
    await remove(JSON.parse(fs.readFileSync(recordFile(), "utf8")).cwd);
});
