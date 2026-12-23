// fake agy と一時リポジトリで companion を丸ごと実行する。実物の agy は呼ばない。
import assert from "node:assert/strict";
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
    env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
    delete env.GEMINI_PLUGIN_TIMEOUT_SECONDS;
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
    for (const command of ["setup", "review", "adversarial-review", "audit", "task", "imagine"]) {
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
        assert.deepEqual(Object.keys(report).sort(), ["agyStatus", "approvalStops", "changedFiles", "error", "finalMessage", "model", "outsideReads", "outsideWrites", "permissionDenials", "sessionId",
            "status", "stderr", "stopReason", "turnStopUnconfirmed", "unexpectedTools", "unlistedWrites", "usage", "workspaceChanges", "workspaceCheck"]);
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
        assert.equal(empty.json().error.classification, "no-image");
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
        assert.deepEqual([report.error.classification, report.images], ["save-failed", []]);
        samePath(report.artifactDirectory, brain);
        const output = newDirectory("output");
        assert.throws(() => saveImages([image, path.join(brain, "missing.jpg")].map((file) => ({ file, mimeType: "image/jpeg" })), output));
        assert.deepEqual(fs.readdirSync(output), []);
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
        assert.deepEqual(deny, ["command(*)", "read_url(*)", "execute_url(*)", "mcp(*)", ...[".git", ".agents", ".gemini"].map((name) => `write_file(${path.join(cwd, name)})`)]);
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
        for (const flag of ["--background", "--resume", "--resume-last", "--stop-gate"]) {
            await refused(repo, ["task", "--json", flag, "fix it"], "unsupported-option");
        }
        // ホストが生の引数列を 1 引数で渡した場合も、フラグは本文にしない。
        await refused(repo, ["task", "--json --resume fix it"], "unsupported-option");
        for (const command of ["review", "adversarial-review", "audit"])
            await refused(repo, [command, "--json", "--write"], "unsupported-option");
        await refused(repo, ["audit", "--json", "--effort", "high"], "unsupported-option");
        const text = await run(repo, ["task", "--resume", "fix it"]);
        assert.equal(text.code, 1);
        assert.match(text.stderr, /--resume is not supported/);
        assert.equal(text.record, null);
    });
    test("agent configuration in the workspace", async () => {
        for (const name of [".agents/hooks.json", ".agents/mcp_config.json", ".agents/plugins/x/plugin.json", ".gemini/config.json"]) {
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
    test("review rejects the working tree scope, an empty diff, and an oversized diff", async () => {
        const repo = newRepo();
        await refused(repo, ["review", "--json", "--scope", "working-tree"], "unsupported-option");
        write(repo, "uncommitted.ts", "1\n");
        await refused(repo, ["review", "--json"], "no-changes");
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
            const outcome = await run(repo, [command, "--json"], { events: recorded(repo) });
            assert.equal(outcome.code, 0, outcome.stdout + outcome.stderr);
            const prompt = promptOf(outcome.record);
            for (const expected of ["branch diff against main (committed changes only)", "change sum", "+export const sum = 2;", "Do not use run_command"])
                assert.ok(prompt.includes(expected), expected);
            assert.ok(!prompt.includes("sum = 3"));
            assert.ok(!prompt.includes("{{"));
            assert.equal(prompt.includes("adversarial software review"), command === "adversarial-review");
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
