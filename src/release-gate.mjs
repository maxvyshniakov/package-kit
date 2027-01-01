// The release gate: what `package-kit publish` requires before it publishes a
// commit. package-kit.config.mjs chooses it with one line:
//
//   release: { gate: "local" }   (the default) a local run of `package-kit release-gate`
//                                on that commit, recorded as a commit status
//   release: { gate: "ci" }      the checks workflow (publish.checks) passed on that commit
//
// `package-kit release-gate [<ref>]` (default HEAD) runs the gate in a clean
// temporary worktree of the exact commit, under one slotfather lease: a frozen
// install, `verify --release`, and `verify --browser --release` when the repository
// declares browser checks, with every Playwright Chromium started with software
// compositing (chromium.mjs), as on the Linux CI runner. The result goes to GitHub as the commit status "Library checks
// (local, <os>-<arch>)" (darwin-arm64: verified-tree counts it only for that platform), with a short summary that names the local log
// (.git/package-kit-gate/<sha>.log). A commit that passed is recorded in
// .git/package-kit-gate/passed and is not run again; the next run only records the
// status it could not (a commit GitHub did not have yet). Per-commit outcomes are
// written to .git/package-kit-gate/<sha>.state.json. --rerun runs the full gate
// again; --rerun-failed retries from the failed leg, skipping already-passed legs,
// and classifies the retry outcome; --no-attest records nothing on GitHub.
//
// The workflows stay. Under gate "local" they are advisory: publish does not
// wait for them, and the Storybook deploy (`package-kit ci-gate`) runs whatever
// they concluded. Under gate "ci" publish waits for the checks workflow and the
// deploy runs only after every job it needs passed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SOFTWARE_SWITCHES, chromiumHeadlessShellFor, compositingStatus, defaultBrowsersPath, keychainSwitches, playwrightChromium, shadowBrowsers, softwareCompositing } from "./chromium.mjs";
import { passedRecord, trapSignals, verifyCommands, withCommitWorktree } from "./commit-check.mjs";
import { cleanEnvironment, commonGitDir, gitResult, gitRunner } from "./git.mjs";
import { client as githubClient, repositoryOf } from "./github.mjs";
import { compareVersions, isStableVersion, satisfiesRange } from "./semver.mjs";
import { leaseSelf } from "./lease.mjs";
import { commitMigrationIssues } from "./migrate-check.mjs";
import { TOKEN_HINT, resolveToken } from "./token.mjs";
import { KIT_VERSION, bunTooOld, localBunVersion } from "./toolchain.mjs";

export { verifyCommands as gateCommands };

