// The bundle-size gate on real `bun build` bundles, and what `package-kit release` does with it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseChangelog } from "../src/changelog.mjs";
import { withDefaults } from "../src/config.mjs";
import { installedDependencies, runPackedConsumer } from "../src/packed-consumer.mjs";
import { runRelease } from "../src/release.mjs";
import { reachableFiles } from "../src/size-measure.mjs";
import { compositionFailures, measureSizes, sizeOptions } from "../src/size.mjs";
import { kitRoot, rootPackageFiles, tempRepository, workspaceFiles } from "./fixtures.mjs";

const manifest = { name: "@maxvyshniakov/example", version: "0.2.0", type: "module", sideEffects: false, exports: { ".": "./dist/index.js", "./styles.css": "./dist/styles.css" } };
const text = (letter, length) => JSON.stringify(letter.repeat(length));

/** A built package with a lazy chunk, one dependency, an unused module and a stylesheet. */
const builtFiles = (extra = {}) => rootPackageFiles({
  "package.json": manifest,
  "dist/index.js": 'export { Button } from "./button.js";\nexport { Menu } from "./menu.js";\n',
  "dist/button.js": `import { tiny } from "tiny";\nexport const Button = () => tiny(${text("b", 20_000)});\nexport const open = () => import("./lazy.js");\nButton.open = open;\n`,
  "dist/menu.js": `export const Menu = () => ${text("m", 3_000)};\n`,
  "dist/lazy.js": `export const lazy = ${text("l", 9_000)};\n`,
  "dist/styles.css": '@import "./tokens.css";\n/* @import "ignored"; */\n.a { color: red; }\n',
  "dist/tokens.css": ":root { --a: 1; }\n",
  "node_modules/tiny/package.json": { name: "tiny", version: "1.0.0", type: "module", main: "index.js", sideEffects: false },
  "node_modules/tiny/index.js": "export const tiny = value => value.length;\n",
  "node_modules/heavy/package.json": { name: "heavy", version: "1.0.0", type: "module", main: "index.js", sideEffects: false },
  "node_modules/heavy/index.js": "export const heavy = value => value + 1;\n",
  ...extra,
});
const size = {
  build: false,
  bundles: {
    button: {
      source: entry => `import { Button } from ${JSON.stringify(entry)};\nexport const App = () => <Button />;\nexport { Button };\n`,
      allowedPackages: ["tiny"], requiredModules: ["/dist/button.js"], lazyModules: ["/dist/lazy.js"], excludedModules: ["/dist/menu.js"],
    },
    full: { allowedPackages: ["tiny"] },
    css: { entry: "./styles.css", allowedPackages: [] },
  },
  externals: ["react"],
};
const configOf = (root, section = size) => ({ root, ...withDefaults({ size: section }) });
const measure = (root, section) => measureSizes(sizeOptions(configOf(root, section)));

