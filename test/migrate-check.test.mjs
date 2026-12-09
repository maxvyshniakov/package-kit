import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  commitMigrationIssues,
  migrateIssues,
  readRunLeasedTemplate,
  releaseAndBrowserLeasingIssues,
  RUN_LEASED_TEMPLATE_PATH,
  runLeasedIssues,
  staleAgentDocIssues,
  syncRunLeasedTemplate,
} from "../src/migrate-check.mjs";
import {
  commandPurpose,
  leasedCommand,
  runLeased,
  slotLabel,
  slotWait,
  WAIT_EXPIRED,
} from "../templates/run-leased.mjs";
import { kitRoot, rootPackageFiles, tempRepository } from "./fixtures.mjs";

test("templates/run-leased.mjs builds slotfather leases with --label and PACKAGE_KIT_SLOT_* flags", () => {
  const cwd = kitRoot;
  const cmd = ["node", "scripts/check.mjs"];
  // Already holding an outer lease or without slotfather: runs command directly.
  assert.deepEqual(leasedCommand(2, cmd, { env: { SLOTFATHER_LEASE: "lease-1" }, cwd, slotfather: true }), cmd);
  assert.deepEqual(leasedCommand(2, cmd, { env: {}, cwd, slotfather: false }), cmd);

  const env = {
    PACKAGE_KIT_SLOT_LABEL: "lane-a",
    PACKAGE_KIT_SLOT_WAIT: "45",
    PACKAGE_KIT_SLOT_PRIORITY: "interactive",
    PACKAGE_KIT_SLOT_TICKET: "pk-42",
    PACKAGE_KIT_SLOT_META: JSON.stringify({ agent: "worker", phase: "verify" }),
    PACKAGE_KIT_SLOT_YIELDABLE: "1",
    npm_lifecycle_event: "verify:browser",
  };
  assert.equal(slotWait(env), 45);
  assert.equal(slotWait({ SID_KIT_SLOT_WAIT: "30" }), 30);
  assert.equal(commandPurpose(cmd, env), "verify:browser");
  assert.equal(slotLabel("verify:browser", { env, cwd }), "lane-a verify:browser");
  assert.equal(slotLabel("verify:browser", { env: { PACKAGE_KIT_SLOT_LABEL: "lane-a custom" }, cwd }), "lane-a custom");

  const argv = leasedCommand(2, cmd, { env, cwd, slotfather: true });
  assert.deepEqual(argv, [
    "slotfather", "run", "-n", "2", "--label", "lane-a",
    "--priority", "interactive",
    "--ticket", "pk-42",
    "--meta", "agent=worker",
    "--meta", "phase=verify",
    "--yieldable",
    "--wait", "45",
    "--", "node", "scripts/check.mjs",
  ]);

  assert.throws(
    () => leasedCommand(1, cmd, { env: { PACKAGE_KIT_SLOT_PRIORITY: "urgent" }, cwd, slotfather: true }),
    /invalid execution priority/,
  );
  assert.throws(
    () => leasedCommand(1, cmd, { env: { PACKAGE_KIT_SLOT_META: "not-json" }, cwd, slotfather: true }),
    /invalid execution metadata JSON/,
  );
  assert.throws(
    () => leasedCommand(1, cmd, { env: { PACKAGE_KIT_SLOT_META: JSON.stringify({ ticket: "x" }) }, cwd, slotfather: true }),
    /invalid execution metadata field/,
  );
});

