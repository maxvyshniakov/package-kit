#!/usr/bin/env node
// Runs a heavy command under a Slotfather lease when `slotfather` is on PATH
// and no outer lease (SLOTFATHER_LEASE) is held; otherwise runs it directly
// (e.g. on CI runners without Slotfather). Uses node:* built-ins only.
//
// Usage: node scripts/run-leased.mjs <slots|all> <cmd> [args...]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Slotfather's exit status when --wait ran out before a lease was granted.
export const WAIT_EXPIRED = 75;

const VALID_PRIORITIES = new Set(["interactive", "normal", "batch"]);

export function hasSlotfather(env = process.env) {
  return spawnSync("sh", ["-c", "command -v slotfather"], { env, stdio: "ignore" }).status === 0;
}

/** Seconds to wait for a lease before giving up, or 0 to wait indefinitely. */
export function slotWait(env = process.env) {
  const seconds = Number.parseInt(env.PACKAGE_KIT_SLOT_WAIT ?? env.SID_KIT_SLOT_WAIT ?? "", 10);
  return seconds > 0 ? seconds : 0;
}

/**
 * The project a lease runs for: the main checkout's directory (the same across
 * worktrees), else package.json's unscoped name, else the directory basename.
 */
export function projectName(cwd = process.cwd()) {
  try {
    const common = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (path.basename(common) === ".git") return path.basename(path.dirname(common));
  } catch {
    // not a git repository
  }
  try {
    const { name } = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
    if (name) return name.replace(/^@[^/]+\//, "");
  } catch {
    // no package.json
  }
  return path.basename(cwd);
}

/** What a lease is for when not specified: npm script name or command words. */
export function commandPurpose(command, env = process.env) {
  if (env.npm_lifecycle_event) return env.npm_lifecycle_event;
  const words = command.filter(word => !word.startsWith("-")).slice(0, 3).map(word => path.basename(word));
  return words.join(" ") || "command";
}

/**
 * Lease label: who and what, never a bare directory name. PACKAGE_KIT_SLOT_LABEL
 * gets the purpose appended unless it already contains a space.
 */
export function slotLabel(purpose, { env = process.env, cwd = process.cwd() } = {}) {
  const given = env.PACKAGE_KIT_SLOT_LABEL;
  if (given) return given.includes(" ") || !purpose ? given : `${given} ${purpose}`;
  return `${projectName(cwd)} ${purpose}`;
}

/** The argv that runs `command` under a lease, or `command` itself when no lease applies. */
export function leasedCommand(
  slots,
  command,
  { env = process.env, cwd = process.cwd(), slotfather = hasSlotfather(env), purpose } = {},
) {
  if (env.SLOTFATHER_LEASE || !slotfather) return command;
  const wait = slotWait(env);
  const context = [];
  if (env.PACKAGE_KIT_SLOT_PRIORITY) {
    if (!VALID_PRIORITIES.has(env.PACKAGE_KIT_SLOT_PRIORITY)) {
      throw new Error(`invalid execution priority: ${env.PACKAGE_KIT_SLOT_PRIORITY}`);
    }
    context.push("--priority", env.PACKAGE_KIT_SLOT_PRIORITY);
  }
  if (env.PACKAGE_KIT_SLOT_TICKET) context.push("--ticket", env.PACKAGE_KIT_SLOT_TICKET);
  if (env.PACKAGE_KIT_SLOT_META) {
    let metadata;
    try {
      metadata = JSON.parse(env.PACKAGE_KIT_SLOT_META);
    } catch {
      throw new Error("invalid execution metadata JSON");
    }
    if (!metadata || Array.isArray(metadata) || typeof metadata !== "object") {
      throw new Error("execution metadata must be an object");
    }
    for (const [key, value] of Object.entries(metadata)) {
      if (key === "priority" || key === "ticket" || typeof value !== "string") {
        throw new Error(`invalid execution metadata field: ${key}`);
      }
      context.push("--meta", `${key}=${value}`);
    }
  }
  if (env.PACKAGE_KIT_SLOT_YIELDABLE === "1") context.push("--yieldable");
  const label = env.PACKAGE_KIT_SLOT_LABEL && !purpose
    ? env.PACKAGE_KIT_SLOT_LABEL
    : slotLabel(purpose ?? commandPurpose(command, env), { env, cwd });
  return [
    "slotfather", "run", "-n", String(slots), "--label", label,
    ...context, ...(wait ? ["--wait", String(wait)] : []), "--", ...command,
  ];
}

/**
 * Runs `command` (argv) under a Slotfather lease when applicable; resolves to
 * the exit code (127 when the command cannot be started).
 */
export function runLeased(
  slots,
  command,
  { env = process.env, cwd = process.cwd(), input, purpose, slotfather, spawn: start = spawn } = {},
) {
  const argv = leasedCommand(slots, command, { env, cwd, purpose, ...(slotfather === undefined ? {} : { slotfather }) });
  const [file, ...args] = argv;
  const leased = argv !== command;
  let child;
  const forward = signal => {
    try {
      child?.kill(signal);
    } catch {
      // already exited
    }
  };
  const ignore = () => {};
  process.on("SIGTERM", forward);
  process.on("SIGHUP", forward);
  process.on("SIGINT", ignore);
  const release = () => {
    process.off("SIGTERM", forward);
    process.off("SIGHUP", forward);
    process.off("SIGINT", ignore);
  };
  return new Promise(resolve => {
    let settled = false;
    const finish = code => {
      if (settled) return;
      settled = true;
      release();
      resolve(code);
    };
    const notStarted = error => {
      console.error(`${file}: ${error.message}`);
      finish(127);
    };
    // spawn() reports some codes (ENOENT, EACCES) as an "error" event and
    // throws the others (ENOEXEC, ENOTDIR, E2BIG).
    try {
      child = start(file, args, {
        cwd,
        env,
        stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"],
      });
    } catch (error) {
      notStarted(error);
      return;
    }
    child.on("error", notStarted);
    child.on("close", (code, signal) => {
      if (leased && code === WAIT_EXPIRED && slotWait(env)) {
        console.error(
          `run-leased: gave up waiting for ${slots} slot(s) after ${slotWait(env)}s (slotfather status shows the queue)`,
        );
      }
      finish(code ?? 128 + (os.constants.signals[signal] ?? 1));
    });
    // No stdin when the process is out of file descriptors (EMFILE).
    if (input !== undefined) child.stdin?.end(input);
  });
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const [slots, ...command] = argv;
  const validSlots = slots === "all" || (/^[1-9]\d*$/.test(slots ?? "") && Number.isSafeInteger(Number(slots)));
  if (!validSlots || !command.length) {
    console.error("Usage: node scripts/run-leased.mjs <slots|all> <cmd> [args...]");
    return 1;
  }
  return await runLeased(slots === "all" ? "all" : Number.parseInt(slots, 10), command, options);
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`run-leased: ${error.message}`);
    process.exitCode = 1;
  }
}
