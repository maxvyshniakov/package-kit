#!/usr/bin/env node
// Package-Kit's own verification script, run by `bun run verify [-- --release]`
// locally and on CI runners without requiring Lanefather on PATH.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const release = process.argv.includes("--release");
const STEP_TIMEOUT_MS = 5 * 60 * 1000;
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

let activeChild = null;
let interruptedSignal = null;
const onSignal = signal => {
  interruptedSignal = signal;
  if (activeChild) {
    try { activeChild.kill(signal); } catch {}
  }
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, onSignal);

function runStep(name, [cmd, args]) {
  return new Promise(resolve => {
    const stepStart = Date.now();
    console.log(`\n== ${name}`);
    const child = spawn(cmd, args, { cwd: root, stdio: "inherit" });
    activeChild = child;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
    }, STEP_TIMEOUT_MS);
    child.on("error", error => {
      clearTimeout(timer);
      activeChild = null;
      console.error(`${cmd}: ${error.message}`);
      resolve({ code: 127, signal: null, timedOut, seconds: ((Date.now() - stepStart) / 1000).toFixed(1) });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      activeChild = null;
      resolve({ code, signal, timedOut, seconds: ((Date.now() - stepStart) / 1000).toFixed(1) });
    });
  });
}

const started = Date.now();
try {
  for (const [name, command] of steps) {
    if (interruptedSignal) {
      process.exitCode = 128 + (os.constants.signals[interruptedSignal] ?? 1);
      break;
    }
    const { code, signal, timedOut, seconds } = await runStep(name, command);
    if (code !== 0) {
      const reason = timedOut
        ? `timed out after ${seconds}s`
        : signal
          ? `signal ${signal}`
          : `exit ${code ?? 1}`;
      console.error(`\nverify: FAIL ${name} (${seconds}s, ${reason})`);
      process.exitCode = signal
        ? 128 + (os.constants.signals[signal] ?? 1)
        : (code || 1);
      break;
    }
    console.log(`  ok   ${name} (${seconds}s)`);
  }
  if (!process.exitCode) {
    console.log(`\nverify: passed all ${steps.length} steps in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
} finally {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(signal, onSignal);
}