test("templates/run-leased.mjs CLI handles leasing, fallback, ENOENT -> 127, and WAIT_EXPIRED", () => {
  const repository = tempRepository({ "package.json": { name: "@maxvyshniakov/demo", version: "1.0.0" } });
  try {
    const run = (args, env = {}) => spawnSync(process.execPath, [RUN_LEASED_TEMPLATE_PATH, ...args], {
      cwd: repository.root,
      encoding: "utf8",
      env: { ...process.env, ...env },
    });

    // Invalid usage exits 1.
    const badUsage = run(["0", "true"]);
    assert.equal(badUsage.status, 1);
    assert.match(badUsage.stderr, /Usage: node scripts\/run-leased\.mjs/);

    // Direct execution when SLOTFATHER_LEASE is set.
    const direct = run(["2", process.execPath, "-e", "console.log('ok-direct')"], { SLOTFATHER_LEASE: "outer" });
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(direct.stdout.trim(), "ok-direct");

    // Missing executable returns 127 (ENOENT).
    const missing = run(["1", "definitely-no-such-binary-pk42"], { SLOTFATHER_LEASE: "outer" });
    assert.equal(missing.status, 127);
    assert.match(missing.stderr, /definitely-no-such-binary-pk42/);

    // With a fake slotfather on PATH and no SLOTFATHER_LEASE: wraps with --label and PACKAGE_KIT_SLOT_*.
    const bin = path.join(repository.root, "fake-bin");
    fs.mkdirSync(bin, { recursive: true });
    const log = path.join(repository.root, "slotfather.log");
    fs.writeFileSync(path.join(bin, "slotfather"), `#!/bin/sh
printf "%s\\n" "$*" > ${JSON.stringify(log)}
if [ "$FAKE_SLOTFATHER_EXIT" = "${WAIT_EXPIRED}" ]; then exit ${WAIT_EXPIRED}; fi
exit 0
`, { mode: 0o755 });
    const cleanPath = `${bin}:${process.env.PATH ?? ""}`;
    const leased = run(["all", "echo", "hello"], {
      PATH: cleanPath,
      SLOTFATHER_LEASE: "",
      PACKAGE_KIT_SLOT_PRIORITY: "batch",
      PACKAGE_KIT_SLOT_TICKET: "pk-42",
      PACKAGE_KIT_SLOT_WAIT: "10",
      PACKAGE_KIT_SLOT_LABEL: "",
      PACKAGE_KIT_SLOT_META: "",
      PACKAGE_KIT_SLOT_YIELDABLE: "",
      npm_lifecycle_event: "",
    });
    assert.equal(leased.status, 0, leased.stderr);
    const recorded = fs.readFileSync(log, "utf8").trim();
    assert.match(recorded, /^run -n all --label demo echo hello --priority batch --ticket pk-42 --wait 10 -- echo hello$/);

    // WAIT_EXPIRED (75) prints a clear queue message and exits 75.
    const expired = run(["1", "echo", "hello"], {
      PATH: cleanPath,
      SLOTFATHER_LEASE: "",
      PACKAGE_KIT_SLOT_WAIT: "5",
      PACKAGE_KIT_SLOT_META: "",
      PACKAGE_KIT_SLOT_YIELDABLE: "",
      FAKE_SLOTFATHER_EXIT: String(WAIT_EXPIRED),
    });
    assert.equal(expired.status, WAIT_EXPIRED);
    assert.match(expired.stderr, /gave up waiting for 1 slot\(s\) after 5s/);

    // Importing via `node -e "import(...)" somearg` does not throw ENOENT on non-path argv[1].
    const imported = spawnSync(
      process.execPath,
      ["-e", `import(${JSON.stringify(pathToFileURL(RUN_LEASED_TEMPLATE_PATH).href)}).then(() => console.log("imported-ok"))`, "nonexistent-argv1-pk42"],
      { cwd: repository.root, encoding: "utf8" },
    );
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout.trim(), "imported-ok");
  } finally {
    repository.cleanup();
  }
});

test("templates/run-leased.mjs forwards SIGTERM/SIGHUP and ignores SIGINT to avoid double delivery", async () => {
  const child = new EventEmitter();
  const killed = [];
  child.kill = signal => { killed.push(signal); };
  const beforeSigterm = process.listenerCount("SIGTERM");
  const beforeSighup = process.listenerCount("SIGHUP");
  const beforeSigint = process.listenerCount("SIGINT");

  const promise = runLeased(1, ["echo", "hi"], {
    slotfather: false,
    spawn: () => child,
  });

  process.emit("SIGTERM", "SIGTERM");
  process.emit("SIGHUP", "SIGHUP");
  process.emit("SIGINT", "SIGINT");
  assert.deepEqual(killed, ["SIGTERM", "SIGHUP"]);

  child.emit("close", 0, null);
  assert.equal(await promise, 0);
  assert.equal(process.listenerCount("SIGTERM"), beforeSigterm);
  assert.equal(process.listenerCount("SIGHUP"), beforeSighup);
  assert.equal(process.listenerCount("SIGINT"), beforeSigint);
});

