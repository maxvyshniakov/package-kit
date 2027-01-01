import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { KIT_VERSION, kitReferences } from "../src/check.mjs";
import { NPM_FLOOR, NPM_RELEASE_WORKFLOW } from "../src/publish.mjs";
import { compareVersions } from "../src/semver.mjs";
import { BUN_VERSION } from "../src/token.mjs";
import { isolatedGitEnv, kitRoot, rootPackageFiles, tempRepository } from "./fixtures.mjs";

const workflowsDir = path.join(kitRoot, ".github/workflows");
const read = file => fs.readFileSync(file, "utf8");
const reusable = ["verify.yml", "browser.yml", "deploy-storybook.yml", "release.yml", "update-package-kit.yml"];
const action = read(path.join(kitRoot, "actions/setup-bun/action.yml"));
const actionFiles = fs.readdirSync(path.join(kitRoot, "actions")).map(dir => path.join(kitRoot, "actions", dir, "action.yml"));
const npmAction = path.join(kitRoot, "actions/npm-publish/action.yml");
const npmTemplate = path.join(kitRoot, "docs/templates", NPM_RELEASE_WORKFLOW);

test("the reusable workflows run only when called", () => {
  for (const file of reusable) {
    const text = read(path.join(workflowsDir, file));
    assert.match(text, /^on:\n {2}workflow_call:\n/m, file);
    assert.doesNotMatch(text, /^ {2}(push|pull_request|workflow_dispatch|schedule):/m, file);
  }
});

test("every reusable workflow sets up Bun through the action at this release's tag", () => {
  for (const file of reusable) {
    const references = kitReferences(read(path.join(workflowsDir, file)));
    assert.ok(references.some(({ target }) => target === "actions/setup-bun"), file);
    for (const { ref } of references) assert.equal(ref, `v${KIT_VERSION}`, file);
    assert.doesNotMatch(read(path.join(workflowsDir, file)), /oven-sh\/setup-bun/, `${file} must not bypass the action, which pins the Bun floor`);
  }
});

const releaseArgs = "RELEASE_ARGS: ${{ (github.ref == 'refs/heads/main' || github.base_ref == 'main') && '--release' || '' }}";

test("verify.yml passes --release for main and pull requests into main only", () => {
  const text = read(path.join(workflowsDir, "verify.yml"));
  assert.ok(text.includes(releaseArgs));
  assert.match(text, /exec slotfather run -n "\$SLOTS" "\$\{WAIT_ARGS\[@\]\}" -- sh -c 'bun run verify -- \$RELEASE_ARGS \$VERIFY_ARGS'\n/);
  assert.match(text, /args:\n(?:\s+\w.*\n)*?\s+default: ""\n/, "args must not default to --release");
});

test("verify.yml checks out one commit unless the caller asks for history", () => {
  const text = read(path.join(workflowsDir, "verify.yml"));
  assert.match(text, /fetch-depth:\n(?:\s+\w.*\n)*?\s+default: 1\n/);
  assert.match(text, / {8}uses: maxvyshniakov\/package-kit\/actions\/safe-checkout@v[\d.]+\n {8}with:\n {10}fetch-depth: \$\{\{ inputs\.fetch-depth \}\}\n/);
});

test("package-kit's own main checks use the current action and ordinary verification", () => {
  const text = read(path.join(workflowsDir, "check.yml"));
  assert.match(text, /- uses: \.\/actions\/setup-bun\n/);
  assert.ok(!text.includes(releaseArgs));
  assert.match(text, /- run: bun run verify\n/);
  assert.match(text, /cancel-in-progress: \$\{\{ github.event_name == 'pull_request' \}\}/);
  assert.match(text, /workflow_dispatch:/);
});

test("browser.yml builds once and runs every check after it in one job, under one lease", () => {
  const browser = read(path.join(workflowsDir, "browser.yml"));
  assert.match(browser, /uses: maxvyshniakov\/package-kit\/actions\/browser-checks@v[\d.]+\n/);
  assert.match(browser, /checks: \$\{\{ inputs\.checks \}\}\n/);
  // A job per check built Storybook once per check: three builds at once broke
  // Sid-Kit 0.41.1's checks on a self-hosted runner with a 10 GiB cap.
  assert.doesNotMatch(browser, /matrix:/, "one job, one build");
  assert.match(browser, /name: \$\{\{ join\(fromJSON\(inputs\.checks\)\.\*\.name, ' \+ '\) \}\}\n/, "the job is named by its checks");
  assert.doesNotMatch(browser, /- run: eval "\$BUILD"\n/, "the build must not run outside the lease");
  assert.doesNotMatch(browser, /package-kit (?:heavy|checks)\b/, "browser.yml must not call removed CLI commands");
  for (const file of ["verify.yml", "browser.yml"]) {
    const text = read(path.join(workflowsDir, file));
    assert.match(text, /\n      slot-wait:\n/, file);
    assert.match(text, /PACKAGE_KIT_SLOT_WAIT: \$\{\{ inputs\.slot-wait \}\}\n/, file);
  }
  const browserChecksAction = read(path.join(kitRoot, "actions/browser-checks/action.yml"));
  assert.match(browserChecksAction, /exec slotfather run -n "\$SLOTS"/);
  assert.match(browserChecksAction, /CHECKS_SCRIPT: \$\{\{ github\.action_path \}\}\/checks\.mjs/);
  assert.ok(fs.existsSync(path.join(kitRoot, "actions/browser-checks/checks.mjs")));
});

test("every heavy step of the reusable workflows runs under a lease of the whole runner by default", () => {
  const leased = {
    "verify.yml": /exec slotfather run -n "\$SLOTS" "\$\{WAIT_ARGS\[@\]\}" -- sh -c 'bun run verify -- \$RELEASE_ARGS \$VERIFY_ARGS'\n/,
    "deploy-storybook.yml": /exec slotfather run -n "\$SLOTS" "\$\{WAIT_ARGS\[@\]\}" -- sh -c 'bun run build && bun run storybook:build'\n/,
    "browser.yml": /uses: maxvyshniakov\/package-kit\/actions\/browser-checks@v[\d.]+\n/,
    "release.yml": /exec slotfather run -n "\$SLOTS" "\$\{WAIT_ARGS\[@\]\}" -- sh -c 'eval "\$COMMAND"'\n/,
  };
  for (const [file, step] of Object.entries(leased)) {
    const text = read(path.join(workflowsDir, file));
    assert.match(text, step, file);
    assert.match(text, /\n      slots:\n(?:        .*\n)*?        type: string\n        default: all\n/, `${file}: slots defaults to all`);
    assert.doesNotMatch(text, /package-kit (?:heavy|checks)\b/, `${file} must not invoke removed heavy/checks commands`);
    // Nothing heavy outside the lease: no build or check as a step of its own.
    assert.doesNotMatch(text, /- run: (bun run (build|storybook:build|storybook:prepare-deploy)|eval "\$(BUILD|CHECK|COMMAND)")\n/, `${file} runs a heavy step outside the lease`);
  }
  // prepare-deploy installs and builds the retained releases' Storybooks: heavy.
  assert.match(read(path.join(workflowsDir, "deploy-storybook.yml")), /exec slotfather run -n "\$SLOTS" "\$\{WAIT_ARGS\[@\]\}" -- bun run storybook:prepare-deploy\n/);
  // verify.yml leases directly via slotfather run instead of dead PACKAGE_KIT_VERIFY_SLOTS.
  assert.doesNotMatch(read(path.join(workflowsDir, "verify.yml")), /PACKAGE_KIT_VERIFY_SLOTS/);
});

