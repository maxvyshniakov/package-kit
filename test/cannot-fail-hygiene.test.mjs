import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { conditionalAssertFindings, runTestHygiene, unguardedLoopAssertFindings } from "../src/test-hygiene.mjs";
import { isolatedGitEnv } from "./fixtures.mjs";

const lines = list => list.map(({ line }) => line);
/** The code as the body of one test: its first line is line 2. */
const inTest = code => `it("works", async () => {\n${code}\n});`;
const loops = code => lines(unguardedLoopAssertFindings(code));
const branches = code => lines(conditionalAssertFindings(code));

test("unguarded-loop-assert flags assertions that an empty collection skips", () => {
  for (const [name, code, expected = [2]] of [
    ["for-of", "for (const item of items) { expect(item.ok).toBe(true); }"],
    ["node assert", "for (const item of items) assert.equal(item.ok, true);"],
    ["bare assert", "for (const item of items) assert(item.ok);"],
    ["property, destructured", "for (const [key, value] of result.rows) { expect(value).toBe(key); }"],
    ["call", "for (const el of screen.getAllByRole('row')) { expect(el).toBeVisible(); }"],
    ["for await", "for await (const chunk of stream()) { expect(chunk).toBeDefined(); }"],
    ["index loop", "for (let i = 0; i < items.length; i++) { expect(items[i]).toBe(i); }"],
    ["reverse index loop", "for (let i = items.length - 1; i >= 0; i--) { expect(items[i]).toBe(i); }"],
    ["count bound", "for (let i = 0; i < count; i++) { expect(at(i)).toBe(i); }"],
    ["forEach", "items.forEach(item => { expect(item.ok).toBe(true); });"],
    ["optional forEach", "result?.items?.forEach(item => expect(item.ok).toBe(true));"],
    ["multi-line chain", "items\n  .filter(item => item.on)\n  .forEach(item => expect(item.ok).toBe(true));", [4]],
    ["deep inside the body", "for (const item of items) {\n  await waitFor(() => {\n    expect(item.ok).toBe(true);\n  });\n}"],
    ["a loop in a braceless loop", "for (const key of ['a', 'b'])\n  for (const item of items[key])\n    expect(item).toBe(key);", [3]],
    ["only a spread in the literal", "for (const item of [...items]) expect(item).toBe(1);"],
    ["an empty literal filled later", "const seen = [];\ncollect(seen);\nfor (const item of seen) expect(item).toBe(1);", [4]],
    ["a filtered literal", "for (const n of [1, 2].filter(isOdd)) expect(n).toBe(1);"],
    ["entries of a variable", "for (const [k, v] of Object.entries(map)) expect(v).toBe(k);"],
  ]) assert.deepEqual(loops(inTest(code)), expected, name);
});

test("unguarded-loop-assert allows loops that always run and loops without assertions", () => {
  for (const [name, code] of [
    ["array literal", 'for (const x of ["a", "b"]) expect(x).toBeTruthy();'],
    ["array literal of arrays", "for (const [a, b] of [\n  [1, 2],\n  [2, 3],\n]) { expect(a + 1).toBe(b); }"],
    ["array literal as const", 'for (const x of ["a", "b"] as const) expect(x).toBeTruthy();'],
    ["array literal forEach", "[1, 2].forEach(n => expect(n).toBeTruthy());"],
    ["mapped literal", "for (const n of [1, 2].map(double)) expect(n).toBeTruthy();"],
    ["entries of a literal", "for (const [i, n] of [1, 2].entries()) expect(n).toBe(i + 1);"],
    ["entries of an object literal", "for (const [k, v] of Object.entries({ a: 1 })) expect(v).toBe(k);"],
    ["Set of a literal", "new Set([1, 2]).forEach(n => expect(n).toBeTruthy());"],
    ["const table", "const cases: Array<[string, () => void]> = [\n  ['a', run],\n];\nfor (const [name, fn] of cases) expect(fn(name)).toBe(1);"],
    ["numeric bound", "for (let i = 0; i < 3; i++) { expect(i).toBeLessThan(3); }"],
    ["numeric bound with a separator", "for (let i = 0; i <= 1_000; i += 1) expect(i).toBe(i);"],
    ["countdown from a literal", "for (let i = 3; i > 0; i--) expect(i).toBeTruthy();"],
    ["const numeric bound", "const RUNS = 20;\nfor (let i = 0; i < RUNS; i++) expect(i).toBe(i);"],
    ["length of a const table", "const rows = [1, 2];\nfor (let i = 0; i < rows.length; i++) expect(rows[i]).toBe(i + 1);"],
    ["no assertion", "for (const item of items) item.click();\nexpect(done).toBe(true);"],
    ["assertion after a braceless loop", "for (const item of items) item.click()\nexpect(done).toBe(true)"],
    ["asymmetric matcher is no assertion", "for (const item of items) want.push(expect.objectContaining(item));"],
    ["assertion in a comment", "for (const item of items) {\n  // expect(item).toBe(1);\n  item.click();\n}"],
    ["assertion in a string", 'for (const item of items) { log("expect(item).toBe(1)"); }'],
    ["loop in a string", 'const sample = "for (const x of items) { expect(x).toBe(1); }";\nexpect(sample).toBe(1);'],
    ["loop in a template", "const sample = `\nfor (const x of items) { expect(x).toBe(1); }\n`;"],
  ]) assert.deepEqual(loops(inTest(code)), [], name);
});

