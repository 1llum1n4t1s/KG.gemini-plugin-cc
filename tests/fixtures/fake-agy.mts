#!/usr/bin/env bun
// テスト用の agy。引数・cwd・stdin を記録し、シナリオどおりにイベントや副作用を出す。
import fs from "node:fs";
import process from "node:process";
import { spawn } from "node:child_process";

interface Scenario {
  events?: unknown[];
  writeFiles?: string[];
  /** JPEG の先頭バイトを持つファイルを書く。 */
  writeImages?: string[];
  exitCode?: number;
  /** 指定すると孫プロセスの pid をここへ書き、終了せずに待つ。 */
  hangPidFile?: string;
  loginExit?: number;
  /** 指定すると --version が pid をここへ書いて待ち続け、その後のコマンドは <指定>.next を残す。 */
  versionPidFile?: string;
  stderr?: string;
}

if (process.env.FAKE_AGY_CHILD) {
  setInterval(() => {}, 1000);
} else {
  const scenario: Scenario = JSON.parse(fs.readFileSync(process.env.FAKE_AGY_SCENARIO!, "utf8"));
  const args = process.argv.slice(2);
  if (scenario.versionPidFile && args[0] !== "--version") fs.writeFileSync(`${scenario.versionPidFile}.next`, "");
  if (args[0] === "login") {
    console.log(scenario.loginExit ? "Not logged in" : "Logged in");
    process.exitCode = scenario.loginExit ?? 0;
  } else if (args[0] === "--version") {
    if (scenario.versionPidFile) {
      fs.writeFileSync(scenario.versionPidFile, String(process.pid));
      setInterval(() => {}, 1000);
    } else {
      console.log("9.9.9");
    }
  } else if (args[0] === "models") {
    console.log("fake-model-low\tFake Model (Low)\nfake-model-high\tFake Model (High)");
  } else if (args[0] === "usage") {
    console.log("Quota remaining: 42%");
  } else {
    let stdin = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) stdin += chunk;
    fs.writeFileSync(process.env.FAKE_AGY_RECORD!, JSON.stringify({ args, cwd: process.cwd(), files: fs.readdirSync(process.cwd()), stdin }));
    for (const file of scenario.writeFiles ?? []) fs.writeFileSync(file, "written by fake agy\n");
    for (const file of scenario.writeImages ?? []) fs.writeFileSync(file, Buffer.from("ffd8ffe000104a4649460001", "hex"));
    for (const event of scenario.events ?? []) process.stdout.write(`${JSON.stringify(event)}\n`);
    if (scenario.stderr) process.stderr.write(scenario.stderr);
    if (scenario.hangPidFile) {
      // POSIX では bun にスクリプトを渡し直す。コンパイルした exe は自分自身がスクリプトを含む。
      const child = spawn(process.execPath, process.platform === "win32" ? [] : [process.argv[1]!], {
        env: { ...process.env, FAKE_AGY_CHILD: "1" }, stdio: ["ignore", "inherit", "inherit"]
      });
      fs.writeFileSync(scenario.hangPidFile, String(child.pid));
      setInterval(() => {}, 1000);
    } else {
      process.exitCode = scenario.exitCode ?? 0;
    }
  }
}
