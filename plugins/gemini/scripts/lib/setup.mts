// setup コマンド。agy の場所・サインイン・モデル・利用量を確かめて表示する。
import process from "node:process";

import { findAgy, runOwned } from "./agy.mjs";
import { CompanionError, parseCompanionArgs } from "./args.mjs";
import { t } from "./i18n.mjs";
import { PLUGIN_ROOT } from "./paths.mjs";
import { readReviewGate, resolveWorkspace, writeReviewGate } from "./state.mjs";
import { usage } from "./usage.mjs";

interface SetupStatus {
  authenticated: boolean;
  binary: string | null;
  version: string | null;
  models: { id: string; name: string }[];
  usage: string | null;
  detail: string | null;
  guidance: string | null;
  turnStopUnconfirmed: boolean;
  /** このワークスペースで、停止時の自動レビューが有効か。 */
  reviewGateEnabled: boolean;
  actionsTaken: string[];
}

class SetupInterrupted extends Error {
  constructor(readonly turnStopUnconfirmed: boolean) {
    super(t("setup.interrupted"));
  }
}

async function runAgyCommand(binary: string, args: string[]) {
  let stdout = "";
  const run = await runOwned(binary, args, { cwd: PLUGIN_ROOT, timeoutMs: 30_000, onStdout: (chunk) => { stdout += chunk; } });
  // 停止の合図は一度しか来ないので、次のコマンドへ進まずここで打ち切る。
  if (run.interrupted) throw new SetupInterrupted(run.turnStopUnconfirmed);
  const problem = run.spawnError?.message ?? (run.timedOut ? t("setup.timed_out") : null);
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
    status.detail = login.problem ?? ((login.stdout + login.stderr).trim() || t("setup.exit_code", { command: "login --status", code: login.exitCode ?? "none" }));
    if (!login.problem && login.exitCode === 1) status.guidance = t("guide.sign_in_setup");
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
  status.detail = failed.filter(([, run]) => !run.ok).map(([name, run]) => t("setup.command_failed", { command: name, detail: run.problem ?? (run.stderr.trim() || `exit ${run.exitCode}`) })).join("; ") || null;
}

function renderSetup(status: SetupStatus): string {
  const lines = [...status.actionsTaken, status.authenticated ? t("setup.ready") : t("setup.incomplete", { detail: status.detail })];
  if (status.binary) lines.push(t("setup.executable", { path: status.binary }) + (status.version ? ` ${t("setup.version", { version: status.version })}` : ""));
  lines.push(t("setup.gate_state", { state: status.reviewGateEnabled ? t("setup.on") : t("setup.off") }));
  if (status.models.length) lines.push("", t("setup.models"), ...status.models.map((model) => `- ${model.id}: ${model.name}`));
  if (status.usage) lines.push("", t("setup.usage"), status.usage);
  if (status.authenticated && status.detail) lines.push("", status.detail);
  if (status.guidance) lines.push(status.guidance);
  if (status.turnStopUnconfirmed) lines.push(t("setup.stop_unconfirmed"));
  return lines.join("\n");
}

export async function runSetup(argv: string[]): Promise<void> {
  const { options, positionals: given, help } = parseCompanionArgs(argv, [], ["json", "enable-review-gate", "disable-review-gate"]);
  // ホストは、引数が無いときに空の 1 引数を渡すことがある。
  const positionals = given.filter((argument) => argument.trim());
  if (help) { console.log(usage()); return; }
  const status: SetupStatus = { authenticated: false, binary: null, version: null, models: [], usage: null, detail: null, guidance: null, turnStopUnconfirmed: false, reviewGateEnabled: false, actionsTaken: [] };
  const enable = Boolean(options["enable-review-gate"]);
  const disable = Boolean(options["disable-review-gate"]);
  if (positionals.length || (enable && disable)) {
    const message = positionals.length ? t("err.setup_argument", { argument: positionals[0] }) : t("err.gate_both");
    // setup に本文は無いので、未知の引数より後ろにある --json も指定とみなす。
    if (!options.json && !positionals.includes("--json")) throw new CompanionError(message, "invalid-arguments");
    console.log(JSON.stringify({ ...status, detail: message }, null, 2));
    process.exitCode = 1;
    return;
  }
  try {
    const workspace = resolveWorkspace(process.cwd());
    if (enable || disable) {
      writeReviewGate(workspace, enable);
      status.actionsTaken.push(t(enable ? "setup.gate_enabled" : "setup.gate_disabled", { workspace }));
    }
    status.reviewGateEnabled = readReviewGate(workspace);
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