test("unguarded-loop-assert accepts a preceding non-empty guard on the same collection", () => {
  const loop = "\nfor (const item of items) { expect(item.ok).toBe(true); }";
  for (const guard of [
    "expect(items.length).toBeGreaterThan(0);",
    "expect(items.length).toBeGreaterThanOrEqual(1);",
    'expect(items.length, "has rows").toBeGreaterThan(0);',
    "expect(items.length).toBe(3);",
    "expect(items.length).not.toBe(0);",
    "expect(items.size).toBeGreaterThan(0);",
    "expect(items).not.toHaveLength(0);",
    "expect(items).toHaveLength(3);",
    "expect(items).toHaveLength(expected.length);",
    "expect(items).toEqual([1, 2]);",
    "expect(\n  items,\n)\n  .not.toEqual([]);",
    "assert.ok(items.length > 0);",
    'assert.ok(items.length > 0, "has rows");',
    "assert(items.length >= 2 && ready);",
    "assert.equal(items.length, 3);",
    "assert.strictEqual(items.length, 3);",
    "assert.notEqual(items.length, 0);",
    "assert.deepEqual(items, [1, 2]);",
    'if (items.length === 0) throw new Error("no items");',
    'if (!items.length) { throw new Error("no items"); }',
    'if (items.length < 1) assert.fail("no items");',
    "assert.deepEqual(items.map(nameOf).sort(), ['a', 'b']);", // items come out only if items went in
    "expect(items.filter(isOn).length).toBeGreaterThan(0);",
    "assert.ok(items.some(isOn));",
    "assert.ok(items.includes(first) && ready);",
    "expect.assertions(3);",
  ]) assert.deepEqual(loops(inTest(guard + loop)), [], guard);

  for (const [code, name] of [
    ["expect(items.length).toBeGreaterThan(0);\nitems.forEach(item => expect(item.ok).toBe(true));", "forEach"],
    ["expect(items.length).toBeGreaterThan(0);\nfor (let i = 0; i < items.length; i++) expect(items[i]).toBe(i);", "index loop"],
    ["assert.ok(count);\nfor (let i = 0; i < count; i++) assert.equal(at(i), i);", "a truthy count"],
    ["await waitFor(() => { expect(items.length).toBeGreaterThan(0); });\nfor (const item of items) expect(item).toBe(1);", "waitFor"],
    ["expect(count).toBeGreaterThan(0);\nfor (let i = 0; i < count; i++) expect(at(i)).toBe(i);", "count"],
    ["expect(items.length).toBeGreaterThan(0);\nfor (const [i, item] of items.entries()) expect(item).toBe(i);", "entries()"],
    ["expect(items.length).toBeGreaterThan(0);\nconst names = items.map(nameOf);\nfor (const name of names) expect(name).toBe(1);", "a const mapped from it"],
    ["expect(Object.keys(map).length).toBeGreaterThan(0);\nfor (const [k, v] of Object.entries(map)) expect(v).toBe(k);", "object keys"],
    ['expect(all("a")).toHaveLength(2);\nfor (const a of all("a")) expect(a).toBe(1);', "the same call"],
    ["await expect(rows).toHaveCount(3);\nfor (const row of await rows.all()) await expect(row).toBeVisible();", "a Playwright locator"],
  ]) assert.deepEqual(loops(inTest(code)), [], name);
});

