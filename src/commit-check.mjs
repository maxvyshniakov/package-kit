// Shared machinery for verifying an exact commit in a clean temporary worktree,
// used by `release-gate`. Policy (attestation, Chromium) stays in the caller.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { CONFIG_FILE } from "./config.mjs";
import { cleanEnvironment, git } from "./git.mjs";

export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

export function signalExitCode(signal) {
  return 128 + (os.constants.signals[signal] ?? 0);
}

/**
 * Captures SIGINT/SIGTERM/SIGHUP, forwards SIGTERM/SIGHUP (and optionally
 * SIGINT) to the currently tracked child process, and removes its listeners
 * on `dispose()`.
 */
export function trapSignals({ target = process, forwardInterrupt = false } = {}) {
  let stopped;
  let current;
  const forward = signal => {
    stopped = signal;
    current?.kill(signal);
  };
  const onInterrupt = () => {
    stopped = "SIGINT";
    if (forwardInterrupt) current?.kill("SIGINT");
  };
  target.on("SIGTERM", forward);
  target.on("SIGHUP", forward);
  target.on("SIGINT", onInterrupt);
  return {
    get stopped() { return stopped; },
    exitCode: () => (stopped ? signalExitCode(stopped) : 0),
    track: child => { current = child; },
    dispose: () => {
      current = undefined;
      target.off("SIGTERM", forward);
      target.off("SIGHUP", forward);
      target.off("SIGINT", onInterrupt);
    },
  };
}

function readPackageScripts(worktree) {
  const manifest = path.join(worktree, "package.json");
  return fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")).scripts ?? {} : {};
}

const LANEFATHER_STEPS_RE = /^\s*\[\[checks\.steps\]\]\s*(?:#.*)?$/m;

function readLanefatherToml(worktree) {
  const file = path.join(worktree, ".lanefather.toml");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function isLanefatherVerifyScript(script) {
  return typeof script === "string" && /\blanefather\s+verify\b/.test(script);
}

function verifyFromScripts(worktree, scripts, release) {
  if (scripts.verify) {
    // lanefather verify does not accept --release; forward it only to release-aware verify scripts.
    const passRelease = release && !isLanefatherVerifyScript(scripts.verify);
    return ["bun", ["run", "verify", ...(passRelease ? ["--", "--release"] : [])]];
  }
  if (LANEFATHER_STEPS_RE.test(readLanefatherToml(worktree))) return ["lanefather", ["verify"]];
  if (fs.existsSync(path.join(worktree, "scripts/verify.mjs"))) return ["node", ["scripts/verify.mjs", ...(release ? ["--release"] : [])]];
  return undefined;
}

/** The command that verifies a checked-out commit, or undefined when it predates any gate. */
export function verifyCommand(worktree, release = false) {
  return verifyFromScripts(worktree, readPackageScripts(worktree), release);
}

function acceptsReleaseFlag(script) {
  return typeof script === "string"
    && !/(?:&&|\|\||;)/.test(script)
    && /\b(?:package-kit|repo-kit)\s+verify\b|\bscripts\/verify\.mjs\b/.test(script);
}

async function readRawCommitConfig(worktree) {
  const file = path.join(worktree, CONFIG_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    return (await import(pathToFileURL(file).href)).default ?? {};
  } catch (error) {
    throw new Error(`failed to load ${CONFIG_FILE} in commit worktree: ${error?.message ?? error}`, { cause: error });
  }
}

/**
 * The commands that verify a checked-out commit: `{ release, browser }` as
 * `[file, args]`, `browser` undefined when it declares no browser checks.
 * Supports modern `package.json` scripts, `.lanefather.toml`, `release.browser`
 * in `package-kit.config.mjs`, and historical 1.x commits with `verify.browser`.
 */
export async function verifyCommands(worktree) {
  const scripts = readPackageScripts(worktree);
  const commitConfig = await readRawCommitConfig(worktree);
  const configuredBrowser = commitConfig?.release?.browser;
  const legacyConfigBrowser = Boolean(commitConfig?.verify?.browser);
  let browser;
  if (Array.isArray(configuredBrowser) && configuredBrowser.length >= 1) {
    browser = [configuredBrowser[0], configuredBrowser.slice(1)];
  } else if (scripts["verify:browser"]) {
    const appendRelease = !isLanefatherVerifyScript(scripts["verify:browser"])
      && (legacyConfigBrowser || acceptsReleaseFlag(scripts["verify:browser"]));
    browser = ["bun", ["run", "verify:browser", ...(appendRelease ? ["--", "--release"] : [])]];
  } else if (legacyConfigBrowser || configuredBrowser === true) {
    browser = isLanefatherVerifyScript(scripts.verify)
      ? ["lanefather", ["verify", "--suites", "browser"]]
      : ["bun", ["run", "verify", "--", "--browser", "--release"]];
  }
  return { release: verifyFromScripts(worktree, scripts, true), browser };
}

/**
 * Checks out `sha` in a detached temporary worktree, invokes `run(worktree)`,
 * and always removes the worktree and directory afterward. Works with both
 * synchronous and async `run` callbacks.
 */
export function withCommitWorktree(root, sha, run, { prefix = "package-kit-check-", env = cleanEnvironment() } = {}) {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanup = () => {
    spawnSync("git", ["worktree", "remove", "--force", worktree], { cwd: root, env, stdio: "ignore" });
    fs.rmSync(worktree, { recursive: true, force: true });
  };
  let result;
  try {
    git(root, "worktree", "add", "--detach", worktree, sha, { env });
    result = run(worktree);
  } catch (error) {
    cleanup();
    throw error;
  }
  if (result && typeof result.then === "function") return result.finally(cleanup);
  cleanup();
  return result;
}

/**
 * A line-oriented passed-commit record under `dir/name` (plus optional `legacy`
 * filenames read for backwards compatibility). `parse` maps a line to
 * `[key, value]`; `format` turns `(key, value)` back into a line.
 */
export function passedRecord(dir, name, { legacy = [], parse = line => [line, true], format = key => String(key) } = {}) {
  const file = path.join(dir, name);
  const read = () => {
    const entries = new Map();
    for (const candidate of [...legacy, name]) {
      const full = path.join(dir, candidate);
      if (!fs.existsSync(full)) continue;
      for (const line of fs.readFileSync(full, "utf8").split("\n")) {
        if (!line) continue;
        const [key, value] = parse(line);
        entries.set(key, value);
      }
    }
    return entries;
  };
  return {
    file,
    read,
    keys: () => new Set(read().keys()),
    has: key => read().has(key),
    get: key => read().get(key),
    add: (key, value) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(file, `${format(key, value)}\n`);
    },
  };
}
