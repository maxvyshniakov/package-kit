import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { withDefaults } from "../src/config.mjs";
import {
  attestationRefusal,
  attestationState,
  ciGateDecision,
  classifyRetryOutcome,
  detectStalePackageKit,
  gateRecord,
  gateStateFile,
  localContext,
  localContexts,
  parseFailedSteps,
  playwrightInstallArgs,
  publishGatePlan,
  readGateState,
  releaseGate,
  runReleaseGate,
  softwareChromium,
  statusDescription,
  validateRetryState,
} from "../src/release-gate.mjs";
import { kitRoot, tempRepository } from "./fixtures.mjs";

// The gate writes to the streams it is given; node --test reads this process's stdout.
const capture = () => {
  const lines = [];
  const stream = { write: chunk => (lines.push(String(chunk)), true) };
  return { stdout: stream, stderr: stream, output: () => lines.join("") };
};

test("release.gate defaults to local; ci is the one-line switch back", () => {
  assert.equal(withDefaults({}).release.gate, "local");
  assert.equal(releaseGate(withDefaults({})), "local");
  assert.equal(releaseGate(withDefaults({ release: { gate: "ci" } })), "ci");
  // afterCut and the gate live side by side.
  const afterCut = () => {};
  assert.equal(withDefaults({ release: { afterCut } }).release.afterCut, afterCut);
  assert.throws(() => releaseGate(withDefaults({ release: { gate: "github" } })), /release\.gate must be "local" or "ci", got "github"/);
});

test("gate ci keeps publish's old decisions exactly; gate local asks for the attestation outside Actions", () => {
  // ci: what publish did before release.gate existed.
  assert.equal(publishGatePlan({ gate: "ci", checks: "check.yml", inActions: false }), "workflow");
  assert.equal(publishGatePlan({ gate: "ci", checks: "check.yml", inActions: true }), "actions");
  assert.equal(publishGatePlan({ gate: "ci", checks: false, inActions: false }), "unchecked");
  assert.equal(publishGatePlan({ gate: "ci", checks: false, inActions: true }), "unchecked");
  // local: the attestation, whatever publish.checks says.
  assert.equal(publishGatePlan({ gate: "local", checks: "check.yml", inActions: false }), "attestation");
  assert.equal(publishGatePlan({ gate: "local", checks: false, inActions: false }), "attestation");
  // Data Grid's automated catalog release publishes inside Actions, after its
  // own check jobs: those jobs gate it, as before.
  assert.equal(publishGatePlan({ gate: "local", checks: "check.yml", inActions: true }), "actions");
});

test("the attestation is a commit status named by the platform that ran the gate, OS and architecture", () => {
  assert.equal(localContext("darwin", "arm64"), "Library checks (local, darwin-arm64)");
  // The deprecated 0.6.0 name, written beside it until the next batched minor, so a protection rule requiring it holds.
  assert.deepEqual(localContexts("darwin", "arm64"), ["Library checks (local, darwin-arm64)", "Library checks (local, macOS)"]);
  assert.deepEqual(localContexts("linux", "x64"), ["Library checks (local, linux-x64)", "Library checks (local, Linux)"]);
  assert.deepEqual(localContexts("freebsd", "x64"), ["Library checks (local, freebsd-x64)"]);
  assert.equal(localContext("linux", "x64"), "Library checks (local, linux-x64)");
  assert.equal(localContext(), `Library checks (local, ${process.platform}-${process.arch})`);
});

test("a failed post of the deprecated context only warns: the new one is recorded", async () => {
  const fixture = gateFixture();
  try {
    fixture.github.failContext = "Library checks (local, macOS)";
    const { result, output } = await fixture.gate();
    assert.equal(result, 0, output);
    assert.match(output, /recorded "Library checks \(local, darwin-arm64\)" = success/);
    assert.match(output, /warning: the deprecated "Library checks \(local, macOS\)" was not recorded/);
  } finally {
    fixture.cleanup();
  }
});

test("publish reads the newest local gate status on the commit and ignores other contexts", () => {
  const local = (state, description = state) => ({ context: "Library checks (local, macOS)", state, description });
  assert.equal(attestationState([]).state, "missing");
  assert.equal(attestationState([{ context: "ci/other", state: "success" }]).state, "missing");
  // The API lists the newest status first.
  assert.equal(attestationState([local("success", "newest"), local("failure")]).state, "passed");
  assert.equal(attestationState([local("success", "newest"), local("failure")]).status.description, "newest");
  assert.equal(attestationState([{ context: "ci/other", state: "success" }, local("failure"), local("success")]).state, "failed");
  assert.equal(attestationState([local("error")]).state, "failed");
  assert.equal(attestationState([local("pending")]).state, "pending");
  assert.equal(attestationState([{ ...local("success"), context: "Library checks (local, Linux)" }]).state, "passed");
});

test("without a passed attestation publish refuses and names the command that records one", () => {
  const sha = "a".repeat(40);
  const missing = attestationRefusal({ state: "missing" }, sha).join("\n");
  assert.match(missing, /no local release gate attestation \(Library checks \(local, …\)\) on aaaaaaa/);
  assert.match(missing, /bunx package-kit release-gate aaaaaaaaaaaa/);
  assert.match(missing, /release: \{ gate: "ci" \}/, "names the switch back");
  const failed = attestationRefusal({ state: "failed", status: { description: "Failed on mac", state: "failure" } }, sha).join("\n");
  assert.match(failed, /the local release gate failed on aaaaaaa: Failed on mac/);
});

test("a status description fits GitHub's 140 characters and points at the local log", () => {
  const description = statusDescription({ passed: true, host: "a-very-long-host-name-that-goes-on-and-on-and-on", platform: "darwin", kitVersion: "0.2.4", seconds: 3725, log: ".git/package-kit-gate/0123456789ab.log", browser: 72 });
  assert.ok(description.length <= 140, `${description.length}: ${description}`);
  assert.match(description, /^Passed on /);
  assert.match(description, /log \.git\/package-kit-gate\/0123456789ab\.log/);
  assert.match(statusDescription({ passed: true, host: "m", platform: "darwin", kitVersion: "0.2.4", seconds: 65, log: "l", browser: 72 }), /1m 5s.*72 software-GPU Chromium launches/);
  assert.match(statusDescription({ passed: false, host: "m", platform: "darwin", kitVersion: "0.2.4", seconds: 5, log: "l" }), /^Failed on m \(macOS\)/);
});

