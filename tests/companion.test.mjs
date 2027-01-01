// fake agy と一時リポジトリで companion を丸ごと実行する。実物の agy は呼ばない。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findExecutable } from "../plugins/gemini/scripts/lib/agy.mjs";
import { saveImages } from "../plugins/gemini/scripts/lib/images.mjs";
import { createScratchDirectory } from "../plugins/gemini/scripts/lib/workspace.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.resolve(here, "..", "plugins", "gemini");
const companion = path.join(plugin, "scripts", "gemini-companion.mjs");
const settings = path.join(plugin, "config", "read-only-settings.json");
const schema = path.join(plugin, "schemas", "review-output.schema.json");
let temp = "";
let fakeAgy = "";
let serial = 0;
let env = {};
before(() => {
    temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gemini-plugin-test-")));
    const gitConfig = path.join(temp, "gitconfig");
    fs.writeFileSync(gitConfig, "[user]\n\tname = test\n\temail = test@example.invalid\n[core]\n\tautocrlf = false\n");
    env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GEMINI_PLUGIN_LANGUAGE: "en", GEMINI_COMPANION_DATA: path.join(temp, "data") };
    for (const name of ["GEMINI_PLUGIN_TIMEOUT_SECONDS", "GEMINI_COMPANION_SESSION_ID", "GEMINI_COMPANION_TRANSCRIPT_PATH", "GEMINI_COMPANION_STOP_GATE"])
        delete env[name];
    const source = path.join(here, "fixtures", "fake-agy.mjs");
    if (process.platform === "win32") {
        fakeAgy = path.join(temp, "agy.exe");
        const built = spawnSync(process.execPath, ["build", "--compile", source, "--outfile", fakeAgy], { cwd: temp, encoding: "utf8" });
        assert.equal(built.status, 0, built.stderr || String(built.error));
    }
    else {
        fakeAgy = path.join(temp, "agy.mjs");
        fs.copyFileSync(source, fakeAgy);
        fs.chmodSync(fakeAgy, 0o755);
    }
});
after(() => {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
function newDirectory(name) {
    const directory = path.join(temp, `${name}-${serial += 1}`);
    fs.mkdirSync(directory);
    return directory;
}
function write(root, name, content) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
}
function git(cwd, ...args) {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
}
function newRepo() {
    const repo = newDirectory("repo");
    git(repo, "init", "-q", "-b", "main");
    write(repo, "src/sum.ts", "export const sum = 1;\n");
    write(repo, ".gitignore", "ignored/\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    return repo;
}
/** 記録した agy の出力を下敷きにしたイベント列。 */
function recorded(workspace) {
    const escaped = JSON.stringify(workspace.replaceAll("\\", "/")).slice(1, -1);
    return fs.readFileSync(path.join(here, "fixtures", "audit-stream.jsonl"), "utf8")
        .replaceAll("__WORKSPACE__", escaped).split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
function toolEvent(tool, state, parameters = {}, message, stepType = "tool") {
    return {
        event: "step_update",
        step_update: {
            step_index: 100 + (serial += 1), state, step_type: stepType, tool_name: tool,
            tool_info: { name: tool, parameters, ...(message ? { error: { type: "TOOL_ERROR", message } } : {}) }
        }
    };
}
function resultEvent(fields = {}) {
    return { event: "result", result: { conversation_id: "c", status: "SUCCESS", response: "done", ...fields } };
}
async function run(cwd, args, scenario = {}, extraEnv = {}) {
    const directory = newDirectory("run");
    const scenarioFile = path.join(directory, "scenario.json");
    const recordFile = path.join(directory, "record.json");
    fs.writeFileSync(scenarioFile, JSON.stringify(scenario));
    const child = spawn(process.execPath, ["--no-env-file", companion, ...args], {
        cwd, env: { ...env, AGY_BIN: fakeAgy, FAKE_AGY_SCENARIO: scenarioFile, FAKE_AGY_RECORD: recordFile, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"], windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => child.on("close", resolve));
    const record = fs.existsSync(recordFile) ? JSON.parse(fs.readFileSync(recordFile, "utf8")) : null;
    return { code, stdout, stderr, record, json: () => JSON.parse(stdout) };
}
const promptOf = (record) => JSON.parse(record.stdin).message.content;
const samePath = (left, right) => assert.equal(path.relative(left, right), "");
describe("help", () => {
    for (const command of ["setup", "review", "adversarial-review", "audit", "task", "imagine", "transfer", "status", "result", "cancel"]) {
        test(`${command} --help prints the usage without starting agy`, async () => {
            const outcome = await run(newDirectory("plain"), [command, "--json", "--help"]);
            assert.equal(outcome.code, 0, outcome.stderr);
            assert.match(outcome.stdout, /^Usage: gemini-companion/);
            assert.equal(outcome.record, null);
        });
    }
    for (const [args, help] of [
        [["-h"], true], [["--write", "--background", "--help"], true], [["--model", "--", "--help"], true],
        [["--", "--help"], false], [["--help", "me"], false], [["--help me"], false], [["fix", "--help"], false]
    ]) {
        test(`task ${JSON.stringify(args)} is ${help ? "a help request" : "a prompt"}`, async () => {
            const outcome = await run(newDirectory("plain"), ["task", ...args], { events: [resultEvent()] });
            assert.equal(outcome.stdout.startsWith("Usage:"), help, outcome.stdout + outcome.stderr);
            if (help)
                assert.equal(outcome.record, null);
            else
                assert.ok(promptOf(outcome.record).startsWith(args.filter((arg) => arg !== "--").join(" ")));
        });
    }
});
describe("launch and normal completion", () => {
    test("audit passes the read-only argv, embeds the file list, and prefers structured_output", async () => {
        const repo = newRepo();
        write(repo, "untracked.ts", "1\n");
        write(repo, "ignored/secret.txt", "1\n");
        write(repo, ".agents/plugins/marketplace.json", "{}\n");
        const outcome = await run(path.join(repo, "src"), ["audit", "--json", "--language", "ja", "--", "check --write handling"], { events: recorded(repo) });
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        assert.deepEqual(outcome.record.args, ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
            "--settings", settings, "--json-schema", schema, "--print-timeout", "1800s"]);
        samePath(outcome.record.cwd, repo);
        assert.equal(outcome.record.stdin.split("\n").length, 2);
        const prompt = promptOf(outcome.record);
        for (const expected of ["check --write handling", "BCP 47 tag \"ja\"", "src/sum.ts", "untracked.ts", "Do not use run_command", "or subagents"])
            assert.ok(prompt.includes(expected), expected);
        assert.ok(!prompt.includes("ignored/secret.txt"));
        const report = outcome.json();
        assert.equal(report.status, "completed");
        assert.equal(report.stopReason, "end_turn");
        assert.equal(report.agyStatus, "SUCCESS");
        assert.equal(report.model, "fake-model-low");
        assert.equal(report.error, null);
        assert.equal(report.result.summary, "The loop skips the first element.");
        assert.equal(report.parseError, null);
        assert.equal(report.permissionDenials.length, 1);
        assert.match(report.permissionDenials[0], /^run_command: Permission denied/);
        assert.deepEqual([report.unexpectedTools, report.outsideReads, report.workspaceChanges, report.workspaceCheck], [[], [], [], "checked"]);
    });
    test("without structured_output the last JSON object in the response is used", async () => {
        const events = recorded(newRepo());
        delete events.at(-1).result.structured_output;
        const repo = newRepo();
        const outcome = await run(repo, ["audit", "--json"], { events });
        assert.equal(outcome.json().result.summary, "From the response text.");
    });
    test("text output reports the number of denied calls and still succeeds", async () => {
        const repo = newRepo();
        const outcome = await run(repo, ["audit"], { events: recorded(repo) });
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        assert.match(outcome.stdout, /# Gemini Audit[\s\S]*Verdict: needs-attention[\s\S]*src\/sum\.ts:3/);
        assert.match(outcome.stderr, /1 tool call\(s\) were denied/);
    });
    test("task reads --prompt-file and passes model and effort", async () => {
        const repo = newRepo();
        const promptFile = path.join(newDirectory("prompt"), "prompt.txt");
        fs.writeFileSync(promptFile, "Find the bug. --write\n");
        const outcome = await run(repo, ["task", "--json", "--wait", "--fresh", "--model", "fake-model-high", "--effort", "max", "--prompt-file", promptFile], { events: [resultEvent({ response: "No bug." })] });
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        assert.deepEqual(outcome.record.args, ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
            "--settings", settings, "--model", "fake-model-high", "--effort", "max", "--print-timeout", "1800s"]);
        assert.ok(promptOf(outcome.record).startsWith("Find the bug. --write\n"));
        const report = outcome.json();
        assert.equal(report.finalMessage, "No bug.");
        assert.deepEqual(Object.keys(report).sort(), ["agyStatus", "approvalStops", "changedFiles", "closingMessage", "error", "fileList", "finalMessage", "model", "omittedFiles", "outsideReads", "outsideWrites", "permissionDenials", "sessionId",
            "status", "stderr", "stopReason", "turnStopUnconfirmed", "unexpectedTools", "unlistedWrites", "usage", "workspaceChangeCount", "workspaceChanges", "workspaceCheck"]);
    });
    test("task outside git skips the workspace check and the file list", async () => {
        const directory = newDirectory("plain");
        write(directory, "note.txt", "1\n");
        const outcome = await run(directory, ["task", "--json", "hello"], { events: [resultEvent()] }, { GIT_CEILING_DIRECTORIES: temp });
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        assert.equal(outcome.json().workspaceCheck, "skipped");
        assert.ok(!promptOf(outcome.record).includes("note.txt"));
    });
});
describe("incomplete runs exit 1", () => {
    test("a tool outside the allowlist that ran or never finished", async () => {
        const repo = newRepo();
        const events = recorded(repo);
        events.splice(1, 0, toolEvent("write_to_file", "DONE"), toolEvent("invoke_subagent", "ACTIVE", {}, undefined, "subagent"));
        const outcome = await run(repo, ["audit", "--json"], { events });
        assert.equal(outcome.code, 1);
        const report = outcome.json();
        assert.deepEqual(report.unexpectedTools.sort(), ["invoke_subagent", "write_to_file"]);
        assert.equal(report.result.verdict, "incomplete");
    });
    test("only the deny rule counts as a denial, and subagents are never accepted", async () => {
        const repo = newRepo();
        const denied = "Permission denied for x. Matches user-configured deny rule.";
        const events = [
            toolEvent("write_file", "ERROR", {}, denied),
            toolEvent("edit_file", "ERROR", {}, "file does not exist"),
            toolEvent("schedule", "ERROR"),
            toolEvent("invoke_subagent", "ERROR", {}, denied, "subagent"),
            toolEvent("define_subagent", "ERROR", {}, denied),
            resultEvent()
        ];
        const outcome = await run(repo, ["task", "--json", "x"], { events });
        assert.equal(outcome.code, 1);
        const report = outcome.json();
        assert.deepEqual(report.permissionDenials, [`write_file: ${denied}`]);
        assert.deepEqual(report.unexpectedTools.sort(), ["define_subagent", "edit_file", "invoke_subagent", "schedule"]);
    });
    test("a read outside the workspace, where only this session's brain directory is exempt", async () => {
        const repo = newRepo();
        const outside = path.join(newDirectory("outside"), "outside.txt");
        fs.writeFileSync(outside, "x\n");
        const brain = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
        const own = path.join(brain, "c", "note.md");
        const other = path.join(brain, "other-session", "note.md");
        const read = (file) => toolEvent("view_file", "DONE", { AbsolutePath: file });
        // 終了しないまま残った読み取りは検査し、ERROR で読めなかったものは数えない。
        const unfinished = path.join(path.dirname(outside), "unfinished.txt");
        const failed = toolEvent("read_file", "ERROR", { Path: path.join(path.dirname(outside), "failed.txt") }, "file does not exist");
        const active = await run(repo, ["task", "--json", "read"], { events: [toolEvent("read_file", "ACTIVE", { Path: unfinished }), failed, resultEvent()] });
        assert.equal(active.code, 1);
        assert.deepEqual(active.json().outsideReads.map((file) => path.basename(file)), ["unfinished.txt"]);
        const outcome = await run(repo, ["task", "--json", "read"], { events: [read(outside), read(own), read(other), resultEvent()] });
        assert.equal(outcome.code, 1);
        const report = outcome.json();
        assert.deepEqual(report.outsideReads.map((file) => path.basename(path.dirname(file))).sort(), [path.basename(path.dirname(outside)), "other-session"].sort());
        assert.equal(report.status, "completed");
        for (const conversation_id of [undefined, ".."]) {
            const unknown = await run(repo, ["task", "--json", "read"], { events: [read(own), resultEvent({ conversation_id })] });
            assert.equal(unknown.json().outsideReads.length, 1, String(conversation_id));
        }
    });
    test("changes to the working tree and hooks are reported and kept", async () => {
        const repo = newRepo();
        write(repo, ".git/info/exclude", "# local\n");
        const writeFiles = [path.join(repo, "src", "sum.ts"), path.join(repo, "added.txt"), path.join(repo, ".git", "hooks", "pre-commit"), path.join(repo, ".git", "info", "exclude")];
        const outcome = await run(repo, ["task", "--json", "edit"], { events: [resultEvent()], writeFiles });
        assert.equal(outcome.code, 1);
        const changes = outcome.json().workspaceChanges;
        assert.deepEqual(changes.map((item) => `${item.change} ${item.path}`).sort(), ["added .git/hooks/pre-commit", "added added.txt", "modified .git/info/exclude", "modified src/sum.ts"]);
        assert.ok(fs.existsSync(path.join(repo, "added.txt")));
    });
    test("a non-zero exit after a successful result", async () => {
        const repo = newRepo();
        const outcome = await run(repo, ["audit", "--json"], { events: recorded(repo), exitCode: 3 });
        assert.equal(outcome.code, 1);
        const report = outcome.json();
        assert.deepEqual([report.status, report.stopReason, report.error.exitCode], ["failed", null, 3]);
        assert.equal(report.result.verdict, "incomplete");
    });
    test("agy statuses map to companion statuses", async () => {
        const repo = newRepo();
        for (const [agyStatus, status, stopReason] of [["CANCELED", "cancelled", "cancelled"], ["ERROR", "failed", null], ["WAITING", "unknown", null]]) {
            const outcome = await run(repo, ["task", "--json", "x"], { events: [resultEvent({ status: agyStatus })] });
            assert.equal(outcome.code, 1);
            const report = outcome.json();
            assert.deepEqual([report.status, report.stopReason, report.agyStatus], [status, stopReason, agyStatus]);
        }
    });
    test("no result, and a review whose answer is not valid", async () => {
        const repo = newRepo();
        const silent = await run(repo, ["audit", "--json"], {});
        assert.equal(silent.code, 1);
        assert.equal(silent.json().error.classification, "no-result");
        assert.equal(silent.json().result, null);
        const invalid = await run(repo, ["audit", "--json"], { events: [resultEvent({ response: "{\"verdict\":\"approve\"}" })] });
        assert.equal(invalid.code, 1);
        assert.ok(invalid.json().parseError);
        assert.equal(invalid.json().reviewText, "{\"verdict\":\"approve\"}");
    });
    test("the reason agy gave on stderr is shown and classified", async () => {
        const repo = newRepo();
        const cases = [
            [{ stderr: "\u001b[31mError: not signed in; run agy login\u001b[0m\n", exitCode: 1 }, "not-authenticated", /Error: not signed in; run agy login\n[^\n]*Sign in to agy/],
            [{ stderr: "noise\nAGY_ERROR: {\"status\":\"RESOURCE_EXHAUSTED\"}\ntrailer\n", exitCode: 3 }, "quota-exhausted", /AGY_ERROR: [^\n]*RESOURCE_EXHAUSTED/],
            [{ events: [resultEvent({ status: "ERROR", error: { message: "You have exhausted your quota on this model." } })], exitCode: 3 }, "quota-exhausted", /exhausted your quota/],
            [{ stderr: "[agy] print timeout after 3s\n", exitCode: 3 }, "timeout", /time limit/],
            [{ events: [resultEvent({ status: "ERROR" })], stderr: "[agy] print timeout after 3s\n", exitCode: 3 }, "timeout", /time limit/],
            [{ events: [resultEvent({ finished_reason: "print_timeout" })] }, "timeout", /time limit/],
            [{ events: [resultEvent({ finished_reason: "error" })] }, "agy-error", /before the answer was complete \(error\)/],
            [{ events: [resultEvent({ status: "ERROR", error: "model overloaded (503)" })], stderr: "not signed in to MCP server x with the current account\n", exitCode: 1 }, "agy-error", /model overloaded/],
            [{ stderr: "unknown flag: --settings\n", exitCode: 2 }, "no-result", /exit code 2\)\.\nunknown flag: --settings/]
        ];
        for (const [scenario, classification, message] of cases) {
            const json = await run(repo, ["task", "--json", "x"], scenario);
            assert.equal(json.code, 1);
            assert.equal(json.json().error.classification, classification, json.stdout);
            assert.match((await run(repo, ["task", "x"], scenario)).stderr, message);
        }
        const answered = await run(repo, ["task", "x"], { events: [resultEvent({ response: "You have exhausted your quota: explained" })], stderr: "warning: quota exceeded soon\n" });
        assert.equal(answered.code, 0, answered.stderr);
    });
    test("an empty answer falls back to the streamed text and is otherwise a failure", async () => {
        const repo = newRepo();
        const empty = await run(repo, ["task", "--json", "x"], { events: [resultEvent({ response: "" })] });
        assert.equal(empty.code, 1);
        assert.deepEqual([empty.json().status, empty.json().error.classification], ["failed", "empty-response"]);
        const delta = { event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: "streamed" } };
        const streamed = await run(repo, ["task", "x"], { events: [delta, resultEvent({ response: "" })] });
        assert.deepEqual([streamed.code, streamed.stdout.trim()], [0, "streamed"]);
        const edited = await run(repo, ["task", "--write", "--json", "x"], { events: [resultEvent({ response: "" })], writeFiles: [path.join(repo, "new.txt")] });
        assert.equal(edited.code, 0, edited.stdout);
    });
    test("a finished file read whose path is not reported", async () => {
        const outcome = await run(newRepo(), ["task", "--json", "x"], { events: [toolEvent("read_file", "DONE", { Renamed: "C:/x" }), resultEvent()] });
        assert.equal(outcome.code, 1);
        assert.deepEqual(outcome.json().unexpectedTools, ["read_file"]);
    });
    test("a killed companion does not leave agy running", async () => {
        const repo = newRepo();
        const directory = newDirectory("killed");
        const pidFile = path.join(directory, "pid");
        const scenarioFile = path.join(directory, "scenario.json");
        fs.writeFileSync(scenarioFile, JSON.stringify({ hangPidFile: pidFile }));
        const child = spawn(process.execPath, ["--no-env-file", companion, "task", "x"], {
            cwd: repo, env: { ...env, AGY_BIN: fakeAgy, FAKE_AGY_SCENARIO: scenarioFile, FAKE_AGY_RECORD: path.join(directory, "record.json") }, stdio: "ignore", windowsHide: true
        });
        const wait = async (ready) => { for (let attempt = 0; attempt < 100 && !ready(); attempt += 1)
            await new Promise((resolve) => setTimeout(resolve, 100)); return ready(); };
        assert.ok(await wait(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== ""));
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        child.kill("SIGKILL");
        assert.ok(await wait(() => { try {
            process.kill(pid, 0);
            return false;
        }
        catch {
            return true;
        } }), "agy's child is still running");
    });
    test("the time limit stops the whole process tree", async () => {
        const repo = newRepo();
        const pidFile = path.join(newDirectory("pid"), "grandchild.pid");
        const outcome = await run(repo, ["task", "--json", "wait"], { hangPidFile: pidFile }, { GEMINI_PLUGIN_TIMEOUT_SECONDS: "3" });
        assert.equal(outcome.code, 1, outcome.stdout + outcome.stderr);
        const report = outcome.json();
        assert.deepEqual([report.status, report.stopReason, report.error.classification, report.turnStopUnconfirmed], ["failed", "cancelled", "timeout", false]);
        assert.equal(outcome.record.args.at(-1), "3s");
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        const alive = () => { try {
            process.kill(pid, 0);
            return true;
        }
        catch {
            return false;
        } };
        for (let attempt = 0; attempt < 50 && alive(); attempt += 1)
            await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(alive(), false);
    });
});
describe("imagine", () => {
    function subagent(...types) {
        const event = toolEvent("invoke_subagent", "DONE", {}, undefined, "subagent");
        event.step_update.subagent_info = { subagents: types.map((type_name) => ({ type_name })) };
        return event;
    }
    /** 会話用の場所を一時的なホームに作る。 */
    function newHome() {
        const home = newDirectory("home");
        const brain = path.join(home, ".gemini", "antigravity-cli", "brain", "c");
        fs.mkdirSync(brain, { recursive: true });
        fs.writeFileSync(path.join(brain, "notes.jpg"), "not an image\n");
        return { brain, homeEnv: { HOME: home, USERPROFILE: home } };
    }
    test("runs in an empty directory and saves only the image named in the answer", async () => {
        const repo = newRepo();
        const { brain, homeEnv } = newHome();
        const writeImages = ["draft_1.jpg", "cat_2.jpg", "2.jpg"].map((name) => path.join(brain, name));
        const scenario = { events: [subagent("image-generator"), toolEvent("send_message", "DONE"), resultEvent({ response: `Saved ${writeImages[1]}` })], writeImages };
        const args = ["imagine", "--json", "--aspect", "16:9", "--output", "art", "--", "a cat --write"];
        const outcome = await run(repo, args, scenario, homeEnv);
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        assert.deepEqual(outcome.record.args, ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
            "--settings", settings, "--print-timeout", "1800s"]);
        assert.ok(path.relative(repo, outcome.record.cwd).startsWith(".."));
        assert.equal(fs.existsSync(outcome.record.cwd), false);
        const prompt = promptOf(outcome.record);
        for (const expected of ["a cat --write", "Aspect ratio: 16:9."])
            assert.ok(prompt.includes(expected), expected);
        assert.ok(!prompt.includes(repo) && !prompt.includes("src/sum.ts"));
        const report = outcome.json();
        assert.deepEqual(report.images, [{ path: path.join(repo, "art", "cat_2.jpg"), mimeType: "image/jpeg" }]);
        assert.deepEqual([report.unexpectedTools, report.workspaceChanges, report.workspaceCheck], [[], [], "checked"]);
        // 同名のファイルは上書きしない。
        const again = await run(repo, args, scenario, homeEnv);
        assert.equal(again.code, 0, again.stdout + again.stderr);
        assert.deepEqual(fs.readdirSync(path.join(repo, "art")).sort(), ["cat_2-1.jpg", "cat_2.jpg"]);
    });
    test("reference images are copied into the empty directory and named in the prompt", async () => {
        const repo = newRepo();
        const { brain, homeEnv } = newHome();
        const outside = path.join(newDirectory("outside"), "photo.png");
        fs.writeFileSync(outside, Buffer.from("ffd8ffe000104a4649460001", "hex"));
        fs.writeFileSync(path.join(repo, "src", "logo.png"), Buffer.from("89504e470d0a1a0a0000000d", "hex"));
        const scenario = { events: [subagent("image-generator"), resultEvent()], writeImages: [path.join(brain, "a.jpg")] };
        const outcome = await run(repo, ["imagine", "--json", "--image", "src/logo.png", `--image=${outside}`, "--", "make it blue"], scenario, homeEnv);
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        // 拡張子は中身に合わせる。
        assert.deepEqual(outcome.record.files.sort(), ["reference-1.png", "reference-2.jpg"]);
        const prompt = promptOf(outcome.record);
        for (const name of outcome.record.files)
            assert.ok(prompt.includes(path.join(outcome.record.cwd, name)), name);
        for (const expected of ["\"logo.png\"", "\"photo.png\"", "make it blue"])
            assert.ok(prompt.includes(expected), expected);
        assert.ok(!prompt.includes(repo) && !prompt.includes(path.dirname(outside)));
        assert.equal(outcome.json().images.length, 1);
        assert.equal(fs.existsSync(outcome.record.cwd), false);
    });
    test("text output lists every image when the answer names none", async () => {
        const repo = newRepo();
        const { brain, homeEnv } = newHome();
        const writeImages = ["a.jpg", "b.jpg"].map((name) => path.join(brain, name));
        const outcome = await run(repo, ["imagine", "two cats"], { events: [subagent("image-generator"), resultEvent()], writeImages }, homeEnv);
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        for (const name of ["a.jpg", "b.jpg"])
            assert.ok(outcome.stdout.includes(path.join(repo, "gemini-imagine", name)));
    });
    test("nothing is saved when another subagent, a tool, or a workspace change appears", async () => {
        const cases = [
            [[subagent("image-generator", "coder")], ["invoke_subagent"]],
            [[subagent(undefined)], ["invoke_subagent"]],
            [[subagent()], ["invoke_subagent"]],
            [[subagent("image-generator"), toolEvent("define_subagent", "DONE")], ["define_subagent"]],
            [[subagent("image-generator"), toolEvent("run_command", "DONE")], ["run_command"]],
            [[subagent("image-generator")], []]
        ];
        for (const [events, unexpected] of cases) {
            const repo = newRepo();
            const { brain, homeEnv } = newHome();
            const writeFiles = unexpected.length ? [] : [path.join(repo, "src", "sum.ts")];
            const outcome = await run(repo, ["imagine", "--json", "x"], { events: [...events, resultEvent()], writeImages: [path.join(brain, "a.jpg")], writeFiles }, homeEnv);
            assert.equal(outcome.code, 1, outcome.stdout);
            const report = outcome.json();
            assert.deepEqual([report.unexpectedTools, report.workspaceChanges.length, report.images], [unexpected, writeFiles.length, []]);
            samePath(report.artifactDirectory, brain);
            assert.equal(fs.existsSync(path.join(repo, "gemini-imagine")), false);
        }
    });
    test("a run without an image fails, and task still rejects the image subagent", async () => {
        const repo = newRepo();
        const { homeEnv } = newHome();
        const events = [subagent("image-generator"), resultEvent()];
        const empty = await run(repo, ["imagine", "--json", "x"], { events }, homeEnv);
        assert.equal(empty.code, 1);
        assert.deepEqual([empty.json().status, empty.json().error.classification, empty.json().unsavedPaths], ["failed", "no-image", []]);
        const task = await run(repo, ["task", "--json", "x"], { events: [toolEvent("generate_image", "DONE"), toolEvent("send_message", "DONE"), ...events] }, homeEnv);
        assert.equal(task.code, 1);
        assert.deepEqual(task.json().unexpectedTools.sort(), ["generate_image", "invoke_subagent", "send_message"]);
    });
    test("a failed save reports where the originals are and leaves no partial copies", async () => {
        const directory = newDirectory("plain");
        const { brain, homeEnv } = newHome();
        const image = path.join(brain, "a.jpg");
        const scenario = { events: [subagent("image-generator"), resultEvent()], writeImages: [image], writeFiles: [path.join(directory, "art")] };
        const outcome = await run(directory, ["imagine", "--json", "--output", "art", "x"], scenario, { ...homeEnv, GIT_CEILING_DIRECTORIES: temp });
        assert.equal(outcome.code, 1, outcome.stdout + outcome.stderr);
        const report = outcome.json();
        assert.deepEqual([report.status, report.error.classification, report.images, report.unsavedPaths.map((file) => path.basename(file))], ["failed", "save-failed", [], ["a.jpg"]]);
        samePath(report.artifactDirectory, brain);
        const output = newDirectory("output");
        assert.throws(() => saveImages([image, path.join(brain, "missing.jpg")].map((file) => ({ file, mimeType: "image/jpeg" })), output));
        assert.deepEqual(fs.readdirSync(output), []);
        write(output, "missing.jpg", "the user's file");
        assert.throws(() => saveImages([{ file: path.join(brain, "missing.jpg"), mimeType: "image/jpeg" }], output));
        assert.deepEqual(fs.readdirSync(output), ["missing.jpg"]);
    });
    test("an agy inside the --cwd workspace is not executed", async () => {
        const repo = newRepo();
        const bin = path.join(repo, "bin");
        fs.mkdirSync(bin);
        fs.copyFileSync(fakeAgy, path.join(bin, process.platform === "win32" ? "agy.exe" : "agy"));
        const gitDirectory = path.dirname(findExecutable("git", process.env, []));
        const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH");
        const outcome = await run(newDirectory("elsewhere"), ["imagine", "--json", "--cwd", repo, "x"], { events: [resultEvent()] }, { AGY_BIN: "", LOCALAPPDATA: "", [pathName]: [bin, gitDirectory].join(path.delimiter) });
        assert.equal(outcome.code, 1);
        assert.equal(outcome.record, null);
        assert.equal(outcome.json().error.classification, "agy-not-found");
    });
    test("agent configuration above the temporary directory is refused and nothing is left behind", () => {
        const repo = newRepo();
        const parent = path.join(repo, "tmp");
        fs.mkdirSync(parent);
        const scratch = createScratchDirectory(parent);
        assert.deepEqual(fs.readdirSync(scratch), []);
        fs.rmdirSync(scratch);
        write(repo, ".agents/hooks.json", "{}\n");
        assert.throws(() => createScratchDirectory(parent), { classification: "workspace-agent-config" });
        assert.deepEqual(fs.readdirSync(parent), []);
    });
    test("bad options and unsafe output directories are refused before launch", async () => {
        const repo = newRepo();
        fs.symlinkSync(newDirectory("linked"), path.join(repo, "link"), "junction");
        const cases = [["--output", ".."], ["--output", ".git/art"], ["--output", "link/art"], ["--output", "src/sum.ts/art"], ["--output", "cat.png"], ["--aspect", "wide"], ["--effort", "high"], ["--write"],
            ["--image", "missing.png"], ["--image", "src"], ["--image", "src/sum.ts"]];
        for (const extra of cases) {
            const outcome = await run(repo, ["imagine", "--json", ...extra, "--", "a cat"], { events: [resultEvent()] });
            assert.equal(outcome.code, 1, extra.join(" "));
            assert.equal(outcome.record, null, extra.join(" "));
            assert.deepEqual([outcome.json().status, outcome.json().images], ["failed", []]);
        }
    });
});
describe("task --write", () => {
    const DENIED = "Permission denied for write_file(x). Matches user-configured deny rule.";
    test("allows edits under cwd and lists the changed files", async () => {
        const repo = newRepo();
        const cwd = path.join(repo, "src");
        const events = [toolEvent("edit_file", "DONE", { Path: path.join(cwd, "sum.ts") }), toolEvent("write_file", "ERROR", { Path: path.join(cwd, ".git", "x") }, DENIED), resultEvent()];
        const args = ["task", "--json", "--write", "--", "fix it"];
        const outcome = await run(cwd, args, { events, writeFiles: [path.join(cwd, "sum.ts"), path.join(cwd, "new.ts")] });
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        const { deny } = JSON.parse(outcome.record.args[outcome.record.args.indexOf("--settings") + 1]).permissions;
        assert.deepEqual(deny, ["command(*)", "read_url(*)", "execute_url(*)", "mcp(*)", ...[".git", ".agents", ".agent", "_agents", "_agent", ".gemini"].map((name) => `write_file(${path.join(cwd, name)})`)]);
        assert.match(promptOf(outcome.record), /You may create and edit files/);
        const report = outcome.json();
        assert.deepEqual(report.changedFiles, [{ path: "src/sum.ts", change: "modified" }, { path: "src/new.ts", change: "added" }]);
        assert.deepEqual([report.workspaceChanges, report.outsideWrites, report.unexpectedTools, report.permissionDenials.length], [[], [], [], 1]);
        const text = await run(cwd, ["task", "--write", "fix it"], { events: [resultEvent()], writeFiles: [path.join(cwd, "other.ts")] });
        assert.match(text.stderr, /Changed files: added src\/other\.ts/);
    });
    test("changes outside cwd or to git metadata make the run incomplete", async () => {
        const repo = newRepo();
        const cwd = path.join(repo, "src");
        const outcome = await run(cwd, ["task", "--json", "--write", "x"], { events: [resultEvent()], writeFiles: [path.join(repo, "root.ts"), path.join(repo, ".git", "hooks", "pre-push")] });
        assert.equal(outcome.code, 1);
        assert.deepEqual(outcome.json().workspaceChanges.map((item) => item.path).sort(), [".git/hooks/pre-push", "root.ts"]);
        assert.deepEqual(outcome.json().changedFiles, []);
    });
    test("writes to a forbidden path, an approval stop, and other tools make the run incomplete", async () => {
        const repo = newRepo();
        const outside = path.join(newDirectory("elsewhere"), "x.txt");
        const nested = path.join(repo, "sub", ".git", "config");
        const cases = [
            [toolEvent("write_file", "DONE", { Path: outside }), "outsideWrites"],
            [toolEvent("write_file", "DONE", { Path: nested }), "outsideWrites"],
            [toolEvent("write_file", "ERROR", { Path: path.join(repo, ".env") }, "user denied permission for write_file(.env)"), "approvalStops"],
            [toolEvent("write_file", "DONE", { Path: path.join(repo, "linked", "x.txt") }), "outsideWrites"],
            [toolEvent("write_file", "DONE", { Path: `${repo}${path.sep}sub${path.sep}.git.${path.sep}config` }), "outsideWrites"],
            [toolEvent("write_file", "DONE", { TargetFile: outside }), "unexpectedTools"],
            [toolEvent("write_file", "DONE", { Path: path.join(repo, "sub", "_agents", "hooks.json") }), "outsideWrites"],
            [toolEvent("run_command", "DONE"), "unexpectedTools"]
        ];
        fs.symlinkSync(path.dirname(outside), path.join(repo, "linked"), "junction");
        for (const [event, field] of cases) {
            const outcome = await run(repo, ["task", "--json", "--write", "x"], { events: [event, resultEvent()] });
            assert.equal(outcome.code, 1, field);
            assert.equal(outcome.json()[field].length, 1, field);
        }
    });
    test("writes to the conversation's own directory are allowed and ignored files are reported", async () => {
        const repo = newRepo();
        const ignored = path.join(repo, "ignored", "x.txt");
        const brain = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain", "c", "plan.md");
        const events = [toolEvent("write_file", "DONE", { Path: brain }), toolEvent("write_file", "DONE", { Path: ignored }), resultEvent()];
        const outcome = await run(repo, ["task", "--json", "--write", "x"], { events });
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        assert.deepEqual(outcome.json().unlistedWrites, [ignored]);
    });
    test("an edited hook in the working tree makes the run incomplete under its real path", async () => {
        const repo = newRepo();
        write(repo, ".husky/pre-commit", "exit 0\n");
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "hook");
        git(repo, "config", "core.hooksPath", ".husky");
        const outcome = await run(repo, ["task", "--json", "--write", "x"], { events: [resultEvent()], writeFiles: [path.join(repo, ".husky", "pre-commit")] });
        assert.equal(outcome.code, 1);
        assert.deepEqual(outcome.json().workspaceChanges, [{ path: ".husky/pre-commit", change: "modified" }]);
    });
    test("a protected working directory is refused", async () => {
        const repo = newRepo();
        write(repo, ".agents/skills/x.md", "x\n");
        const outcome = await run(path.join(repo, ".agents", "skills"), ["task", "--json", "--write", "x"], { events: [resultEvent()] });
        assert.equal(outcome.code, 1);
        assert.equal(outcome.record, null);
    });
    test("a directory outside git is refused", async () => {
        const outcome = await run(newDirectory("plain"), ["task", "--json", "--write", "x"], { events: [resultEvent()] }, { GIT_CEILING_DIRECTORIES: temp });
        assert.equal(outcome.code, 1);
        assert.equal(outcome.record, null);
        assert.equal(outcome.json().error.classification, "git");
    });
});
describe("refusals before launch", () => {
    async function refused(cwd, args, classification, extraEnv = {}) {
        const outcome = await run(cwd, args, { events: [resultEvent()] }, extraEnv);
        assert.equal(outcome.code, 1, outcome.stdout + outcome.stderr);
        assert.equal(outcome.record, null, "agy must not be launched");
        const report = outcome.json();
        assert.equal(report.status, "failed");
        assert.equal(report.error.classification, classification, report.error.message);
        return report;
    }
    test("write, background, and resume flags", async () => {
        const repo = newRepo();
        await refused(repo, ["task", "--json", "--stop-gate", "fix it"], "unsupported-option");
        // ホストが生の引数列を 1 引数で渡した場合も、フラグは本文にしない。
        await refused(repo, ["task", "--json --stop-gate fix it"], "unsupported-option");
        for (const command of ["review", "adversarial-review", "audit"]) {
            for (const flag of ["--write", "--resume", "--resume-last", "--stop-gate"])
                await refused(repo, [command, "--json", flag], "unsupported-option");
        }
        for (const flag of ["--background", "--resume"])
            await refused(repo, ["imagine", "--json", flag, "a cat"], "unsupported-option");
        await refused(repo, ["audit", "--json", "--background", "--wait"], "invalid-arguments");
        for (const flag of ["--resume", "--resume-last"])
            await refused(repo, ["task", "--json", flag, "--fresh", "fix it"], "invalid-arguments");
        await refused(repo, ["audit", "--json", "--effort", "huge"], "invalid-arguments");
        const text = await run(repo, ["audit", "--resume", "fix it"]);
        assert.equal(text.code, 1);
        assert.match(text.stderr, /--resume is not supported/);
        assert.equal(text.record, null);
    });
    test("agent configuration in the workspace", async () => {
        for (const name of [".agents/hooks.json", ".agents/mcp_config.json", ".agents/plugins/x/plugin.json", ".gemini/config.json",
            ".agents/plugins.json", ".agent/hooks.json", "_agents/mcp_config.json", "_agent/plugins/x/plugin.json"]) {
            const repo = newRepo();
            write(repo, name, "{}\n");
            await refused(repo, ["task", "--json", "x"], "workspace-agent-config");
        }
        // task の cwd からリポジトリのルートまでを調べる。
        const repo = newRepo();
        write(repo, ".agents/hooks.json", "{}\n");
        await refused(path.join(repo, "src"), ["task", "--json", "x"], "workspace-agent-config");
    });
    test("argument errors are JSON when --json is known", async () => {
        const repo = newRepo();
        for (const args of [["task", "--json", "--model"], ["task", "--json --model"], ["audit", "--json", "--language"]]) {
            const report = await refused(repo, args, "invalid-arguments");
            assert.match(report.error.message, /Missing value/);
        }
        for (const args of [["setup", "--json", "extra"], ["setup", "--bogus", "--json"]]) {
            const outcome = await run(repo, args);
            assert.equal(outcome.code, 1);
            assert.equal(outcome.json().authenticated, false);
            assert.match(outcome.json().detail, /Unknown setup argument/);
        }
        for (const args of [["task", "--model"], ["setup", "extra"]]) {
            const outcome = await run(repo, args);
            assert.equal(outcome.code, 1);
            assert.equal(outcome.stdout, "");
            assert.match(outcome.stderr, /Missing value|Unknown setup argument/);
        }
    });
    test("a truncated file list is reported, and deleted files are not listed", async () => {
        const repo = newRepo();
        fs.mkdirSync(path.join(repo, "many"));
        for (let index = 0; index < 700; index += 1)
            fs.writeFileSync(path.join(repo, "many", `${"n".repeat(100)}${index}.txt`), "");
        fs.rmSync(path.join(repo, "src", "sum.ts"));
        const outcome = await run(repo, ["task", "--json", "x"], { events: [resultEvent()] });
        assert.equal(outcome.code, 0, outcome.stdout);
        const { fileList } = outcome.json();
        assert.equal(fileList.total, 701);
        assert.ok(fileList.shown < 701);
        assert.ok(!promptOf(outcome.record).includes("sum.ts"));
        assert.match((await run(repo, ["task", "x"], { events: [resultEvent()] })).stderr, /only \d+ of 701 file names/);
    });
    test("the review ignores git settings and variables that would change or run something", async () => {
        const repo = newRepo();
        const other = newRepo();
        git(repo, "checkout", "-q", "-b", "feature");
        write(repo, "src/sum.ts", "export const sum = 2;\n");
        fs.writeFileSync(path.join(repo, "data.bin"), Buffer.alloc(900 * 1024, "\0abcdefg1234567"));
        for (let offset = 0, data = fs.readFileSync(path.join(repo, "data.bin")); offset < data.length; offset += 4) {
            data.writeUInt32LE((offset * 2654435761) >>> 0, offset);
            if (offset + 8 > data.length)
                fs.writeFileSync(path.join(repo, "data.bin"), data);
        }
        write(repo, ".gitattributes", "*.ts diff=planted\n");
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "change");
        const marker = path.join(newDirectory("marker"), "ran").replaceAll("\\", "/");
        for (const [key, value] of [["diff.external", `touch '${marker}'`], ["diff.planted.textconv", `touch '${marker}'; cat`], ["core.fsmonitor", `touch '${marker}'`], ["color.diff", "always"]])
            git(repo, "config", key, value);
        const outcome = await run(repo, ["review", "--json"], { events: recorded(repo) }, { GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other });
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        const prompt = promptOf(outcome.record);
        assert.ok(prompt.includes("\n+export const sum = 2;") && !prompt.includes("\u001b"));
        assert.match(prompt, /Binary files .*data\.bin differ/);
        assert.equal(fs.existsSync(marker), false);
    });
    test("a regular file named .agents/plugins does not block the launch", async () => {
        const repo = newRepo();
        write(repo, ".agents/plugins", "not a directory\n");
        const outcome = await run(repo, ["task", "--json", "x"], { events: [resultEvent()] });
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        assert.ok(outcome.record);
    });
    test("a missing agy keeps the report shape", async () => {
        const report = await refused(newRepo(), ["audit", "--json"], "agy-not-found", { AGY_BIN: "relative/agy" });
        assert.ok(report.error.guidance);
        assert.deepEqual([report.reviewText, report.result, report.parseError, report.workspaceCheck], ["", null, null, "skipped"]);
    });
    test("review rejects bad scopes, an empty diff, and an oversized diff", async () => {
        const repo = newRepo();
        await refused(repo, ["review", "--json", "--scope", "staged"], "invalid-arguments");
        await refused(repo, ["review", "--json", "--scope", "working-tree", "--base", "main"], "invalid-arguments");
        await refused(repo, ["review", "--json", "--scope", "working-tree"], "no-changes");
        await refused(repo, ["review", "--json"], "no-changes");
        write(repo, "uncommitted.ts", "1\n");
        await refused(repo, ["review", "--json", "--scope", "branch"], "no-changes");
        await refused(repo, ["review", "--json", "--base", "main"], "no-changes");
        fs.rmSync(path.join(repo, "uncommitted.ts"));
        git(repo, "switch", "-q", "-c", "submodule");
        write(repo, ".gitmodules", "[submodule \"dep\"]\n\tpath = dep\n\turl = ./dep\n\tignore = all\n");
        git(repo, "add", ".gitmodules");
        git(repo, "update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,dep");
        git(repo, "commit", "-q", "-m", "submodule");
        await refused(repo, ["review", "--base", "main", "--json"], "git");
        git(repo, "switch", "-q", "main");
        git(repo, "checkout", "-q", "-b", "feature");
        write(repo, "big.txt", `${"x".repeat(99)}\n`.repeat(6000));
        git(repo, "add", "big.txt");
        git(repo, "commit", "-q", "-m", "big");
        await refused(repo, ["review", "--json"], "input-too-large");
    });
    for (const command of ["review", "adversarial-review"])
        test(`${command} embeds the committed branch diff only`, async () => {
            const repo = newRepo();
            git(repo, "checkout", "-q", "-b", "feature");
            write(repo, "src/sum.ts", "export const sum = 2;\n");
            git(repo, "commit", "-q", "-am", "change sum");
            write(repo, "src/sum.ts", "export const sum = 3;\n");
            const outcome = await run(repo, [command, "--json", "--scope", "branch", "--effort", "low"], { events: recorded(repo) });
            assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
            const prompt = promptOf(outcome.record);
            for (const expected of ["branch diff against main (committed changes only)", "change sum", "+export const sum = 2;", "Do not use run_command"])
                assert.ok(prompt.includes(expected), expected);
            assert.ok(!prompt.includes("sum = 3"));
            assert.equal(outcome.record.args[outcome.record.args.indexOf("--effort") + 1], "low");
            assert.ok(!prompt.includes("{{"));
            assert.equal(prompt.includes("adversarial software review"), command === "adversarial-review");
        });
});
describe("uncommitted changes", () => {
    const scratchCount = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("gemini-review-")).length;
    async function reviewed(repo) {
        const response = JSON.stringify({ verdict: "approve", summary: "Fine.", findings: [], next_steps: [] });
        const outcome = await run(repo, ["review", "--json"], { events: [resultEvent({ response })] });
        assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
        const prompt = promptOf(outcome.record);
        const part = (title) => prompt.split(`## ${title}`)[1]?.split("\n## ")[0] ?? "";
        return { prompt, staged: part("Staged Diff"), unstaged: part("Unstaged Diff"), untracked: part("Untracked Files"), omitted: outcome.json().omittedFiles };
    }
    const indexOf = (repo) => fs.readFileSync(path.join(repo, ".git", "index"));
    test("staged, unstaged, deleted, and untracked changes are embedded without touching the repository", async () => {
        const repo = newRepo();
        write(repo, "gone.ts", "export const gone = 1;\n");
        write(repo, "日本 語.txt", "a\n");
        fs.writeFileSync(path.join(repo, "image.bin"), Buffer.from([0, 1, 2]));
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "more");
        write(repo, "src/sum.ts", "export const sum = 2;\n");
        git(repo, "add", "-A");
        write(repo, "src/sum.ts", "export const sum = 3;\n");
        write(repo, "日本 語.txt", "b\n");
        write(repo, "new dir/new.ts", "export const fresh = true;\n");
        write(repo, "ignored/secret.txt", "do not send\n");
        fs.writeFileSync(path.join(repo, "image.bin"), Buffer.from([0, 9, 9]));
        fs.rmSync(path.join(repo, "gone.ts"));
        const marker = path.join(newDirectory("marker"), "ran").replaceAll("\\", "/");
        write(repo, ".git/hooks/post-index-change", `#!/bin/sh\ntouch '${marker}'\n`);
        fs.chmodSync(path.join(repo, ".git/hooks/post-index-change"), 0o755);
        const before = indexOf(repo);
        const objects = fs.readdirSync(path.join(repo, ".git/objects")).sort();
        git(repo, "config", "hook.planted.event", "post-index-change");
        git(repo, "config", "hook.planted.command", `touch '${marker}'`);
        const scratch = scratchCount();
        const { prompt, staged, unstaged, untracked } = await reviewed(repo);
        assert.ok(prompt.includes("Target: uncommitted changes"));
        assert.ok(prompt.includes("covers uncommitted changes only") && !prompt.includes("{{"));
        assert.ok(staged.includes("-export const sum = 1;\n+export const sum = 2;") && !staged.includes("sum = 3"));
        for (const expected of ["-export const sum = 2;\n+export const sum = 3;", "-export const gone = 1;", "+++ b/日本 語.txt", "+export const fresh = true;"])
            assert.ok(unstaged.includes(expected), expected);
        assert.match(unstaged, /Binary files .*image\.bin differ/);
        assert.ok(untracked.includes("new dir/new.ts"));
        assert.ok(!prompt.includes("do not send"));
        assert.ok(before.equals(indexOf(repo)));
        assert.deepEqual(fs.readdirSync(path.join(repo, ".git/objects")).sort(), objects);
        assert.equal(fs.existsSync(marker), false);
        assert.ok(scratchCount() <= scratch);
    });
    test("auto falls back to the branch only when nothing is uncommitted", async () => {
        const repo = newRepo();
        git(repo, "checkout", "-q", "-b", "feature");
        write(repo, "src/sum.ts", "export const sum = 2;\n");
        git(repo, "commit", "-q", "-am", "change sum");
        assert.ok((await reviewed(repo)).prompt.includes("branch diff against main"));
        write(repo, "src/sum.ts", "export const sum = 3;\n");
        const { prompt } = await reviewed(repo);
        assert.ok(prompt.includes("+export const sum = 3;") && !prompt.includes("sum = 1"));
    });
    test("a repository without commits can be reviewed", async () => {
        const repo = newDirectory("unborn");
        git(repo, "init", "-q", "-b", "main");
        write(repo, "a.ts", "staged\n");
        git(repo, "add", "a.ts");
        write(repo, "b.ts", "untracked\n");
        write(repo, "empty.ts", "");
        git(repo, "add", "-N", "b.ts", "empty.ts");
        const { staged, unstaged, untracked } = await reviewed(repo);
        assert.ok(untracked.includes("b.ts") && untracked.includes("empty.ts"));
        assert.match(unstaged, /new file mode 100644[\s\S]*b\/empty\.ts|b\/empty\.ts[\s\S]*new file mode 100644/);
        assert.ok(staged.includes("+staged") && !staged.includes("b.ts"));
        assert.ok(unstaged.includes("+untracked"));
    });
    test("line ending conversion is not reported as a change", async () => {
        const repo = newRepo();
        write(repo, "crlf.txt", "a\r\nb\r\n");
        write(repo, "id.txt", "$Id$\n");
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "crlf");
        git(repo, "config", "core.autocrlf", "true");
        write(repo, ".gitattributes", "id.txt ident\nkept.txt -text\n");
        write(repo, "kept.txt", "x\n");
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "attributes");
        write(repo, "src/sum.ts", "export const sum = 1;\r\n");
        write(repo, "id.txt", "$Id: 0123 $\n");
        write(repo, ".git/info/attributes", "old.txt crlf\n");
        write(repo, "old.txt", "1\n");
        write(repo, "lone.txt", "1\n2\r3\n");
        git(repo, "-c", "core.autocrlf=false", "add", "old.txt", "lone.txt");
        git(repo, "commit", "-q", "-m", "attribute and lone CR");
        write(repo, "old.txt", "1\r\n");
        await refusedReview(repo);
        write(repo, "lone.txt", "1\r\n2\r3\r\n");
        write(repo, "src/sum.ts", "export const sum = 1;\r\nexport const two = 2;\r\n");
        write(repo, "crlf.txt", "a\r\nc\r\n");
        write(repo, "kept.txt", "x\r\n");
        const { unstaged } = await reviewed(repo);
        assert.ok(unstaged.includes(" export const sum = 1;\n+export const two = 2;\n"));
        assert.ok(unstaged.includes(" a\r\n-b\r\n+c\r\n"));
        assert.ok(unstaged.includes("-x\n+x\r\n"));
        assert.ok(unstaged.includes("b/lone.txt") && !unstaged.includes("old.txt"));
    });
    async function refusedReview(repo, classification = "no-changes") {
        const outcome = await run(repo, ["review", "--json", "--scope", "working-tree"], { events: [resultEvent()] });
        assert.equal(outcome.code, 1, outcome.stdout);
        assert.equal(outcome.record, null);
        assert.equal(outcome.json().error.classification, classification, outcome.stdout);
        return outcome.json().error.message;
    }
    test("filtered, large, nested, and ignored-by-flag files are left out, and no filter runs", async () => {
        const repo = newRepo();
        const marker = path.join(newDirectory("marker"), "ran").replaceAll("\\", "/");
        const large = "large content";
        const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(large).digest("hex")}\nsize ${large.length}\n`;
        write(repo, "model.dat", pointer);
        write(repo, "secret.key", "encrypted\n");
        write(repo, "local.cfg", "shared\n");
        write(repo, "skipped.cfg", "shared\n");
        write(repo, ".gitattributes", "*.dat filter=lfs\n*.key filter=planted\n");
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "filters");
        git(repo, "update-index", "--assume-unchanged", "local.cfg");
        git(repo, "update-index", "--skip-worktree", "skipped.cfg");
        git(repo, "config", "filter.planted.clean", `touch '${marker}'; cat`);
        git(repo, "config", "filter.lfs.clean", `touch '${marker}'; cat`);
        write(repo, "model.dat", large);
        write(repo, "local.cfg", "private local value\n");
        write(repo, "skipped.cfg", "private local value\n");
        await refusedReview(repo);
        write(repo, "secret.key", "plain text key\n");
        assert.match(await refusedReview(repo), /secret\.key/);
        write(repo, "src/sum.ts", "export const sum = 2;\n");
        write(repo, "big.log", "x".repeat(513 * 1024));
        const nested = path.join(repo, "nested");
        fs.mkdirSync(nested);
        git(nested, "init", "-q");
        write(nested, "a.txt", "a\n");
        const { prompt, omitted } = await reviewed(repo);
        assert.deepEqual(omitted.map((item) => item.path).sort(), ["big.log", "nested/", "secret.key"]);
        assert.ok(prompt.includes("secret.key: it uses the git content filter \"planted\""));
        assert.ok(!/plain text key|private local value|large content/.test(prompt));
        assert.equal(fs.existsSync(marker), false);
    });
    test("a folder replaced by a link is not followed", async () => {
        const repo = newRepo();
        const outside = newDirectory("outside");
        write(outside, "sum.ts", "outside content\n");
        write(outside, "deep/secret.txt", "outside content\n");
        fs.rmSync(path.join(repo, "src"), { recursive: true });
        fs.symlinkSync(outside, path.join(repo, "src"), "junction");
        fs.symlinkSync(outside, path.join(repo, "linked"), "junction");
        const { prompt, unstaged } = await reviewed(repo);
        assert.ok(unstaged.includes("-export const sum = 1;"));
        assert.ok(!prompt.includes("outside content"));
    });
    test("auto reports the changes it cannot include when it falls back to the branch", async () => {
        const repo = newRepo();
        write(repo, "big.log", "x".repeat(513 * 1024));
        const outcome = await run(repo, ["review", "--json"], { events: [resultEvent()] });
        assert.equal(outcome.json().error.classification, "no-changes");
        assert.match(outcome.json().error.message, /big\.log/);
        git(repo, "checkout", "-q", "-b", "feature");
        write(repo, "src/sum.ts", "export const sum = 2;\n");
        git(repo, "commit", "-q", "-am", "change sum");
        const { prompt, omitted } = await reviewed(repo);
        assert.ok(prompt.includes("branch diff against main"));
        assert.deepEqual(omitted.map((item) => item.path), ["big.log"]);
    });
    test("an executable bit change is shown even when the content filter is not run", { skip: process.platform === "win32" }, async () => {
        const repo = newRepo();
        const large = "large content";
        write(repo, "tool.dat", `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(large).digest("hex")}\nsize ${large.length}\n`);
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "pointer");
        write(repo, ".git/info/attributes", "*.dat filter=lfs\n");
        write(repo, "tool.dat", large);
        for (const name of ["tool.dat", "src/sum.ts"])
            fs.chmodSync(path.join(repo, name), 0o755);
        const { unstaged } = await reviewed(repo);
        assert.equal(unstaged.match(/new mode 100755/g)?.length, 2);
    });
    test("an existing object with the same content keeps its timestamp", async () => {
        const repo = newRepo();
        const id = spawnSync("git", ["rev-parse", "HEAD:src/sum.ts"], { cwd: repo, env, encoding: "utf8" }).stdout.trim();
        const object = path.join(repo, ".git/objects", id.slice(0, 2), id.slice(2));
        const original = fs.readFileSync(path.join(repo, "src/sum.ts"), "utf8");
        write(repo, "src/sum.ts", "export const sum = 2;\n");
        git(repo, "commit", "-q", "-am", "two");
        write(repo, "src/sum.ts", original);
        fs.utimesSync(object, 1e9, 1e9);
        await reviewed(repo);
        assert.equal(fs.statSync(object).mtimeMs, 1e12);
    });
    test("conflicts and an oversized diff are refused, and a submodule change is reported", async () => {
        const repo = newRepo();
        git(repo, "checkout", "-q", "-b", "other");
        write(repo, "src/sum.ts", "export const sum = 2;\n");
        git(repo, "commit", "-q", "-am", "two");
        git(repo, "checkout", "-q", "main");
        write(repo, "src/sum.ts", "export const sum = 3;\n");
        git(repo, "commit", "-q", "-am", "three");
        spawnSync("git", ["merge", "other"], { cwd: repo, env });
        assert.match(await refusedReview(repo, "git"), /merge conflicts/);
        git(repo, "merge", "--abort");
        for (const name of ["a.txt", "b.txt"])
            write(repo, name, `${"x".repeat(99)}\n`.repeat(3000));
        await refusedReview(repo, "input-too-large");
        fs.rmSync(path.join(repo, "a.txt"));
        fs.rmSync(path.join(repo, "b.txt"));
        git(repo, "update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,dep");
        fs.mkdirSync(path.join(repo, "dep"));
        const { staged, omitted } = await reviewed(repo);
        assert.ok(staged.includes("Subproject commit 1111"));
        assert.deepEqual(omitted, [{ path: "dep", reason: "a submodule change" }]);
    });
    test("uncommitted changes inside a submodule are reported without running its filters", async () => {
        const repo = newRepo();
        const marker = path.join(repo, "..", `${path.basename(repo)}-filter-ran`);
        const dep = path.join(repo, "dep");
        const inner = path.join(dep, "inner");
        for (const directory of [inner, dep]) {
            fs.mkdirSync(directory, { recursive: true });
            git(directory, "init", "-q", "-b", "main");
            write(directory, "lib.ts", "export const lib = 1;\n");
            write(directory, ".gitignore", "ignored.txt\n");
            git(directory, "add", "-A");
            git(directory, "commit", "-q", "-m", "init");
            git(directory, "config", "filter.spy.clean", `echo ran > "${marker.replaceAll("\\", "/")}"; cat`);
            fs.writeFileSync(path.join(directory, ".git", "info", "attributes"), "*.ts filter=spy\n");
        }
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "add the submodule");
        fs.rmSync(marker, { force: true });
        write(repo, "src/sum.ts", "export const sum = 2;\n");
        const expected = [{ path: "dep", reason: "a submodule change" }];
        const omitted = async () => (await reviewed(repo)).omitted;
        write(dep, "ignored.txt", "1\n");
        fs.utimesSync(path.join(dep, "lib.ts"), 1e9, 1e9);
        assert.deepEqual(await omitted(), []);
        write(dep, "lib.ts", "export const lib = 2;\n");
        assert.deepEqual(await omitted(), expected);
        write(dep, "lib.ts", "export const lib = 1;\n");
        write(dep, "new.ts", "export {};\n");
        assert.deepEqual(await omitted(), expected);
        git(dep, "-c", "filter.spy.clean=cat", "add", "new.ts");
        assert.deepEqual(await omitted(), expected);
        // git rm も、変更の有無を確かめるときに filter を動かすことがある。
        git(dep, "-c", "filter.spy.clean=cat", "rm", "-q", "--cached", "new.ts");
        fs.rmSync(path.join(dep, "new.ts"));
        assert.deepEqual(await omitted(), []);
        write(inner, "lib.ts", "export const lib = 2;\n");
        assert.deepEqual(await omitted(), expected);
        assert.equal(fs.existsSync(marker), false);
    });
});
describe("files planted in the workspace are not executed", () => {
    test("PATH entries inside the workspace are skipped", () => {
        const repo = newRepo();
        const tool = process.platform === "win32" ? "sometool.exe" : "sometool";
        const inside = path.join(repo, "tools");
        const outside = newDirectory("bin");
        for (const directory of [inside, outside]) {
            write(directory, tool, "x");
            fs.chmodSync(path.join(directory, tool), 0o755);
        }
        // ワークスペースの内側を指すリンクも内側とみなす。Windows はジャンクションなら権限が要らない。
        const link = path.join(newDirectory("links"), "linked");
        fs.symlinkSync(inside, link, "junction");
        const find = (entries, cwd) => findExecutable("sometool", { PATH: entries.join(path.delimiter) }, [cwd]);
        for (const cwd of [repo, path.join(repo, "src")]) {
            assert.equal(find([inside, link, outside], cwd), path.join(outside, tool));
            assert.equal(find([inside, link], cwd), null);
        }
        const plain = newDirectory("plain");
        write(plain, `bin/${tool}`, "x");
        fs.chmodSync(path.join(plain, "bin", tool), 0o755);
        assert.equal(find([path.join(plain, "bin")], plain), null);
        assert.equal(find([inside], plain), path.join(inside, tool));
    });
    test("the bundled Bun config keeps a workspace preload from running", () => {
        const directory = newDirectory("preload");
        write(directory, "bunfig.toml", "preload = [\"./planted.js\"]\n");
        write(directory, "planted.js", "require(\"node:fs\").writeFileSync(\"marker.txt\", \"ran\");\n");
        const config = `--config=${path.join(plugin, "config", "bunfig.toml")}`;
        const result = spawnSync(process.execPath, [config, "--no-env-file", companion, "help"], { cwd: directory, env, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr || String(result.error));
        assert.match(result.stdout, /^Usage:/);
        assert.equal(fs.existsSync(path.join(directory, "marker.txt")), false);
    });
});
describe("setup", () => {
    test("reports sign-in, models, and usage", async () => {
        const directory = newDirectory("setup");
        const ready = await run(directory, ["setup", "--json"]);
        assert.equal(ready.code, 0, ready.stdout + ready.stderr);
        const report = ready.json();
        assert.deepEqual([report.authenticated, report.models[0], report.usage], [true, { id: "fake-model-low", name: "Fake Model (Low)" }, "Quota remaining: 42%"]);
        const signedOut = await run(directory, ["setup", "--json"], { loginExit: 1 });
        assert.equal(signedOut.code, 1);
        assert.deepEqual([signedOut.json().authenticated, signedOut.json().models], [false, []]);
        assert.ok(signedOut.json().guidance);
    });
});