test("staleAgentDocIssues catches removed 1.x references and hooks sync ownership claims without false positives", () => {
  const stale = [
    "# Agent guide",
    "Run `package-kit verify` before pushing.",
    "Managed hooks include `.githooks/lane-check`.",
    "Run `package-kit lane-check` or `package-kit-lane`.",
    "Heavy jobs use `package-kit heavy 2 bun test`.",
    "Run `package-kit checks` for browser tests.",
    "`package-kit hooks sync` owns `.githooks/pre-push` and",
    "`.githooks/reference-transaction`.",
    "Edit `repo-kit.config.mjs`.",
  ].join("\n");
  const issues = staleAgentDocIssues("AGENTS.md", stale);
  assert.ok(issues.some(issue => issue.includes("AGENTS.md:2:") && issue.includes("package-kit verify")), issues.join("\n"));
  assert.ok(issues.some(issue => issue.includes("AGENTS.md:3:") && issue.includes(".githooks/lane-check")), issues.join("\n"));
  assert.ok(issues.some(issue => issue.includes("AGENTS.md:4:") && issue.includes("package-kit lane-check")), issues.join("\n"));
  assert.ok(issues.some(issue => issue.includes("AGENTS.md:5:") && issue.includes("package-kit heavy")), issues.join("\n"));
  assert.ok(issues.some(issue => issue.includes("AGENTS.md:6:") && issue.includes("package-kit checks")), issues.join("\n"));
  assert.ok(issues.some(issue => issue.includes("AGENTS.md:7:") && issue.includes("package-kit hooks sync")), issues.join("\n"));
  assert.ok(issues.some(issue => issue.includes("AGENTS.md:9:") && issue.includes("repo-kit")), issues.join("\n"));

  const clean = [
    "# Agent guide",
    "Run `bun run verify` or `lanefather verify`.",
    "`lanefather hooks sync` owns `.githooks/pre-push` and `.githooks/reference-transaction`.",
    "(`.githooks/pre-push` and `.githooks/reference-transaction` are managed by `lanefather hooks sync` (`package-kit hooks sync` manages package-specific hooks such as `commit-msg` when configured).)",
    "Run `lanefather hooks sync` (for `pre-push` and `reference-transaction`), `bunx package-kit hooks sync` (for package-kit managed hooks).",
    "`package-kit hooks sync` never replaces `.githooks/pre-push`.",
    "The removed `package-kit verify` no longer exists.",
    "package-kit checks that the changelog is up to date.",
    "Keep a green lane-check receipt before promoting.",
  ].join("\n");
  assert.deepEqual(staleAgentDocIssues("AGENTS.md", clean), []);
});