export const GATES = ["local", "ci"];
const CONTEXT_PREFIX = "Library checks (local";
const PLATFORM_NAMES = { darwin: "macOS", linux: "Linux", win32: "Windows" };
const PACKAGE_KIT_NAME = "@maxvyshniakov/package-kit";
const PIN_VERSION = /^(?:>=|[~^=])?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const LOCK_VERSION = /["']@maxvyshniakov\/package-kit["']\s*:\s*\[\s*["']@maxvyshniakov\/package-kit@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)["']/;
const STEP_OUTPUT_CAP = 256 * 1024;
const STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function compareKitVersions(a, b) {
  const cmp = compareVersions(a, b, { lenient: true });
  if (cmp !== 0 || a === b) return cmp;
  const aPre = a.includes("-");
  const bPre = b.includes("-");
  if (aPre !== bPre) return aPre ? -1 : 1;
  return a < b ? -1 : 1;
}

function matchesPinRange(pinSpec, version) {
  if (!pinSpec || !isStableVersion(version)) return false;
  try {
    return satisfiesRange(pinSpec.trim(), version);
  } catch {
    return false;
  }
}

/**
 * Checks whether the currently loaded package-kit (or root node_modules)
 * differs from the version pinned by the target commit's bun.lock/package.json.
 */
export function detectStalePackageKit({
  targetPackageJson,
  targetBunLock,
  installedVersion,
  kitVersion = KIT_VERSION,
  targetDiffersFromHead = false,
  targetShort = "",
} = {}) {
  let manifest = targetPackageJson;
  if (typeof manifest === "string") {
    try { manifest = JSON.parse(manifest); } catch { manifest = null; }
  }
  const lockMatch = typeof targetBunLock === "string" ? LOCK_VERSION.exec(targetBunLock) : null;
  const lockVersion = lockMatch?.[1] ?? null;
  const pinSpec = manifest?.devDependencies?.[PACKAGE_KIT_NAME]
    ?? manifest?.dependencies?.[PACKAGE_KIT_NAME]
    ?? manifest?.optionalDependencies?.[PACKAGE_KIT_NAME];
  const pinMatch = typeof pinSpec === "string" ? PIN_VERSION.exec(pinSpec.trim()) : null;
  const pinVersion = pinMatch?.[1] ?? null;
  const targetVersion = lockVersion ?? pinVersion;
  const source = lockVersion ? "bun.lock" : pinVersion ? "package.json" : null;
  if (!targetVersion) {
    return { status: "ok", targetVersion: null, kitVersion, installedVersion: installedVersion ?? null, source: null };
  }
  const syncHint = targetDiffersFromHead
    ? `check out or merge ${targetShort || "the target commit"} and run \`bun install\` so root node_modules matches the target commit`
    : "run `bun install` so root node_modules matches the target commit";
  const kitCmp = compareKitVersions(kitVersion, targetVersion);
  if (kitCmp < 0) {
    return {
      status: "stale",
      targetVersion,
      kitVersion,
      installedVersion: installedVersion ?? null,
      source,
      message: `loaded ${PACKAGE_KIT_NAME} ${kitVersion} is older than target commit's pinned ${targetVersion} (${source}); ${syncHint}`,
    };
  }
  if (kitCmp > 0 && !(source === "package.json" && matchesPinRange(pinSpec, kitVersion))) {
    return {
      status: "newer",
      targetVersion,
      kitVersion,
      installedVersion: installedVersion ?? null,
      source,
      message: `loaded ${PACKAGE_KIT_NAME} ${kitVersion} is newer than target commit's pinned ${targetVersion} (${source})`,
    };
  }
  if (installedVersion) {
    const installedCmp = compareKitVersions(installedVersion, targetVersion);
    if (installedCmp < 0) {
      return {
        status: "stale-node-modules",
        targetVersion,
        kitVersion,
        installedVersion,
        source,
        message: `root node_modules has ${PACKAGE_KIT_NAME} ${installedVersion}, older than target commit's pinned ${targetVersion} (${source}); ${syncHint}`,
      };
    }
    if (installedCmp > 0 && !(source === "package.json" && matchesPinRange(pinSpec, installedVersion))) {
      return {
        status: "warn",
        targetVersion,
        kitVersion,
        installedVersion,
        source,
        message: `root node_modules has ${PACKAGE_KIT_NAME} ${installedVersion}, differing from target commit's pinned ${targetVersion} (${source})`,
      };
    }
  }
  return { status: "ok", targetVersion, kitVersion, installedVersion: installedVersion ?? null, source };
}

function checkCommitPackageKitDrift(root, sha, { env, kitVersion, headSha }) {
  const pkgResult = gitResult(root, ["show", `${sha}:package.json`], { env, allowFailure: true });
  const lockResult = gitResult(root, ["show", `${sha}:bun.lock`], { env, allowFailure: true });
  let installedVersion;
  const installedManifest = path.join(root, "node_modules", PACKAGE_KIT_NAME, "package.json");
  if (fs.existsSync(installedManifest)) {
    try { installedVersion = JSON.parse(fs.readFileSync(installedManifest, "utf8")).version; } catch {}
  }
  return detectStalePackageKit({
    targetPackageJson: pkgResult.status === 0 ? pkgResult.stdout : null,
    targetBunLock: lockResult.status === 0 ? lockResult.stdout : null,
    installedVersion,
    kitVersion,
    targetDiffersFromHead: Boolean(headSha && headSha !== sha),
    targetShort: sha.slice(0, 12),
  });
}

/** Path to the per-commit gate outcome state file. */
export function gateStateFile(recordDir, sha) {
  return path.join(recordDir, `${sha}.state.json`);
}

/** Reads the last recorded gate state for `sha`, or null when missing or unreadable. */
export function readGateState(recordDir, sha) {
  const file = gateStateFile(recordDir, sha);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Atomically writes the gate outcome state for `sha`. */
export function writeGateState(recordDir, sha, state) {
  fs.mkdirSync(recordDir, { recursive: true });
  const file = gateStateFile(recordDir, sha);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(temp, file);
  return file;
}

/** Parses failed step names from verify output/logs (scripts/verify.mjs, lanefather verify, or legacy package-kit verify). */
export function parseFailedSteps(output) {
  if (!output) return [];
  const seen = new Set();
  const names = [];
  const add = name => {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    names.push(trimmed);
  };
  for (const line of output.split("\n")) {
    const summaryMatch = /^\s+FAIL\s+(.+?)\s+\([^)]+\)\s*$/.exec(line);
    if (summaryMatch) add(summaryMatch[1]);
    const scriptMatch = /^verify:\s+FAIL\s+(.+?)\s+\([^)]+\)\s*$/.exec(line);
    if (scriptMatch) add(scriptMatch[1]);
    const laneMatch = /^\s*\[FAIL\]\s+(.+?)(?:\s+\([^)]+\))?\s*$/.exec(line);
    if (laneMatch) add(laneMatch[1]);
    const tailMatch = /^=== (.+?) (?:failed|timed out after [^;]+);/.exec(line);
    if (tailMatch) add(tailMatch[1]);
  }
  return names;
}