test("unguarded-loop-assert is not fooled by something that does not prove this collection non-empty", () => {
  const loop = "for (const item of items) { expect(item.ok).toBe(true); }";
  for (const [guard, line = 3] of [
    ["expect(items.length).toBe(0);"],
    ["expect(items).toHaveLength(0);"],
    ["expect(items).toEqual([]);"],
    ["expect(items.length).toBeGreaterThanOrEqual(0);"],
    ["expect(items).toBeDefined();"],
    ["expect(items).toBeTruthy();"],
    ["assert.deepEqual(items.filter(isBad), []);"],
    ["assert.equal(items.filter(isBad).length, 0);"],
    ["assert.ok(items.every(isOn));"], // true for an empty array
    ["assert.ok(!items.some(isBad));"],
    ["assert.ok(items);"], // an empty array is truthy
    ['if (!items) throw new Error("no items");'],
    ["page.on('load', () => { expect(items.length).toBeGreaterThan(0); });"],
    ["expect(others.length).toBeGreaterThan(0);"],
    ["expect(more.items.length).toBeGreaterThan(0);"],
    ["assert.ok(items.length >= 0);"],
    ["assert.ok(items.length > 0 || optional);"],
    ["if (items.length === 0) return;"],
    ["if (items.length === 0 && strict) throw new Error();"],
    ["if (strict) expect(items.length).toBeGreaterThan(0);"],
    ["if (strict) {\n  expect(items.length).toBeGreaterThan(0);\n}", 5],
    ["// expect(items.length).toBeGreaterThan(0);"],
    ['log("expect.assertions(3)");'],
    ["expect.assertions(0);"],
  ]) assert.deepEqual(loops(inTest(`${guard}\n${loop}`)), [line], guard);

  assert.deepEqual(loops(inTest('expect(all("a")).toHaveLength(2);\nfor (const b of all("b")) expect(b).toBe(1);')), [3], "another call");
  assert.deepEqual(loops(inTest("expect(items.length).toBeGreaterThan(0);\nfor (const i of items.filter(on)) expect(i).toBe(1);")), [3], "a filtered subset");
  const sibling = `it("a", () => {\n  expect(items.length).toBeGreaterThan(0);\n});\nit("b", () => {\n  ${loop}\n});`;
  assert.deepEqual(loops(sibling), [5], "a guard in another test");
  const shadowed = `const items = [1];\nfunction check(items) {\n  ${loop}\n}`;
  assert.deepEqual(loops(shadowed), [3], "a parameter shadowing a const table");
});

test("conditional-assert flags assertions behind an if without else", () => {
  for (const [name, code, expected = [2]] of [
    ["block", "if (el) { expect(el.ok).toBe(true); }"],
    ["braceless", "if (el) expect(el.ok).toBe(true);"],
    ["node assert", "if (el) {\n  prepare();\n  assert.equal(el.ok, true);\n}"],
    ["nested callback", "if (el) {\n  await waitFor(() => expect(el.ok).toBe(true));\n}"],
    ["parentheses in the condition", "if (isOn(el) && (a || b)) { expect(el).toBe(1); }"],
    ["else-if without a final else", "if (a) {\n  expect(a).toBe(1);\n} else if (b) {\n  expect(b).toBe(1);\n}", [4]],
    ["in a loop", "for (const x of [1, 2]) {\n  if (x > 1) expect(x).toBe(2);\n}", [3]],
    ["an else in a string", 'if (el) { expect(el).toBe(1); } log(" else {}");'],
    ["an else in a comment", "if (el) { expect(el).toBe(1); } // else { }"],
    ["an else of an inner if", "if (a) {\n  if (b) expect(b).toBe(1);\n  else expect(a).toBe(1);\n}"],
    ["an early return with nothing after it", "if (el) { expect(el).toBe(1); return; }\ncleanup();"],
  ]) assert.deepEqual(branches(inTest(code)), expected, name);

  assert.deepEqual(
    branches('it("a", () => {\n  expect.assertions(1);\n  expect(1).toBe(1);\n});\nit("b", () => {\n  if (el) expect(el).toBe(1);\n});'),
    [6],
    "expect.assertions in another test",
  );
  assert.deepEqual(branches("function check(el) {\n  if (el) expect(el).toBe(1);\n}"), [2], "a helper outside a test");
});