test("the deploy follows release.gate: advisory checks under local, every check passed under ci", () => {
  const needs = { check: { result: "failure" }, browser: { result: "success" } };
  assert.deepEqual(ciGateDecision({ gate: "local", needs }), { run: true, failed: ["check"] });
  assert.deepEqual(ciGateDecision({ gate: "ci", needs }), { run: false, failed: ["check"] });
  assert.deepEqual(ciGateDecision({ gate: "ci", needs: { check: { result: "success" } } }), { run: true, failed: [] });
  // A caller that passes no needs ordered the deploy itself, as before.
  assert.deepEqual(ciGateDecision({ gate: "ci", needs: {} }), { run: true, failed: [] });
  // A skipped job did not pass.
  assert.deepEqual(ciGateDecision({ gate: "ci", needs: { check: { result: "skipped" } } }), { run: false, failed: ["check"] });
});

test("package-kit ci-gate writes run=true|false for the deploy's later steps", () => {
  const repository = tempRepository({ "package-kit.config.mjs": 'export default { release: { gate: "ci" } };\n' });
  try {
    const outputFile = path.join(repository.root, "github-output");
    const run = needs => {
      fs.writeFileSync(outputFile, "");
      const result = spawnSync(process.execPath, [path.join(kitRoot, "src/cli.mjs"), "ci-gate"], { cwd: repository.root, encoding: "utf8", env: { ...process.env, PACKAGE_KIT_NEEDS: JSON.stringify(needs), GITHUB_OUTPUT: outputFile } });
      return { ...result, output: fs.readFileSync(outputFile, "utf8") };
    };
    const failed = run({ check: { result: "failure" } });
    assert.equal(failed.status, 0, failed.stderr);
    assert.equal(failed.output, "run=false\n");
    assert.match(failed.stdout, /release\.gate is "ci" and check did not pass/);
    assert.equal(run({ check: { result: "success" } }).output, "run=true\n");
    fs.writeFileSync(path.join(repository.root, "package-kit.config.mjs"), "export default {};\n");
    const advisory = run({ check: { result: "failure" } });
    assert.equal(advisory.output, "run=true\n");
    assert.match(advisory.stdout, /advisory/);
    const mode = spawnSync(process.execPath, [path.join(kitRoot, "src/cli.mjs"), "release-gate", "--mode"], { cwd: repository.root, encoding: "utf8" });
    assert.equal(mode.stdout, "local\n");
  } finally {
    repository.cleanup();
  }
});

// A repository whose `bun` logs what the gate runs, and a fake GitHub API.
function gateFixture({ verifyExit = "0", browserExit, browser = false, historical = false, extraFiles = {}, bunBody } = {}) {
  // historical: a commit from before the repository took its gate from package-kit
  // (Sid-Kit's 0.41.1): no package-kit.config.mjs, its own verify scripts.
  const baseFiles = historical ? {
    "package.json": { name: "@maxvyshniakov/example", version: "0.2.0", scripts: { verify: "node scripts/verify.mjs", "verify:browser": "node scripts/verify.mjs --browser" } },
  } : {
    "package.json": { name: "@maxvyshniakov/example", version: "0.2.0", scripts: { verify: "node scripts/verify.mjs" } },
    "package-kit.config.mjs": browser
      ? "export default { release: { slots: 1, browser: true } };\n"
      : "export default {};\n",
  };
  const repository = tempRepository({ ...baseFiles, ...extraFiles }, { git: true });
  const { root } = repository;
  repository.git("remote", "add", "origin", "https://github.com/maxvyshniakov/example.git");
  const bin = fs.mkdtempSync(path.join(path.dirname(root), "package-kit-gate-bin-"));
  const log = path.join(bin, "bun.log");
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(path.join(bin, "bun"), bunBody ? bunBody(log, quote) : `#!/bin/sh
case "$1" in
  --version) echo 1.5.0 ;;
  install) printf "install %s %s\\n" "$*" "$GITHUB_TOKEN" >> ${quote(log)}; echo installed ;;
  run) shift; printf "run %s %s\\n" "$*" "$PLAYWRIGHT_BROWSERS_PATH" >> ${quote(log)}; echo "verify output $*"; case "$*" in *--browser*|*verify:browser*) exit \${BROWSER_EXIT:-$VERIFY_EXIT} ;; *) exit $VERIFY_EXIT ;; esac ;;
esac
`, { mode: 0o755 });
  const sha = repository.git("rev-parse", "HEAD");
  const requests = [];
  const github = { commitKnown: true, statuses: [] };
  const fetch = async (url, options = {}) => {
    requests.push({ url, method: options.method ?? "GET", body: options.body && JSON.parse(options.body) });
    if (url.endsWith(`/commits/${sha}`)) return github.commitKnown ? { ok: true, status: 200, json: async () => ({ sha }) } : { ok: false, status: 422, statusText: "Unprocessable", json: async () => ({ message: `No commit found for SHA: ${sha}` }) };
    if (url.includes(`/commits/${sha}/statuses`)) return { ok: true, status: 200, json: async () => github.statuses };
    if (url.endsWith(`/statuses/${sha}`) && options.method === "POST") {
      if (!github.commitKnown) return { ok: false, status: 422, statusText: "Unprocessable", json: async () => ({ message: `No commit found for SHA: ${sha}` }) };
      if (github.failContext && JSON.parse(options.body).context === github.failContext) return { ok: false, status: 500, statusText: "Server Error", json: async () => ({ message: "boom" }) };
      github.statuses.unshift(JSON.parse(options.body));
      return { ok: true, status: 201, json: async () => ({}) };
    }
    throw new Error(`unexpected request ${url}`);
  };
  const env = {
    ...repository.env,
    PATH: `${bin}:/usr/bin:/bin`,
    GITHUB_TOKEN: "gate-token",
    VERIFY_EXIT: verifyExit,
    ...(browserExit !== undefined ? { BROWSER_EXIT: browserExit } : {}),
  };
  // The pre-push hook runs these tests under its own lease; a browsers path
  // could be set too. Neither may reach the gate under test.
  for (const name of ["SLOTFATHER_LEASE", "SLOTFATHER_COUNT", "PLAYWRIGHT_BROWSERS_PATH"]) delete env[name];
  const deps = (extra = {}) => ({ env, fetch, lease: async () => false, platform: "darwin", arch: "arm64", host: "test-mac", softwareChromium: async () => undefined, ...extra });
  const ran = () => {
    const lines = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => line.trimEnd()) : [];
    fs.rmSync(log, { force: true });
    return lines;
  };
  const config = async () => withDefaults(historical ? {} : (await import(`${path.join(root, "package-kit.config.mjs")}?${Date.now()}`)).default);
  const gate = async (args = [], extra) => {
    const streams = capture();
    const result = await runReleaseGate({ root, ...(await config()) }, args, { ...deps(extra), ...streams });
    return { result, output: streams.output() };
  };
  const cleanup = () => {
    repository.cleanup();
    fs.rmSync(bin, { recursive: true, force: true });
  };
  return { ...repository, env, sha, requests, github, gate, ran, cleanup };
}