/** Validates whether a saved failed state may be reused for `--rerun-failed`. */
export function validateRetryState(state, {
  kitVersion = KIT_VERSION,
  bunVersion = null,
  platform = process.platform,
  arch = process.arch,
  now = Date.now(),
  maxAgeMs = STATE_MAX_AGE_MS,
} = {}) {
  if (!state || typeof state !== "object" || state.passed || !state.failedLeg) {
    return { valid: false, reason: "no prior failed state" };
  }
  if (state.version !== 1) return { valid: false, reason: `unsupported state version ${state.version}` };
  if (state.updatedAt) {
    const parsed = Date.parse(state.updatedAt);
    if (!Number.isFinite(parsed) || now - parsed > maxAgeMs) {
      return { valid: false, reason: "prior failed state is stale" };
    }
  }
  if (state.kitVersion && kitVersion && state.kitVersion !== kitVersion) {
    return { valid: false, reason: `package-kit changed (${state.kitVersion} -> ${kitVersion})` };
  }
  if (state.bunVersion && bunVersion && state.bunVersion !== bunVersion) {
    return { valid: false, reason: `Bun changed (${state.bunVersion} -> ${bunVersion})` };
  }
  if (state.platform && platform && state.platform !== platform) {
    return { valid: false, reason: `platform changed (${state.platform} -> ${platform})` };
  }
  if (state.arch && arch && state.arch !== arch) {
    return { valid: false, reason: `arch changed (${state.arch} -> ${arch})` };
  }
  return { valid: true };
}

/**
 * Classifies a `--rerun-failed` retry against the previous failed state:
 * - `flaky-under-load` when the retry passes after a high-load (or unknown-load) verify failure
 * - `flaky` when the retry passes after an install failure or low-load failure
 * - `regression` when the retry fails identically (same leg and non-empty failed steps, or same non-verify leg)
 * - `unknown-failure` when a verify leg fails again with no parseable step names on either run
 * - `changed-failure` when the retry fails on a different leg or different steps
 */
export function classifyRetryOutcome({ previous, passed, failedLeg, failedSteps = [] } = {}) {
  if (!previous || previous.passed || !previous.failedLeg) return null;
  const formatTarget = (leg, steps) => (steps?.length ? `${leg} [${steps.join(", ")}]` : leg);
  if (passed) {
    const load1 = previous.hostLoad?.loadavg?.[0];
    const cpuCount = previous.hostLoad?.cpus;
    const lowLoad = typeof load1 === "number" && typeof cpuCount === "number" && cpuCount > 0 && load1 < cpuCount;
    const verdict = previous.failedLeg === "install" || lowLoad ? "flaky" : "flaky-under-load";
    return {
      verdict,
      summary: `retry of ${formatTarget(previous.failedLeg, previous.failedSteps)} passed`,
    };
  }
  const prevSteps = [...(previous.failedSteps ?? [])].sort();
  const currSteps = [...(failedSteps ?? [])].sort();
  const sameSteps = prevSteps.length === currSteps.length && prevSteps.every((step, index) => step === currSteps[index]);
  const isVerifyLeg = failedLeg === "verify --release" || failedLeg === "verify --browser";
  if (previous.failedLeg === failedLeg && isVerifyLeg && prevSteps.length === 0 && currSteps.length === 0) {
    return {
      verdict: "unknown-failure",
      summary: `${failedLeg} failed again (no failing step names were parsed)`,
    };
  }
  if (previous.failedLeg === failedLeg && sameSteps) {
    return {
      verdict: "regression",
      summary: `${formatTarget(failedLeg, failedSteps)} failed identically on retry`,
    };
  }
  return {
    verdict: "changed-failure",
    summary: `previous failure ${formatTarget(previous.failedLeg, previous.failedSteps)} changed to ${formatTarget(failedLeg, failedSteps)}`,
  };
}

/** The configured gate, "local" or "ci". */
export function releaseGate(config) {
  const gate = config.release?.gate ?? "local";
  if (!GATES.includes(gate)) throw new Error(`release.gate must be "local" or "ci", got ${JSON.stringify(gate)}`);
  return gate;
}

/**
 * The gate's status context names the platform that ran it, `<os>-<arch>`, as
 * verified-tree reads it: a tree counts as verified only for that platform.
 */
export function localContext(platform = process.platform, arch = process.arch) {
  return `${CONTEXT_PREFIX}, ${platform}-${arch})`;
}

/**
 * The contexts the gate records: the platform one, then the deprecated
 * `Library checks (local, macOS)` (Linux, Windows) of package-kit 0.6.0 and older,
 * so a branch protection rule that requires the old name keeps passing. The old
 * name goes in the next batched minor release.
 */
export function localContexts(platform = process.platform, arch = process.arch) {
  const legacy = PLATFORM_NAMES[platform];
  return [localContext(platform, arch), ...(legacy ? [`${CONTEXT_PREFIX}, ${legacy})`] : [])];
}