test("runLeasedIssues passes on canonical template and flags drifted or incomplete scripts", () => {
  const template = readRunLeasedTemplate();
  assert.deepEqual(runLeasedIssues(template), []);
  assert.deepEqual(runLeasedIssues(template.replaceAll("\n", "\r\n")), []);

  const stripped = "#!/usr/bin/env node\nconsole.log('handwritten');\n";
  const missingIssues = runLeasedIssues(stripped);
  assert.equal(missingIssues.length, 1);
  assert.match(missingIssues[0], /--label/);
  assert.match(missingIssues[0], /PACKAGE_KIT_SLOT_LABEL/);
  assert.match(missingIssues[0], /ENOENT -> exit 127/);
  assert.match(missingIssues[0], /SLOTFATHER_LEASE/);

  const tweaked = `${template}\n// local tweak\n`;
  const driftIssues = runLeasedIssues(tweaked);
  assert.equal(driftIssues.length, 1);
  assert.match(driftIssues[0], /differs from @maxvyshniakov\/package-kit's canonical templates\/run-leased\.mjs/);
  assert.doesNotMatch(driftIssues[0], /\(missing:/);

  // Wrapper delegating to a local helper omits the misleading `(missing: ...)` list.
  const delegated = "#!/usr/bin/env node\nimport { main } from './lib/run-leased-helper.mjs';\nawait main();\n";
  const delegatedIssues = runLeasedIssues(delegated);
  assert.equal(delegatedIssues.length, 1);
  assert.match(delegatedIssues[0], /differs from @maxvyshniakov\/package-kit's canonical templates\/run-leased\.mjs/);
  assert.doesNotMatch(delegatedIssues[0], /\(missing:/);
});

test("releaseAndBrowserLeasingIssues enforces explicit release.slots and leased browser scripts", () => {
  // Minimal repo without browser or multi-slot scripts passes without release.slots.
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { verify: "node scripts/verify.mjs" } },
    rawConfig: {},
  }), []);

  // Browser verification without explicit release.slots and without leasing fails both checks.
  const bad = releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { "verify:browser": "node scripts/verify.mjs --browser", "check:browser": "bun scripts/browser.mjs" } },
    rawConfig: {},
    readFile: () => "console.log('unleased');\n",
  });
  assert.equal(bad.length, 3, bad.join("\n"));
  assert.match(bad[0], /release\.slots is not set explicitly/);
  assert.match(bad[1], /scripts\["verify:browser"\].*without a Slotfather lease/);
  assert.match(bad[2], /scripts\["check:browser"\].*without a Slotfather lease/);

  // Self-leasing scripts/verify.mjs + explicit release.slots passes.
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { "verify:browser": "node scripts/verify.mjs --browser" } },
    rawConfig: { release: { slots: 2 } },
    readFile: file => (file === "scripts/verify.mjs" ? "import { leaseSelf } from './lib/verify-slotfather.mjs';\n" : null),
  }), []);

  // run-leased.mjs wrapper passes when scripts/run-leased.mjs exists, fails when absent.
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { "verify:browser": "node scripts/run-leased.mjs 1 node scripts/verify.mjs --browser" } },
    rawConfig: { release: { slots: 1 } },
    readFile: file => (file === "scripts/run-leased.mjs" ? readRunLeasedTemplate() : null),
  }), []);
  const missingWrapper = releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { "verify:browser": "node scripts/run-leased.mjs 1 node scripts/verify.mjs --browser" } },
    rawConfig: { release: { slots: 1 } },
    readFile: () => null,
  });
  assert.equal(missingWrapper.length, 1);
  assert.match(missingWrapper[0], /scripts\/run-leased\.mjs, which does not exist/);

  // rawConfigText mode handles nested braces in release (e.g. afterCut) before slots.
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { "verify:browser": "lanefather verify --suites browser" } },
    rawConfigText: "export default { release: { afterCut({ root }) { return root; }, slots: 2 } };\n",
  }), []);

  // rawConfigText handles URLs with `//`, quoted keys, braces inside strings, and variable indirection (fails open).
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { "verify:browser": "lanefather verify --suites browser" } },
    rawConfigText: 'export default { release: { url: "https://example.com", slots: 2 } };\n',
  }), []);
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { "verify:browser": "lanefather verify --suites browser" } },
    rawConfigText: 'export default { "release": { "slots": 2 } };\n',
  }), []);
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { "verify:browser": "lanefather verify --suites browser" } },
    rawConfigText: 'export default { release: { note: "has } brace", slots: 2 } };\n',
  }), []);
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { "verify:browser": "lanefather verify --suites browser" } },
    rawConfigText: "const release = { slots: 2 };\nexport default { release };\n",
  }), []);

  // release.browser runs inside release-gate's own release.slots lease, so it does not require self-leasing.
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: { scripts: {} },
    rawConfig: { release: { slots: 2, browser: ["bun", "run", "test:browser"] } },
  }), []);
  const releaseBrowserNoSlots = releaseAndBrowserLeasingIssues({
    packageJson: { scripts: {} },
    rawConfig: { release: { browser: ["bun", "run", "test:browser"] } },
  });
  assert.equal(releaseBrowserNoSlots.length, 1, releaseBrowserNoSlots.join("\n"));
  assert.match(releaseBrowserNoSlots[0], /release\.slots is not set explicitly/);

  // Leading VAR=... env prefixes and `bun run <file>` are recognized in isLeasedCommand.
  assert.deepEqual(releaseAndBrowserLeasingIssues({
    packageJson: {
      scripts: {
        "verify:browser": "NODE_ENV=test bun run verify:browser:inner",
        "verify:browser:inner": "lanefather verify --suites browser",
        "check:browser": "CI=1 bun run scripts/verify.mjs --browser",
      },
    },
    rawConfig: { release: { slots: 1 } },
    readFile: file => (file === "scripts/verify.mjs" ? "import { leaseSelf } from './lib/verify.mjs';\n" : null),
  }), []);

  // Multi-slot scripts with two-digit counts starting with 1 (e.g. 12) require explicit release.slots.
  const twelveSlots = releaseAndBrowserLeasingIssues({
    packageJson: { scripts: { heavy: "node scripts/run-leased.mjs 12 bun test" } },
    rawConfig: {},
  });
  assert.equal(twelveSlots.length, 1, twelveSlots.join("\n"));
  assert.match(twelveSlots[0], /release\.slots is not set explicitly/);
});