/** `package-kit size` as a repository runs it, so the config file, the exit code and the output are the real ones. */
function sizeCli(root, ...args) {
  const source = JSON.stringify(size, (_, value) => (typeof value === "function" ? `fn:${value}` : value)).replace(/"fn:(.*?[^\\])"(?=[,}])/g, (_, body) => JSON.parse(`"${body}"`));
  fs.writeFileSync(path.join(root, "package-kit.config.mjs"), `export default { size: ${source} };\n`);
  const result = spawnSync(process.execPath, [path.join(kitRoot, "src/cli.mjs"), "size", ...args], { cwd: root, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

async function quiet(run) {
  const { log, error, warn } = console;
  const lines = [];
  console.log = console.error = console.warn = (...args) => lines.push(args.join(" "));
  try {
    return { result: await run(), output: lines.join("\n") };
  } finally {
    Object.assign(console, { log, error, warn });
  }
}

/** GitHub's issues, held in memory: tests open none anywhere. */
function stubGithub(issues = []) {
  const requests = [];
  const respond = (body, status = 200) => ({ ok: status < 400, status, statusText: String(status), json: async () => body });
  return {
    issues, requests,
    async fetch(url, { method = "GET", body } = {}) {
      const { pathname, searchParams } = new URL(url);
      requests.push(`${method} ${pathname}`);
      if (method === "POST") {
        const issue = { number: 100 + issues.length, state: "open", html_url: "https://example.invalid/issue", ...JSON.parse(body) };
        issues.push(issue);
        return respond(issue, 201);
      }
      if (pathname.endsWith("/issues")) return respond(issues.filter(issue => issue.state === searchParams.get("state") && issue.labels?.includes(searchParams.get("labels"))));
      const issue = issues.find(({ number }) => pathname.endsWith(`/issues/${number}`));
      return issue ? respond(issue) : respond({}, 404);
    },
  };
}

/** A built Git repository with a baseline of its sizes at 0.2.0; `edit` changes that baseline. */
function releaseRepository({ files = builtFiles(), section = size, edit = baseline => baseline } = {}) {
  const repository = tempRepository(files, { git: true });
  repository.git("remote", "add", "origin", "https://github.com/example/example.git");
  const config = configOf(repository.root, section);
  assert.equal(sizeCli(repository.root, "--init").status, 0);
  const baselineFile = path.join(repository.root, "size-baseline.json");
  const read = () => JSON.parse(fs.readFileSync(baselineFile, "utf8"));
  fs.writeFileSync(baselineFile, JSON.stringify(edit(read())));
  repository.git("add", "-A");
  repository.git("commit", "--quiet", "-m", "baseline");
  const release = (github = stubGithub(), args = ["patch", "--date=2026-11-03"]) => quiet(() => runRelease(config, args, { size: { fetch: github.fetch, token: () => "token" } }));
  return { ...repository, config, read, release, changed: () => repository.git("status", "--porcelain") };
}

const grow = (root, length) => fs.appendFileSync(path.join(root, "dist/button.js"), `Button.more = ${text("z", length)};\n`);
const shrinkAudit = baseline => ({ ...baseline, lastAudit: { issue: null, date: "2026-01-01", consumers: { ...baseline.lastAudit.consumers, button: 10_000 } } });

test("a bundle counts what loads with its entry; lazy chunks, unused modules and externals stay apart", t => {
  const { root, cleanup } = tempRepository(builtFiles({ "dist/button.js": `import { tiny } from "tiny";\nimport "react/jsx-runtime";\nexport const Button = () => tiny(${text("b", 20_000)});\nButton.open = () => import("./lazy.js");\n` }));
  t.after(cleanup);
  const { consumers, entries } = measure(root);
  assert.ok(consumers.button.bytes > 20_000 && consumers.button.bytes < 21_500, `${consumers.button.bytes} B`);
  assert.ok(consumers.button.lazyBytes > 9_000);
  assert.deepEqual(Object.keys(consumers.button.moduleBytes).sort(), ["dist/button.js", "dist/index.js", "tiny/index.js"]);
  assert.ok(Object.keys(consumers.button.lazyModules).some(id => id.endsWith("/dist/lazy.js")));
  assert.ok("dist/menu.js" in consumers.full.moduleBytes, "without a source the bundle holds the whole entry");
  assert.deepEqual(Object.keys(consumers.css.moduleBytes).sort(), ["dist/styles.css", "dist/tokens.css"]);
  assert.deepEqual(Object.keys(entries), [".", "./styles.css"]);
});

test("a source that uses nothing from the package, a missing build and a failed build stop the check", t => {
  const { root, cleanup } = tempRepository(builtFiles());
  t.after(cleanup);
  const only = source => ({ ...size, bundles: { button: { ...size.bundles.button, source } } });
  assert.throws(() => measure(root, only(() => "console.log(1);\n")), /holds no module of @maxvyshniakov\/example/);
  assert.throws(() => measure(root, only(() => 'import "./nowhere.js";\n')), /bun build of "button" failed/);
  fs.renameSync(path.join(root, "dist"), path.join(root, "old"));
  assert.throws(() => measure(root), /is not built; run the build first/);
});

test("package-kit size is red for a new package, eager or lazy, and for a jump; a note turns the jump green", t => {
  const { root, cleanup } = tempRepository(builtFiles());
  t.after(cleanup);
  assert.match(sizeCli(root).output, /has no reference size; run package-kit size --init/);
  assert.equal(sizeCli(root, "--init").status, 0);
  assert.equal(sizeCli(root).status, 0);
  const file = name => path.join(root, name);
  const original = fs.readFileSync(file("dist/button.js"), "utf8");
  const lazy = fs.readFileSync(file("dist/lazy.js"), "utf8");

  fs.writeFileSync(file("dist/button.js"), `import { heavy } from "heavy";\n${original}Button.heavy = heavy;\n`);
  const eager = sizeCli(root);
  assert.equal(eager.status, 1);
  assert.match(eager.output, /Bundle "button" holds package\(s\) outside allowedPackages: heavy/);
  // The refused bundle cannot become the reference either.
  assert.equal(sizeCli(root, "--record-audit").status, 1);
  fs.writeFileSync(file("dist/button.js"), original);
  fs.writeFileSync(file("dist/lazy.js"), `import { heavy } from "heavy";\n${lazy}export const more = heavy(1);\n`);
  assert.match(sizeCli(root).output, /Bundle "button" loads package\(s\) lazily outside allowedLazyPackages: heavy/);
  fs.writeFileSync(file("dist/lazy.js"), lazy);

  grow(root, 6_000);
  const jumped = sizeCli(root);
  assert.equal(jumped.status, 1);
  const [, note] = /Bundle "button" jumped .*? or add (\{.*?\}) to jumpNotes/.exec(jumped.output);
  const baseline = JSON.parse(fs.readFileSync(file("size-baseline.json"), "utf8"));
  const { coversBytes } = JSON.parse(note);
  baseline.jumpNotes = ["button", "full"].map(bundle => ({ ...JSON.parse(note), bundle, coversBytes: coversBytes + 5_000, date: "2026-11-03", reason: "a longer label" }));
  fs.writeFileSync(file("size-baseline.json"), JSON.stringify(baseline));
  const noted = sizeCli(root);
  assert.equal(noted.status, 0, noted.output);
  assert.match(noted.output, /jump note accepted/);
  assert.equal(JSON.parse(sizeCli(root, "--json").output).bundles.button.jump, "covered");
});

test("a release writes its size lines and the new reference", async t => {
  const repository = releaseRepository();
  t.after(repository.cleanup);
  grow(repository.root, 500);
  const github = stubGithub();
  const { result, output } = await repository.release(github);
  assert.equal(result, 0, output);
  assert.match(output, /^Bundle `button`: \d+ B, \d+ B gzip \(\+\d+ B \/ \+2\.\d+% vs 0\.2\.0; grew: dist\/button\.js \+\d+ B\)\.$/m);
  const changelog = parseChangelog(fs.readFileSync(path.join(repository.root, "CHANGELOG.md"), "utf8"));
  assert.deepEqual(changelog.errors, []);
  assert.match(changelog.releases[0].body, /^### Changed\n\n- Bundle `button`: .*\n- Bundle `css`: .*\n- Bundle `full`: .*\n\n### Fixed\n\n- Fixed a thing\.$/);
  assert.equal(repository.read().release, "0.2.1");
  // GitHub is asked only when an audit is open or due.
  assert.deepEqual(github.requests, []);
});

test("growth since the audit opens one issue, and the next release is refused while it is open", async t => {
  const repository = releaseRepository({ edit: shrinkAudit });
  t.after(repository.cleanup);
  const github = stubGithub();
  assert.equal((await repository.release(github)).result, 0);
  assert.equal(github.issues.length, 1);
  const [issue] = github.issues;
  assert.deepEqual([issue.title, issue.labels], ["Bundle size audit: @maxvyshniakov/example: button", ["audit"]]);
  assert.match(issue.body, /Release 0\.2\.1 .*audit of 2026-01-01:\n\n- `button`: \d+ B, was 10000 B/);
  assert.deepEqual(repository.read().openAudit, { issue: 100, openedByRelease: "0.2.1", date: "2026-11-03", bundles: ["button"] });

  // The same cut, undone and repeated, finds its issue instead of opening another.
  repository.git("checkout", "--quiet", "--", ".");
  assert.equal((await repository.release(github)).result, 0);
  assert.equal(github.issues.length, 1);

  const addEntry = () => {
    const file = path.join(repository.root, "CHANGELOG.md");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("## Unreleased\n", "## Unreleased\n\n### Fixed\n\n- Next.\n"));
  };
  addEntry();
  repository.git("commit", "--quiet", "-am", "next");
  const refused = await repository.release(github);
  assert.equal(refused.result, 1);
  assert.match(refused.output, /nothing was written:\n {2}size audit issue #100, opened by release 0\.2\.1, is open/);
  assert.equal(repository.changed(), "");

  // Recording the audit does not lift the refusal; closing the issue does.
  assert.equal(sizeCli(repository.root, "--record-audit", "--issue=100", "--date=2026-11-04").status, 0);
  assert.match((await repository.release(github)).output, /size audit issue #100, opened by release 0\.2\.1, is open\. Its audit is recorded; close it/);
  assert.equal(sizeCli(repository.root, "--record-audit").status, 0);
  assert.equal((await repository.release(github)).result, 1, "a second record without the number keeps the refusal");
  assert.match(sizeCli(repository.root, "--record-audit", "--issue=101").output, /tracks issue #100, not #101/);
  issue.state = "closed";
  assert.equal((await repository.release(github)).result, 0);
  assert.equal(github.issues.length, 1);

  // Seen closed once, the issue is forgotten: the next release works without GitHub.
  assert.equal(repository.read().openAudit, null);
  addEntry();
  const offline = await repository.release({ fetch: async () => { throw new Error("offline"); } });
  assert.equal(offline.result, 0, offline.output);
});

test("a refused release and a GitHub failure leave every file as it was", async t => {
  const repository = releaseRepository({ edit: shrinkAudit });
  t.after(repository.cleanup);
  const offline = { fetch: async () => ({ ok: false, status: 503, statusText: "Unavailable" }) };
  await assert.rejects(repository.release(offline), /open issue lookup failed: 503/);
  const denied = stubGithub();
  const readOnly = { fetch: (url, options) => (options.method === "POST" ? { ok: false, status: 403, statusText: "Forbidden" } : denied.fetch(url, options)) };
  await assert.rejects(repository.release(readOnly), /opening the issue .* failed: 403/);

  const button = path.join(repository.root, "dist/button.js");
  const original = fs.readFileSync(button, "utf8");
  fs.writeFileSync(button, `import { heavy } from "heavy";\n${original}Button.heavy = heavy;\n`);
  const github = stubGithub();
  const refused = await repository.release(github);
  assert.equal(refused.result, 1);
  assert.match(refused.output, /outside allowedPackages: heavy/);
  assert.deepEqual(github.issues, []);
  fs.writeFileSync(button, original);
  assert.equal(repository.changed(), "");
});

test("a workspace release measures only when it releases the measured package", async t => {
  const bare = tempRepository(workspaceFiles({ "packages/other/package.json": { name: "other", version: "1.0.0" } }));
  t.after(bare.cleanup);
  assert.throws(() => sizeOptions(configOf(bare.root)), /size\.package must name one of @maxvyshniakov\/example, other/);
  assert.throws(() => sizeOptions(configOf(bare.root, { ...size, package: "absent" })), /absent is not released here/);
  assert.equal(sizeOptions(configOf(bare.root, { ...size, package: "other" })).pkg.name, "other");
  assert.equal(sizeOptions({ root: bare.root }), null);
});

test("a release without a size section measures, asks and writes nothing new", async t => {
  const repository = tempRepository(rootPackageFiles());
  t.after(repository.cleanup);
  const refuse = () => { throw new Error("called"); };
  const { result, output } = await quiet(() => runRelease({ root: repository.root, ...withDefaults({}) }, ["patch", "--date=2026-11-03"], { size: { fetch: refuse, token: refuse, build: refuse } }));
  assert.equal(result, 0);
  assert.equal(output, "@maxvyshniakov/example 0.2.0 -> 0.2.1 (2026-11-03)");
  assert.equal(fs.existsSync(path.join(repository.root, "size-baseline.json")), false);
});

test("installedDependencies lists what an install brings, with who asked for it", t => {
  const pkg = (name, fields) => ({ name, version: "1.0.0", ...fields });
  const { root, cleanup } = tempRepository({
    "node_modules/lib/package.json": pkg("lib", { dependencies: { a: "1" }, peerDependencies: { view: "1", extra: "1" }, peerDependenciesMeta: { extra: { optional: true } } }),
    "node_modules/a/package.json": pkg("a", { dependencies: { b: "1" }, peerDependencies: { silent: "1" }, peerDependenciesMeta: { silent: { optional: true } } }),
    "node_modules/a/node_modules/b/package.json": pkg("b", { dependencies: { a: "1", deep: "1" }, optionalDependencies: { platform: "1" } }),
    "node_modules/view/package.json": pkg("view"),
    "node_modules/unrelated/package.json": pkg("unrelated"),
  });
  t.after(cleanup);
  assert.deepEqual([...installedDependencies(root, "lib")], [["a", "lib"], ["view", "lib"], ["extra", "lib"], ["b", "a"], ["deep", "b"], ["platform", "b"]]);
  assert.throws(() => installedDependencies(root, "absent"), /absent is not installed/);
});

test("a release refuses an argument it does not know before it reads or writes anything", async t => {
  const repository = releaseRepository({ edit: shrinkAudit });
  t.after(repository.cleanup);
  const github = stubGithub();
  for (const flag of ["--dry-run", "--dat=2026-11-03", "--date", "-n"]) {
    await assert.rejects(repository.release(github, ["patch", flag]), new RegExp(`release: unknown argument ${flag} `));
  }
  assert.deepEqual(github.requests, []);
  assert.equal(repository.changed(), "");
});

test("a release builds first, and its changelog is ready before an issue is opened", async t => {
  const repository = releaseRepository({ edit: shrinkAudit });
  t.after(repository.cleanup);
  const github = stubGithub();
  const config = configOf(repository.root, { ...size, build: [process.execPath, "-e", `require("fs").appendFileSync("dist/button.js", 'Button.more = ${text("z", 40_000)};')`] });
  const release = deps => quiet(() => runRelease(config, ["patch"], { size: { fetch: github.fetch, token: () => "token", ...deps } }));
  const { result, output } = await release();
  assert.equal(result, 1);
  assert.match(output, /Bundle "button" jumped/, "it measured what the build wrote");
  repository.git("checkout", "--quiet", "--", ".");
  await assert.rejects(quiet(() => runRelease(configOf(repository.root, { ...size, build: [process.execPath, "-e", "process.exit(3)"] }), ["patch"], { size: { fetch: github.fetch } })), /size\.build failed/);
  assert.deepEqual(github.issues, []);

  // The size lines break the changelog only here: nothing may have been opened by then.
  const changelogFile = path.join(repository.root, "CHANGELOG.md");
  const intact = fs.readFileSync(changelogFile, "utf8");
  const breaking = { build: () => fs.writeFileSync(changelogFile, intact.replace("### Fixed\n\n- Fixed a thing.\n", "")) };
  await assert.rejects(release(breaking), /has no entries to release/);
  assert.deepEqual(github.issues, []);
});

test("the token hint of an audit names the permission it needs", async t => {
  const repository = releaseRepository({ edit: shrinkAudit });
  t.after(repository.cleanup);
  await assert.rejects(quiet(() => runRelease(repository.config, ["patch"], { size: { token: () => undefined } })), /the size audit needs GitHub.*read and write issues/);
});

test("an open audit issue is reused only for the same package", async t => {
  const repository = releaseRepository({ edit: shrinkAudit });
  t.after(repository.cleanup);
  const github = stubGithub([{ number: 7, state: "open", title: "Bundle size audit: @maxvyshniakov/example-extra: button", labels: ["audit"] }]);
  assert.equal((await repository.release(github)).result, 0);
  assert.equal(github.issues.length, 2);
  assert.equal(repository.read().openAudit.issue, 101);
});

test("a package outside node_modules or under an alias counts by its manifest's name", t => {
  const files = workspaceFiles({
    "packages/example/package.json": { ...manifest, exports: { ".": "./dist/index.js" } },
    "packages/example/dist/index.js": 'import { side } from "sibling";\nimport { aliased } from "short";\nexport const run = () => side() + aliased();\n',
    "packages/sibling/package.json": { name: "@scope/sibling", version: "1.0.0", type: "module", main: "src/index.js" },
    "packages/sibling/src/package.json": { type: "module" },
    "packages/sibling/src/index.js": `export const side = () => ${text("s", 7_000)};\n`,
    "node_modules/short/package.json": { name: "long-name", version: "1.0.0", type: "module", main: "index.js" },
    "node_modules/short/index.js": 'export const aliased = () => "a";\n',
  });
  const { root, cleanup } = tempRepository(files);
  t.after(cleanup);
  fs.symlinkSync("../packages/sibling", path.join(root, "node_modules/sibling"));
  const section = { package: "@maxvyshniakov/example", bundles: { full: { allowedPackages: [] } } };
  const { full } = measure(root, section).consumers;
  assert.match(compositionFailures("full", full, section.bundles.full).join("\n"), /outside allowedPackages: @scope\/sibling, long-name\./);
  assert.ok(full.moduleBytes["@scope/sibling/src/index.js"] > 7_000, "its bytes are reported");
  assert.ok(full.moduleBytes["long-name/index.js"] > 0);
});

test("installedDependencies names an alias by its manifest, finds what the archive ships, and stays in the consumer", t => {
  const pkg = (name, fields) => ({ name, version: "1.0.0", ...fields });
  const { root, cleanup } = tempRepository({
    "node_modules/outside/package.json": pkg("outside", { dependencies: { climbed: "1" } }),
    "consumer/node_modules/lib/package.json": pkg("lib", { dependencies: { short: "npm:long-name@1", outside: "1" } }),
    "consumer/node_modules/lib/dist/node_modules/@scope/shipped/package.json": pkg("@scope/shipped"),
    "consumer/node_modules/lib/dist/node_modules/bare/index.js": "",
    "consumer/node_modules/short/package.json": pkg("long-name", { dependencies: { deep: "1" } }),
  });
  t.after(cleanup);
  assert.deepEqual([...installedDependencies(path.join(root, "consumer"), "lib")].sort(), [
    ["@scope/shipped", "lib"], ["bare", "lib"], ["deep", "long-name"], ["long-name", "lib"], ["outside", "lib"],
  ]);
});

test("the packed consumer fails on a package outside allowedDependencies", async t => {
  const { root, cleanup } = tempRepository(rootPackageFiles({
    "package.json": { ...manifest, exports: { ".": "./dist/index.js" }, files: ["dist"] },
    "dist/index.js": "export const one = 1;\n",
    "archive/package/package.json": { name: "local", version: "1.0.0" },
  }));
  t.after(cleanup);
  // An archive the consumer can install without a registry.
  const archive = path.join(root, "local.tgz");
  assert.equal(spawnSync("tar", ["-czf", archive, "-C", path.join(root, "archive"), "package"]).status, 0);
  const file = path.join(root, "package.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), dependencies: { local: `file:${archive}` } }));
  const check = allowedDependencies => quiet(() => runPackedConsumer({ root, ...withDefaults({ packedConsumer: { types: false, allowedDependencies } }) }));
  const [allowed, refused] = [await check(["local"]), await check([])];
  assert.equal(allowed.result, true, allowed.output);
  assert.equal(refused.result, false);
  assert.match(refused.output, /outside packedConsumer\.allowedDependencies: local \(from @maxvyshniakov\/example\)/);
});

test("CSS a script imports counts in the composition, and does not break the measurement", t => {
  const { root, cleanup } = tempRepository(builtFiles({
    "package.json": { ...manifest, exports: { ".": "./dist/index.js" } },
    "dist/index.js": 'import "./own.css";\nimport "themed/theme.css";\nexport const one = 1;\nexport const later = () => import("./later.js");\n',
    "dist/later.js": 'import "./later.css";\nexport const two = 2;\n',
    "dist/own.css": ".own { color: red; }\n",
    "dist/later.css": ".later { color: blue; }\n",
    "node_modules/themed/package.json": { name: "themed", version: "1.0.0" },
    "node_modules/themed/theme.css": ".themed { color: green; }\n",
  }));
  t.after(cleanup);
  const section = { bundles: { full: { allowedPackages: [], excludedModules: ["/dist/own.css"] } } };
  const { full } = measure(root, section).consumers;
  const failures = compositionFailures("full", full, section.bundles.full).join("\n");
  assert.match(failures, /holds excluded module\(s\): \/dist\/own\.css/);
  assert.match(failures, /outside allowedPackages: themed\./);
  assert.deepEqual(Object.keys(full.moduleBytes), ["dist/index.js"], "bytes are the scripts'");
});

test("a stylesheet's composition holds what it imports, by url() too", t => {
  const { root, cleanup } = tempRepository(builtFiles({
    "dist/styles.css": '@import url(./tokens.css);\n@import url("./more.css") layer(base);\n@import "@scope";\n@import "themed/x.css";\n',
    "dist/more.css": ".more { color: red; }\n",
  }));
  t.after(cleanup);
  const { css } = measure(root).consumers;
  const own = file => path.join(root, "dist", file);
  for (const file of ["styles.css", "tokens.css", "more.css"]) assert.ok(Object.hasOwn(css.modules, own(file)), file);
  assert.match(compositionFailures("css", css, { allowedPackages: [] }).join("\n"), /outside allowedPackages: @scope, themed\./);
  assert.throws(() => measure(root, { bundles: { css: { entry: "./styles.css", allowedPackages: [], source: () => "" } } }), /source cannot be used with a stylesheet/);

  fs.writeFileSync(path.join(root, "outside.css"), "");
  fs.writeFileSync(own("styles.css"), '@import "../outside.css";\n');
  assert.throws(() => reachableFiles(own("styles.css"), path.join(root, "dist")), /outside\.css \(imported by styles\.css\) is outside /);
});

test("the exports report follows imports and ignores text that only looks like one", t => {
  const { root, cleanup } = tempRepository(builtFiles({
    "package.json": { ...manifest, exports: { ".": "./dist/index.js" } },
    "dist/index.js": 'import data from "../shared.js";\n// import x from "./gone.js"\nexport const help = `import y from "../../elsewhere.js"`;\nexport { data };\nexport * from "./button.js";\n',
    "shared.js": "export default 1;\n",
  }));
  t.after(cleanup);
  const { entries } = measure(root, { bundles: { full: { allowedPackages: ["tiny"] } } });
  assert.equal(entries["."].files, 4, "index, shared, button and its lazy chunk");
});

test("nested conditions and fallback arrays are measured at their runtime target", t => {
  for (const value of [
    { import: { types: "./dist/index.d.ts", default: "./dist/index.js" } },
    ["./dist/index.js"],
    { node: "./dist/index.js", types: "./dist/index.d.ts" },
  ]) {
    const { root, cleanup } = tempRepository(builtFiles({ "package.json": { ...manifest, exports: { ".": value } } }));
    t.after(cleanup);
    const { consumers, entries } = measure(root, { bundles: { full: { allowedPackages: ["tiny"] } } });
    assert.deepEqual(Object.keys(entries), ["."], JSON.stringify(value));
    assert.ok(Object.hasOwn(consumers.full.modules, path.join(root, "dist/button.js")), JSON.stringify(value));
  }
});

test("a string exports is measured as the root export", t => {
  const { root, cleanup } = tempRepository(builtFiles({ "package.json": { ...manifest, exports: "./dist/index.js" } }));
  t.after(cleanup);
  const { consumers, entries } = measure(root, { bundles: { full: { allowedPackages: ["tiny"] } } });
  assert.deepEqual(Object.keys(entries), ["."]);
  assert.ok(Object.hasOwn(consumers.full.modules, path.join(root, "dist/button.js")));
});
