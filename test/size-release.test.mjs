// The bundle-size gate on real `bun build` bundles, and what `package-kit release` does with it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseChangelog } from "../src/changelog.mjs";
import { withDefaults } from "../src/config.mjs";
import { installedDependencies } from "../src/packed-consumer.mjs";
import { runRelease } from "../src/release.mjs";
import { measureSizes, sizeOptions } from "../src/size.mjs";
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
  assert.deepEqual([issue.title, issue.labels], ["Bundle size audit: button", ["audit"]]);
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
  assert.equal(repository.read().openAudit, null);
  assert.match((await repository.release(github)).output, /size audit issue #100 is open/);
  issue.state = "closed";
  assert.equal((await repository.release(github)).result, 0);
  assert.equal(github.issues.length, 1);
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
