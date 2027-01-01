#!/usr/bin/env bun
// package.json・Claude と Codex の plugin.json・marketplace.json の版が一致することを確かめる。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const marketplace = read(".claude-plugin/marketplace.json");
const versions: [string, unknown][] = [
  ["package.json version", read("package.json").version],
  ["plugins/gemini/.claude-plugin/plugin.json version", read("plugins/gemini/.claude-plugin/plugin.json").version],
  ["plugins/gemini/.codex-plugin/plugin.json version", read("plugins/gemini/.codex-plugin/plugin.json").version],
  [".claude-plugin/marketplace.json metadata.version", marketplace.metadata?.version],
  [".claude-plugin/marketplace.json plugins[gemini].version", marketplace.plugins?.find((plugin: { name?: string }) => plugin.name === "gemini")?.version]
];
const expected = versions[0]![1];
const mismatched = versions.filter(([, version]) => typeof version !== "string" || version !== expected);
if (mismatched.length) {
  console.error(`Version mismatch (expected ${expected}):\n${mismatched.map(([label, version]) => `${label}: ${version}`).join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`All manifest versions are ${expected}.`);
}