test("the gate verifies the exact commit in a clean worktree and records a passed attestation", async () => {
  const fixture = gateFixture();
  try {
    // An uncommitted change must not reach the gate.
    fs.writeFileSync(path.join(fixture.root, "dirty.txt"), "x");
    const { result, output } = await fixture.gate();
    assert.equal(result, 0, output);
    assert.deepEqual(fixture.ran(), ["install install --frozen-lockfile gate-token", "run verify -- --release"]);
    const posts = fixture.requests.filter(request => request.method === "POST");
    assert.equal(posts.length, 2);
    assert.equal(posts[0].url, `https://api.github.com/repos/maxvyshniakov/example/statuses/${fixture.sha}`);
    assert.equal(posts[0].body.state, "success");
    assert.equal(posts[0].body.context, "Library checks (local, darwin-arm64)");
    assert.deepEqual(posts[1].body, { ...posts[0].body, context: "Library checks (local, macOS)" });
    assert.match(posts[0].body.description, new RegExp(`^Passed on test-mac \\(macOS\\).*log \\.git/package-kit-gate/${fixture.sha.slice(0, 12)}\\.log`));
    // The log holds what ran.
    const log = fs.readFileSync(path.join(fixture.root, ".git/package-kit-gate", `${fixture.sha.slice(0, 12)}.log`), "utf8");
    assert.match(log, /verify output verify -- --release/);
    assert.match(log, /release-gate: slotfather lease none/);
    assert.match(output, /no Playwright in this commit/);
    assert.match(output, /no browser checks declared/);
    // A second run finds the commit attested and runs nothing.
    fixture.requests.length = 0;
    const again = await fixture.gate();
    assert.equal(again.result, 0, again.output);
    assert.deepEqual(fixture.ran(), []);
    assert.equal(fixture.requests.filter(request => request.method === "POST").length, 0);
    assert.match(again.output, /already attested/);
  } finally {
    fixture.cleanup();
  }
});

test("the gate checks the version of the Bun its steps run, not of the one on this process's PATH", async () => {
  const fixture = gateFixture({ bunBody: (log, quote) => `#!/bin/sh
if [ "$1" = --version ]; then echo 1.4.4; else echo "$*" >> ${quote(log)}; fi
` });
  try {
    const { result, output } = await fixture.gate();
    assert.equal(result, 1, output);
    assert.match(output, /release-gate: bun 1\.4\.4 predates 1\.5\.0/);
    assert.deepEqual(fixture.ran(), []);
  } finally {
    fixture.cleanup();
  }
});

test("a failed gate records a failed status and no pass", async () => {
  const fixture = gateFixture({ verifyExit: "3" });
  try {
    const { result, output } = await fixture.gate();
    assert.equal(result, 1, output);
    const [post] = fixture.requests.filter(request => request.method === "POST");
    assert.equal(post.body.state, "failure");
    assert.match(post.body.description, /^Failed on test-mac/);
    assert.match(output, /FAIL verify --release/);
    // Nothing passed, so a second run runs everything again.
    await fixture.gate();
    assert.ok(fixture.ran().some(line => line.startsWith("run verify")));
  } finally {
    fixture.cleanup();
  }
});

test("a step whose command cannot be started fails its leg, and the gate records it", async () => {
  // A link to itself: spawn() throws ELOOP instead of emitting "error". Not ENOEXEC,
  // which glibc hands to /bin/sh, nor ENOENT, which is emitted and skipped in the PATH lookup.
  // The version check comes first, so the fake answers it and then becomes the link.
  const fixture = gateFixture({ bunBody: () => `#!/bin/sh
if [ "$1" = --version ]; then echo 1.5.0; ln -sf bun "$0"; exit 0; fi
` });
  try {
    const { result, output } = await fixture.gate();
    assert.equal(result, 1, output);
    assert.match(output, /bun: spawn ELOOP/);
    assert.match(output, /FAIL install .*exit 127/);
    const state = readGateState(path.join(fixture.root, ".git/package-kit-gate"), fixture.sha);
    assert.equal(state.failedLeg, "install");
    assert.equal(state.exitCode, 127);
    assert.equal(fixture.github.statuses[0]?.state, "failure");
  } finally {
    fixture.cleanup();
  }
});

test("a step that runs out of file descriptors fails its leg once and is no longer signalled", async () => {
  // EMFILE: spawn() returns a child without pipes that emits "error", then "close".
  const start = () => {
    const child = Object.assign(new EventEmitter(), { stdout: undefined, stderr: undefined, signals: [] });
    child.kill = signal => child.signals.push(signal);
    setImmediate(() => child.emit("error", Object.assign(new Error("spawn bun EMFILE"), { code: "EMFILE" })));
    return child;
  };
  const fixture = gateFixture();
  const before = process.listeners("SIGTERM");
  // The gate reads the load as soon as the failed step returns: between the two events.
  const run = async betweenEvents => {
    let child;
    const gate = await fixture.gate([], {
      spawn: () => (child = start()),
      loadavg: () => {
        betweenEvents();
        child.emit("close", -24, null);
        return [0, 0, 0];
      },
    });
    return { ...gate, child };
  };
  try {
    const failed = await run(() => {});
    assert.equal(failed.result, 1, failed.output);
    assert.match(failed.output, /bun: spawn bun EMFILE/);
    assert.match(failed.output, /FAIL install .*exit 127/);
    const state = readGateState(path.join(fixture.root, ".git/package-kit-gate"), fixture.sha);
    assert.equal(state.failedLeg, "install");
    assert.equal(state.exitCode, 127);
    assert.equal(fixture.github.statuses[0]?.state, "failure");

    // Only the gate's own listener: the test runner has one too.
    const stopped = await run(() => {
      for (const listener of process.listeners("SIGTERM")) if (!before.includes(listener)) listener("SIGTERM");
    });
    assert.equal(stopped.result, 143, stopped.output);
    assert.deepEqual(stopped.child.signals, []);
  } finally {
    fixture.cleanup();
  }
});