test("third-party actions are pinned by commit SHA", () => {
  const files = [...fs.readdirSync(workflowsDir).map(file => path.join(workflowsDir, file)), ...actionFiles, npmTemplate];
  for (const file of files) {
    for (const [, target] of read(file).matchAll(/(?<!\w)uses: ([^\s]+)/g)) {
      if (target.startsWith("./") || target.startsWith("maxvyshniakov/package-kit/")) continue;
      assert.match(target, /@[0-9a-f]{40}$/, `${path.basename(file)}: ${target}`);
    }
  }
});

test("the action installs the Bun the kit requires, then runs bun install and nothing else", () => {
  assert.match(action, new RegExp(`bun-version:\\n(?: {4}.*\\n)*? {4}default: "${BUN_VERSION.replaceAll(".", "\\.")}"`));
  const steps = action.slice(action.indexOf("  steps:\n")).split("\n").filter(line => /^ {4}- /.test(line));
  assert.equal(steps.length, 2, steps.join("\n"));
  assert.match(steps[0], /^ {4}- uses: oven-sh\/setup-bun@/);
  assert.equal(steps[1], "    - if: inputs.install == 'true'");
  assert.match(action, /run: bun install --frozen-lockfile/);
});

test("no action or workflow runs the removed TLS gate", () => {
  const files = [
    ...fs.readdirSync(workflowsDir).map(file => path.join(workflowsDir, file)),
    ...fs.readdirSync(path.join(kitRoot, "actions")).map(dir => path.join(kitRoot, "actions", dir, "action.yml")),
  ];
  for (const file of files) assert.doesNotMatch(read(file), /tls-gate|package-kit tls\b/, path.relative(kitRoot, file));
});

