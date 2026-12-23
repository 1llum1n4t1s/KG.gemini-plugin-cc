#!/usr/bin/env bun
// Windows のシェルに依存せず tests/*.test.mjs を展開して実行する。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const tests = fs.readdirSync(path.join(root, "tests")).filter((name) => name.endsWith(".test.mjs")).map((name) => `./tests/${name}`).sort();
if (!tests.length) {
    console.error("No tests match tests/*.test.mjs");
    process.exitCode = 1;
}
else {
    const args = ["--no-env-file", "--no-install", "test", "--timeout=60000", ...tests];
    const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", windowsHide: true });
    if (result.error)
        console.error(result.error.message);
    process.exitCode = result.status ?? 1;
}