test("a commit GitHub does not have yet passes locally and is attested by the next run after the push", async () => {
  const fixture = gateFixture();
  try {
    fixture.github.commitKnown = false;
    const first = await fixture.gate();
    assert.equal(first.result, 1, first.output);
    assert.match(first.output, /GitHub does not have [0-9a-f]{12} yet/);
    assert.match(first.output, /passed.*push it, then run .*release-gate/s);
    assert.equal(fixture.ran().length, 2, "it still ran");
    fixture.github.commitKnown = true;
    const second = await fixture.gate();
    assert.equal(second.result, 0, second.output);
    assert.deepEqual(fixture.ran(), [], "a passed commit is not run again");
    assert.equal(fixture.github.statuses[0].state, "success");
    assert.match(second.output, /passed the release gate on this machine/);
  } finally {
    fixture.cleanup();
  }
});

test("--rerun runs a passed commit again and --no-attest records nothing on GitHub", async () => {
  const fixture = gateFixture();
  try {
    assert.equal((await fixture.gate(["--no-attest"])).result, 0);
    assert.equal(fixture.requests.filter(request => request.method === "POST").length, 0);
    assert.equal(fixture.ran().length, 2);
    assert.equal((await fixture.gate(["--rerun", "--no-attest"])).result, 0);
    assert.equal(fixture.ran().length, 2);
  } finally {
    fixture.cleanup();
  }
});

test("the token comes before any install", async () => {
  const fixture = gateFixture();
  try {
    const noToken = await fixture.gate([], { env: { ...fixture.env, PATH: `${path.dirname(fixture.root)}:/usr/bin:/bin`, GITHUB_TOKEN: "" }, tokenSource: () => undefined });
    assert.equal(noToken.result, 1);
    assert.match(noToken.output, /GITHUB_TOKEN/);
    assert.deepEqual(fixture.ran(), []);
  } finally {
    fixture.cleanup();
  }
});

test("browser checks run against Chromium with software compositing, and must start it", async () => {
  const fixture = gateFixture({ browser: true });
  try {
    // A commit with verify.browser and no Playwright cannot run them as CI did.
    const none = await fixture.gate(["--no-attest"]);
    assert.equal(none.result, 1, none.output);
    assert.match(none.output, /browser checks are configured, but this commit has no Playwright/);
    fixture.ran();
    let launches = 0;
    const softwareChromium = async () => ({ env: { PLAYWRIGHT_BROWSERS_PATH: "/mirror" }, summary: "gpu_compositing disabled_software", launches: () => launches, cleanup: () => {} });
    // Every Chromium of verify and the browser checks comes from the mirror.
    launches = 5;
    const passed = await fixture.gate(["--no-attest"], { softwareChromium });
    assert.equal(passed.result, 0, passed.output);
    assert.deepEqual(fixture.ran().filter(line => line.startsWith("run ")), ["run verify -- --release /mirror", "run verify -- --browser --release /mirror"]);
    assert.match(passed.output, /5 Chromium launches with --disable-gpu/);
    // Browser checks that start no Chromium through it prove nothing.
    launches = 0;
    const silent = await fixture.gate(["--no-attest", "--rerun"], { softwareChromium });
    assert.equal(silent.result, 1, silent.output);
    assert.match(silent.output, /started no Chromium through the software-compositing wrapper/);
  } finally {
    fixture.cleanup();
  }
});

test("a commit from before the kit runs its own verify and verify:browser scripts", async () => {
  const fixture = gateFixture({ historical: true });
  try {
    const softwareChromium = async () => ({ env: { PLAYWRIGHT_BROWSERS_PATH: "/mirror" }, summary: "software", launches: () => 2, cleanup: () => {} });
    const { result, output } = await fixture.gate(["--no-attest"], { softwareChromium });
    assert.equal(result, 0, output);
    assert.deepEqual(fixture.ran().filter(line => line.startsWith("run ")), ["run verify -- --release /mirror", "run verify:browser -- --release /mirror"]);
  } finally {
    fixture.cleanup();
  }
});

test("a commit the gate passed before the rename to package-kit still counts as passed", () => {
  const repository = tempRepository({ "repo-kit-gate/passed": "aaaa 12\n", "package-kit-gate/passed": "bbbb 30\n" });
  try {
    const record = gateRecord(path.join(repository.root, "package-kit-gate"));
    assert.deepEqual([...record.read()], [["aaaa", 12], ["bbbb", 30]]);
    record.add("cccc", 5);
    assert.equal(fs.readFileSync(path.join(repository.root, "package-kit-gate/passed"), "utf8"), "bbbb 30\ncccc 5\n");
    assert.equal(fs.readFileSync(path.join(repository.root, "repo-kit-gate/passed"), "utf8"), "aaaa 12\n");
  } finally {
    repository.cleanup();
  }
});

