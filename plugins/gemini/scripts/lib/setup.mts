// setup コマンド。agy の場所・サインイン・モデル・利用量を確かめて表示する。
import process from "node:process";

import { findAgy, runOwned } from "./agy.mjs";
import { CompanionError, parseCompanionArgs } from "./args.mjs";
import { PLUGIN_ROOT } from "./paths.mjs";
import { USAGE } from "./usage.mjs";

interface SetupStatus {
  authenticated: boolean;
  binary: string | null;
  version: string | null;
  models: { id: string; name: string }[];
  usage: string | null;
  detail: string | null;
  guidance: string | null;
  turnStopUnconfirmed: boolean;
}

class SetupInterrupted extends Error {
  constructor(readonly turnStopUnconfirmed: boolean) {
    super("interrupted");
  }
}

async function runAgyCommand(binary: string, args: string[]) {
  let stdout = "";
  const run = await runOwned(binary, args, { cwd: PLUGIN_ROOT, timeoutMs: 30_000, onStdout: (chunk) => { stdout += chunk; } });
  // 停止の合図は一度しか来ないので、次のコマンドへ進まずここで打ち切る。
  if (run.interrupted) throw new SetupInterrupted(run.turnStopUnconfirmed);
  const problem = run.spawnError?.message ?? (run.timedOut ? "timed out" : null);
  return { ...run, stdout, problem, ok: !problem && run.exitCode === 0 };
}

async function checkAgy(status: SetupStatus): Promise<void> {
  status.binary = findAgy(process.env, [process.cwd()]);
  const version = await runAgyCommand(status.binary, ["--version"]);
  if (version.ok) status.version = version.stdout.trim().split(/\r?\n/)[0] || null;
  const login = await runAgyCommand(status.binary, ["login", "--status"]);
  status.turnStopUnconfirmed = version.turnStopUnconfirmed || login.turnStopUnconfirmed;
  status.authenticated = login.ok;
  if (!login.ok) {
    status.detail = login.problem ?? ((login.stdout + login.stderr).trim() || `agy login --status exited with ${login.exitCode}`);
    if (!login.problem && login.exitCode === 1) status.guidance = "Sign in to agy yourself in a terminal, then run /gemini:setup again.";
    return;
  }
  const models = await runAgyCommand(status.binary, ["models"]);
  const usage = await runAgyCommand(status.binary, ["usage"]);
  status.turnStopUnconfirmed ||= models.turnStopUnconfirmed || usage.turnStopUnconfirmed;
  if (models.ok) {
    status.models = models.stdout.split(/\r?\n/).filter((line) => line.includes("\t"))
      .map((line) => ({ id: line.slice(0, line.indexOf("\t")).trim(), name: line.slice(line.indexOf("\t") + 1).trim() }));
  }
  if (usage.ok) status.usage = usage.stdout.trimEnd();
  const failed = [["models", models], ["usage", usage]] as const;
  status.detail = failed.filter(([, run]) => !run.ok).map(([name, run]) => `agy ${name} failed: ${run.problem ?? (run.stderr.trim() || `exit ${run.exitCode}`)}`).join("; ") || null;
}

function renderSetup(status: SetupStatus): string {
  const lines = [status.authenticated ? "agy is installed and signed in." : `agy setup is not complete: ${status.detail}`];
  if (status.binary) lines.push(`Executable: ${status.binary}${status.version ? ` (version ${status.version})` : ""}`);
  if (status.models.length) lines.push("", "Models:", ...status.models.map((model) => `- ${model.id}: ${model.name}`));
  if (status.usage) lines.push("", "Usage:", status.usage);
  if (status.authenticated && status.detail) lines.push("", status.detail);
  if (status.guidance) lines.push(status.guidance);
  if (status.turnStopUnconfirmed) lines.push("An agy process could not be confirmed as stopped.");
  return lines.join("\n");
}

export async function runSetup(argv: string[]): Promise<void> {
  const { options, positionals, help } = parseCompanionArgs(argv, [], ["json"]);
  if (help) { console.log(USAGE); return; }
  const status: SetupStatus = { authenticated: false, binary: null, version: null, models: [], usage: null, detail: null, guidance: null, turnStopUnconfirmed: false };
  if (positionals.length) {
    const message = `Unknown setup argument: ${positionals[0]}`;
    // setup に本文は無いので、未知の引数より後ろにある --json も指定とみなす。
    if (!options.json && !positionals.includes("--json")) throw new CompanionError(message, "invalid-arguments");
    console.log(JSON.stringify({ ...status, detail: message }, null, 2));
    process.exitCode = 1;
    return;
  }
  try {
    await checkAgy(status);
  } catch (error) {
    status.detail = (error as Error).message;
    if (error instanceof SetupInterrupted) {
      status.authenticated = false;
      status.turnStopUnconfirmed ||= error.turnStopUnconfirmed;
    }
    status.guidance = error instanceof CompanionError ? error.guidance ?? null : null;
  }
  console.log(options.json ? JSON.stringify(status, null, 2) : renderSetup(status));
  if (!status.authenticated || status.turnStopUnconfirmed) process.exitCode = 1;
}
