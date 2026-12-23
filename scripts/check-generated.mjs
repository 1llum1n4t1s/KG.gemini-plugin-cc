#!/usr/bin/env bun
// コミット済みの .mjs が .mts のコンパイル結果と一致することを確かめる（grok-plugin-cc から移植）。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const sourceDirectories = ["plugins/gemini/scripts", "scripts", "tests"];
// Git の改行変換を許容し、生成内容そのものを比較する。
function readNormalized(file) {
    return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}
function main() {
    const outputRoot = path.join(root, ".generated", "check");
    const require = createRequire(import.meta.url);
    const compiler = path.join(path.dirname(require.resolve("typescript/package.json")), "bin/tsc");
    const result = spawnSync(process.execPath, [compiler, "-p", "tsconfig.json", "--outDir", outputRoot, "--listEmittedFiles", "--pretty", "false"], {
        cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024
    });
    if (result.error)
        throw result.error;
    if (result.status !== 0)
        throw new Error(result.stdout + result.stderr || `TypeScript exited with ${result.status ?? result.signal}`);
    const emitted = result.stdout.split(/\r?\n/).filter((line) => line.startsWith("TSFILE: ")).map((line) => line.slice(8));
    if (!emitted.length)
        throw new Error("TypeScript emitted no files.");
    const differences = [];
    for (const generated of emitted) {
        const relative = path.relative(outputRoot, generated);
        const committed = path.join(root, relative);
        if (!fs.existsSync(committed) || readNormalized(committed) !== readNormalized(generated))
            differences.push(relative);
    }
    // 対応する .mts が無いのに残っている .mjs は、削除漏れの生成物。
    for (const directory of sourceDirectories) {
        for (const file of fs.readdirSync(path.join(root, directory), { recursive: true, encoding: "utf8" })) {
            if (file.endsWith(".mjs") && !fs.existsSync(path.join(root, directory, `${file.slice(0, -4)}.mts`)))
                differences.push(path.join(directory, file));
        }
    }
    if (differences.length)
        throw new Error(`Generated JavaScript is out of sync. Run bun run build and include the generated files:\n${differences.join("\n")}`);
    console.log(`All ${emitted.length} generated JavaScript files match TypeScript.`);
}
try {
    main();
}
catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