test("detectStalePackageKit flags stale loaded or installed package-kit against commit pin and bun.lock", () => {
  assert.equal(detectStalePackageKit({
    targetPackageJson: { devDependencies: { "@maxvyshniakov/package-kit": "^1.3.0" } },
    kitVersion: "1.3.0",
  }).status, "ok");

  const stalePin = detectStalePackageKit({
    targetPackageJson: { devDependencies: { "@maxvyshniakov/package-kit": "^1.4.0" } },
    kitVersion: "1.3.0",
  });
  assert.equal(stalePin.status, "stale");
  assert.equal(stalePin.targetVersion, "1.4.0");
  assert.equal(stalePin.source, "package.json");
  assert.match(stalePin.message, /bun install/);

  const staleLock = detectStalePackageKit({
    targetPackageJson: { devDependencies: { "@maxvyshniakov/package-kit": "^1.2.0" } },
    targetBunLock: '"@maxvyshniakov/package-kit": ["@maxvyshniakov/package-kit@1.3.2", ""]',
    kitVersion: "1.3.0",
  });
  assert.equal(staleLock.status, "stale");
  assert.equal(staleLock.targetVersion, "1.3.2");
  assert.equal(staleLock.source, "bun.lock");

  const newer = detectStalePackageKit({
    targetPackageJson: { devDependencies: { "@maxvyshniakov/package-kit": "1.2.0" } },
    kitVersion: "1.3.0",
  });
  assert.equal(newer.status, "newer");

  const staleNodeModules = detectStalePackageKit({
    targetPackageJson: { devDependencies: { "@maxvyshniakov/package-kit": "1.3.0" } },
    installedVersion: "1.2.0",
    kitVersion: "1.3.0",
  });
  assert.equal(staleNodeModules.status, "stale-node-modules");
  assert.match(staleNodeModules.message, /bun install/);

  assert.equal(detectStalePackageKit({
    targetPackageJson: { devDependencies: { "@maxvyshniakov/package-kit": "workspace:*" } },
    kitVersion: "1.3.0",
  }).status, "ok");

  // Nested lock entries do not shadow the top-level package-kit entry (F5).
  const nestedLock = detectStalePackageKit({
    targetPackageJson: { devDependencies: { "@maxvyshniakov/package-kit": "^1.3.0" } },
    targetBunLock: `{
      "packages": {
        "@maxvyshniakov/data-grid/@maxvyshniakov/package-kit": ["@maxvyshniakov/package-kit@1.9.0", ""],
        "@maxvyshniakov/package-kit": ["@maxvyshniakov/package-kit@1.3.0", ""]
      }
    }`,
    kitVersion: "1.3.0",
  });
  assert.equal(nestedLock.status, "ok");
  assert.equal(nestedLock.targetVersion, "1.3.0");

  // Caret range in package.json without bun.lock accepts newer compatible versions (F5).
  assert.equal(detectStalePackageKit({
    targetPackageJson: { devDependencies: { "@maxvyshniakov/package-kit": "^1.2.0" } },
    kitVersion: "1.3.0",
  }).status, "ok");

  // Prerelease loaded kit is older than stable release target (F5).
  assert.equal(detectStalePackageKit({
    targetBunLock: '"@maxvyshniakov/package-kit": ["@maxvyshniakov/package-kit@1.4.0", ""]',
    kitVersion: "1.4.0-canary.1",
  }).status, "stale");

  // When target commit differs from HEAD, hint mentions checking out or merging (F6).
  const crossRefStale = detectStalePackageKit({
    targetBunLock: '"@maxvyshniakov/package-kit": ["@maxvyshniakov/package-kit@1.4.0", ""]',
    kitVersion: "1.3.0",
    targetDiffersFromHead: true,
    targetShort: "abcdef123456",
  });
  assert.equal(crossRefStale.status, "stale");
  assert.match(crossRefStale.message, /check out or merge abcdef123456/);
});