test("migrateIssues and syncRunLeasedTemplate work end-to-end on consumer fixtures and package-kit itself", async () => {
  // package-kit itself passes migrate --check.
  assert.deepEqual(await migrateIssues(kitRoot), []);

  // Dirty consumer fails on stale docs, drifted run-leased.mjs, and missing release.slots.
  const dirty = tempRepository(rootPackageFiles({
    "AGENTS.md": "Run `package-kit verify` and `.githooks/lane-check`.\n",
    "docs/agents/checks.md": "`package-kit hooks sync` owns `.githooks/pre-push`.\n",
    "scripts/run-leased.mjs": "#!/usr/bin/env node\nconsole.log('drifted');\n",
    "package.json": {
      name: "@maxvyshniakov/demo",
      version: "1.0.0",
      scripts: {
        "verify:browser": "node scripts/run-leased.mjs 1 node scripts/verify.mjs --browser",
      },
    },
    "package-kit.config.mjs": "export default {};\n",
  }), { git: true });
  try {
    const fsIssues = await migrateIssues(dirty.root);
    assert.ok(fsIssues.some(i => i.includes("AGENTS.md:1:")), fsIssues.join("\n"));
    assert.ok(fsIssues.some(i => i.includes("docs/agents/checks.md:1:")), fsIssues.join("\n"));
    assert.ok(fsIssues.some(i => i.includes("scripts/run-leased.mjs:")), fsIssues.join("\n"));
    assert.ok(fsIssues.some(i => i.includes("release.slots is not set explicitly")), fsIssues.join("\n"));

    const sha = dirty.git("rev-parse", "HEAD");
    const commitIssues = commitMigrationIssues(dirty.root, sha);
    assert.equal(commitIssues.length, fsIssues.length);

    // Syncing template fixes scripts/run-leased.mjs cleanly and idempotently.
    assert.deepEqual(syncRunLeasedTemplate(dirty.root), { path: "scripts/run-leased.mjs", changed: true });
    assert.deepEqual(syncRunLeasedTemplate(dirty.root), { path: "scripts/run-leased.mjs", changed: false });
    fs.writeFileSync(path.join(dirty.root, "AGENTS.md"), "Run `lanefather verify`.\n");
    fs.writeFileSync(path.join(dirty.root, "docs/agents/checks.md"), "`lanefather hooks sync` owns `.githooks/pre-push`.\n");
    fs.writeFileSync(path.join(dirty.root, "package-kit.config.mjs"), "export default { release: { slots: 1 } };\n");
    assert.deepEqual(await migrateIssues(dirty.root), []);
  } finally {
    dirty.cleanup();
  }
});