/**
 * What publish requires before it publishes: "attestation" (a passed local
 * gate status), "workflow" (the checks workflow passed), "actions" (inside
 * Actions the calling workflow orders publication after its own check jobs) or
 * "unchecked" (publish.checks: false under gate ci, with a warning). Gate ci
 * keeps the decisions publish made before release.gate existed.
 */
export function publishGatePlan({ gate, checks, inActions }) {
  if (gate === "local") return inActions ? "actions" : "attestation";
  if (checks === false) return "unchecked";
  return inActions ? "actions" : "workflow";
}

/** The newest local gate status among a commit's statuses (newest first, as the API lists them). */
export function attestationState(statuses) {
  const status = statuses.find(({ context }) => context?.startsWith(CONTEXT_PREFIX));
  if (!status) return { state: "missing" };
  const state = { success: "passed", pending: "pending" }[status.state] ?? "failed";
  return { state, status };
}

export function attestationRefusal({ state, status }, sha) {
  const short = sha.slice(0, 7);
  const reason = {
    missing: `no local release gate attestation (${CONTEXT_PREFIX}, …)) on ${short}`,
    pending: `the local release gate on ${short} has not finished: ${status?.description ?? ""}`,
    failed: `the local release gate failed on ${short}: ${status?.description ?? status?.state}`,
  }[state];
  return [
    reason,
    `  Run it on this commit: bunx package-kit release-gate ${sha.slice(0, 12)}`,
    '  (release.gate is "local"; release: { gate: "ci" } in package-kit.config.mjs waits for the checks workflow instead. README.md#release-gate)',
  ];
}

const duration = seconds => {
  const whole = Math.round(seconds);
  return whole >= 60 ? `${Math.floor(whole / 60)}m ${whole % 60}s` : `${whole}s`;
};

/** The status description: at most 140 characters, naming the host and the local log. */
export function statusDescription({ passed, host, platform, kitVersion, seconds, log, browser }) {
  const head = `${passed ? "Passed" : "Failed"} on ${host} (${PLATFORM_NAMES[platform] ?? platform}) in ${duration(seconds)}`;
  const tail = `; log ${log}`;
  const middles = [
    `, package-kit ${kitVersion}${browser ? `, ${browser} software-GPU Chromium launches` : ""}`,
    `, package-kit ${kitVersion}`,
    "",
  ];
  for (const middle of middles) {
    const text = head + middle + tail;
    if (text.length <= 140) return text;
  }
  return `${passed ? "Passed" : "Failed"} in ${duration(seconds)}${tail}`.slice(0, 140);
}

/** Whether the Storybook deploy runs: always under gate local, after every needed job passed under gate ci. */
export function ciGateDecision({ gate, needs }) {
  const failed = Object.entries(needs ?? {}).filter(([, job]) => job?.result !== "success").map(([name]) => name);
  return { run: gate === "local" || !failed.length, failed };
}

/** `package-kit ci-gate`: PACKAGE_KIT_NEEDS is the caller's toJSON(needs); writes run=true|false to GITHUB_OUTPUT. */
export function runCiGate(config, env = process.env) {
  const gate = releaseGate(config);
  let needs;
  try {
    needs = JSON.parse(env.PACKAGE_KIT_NEEDS || "{}");
  } catch {
    console.error(`PACKAGE_KIT_NEEDS is not JSON: ${env.PACKAGE_KIT_NEEDS}`);
    return 1;
  }
  const { run, failed } = ciGateDecision({ gate, needs });
  const names = failed.join(", ");
  if (gate === "local") {
    console.log(failed.length
      ? `release.gate is "local": the checks are advisory; ${names} did not pass, and this job runs anyway.`
      : 'release.gate is "local": the checks are advisory; this job runs.');
  } else {
    console.log(run ? 'release.gate is "ci": every needed job passed; this job runs.' : `release.gate is "ci" and ${names} did not pass; this job does nothing.`);
  }
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `run=${run}\n`);
  return 0;
}

/** The local gate's state on `sha`, from GitHub's statuses. */
export async function readAttestation(repository, sha, token, fetcher = fetch) {
  return attestationState(await githubClient({ token, repository, fetch: fetcher }).statuses(sha));
}

export const PASSED_RECORD = "passed";

/**
 * Commits that passed on this machine: "<sha> <seconds>" per line; sha to seconds.
 * The record of the kit before its rename to package-kit (.git/repo-kit-gate) still counts.
 */
export const gateRecord = recordDir => passedRecord(recordDir, PASSED_RECORD, {
  legacy: [path.join("..", "repo-kit-gate", PASSED_RECORD)],
  parse: line => {
    const [sha, seconds] = line.split(" ");
    return [sha, Number(seconds) || 0];
  },
  format: (sha, seconds) => `${sha} ${Math.round(seconds)}`,
});

/**
 * Arguments for `bunx playwright ...` when installing Chromium for the local
 * release gate. On macOS (`darwin`), install both full Chromium and
 * `chrome-headless-shell`; on other platforms keep `--no-shell` so Linux CI
 * stays lean.
 */
