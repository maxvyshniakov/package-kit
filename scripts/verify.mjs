#!/usr/bin/env node
// Package-Kit's own verification script, run by `bun run verify [-- --release]`
// locally and on CI runners without requiring Lanefather on PATH.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const release = process.argv.includes("--release");
const testFiles = fs.readdirSync(path.join(root, "test"))
  .filter(file => file.endsWith(".test.mjs"))
  .sort()
  .map(file => path.join("test", file));

const steps = [
  ["changelogs", [process.execPath, ["src/cli.mjs", "check-changelogs", ...(release ? ["--release"] : [])]]],
  ["kit check", [process.execPath, ["src/cli.mjs", "check"]]],
  ["test hygiene", [process.execPath, ["src/cli.mjs", "test-hygiene"]]],
  ["tests", [process.execPath, ["--test", ...testFiles]]],
  ["packed consumer", [process.execPath, ["src/cli.mjs", "packed-consumer"]]],
];

const started = Date.now();
for (const [name, [cmd, args]] of steps) {
  const stepStart = Date.now();
  console.log(`\n== ${name}`);
  const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  const seconds = ((Date.now() - stepStart) / 1000).toFixed(1);
  if (result.status !== 0) {
    console.error(`\nverify: FAIL ${name} (${seconds}s, exit ${result.status ?? 1})`);
    process.exitCode = result.status || 1;
    process.exit();
  }
  console.log(`  ok   ${name} (${seconds}s)`);
}

console.log(`\nverify: passed all ${steps.length} steps in ${((Date.now() - started) / 1000).toFixed(1)}s`);
