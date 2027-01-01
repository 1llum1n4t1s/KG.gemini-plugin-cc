// ジョブの記録・背景実行・再開・会話の引き継ぎ・hook を fake agy で動かす。実物の agy は呼ばない。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { currentProcess, findLeftovers, findOrphans, inspectProcess, isAlive, psText, spawnedProcess, stopRecordedProcess } from "../plugins/gemini/scripts/lib/processes.mjs";
import { traced } from "../plugins/gemini/scripts/lib/jobs.mjs";
import { createJob, dropRequest, listJobs, ownRecords, readResult, removeJob, resolveWorkspace, stateDirectory, updateJob, writeResult } from "../plugins/gemini/scripts/lib/state.mjs";
import { fitConversation } from "../plugins/gemini/scripts/lib/transfer.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.resolve(here, "..", "plugins", "gemini");
const companion = path.join(plugin, "scripts", "gemini-companion.mjs");
const readOnlySettings = path.join(plugin, "config", "read-only-settings.json");
const INHERITED = ["GEMINI_PLUGIN_TIMEOUT_SECONDS", "GEMINI_COMPANION_SESSION_ID", "GEMINI_COMPANION_TRANSCRIPT_PATH", "GEMINI_COMPANION_STOP_GATE", "CLAUDE_PLUGIN_DATA", "CLAUDE_ENV_FILE", "CLAUDE_PROJECT_DIR"];
let temp = "";
let data = "";
let home = "";
let serial = 0;
let env = {};
let previousData;
const sleepers = [];
const survivors = [];
before(() => {
    temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gemini-jobs-test-")));
    data = path.join(temp, "data");
    home = path.join(temp, "home");
    fs.mkdirSync(path.join(home, ".claude", "projects", "demo"), { recursive: true });
    const gitConfig = path.join(temp, "gitconfig");
    fs.writeFileSync(gitConfig, "[user]\n\tname = test\n\temail = test@example.invalid\n[core]\n\tautocrlf = false\n");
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
    env = { ...process.env };
    for (const name of INHERITED)
        delete env[name];
    Object.assign(env, { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", AGY_BIN: agy, HOME: home, USERPROFILE: home, GEMINI_PLUGIN_LANGUAGE: "en", GEMINI_COMPANION_DATA: data });
    // 記録を直接読み書きする関数も、同じ場所を使う。
    previousData = process.env.GEMINI_COMPANION_DATA;
    process.env.GEMINI_COMPANION_DATA = data;
});
after(async () => {
    if (previousData === undefined)
        delete process.env.GEMINI_COMPANION_DATA;
    else
        process.env.GEMINI_COMPANION_DATA = previousData;
    for (const sleeper of sleepers)
        sleeper.kill("SIGKILL");
    for (const pid of survivors) {
        try {
            process.kill(pid, "SIGKILL");
        }
        catch { /* テストの中で止めた。 */ }
    }
    await until(() => {
        try {
            fs.rmSync(temp, { recursive: true, force: true });
            return true;
        }
        catch {
            return false;
        }
    });
});
async function until(read) {
    for (let attempt = 0; attempt < 300; attempt += 1) {
        const value = read();
        if (value)
            return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("condition not met in time");
}
function newDirectory(name) {
    const directory = path.join(temp, `${name}-${serial += 1}`);
    fs.mkdirSync(directory);
    return directory;
}
function newRepo() {
    const repo = newDirectory("repo");
    fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "init"]]) {
        const result = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
    }
    return repo;
}
/** テストが自分で起動した、ジョブとは無関係なプロセス。 */
function sleeper() {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
    sleepers.push(child);
    return child;
}
async function runScript(script, cwd, args, options = {}) {
    const directory = newDirectory("run");
    const recordFile = path.join(directory, "record.json");
    const scenarioFile = path.join(directory, "scenario.json");
    fs.writeFileSync(scenarioFile, JSON.stringify(options.scenario ?? {}));
    const child = spawn(process.execPath, ["--no-env-file", script, ...args], {
        cwd, env: { ...env, FAKE_AGY_SCENARIO: scenarioFile, FAKE_AGY_RECORD: recordFile, ...options.env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true
    });
    child.stdin.end(options.input ?? "");
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { code, stdout, stderr, json: () => JSON.parse(stdout), record: () => fs.existsSync(recordFile) ? JSON.parse(fs.readFileSync(recordFile, "utf8")) : null };
}
const run = (cwd, args, options) => runScript(companion, cwd, args, options);
const answer = (id, fields = {}) => ({ events: [{ event: "result", result: { conversation_id: id, status: "SUCCESS", response: "done", ...fields } }] });
const promptOf = (record) => JSON.parse(record.stdin).message.content;
const jobsOf = (repo) => listJobs(resolveWorkspace(repo));
const jobsDirectory = (repo) => path.join(stateDirectory(resolveWorkspace(repo)), "jobs");
const conversationOf = (record) => record.args.includes("--conversation") ? record.args[record.args.indexOf("--conversation") + 1] : undefined;
async function failed(repo, args, classification, options = {}) {
    const outcome = await run(repo, args, options);
    assert.equal(outcome.code, 1, outcome.stdout + outcome.stderr);
    const report = outcome.json();
    assert.equal(report.error.classification, classification, report.error.message);
    return { ...outcome, report };
}
/** 背景で始め、agy が動き出すまで待つ。 */
async function startHanging(repo, args = ["task", "--background", "--json", "inspect"], extraEnv = {}) {
    const pidFile = path.join(newDirectory("hang"), "pid");
    const started = await run(repo, args, { scenario: { hangPidFile: pidFile }, env: extraEnv });
    assert.equal(started.code, 0, started.stdout + started.stderr);
    const id = started.json().jobId;
    const grandchild = await until(() => fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : 0);
    const job = await until(() => jobsOf(repo).find((item) => item.id === id && item.agy));
    return { id, grandchild, job };
}
function newJob(repo, patch) {
    const workspace = resolveWorkspace(repo);
    const job = createJob(workspace, { kind: "task", background: true, write: false, summary: "hand-made", conversationId: null, worker: null });
    return updateJob(workspace, job.id, () => patch);
}
describe("background jobs", () => {
    test("a background task runs once like a foreground one and stores its result", async () => {
        const repo = newRepo();
        const conversation = randomUUID();
        const started = await run(repo, ["task", "--background", "--model", "fake-model-high", "--", "look at  a.ts"], { scenario: answer(conversation, { response: "found nothing" }) });
        assert.equal(started.code, 0, started.stderr);
        const id = /as (task-[0-9a-z]+-[0-9a-f]{6})\./.exec(started.stdout)?.[1];
        assert.ok(id, started.stdout);
        const status = await run(repo, ["status", id, "--wait", "--json"]);
        assert.equal(status.json().waitTimedOut, false);
        assert.equal(status.json().job.status, "completed", status.stdout);
        assert.equal(status.json().job.conversationId, conversation);
        const record = await until(started.record);
        assert.deepEqual(record.args, ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
            "--settings", readOnlySettings, "--model", "fake-model-high", "--print-timeout", "1800s"]);
        assert.ok(promptOf(record).startsWith("look at  a.ts\n"));
        const result = await run(repo, ["result", id]);
        assert.equal(result.code, 0);
        assert.match(result.stdout, /^# Gemini Task\n[\s\S]*Status: completed\n\nfound nothing\n/);
        assert.ok(result.stdout.includes(`agy --conversation ${conversation}`));
        assert.equal((await run(repo, ["result", "--json"])).json().result.finalMessage, "found nothing");
        // 依頼の全文は残さず、ワークスペースにも何も書かない。
        assert.ok(!fs.readdirSync(jobsDirectory(repo)).some((name) => name.endsWith(".request.json") || name.endsWith(".tmp")));
        assert.deepEqual(fs.readdirSync(repo).sort(), [".git", "a.ts"]);
        if (process.platform !== "win32") {
            assert.equal(fs.statSync(jobsDirectory(repo)).mode & 0o777, 0o700);
            for (const name of fs.readdirSync(jobsDirectory(repo)))
                assert.equal(fs.statSync(path.join(jobsDirectory(repo), name)).mode & 0o777, 0o600, name);
        }
    });
    test("an incomplete background review is a failed job", async () => {
        const repo = newRepo();
        fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 2;\n");
        const started = await run(repo, ["review", "--background", "--json"], { scenario: answer("c1", { response: "not json" }) });
        const { jobId } = started.json();
        assert.equal((await run(repo, ["status", jobId, "--wait", "--json"])).json().job.status, "failed");
        const { job, result } = (await run(repo, ["result", jobId, "--json"])).json();
        assert.equal(job.kind, "review");
        assert.ok(result.parseError);
        assert.match(job.summary, /^uncommitted changes/);
    });
    test("a background review of a branch still lists the uncommitted files that it leaves out", async () => {
        const repo = newRepo();
        for (const args of [["switch", "-q", "-c", "feature"], ["commit", "-q", "--allow-empty", "-m", "empty"]])
            assert.equal(spawnSync("git", args, { cwd: repo, env }).status, 0);
        fs.writeFileSync(path.join(repo, "b.ts"), "export const b = 1;\n");
        for (const args of [["add", "b.ts"], ["commit", "-q", "-m", "b"]])
            assert.equal(spawnSync("git", args, { cwd: repo, env }).status, 0);
        fs.writeFileSync(path.join(repo, "large.txt"), "x".repeat(600 * 1024));
        const review = { verdict: "approve", summary: "ok", findings: [], next_steps: [] };
        const started = await run(repo, ["review", "--background", "--json"], { scenario: answer("c1", { response: JSON.stringify(review), structured_output: review }) });
        const { jobId } = started.json();
        await run(repo, ["status", jobId, "--wait"]);
        const { job, result } = (await run(repo, ["result", jobId, "--json"])).json();
        assert.match(job.summary, /^branch diff/);
        assert.deepEqual(result.omittedFiles.map((item) => item.path), ["large.txt"]);
        assert.match((await run(repo, ["result", jobId])).stdout, /large\.txt/);
    });
    test("an empty argument means no argument", async () => {
        const repo = newRepo();
        for (const args of [["setup", ""], ["setup", "--json", " "], ["status", ""], ["status", " "], ["status", "--json", " "]]) {
            const outcome = await run(repo, args);
            assert.equal(outcome.code, 0, args.join("|") + outcome.stdout + outcome.stderr);
        }
        await failed(repo, ["result", "--json", ""], "job-not-found");
        await failed(repo, ["cancel", "--json", ""], "job-not-found");
        assert.equal((await run(repo, ["task", "x"], { scenario: answer("c1") })).code, 0);
        assert.match((await run(repo, ["result", ""])).stdout, /done/);
    });
    test("problems found before the launch are reported at once", async () => {
        const repo = newRepo();
        await failed(repo, ["task", "--background", "--json", "x"], "agy-not-found", { env: { AGY_BIN: path.join(temp, "missing.exe") } });
        await failed(repo, ["review", "--background", "--json", "--scope", "working-tree"], "no-changes");
        assert.deepEqual(jobsOf(repo), []);
    });
    test("status lists running and finished jobs, and the session limits the list", async () => {
        const repo = newRepo();
        await run(repo, ["task", "first task"], { scenario: answer("c1"), env: { GEMINI_COMPANION_SESSION_ID: "one" } });
        const { id, job } = await startHanging(repo, undefined, { GEMINI_COMPANION_SESSION_ID: "two" });
        const mine = (await run(repo, ["status"], { env: { GEMINI_COMPANION_SESSION_ID: "two" } })).stdout;
        assert.match(mine, /^# Gemini Status\n\nReview gate: disabled\n\nActive jobs:\n\| Job \|/);
        assert.ok(mine.includes(`/gemini:cancel ${id}`));
        assert.ok(!mine.includes("first task"), mine);
        const all = (await run(repo, ["status", "--all", "--json"], { env: { GEMINI_COMPANION_SESSION_ID: "two" } })).json();
        assert.equal(all.running[0].id, id);
        assert.equal(all.latestFinished.summary, "first task");
        const waited = (await run(repo, ["status", id, "--wait", "--timeout-ms", "0", "--json"])).json();
        assert.equal(waited.waitTimedOut, true);
        await failed(repo, ["result", id, "--json"], "job-active");
        await failed(repo, ["status", "--wait", "--json"], "invalid-arguments");
        await failed(repo, ["status", "task-", "--json"], "invalid-arguments");
        await failed(repo, ["status", "audit-none", "--json"], "job-not-found");
        assert.equal((await run(repo, ["cancel", id])).code, 0);
        assert.equal(isAlive(job.agy.pid), false);
    });
    test("slash commands may pass all arguments as one string", async () => {
        const repo = newRepo();
        assert.match((await run(repo, ["status", ""])).stdout, /No jobs recorded yet\./);
        await run(repo, ["task", "x"], { scenario: answer("c1") });
        const [job] = jobsOf(repo);
        assert.equal((await run(repo, ["status", `${job.id} --wait --json`])).json().job.id, job.id);
        assert.equal((await run(repo, ["result", "--json"])).json().job.id, job.id);
    });
});
describe("stored records", () => {
    test("a run whose record cannot be saved still returns its answer", async () => {
        const repo = newRepo();
        const blocked = path.join(newDirectory("blocked"), "file");
        fs.writeFileSync(blocked, "");
        const outcome = await run(repo, ["task", "x"], { scenario: answer("c1"), env: { GEMINI_COMPANION_DATA: blocked } });
        assert.equal(outcome.code, 0, outcome.stderr);
        assert.equal(outcome.stdout, "done\n");
        assert.match(outcome.stderr, /The job record could not be saved/);
    });
    test("broken files do not hide the other jobs", async () => {
        const repo = newRepo();
        await run(repo, ["task", "good one"], { scenario: answer("c1") });
        const [good] = jobsOf(repo);
        const directory = jobsDirectory(repo);
        fs.writeFileSync(path.join(directory, "task-aaaa-000001.json"), "{ not json");
        fs.writeFileSync(path.join(directory, "task-aaaa-000002.json"), JSON.stringify({ ...good, id: "task-aaaa-000002", worker: { pid: -1, start: null } }));
        fs.writeFileSync(path.join(directory, "task-aaaa-000003.json"), JSON.stringify({ ...good, id: "task-zzzz-999999" }));
        fs.writeFileSync(path.join(stateDirectory(resolveWorkspace(repo)), "config.json"), "broken");
        const status = (await run(repo, ["status", "--json"])).json();
        assert.deepEqual([status.latestFinished.id, status.recent, status.config.stopReviewGate], [good.id, [], false]);
        assert.equal((await run(repo, ["task", "again"], { scenario: answer("c2") })).code, 0);
        fs.writeFileSync(path.join(directory, `${good.id}.result.json`), "broken");
        assert.match((await run(repo, ["result", good.id])).stdout, /No output was saved for this job\./);
    });
    test("the oldest finished jobs are dropped, but not the ones that may still run", () => {
        const repo = newRepo();
        const workspace = resolveWorkspace(repo);
        const kept = newJob(repo, { status: "failed", createdAt: "2026-01-01T00:00:00.000Z", stopUnconfirmed: true, agy: { pid: 999_999, start: "x" } });
        const running = newJob(repo, { status: "running", createdAt: "2026-01-01T00:00:00.000Z" });
        for (let index = 0; index < 53; index += 1)
            newJob(repo, { status: "completed", createdAt: new Date(Date.UTC(2026, 1, 1, 0, index)).toISOString() });
        createJob(workspace, { kind: "task", background: true, write: false, summary: "", conversationId: null, worker: null });
        const jobs = listJobs(workspace);
        assert.equal(jobs.filter((job) => job.status === "completed").length, 50);
        assert.ok(jobs.some((job) => job.id === kept.id) && jobs.some((job) => job.id === running.id));
        assert.ok(!jobs.some((job) => job.createdAt === "2026-02-01T00:00:00.000Z"));
    });
});
describe("where the records are kept", () => {
    const OLD = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const writeOld = (file) => { fs.writeFileSync(file, "keep me"); fs.utimesSync(file, OLD, OLD); return file; };
    test("cleaning up removes only files that this plugin writes", async () => {
        const repo = newRepo();
        await run(repo, ["task", "x"], { scenario: answer("c1") });
        const directory = jobsDirectory(repo);
        const [job] = jobsOf(repo);
        const foreign = ["notes.txt", "data.json", "task-aaaa-000001.txt", "task-aaaa-000001.json.bak", "other-aaaa-000001.json", "x.tmp"].map((name) => writeOld(path.join(directory, name)));
        const leftovers = ["task-aaaa-000001.json", "task-aaaa-000001.request.json", "task-aaaa-000001.log", `${job.id}.json.${randomUUID()}.tmp`, `task-aaaa-000002.result.json.${randomUUID()}.tmp`]
            .map((name) => writeOld(path.join(directory, name)));
        await run(repo, ["task", "y"], { scenario: answer("c2") });
        assert.deepEqual(foreign.filter((file) => !fs.existsSync(file)), []);
        assert.deepEqual(leftovers.filter((file) => fs.existsSync(file)), []);
        assert.equal(jobsOf(repo).length, 2);
    });
    test("a linked record directory is neither read, written, nor cleaned", async () => {
        for (const level of ["jobs", "workspace"]) {
            const repo = newRepo();
            const workspace = resolveWorkspace(repo);
            const directory = stateDirectory(workspace);
            const target = newDirectory("target");
            const id = "task-aaaa-000001";
            const inside = level === "jobs" ? target : path.join(target, "jobs");
            fs.mkdirSync(inside, { recursive: true });
            fs.mkdirSync(level === "jobs" ? directory : path.dirname(directory), { recursive: true });
            fs.symlinkSync(target, level === "jobs" ? path.join(directory, "jobs") : directory, "junction");
            const record = { id, workspace, kind: "task", status: "completed", background: false, write: false, summary: "", sessionId: "linked", conversationId: null, createdAt: OLD.toISOString(), startedAt: null, completedAt: null, worker: null, agy: null, errorMessage: null, stopUnconfirmed: false, leftovers: null };
            fs.writeFileSync(path.join(inside, `${id}.json`), JSON.stringify(record));
            for (const name of [`${id}.request.json`, `${id}.result.json`, `${id}.log`, "task-bbbb-000002.json"])
                writeOld(path.join(inside, name));
            const before = fs.readdirSync(target, { recursive: true });
            const outcome = await run(repo, ["task", "x"], { scenario: answer("c1") });
            assert.deepEqual([outcome.code, outcome.stdout], [0, "done\n"], outcome.stderr);
            assert.match(outcome.stderr, /could not be saved[\s\S]*is a link/);
            for (const args of [["status"], ["result"], ["cancel", id], ["task", "--background", "x"], ["task", "--resume", "x"]])
                await failed(repo, [args[0], "--json", ...args.slice(1)], "state");
            for (const action of [() => removeJob(workspace, id), () => dropRequest(workspace, id), () => listJobs(workspace)])
                assert.throws(action, { classification: "state" });
            await runScript(path.join(plugin, "scripts", "session-lifecycle-hook.mjs"), repo, ["cleanup", "linked"]);
            assert.deepEqual(fs.readdirSync(target, { recursive: true }), before);
        }
    });
    test("records inside the repository do not count as changes and are not sent", async () => {
        const repo = newRepo();
        const inside = { GEMINI_COMPANION_DATA: path.join(repo, ".data") };
        const first = await run(repo, ["task", "--json", "x"], { scenario: answer("c1"), env: inside });
        assert.deepEqual([first.code, first.json().workspaceChanges], [0, []], first.stdout);
        fs.writeFileSync(path.join(repo, ".data", "state", "note.txt"), "visible\n");
        fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 2;\n");
        const review = { verdict: "approve", summary: "ok", findings: [], next_steps: [] };
        const second = await run(repo, ["review", "--json"], { scenario: answer("c2", { response: JSON.stringify(review), structured_output: review }), env: inside });
        assert.deepEqual([second.code, second.json().workspaceChanges], [0, []], second.stdout);
        const prompt = promptOf(second.record());
        assert.ok(prompt.includes(".data/state/note.txt") && prompt.includes("+export const a = 2;"), prompt);
        assert.ok(!prompt.includes("/jobs/") && !prompt.includes("state.lock"), prompt);
        // 自分の記録の外への書き込みは、今までどおり見つける。
        for (const name of ["note.txt", "other-0123456789abcdef.json"]) {
            const edited = await run(repo, ["task", "--json", "x"], { scenario: { ...answer("c3"), writeFiles: [path.join(repo, ".data", "state", name)] }, env: inside });
            assert.deepEqual([edited.code, edited.json().workspaceChanges.map((change) => change.path)], [1, [`.data/state/${name}`]]);
        }
    });
    test("only the records of this workspace are left out of the comparison", () => {
        const repo = newRepo();
        process.env.GEMINI_COMPANION_DATA = path.join(repo, ".data");
        try {
            const directory = stateDirectory(resolveWorkspace(repo));
            const own = ownRecords(repo);
            const name = `.data/state/${path.basename(directory)}`;
            assert.deepEqual([`${name}/jobs/x.json`, `${name}/config.json`, name, `${name}-2/jobs/x.json`, ".data/state/x", "a.ts"].map(own), [true, true, false, false, false, false]);
            fs.mkdirSync(directory, { recursive: true });
            fs.symlinkSync(newDirectory("target"), path.join(directory, "jobs"), "junction");
            assert.equal(ownRecords(repo)(`${name}/jobs/x.json`), false);
        }
        finally {
            process.env.GEMINI_COMPANION_DATA = data;
        }
    });
});
describe("crashes and cancellation", () => {
    test("cancel stops agy with its children and keeps the partial result", async () => {
        const repo = newRepo();
        const { id, grandchild, job } = await startHanging(repo);
        const cancelled = await run(repo, ["cancel"]);
        assert.equal(cancelled.code, 0, cancelled.stderr);
        assert.match(cancelled.stdout, new RegExp(`Cancelled ${id}\\.`));
        for (const pid of [job.agy.pid, grandchild, job.worker.pid])
            assert.equal(isAlive(pid), false, String(pid));
        const [stored] = jobsOf(repo);
        assert.deepEqual([stored.status, stored.stopUnconfirmed, stored.worker], ["cancelled", false, null]);
        assert.ok(readResult(resolveWorkspace(repo), id));
        await failed(repo, ["cancel", id, "--json"], "job-finished");
        await failed(repo, ["cancel", "--json"], "job-not-found");
    });
    test("a job cancelled before it starts never launches agy", async () => {
        const repo = newRepo();
        const job = newJob(repo, {});
        assert.equal((await run(repo, ["cancel", job.id])).code, 0);
        const worker = await run(repo, ["job-worker", resolveWorkspace(repo), job.id], { scenario: answer("c1") });
        assert.equal(worker.code, 0);
        assert.equal(worker.record(), null);
        assert.equal(jobsOf(repo)[0].status, "cancelled");
    });
    test("cancel needs a job ID when several jobs are active", async () => {
        const repo = newRepo();
        newJob(repo, {});
        newJob(repo, {});
        await failed(repo, ["cancel", "--json"], "invalid-arguments");
        assert.deepEqual(jobsOf(repo).map((job) => job.status), ["queued", "queued"]);
    });
    test("a job whose companion died is failed, and its agy does not survive", async () => {
        const repo = newRepo();
        const { id, grandchild, job } = await startHanging(repo);
        process.kill(job.worker.pid, "SIGKILL");
        await until(() => !isAlive(job.agy.pid) && !isAlive(grandchild));
        const status = (await run(repo, ["status", id, "--json"])).json();
        assert.equal(status.job.status, "failed");
        assert.match(status.job.errorMessage, /ended before it saved a result/);
        // 同じ PC でたまたま親を失ったプロセスがあると、それが消えるまでは確かめられない。
        const left = (status.job.leftovers ?? []);
        assert.equal(status.job.stopUnconfirmed, left.length > 0);
        assert.ok(!left.some(({ pid }) => [job.agy.pid, grandchild].includes(pid)), JSON.stringify(left));
    });
    test("a stored result hands over its conversation and its unconfirmed stop", async () => {
        const repo = newRepo();
        const workspace = resolveWorkspace(repo);
        const conversation = randomUUID();
        const gone = { pid: 999_999, start: String(Date.now()) };
        const crashed = (turnStopUnconfirmed) => {
            const job = newJob(repo, { status: "running", worker: gone, agy: { ...gone, start: null } });
            writeResult(workspace, job.id, { status: "failed", text: "", diagnostics: [], payload: { sessionId: conversation, turnStopUnconfirmed, error: { message: "agy timed out" } } });
            return job.id;
        };
        for (const unconfirmed of [false, true]) {
            const id = crashed(unconfirmed);
            const { job } = (await run(repo, ["status", id, "--json"])).json();
            assert.deepEqual([job.status, job.conversationId, job.errorMessage], ["failed", conversation, "agy timed out"]);
            // POSIX では開始時刻が無くても、プロセスグループが空だと確かめられる。
            assert.equal(job.stopUnconfirmed, unconfirmed && process.platform === "win32");
        }
    });
    test("a resumed job that died before it started agy does not block its conversation", async () => {
        const repo = newRepo();
        const conversation = randomUUID();
        const dead = newJob(repo, { status: "running", conversationId: conversation, worker: { pid: 999_999, start: String(Date.now()) } });
        const resumed = await run(repo, ["task", "--json", "--resume", conversation, "x"], { scenario: answer(conversation) });
        assert.equal(resumed.code, 0, resumed.stdout);
        const job = jobsOf(repo).find((item) => item.id === dead.id);
        assert.deepEqual([job.status, job.stopUnconfirmed], ["failed", false]);
    });
    /** 子（deep なら孫）だけを残して終わったプロセス。 */
    async function abandoned(deep) {
        const file = path.join(newDirectory("abandoned"), "pid");
        const windows = process.platform === "win32";
        const start = (code) => `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(code)}], { stdio: "ignore", windowsHide: true, detached: ${windows} }).unref();`;
        const last = `require("node:fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000);`;
        const parent = spawn(process.execPath, ["-e", deep ? start(start(last)) : start(last)], { stdio: "ignore", windowsHide: true, detached: !windows });
        const ref = spawnedProcess(parent.pid);
        await new Promise((resolve) => parent.on("exit", resolve));
        const survivor = await until(() => fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0);
        survivors.push(survivor);
        return { ref, survivor };
    }
    test("a child or grandchild that outlives agy is noticed", async () => {
        for (const deep of [false, true]) {
            const { ref, survivor } = await abandoned(deep);
            assert.equal(inspectProcess(ref), "gone");
            const left = findLeftovers(ref).filter((item) => item.pid === survivor);
            assert.equal(left.length, 1);
            assert.ok(!findLeftovers(ref).some((item) => item.pid === process.pid));
            assert.deepEqual(findLeftovers(ref, left), left);
            process.kill(survivor, "SIGKILL");
            await until(() => !isAlive(survivor));
            assert.deepEqual(findLeftovers(ref, left), []);
        }
    });
    test("a conversation stays closed while a descendant of agy survives, and the message says what to do", async () => {
        const repo = newRepo();
        const conversation = randomUUID();
        const { ref, survivor } = await abandoned(true);
        const job = newJob(repo, { status: "failed", conversationId: conversation, agy: ref, stopUnconfirmed: true });
        const busy = await failed(repo, ["task", "--json", "--resume", conversation, "x"], "conversation-busy");
        assert.match(busy.report.error.message, /may still be running[\s\S]*\/gemini:cancel [\s\S]*--fresh/);
        assert.match((await run(repo, ["status", job.id])).stdout, /cannot be resumed yet\. Run \/gemini:cancel/);
        const { report } = await failed(repo, ["cancel", job.id, "--json"], "stop-unconfirmed");
        assert.ok(report.error.message.includes(`${survivor} (`), report.error.message);
        assert.equal(isAlive(survivor), true);
        assert.equal((await run(repo, ["task", "--fresh", "x"], { scenario: answer(randomUUID()) })).code, 0);
        // 2 回目からは、記録した候補だけを追う。この PC で動いている無関係なものは、ここで外す。
        updateJob(resolveWorkspace(repo), job.id, (current) => ({ leftovers: current.leftovers?.filter((item) => item.pid === survivor) ?? null }));
        await failed(repo, ["cancel", job.id, "--json"], "stop-unconfirmed");
        process.kill(survivor, "SIGKILL");
        await until(() => !isAlive(survivor));
        // この間に PC のどこかで親を失ったものを、候補に加えさせない。
        updateJob(resolveWorkspace(repo), job.id, () => ({ leftoversAt: null }));
        const cancelled = await run(repo, ["cancel", job.id]);
        assert.equal(cancelled.code, 0, cancelled.stderr);
        assert.match(cancelled.stdout, /No leftover processes/);
        assert.equal(jobsOf(repo).find((item) => item.id === job.id).stopUnconfirmed, false);
        assert.equal((await run(repo, ["task", "--json", "--resume", conversation, "x"], { scenario: answer(conversation) })).code, 0);
    });
    test("on Windows every newer process without a parent may be a descendant", () => {
        const at = 1_000_000;
        const ref = { pid: 50, start: String(at) };
        const item = (pid, parent, started, name = "x.exe") => ({ pid, parent, started, name });
        const base = [item(4, 0, 1), item(10, 4, 10, "explorer.exe"), item(20, 10, 20, "self.exe")];
        const left = (...extra) => findOrphans(ref, [...base, ...extra], null, [], 20)?.map(({ pid }) => pid) ?? null;
        assert.deepEqual(left(), []);
        assert.deepEqual(left(item(60, 50, at + 5)), [60]);
        assert.deepEqual(left(item(60, 50, at + 5), item(61, 60, at + 6)), [60, 61]);
        assert.deepEqual(left(item(61, 60, at + 6)), [61], "the parent is gone, so this may be a grandchild");
        assert.deepEqual(left(item(60, 50, null)), [60]);
        assert.deepEqual(left(item(60, 50, 500)), [], "older than agy");
        assert.deepEqual(left(item(50, 10, at + 9000), item(62, 50, at + 9500)), [], "children of the process that reuses the ID");
        assert.deepEqual(left(item(50, 10, at + 9000), item(60, 50, at + 5)), [60]);
        // 自分を起動したシェルも親を失っていることがある。
        assert.deepEqual(findOrphans(ref, [item(4, 0, 1), item(70, 69, at + 100, "bash.exe"), item(20, 70, at + 101)], null, [], 20), []);
        assert.deepEqual(findOrphans(ref, [item(4, 0, at + 90_000), item(20, 19, at + 99_000), item(21, 18, at + 99_000)], null, [], 20), [], "restarted since");
        assert.equal(findOrphans(ref, [item(4, 0, 1)], null, [], 20), null, "an incomplete list");
        assert.equal(findOrphans({ pid: 50, start: null }, base, null, [], 20), null);
        // 2 回目からは、前回の候補とその子孫だけを追う。
        const previous = [item(60, 50, at + 5), item(61, 60, at + 6)];
        const again = (...extra) => findOrphans(ref, [...base, ...extra], previous, [], 20).map(({ pid }) => pid);
        assert.deepEqual(again(item(80, 79, at + 50)), [], "an unrelated newcomer");
        assert.deepEqual(again(item(61, 60, at + 6), item(62, 61, at + 90)), [61, 62]);
        assert.deepEqual(again(item(63, 61, at + 90)), [63], "its parent was a candidate");
        assert.deepEqual(again(item(60, 10, at + 9000)), [], "the ID of a candidate was reused");
        // 候補が消えた後は、前回の調査より後に作られて親を失ったものも加える。
        const later = (...extra) => findOrphans(ref, [...base, ...extra], previous, [], 20, at + 50_000).map(({ pid }) => pid);
        assert.deepEqual(later(item(64, 63, at + 60_000)), [64], "the parent between two checks is gone");
        assert.deepEqual(later(item(80, 79, at + 20)), [], "older than the last check");
        assert.deepEqual(later(...previous, item(80, 79, at + 60_000)), [60, 61], "no candidate has ended");
        // 候補が残っている間に生まれて親を失ったものは、候補が消えた後の調査で見つかる。
        let state = { leftovers: null, leftoversAt: null };
        const [parent, orphan] = [item(60, 50, at + 5), item(66, 65, at + 30_000)];
        const checks = [[at + 20_000, [parent]], [at + 60_000, [parent, orphan]], [at + 90_000, [orphan]]].map(([time, extra]) => {
            const found = findOrphans(ref, [...base, ...extra], state.leftovers, [], 20, state.leftoversAt);
            state = traced(state, ref, found, time);
            return found.map(({ pid }) => pid);
        });
        assert.deepEqual(checks, [[60], [60], [66]]);
        assert.equal(state.leftoversAt, at + 90_000);
        assert.deepEqual(findOrphans(ref, [...base, item(60, 50, at + 5), item(61, 60, at + 6)], null, [60], 20), [], "another job");
    });
    test("leftovers that the user calls unrelated stop blocking the conversation", async () => {
        const repo = newRepo();
        const conversation = randomUUID();
        const { ref, survivor } = await abandoned(false);
        const job = newJob(repo, { status: "failed", conversationId: conversation, agy: ref, stopUnconfirmed: true });
        await failed(repo, ["cancel", "--ignore-leftovers", "--json"], "invalid-arguments");
        const { report } = await failed(repo, ["cancel", job.id, "--json"], "stop-unconfirmed");
        assert.match(report.error.message, /--ignore-leftovers/);
        // スラッシュコマンドは、引数全体を 1 つで渡す。
        const ignored = await run(repo, ["cancel", `${job.id} --ignore-leftovers`]);
        assert.equal(ignored.code, 0, ignored.stderr);
        assert.match(ignored.stdout, /Nothing was stopped/);
        assert.equal(isAlive(survivor), true);
        assert.equal((await run(repo, ["task", "--json", "--resume", conversation, "x"], { scenario: answer(conversation) })).code, 0);
        // 記録した agy 自身が動いている間は、残りとして無視できない。
        const running = sleeper();
        const own = newJob(repo, { status: "failed", agy: { ...spawnedProcess(running.pid), start: null }, stopUnconfirmed: true });
        await failed(repo, ["cancel", own.id, "--ignore-leftovers", "--json"], "stop-unconfirmed");
        assert.equal(isAlive(running.pid), true);
    });
    test("an unconfirmed stop of another conversation does not block --resume", async () => {
        const repo = newRepo();
        const [stuck, latest] = [randomUUID(), randomUUID()];
        const old = newJob(repo, { status: "failed", conversationId: stuck, agy: { pid: process.pid, start: null }, stopUnconfirmed: true, createdAt: "2026-01-01T00:00:00.000Z" });
        newJob(repo, { status: "completed", conversationId: latest });
        const resumed = await run(repo, ["task", "--json", "--resume", "x"], { scenario: answer(latest) });
        assert.equal(resumed.code, 0, resumed.stdout);
        assert.equal(resumed.json().sessionId, latest);
        await failed(repo, ["task", "--json", `--resume=${old.id}`, "x"], "conversation-busy");
    });
    test("agy gets no request when a background job or a resumed one cannot record it", { timeout: 90_000 }, async () => {
        const repo = newRepo();
        const workspace = resolveWorkspace(repo);
        const lock = path.join(stateDirectory(workspace), "state.lock");
        for (const conversationId of [randomUUID(), null]) {
            const job = newJob(repo, { status: "running", conversationId, background: false });
            const script = path.join(newDirectory("record"), "run.mjs");
            const received = `${script}.input`;
            const lib = (name) => JSON.stringify(new URL(`../plugins/gemini/scripts/lib/${name}.mjs`, import.meta.url).href);
            removeJob(workspace, job.id);
            fs.writeFileSync(script, `import fs from "node:fs";
const { runForeground } = await import(${lib("jobs")});
const { runOwned } = await import(${lib("agy")});
const input = ${JSON.stringify({ kind: "task", write: false, summary: "", conversationId })};
const child = 'let text = ""; process.stdin.on("data", (chunk) => { text += chunk; }).on("end", () => require("node:fs").writeFileSync(' + JSON.stringify(${JSON.stringify(received)}) + ', text));';
try {
  await runForeground(${JSON.stringify(workspace)}, input, async (tracker) => {
    await runOwned(process.execPath, ["-e", child], { cwd: process.cwd(), input: "the request", timeoutMs: 30000, onStdout() {}, onStart(pid) {
      fs.writeFileSync(${JSON.stringify(lock)}, String(process.pid));
      try { tracker.agyStarted(pid); } finally { fs.rmSync(${JSON.stringify(lock)}, { force: true }); }
    } });
    return { ok: true, text: "", diagnostics: [], payload: {} };
  });
} catch (error) { console.log(error.classification); }
`);
            const outcome = spawnSync(process.execPath, ["--no-env-file", script], { cwd: repo, env, encoding: "utf8", timeout: 60_000 });
            const [recorded] = jobsOf(repo);
            assert.equal(outcome.stdout.trim(), conversationId ? "state" : "", outcome.stderr);
            assert.equal(fs.existsSync(received) && fs.readFileSync(received, "utf8") === "the request", !conversationId);
            assert.equal(recorded.status, conversationId ? "failed" : "completed");
            assert.ok(recorded.agy, "the process is recorded once the record can be saved");
        }
    });
    test("ps comes from the system and does not depend on the time zone", { skip: process.platform === "win32" }, () => {
        const directory = newDirectory("bin");
        fs.writeFileSync(path.join(directory, "ps"), "#!/bin/sh\necho fake\n", { mode: 0o755 });
        const read = (TZ) => {
            const previous = { PATH: process.env.PATH, TZ: process.env.TZ };
            Object.assign(process.env, { PATH: `${directory}${path.delimiter}${previous.PATH}`, TZ });
            try {
                return psText(["-o", "lstart=", "-p", String(process.pid)]);
            }
            finally {
                for (const [name, value] of Object.entries(previous)) {
                    if (value === undefined)
                        delete process.env[name];
                    else
                        process.env[name] = value;
                }
            }
        };
        assert.match(read("Asia/Tokyo"), /\d{2}:\d{2}:\d{2}/);
        assert.equal(read("Asia/Tokyo"), read("America/New_York"));
    });
    test("a result written just before the crash is kept", async () => {
        const repo = newRepo();
        await run(repo, ["task", "x"], { scenario: answer("c1") });
        const [job] = jobsOf(repo);
        updateJob(resolveWorkspace(repo), job.id, () => ({ status: "running", completedAt: null, worker: { pid: 999_999, start: "1" } }));
        assert.equal((await run(repo, ["status", job.id, "--json"])).json().job.status, "completed");
    });
    test("a reused process ID is never stopped", async () => {
        const stranger = sleeper();
        const other = { pid: stranger.pid, start: process.platform === "win32" ? "1000" : "another start" };
        assert.equal(inspectProcess(other), "other");
        assert.equal(await stopRecordedProcess(other), "process");
        assert.equal(isAlive(stranger.pid), true);
        const repo = newRepo();
        const job = newJob(repo, { status: "running", worker: other, agy: other });
        await failed(repo, ["cancel", job.id, "--json"], "job-finished");
        assert.equal(jobsOf(repo)[0].status, "failed");
        assert.equal(isAlive(stranger.pid), true);
    });
    test("a process that cannot be identified is left alone and reported", async () => {
        const stranger = sleeper();
        const unknown = { pid: stranger.pid, start: null };
        assert.equal(await stopRecordedProcess(unknown), "no");
        const repo = newRepo();
        const job = newJob(repo, { status: "running", worker: unknown });
        const { report } = await failed(repo, ["cancel", job.id, "--json"], "stop-unconfirmed");
        assert.ok(report.error.message.includes(String(stranger.pid)));
        assert.equal(isAlive(stranger.pid), true);
        assert.equal(jobsOf(repo)[0].status, "running");
    });
    test("the recorded process itself is recognized and stopped", async () => {
        assert.equal(inspectProcess(currentProcess()), "same");
        const child = sleeper();
        const ref = spawnedProcess(child.pid);
        assert.equal(inspectProcess(ref), "same");
        assert.equal(await stopRecordedProcess(ref), process.platform === "win32" ? "tree" : "process");
        assert.equal(isAlive(child.pid), false);
        assert.equal(inspectProcess(ref), "gone");
    });
});
describe("resuming a task", () => {
    test("the latest task of the workspace continues without inheriting --write", async () => {
        const repo = newRepo();
        const conversation = randomUUID();
        await run(repo, ["task", "--write", "fix it"], { scenario: answer(conversation) });
        const resumed = await run(repo, ["task", "--json", "--resume", "fix the rest --write"], { scenario: answer(conversation) });
        assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
        const record = resumed.record();
        assert.equal(conversationOf(record), conversation);
        assert.equal(record.args[record.args.indexOf("--settings") + 1], readOnlySettings);
        assert.ok(promptOf(record).startsWith("fix the rest --write\n"));
        assert.equal(jobsOf(repo)[0].write, false);
        // 読み取り専用で続けた実行の書き込みは、未完了になる。
        const edited = await run(repo, ["task", "--json", "--resume-last", "x"], { scenario: { ...answer(conversation), writeFiles: [path.join(repo, "a.ts")] } });
        assert.equal(edited.code, 1);
        assert.deepEqual(edited.json().workspaceChanges.map((change) => change.path), ["a.ts"]);
        const [first] = jobsOf(repo).slice(-1);
        for (const target of [first.id, conversation]) {
            const byId = await run(repo, ["task", "--json", "--write", "--resume", target], { scenario: answer(conversation) });
            assert.equal(conversationOf(byId.record()), conversation);
            assert.ok(promptOf(byId.record()).startsWith("Continue from the current state"));
            assert.notEqual(byId.record().args[byId.record().args.indexOf("--settings") + 1], readOnlySettings);
        }
        const fresh = await run(repo, ["task", "--json", "--fresh", "x"], { scenario: answer(randomUUID()) });
        assert.equal(conversationOf(fresh.record()), undefined);
    });
    test("an empty value is refused instead of starting something else", async () => {
        const repo = newRepo();
        for (const option of [["--resume="], ["--resume= "], ["--model="], ["--model", ""], ["--effort", " "], ["--cwd="], ["--prompt-file="], ["--write="], ["--background="]]) {
            const { record } = await failed(repo, ["task", "--json", ...option, "x"], "invalid-arguments");
            assert.equal(record(), null, option.join(" "));
        }
        // ホストが全体を 1 引数で渡したときも、引用符だけの値を読み飛ばさない。
        await failed(repo, ["task", "--json --model \"\" --fresh x"], "invalid-arguments");
        await failed(repo, ["transfer", "--json", "--source="], "invalid-arguments");
        await failed(repo, ["review", "--json", "--base", ""], "invalid-arguments");
        await failed(repo, ["status", "--json", "--timeout-ms="], "invalid-arguments");
    });
    test("only recorded conversations of this workspace can be resumed", async () => {
        const repo = newRepo();
        const conversation = randomUUID();
        const refuse = async (args, options = {}) => {
            const { record } = await failed(repo, args, "conversation-not-found", options);
            assert.equal(record(), null);
        };
        await refuse(["task", "--json", "--resume", "x"]);
        await run(newRepo(), ["task", "x"], { scenario: answer(conversation) });
        await refuse(["task", "--json", "--resume", conversation, "x"]);
        await run(repo, ["audit"], { scenario: answer(randomUUID()) });
        await refuse(["task", "--json", "--resume-last", "x"]);
        await run(repo, ["task", "x"], { scenario: answer(conversation), env: { GEMINI_COMPANION_SESSION_ID: "one" } });
        await refuse(["task", "--json", "--resume", "x"], { env: { GEMINI_COMPANION_SESSION_ID: "two" } });
    });
    test("a conversation in use is not resumed", async () => {
        const repo = newRepo();
        const conversation = randomUUID();
        await run(repo, ["task", "x"], { scenario: answer(conversation) });
        const { id } = await startHanging(repo, ["task", "--background", "--json", "--resume", "more"]);
        for (const args of [["--resume"], ["--resume", conversation], ["--background", "--resume-last"]]) {
            const { record } = await failed(repo, ["task", "--json", ...args, "x"], "conversation-busy");
            assert.equal(record(), null);
        }
        assert.equal((await run(repo, ["cancel", id])).code, 0);
        assert.equal((await run(repo, ["task", "--json", "--resume", conversation, "x"], { scenario: answer(conversation) })).code, 0);
    });
    test("an answer from another conversation is a failure, and its files stay outside", async () => {
        const repo = newRepo();
        const conversation = randomUUID();
        const brain = (id) => path.join(home, ".gemini", "antigravity-cli", "brain", id, "notes.md");
        const reading = (id, file) => ({ events: [
                { event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { AbsolutePath: file } } } },
                ...answer(id).events
            ] });
        await run(repo, ["task", "x"], { scenario: answer(conversation) });
        await failed(repo, ["task", "--json", "--resume", "x"], "conversation-mismatch", { scenario: answer(randomUUID()) });
        const own = await run(repo, ["task", "--json", "--resume", conversation, "x"], { scenario: reading(conversation, brain(conversation)) });
        assert.deepEqual([own.code, own.json().outsideReads], [0, []], own.stdout);
        const other = await run(repo, ["task", "--json", "--resume", conversation, "x"], { scenario: reading(conversation, brain(randomUUID())) });
        assert.deepEqual([other.code, other.json().outsideReads.length], [1, 1]);
    });
});
describe("transfer", () => {
    const transcriptFile = (name, entries) => {
        const file = path.join(home, ".claude", "projects", "demo", name);
        fs.writeFileSync(file, entries.map((entry) => typeof entry === "string" ? entry : JSON.stringify(entry)).join("\n"));
        return file;
    };
    const user = (content, extra = {}) => ({ type: "user", message: { role: "user", content }, ...extra });
    const claude = (content, extra = {}) => ({ type: "assistant", message: { role: "assistant", content }, ...extra });
    test("only the text of the user and Claude is sent, and the conversation can be resumed", async () => {
        const repo = newRepo();
        const conversation = randomUUID();
        const source = transcriptFile("main.jsonl", [
            { type: "summary", summary: "SECRET-summary" },
            user("Please fix the parser.<system-reminder>SECRET-reminder</system-reminder>"),
            claude([{ type: "thinking", thinking: "SECRET-thinking" }, { type: "text", text: "I will read it." }, { type: "tool_use", name: "Bash", input: { command: "SECRET-input" } }]),
            user([{ type: "tool_result", content: "SECRET-output" }]),
            user("SECRET-meta", { isMeta: true }),
            user("SECRET-compact", { isCompactSummary: true }),
            user("SECRET-sidechain", { isSidechain: true }),
            claude([{ type: "text", text: "SECRET-subagent" }], { isSidechain: true }),
            claude([{ type: "text", text: "SECRET-error" }], { isApiErrorMessage: true }),
            user("<local-command-stdout>SECRET-stdout</local-command-stdout>"),
            user("SECRET-host", { turnOrigin: "host_synthetic" }),
            user("SECRET-continuation", { turnOrigin: "auto_continuation" }),
            user("SECRET-task", { turnOrigin: "task_notification" }),
            user("SECRET-peer", { turnOrigin: "peer" }),
            user("SECRET-scheduled", { turnOrigin: "scheduled" }),
            user("<side-sessions-event>SECRET-side</side-sessions-event>"),
            user("<ci-monitor-event>SECRET-ci</ci-monitor-event>"),
            user("<ci-monitor-event>SECRET-open"),
            user([{ type: "text", text: "<artifact-view-context id=\"1\">SECRET-view</artifact-view-context>" }, { type: "text", text: "Also fix the lexer. <artifact-view-context>SECRET-view</artifact-view-context>" }], { turnOrigin: "human" }),
            user("<ide_opened_file>SECRET-file</ide_opened_file>Then look at <ide_selection>SECRET-selection</ide_selection>the docs."),
            user("<ide_selection>SECRET-open"),
            user("<command-name>/gemini:review</command-name><command-args>the tests</command-args>"),
            claude([{ type: "text", text: "It is fixed." }]),
            "{ \"type\": \"user\", \"message\": { SECRET-broken"
        ]);
        const outcome = await run(repo, ["transfer", ""], { scenario: answer(conversation), env: { GEMINI_COMPANION_TRANSCRIPT_PATH: source } });
        assert.equal(outcome.code, 0, outcome.stderr);
        assert.ok(outcome.stdout.includes(`agy --conversation ${conversation}`), outcome.stdout);
        const record = outcome.record();
        const prompt = promptOf(record);
        assert.match(prompt, /## User\n\nPlease fix the parser\.\n\n## Claude\n\nI will read it\.\n\n## User\n\nAlso fix the lexer\.\n\nThen look at the docs\.\n\n\/gemini:review the tests\n\n## Claude\n\nIt is fixed\.\n/);
        assert.ok(!prompt.includes("SECRET"), prompt);
        assert.equal(record.args[record.args.indexOf("--settings") + 1], readOnlySettings);
        const resumed = await run(repo, ["task", "--json", "--resume", "go on"], { scenario: answer(conversation) });
        assert.equal(conversationOf(resumed.record()), conversation);
    });
    test("files outside the Claude projects directory are refused", async () => {
        const repo = newRepo();
        const secret = path.join(newDirectory("outside"), "secret.jsonl");
        fs.writeFileSync(secret, JSON.stringify(user("x")));
        const linked = path.join(home, ".claude", "projects", "linked");
        fs.symlinkSync(path.dirname(secret), linked, "junction");
        const notes = path.join(home, ".claude", "projects", "demo", "notes.txt");
        fs.writeFileSync(notes, "x");
        const missing = path.join(home, ".claude", "projects", "demo", "missing.jsonl");
        for (const source of [secret, path.join(linked, "secret.jsonl"), path.join(home, ".claude", "projects", "..", "..", "..", path.relative(temp, secret)), notes, missing, transcriptFile("empty.jsonl", [user("m", { isMeta: true })])]) {
            const { record } = await failed(repo, ["transfer", "--json", "--source", source], "invalid-arguments");
            assert.equal(record(), null, source);
        }
        await failed(repo, ["transfer", "--json"], "invalid-arguments");
        await failed(repo, ["transfer", "--json", "extra"], "invalid-arguments");
    });
    test("a failed run does not claim a transfer", async () => {
        const source = transcriptFile("short.jsonl", [user("hello")]);
        const outcome = await run(newRepo(), ["transfer", "--source", source], { scenario: { exitCode: 1, stderr: "AGY_ERROR: boom\n" } });
        assert.equal(outcome.code, 1);
        assert.match(outcome.stdout, /was not transferred/);
        assert.ok(!outcome.stdout.includes("--conversation"));
    });
    test("the oldest messages are left out when the conversation is too long", () => {
        const messages = [{ role: "user", text: "old" }, { role: "assistant", text: "b".repeat(60) }, { role: "user", text: "new" }];
        const fitted = fitConversation(messages, 95);
        assert.equal(fitted.omitted, 1);
        assert.ok(!fitted.text.includes("old") && fitted.text.endsWith("new\n"));
        const single = fitConversation([messages[0], { role: "user", text: `start${"あ".repeat(200)}end` }], 200);
        assert.deepEqual([single.omitted, single.truncated], [1, true]);
        assert.ok(Buffer.byteLength(single.text) <= 200 && single.text.endsWith("end\n") && !single.text.includes("\uFFFD"));
    });
});
describe("Claude Code hooks", () => {
    const lifecycle = path.join(plugin, "scripts", "session-lifecycle-hook.mjs");
    const stopHook = path.join(plugin, "scripts", "stop-review-gate-hook.mjs");
    const stop = (repo, scenario, input = {}) => runScript(stopHook, repo, [], { scenario, input: JSON.stringify({ session_id: "s", cwd: repo, stop_hook_active: false, last_assistant_message: "I edited a.ts.", ...input }) });
    async function gatedRepo() {
        const repo = newRepo();
        fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 42;\n");
        const setup = await run(repo, ["setup", "--enable-review-gate", "--json"]);
        assert.equal(setup.json().reviewGateEnabled, true, setup.stdout);
        return repo;
    }
    test("the stop hook does nothing unless the gate is enabled", async () => {
        const repo = newRepo();
        fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 42;\n");
        const outcome = await stop(repo, answer("c1", { response: "BLOCK: no" }));
        assert.deepEqual([outcome.code, outcome.stdout, outcome.record()], [0, "", null]);
    });
    test("an enabled gate blocks once with the reason and never while it is already active", async () => {
        const repo = await gatedRepo();
        const blocked = await stop(repo, answer(randomUUID(), { response: "BLOCK: a.ts is wrong" }));
        assert.equal(blocked.code, 0, blocked.stderr);
        const decision = blocked.json();
        assert.equal(decision.decision, "block");
        assert.match(decision.reason, /a\.ts is wrong$/);
        const prompt = promptOf(blocked.record());
        assert.ok(prompt.includes("I edited a.ts.") && prompt.includes("+export const a = 42;"), prompt);
        assert.equal(blocked.record().args[blocked.record().args.indexOf("--settings") + 1], readOnlySettings);
        const again = await stop(repo, answer("c2", { response: "BLOCK: still wrong" }), { stop_hook_active: true });
        assert.deepEqual([again.code, again.stdout, again.record()], [0, "", null]);
        // レビューの会話は、利用者の仕事の続きとしては選ばない。
        assert.equal(jobsOf(repo)[0].kind, "stop-gate");
        await failed(repo, ["task", "--json", "--resume", "x"], "conversation-not-found");
    });
    test("an enabled gate lets Claude stop on ALLOW and reports a failed review", async () => {
        const repo = await gatedRepo();
        assert.equal((await stop(repo, answer("c1", { response: "I read a.ts.\nALLOW: fine" }))).stdout, "");
        assert.match((await stop(repo, answer("c2", { response: "looks good" }))).json().reason, /unexpected answer/);
        assert.match((await stop(repo, { exitCode: 1, stderr: "AGY_ERROR: boom\n" })).json().reason, /failed: [\s\S]*boom/);
        const missing = await runScript(stopHook, repo, [], { env: { AGY_BIN: path.join(temp, "missing.exe") }, input: JSON.stringify({ cwd: repo }) });
        assert.deepEqual([missing.code, missing.stdout], [0, ""]);
        assert.match(missing.stderr, /was skipped/);
        await run(repo, ["setup", "--disable-review-gate"]);
        const disabled = await stop(repo, answer("c3", { response: "BLOCK: no" }));
        assert.deepEqual([disabled.stdout, disabled.record()], ["", null]);
    });
    test("the gate accepts a mark at the start of any sentence, but not inside one", async () => {
        const repo = await gatedRepo();
        const blocked = /a problem to fix before ending: a\.ts is wrong$/;
        for (const [response, expected] of [
            ["変更を確認する。BLOCK: a.ts is wrong", blocked],
            ["I will check the diff. BLOCK: a.ts is wrong\nDetails follow.", blocked],
            ["確認しました…BLOCK: a.ts is wrong", blocked],
            ["ALLOW: looked fine at first.\n  BLOCK: a.ts is wrong", blocked],
            ["ALLOW: fine. BLOCK: a.ts is wrong", blocked],
            ["変更を確認する。ALLOW: 問題なし", null],
            ["Done! ALLOW: fine, it does not return BLOCK: here", null],
            ["The hook should return ALLOW: when it is fine", /unexpected answer/],
            ["It would print BLOCK: reason", /unexpected answer/],
            ["DISALLOW: x", /unexpected answer/]
        ]) {
            const { stdout } = await stop(repo, answer("c1", { response }));
            if (expected)
                assert.match(JSON.parse(stdout || "{}").reason ?? "", expected, response);
            else
                assert.equal(stdout, "", response);
        }
    });
    test("the first line after the last tool call decides the gate", async () => {
        const repo = await gatedRepo();
        const text = (step_index, text_delta) => ({ event: "step_update", step_update: { conversation_id: "c1", step_index, state: "ACTIVE", step_type: "agent_response", text_delta } });
        const read = (step_index) => ({ event: "step_update", step_update: { conversation_id: "c1", step_index, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: path.join(repo, "a.ts") }, output: "1" } } });
        const verdict = async (before, after, last = true) => {
            const { events } = answer("c1", { response: before + after.join("") });
            const scenario = { events: [text(1, before), read(2), ...after.map((part) => text(3, part)), ...last ? [] : [read(4)], ...events] };
            const { stdout } = await stop(repo, scenario);
            return stdout ? JSON.parse(stdout).reason : null;
        };
        assert.match((await verdict("変更を確認します", ["BLO", "CK: a.ts is wrong"])), /: a\.ts is wrong$/);
        assert.match((await verdict("I will read it:", ["\nBLOCK: a.ts is wrong\nDetails."], false)), /: a\.ts is wrong$/);
        assert.equal(await verdict("Let me check whether to BLOCK:", ["ALLOW: fine"]), null);
        assert.equal(await verdict("BLOCK: looks wrong at first", ["ALLOW: a.ts is fine after reading it"]), null);
        assert.match((await verdict("ALLOW: probably", ["Hmm. BLOCK: a.ts is wrong"])), /: a\.ts is wrong$/);
    });
    test("the gate is told about changes that cannot be shown", async () => {
        const repo = newRepo();
        await run(repo, ["setup", "--enable-review-gate"]);
        const clean = await stop(repo, answer("c1", { response: "ALLOW: fine" }));
        assert.ok(promptOf(clean.record()).includes("There are no uncommitted changes."));
        fs.writeFileSync(path.join(repo, "large.txt"), "x".repeat(600 * 1024));
        const outcome = await stop(repo, answer("c1", { response: "ALLOW: fine" }));
        const prompt = promptOf(outcome.record());
        assert.ok(prompt.includes("large.txt: an untracked file larger than") && !prompt.includes("There are no uncommitted changes."), prompt);
    });
    test("SessionStart passes the session to later commands without repeating itself", async () => {
        const envFile = path.join(newDirectory("env"), "env.sh");
        const input = JSON.stringify({ session_id: "s-1", transcript_path: "/home/it's/x.jsonl" });
        for (let count = 0; count < 2; count += 1) {
            const outcome = await runScript(lifecycle, temp, ["SessionStart"], { input, env: { CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: "/plugin data" } });
            assert.equal(outcome.code, 0, outcome.stderr);
        }
        assert.equal(fs.readFileSync(envFile, "utf8"), [
            "export GEMINI_COMPANION_SESSION_ID='s-1'", `export GEMINI_COMPANION_TRANSCRIPT_PATH='/home/it'"'"'s/x.jsonl'`, "export GEMINI_COMPANION_DATA='/plugin data'", ""
        ].join("\n"));
    });
    test("SessionEnd also stops the jobs that its session started in another workspace", async () => {
        const [first, second] = [newRepo(), newRepo()];
        const ending = { GEMINI_COMPANION_SESSION_ID: "moving" };
        await run(first, ["task", "x"], { scenario: answer("c1"), env: ending });
        const { grandchild, job } = await startHanging(second, undefined, ending);
        const outcome = await runScript(lifecycle, temp, ["SessionEnd"], { input: JSON.stringify({ session_id: "moving", cwd: temp }) });
        assert.equal(outcome.code, 0, outcome.stderr);
        await until(() => !isAlive(job.agy.pid) && !isAlive(grandchild) && !isAlive(job.worker.pid));
        await until(() => !jobsOf(first).length && !jobsOf(second).length);
    });
    test("SessionEnd stops and forgets the jobs of its session only", async () => {
        const repo = newRepo();
        await run(repo, ["task", "other"], { scenario: answer("c1"), env: { GEMINI_COMPANION_SESSION_ID: "other" } });
        const { grandchild, job } = await startHanging(repo, undefined, { GEMINI_COMPANION_SESSION_ID: "ending" });
        const begun = Date.now();
        const outcome = await runScript(lifecycle, repo, ["SessionEnd"], { input: JSON.stringify({ session_id: "ending", cwd: repo }) });
        assert.equal(outcome.code, 0, outcome.stderr);
        assert.ok(Date.now() - begun < 5000);
        await until(() => !isAlive(job.agy.pid) && !isAlive(grandchild) && !isAlive(job.worker.pid));
        await until(() => jobsOf(repo).length === 1);
        assert.equal(jobsOf(repo)[0].sessionId, "other");
    });
    test("the hook commands ignore the bunfig.toml and .env of the workspace", async () => {
        const directory = newDirectory("hostile");
        const marker = path.join(directory, "marker");
        fs.writeFileSync(path.join(directory, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`);
        fs.writeFileSync(path.join(directory, "bunfig.toml"), "preload = [\"./preload.ts\"]\n");
        fs.writeFileSync(path.join(directory, ".env"), "GEMINI_PLUGIN_LANGUAGE=ja\n");
        const { hooks } = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8"));
        assert.deepEqual(Object.keys(hooks).sort(), ["SessionEnd", "SessionStart", "Stop"]);
        for (const [event, [{ hooks: [hook] }]] of Object.entries(hooks)) {
            const [program, ...args] = [...hook.command.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin).matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
            assert.equal(program, "bun", event);
            assert.ok(args[0].startsWith("--config=") && args[1] === "--no-env-file", event);
            const result = spawnSync(process.execPath, args, { cwd: directory, env, input: "{}", encoding: "utf8", windowsHide: true });
            assert.equal(result.status, 0, result.stderr);
            assert.equal(fs.existsSync(marker), false, event);
        }
    });
});
describe("host entry points", () => {
    const frontmatter = (file) => Object.fromEntries(fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n").split("---\n")[1].split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]));
    test("the job and transfer commands run only when the user types them", () => {
        for (const command of ["status", "result", "cancel", "transfer"]) {
            const file = path.join(plugin, "commands", `${command}.md`);
            assert.equal(frontmatter(file)["disable-model-invocation"], "true", command);
            assert.ok(fs.readFileSync(file, "utf8").includes(`!\`bun --config="\${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "\${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" ${command} "$ARGUMENTS"\``), command);
        }
    });
    test("the Codex plugin offers every command but transfer and does not load the Claude hooks", () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"));
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plugin, manifest.hooks), "utf8")), { hooks: {} });
        const marketplace = JSON.parse(fs.readFileSync(path.resolve(plugin, "..", "..", ".agents", "plugins", "marketplace.json"), "utf8"));
        assert.equal(path.resolve(plugin, "..", "..", marketplace.plugins[0].source.path), plugin);
        const skills = path.join(plugin, manifest.skills);
        const names = fs.readdirSync(skills);
        for (const name of names) {
            const file = path.join(skills, name, "SKILL.md");
            assert.equal(frontmatter(file).name, name);
            assert.ok(fs.readFileSync(file, "utf8").includes("(../../references/codex-runtime.md)"), name);
        }
        const commands = fs.readdirSync(path.join(plugin, "commands")).map((name) => name.replace(/\.md$/, "")).filter((name) => name !== "transfer");
        assert.deepEqual(names.filter((name) => name.startsWith("source-command-")).sort(), commands.map((name) => `source-command-${name}`).sort());
    });
});