export function playwrightInstallArgs(platform = process.platform) {
  return platform === "darwin"
    ? ["playwright", "install", "chromium"]
    : ["playwright", "install", "--no-shell", "chromium"];
}

/**
 * Prepares Chromium with software compositing for a worktree: installs the
 * Chromium its Playwright pins (including `chrome-headless-shell` on macOS,
 * `--no-shell` elsewhere as browser.yml does), mirrors Playwright's browsers
 * directory with wrapped Chromium executables, and checks that the wrapped
 * browser(s) composite in software. Undefined when the commit has no
 * Playwright.
 */
export async function softwareChromium({
  worktree,
  env,
  step,
  platform = process.platform,
  playwrightChromium: resolveChromium = playwrightChromium,
  playwrightChromiumHeadlessShell: resolveHeadlessShell,
  compositingStatus: probeStatus = compositingStatus,
}) {
  if (!resolveChromium(worktree, env)) return undefined;
  const installArgs = playwrightInstallArgs(platform);
  if (await step("playwright", "bunx", installArgs) !== 0) throw new Error(`bunx ${installArgs.join(" ")} failed`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "package-kit-gate-chromium-"));
  const mirror = path.join(dir, "ms-playwright");
  const log = path.join(dir, "launches");
  fs.writeFileSync(log, "");
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const switches = [...SOFTWARE_SWITCHES, ...keychainSwitches(platform)];
    const wrapped = shadowBrowsers(defaultBrowsersPath(env, { platform }), mirror, { switches, log });
    const mirrorEnv = { ...env, PLAYWRIGHT_BROWSERS_PATH: mirror };
    const executable = resolveChromium(worktree, mirrorEnv);
    if (!wrapped.some(({ wrapper }) => wrapper === executable)) throw new Error(`Playwright's Chromium ${executable} is not one the gate wrapped; is it installed?`);
    const status = await probeStatus(executable, { platform });
    if (!softwareCompositing(status)) {
      throw new Error(`Chromium with ${SOFTWARE_SWITCHES.join(" ")} still composites on the GPU (gpu_compositing ${status.gpu_compositing})`);
    }
    const summarize = (exe, featureStatus) =>
      `${path.relative(mirror, exe).split(path.sep)[0]} with ${SOFTWARE_SWITCHES.join(" ")}: gpu_compositing ${featureStatus.gpu_compositing}, rasterization ${featureStatus.rasterization}`;
    const summaries = [summarize(executable, status)];
    if (platform === "darwin") {
      const shellExecutable = resolveHeadlessShell
        ? resolveHeadlessShell(worktree, mirrorEnv)
        : chromiumHeadlessShellFor(executable);
      if (!shellExecutable) {
        throw new Error(`Playwright's Chromium headless shell was not found after \`bunx ${installArgs.join(" ")}\` (expected sibling of ${executable})`);
      }
      if (!wrapped.some(({ wrapper }) => wrapper === shellExecutable)) {
        throw new Error(`Playwright's Chromium headless shell ${shellExecutable} is not one the gate wrapped; is it installed?`);
      }
      const shellStatus = await probeStatus(shellExecutable, { platform });
      if (!softwareCompositing(shellStatus)) {
        throw new Error(`Chromium headless shell with ${SOFTWARE_SWITCHES.join(" ")} still composites on the GPU (gpu_compositing ${shellStatus.gpu_compositing})`);
      }
      summaries.push(summarize(shellExecutable, shellStatus));
    }
    const count = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    const baseline = count();
    return {
      env: { PLAYWRIGHT_BROWSERS_PATH: mirror, PACKAGE_KIT_CHROMIUM_SWITCHES: SOFTWARE_SWITCHES.join(" ") },
      summary: summaries.join("; "),
      launches: () => count() - baseline,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function parseArguments(args) {
  const known = new Set(["--no-attest", "--rerun", "--rerun-failed"]);
  for (const arg of args) if (arg.startsWith("--") && !known.has(arg)) throw new Error(`release-gate: unknown option ${arg}`);
  const refs = args.filter(arg => !arg.startsWith("--"));
  if (refs.length > 1) throw new Error(`release-gate takes one commit, got ${refs.join(" ")}`);
  const rerun = args.includes("--rerun");
  const rerunFailed = args.includes("--rerun-failed");
  if (rerun && rerunFailed) throw new Error("release-gate: choose either --rerun or --rerun-failed");
  return {
    ref: refs[0] ?? "HEAD",
    attest: !args.includes("--no-attest"),
    rerun,
    rerunFailed,
  };
}

/** `package-kit release-gate [<ref>] [--rerun] [--rerun-failed] [--no-attest]`; resolves to the exit code. */
export async function runReleaseGate(config, args = [], deps = {}) {
  const {
    env = process.env,
    fetch: fetcher = globalThis.fetch,
    lease = leaseSelf,
    platform = process.platform,
    arch = process.arch,
    host = os.hostname().split(".")[0],
    softwareChromium: prepareChromium = softwareChromium,
    tokenSource,
    kitVersion = KIT_VERSION,
    loadavg = () => os.loadavg(),
    cpus = () => os.availableParallelism?.() ?? os.cpus().length,
    spawn: start = spawn,
    stdout = process.stdout,
    stderr = process.stderr,
  } = deps;
  const print = line => stdout.write(`${line}\n`);
  const options = parseArguments(args);
  const gitEnv = cleanEnvironment(env);
  const git = gitRunner(config.root, { env: gitEnv });
  const sha = git("rev-parse", "--verify", `${options.ref}^{commit}`);
  const short = sha.slice(0, 12);
  const gitDir = commonGitDir(config.root, gitEnv);
  const recordDir = path.join(gitDir, "package-kit-gate");
  const passedStore = gateRecord(recordDir);
  const logFile = path.join(recordDir, `${short}.log`);
  const logLabel = path.relative(path.dirname(gitDir), logFile);
  const gate = releaseGate(config);
  const [context, ...legacyContexts] = localContexts(platform, arch);
  const { token, source } = tokenSource ? { token: tokenSource() } : resolveToken(env);
  const repository = () => repositoryOf(git("remote", "get-url", "origin"));
  const github = githubClient({ token, repository, fetch: fetcher });
  const fail = lines => {
    for (const line of [lines].flat()) stderr.write(`${line}\n`);
    return 1;
  };
  if (options.attest && !token) return fail(`release-gate: GITHUB_TOKEN is not set and gh has no token; the attestation needs one with repo scope. ${TOKEN_HINT}`);
  if (gate === "ci") print(`release-gate: release.gate is "ci", so publish waits for ${config.publish.checks || "no workflow"}; this run's status is for information only.`);

  // Records `passed` as the commit's status; resolves to the exit code.
  const attest = async ({ passed, seconds, browser }) => {
    if (!options.attest) return passed ? 0 : 1;
    const description = statusDescription({ passed, host, platform, kitVersion, seconds, log: logLabel, browser });
    const posted = await github.postStatus(sha, { state: passed ? "success" : "failure", context, description });
    if (posted.ok) {
      print(`release-gate: recorded "${context}" = ${passed ? "success" : "failure"} on ${short}: ${description}`);
      // The deprecated name, for a protection rule that still requires it; publish and verified-tree need the new one only.
      for (const legacy of legacyContexts) {
        const old = await github.postStatus(sha, { state: passed ? "success" : "failure", context: legacy, description });
        if (old.ok) print(`release-gate: also recorded the deprecated "${legacy}"`);
        else stderr.write(`release-gate: warning: the deprecated "${legacy}" was not recorded (${old.message}); a protection rule requiring it will wait\n`);
      }
      return passed ? 0 : 1;
    }
    if (posted.unknownCommit) {
      return fail(passed
        ? `release-gate: ${short} passed, but GitHub does not have it yet: push it, then run bunx package-kit release-gate ${short} to record the attestation (it will not run again).`
        : `release-gate: ${short} failed; GitHub does not have it, so nothing was recorded there.`);
    }
    return fail(`release-gate: recording the status on ${short} failed: ${posted.message}`);
  };

  const latestState = readGateState(recordDir, sha);
  if (!options.rerun && passedStore.has(sha) && latestState?.passed !== false) {
    print(`release-gate: ${short} passed the release gate on this machine (${logLabel}); not running it again (--rerun does).`);
    if (!options.attest) return 0;
    const current = attestationState(await github.statuses(sha));
    if (current.state === "passed") {
      print(`release-gate: ${short} is already attested: ${current.status.context}: ${current.status.description}`);
      return 0;
    }
    return attest({ passed: true, seconds: passedStore.get(sha) });
  }

  const headSha = gitResult(config.root, ["rev-parse", "HEAD"], { env: gitEnv, allowFailure: true }).stdout?.trim() || null;
  const drift = checkCommitPackageKitDrift(config.root, sha, { env: gitEnv, kitVersion, headSha });
  if (drift.status === "stale") return fail(`release-gate: ${drift.message}.`);
  const targetIsLegacyKit = Boolean(drift.targetVersion && compareKitVersions(drift.targetVersion, "2.0.0") < 0);
  if (!targetIsLegacyKit) {
    const migrationIssues = commitMigrationIssues(config.root, sha, { env: gitEnv });
    if (migrationIssues.length) {
      return fail([
        `release-gate: ${short} failed package-kit migrate --check:`,
        ...migrationIssues.map(issue => `  ${issue}`),
      ]);
    }
  }

  if (await lease(config.release?.slots ?? 1, { env, purpose: "release-gate" })) return process.exitCode;

  if (drift.status !== "ok") stderr.write(`release-gate: warning: ${drift.message}.\n`);
  const bunVersion = localBunVersion(env);
  const tooOld = bunTooOld(bunVersion);
  if (tooOld) return fail(`release-gate: ${tooOld}.`);
  const retryCheck = options.rerunFailed
    ? validateRetryState(latestState, { kitVersion, bunVersion, platform, arch })
    : { valid: false };
  const previousState = retryCheck.valid ? latestState : null;
  const retrying = Boolean(previousState);
  const skipReleaseLeg = Boolean(
    retrying
    && Array.isArray(previousState.passedLegs)
    && previousState.passedLegs.includes("verify --release")
    && previousState.failedLeg !== "verify --release",
  );
  if (options.rerunFailed && !retrying) {
    print(`release-gate: ${retryCheck.reason} for ${short}; running full gate.`);
  }
  if (token && source && source !== "GITHUB_TOKEN") print(`release-gate: GITHUB_TOKEN unset; using ${source}.`);
  if (options.attest && !(await github.hasCommit(sha))) {
    print(`release-gate: GitHub does not have ${short} yet. The gate runs; push the commit, then run it again to record the attestation.`);
  }

  fs.mkdirSync(recordDir, { recursive: true });
  const out = fs.openSync(logFile, retrying ? "a" : "w");
  const say = (text, stream = stdout) => {
    stream.write(text);
    fs.writeSync(out, typeof text === "string" ? text : Buffer.from(text));
  };
  if (retrying) say(`\n--- retry (${new Date().toISOString()}) ---\n`);
  let stepEnv = { ...gitEnv, ...(token ? { GITHUB_TOKEN: token } : {}) };
  const signals = trapSignals();
  const started = Date.now();
  const results = [];
  const record = (name, ok, detail = "") => results.push({ name, ok, detail });
  const timed = async (name, run) => {
    const begun = Date.now();
    const code = await run();
    const elapsed = (Date.now() - begun) / 1000;
    record(name, code === 0, `${elapsed.toFixed(1)}s${code === 0 ? "" : `, exit ${code}`}`);
    return { ok: code === 0, code, seconds: elapsed };
  };
  let chromium;
  let launches;
  let lastStepOutput = "";
  const passedLegs = [];
  let failedLeg = null;
  let failedCommand = null;
  let failedSteps = [];
  let failedExitCode = 0;
  let failureLoad = null;
  let releaseSeconds = skipReleaseLeg && typeof previousState?.releaseSeconds === "number" ? previousState.releaseSeconds : null;
  try {
    return await withCommitWorktree(config.root, sha, async worktree => {
      const step = (label, file, stepArgs, extraEnv = {}) => new Promise(resolve => {
        lastStepOutput = "";
        if (signals.stopped) return resolve(1);
        say(`\n== ${label}: ${[file, ...stepArgs].join(" ")}\n`);
        const appendOutput = chunk => {
          const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          lastStepOutput += text;
          if (lastStepOutput.length > STEP_OUTPUT_CAP) lastStepOutput = lastStepOutput.slice(-STEP_OUTPUT_CAP);
        };
        // Once: a child that did not start emits "error" and then "close".
        let ended = false;
        const end = code => {
          if (ended) return;
          ended = true;
          signals.track(undefined);
          resolve(code);
        };
        const notStarted = error => {
          const line = `${file}: ${error.message}\n`;
          appendOutput(line);
          say(line, stderr);
          end(127);
        };
        // spawn() reports some codes (ENOENT, EACCES) as an "error" event and
        // throws the others (ENOEXEC, ENOTDIR, E2BIG).
        let child;
        try {
          child = start(file, stepArgs, { cwd: worktree, env: { ...stepEnv, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
        } catch (error) {
          return notStarted(error);
        }
        signals.track(child);
        // No pipes when the process is out of file descriptors (EMFILE).
        child.stdout?.on("data", chunk => { appendOutput(chunk); say(chunk); });
        child.stderr?.on("data", chunk => { appendOutput(chunk); say(chunk, stderr); });
        child.on("error", notStarted);
        child.on("close", (code, signal) => end(code ?? 128 + os.constants.signals[signal]));
      });

      say(`release-gate: ${short} (${options.ref}) in ${worktree}, package-kit ${kitVersion}, log ${logFile}\n`);
      say(`release-gate: slotfather lease ${env.SLOTFATHER_LEASE ? `${env.SLOTFATHER_LEASE} (${env.SLOTFATHER_COUNT ?? "?"} slots)` : "none"}\n`);
      const installRun = await timed("install", () => step("install", "bun", ["install", "--frozen-lockfile"]));
      let ok = installRun.ok;
      if (!ok) {
        failedLeg = "install";
        failedCommand = ["bun", "install", "--frozen-lockfile"];
        failedExitCode = installRun.code;
        failureLoad = { loadavg: loadavg(), cpus: cpus() };
      }
      let commands = {};
      if (ok) {
        try {
          commands = await verifyCommands(worktree);
          if (!commands.release) throw new Error(`${short} has no verify script: nothing to gate`);
          chromium = await prepareChromium({ worktree, env: stepEnv, step, platform });
          if (chromium) {
            stepEnv = { ...stepEnv, ...chromium.env };
            say(`\nrelease-gate: Chromium for every check: ${chromium.summary}\n`);
            record("software Chromium", true, chromium.summary);
          } else {
            say("\nrelease-gate: no Playwright in this commit, so no Chromium to start with software compositing.\n");
          }
          if (commands.browser && !chromium) {
            record("software Chromium", false, "no Playwright");
            say("release-gate: browser checks are configured, but this commit has no Playwright: the gate cannot start its Chromium with software compositing as CI did.\n", stderr);
            ok = false;
            failedLeg = "software Chromium";
            failedExitCode = 1;
          }
        } catch (error) {
          record("software Chromium", false, error.message);
          say(`release-gate: ${error.message}\n`, stderr);
          ok = false;
          failedLeg = "software Chromium";
          failedExitCode = 1;
        }
      }
      if (ok) {
        if (skipReleaseLeg) {
          say("\nrelease-gate: skipping verify --release (passed in previous run; --rerun-failed)\n");
          record("verify --release", true, "skipped (passed in previous run)");
          passedLegs.push("verify --release");
        } else {
          const releaseRun = await timed("verify --release", () => step("verify --release", ...commands.release));
          ok = releaseRun.ok;
          if (ok) {
            passedLegs.push("verify --release");
            releaseSeconds = releaseRun.seconds;
          } else {
            failedLeg = "verify --release";
            failedCommand = [commands.release[0], ...commands.release[1]];
            failedSteps = parseFailedSteps(lastStepOutput);
            failedExitCode = releaseRun.code;
            failureLoad = { loadavg: loadavg(), cpus: cpus() };
          }
        }
      }
      if (ok && commands.browser) {
        const browserRun = await timed("verify --browser", () => step("verify --browser", ...commands.browser));
        ok = browserRun.ok;
        launches = chromium.launches();
        if (!ok) {
          failedLeg = "verify --browser";
          failedCommand = [commands.browser[0], ...commands.browser[1]];
          failedSteps = parseFailedSteps(lastStepOutput);
          failedExitCode = browserRun.code;
          failureLoad = { loadavg: loadavg(), cpus: cpus() };
        } else if (launches === 0) {
          record("software Chromium launches", false, "none");
          say("release-gate: the browser checks started no Chromium through the software-compositing wrapper, so they did not run as on CI.\n", stderr);
          ok = false;
          failedLeg = "software Chromium launches";
          failedExitCode = 1;
          failureLoad = { loadavg: loadavg(), cpus: cpus() };
        } else {
          record("software Chromium launches", true, `${launches} Chromium launches with ${SOFTWARE_SWITCHES.join(" ")}`);
          passedLegs.push("verify --browser");
        }
      } else if (ok) {
        say("\nrelease-gate: no browser checks declared (verify:browser script, .lanefather.toml browser suite, or release.browser); no browser checks to run.\n");
      }
      const attemptSeconds = (Date.now() - started) / 1000;
      const totalSeconds = skipReleaseLeg && typeof releaseSeconds === "number" ? attemptSeconds + releaseSeconds : attemptSeconds;
      const passed = ok && !signals.stopped;
      const classification = !signals.stopped && retrying
        ? classifyRetryOutcome({ previous: previousState, passed, failedLeg, failedSteps })
        : null;
      say(`\nrelease-gate ${short}:\n`);
      for (const { name, ok: good, detail } of results) say(`  ${good ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}\n`);
      if (classification) say(`  classification: ${classification.verdict} (${classification.summary})\n`);
      if (!passed && !signals.stopped && failedLeg) {
        say(`  failed leg: ${failedLeg}${failedSteps.length ? ` (steps: ${failedSteps.join(", ")})` : ""}\n`);
        say(`  rerun failed leg: bunx package-kit release-gate ${short} --rerun-failed\n`);
      }
      say(`${passed ? "Passed" : signals.stopped ? `Stopped (${signals.stopped})` : "Failed"} in ${duration(attemptSeconds)}${skipReleaseLeg ? " (verify --release reused)" : ""}; log ${logFile}\n`);
      if (signals.stopped) return signals.exitCode();
      writeGateState(recordDir, sha, {
        version: 1,
        sha,
        updatedAt: new Date().toISOString(),
        kitVersion,
        bunVersion,
        platform,
        arch,
        passed,
        passedLegs,
        releaseSeconds,
        failedLeg,
        failedCommand,
        failedSteps,
        exitCode: passed ? 0 : (failedExitCode || 1),
        hostLoad: failureLoad ?? { loadavg: loadavg(), cpus: cpus() },
        classification,
      });
      if (passed) passedStore.add(sha, totalSeconds);
      return await attest({ passed, seconds: totalSeconds, browser: launches });
    }, { prefix: "package-kit-release-gate-", env: gitEnv });
  } finally {
    signals.dispose();
    chromium?.cleanup();
    fs.closeSync(out);
  }
}