test("conditional-assert allows branches that cannot skip the assertion silently", () => {
  for (const [name, code] of [
    ["guard that throws", 'if (!el) throw new Error("no element");\nexpect(el.ok).toBe(true);'],
    ["guard in a block", 'if (!el) { throw new Error("no element"); }\nexpect(el.ok).toBe(true);'],
    ["guard that returns", "if (skip) { return; }\nexpect(el.ok).toBe(true);"],
    ["guard without semicolons", "if (skip) return\nexpect(el.ok).toBe(true)"],
    ["guard that fails", 'if (!el) assert.fail("no element");\nexpect(el.ok).toBe(true);'],
    ["both branches", "if (on) { expect(a).toBe(1); } else { expect(a).toBe(0); }"],
    ["both branches, braceless", "if (on) expect(a).toBe(1);\nelse expect(a).toBe(0);"],
    ["full else-if chain", "if (a) {\n  expect(a).toBe(1);\n}\n// otherwise\nelse if (b) {\n  expect(b).toBe(1);\n} else {\n  throw new Error();\n}"],
    ["early return with assertions after it", "if (on) {\n  expect(a).toBe(1);\n  return;\n}\nexpect(a).toBe(0);"],
    ["expect.assertions", "expect.assertions(1);\nif (el) expect(el).toBe(1);"],
    ["no assertion", "if (el) el.click();\nexpect(done).toBe(true);"],
    ["assertion in a comment", "if (el) {\n  // expect(el).toBe(1);\n  el.click();\n}"],
    ["assertion in a string", "if (el) { log('expect(el).toBe(1)'); }"],
    ["assertion in a regex", "if (/expect(x)/.test(code)) { log(code); }"],
    ["if in a string", 'const sample = "if (el) { expect(el).toBe(1); }";'],
    ["console.assert", "if (el) console.assert(el.ok);"],
  ]) assert.deepEqual(branches(inTest(code)), [], name);
});

test("a condition or loop that registers tests is not one inside a test", () => {
  const registered = [
    'if (process.platform === "darwin") {',
    '  test("mac only", () => { expect(run()).toBe(1); });',
    "}",
    "for (const name of names) {",
    "  it.each([1, 2])(`${name} %s`, n => { expect(run(name, n)).toBe(1); });",
    "}",
    "names.forEach(name => test(name, withServer(async url => { assert.ok(await fetch(url)); })));",
  ].join("\n");
  assert.deepEqual(loops(registered), []);
  assert.deepEqual(branches(registered), []);

  const each = 'it.each`\n  a\n  ${1}\n`("case $a", ({ a }) => {\n  if (a) expect(a).toBe(1);\n  for (const x of list(a)) expect(x).toBe(1);\n});';
  assert.deepEqual(loops(each), [6]);
  assert.deepEqual(branches(each), [5]);
});

test("the cannot-fail rules are opt-in and share the extra baseline", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cannot-fail-hygiene-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: isolatedGitEnv() });
  fs.writeFileSync(path.join(root, "a.test.ts"), inTest("for (const item of items) expect(item).toBe(1);\nif (el) expect(el).toBe(1);"));
  const run = (testHygiene, args = []) => {
    const err = [];
    const code = runTestHygiene({ root, config: { testHygiene }, args, env: {}, print: () => {}, printError: line => err.push(line) });
    return { code, err: err.join("\n") };
  };

  assert.equal(run({}).code, 0, "off by default");
  const rules = ["fixed-sleep", "unguarded-loop-assert", "conditional-assert"];
  const red = run({ rules });
  assert.equal(red.code, 1);
  assert.match(red.err, /unguarded-loop-assert in a\.test\.ts: 1 findings[^]*a\.test\.ts:2: [^]*conditional-assert in a\.test\.ts: 1 findings[^]*a\.test\.ts:3: /);
  assert.match(red.err, /expect\(items\.length\)\.toBeGreaterThan\(0\)/, "says how to fix a loop");

  const split = { rules, extraBaseline: "extra.json" };
  assert.equal(run(split, ["--init"]).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "extra.json"), "utf8")).rules, {
    "unguarded-loop-assert": { "a.test.ts": 1 },
    "conditional-assert": { "a.test.ts": 1 },
  });
  assert.equal(run(split).code, 0);
});