test("inputs reach shell commands through the environment, not through expressions", () => {
  for (const file of [...reusable.map(name => path.join(workflowsDir, name)), ...actionFiles]) {
    const text = read(file);
    // A step's `run:` line, and the lines of each `run: |` block.
    const commands = [
      ...[...text.matchAll(/run: (?!\|\n)(.+)/g)].map(match => match[1]),
      ...[...text.matchAll(/^( *)run: \|\n((?:\1 {2,}.*\n)*)/gm)].map(match => match[2]),
    ];
    assert.ok(commands.length, file);
    for (const command of commands) {
      assert.doesNotMatch(command, /\$\{\{/, `${path.basename(path.dirname(file))}/${path.basename(file)}: ${command}`);
    }
  }
});

test("every workflow and the action parse as YAML with the expected shape", () => {
  // Bun ships a YAML parser; Node does not.
  const script = `
const files = ${JSON.stringify([...fs.readdirSync(workflowsDir).map(file => path.join(workflowsDir, file)), ...actionFiles, npmTemplate])};
const shapes = {};
for (const file of files) {
  const doc = Bun.YAML.parse(await Bun.file(file).text());
  const key = file.endsWith("/action.yml") ? file.split("/").slice(-2).join("/") : file.split("/").pop();
  shapes[key] = doc.runs ? { steps: doc.runs.steps.length } : { on: Object.keys(doc.on), jobs: Object.keys(doc.jobs) };
}
console.log(JSON.stringify(shapes));`;
  const result = spawnSync("bun", ["-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const shapes = JSON.parse(result.stdout);
  assert.deepEqual(shapes["setup-bun/action.yml"], { steps: 2 });
  assert.deepEqual(shapes["browser-checks/action.yml"], { steps: 1 });
  assert.deepEqual(shapes["npm-publish/action.yml"], { steps: 4 });
  assert.deepEqual(shapes["safe-checkout/action.yml"], { steps: 5 });
  assert.deepEqual(shapes[NPM_RELEASE_WORKFLOW], { on: ["workflow_dispatch"], jobs: ["check", "publish"] });
  for (const file of reusable) assert.deepEqual(shapes[file].on, ["workflow_call"], file);
  assert.deepEqual(shapes["check.yml"].on, ["push", "pull_request", "workflow_dispatch"]);
});

test("the Storybook deploy reads the Cloudflare token from its environment, by name", () => {
  // The token is a secret of the storybook environment; a caller job cannot read it.
  const text = read(path.join(workflowsDir, "deploy-storybook.yml"));
  assert.match(text, /\n {4}environment:\n {6}name: \$\{\{ inputs\.environment \}\}/);
  assert.match(text, /STORYBOOK_CLOUDFLARE_API_TOKEN:\n {8}description: .*\n {8}required: false/);
  assert.equal(text.match(/CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.STORYBOOK_CLOUDFLARE_API_TOKEN \}\}/g)?.length, 2);
  assert.ok(text.indexOf("Require the environment's Cloudflare token") < text.indexOf("bun run storybook:deploy"));
  assert.match(read(path.join(kitRoot, "docs/reference.md")), /deploy-storybook\.yml@v[\d.]+\n(?: {4}.*\n)*? {4}secrets: inherit/);
});

test("the Storybook deploy follows release.gate: it runs whatever the checks concluded under local, only after they passed under ci", () => {
  const text = read(path.join(workflowsDir, "deploy-storybook.yml"));
  // The caller passes toJSON(needs); without it the caller's own needs order the deploy, as before.
  assert.match(text, /\n      needs:\n(?: {8}.*\n)*? {8}type: string\n {8}default: "\{\}"\n/);
  const gate = text.indexOf("- id: gate\n        run: node_modules/.bin/package-kit ci-gate\n");
  assert.ok(gate > 0, "the gate step runs package-kit ci-gate");
  assert.match(text, /PACKAGE_KIT_NEEDS: \$\{\{ inputs\.needs \}\}\n/);
  assert.ok(gate > text.indexOf("uses: maxvyshniakov/package-kit/actions/setup-bun@"), "it reads the installed kit's config");
  // Every step after the gate runs only when it says so.
  const after = text.slice(gate).split("\n      - ").slice(1);
  assert.ok(after.length >= 3, after.join("\n---\n"));
  for (const step of after) assert.match(step, /^if: steps\.gate\.outputs\.run == 'true'\n/, step);
  // The full workflow example moved from README to the reference; keep validating its gate semantics.
  const readme = read(path.join(kitRoot, "docs/reference.md"));
  assert.match(readme, /if: \$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main'/);
  assert.match(readme, /needs: \$\{\{ toJSON\(needs\) \}\}/);
});

test("public pull requests never run package-kit's untrusted checkout on a private runner", () => {
  const text = read(path.join(workflowsDir, "check.yml"));
  assert.match(text, /pull_request:/);
  assert.match(text, /runs-on: ubuntu-latest/);
  assert.doesNotMatch(text, /runs-on:.*self-hosted/);
  assert.match(text, /persist-credentials: false/);
});

test("every reusable job states its token permissions and no workflow uses pull_request_target", () => {
  // A called job without permissions inherits whatever its caller granted.
  const expected = {
    "verify.yml": ["contents: read", "packages: read"],
    "browser.yml": ["contents: read", "packages: read"],
    "deploy-storybook.yml": ["contents: read", "packages: read"],
    "release.yml": ["contents: write", "packages: write"],
    "update-package-kit.yml": ["contents: write", "pull-requests: write", "packages: read"],
  };
  for (const [file, scopes] of Object.entries(expected)) {
    const text = read(path.join(workflowsDir, file));
    const block = text.match(/\n {4}permissions:\n((?: {6}.*\n)+)/);
    assert.ok(block, `${file}: the job declares permissions`);
    assert.deepEqual(block[1].trim().split("\n").map(line => line.trim()), scopes, file);
  }
  for (const file of fs.readdirSync(workflowsDir)) {
    assert.doesNotMatch(read(path.join(workflowsDir, file)), /pull_request_target/, file);
  }
});

const publicSelfHosted = "github.event.repository.visibility == 'public' && contains(inputs.runner, 'self-hosted')";

test("reusable workflows default to a GitHub-hosted runner and refuse a self-hosted one in a public repository", () => {
  for (const file of reusable) {
    const text = read(path.join(workflowsDir, file));
    // A public caller relying on the default must never reach a private runner.
    assert.match(text, /\n      runner:\n(?: {8}.*\n)*? {8}default: '\["ubuntu-latest"\]'\n/, `${file}: runner defaults to ubuntu-latest`);
    assert.doesNotMatch(text, /default: '\["self-hosted"/, file);
    // A public repository passing a self-hosted label lands on a GitHub-hosted runner and fails there.
    assert.ok(text.includes(`runs-on: \${{ ${publicSelfHosted} && fromJSON('["ubuntu-latest"]') || fromJSON(inputs.runner) }}`), `${file}: runs-on swaps a public self-hosted request`);
    const steps = text.slice(text.indexOf("\n    steps:\n"));
    const first = steps.split("\n      - ")[1];
    assert.match(first, /^name: Refuse a self-hosted runner in a public repository\n/, `${file}: the guard is the first step`);
    assert.ok(first.includes(`if: \${{ ${publicSelfHosted} }}`), file);
    assert.match(first, /exit 1/, file);
  }
});

const UPLOAD_ARTIFACT = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9";
const stepsOf = text => text.slice(text.indexOf("\n    steps:\n")).split("\n      - ").slice(1);

test("verified-tree.yml looks the tree up with read-only tokens and no checkout, on a GitHub-hosted runner by default", () => {
  const text = read(path.join(workflowsDir, "verified-tree.yml"));
  assert.match(text, /^on:\n {2}workflow_call:\n/m);
  assert.match(text, /\n      plans:\n(?: {8}.*\n)*? {8}required: true\n/);
  assert.match(text, /\n      runner:\n(?: {8}.*\n)*? {8}default: '\["ubuntu-latest"\]'\n/);
  assert.ok(text.includes(`runs-on: \${{ ${publicSelfHosted} && fromJSON('["ubuntu-latest"]') || fromJSON(inputs.runner) }}`));
  const block = text.match(/\n {4}permissions:\n((?: {6}.*\n)+)/);
  assert.deepEqual(block[1].trim().split("\n").map(line => line.trim()), ["contents: read", "checks: read", "statuses: read", "actions: read"]);
  // Nothing from the commit runs: the lookup reads GitHub's API only.
  assert.doesNotMatch(text, /actions\/checkout/);
  assert.match(text, /uses: maxvyshniakov\/package-kit\/actions\/verified-tree@v[\d.]+\n/);
  assert.match(text, /\n {4}outputs:\n {6}urls:\n(?: {8}.*\n)*? {8}value: \$\{\{ jobs\.lookup\.outputs\.urls \}\}\n/);
  // Off by default: a caller that does not pass it keeps the release-mode match.
  assert.match(text, /\n      single-mode:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: false\n/);
  assert.match(text, /\n {10}single-mode: \$\{\{ inputs\.single-mode \}\}\n/);
  for (const { ref } of kitReferences(text)) assert.equal(ref, `v${KIT_VERSION}`);
  for (const [, command] of text.matchAll(/run: (.+)/g)) assert.doesNotMatch(command, /\$\{\{/, command);
});

test("the verified-tree action runs its lookup with Node alone", () => {
  const text = read(path.join(kitRoot, "actions/verified-tree/action.yml"));
  assert.match(text, /run: node "\$GITHUB_ACTION_PATH\/verified-tree\.mjs"\n/);
  assert.ok(fs.existsSync(path.resolve(kitRoot, "actions/verified-tree", "verified-tree.mjs")));
  assert.match(text, /PACKAGE_KIT_PLANS: \$\{\{ inputs\.plans \}\}\n/);
  assert.match(text, /\n {2}single-mode:\n(?: {4}.*\n)*? {4}default: "false"\n/);
  assert.match(text, /PACKAGE_KIT_SINGLE_MODE: \$\{\{ inputs\.single-mode \}\}\n/);
  assert.match(text, /PACKAGE_KIT_HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}\n/);
  assert.match(text, /\noutputs:\n {2}urls:\n(?: {4}.*\n)*? {4}value: \$\{\{ steps\.lookup\.outputs\.urls \}\}\n/);
});

test("verify.yml and browser.yml skip every step for a verified tree and link the result they reuse", () => {
  for (const file of ["verify.yml", "browser.yml"]) {
    const text = read(path.join(workflowsDir, file));
    assert.match(text, /\n      verified-url:\n(?: {8}.*\n)*? {8}type: string\n {8}default: ""\n/, file);
    const steps = stepsOf(text);
    const [guard, reuse, ...rest] = steps;
    assert.match(guard, /^name: Refuse a self-hosted runner/, file);
    assert.match(reuse, /^name: Reuse the passed result of this tree\n {8}if: inputs\.verified-url != ''\n/, file);
    assert.match(reuse, /GITHUB_STEP_SUMMARY/, file);
    assert.ok(rest.length >= 3, file);
    for (const step of rest) assert.match(step, /\n? *if: .*inputs\.verified-url == ''/, `${file}: ${step.split("\n")[0]}`);
  }
});

test("verify.yml and browser.yml upload JUnit reports when the caller names them", () => {
  for (const file of ["verify.yml", "browser.yml"]) {
    const text = read(path.join(workflowsDir, file));
    assert.match(text, /\n      junit:\n(?: {8}.*\n)*? {8}type: string\n {8}default: ""\n/, file);
    const upload = stepsOf(text).at(-1);
    assert.ok(upload.startsWith(`name: Upload JUnit reports\n        if: \${{ always() && inputs.junit != '' && inputs.verified-url == '' }}\n        uses: ${UPLOAD_ARTIFACT}\n`), `${file}: ${upload}`);
    assert.match(upload, /if-no-files-found: warn/, file);
  }
  assert.match(read(path.join(workflowsDir, "verify.yml")), /path: \$\{\{ inputs\.junit \}\}\n/);
  // actions/browser-checks writes its per-check timings beside the caller's reports.
  const browser = read(path.join(workflowsDir, "browser.yml"));
  assert.match(browser, /junit: \$\{\{ inputs\.junit != '' && 'package-kit-junit\/checks\.xml' \|\| '' \}\}\n/);
  assert.match(browser, /path: \|\n {12}\$\{\{ inputs\.junit \}\}\n {12}package-kit-junit\/\n/);
});

const template = path.join(kitRoot, "docs/templates/check.yml");

test("the caller template: fast checks on main, the full suite nightly and on release tags, docs-only changes skipped", () => {
  const script = `console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(${JSON.stringify(template)}).text())));`;
  const result = spawnSync("bun", ["-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const doc = JSON.parse(result.stdout);
  assert.deepEqual(doc.on.push.branches, ["main"]);
  assert.deepEqual(doc.on.push.tags, ["v*"]);
  assert.ok(doc.on.push["paths-ignore"].includes("**/*.md"));
  assert.ok(doc.on.pull_request["paths-ignore"].includes("**/*.md"));
  assert.match(doc.on.schedule[0].cron, /^\d+ \d+ \* \* \*$/, "nightly");
  assert.ok("workflow_dispatch" in doc.on);

  const { tree, check, browser } = doc.jobs;
  assert.match(tree.uses, /^maxvyshniakov\/package-kit\/\.github\/workflows\/verified-tree\.yml@v/);
  assert.deepEqual(tree.permissions, { contents: "read", checks: "read", statuses: "read", actions: "read" });
  assert.equal(tree.with.force, "${{ github.event_name == 'workflow_dispatch' }}", "a manual run checks again");
  const plans = JSON.parse(tree.with.plans);
  // Each plan names the check run its job really produces: `<caller job> / <job name>`,
  // browser.yml's job being named by its checks.
  assert.ok(plans.verify.includes("check / verify"));
  const browserName = JSON.parse(browser.with.checks).map(({ name }) => name).join(" + ");
  assert.ok(plans.browser.includes(`browser / ${browserName}`), `${plans.browser} must name browser / ${browserName}`);
  assert.match(read(path.join(workflowsDir, "browser.yml")), /\n    name: \$\{\{ join\(fromJSON\(inputs\.checks\)\.\*\.name, ' \+ '\) \}\}\n/);

  assert.deepEqual(check.needs, "tree");
  // A failed lookup runs the checks: the jobs start anyway and reuse nothing.
  assert.equal(check.if, "${{ !cancelled() }}");
  assert.equal(check.with["verified-url"], "${{ needs.tree.result == 'success' && fromJSON(needs.tree.outputs.urls).verify || '' }}");
  assert.equal(browser.with["verified-url"], "${{ needs.tree.result == 'success' && fromJSON(needs.tree.outputs.urls).browser || '' }}");
  // The full suite skips plain main pushes and runs on everything else.
  assert.equal(browser.if, "${{ !cancelled() && (github.event_name != 'push' || startsWith(github.ref, 'refs/tags/')) }}");
  // GitHub-hosted by default: the template names no runner.
  for (const job of Object.values(doc.jobs)) assert.equal(job.with?.runner, undefined);
  for (const { ref } of kitReferences(read(template))) assert.equal(ref, `v${KIT_VERSION}`);
});

test("package-kit's own npm release checks verify --release, then publishes with this commit's actions and id-token: write in that job only", () => {
  const file = path.join(workflowsDir, NPM_RELEASE_WORKFLOW);
  const script = `console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(${JSON.stringify(file)}).text())));`;
  const result = spawnSync("bun", ["-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const doc = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(doc.on), ["workflow_dispatch"]);
  assert.deepEqual(doc.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(doc.jobs), ["check", "publish", "notify"]);
  const { check, publish, notify } = doc.jobs;
  assert.deepEqual(check.permissions, { contents: "read" });
  assert.deepEqual(check.steps.map(step => step.uses ?? step.run).slice(1), ["./actions/setup-bun", "bun run verify -- --release"]);
  assert.deepEqual(publish.needs, ["check"]);
  assert.equal(publish.if, "${{ github.ref == 'refs/heads/main' }}");
  assert.deepEqual(publish.permissions, { contents: "write", "id-token": "write" });
  assert.equal(publish["runs-on"], "ubuntu-latest", "provenance comes from a GitHub-hosted runner");
  assert.match(publish.steps[0].uses, /^actions\/checkout@[0-9a-f]{40}$/);
  assert.equal(publish.steps[0].with["fetch-depth"], 0);
  assert.deepEqual(publish.steps.slice(1).map(step => step.uses), ["./actions/setup-bun", "./actions/npm-publish"]);
  assert.equal(publish.steps[2].with, undefined);
  assert.deepEqual(notify.needs, ["publish"]);
  assert.equal(notify.if, "${{ github.ref == 'refs/heads/main' && vars.PACKAGE_KIT_CONSUMERS != '' }}");
  assert.deepEqual(notify.permissions, { contents: "read" });
  assert.equal(notify["runs-on"], "ubuntu-latest");
  assert.equal(notify.steps[1].env.DISPATCH_TOKEN, "${{ secrets.DISPATCH_TOKEN }}");
  assert.equal(notify.steps[1].env.PACKAGE_KIT_CONSUMERS, "${{ vars.PACKAGE_KIT_CONSUMERS }}");
  assert.match(notify.steps[1].run, /package-kit-released/);
  assert.match(notify.steps[1].run, /client_payload:\s*\{\s*version\s*\}/);
  assert.doesNotMatch(notify.steps[1].run, /\$\{\{/);
  assert.match(read(file), /npm trust github @maxvyshniakov\/package-kit --file release-npm\.yml --repo maxvyshniakov\/package-kit/);
});

test("all actions/checkout pins in workflows, actions and templates share one Node-24-ready SHA", () => {
  const files = [
    ...fs.readdirSync(workflowsDir).map(file => path.join(workflowsDir, file)),
    ...actionFiles,
    ...fs.readdirSync(path.join(kitRoot, "docs/templates")).map(file => path.join(kitRoot, "docs/templates", file)),
  ];
  const shas = new Set();
  let checked = 0;
  for (const file of files) {
    const text = read(file);
    for (const [, sha] of text.matchAll(/uses:\s*actions\/checkout@([0-9a-f]{40})/g)) {
      checked++;
      shas.add(sha);
    }
  }
  assert.ok(checked >= 7, `expected at least 7 actions/checkout pins, found ${checked}`);
  assert.equal(shas.size, 1, `expected every workflow/action/template to pin the same actions/checkout SHA, got ${[...shas].join(", ")}`);
});

test("update-package-kit.yml enforces concurrency, persist-credentials: false, downgrade guard, trailer commit before verify, and fallback PR", () => {
  const file = path.join(workflowsDir, "update-package-kit.yml");
  const script = `console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(${JSON.stringify(file)}).text())));`;
  const result = spawnSync("bun", ["-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const doc = JSON.parse(result.stdout);
  const { inputs } = doc.on.workflow_call;
  assert.equal(inputs.version.required, true);
  assert.equal(inputs.branch.default, "dev");
  assert.equal(inputs.runner.default, '["ubuntu-latest"]');
  assert.equal(doc.concurrency["cancel-in-progress"], false);
  const { update } = doc.jobs;
  assert.deepEqual(update.permissions, { contents: "write", "pull-requests": "write", packages: "read" });
  const checkoutStep = update.steps.find(step => String(step.uses ?? "").startsWith("maxvyshniakov/package-kit/actions/safe-checkout@"));
  assert.equal(checkoutStep.with["persist-credentials"], false);
  const text = read(file);
  assert.match(text, /\[\[ ! "\$VERSION" =~ \^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$ \]\]/);
  assert.match(text, /bun install/);
  assert.match(text, /node_modules\/\.bin\/package-kit hooks sync/);
  assert.match(text, /major_bump=/);
  assert.match(text, /MAJOR_BUMP/);
  assert.doesNotMatch(text, /bunx package-kit/);
  assert.match(text, /Changelog: none \(tooling update\)/);
  assert.match(text, /run: bun run verify/);
  assert.match(text, /gh pr create/);
});

/** update-package-kit.yml's steps, and `runStep`, which runs one as Actions does, in a fixture consumer. */
function updateWorkflowConsumer(files) {
  const file = path.join(workflowsDir, "update-package-kit.yml");
  const parsed = spawnSync("bun", ["-e", `console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(${JSON.stringify(file)}).text())));`], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
  const { steps } = JSON.parse(parsed.stdout).jobs.update;
  const repository = tempRepository({ ".gitignore": "node_modules\n", ...rootPackageFiles(files) }, { git: true });
  const bin = path.join(repository.root, "node_modules/.bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(path.join(kitRoot, "bin/package-kit.mjs"), path.join(bin, "package-kit"));
  const output = path.join(bin, "github-output");
  const runStep = (step, env = {}) => spawnSync("bash", ["-e", "-c", step.run], {
    cwd: repository.root, encoding: "utf8", env: { ...repository.env, GITHUB_OUTPUT: output, TARGET_VERSION: "9.9.9", HAS_WORKFLOW_TOKEN: "false", ...env },
  });
  const installed = steps.findIndex(step => step.run === "bun install");
  const commit = steps.findIndex(step => step.id === "diff");
  assert.ok(installed > 0 && commit > installed, "dependencies are installed before the update is committed");
  return { ...repository, steps, runStep, syncAndCommit: () => {
    for (const step of steps.slice(installed + 1, commit + 1)) {
      const result = runStep(step);
      assert.equal(result.status, 0, `${step.name}: ${result.stdout}${result.stderr}`);
    }
  }, /** The git and gh commands the last step runs after every step succeeded, but for `env`; REJECT_PUSH=1 refuses the direct push. */
  pushCommands: (env = {}) => {
    const push = steps.at(-1);
    const log = path.join(bin, "log");
    fs.writeFileSync(log, "");
    for (const tool of ["git", "gh"]) {
      fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${log}"\ncase "$*" in *refs/heads/dev) exit \${REJECT_PUSH:-0};; esac\n`, { mode: 0o755 });
    }
    const succeeded = Object.fromEntries(Object.entries(push.env).map(([name, value]) =>
      [name, /steps\.\w+\.outcome/.test(value) ? "success" : name === "TARGET_BRANCH" ? "dev" : name === "TARGET_VERSION" ? "9.9.9" : "x"]));
    const result = runStep(push, { ...succeeded, MAJOR_BUMP: "false", ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
    assert.equal(result.status, 0, result.stderr);
    return read(log);
  } };
}

test("update-package-kit.yml commits scripts/run-leased.mjs synced to the new template, only where a consumer has one", () => {
  const stale = updateWorkflowConsumer({ "scripts/run-leased.mjs": "// an older wrapper\n", "scripts/own.mjs": "// own\n" });
  try {
    fs.writeFileSync(path.join(stale.root, "scripts/own.mjs"), "// changed by an install script\n");
    const before = stale.git("rev-parse", "HEAD");
    stale.syncAndCommit();
    assert.equal(stale.git("diff", "--name-only", before, "HEAD"), "scripts/run-leased.mjs");
    assert.equal(stale.git("show", "HEAD:scripts/run-leased.mjs"), read(path.join(kitRoot, "templates/run-leased.mjs")).trim());
  } finally {
    stale.cleanup();
  }
  const without = updateWorkflowConsumer({});
  try {
    without.syncAndCommit();
    assert.equal(fs.existsSync(path.join(without.root, "scripts/run-leased.mjs")), false);
    assert.equal(without.git("log", "-1", "--format=%s"), "fixture");
  } finally {
    without.cleanup();
  }
});

test("update-package-kit.yml opens a pull request when syncing a managed file failed, even if verify passed", () => {
  const consumer = updateWorkflowConsumer({});
  try {
    const syncs = consumer.steps.filter(step => step["continue-on-error"] && step.id !== "verify").map(step => step.id);
    assert.ok(syncs.includes("migrate"), `steps that may fail: ${syncs}`);
    assert.match(consumer.pushCommands(), /push --no-verify origin HEAD:refs\/heads\/dev\n$/);
    for (const id of syncs) {
      const [outcome] = Object.entries(consumer.steps.at(-1).env).find(([, value]) => value.includes(`steps.${id}.outcome`));
      const commands = consumer.pushCommands({ [outcome]: "failure" });
      assert.doesNotMatch(commands, /refs\/heads\/dev\n/, id);
      assert.match(commands, /gh pr create .*syncing the files package-kit manages failed/s, id);
    }
  } finally {
    consumer.cleanup();
  }
});

test("update-package-kit.yml's pull request says why it was opened: a major bump, a failure or a rejected push", () => {
  const consumer = updateWorkflowConsumer({});
  try {
    const reason = env => /Opened as a PR because (.*)\.\n$/.exec(consumer.pushCommands(env))?.[1];
    const major = "the major version bump to `v9.9.9` needs a review";
    const rejected = "direct push to `dev` was rejected after verify passed";
    assert.equal(reason({ MAJOR_BUMP: "true" }), major);
    assert.doesNotMatch(consumer.pushCommands({ MAJOR_BUMP: "true" }), /refs\/heads\/dev\n/, "a major bump is never pushed directly");
    assert.equal(reason({ MAJOR_BUMP: "true", VERIFY_OUTCOME: "failure" }), `\`bun run verify\` failed on the runner and ${major}`);
    assert.equal(reason({ MAJOR_BUMP: "true", MIGRATE_OUTCOME: "failure" }), `syncing the files package-kit manages failed and ${major}`);
    assert.equal(reason({ VERIFY_OUTCOME: "failure", HOOKS_OUTCOME: "failure" }), "`bun run verify` failed on the runner and syncing the files package-kit manages failed");
    assert.equal(reason({ REJECT_PUSH: "1" }), rejected);
  } finally {
    consumer.cleanup();
  }
});

/** A reference table row's inputs: each top-level `name` before the first top-level ";", with its parenthesized note. */
function documentedInputs(cell) {
  const inputs = new Map();
  let depth = 0;
  let current = "";
  const add = () => {
    const [, name, note = ""] = /^`([\w-]+)`(.*)$/s.exec(current.trim()) ?? assert.fail(`not an input: ${current}`);
    inputs.set(name, note);
    current = "";
  };
  for (const char of cell) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (depth === 0 && char === ";") break;
    if (depth === 0 && char === ",") add();
    else current += char;
  }
  add();
  return inputs;
}

/** Whether a note states `value` as the default: first in the parentheses, or after "default". */
function statesDefault(note, value) {
  const literal = String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^ \\(|\\bdefault )(?:\`${literal}\`|${literal})(?=[;:,)])`).test(note);
}

test("a documented default is the whole value, not a part of it or another number in the note", () => {
  assert.ok(statesDefault(" (20)", 20));
  assert.ok(statesDefault(" (`dev`: the branch updated)", "dev"));
  assert.ok(statesDefault(" (the caller's `toJSON(needs)`; default `{}`)", "{}"));
  assert.ok(!statesDefault(" (20)", 2));
  assert.ok(!statesDefault(" (1; 0 for a range step)", 0));
  assert.ok(!statesDefault("", 0));
});

test("docs/reference.md lists every reusable workflow's inputs and their defaults", () => {
  const reference = read(path.join(kitRoot, "docs/reference.md"));
  const lines = reference.split("\n");
  const table = lines.slice(lines.indexOf("| Workflow | Inputs |") + 2);
  const rows = new Map(table.slice(0, table.findIndex(line => !line.startsWith("|"))).map(line => {
    const [, name, cell] = /^\| `([^`]+)`[^|]*\|(.*)\|$/.exec(line) ?? assert.fail(`not a workflow row: ${line}`);
    return [name, cell];
  }));
  const files = [...new Set([...fs.readdirSync(workflowsDir).filter(file => /\.ya?ml$/.test(file)), ...rows.keys()])];
  const paths = files.map(name => name.startsWith("actions/") ? path.join(kitRoot, name, "action.yml") : path.join(workflowsDir, name));
  const parsed = spawnSync("bun", ["-e", `console.log(JSON.stringify(await Promise.all(${JSON.stringify(paths)}.map(async file => Bun.YAML.parse(await Bun.file(file).text())))));`], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
  for (const [index, definition] of JSON.parse(parsed.stdout).entries()) {
    const name = files[index];
    const called = name.startsWith("actions/") ? definition : definition.on?.workflow_call;
    if (called === undefined && !rows.has(name)) continue;
    assert.ok(called, `${name} is in the table but has no workflow_call`);
    assert.ok(rows.has(name), `${name} has no row in the table`);
    const documented = documentedInputs(rows.get(name));
    const inputs = called.inputs ?? {};
    assert.deepEqual([...documented.keys()].sort(), Object.keys(inputs).sort(), name);
    for (const [input, { default: value }] of Object.entries(inputs)) {
      if (value === undefined || value === "") continue;
      // runner's default is given once, below the table.
      if (input === "runner") assert.ok(reference.includes(`\n\n\`runner\` is \`runs-on\` as JSON and defaults to \`'${value}'\`.`), `${name} runner defaults to ${value}`);
      else assert.ok(statesDefault(documented.get(input), value), `${name} ${input} defaults to ${value}, documented as "${documented.get(input)}"`);
    }
  }
});

// release.yml's callers grant contents: write and packages: write. A new scope
// there (id-token: write for npm) would fail every caller that does not grant
// it as its run starts; npmjs.org publishing has its own caller job instead.
test("release.yml keeps its permissions: contents and packages write, no id-token", () => {
  const text = read(path.join(workflowsDir, "release.yml"));
  const blocks = [...text.matchAll(/\n( *)permissions:\n((?:\1 {2}.*\n)+)/g)].map(([, , block]) => block.trim().split("\n").map(line => line.trim()));
  assert.deepEqual(blocks, [["contents: write", "packages: write"]]);
  assert.doesNotMatch(text, /id-token/);
  assert.match(text, /\n# The caller grants contents: write and packages: write\.\n/);
});

test("the npm-publish action installs npm with trusted publishing, writes no token, and requires the OIDC token", () => {
  const text = read(npmAction);
  const npmVersion = /\n {2}npm-version:\n(?: {4}.*\n)*? {4}default: "([\d.]+)"\n/.exec(text)?.[1];
  assert.ok(npmVersion && compareVersions(npmVersion, NPM_FLOOR) >= 0, `npm-version ${npmVersion} must be ${NPM_FLOOR} or newer`);
  assert.match(text, /uses: actions\/setup-node@[0-9a-f]{40}\n/);
  // registry-url would write an .npmrc whose token stands in for trusted publishing.
  assert.doesNotMatch(text, /^ +(registry-url|NODE_AUTH_TOKEN|NPM_TOKEN):/m);
  assert.match(text, /run: npm install --global "npm@\$NPM_VERSION"\n/);
  const steps = text.slice(text.indexOf("  steps:\n")).split("\n    - ").slice(1);
  assert.match(steps[2], /^name: Require the OIDC token/);
  assert.match(steps[2], /ACTIONS_ID_TOKEN_REQUEST_URL/);
  assert.match(steps[2], /exit 1/);
  // The publication is heavy (prepack builds), so it leases via slotfather directly and defaults committer identity for annotated tags.
  assert.match(steps[3], /export GIT_COMMITTER_NAME="\$\{GIT_COMMITTER_NAME:-github-actions\[bot\]\}"\n/);
  assert.match(steps[3], /export GIT_COMMITTER_EMAIL="\$\{GIT_COMMITTER_EMAIL:-41898282\+github-actions\[bot\]@users\.noreply\.github\.com\}"\n/);
  assert.match(steps[3], /exec slotfather run -n "\$SLOTS" "\$\{WAIT_ARGS\[@\]\}" -- sh -c 'eval "\$COMMAND"'\n/);
  assert.doesNotMatch(steps[3], /package-kit heavy/);
  assert.match(steps[3], /COMMAND: \$\{\{ inputs\.command \}\}\n/);
  assert.match(text, /\n {2}command:\n(?: {4}.*\n)*? {4}default: bun run release:publish\n/);
});

test("the npm caller template grants id-token: write to the publishing job only, after its checks", () => {
  const script = `console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(${JSON.stringify(npmTemplate)}).text())));`;
  const result = spawnSync("bun", ["-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const doc = JSON.parse(result.stdout);
  assert.deepEqual(doc.permissions, { contents: "read", packages: "read" }, "the workflow's default token is read-only");
  const { check, publish } = doc.jobs;
  assert.match(check.uses, /^maxvyshniakov\/package-kit\/\.github\/workflows\/verify\.yml@v/);
  assert.deepEqual(check.permissions, { contents: "read", packages: "read" });
  assert.equal(publish.needs, "check", "inside Actions the caller's jobs gate the publication");
  assert.equal(publish.if, "${{ github.ref == 'refs/heads/main' }}");
  assert.deepEqual(publish.permissions, { contents: "write", "id-token": "write", packages: "read" });
  assert.equal(publish["runs-on"], "ubuntu-latest", "provenance comes from a GitHub-hosted runner");
  const uses = publish.steps.map(step => step.uses);
  assert.match(uses[0], /^actions\/checkout@[0-9a-f]{40}$/);
  assert.equal(publish.steps[0].with["fetch-depth"], 0, "publish reads tags and the release commit");
  assert.match(uses[1], /^maxvyshniakov\/package-kit\/actions\/setup-bun@v/);
  assert.match(uses[2], /^maxvyshniakov\/package-kit\/actions\/npm-publish@v/);
  for (const { ref } of kitReferences(read(npmTemplate))) assert.equal(ref, `v${KIT_VERSION}`);
  // The trusted publisher registration names this caller's file.
  assert.match(read(npmTemplate), new RegExp(`npm trust github <package> --file ${NPM_RELEASE_WORKFLOW.replace(".", "\\.")} --repo`));
});

test("every reusable workflow checks out through actions/safe-checkout at this release's tag", () => {
  for (const file of reusable) {
    const text = read(path.join(workflowsDir, file));
    const references = kitReferences(text);
    assert.ok(references.some(({ target }) => target === "actions/safe-checkout"), `${file} must use actions/safe-checkout`);
    assert.doesNotMatch(text, /uses:\s*actions\/checkout@/, `${file} must not bypass actions/safe-checkout`);
  }
  const safeCheckout = read(path.join(kitRoot, "actions/safe-checkout/action.yml"));
  assert.match(safeCheckout, /run: bash "\$GITHUB_ACTION_PATH\/heal\.sh" pre\n/);
  assert.match(safeCheckout, /continue-on-error: true\n/);
  assert.match(safeCheckout, /run: bash "\$GITHUB_ACTION_PATH\/heal\.sh" post\n/);
  assert.match(safeCheckout, /if: steps\.verify\.outputs\.retry == 'true'\n/);
  assert.match(safeCheckout, /run: bash "\$GITHUB_ACTION_PATH\/heal\.sh" assert\n/);
  const checkoutBlocks = [...safeCheckout.matchAll(/(uses:\s*actions\/checkout@[^\n]+\n\s+with:\n(?: {8}[^\n]+\n?)+)/g)].map(m => m[1].trimEnd());
  assert.equal(checkoutBlocks.length, 2, "safe-checkout must have exactly two actions/checkout steps (initial + retry)");
  assert.equal(checkoutBlocks[0], checkoutBlocks[1], "both actions/checkout uses/with blocks in safe-checkout must stay identical");
  assert.ok(fs.existsSync(path.join(kitRoot, "actions/safe-checkout/heal.sh")));
});

test("actions/safe-checkout/heal.sh self-heals a poisoned sparse-checkout workspace and recovers package.json", () => {
  const healScript = path.join(kitRoot, "actions/safe-checkout/heal.sh");
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pk-safe-checkout-")));
  const baseEnv = isolatedGitEnv();
  const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", env: baseEnv, ...opts });
  const git = (cwd, ...args) => {
    const res = run("git", args, { cwd, env: baseEnv });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  const runHeal = (ws, mode, extraEnv = {}) => run("bash", [healScript, mode], {
    cwd: ws,
    env: { ...baseEnv, GITHUB_WORKSPACE: ws, ...extraEnv },
  });

  try {
    // 1. Seed a bare remote repository with package.json, README.md, docs/guide.md, and .githooks/lane-check.
    const remote = path.join(tmpRoot, "remote.git");
    const seed = path.join(tmpRoot, "seed");
    fs.mkdirSync(remote);
    fs.mkdirSync(seed);
    git(remote, "init", "--bare", "-b", "main");
    git(seed, "init", "-b", "main");
    fs.writeFileSync(path.join(seed, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }) + "\n");
    fs.writeFileSync(path.join(seed, "README.md"), "# Demo\n");
    fs.mkdirSync(path.join(seed, "docs"));
    fs.writeFileSync(path.join(seed, "docs/guide.md"), "# Guide\n");
    fs.mkdirSync(path.join(seed, ".githooks"));
    fs.writeFileSync(path.join(seed, ".githooks/lane-check"), "#!/bin/sh\necho committed\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-m", "init");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "-u", "origin", "main");

    // Helper mimicking actions/checkout: incremental fetch/reset when .git exists, fresh clone when wiped.
    const simulateCheckout = workspace => {
      if (fs.existsSync(path.join(workspace, ".git"))) {
        git(workspace, "fetch", "--depth=1", "origin", "main");
        git(workspace, "checkout", "--force", "FETCH_HEAD");
      } else {
        git(tmpRoot, "clone", "--depth=1", "--branch", "main", remote, workspace);
      }
    };

    // 2. Poison a persistent workspace with non-cone sparse-checkout (hiding package.json & .githooks/lane-check)
    //    plus a stale untracked .githooks/lane-check file on disk.
    const ws = path.join(tmpRoot, "workspace");
    git(tmpRoot, "clone", "--branch", "main", remote, ws);
    git(ws, "sparse-checkout", "set", "--no-cone", "/README.md");
    assert.equal(fs.existsSync(path.join(ws, "package.json")), false, "poisoned workspace hides package.json");
    assert.equal(fs.existsSync(path.join(ws, ".git/info/sparse-checkout")), true, "sparse-checkout file present");
    fs.mkdirSync(path.join(ws, ".githooks"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".githooks/lane-check"), "#!/bin/sh\necho stale-untracked\n");

    // 3. Run pre-checkout heal -> checkout -> post -> assert.
    const preRes = runHeal(ws, "pre");
    assert.equal(preRes.status, 0, preRes.stderr);
    assert.match(preRes.stdout, /Detected stale sparse-checkout state/);
    assert.equal(fs.existsSync(path.join(ws, ".git/info/sparse-checkout")), false);

    simulateCheckout(ws);

    const ghOut1 = path.join(tmpRoot, "out1");
    const postRes1 = runHeal(ws, "post", { CHECKOUT_OUTCOME: "success", REQUIRE_FILE: "package.json", GITHUB_OUTPUT: ghOut1 });
    assert.equal(postRes1.status, 0, postRes1.stderr);
    assert.equal(read(ghOut1).trim(), "retry=false");

    const assertRes1 = runHeal(ws, "assert", { REQUIRE_FILE: "package.json" });
    assert.equal(assertRes1.status, 0, assertRes1.stderr);
    assert.equal(fs.existsSync(path.join(ws, "package.json")), true, "package.json recovered");
    assert.equal(read(path.join(ws, ".githooks/lane-check")), "#!/bin/sh\necho committed\n");

    // 4. Healthy workspace is NOT wiped by pre (even when global git config has core.sparseCheckout=true).
    const marker = path.join(ws, ".git/pk-healthy-marker");
    fs.writeFileSync(marker, "keep");
    const globalCfg = path.join(tmpRoot, "global.gitconfig");
    fs.writeFileSync(globalCfg, "[core]\n\tsparseCheckout = true\n");
    const healthyPre = runHeal(ws, "pre", { GIT_CONFIG_GLOBAL: globalCfg });
    assert.equal(healthyPre.status, 0, healthyPre.stderr);
    assert.equal(fs.existsSync(marker), true, "healthy workspace keeps its .git directory");

    // 5. Cone-mode sparse checkout is detected and healed in pre.
    git(ws, "sparse-checkout", "set", "--cone", "docs");
    assert.equal(fs.existsSync(path.join(ws, ".githooks/lane-check")), false, "cone sparse-checkout hides .githooks");
    const conePre = runHeal(ws, "pre");
    assert.equal(conePre.status, 0, conePre.stderr);
    assert.match(conePre.stdout, /Detected stale sparse-checkout state/);
    assert.equal(fs.existsSync(path.join(ws, ".git")), false, "cone-mode sparse workspace wiped");
    simulateCheckout(ws);
    assert.equal(fs.existsSync(path.join(ws, ".githooks/lane-check")), true, ".githooks/lane-check recovered");

    // 6. Lowercase 's' (skip-worktree + assume-unchanged) in ls-files -v triggers pre-checkout heal.
    git(ws, "update-index", "--assume-unchanged", "package.json");
    git(ws, "update-index", "--skip-worktree", "package.json");
    assert.match(git(ws, "ls-files", "-v", "package.json"), /^s\s+package\.json$/);
    const lowerSPre = runHeal(ws, "pre");
    assert.equal(lowerSPre.status, 0, lowerSPre.stderr);
    assert.match(lowerSPre.stdout, /Detected stale sparse-checkout state/);
    assert.equal(fs.existsSync(path.join(ws, ".git")), false, "lowercase-s skip-worktree workspace wiped");
    simulateCheckout(ws);
    assert.equal(fs.existsSync(path.join(ws, "package.json")), true);

    // 7. Corrupt .git (git status fails) triggers pre-checkout wipe and recovers.
    fs.writeFileSync(path.join(ws, ".git/HEAD"), "corrupt-ref\n");
    fs.rmSync(path.join(ws, "package.json"));
    const corruptPre = runHeal(ws, "pre");
    assert.equal(corruptPre.status, 0, corruptPre.stderr);
    assert.match(corruptPre.stdout, /git status failed/);
    assert.equal(fs.existsSync(path.join(ws, ".git")), false, "corrupt workspace wiped");
    simulateCheckout(ws);
    assert.equal(fs.existsSync(path.join(ws, "package.json")), true);

    // 8. Missing package.json after checkout triggers post wipe + retry=true and recovers.
    fs.rmSync(path.join(ws, "package.json"));
    const ghOut2 = path.join(tmpRoot, "out2");
    const postMissing = runHeal(ws, "post", { CHECKOUT_OUTCOME: "success", REQUIRE_FILE: "package.json", GITHUB_OUTPUT: ghOut2 });
    assert.equal(postMissing.status, 0, postMissing.stderr);
    assert.equal(read(ghOut2).trim(), "retry=true");
    assert.equal(fs.existsSync(path.join(ws, ".git")), false, "post wiped workspace before retry");
    simulateCheckout(ws);
    assert.equal(runHeal(ws, "assert", { REQUIRE_FILE: "package.json" }).status, 0);

    // 9. CHECKOUT_OUTCOME=failure triggers post wipe + retry=true even when package.json exists.
    const ghOut3 = path.join(tmpRoot, "out3");
    const postFailed = runHeal(ws, "post", { CHECKOUT_OUTCOME: "failure", REQUIRE_FILE: "package.json", GITHUB_OUTPUT: ghOut3 });
    assert.equal(postFailed.status, 0, postFailed.stderr);
    assert.equal(read(ghOut3).trim(), "retry=true");
    assert.equal(fs.existsSync(path.join(ws, ".git")), false, "post wiped workspace on checkout failure");
    simulateCheckout(ws);
    assert.equal(runHeal(ws, "assert", { REQUIRE_FILE: "package.json" }).status, 0);

    // 10. If package.json is still missing after retry, assert fails loudly.
    fs.rmSync(path.join(ws, "package.json"));
    const assertFail = runHeal(ws, "assert", { REQUIRE_FILE: "package.json" });
    assert.equal(assertFail.status, 1);
    assert.match(assertFail.stderr, /Required file 'package\.json' is still missing/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("actions/safe-checkout/heal.sh refuses to wipe when GITHUB_WORKSPACE is unset, mismatched, or resolves to HOME", () => {
  const healScript = path.join(kitRoot, "actions/safe-checkout/heal.sh");
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pk-safe-checkout-guard-")));
  const baseEnv = isolatedGitEnv();

  try {
    const ws = path.join(tmpRoot, "workspace");
    const other = path.join(tmpRoot, "other");
    const homeLink = path.join(tmpRoot, "home-link");
    fs.mkdirSync(ws);
    fs.mkdirSync(other);
    fs.symlinkSync(ws, homeLink);
    const keepFile = path.join(ws, "keep.txt");
    fs.writeFileSync(keepFile, "precious\n");

    // 1. Unset GITHUB_WORKSPACE -> refuses wipe.
    const envUnset = { ...baseEnv, CHECKOUT_OUTCOME: "failure" };
    delete envUnset.GITHUB_WORKSPACE;
    const unsetRes = spawnSync("bash", [healScript, "post"], { cwd: ws, env: envUnset, encoding: "utf8" });
    assert.equal(unsetRes.status, 1);
    assert.match(unsetRes.stderr, /GITHUB_WORKSPACE is unset or empty/);
    assert.equal(fs.existsSync(keepFile), true, "files preserved when GITHUB_WORKSPACE is unset");

    // 2. Mismatched GITHUB_WORKSPACE -> refuses wipe.
    const mismatchRes = spawnSync("bash", [healScript, "post"], {
      cwd: ws,
      env: { ...baseEnv, GITHUB_WORKSPACE: other, CHECKOUT_OUTCOME: "failure" },
      encoding: "utf8",
    });
    assert.equal(mismatchRes.status, 1);
    assert.match(mismatchRes.stderr, /does not match GITHUB_WORKSPACE/);
    assert.equal(fs.existsSync(keepFile), true, "files preserved when GITHUB_WORKSPACE mismatches cwd");

    // 3. Symlinked HOME pointing to cwd (even when GITHUB_WORKSPACE matches cwd) -> refuses wipe.
    const homeRes = spawnSync("bash", [healScript, "post"], {
      cwd: ws,
      env: { ...baseEnv, GITHUB_WORKSPACE: ws, HOME: homeLink, CHECKOUT_OUTCOME: "failure" },
      encoding: "utf8",
    });
    assert.equal(homeRes.status, 1);
    assert.match(homeRes.stderr, /Refusing to wipe unsafe directory/);
    assert.equal(fs.existsSync(keepFile), true, "files preserved when symlinked HOME resolves to cwd");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
