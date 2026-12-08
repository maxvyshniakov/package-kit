import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { KIT_VERSION, kitReferences } from "../src/check.mjs";
import { NPM_FLOOR, NPM_RELEASE_WORKFLOW } from "../src/publish.mjs";
import { compareVersions } from "../src/semver.mjs";
import { BUN_VERSION } from "../src/token.mjs";
import { kitRoot } from "./fixtures.mjs";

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
  assert.match(text, / {8}uses: actions\/checkout@[0-9a-f]{40}(?: # [^\n]+)?\n {8}with:\n {10}fetch-depth: \$\{\{ inputs\.fetch-depth \}\}\n/);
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
  for (const file of [...reusable.map(name => path.join(workflowsDir, name)), npmAction]) {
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
  for (const { ref } of kitReferences(text)) assert.equal(ref, `v${KIT_VERSION}`);
  for (const [, command] of text.matchAll(/run: (.+)/g)) assert.doesNotMatch(command, /\$\{\{/, command);
});

test("the verified-tree action runs its lookup with Node alone", () => {
  const text = read(path.join(kitRoot, "actions/verified-tree/action.yml"));
  assert.match(text, /run: node "\$GITHUB_ACTION_PATH\/verified-tree\.mjs"\n/);
  assert.ok(fs.existsSync(path.resolve(kitRoot, "actions/verified-tree", "verified-tree.mjs")));
  assert.match(text, /PACKAGE_KIT_PLANS: \$\{\{ inputs\.plans \}\}\n/);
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

test("all actions/checkout pins in workflows and templates share one Node-24-ready SHA", () => {
  const files = [
    ...fs.readdirSync(workflowsDir).map(file => path.join(workflowsDir, file)),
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
  assert.ok(checked >= 8, `expected at least 8 actions/checkout pins, found ${checked}`);
  assert.equal(shas.size, 1, `expected every workflow/template to pin the same actions/checkout SHA, got ${[...shas].join(", ")}`);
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
  const checkoutStep = update.steps.find(step => String(step.uses ?? "").startsWith("actions/checkout@"));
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
