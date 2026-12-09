import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { REMOVED_COMMANDS } from "../src/cli.mjs";
import { kitRoot, rootPackageFiles, tempRepository } from "./fixtures.mjs";

const cli = (args, { cwd = os.tmpdir(), env = {} } = {}) => spawnSync(process.execPath, [path.join(kitRoot, "src/cli.mjs"), ...args], {
  encoding: "utf8", cwd, env: { ...process.env, ...env },
});

for (const command of ["tls", "adopt", "rust"]) {
  test(`package-kit ${command} exits 1 and says it was removed and what to do instead`, () => {
    const result = cli([command, "--json"]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `${REMOVED_COMMANDS[command]}\n`);
    assert.match(result.stderr, new RegExp(`^package-kit ${command} was removed in 0\\.10\\.0: `));
  });
}

test("removed non-package commands friction, file-budget, check file-budget, and serve exit 1 with guidance", () => {
  const cases = [
    [["friction", "help"], "friction", /mastack friction/],
    [["file-budget", "--all"], "file-budget", /project script or repository linter/],
    [["check", "file-budget"], "file-budget", /project script or repository linter/],
    [["serve", "."], "serve", /HTTP server or project script/],
  ];
  for (const [args, key, pattern] of cases) {
    const result = cli(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assert.equal(result.stderr, `${REMOVED_COMMANDS[key]}\n`, args.join(" "));
    assert.match(result.stderr, pattern, args.join(" "));
  }
});

test("removed duplicate verify, hooks, and workflow helper commands exit 1 with guidance", () => {
  const cases = [
    [["verify"], "verify", /lanefather verify/],
    [["pre-push"], "pre-push", /lanefather hooks sync/],
    [["heavy", "1", "true"], "heavy", /slotfather run/],
    [["checks"], "checks", /actions\/browser-checks/],
    [["verified-tree"], "verified-tree", /verified-tree\.yml/],
  ];
  for (const [args, key, pattern] of cases) {
    const result = cli(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assert.equal(result.stderr, `${REMOVED_COMMANDS[key]}\n`, args.join(" "));
    assert.match(result.stderr, pattern, args.join(" "));
  }
});

test("help lists no removed command", () => {
  const result = cli(["help"]);
  assert.equal(result.status, 0);
  for (const command of Object.keys(REMOVED_COMMANDS)) {
    assert.doesNotMatch(result.stdout, new RegExp(`^ {2}${command}\\b`, "m"), command);
  }
  assert.match(result.stdout, /^ {2}shoot </m);
  assert.match(result.stdout, /^ {2}migrate --check\b/m);
  assert.match(result.stdout, /^ {2}migrate --sync\b/m);
  assert.match(result.stdout, /^ {2}publish \[--resume\]$/m);
  assert.match(result.stdout, /^ {2}publish --prerelease <preid> --dist-tag <tag> \[--ref <ref>\] \[--dry-run\]$/m);
});

test("publish --prerelease validates its options and routes valid flags to runPrerelease", () => {
  const repository = tempRepository(rootPackageFiles(), { git: true });
  try {
    const latest = cli(["publish", "--prerelease", "integration", "--dist-tag", "latest"], { cwd: repository.root });
    assert.equal(latest.status, 1);
    assert.match(latest.stderr, /--dist-tag cannot be "latest"/);

    const unpaired = cli(["publish", "--dry-run"], { cwd: repository.root });
    assert.equal(unpaired.status, 1);
    assert.match(unpaired.stderr, /--prerelease and --dist-tag must be given together/);

    const mixed = cli(["publish", "--resume", "--prerelease", "integration", "--dist-tag", "integration"], { cwd: repository.root });
    assert.equal(mixed.status, 1);
    assert.match(mixed.stderr, /--resume cannot be combined with prerelease/);

    // Valid flags route into runPrerelease (refusing unresolvable --ref cleanly).
    const badRef = cli(["publish", "--prerelease", "integration", "--dist-tag", "integration", "--ref", "nonexistent-ref"], { cwd: repository.root });
    assert.equal(badRef.status, 1);
    assert.match(badRef.stderr, /could not resolve nonexistent-ref to a full commit SHA/);
  } finally {
    repository.cleanup();
  }
});

test("a config with an unknown or removed key fails the command with the key's path", () => {
  const repository = tempRepository(rootPackageFiles({ "package-kit.config.mjs": "export default { publish: { checkss: 'x' }, verify: {}, rust: {} };\n" }));
  try {
    const result = cli(["check-changelogs"], { cwd: repository.root });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^package-kit: package-kit\.config\.mjs:\n {2}unknown key publish\.checkss; did you mean publish\.checks\?/);
    assert.match(result.stderr, /\n {2}verify: package-kit verify was removed in 2\.0\.0/);
    assert.match(result.stderr, /\n {2}rust: package-kit rust was removed in 0\.10\.0/);
  } finally {
    repository.cleanup();
  }
});

test("package-kit migrate --check fails on drifted run-leased.mjs and passes after migrate --sync", () => {
  const repository = tempRepository(rootPackageFiles({
    "AGENTS.md": "Run `bun run verify`.\n",
    "scripts/run-leased.mjs": "#!/usr/bin/env node\nconsole.log('old');\n",
  }));
  try {
    const badArgs = cli(["migrate"], { cwd: repository.root });
    assert.equal(badArgs.status, 1);
    assert.match(badArgs.stderr, /Usage: package-kit <command>/);

    const failed = cli(["migrate", "--check"], { cwd: repository.root });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /package-kit migrate --check:/);
    assert.match(failed.stderr, /scripts\/run-leased\.mjs:/);

    const synced = cli(["migrate", "--sync"], { cwd: repository.root });
    assert.equal(synced.status, 0, synced.stderr);
    assert.match(synced.stdout, /wrote scripts\/run-leased\.mjs/);

    const passed = cli(["migrate", "--check"], { cwd: repository.root });
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /package-kit migrate --check: ok/);
  } finally {
    repository.cleanup();
  }
});
