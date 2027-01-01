import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { eslintDisableFindings, hygieneConfig, maskJs, packageOverrideFindings, parseHygieneArgs, runTestHygiene, scan } from "../src/test-hygiene.mjs";
import { isolatedGitEnv, kitRoot } from "./fixtures.mjs";

const lines = list => list.map(({ line }) => line);
const BASELINE = "consumer-hygiene-baseline.json";
const CONSUMER = { testHygiene: { consumer: true } };

function repository(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "consumer-hygiene-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = isolatedGitEnv();
  const git = (...args) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
  const write = entries => {
    for (const [file, text] of Object.entries(entries)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
  };
  git("init", "-q", "-b", "main");
  write(files);
  return {
    root,
    write,
    commit: () => { git("add", "-A"); git("commit", "-q", "-m", "change"); },
    baseline: () => JSON.parse(fs.readFileSync(path.join(root, BASELINE), "utf8")),
  };
}

function run(root, args = [], config = CONSUMER) {
  const out = [], err = [];
  const code = runTestHygiene({ root, config, args, env: {}, print: line => out.push(line), printError: line => err.push(line) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("eslint-disable comments need a -- reason", () => {
  const text = [
    "// eslint-disable-next-line no-console",
    "// eslint-disable-next-line no-console -- The CLI prints its result.",
    "/* eslint-disable */",
    "/* eslint-disable no-alert -- Legacy page, see #12. */",
    "run(); // eslint-disable-line",
    "{/* eslint-disable-next-line react/no-danger */}",
    "// eslint-disable-next-line no-console --",
    "// eslint-disable-next-line no-console -- ---",
    "// eslint-disable-next-line some--rule",
    "/* eslint-disable no-alert --", // a reason may continue on the next line
    "   Legacy page. */",
    "/* eslint-enable no-alert */",
    "const sample = '// eslint-disable-next-line no-console';", // a string
    "// Never write eslint-disable without a reason.", // prose, not a directive
  ].join("\n");
  assert.deepEqual(lines(eslintDisableFindings(text)), [1, 3, 5, 6, 7, 8, 9]);
});

test("package overrides in stylesheets: data-slot selectors, private properties and !important", () => {
  const css = [
    '[data-slot="dialog"] { color: red; }',
    ".a { --sk-track: 1px; }",
    ".b { width: var(--sk-track); }",
    ".c { color: red !important; }",
    ".d { color: red ! IMPORTANT; }",
    "[data-slot^=dialog-] .e { color: red; }",
    '/* [data-slot="dialog"] { color: red !important; } */',
    '.f::after { content: "!important"; }',
    ".g { --app-gap: 1px; background: url(https://example.com/a.png); }",
    "a:not([data-slot]) { color: red; }", // names no package part
  ].join("\n");
  assert.deepEqual(lines(packageOverrideFindings("src/app.css", css)), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(lines(packageOverrideFindings("src/app.scss", "// color: red !important;\n.a { color: red !important; }\n")), [2]);
});

test("package overrides in TSX: selectors, Tailwind variants and inline CSS, not rendered slots or logic", () => {
  const tsx = [
    '<Dialog className="[&_[data-slot=dialog-title]]:p-0" />;',
    '<Card className="has-data-[slot=card-action]:grid" />;',
    '<div style={{ "--sk-track": "1px" }} />;',
    'root.querySelector("[data-slot=\\"sheet\\"]");',
    "const css = `.a { color: red !important; }`;",
    '<div className="',
    "  [&_[data-slot=card]]:p-0 [color:red!important]",
    '" />;',
    '<div data-slot="app-header" />;',
    "if (ready && !important) skip();",
    "// [data-slot=dialog] was styled here",
  ].join("\n");
  assert.deepEqual(lines(packageOverrideFindings("src/app.tsx", tsx)), [1, 2, 3, 4, 5, 7, 7]);
});

test("UPSTREAM(owner/repo#N) excuses the marked override only, and only for a third-party package", () => {
  const css = [
    "/* UPSTREAM(emilkowalski/sonner#42): the toast",
    "   ignores its offset. */",
    '[data-slot="toast"],',
    '[data-slot="toaster"] {',
    "  margin: 0 !important;",
    "}",
    ".next { margin: 0 !important; }", // 7
    ".x {",
    "  top: 0 !important; /* UPSTREAM(emilkowalski/sonner#42) */",
    "  left: 0 !important;", // 10
    "}",
    "/* UPSTREAM(emilkowalski/sonner#42) */",
    "@layer app {", // a marker above a container does not excuse everything in it
    "  .y { top: 0 !important; }", // 14
    "}",
    "/* UPSTREAM(maxvyshniakov/sid-kit#7) */", // an owned package is fixed at its source
    '[data-slot="card"] { color: red; }', // 17
    "/* UPSTREAM(sonner) */",
    ".z { top: 0 !important; }", // 19
  ].join("\n");
  assert.deepEqual(lines(packageOverrideFindings("src/app.css", css)), [7, 10, 14, 17, 19]);

  const tsx = [
    "{/* UPSTREAM(emilkowalski/sonner#42): no offset prop */}",
    '<Toaster className="[&_[data-slot=toast]]:m-0" />',
    '<Toaster className="[&_[data-slot=toast]]:m-0" />', // 3
    "// UPSTREAM(maxvyshniakov/sid-kit#7)",
    'const a = "[data-slot=card]";', // 5
    'const b = "[data-slot=toast]"; // UPSTREAM(emilkowalski/sonner#42)',
    'const c = "[data-slot=toast]";', // 7: the marker above trails other code
  ].join("\n");
  assert.deepEqual(lines(packageOverrideFindings("src/app.tsx", tsx)), [3, 5, 7]);
});

test("publicHooks, privateProperties and ownedOwners adjust what counts", () => {
  const css = '[data-slot="app-header"] { --sk-fg: red; --dg-row: 1px; }\n/* UPSTREAM(acme/ui#1) */\n[data-slot="tab"] { color: red; }\n';
  assert.deepEqual(lines(packageOverrideFindings("a.css", css)), [1, 1]);
  assert.deepEqual(lines(packageOverrideFindings("a.css", css, {
    publicHooks: ["app-*", "--sk-fg"], privateProperties: ["--sk-*", "--dg-*"], ownedOwners: ["Acme"],
  })), [1, 3]);
});

test("a sample consumer turns red on a new override and unreasoned disable, green once marked, reasoned or removed", t => {
  const repo = repository(t, {
    "src/legacy.css": ".a { top: 0 !important; }\n",
    "src/legacy.ts": "// eslint-disable-next-line no-console\nconsole.log(1);\n",
    "src/__tests__/a.test.tsx": 'root.querySelector("[data-slot=card]");\n', // tests may query slots
  });
  const unexplained = run(repo.root, ["--init"]);
  assert.equal(unexplained.code, 1);
  assert.match(unexplained.err, /--reason/);
  assert.ok(!fs.existsSync(path.join(repo.root, "test-hygiene-baseline.json")), "a refused --init writes nothing");

  const init = run(repo.root, ["--init", "--reason", "Predates the rule; tracked in #44."]);
  assert.equal(init.code, 0, init.err);
  assert.deepEqual(repo.baseline(), {
    version: 1,
    reasons: { "eslint-disable-reason": "Predates the rule; tracked in #44.", "package-override": "Predates the rule; tracked in #44." },
    rules: { "eslint-disable-reason": { "src/legacy.ts": 1 }, "package-override": { "src/legacy.css": 1 } },
  });
  repo.commit();
  assert.equal(run(repo.root).code, 0);

  repo.write({
    "src/new.css": '[data-slot="toast"] { color: red; }\n',
    "src/new.ts": "// eslint-disable-next-line no-alert\nalert(1);\n",
  });
  const red = run(repo.root);
  assert.equal(red.code, 1);
  assert.match(red.err, /package-override in src\/new\.css: 1 findings, baseline allows 0/);
  assert.match(red.err, /src\/new\.css:1: /);
  assert.match(red.err, /eslint-disable-reason in src\/new\.ts: 1 findings, baseline allows 0/);

  repo.write({
    "src/new.css": '/* UPSTREAM(emilkowalski/sonner#42) */\n[data-slot="toast"] { color: red; }\n',
    "src/new.ts": "// eslint-disable-next-line no-alert -- The host has no dialog.\nalert(1);\n",
  });
  const green = run(repo.root);
  assert.equal(green.code, 0, green.err);

  // Fixing legacy code lowers the baseline; the reason leaves with a rule's last entry.
  repo.write({ "src/legacy.css": ".a { top: 0; }\n" });
  assert.equal(run(repo.root).code, 1);
  assert.equal(run(repo.root, ["--update"]).code, 0);
  assert.deepEqual(repo.baseline().rules["package-override"], {});
  assert.deepEqual(repo.baseline().reasons, { "eslint-disable-reason": "Predates the rule; tracked in #44." });
  assert.equal(run(repo.root).code, 0);
});

test("baselined consumer findings without a reason fail", t => {
  const repo = repository(t, {
    "src/legacy.css": ".a { top: 0 !important; }\n",
    [BASELINE]: JSON.stringify({ version: 1, reasons: { "package-override": " " }, rules: { "package-override": { "src/legacy.css": 1 } } }),
  });
  const result = run(repo.root);
  assert.equal(result.code, 1);
  assert.match(result.err, /consumer-hygiene-baseline\.json gives no reason for package-override/);
});

test("--init adds a consumer rule to an existing baseline with a reason of its own", t => {
  const repo = repository(t, {
    "src/legacy.css": ".a { top: 0 !important; }\n",
    "src/legacy.ts": "// eslint-disable-next-line no-console\nconsole.log(1);\n",
    [BASELINE]: JSON.stringify({ version: 1, reasons: { "package-override": "Old skin." }, rules: { "package-override": { "src/legacy.css": 1 } } }),
  });
  const before = repo.baseline();
  const unexplained = run(repo.root, ["--init"]);
  assert.equal(unexplained.code, 1);
  assert.match(unexplained.err, /--reason/);
  assert.deepEqual(repo.baseline(), before);

  const init = run(repo.root, ["--init", "--reason", "Predates the rule."]);
  assert.equal(init.code, 0, init.err);
  assert.deepEqual(repo.baseline(), {
    version: 1,
    reasons: { "package-override": "Old skin.", "eslint-disable-reason": "Predates the rule." },
    rules: { "package-override": { "src/legacy.css": 1 }, "eslint-disable-reason": { "src/legacy.ts": 1 } },
  });
  assert.equal(run(repo.root).code, 0);
});

test("--update keeps the counts and the reason of a consumer rule that is off", t => {
  const off = { reasons: { "package-override": "Old skin." }, rules: { "package-override": { "src/legacy.css": 1 } } };
  const repo = repository(t, {
    "src/legacy.css": ".a { top: 0 !important; }\n",
    "src/legacy.ts": "console.log(1);\n",
    [BASELINE]: JSON.stringify({
      version: 1,
      reasons: { ...off.reasons, "eslint-disable-reason": "Predates the rule." },
      rules: { ...off.rules, "eslint-disable-reason": { "src/legacy.ts": 1 } },
    }),
  });
  const update = run(repo.root, ["--update"], { testHygiene: { rules: ["eslint-disable-reason"] } });
  assert.equal(update.code, 0, update.err);
  assert.deepEqual(repo.baseline(), { version: 1, reasons: off.reasons, rules: { ...off.rules, "eslint-disable-reason": {} } });
});

test("consumer rules are opt-in, add to explicit rules, and adopt beside an existing baseline", t => {
  const repo = repository(t, { "src/a.css": ".a { top: 0 !important; }\n" });
  assert.equal(run(repo.root, ["--init"], {}).code, 0);
  assert.equal(run(repo.root, [], {}).code, 0, "off by default");
  assert.ok(!fs.existsSync(path.join(repo.root, BASELINE)));
  repo.commit();

  const config = { testHygiene: { consumer: true, rules: ["fixed-sleep"] } };
  assert.equal(run(repo.root, ["--init", "--reason=Predates the rule."], config).code, 0);
  assert.deepEqual(repo.baseline().rules["package-override"], { "src/a.css": 1 });
  assert.equal(run(repo.root, [], config).code, 0);

  const clash = run(repo.root, [], { testHygiene: { consumer: true, consumerBaseline: "./test-hygiene-baseline.json" } });
  assert.equal(clash.code, 1);
  assert.match(clash.err, /consumerBaseline/);
});

test("the command runs the consumer rules from package-kit.config.mjs", t => {
  const repo = repository(t, {
    "package-kit.config.mjs": 'export default { testHygiene: { consumer: true, publicHooks: ["app-*"] } };\n',
    "src/a.css": '[data-slot="app-header"] { top: 0; }\n[data-slot="card"] { top: 0; }\n',
  });
  const result = spawnSync(process.execPath, [path.join(kitRoot, "src/cli.mjs"), "test-hygiene"], { cwd: repo.root, env: isolatedGitEnv(), encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /src\/a\.css:2: /);
  assert.doesNotMatch(result.stderr, /src\/a\.css:1: /);
});

test("JSX attributes and text neither hide comments and overrides nor invent them", () => {
  const disables = text => lines(eslintDisableFindings(text));
  const overrides = text => lines(packageOverrideFindings("src/a.tsx", text));

  assert.deepEqual(disables('<div className="\n  p-4\n" /> // eslint-disable-next-line no-console\n'), [3]);
  assert.deepEqual(disables('<Code text="\n  // eslint-disable-next-line no-console\n" />;\n'), []);
  assert.deepEqual(disables("const a = <p>{a} / {b} {/* eslint-disable-next-line no-console */}</p>;\n"), [1]);
  assert.deepEqual(disables("const a = <div><p>Don't click</p> {/* eslint-disable-next-line no-console */}</div>;\n"), [1]);
  assert.deepEqual(disables("<p>Don't click</p> {/* eslint-disable-next-line no-console */}\n"), [1]);
  assert.deepEqual(disables("const a = <p>see // eslint-disable-line</p>;\n"), [], "JSX text has no comments");

  assert.deepEqual(overrides('<div className="\n  bg-[url(https://a.com/x.png)] [&_[data-slot=dialog]]:p-0\n" />;\n'), [2]);
  assert.deepEqual(overrides('<Comp css="\n  color: red !important;\n" />;\n'), [2]);
  assert.deepEqual(overrides("const a = <p>Don't use [data-slot=card] or --sk-track</p>;\n"), [], "JSX text is prose");
});

test("the lexer tells JSX from generics, casts and comparisons", () => {
  const disables = text => lines(eslintDisableFindings(text));
  const tail = "\nconst s = '// eslint-disable-line'; // eslint-disable-line\n";
  for (const code of [
    "const id = <T,>(x: T) => x;",
    "const id = <T extends object>(x: T) => x;",
    "const id = <T>(x: T) => x;",
    "const el = <HTMLElement>node;",
    "interface Call { <T>(x: T): void }",
    "const less = a <b && c> d;",
    "const el = <List<Item> items={[1]} render={x => <li key={x}>it's {x}</li>} />;",
    "const el = <><b.c-d on:x='a\\' /* c */ {...rest}>isn't</b.c-d> a / b</>;",
    "const el = ok ? <i>'</i> : `${<b>`</b>}'`;",
  ]) assert.deepEqual(disables(code + tail), [2], code);

  const { noComments, codeOnly, strings } = maskJs('const a = <p title="t">it\'s {"x"} {/* c */}</p> / /re/;\n');
  assert.equal(noComments, 'const a = <p title="t">it\'s {"x"} {       }</p> / /re/;\n');
  assert.equal(codeOnly, 'const a = <p title=" ">     {" "} {       }</p> / /  /;\n');
  assert.equal(strings, '                   "t"       "x"                       \n');
});

test("a regex literal is not a string", () => {
  assert.deepEqual(packageOverrideFindings("scripts/lint.mjs", "const re = /!important/;\nconst s = /\\[data-slot=foo\\]/;\nconst p = /--sk-x/;\n"), []);
});

test("prose and non-null assertions are not !important", () => {
  for (const [file, text] of [
    ["src/copy.ts", 'const msg = "Saved! Important: reload.";'],
    ["src/copy.ts", "const msg = `Done!\nImportant: reload`;"],
    ["src/copy.ts", 'const msg = "Careful! important step";'],
    ["src/alert.tsx", "export const A = () => <p>Heads up! Important update</p>;"],
    ["src/alert.tsx", "export const A = () => <p>Write !important sparingly</p>;"],
    ["src/logic.ts", "const x = item!\nimportant()"],
  ]) assert.deepEqual(packageOverrideFindings(file, text), [], text);
  assert.deepEqual(lines(packageOverrideFindings("src/a.ts", 'el.style.cssText = "top: 0 !IMPORTANT";')), [1]);
  assert.deepEqual(lines(packageOverrideFindings("src/a.ts", 'const css = ".a { top: 0 ! important; }";')), [1]);
});

test("browser checks may query slots but still need reasons for eslint-disable", t => {
  const text = "await page.locator('[data-slot=\"dialog\"]').click();\n// eslint-disable-next-line no-console\n";
  const { root } = repository(t, { "scripts/check-dialog.mjs": text, "scripts/build.mjs": text });
  const { findings } = scan(root, hygieneConfig(CONSUMER));
  assert.deepEqual(Object.keys(findings["package-override"]), ["scripts/build.mjs"]);
  assert.deepEqual(lines(findings["eslint-disable-reason"]["scripts/check-dialog.mjs"]), [2]);
});

test("UPSTREAM covers a multi-line literal opened on its line, and a rule inside a template", () => {
  const at = (file, text) => lines(packageOverrideFindings(file, text));
  const rule = '  [data-slot="toast"] { margin: 0 !important; }';
  const mark = "UPSTREAM(emilkowalski/sonner#42)";
  assert.deepEqual(at("a.ts", `// ${mark}\nconst css = \`\n${rule}\n\`;\nconst b = "[data-slot=card]";\n`), [5]);
  assert.deepEqual(at("a.ts", `const css = \`\n  /* ${mark} */\n${rule}\n${rule}\n\`;\n`), [4, 4]);
  assert.deepEqual(at("a.ts", `const css = \`\n  /* ${mark} */\n  .t { top: \${y} !important;\n    left: 0 !important; }\n\`;\n`), []);
  assert.deepEqual(at("a.ts", `// UPSTREAM(maxvyshniakov/sid-kit#7)\nconst css = \`\n${rule}\n\`;\n`), [3, 3]);
  assert.deepEqual(at("a.tsx", `{/* ${mark} */}\n<Toaster className="\n  [&_[data-slot=toast]]:m-0\n" />;\n`), []);
});

test("Sass and Less interpolation is not a nested block", () => {
  const mark = "/* UPSTREAM(emilkowalski/sonner#42) */";
  const at = (file, text) => lines(packageOverrideFindings(file, text));
  assert.deepEqual(at("src/a.scss", `${mark}\n.toast {\n  margin: #{$gap} !important;\n}\n`), []);
  assert.deepEqual(at("src/a.scss", `${mark}\n.toast-#{$name} {\n  margin: 0 !important;\n}\n.b { top: 0 !important; }\n`), [5]);
  assert.deepEqual(at("src/a.less", `${mark}\n.toast-@{name} {\n  margin: 0 !important;\n}\n`), []);
  assert.deepEqual(at("src/a.scss", `${mark}\n.toast {\n  .b { margin: #{$gap} !important; }\n}\n`), [3], "a nested rule still is");
});

test("--reason= takes a text that starts with --", () => {
  assert.equal(parseHygieneArgs(["--init", "--reason=--sk-* legacy"]).reason, "--sk-* legacy");
  assert.throws(() => parseHygieneArgs(["--init", "--reason", "--update"]), /--reason requires a text/);
  assert.throws(() => parseHygieneArgs(["--init", "--reason= "]), /--reason requires a text/);
});

test("a consumer baseline entry raised above the base fails the check and --update, which leaves the file alone", t => {
  const repo = repository(t, { "src/legacy.css": ".a { top: 0 !important; }\n" });
  assert.equal(run(repo.root, ["--init", "--reason", "Predates the rule."]).code, 0);
  repo.commit();

  const raised = repo.baseline();
  raised.rules["package-override"]["src/legacy.css"] = 2;
  const text = JSON.stringify(raised);
  repo.write({ "src/legacy.css": ".a { top: 0 !important; left: 0 !important; }\n", [BASELINE]: text });
  for (const args of [[], ["--update"]]) {
    const result = run(repo.root, args);
    assert.equal(result.code, 1);
    assert.match(result.err, /raises package-override for src\/legacy\.css to 2 \(the base has 1\)/);
    assert.equal(fs.readFileSync(path.join(repo.root, BASELINE), "utf8"), text);
  }
});