test("release-gate refuses when loaded package-kit is older than target commit pin, and warns when newer", async () => {
  const fixture = gateFixture({
    extraFiles: {
      "package.json": {
        name: "@maxvyshniakov/example",
        version: "0.2.0",
        scripts: { verify: "package-kit verify" },
        devDependencies: { "@maxvyshniakov/package-kit": "^1.4.0" },
      },
    },
  });
  try {
    const stale = await fixture.gate(["--no-attest"], { kitVersion: "1.3.0" });
    assert.equal(stale.result, 1, stale.output);
    assert.match(stale.output, /loaded @maxvyshniakov\/package-kit 1\.3\.0 is older than target commit's pinned 1\.4\.0/);
    assert.match(stale.output, /bun install/);
    assert.deepEqual(fixture.ran(), [], "refuses before running install or verify");

    const newer = await fixture.gate(["--no-attest"], { kitVersion: "2.0.0" });
    assert.equal(newer.result, 0, newer.output);
    assert.match(newer.output, /warning: loaded @maxvyshniakov\/package-kit 2\.0\.0 is newer than target commit's pinned 1\.4\.0/);
    assert.equal(fixture.ran().length, 2);
  } finally {
    fixture.cleanup();
  }
});

test("parseFailedSteps and classifyRetryOutcome classify flaky-under-load, regression, and changed-failure", () => {
  const output = [
    "=== browser checks 1/3 timed out after 20.1s; its last 80 lines:",
    "timeout",
    "verify:",
    "  ok   lint (1.0s)",
    "  FAIL browser checks 1/3 (20.1s, timed out)",
    "  FAIL browser checks 2/3 (5.0s)",
  ].join("\n");
  assert.deepEqual(parseFailedSteps(output), ["browser checks 1/3", "browser checks 2/3"]);
  // scripts/verify.mjs and lanefather verify output formats are also parsed (F4).
  assert.deepEqual(
    parseFailedSteps("verify: FAIL tests (10.2s, exit 1)\n[FAIL] browser-checks (4.2s)\n[FAIL] lint\n"),
    ["tests", "browser-checks", "lint"],
  );

  const previous = { passed: false, failedLeg: "verify --browser", failedSteps: ["browser checks 1/3"] };
  assert.equal(classifyRetryOutcome({ previous, passed: true }).verdict, "flaky-under-load");
  assert.match(classifyRetryOutcome({ previous, passed: true }).summary, /verify --browser \[browser checks 1\/3\]/);

  const regression = classifyRetryOutcome({ previous, passed: false, failedLeg: "verify --browser", failedSteps: ["browser checks 1/3"] });
  assert.equal(regression.verdict, "regression");
  assert.match(regression.summary, /failed identically on retry/);

  const changed = classifyRetryOutcome({ previous, passed: false, failedLeg: "verify --browser", failedSteps: ["browser checks 2/3"] });
  assert.equal(changed.verdict, "changed-failure");
  assert.match(changed.summary, /browser checks 1\/3.*browser checks 2\/3/);

  // Empty-vs-empty failedSteps on a verify leg is unknown-failure, not identical regression (F2).
  const unknown = classifyRetryOutcome({
    previous: { passed: false, failedLeg: "verify --browser", failedSteps: [] },
    passed: false,
    failedLeg: "verify --browser",
    failedSteps: [],
  });
  assert.equal(unknown.verdict, "unknown-failure");

  // Low-load failure passing on retry classifies as flaky rather than flaky-under-load (F9).
  const lowLoadFlaky = classifyRetryOutcome({
    previous: { passed: false, failedLeg: "verify --browser", failedSteps: ["s1"], hostLoad: { loadavg: [0.4, 0.3, 0.2], cpus: 8 } },
    passed: true,
  });
  assert.equal(lowLoadFlaky.verdict, "flaky");

  // Retry state validation rejects stale or mismatched environment (F4).
  const baseState = {
    version: 1,
    passed: false,
    failedLeg: "verify --browser",
    updatedAt: "2026-12-08T12:00:00.000Z",
    kitVersion: "1.3.0",
    bunVersion: "1.4.4",
    platform: "darwin",
    arch: "arm64",
  };
  const now = Date.parse("2026-12-08T13:00:00.000Z");
  assert.equal(validateRetryState(baseState, { kitVersion: "1.3.0", bunVersion: "1.4.4", platform: "darwin", arch: "arm64", now }).valid, true);
  assert.equal(validateRetryState(baseState, { kitVersion: "1.4.0", bunVersion: "1.4.4", platform: "darwin", arch: "arm64", now }).valid, false);
  assert.equal(validateRetryState(baseState, { kitVersion: "1.3.0", bunVersion: "1.4.5", platform: "darwin", arch: "arm64", now }).valid, false);
  assert.equal(validateRetryState(baseState, { kitVersion: "1.3.0", bunVersion: "1.4.4", platform: "linux", arch: "arm64", now }).valid, false);
  assert.equal(validateRetryState(baseState, { kitVersion: "1.3.0", bunVersion: "1.4.4", platform: "darwin", arch: "arm64", now: now + 25 * 3600 * 1000 }).valid, false);
});

test("release-gate records failed state and --rerun-failed skips passed legs and classifies retry outcomes", async () => {
  const fixture = gateFixture({
    browser: true,
    bunBody: (log, quote) => `#!/bin/sh
case "$1" in
  --version) echo 1.5.0 ;;
  install) printf "install %s\\n" "$*" >> ${quote(log)}; echo installed ;;
  run)
    shift
    printf "run %s\\n" "$*" >> ${quote(log)}
    case "$*" in
      *--browser*)
        if [ "$BROWSER_EXIT" != "0" ]; then
          echo "=== browser checks 1/3 timed out after 20.1s; its last 80 lines:"
          echo "verify:"
          echo "  FAIL browser checks 1/3 (20.1s, timed out)"
          exit "$BROWSER_EXIT"
        fi
        echo "verify browser ok"
        exit 0
        ;;
      *)
        echo "verify release ok"
        exit "$VERIFY_EXIT"
        ;;
    esac
    ;;
esac
`,
  });
  try {
    const softwareChromium = async () => ({
      env: { PLAYWRIGHT_BROWSERS_PATH: "/mirror" },
      summary: "software",
      launches: () => 3,
      cleanup: () => {},
    });
    const recordDir = path.join(fixture.root, ".git/package-kit-gate");

    // 1. Initial run: verify --release passes, verify --browser fails.
    const first = await fixture.gate(["--no-attest"], {
      env: { ...fixture.env, VERIFY_EXIT: "0", BROWSER_EXIT: "1" },
      softwareChromium,
      loadavg: () => [6.5, 4.2, 2.1],
      cpus: () => 5,
    });
    assert.equal(first.result, 1, first.output);
    assert.deepEqual(fixture.ran().filter(line => line.startsWith("run ")), [
      "run verify -- --release",
      "run verify -- --browser --release",
    ]);
    assert.match(first.output, /failed leg: verify --browser \(steps: browser checks 1\/3\)/);
    assert.match(first.output, /--rerun-failed/);

    const statePath = gateStateFile(recordDir, fixture.sha);
    assert.ok(fs.existsSync(statePath), "state file written");
    const firstState = readGateState(recordDir, fixture.sha);
    assert.equal(firstState.passed, false);
    assert.deepEqual(firstState.passedLegs, ["verify --release"]);
    assert.equal(firstState.failedLeg, "verify --browser");
    assert.deepEqual(firstState.failedCommand, ["bun", "run", "verify", "--", "--browser", "--release"]);
    assert.deepEqual(firstState.failedSteps, ["browser checks 1/3"]);
    assert.equal(firstState.exitCode, 1);
    assert.deepEqual(firstState.hostLoad, { loadavg: [6.5, 4.2, 2.1], cpus: 5 });

    // 2. --rerun-failed when browser fails identically -> skips verify --release, classifies as regression.
    const retryFail = await fixture.gate(["--rerun-failed", "--no-attest"], {
      env: { ...fixture.env, VERIFY_EXIT: "0", BROWSER_EXIT: "1" },
      softwareChromium,
      loadavg: () => [1.1, 1.0, 0.9],
      cpus: () => 5,
    });
    assert.equal(retryFail.result, 1, retryFail.output);
    assert.deepEqual(fixture.ran().filter(line => line.startsWith("run ")), [
      "run verify -- --browser --release",
    ], "verify --release was skipped on --rerun-failed");
    assert.match(retryFail.output, /skipping verify --release/);
    assert.match(retryFail.output, /classification: regression \(verify --browser \[browser checks 1\/3\] failed identically on retry\)/);
    assert.equal(readGateState(recordDir, fixture.sha).classification.verdict, "regression");

    // 3. --rerun-failed when browser now passes after low-load failure -> skips verify --release, classifies as flaky, attests & passes.
    const retryPass = await fixture.gate(["--rerun-failed"], {
      env: { ...fixture.env, VERIFY_EXIT: "0", BROWSER_EXIT: "0" },
      softwareChromium,
      loadavg: () => [0.8, 0.7, 0.6],
      cpus: () => 5,
    });
    assert.equal(retryPass.result, 0, retryPass.output);
    assert.deepEqual(fixture.ran().filter(line => line.startsWith("run ")), [
      "run verify -- --browser --release",
    ], "verify --release was skipped on --rerun-failed");
    assert.match(retryPass.output, /classification: flaky \(retry of verify --browser \[browser checks 1\/3\] passed\)/);
    const passedState = readGateState(recordDir, fixture.sha);
    assert.equal(passedState.passed, true);
    assert.deepEqual(passedState.passedLegs, ["verify --release", "verify --browser"]);
    assert.equal(passedState.classification.verdict, "flaky");
    assert.equal(fixture.github.statuses[0].state, "success");

    // Log file preserves earlier run output on retry (F4).
    const logText = fs.readFileSync(path.join(recordDir, `${fixture.sha.slice(0, 12)}.log`), "utf8");
    assert.match(logText, /--- retry \(/);

    // 4. After a pass, `--rerun` fails under high load -> `--rerun-failed` must NOT short-circuit on `passed` record (F1),
    //    and a subsequent pass classifies as flaky-under-load (F9).
    const rerunFail = await fixture.gate(["--rerun"], {
      env: { ...fixture.env, VERIFY_EXIT: "0", BROWSER_EXIT: "1" },
      softwareChromium,
      loadavg: () => [6.5, 4.2, 2.1],
      cpus: () => 5,
    });
    assert.equal(rerunFail.result, 1, rerunFail.output);
    assert.equal(fixture.github.statuses[0].state, "failure");
    assert.deepEqual(fixture.ran().filter(line => line.startsWith("run ")), [
      "run verify -- --release",
      "run verify -- --browser --release",
    ]);

    const retryAfterPassed = await fixture.gate(["--rerun-failed"], {
      env: { ...fixture.env, VERIFY_EXIT: "0", BROWSER_EXIT: "0" },
      softwareChromium,
      loadavg: () => [0.8, 0.7, 0.6],
      cpus: () => 5,
    });
    assert.equal(retryAfterPassed.result, 0, "must actually re-run failed leg instead of re-attesting stale pass");
    assert.deepEqual(fixture.ran().filter(line => line.startsWith("run ")), [
      "run verify -- --browser --release",
    ]);
    assert.match(retryAfterPassed.output, /classification: flaky-under-load \(retry of verify --browser \[browser checks 1\/3\] passed\)/);

    // 5. --rerun and --rerun-failed are mutually exclusive (F11).
    await assert.rejects(
      () => fixture.gate(["--rerun", "--rerun-failed", "--no-attest"]),
      /choose either --rerun or --rerun-failed/,
    );
  } finally {
    fixture.cleanup();
  }
});

test("release-gate keeps the tail of long leg output so failed step summaries past 256 KiB are still parsed", async () => {
  const fixture = gateFixture({
    browser: true,
    bunBody: (log, quote) => `#!/bin/sh
case "$1" in
  --version) echo 1.5.0 ;;
  install) printf "install %s\\n" "$*" >> ${quote(log)} ;;
  run)
    shift
    printf "run %s\\n" "$*" >> ${quote(log)}
    case "$*" in
      *--browser*)
        ${JSON.stringify(process.execPath)} -e 'process.stdout.write("x".repeat(300 * 1024) + "\\nverify:\\n  FAIL browser checks 3/3 (4.0s)\\n")'
        exit 1
        ;;
      *) exit 0 ;;
    esac
    ;;
esac
`,
  });
  try {
    const softwareChromium = async () => ({
      env: { PLAYWRIGHT_BROWSERS_PATH: "/mirror" },
      summary: "software",
      launches: () => 1,
      cleanup: () => {},
    });
    const run = await fixture.gate(["--no-attest"], { softwareChromium });
    assert.equal(run.result, 1);
    const state = readGateState(path.join(fixture.root, ".git/package-kit-gate"), fixture.sha);
    assert.deepEqual(state.failedSteps, ["browser checks 3/3"]);
  } finally {
    fixture.cleanup();
  }
});

test("release-gate refuses a commit that fails package-kit migrate --check before taking a lease", async () => {
  const fixture = gateFixture({
    extraFiles: {
      "AGENTS.md": "Run `package-kit verify` and `.githooks/lane-check`.\n",
      "scripts/run-leased.mjs": "#!/usr/bin/env node\nconsole.log('drifted');\n",
    },
  });
  try {
    let leased = false;
    const { result, output } = await fixture.gate(["--no-attest"], {
      lease: async () => { leased = true; return false; },
    });
    assert.equal(result, 1, output);
    assert.equal(leased, false, "must fail pre-flight before acquiring a slotfather lease");
    assert.match(output, /failed package-kit migrate --check:/);
    assert.match(output, /AGENTS\.md:1:/);
    assert.match(output, /scripts\/run-leased\.mjs:/);
    assert.deepEqual(fixture.ran(), []);
  } finally {
    fixture.cleanup();
  }
});

test("release-gate skips 2.0 migrate --check on commits pinned to package-kit 1.x", async () => {
  const fixture = gateFixture({
    extraFiles: {
      "package.json": {
        name: "@maxvyshniakov/example",
        version: "0.2.0",
        scripts: { verify: "node scripts/verify.mjs" },
        devDependencies: { "@maxvyshniakov/package-kit": "1.3.0" },
      },
      "AGENTS.md": "Run `package-kit verify`.\n",
    },
  });
  try {
    const { result, output } = await fixture.gate(["--no-attest"], { kitVersion: "2.0.0" });
    assert.equal(result, 0, output);
    assert.doesNotMatch(output, /failed package-kit migrate --check/);
  } finally {
    fixture.cleanup();
  }
});

test("playwrightInstallArgs omits --no-shell on darwin and keeps --no-shell on non-darwin", () => {
  assert.deepEqual(playwrightInstallArgs("darwin"), ["playwright", "install", "chromium"]);
  assert.deepEqual(playwrightInstallArgs("linux"), ["playwright", "install", "--no-shell", "chromium"]);
  assert.deepEqual(playwrightInstallArgs("win32"), ["playwright", "install", "--no-shell", "chromium"]);
});

test("softwareChromium installs with headless shell on darwin, probes both binaries, and counts launches of either", async () => {
  const macChromium = "chromium-1259/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  const macShell = "chromium_headless_shell-1259/chrome-headless-shell-mac-arm64/chrome-headless-shell";
  const echoArgs = '#!/bin/sh\nprintf "%s\\n" "$@"\n';
  const browsers = tempRepository({ [macChromium]: echoArgs, [macShell]: echoArgs });
  for (const file of [macChromium, macShell]) fs.chmodSync(path.join(browsers.root, file), 0o755);
  const steps = [];
  const probed = [];
  let prepared;
  try {
    prepared = await softwareChromium({
      worktree: browsers.root,
      env: { PLAYWRIGHT_BROWSERS_PATH: browsers.root },
      platform: "darwin",
      step: async (label, file, args) => {
        steps.push([label, file, args]);
        return 0;
      },
      playwrightChromium: (_cwd, env) => path.join(env.PLAYWRIGHT_BROWSERS_PATH, macChromium),
      compositingStatus: async executable => {
        probed.push(executable);
        // Simulate a probe launch through the wrapper so baseline counting is exercised.
        const res = spawnSync(executable, ["--headless", "about:blank"], { encoding: "utf8" });
        assert.equal(res.status, 0, res.stderr);
        return { gpu_compositing: "disabled_software", rasterization: "disabled_software" };
      },
    });
    assert.deepEqual(steps, [["playwright", "bunx", ["playwright", "install", "chromium"]]]);
    assert.equal(probed.length, 2, "probes both full Chromium and chrome-headless-shell on darwin");
    assert.equal(probed[0], path.join(prepared.env.PLAYWRIGHT_BROWSERS_PATH, macChromium));
    assert.equal(probed[1], path.join(prepared.env.PLAYWRIGHT_BROWSERS_PATH, macShell));
    assert.match(prepared.summary, /chromium-1259 with --disable-gpu: gpu_compositing disabled_software/);
    assert.match(prepared.summary, /chromium_headless_shell-1259 with --disable-gpu: gpu_compositing disabled_software/);
    // Baseline excludes the probe launches; subsequent launches of either wrapped binary count.
    assert.equal(prepared.launches(), 0);
    assert.equal(spawnSync(path.join(prepared.env.PLAYWRIGHT_BROWSERS_PATH, macShell), ["about:blank"]).status, 0);
    assert.equal(prepared.launches(), 1);
    assert.equal(spawnSync(path.join(prepared.env.PLAYWRIGHT_BROWSERS_PATH, macChromium), ["about:blank"]).status, 0);
    assert.equal(prepared.launches(), 2);
    // A check's own launch gets the mock keychain too; the switches reported to runners stay the compositing ones.
    for (const file of [macChromium, macShell]) {
      const { stdout } = spawnSync(path.join(prepared.env.PLAYWRIGHT_BROWSERS_PATH, file), ["about:blank"], { encoding: "utf8" });
      assert.deepEqual(stdout.trim().split("\n"), ["--disable-gpu", "--use-mock-keychain", "--password-store=basic", "about:blank"]);
    }
    assert.equal(prepared.env.PACKAGE_KIT_CHROMIUM_SWITCHES, "--disable-gpu");
  } finally {
    prepared?.cleanup();
    browsers.cleanup();
  }
});

test("softwareChromium on darwin rejects when chrome-headless-shell still composites on the GPU", async () => {
  const macChromium = "chromium-1259/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  const macShell = "chromium_headless_shell-1259/chrome-headless-shell-mac-arm64/chrome-headless-shell";
  const echoArgs = '#!/bin/sh\nexit 0\n';
  const browsers = tempRepository({ [macChromium]: echoArgs, [macShell]: echoArgs });
  for (const file of [macChromium, macShell]) fs.chmodSync(path.join(browsers.root, file), 0o755);
  try {
    await assert.rejects(
      softwareChromium({
        worktree: browsers.root,
        env: { PLAYWRIGHT_BROWSERS_PATH: browsers.root },
        platform: "darwin",
        step: async () => 0,
        playwrightChromium: (_cwd, env) => path.join(env.PLAYWRIGHT_BROWSERS_PATH, macChromium),
        compositingStatus: async executable => (
          executable.includes("chromium_headless_shell")
            ? { gpu_compositing: "enabled", rasterization: "enabled" }
            : { gpu_compositing: "disabled_software", rasterization: "disabled_software" }
        ),
      }),
      /Chromium headless shell with --disable-gpu still composites on the GPU \(gpu_compositing enabled\)/,
    );
  } finally {
    browsers.cleanup();
  }
});

test("softwareChromium on linux keeps --no-shell and only probes full Chromium", async () => {
  const linuxChromium = "chromium-1259/chrome-linux64/chrome";
  const linuxShell = "chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell";
  const echoArgs = '#!/bin/sh\nexit 0\n';
  const browsers = tempRepository({ [linuxChromium]: echoArgs, [linuxShell]: echoArgs });
  for (const file of [linuxChromium, linuxShell]) fs.chmodSync(path.join(browsers.root, file), 0o755);
  const steps = [];
  const probed = [];
  let prepared;
  try {
    prepared = await softwareChromium({
      worktree: browsers.root,
      env: { PLAYWRIGHT_BROWSERS_PATH: browsers.root },
      platform: "linux",
      step: async (label, file, args) => {
        steps.push([label, file, args]);
        return 0;
      },
      playwrightChromium: (_cwd, env) => path.join(env.PLAYWRIGHT_BROWSERS_PATH, linuxChromium),
      compositingStatus: async executable => {
        probed.push(executable);
        return { gpu_compositing: "disabled_software", rasterization: "disabled_software" };
      },
    });
    assert.deepEqual(steps, [["playwright", "bunx", ["playwright", "install", "--no-shell", "chromium"]]]);
    assert.deepEqual(probed, [path.join(prepared.env.PLAYWRIGHT_BROWSERS_PATH, linuxChromium)]);
    assert.doesNotMatch(prepared.summary, /chromium_headless_shell/);
  } finally {
    prepared?.cleanup();
    browsers.cleanup();
  }
});

test("softwareChromium on darwin rejects when chrome-headless-shell is missing after install", async () => {
  const macChromium = "chromium-1259/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  const echoArgs = '#!/bin/sh\nexit 0\n';
  const browsers = tempRepository({ [macChromium]: echoArgs });
  fs.chmodSync(path.join(browsers.root, macChromium), 0o755);
  try {
    await assert.rejects(
      softwareChromium({
        worktree: browsers.root,
        env: { PLAYWRIGHT_BROWSERS_PATH: browsers.root },
        platform: "darwin",
        step: async () => 0,
        playwrightChromium: (_cwd, env) => path.join(env.PLAYWRIGHT_BROWSERS_PATH, macChromium),
        compositingStatus: async () => ({ gpu_compositing: "disabled_software", rasterization: "disabled_software" }),
      }),
      /Chromium headless shell was not found/,
    );
  } finally {
    browsers.cleanup();
  }
});
