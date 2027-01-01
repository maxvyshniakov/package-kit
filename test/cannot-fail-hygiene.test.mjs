import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CANNOT_FAIL_HINTS,
  CANNOT_FAIL_RULES,
  conditionalAssertFindings,
  runTestHygiene,
  scanExtraSource,
  unguardedLoopAssertFindings,
} from "@maxvyshniakov/package-kit/test-hygiene";
import { isolatedGitEnv } from "./fixtures.mjs";

const lines = list => list.map(({ line }) => line);
/** The code as the body of one test: its first line is line 2. */
const inTest = code => `it("works", async () => {\n${code}\n});`;
const loops = code => lines(unguardedLoopAssertFindings(code));
const branches = code => lines(conditionalAssertFindings(code));
/** Judges every case, each the body of one test, before failing, so that a failure lists all the wrong ones. */
const judge = (rule, { flagged = [], allowed = [] }) => {
  const wrong = [
    ...flagged.filter(code => rule(inTest(code)).length !== 1).map(code => `not flagged once: ${code}`),
    ...allowed.filter(code => rule(inTest(code)).length !== 0).map(code => `flagged: ${code}`),
  ];
  assert.deepEqual(wrong, []);
};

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
    "expect(items).toEqual([1, 2]);",
    "expect(\n  items,\n)\n  .not.toEqual([]);",
    "assert.ok(items.length > 0);",
    "expect(items.length > 0).toBe(true);",
    "expect(items.length === 0).toBe(false);",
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

test("conditional-assert judges every branch of a chain", () => judge(branches, {
  flagged: [
    "if (on) { expect(a).toBe(1); } else {}",
    "if (on) { expect(a).toBe(1); } else { cleanup(); }",
    "if (on) { cleanup(); } else { expect(a).toBe(1); }",
    "if (on) cleanup(); else expect(a).toBe(1);",
    "if (a) { expect(a).toBe(1); } else if (b) { cleanup(); } else { expect(c).toBe(1); }",
    "if (a) { cleanup(); } else if (b) { expect(b).toBe(1); }",
    "if (on) { expect(a).toBe(1); } else { if (bad) throw new Error(); }",
    'if (on) { expect(a).toBe(1); } else { emitter.on("x", () => { expect(b).toBe(1); }); }',
  ],
  allowed: [
    "if (on) { expect(a).toBe(1); } else { assert.fail('off'); }",
    "if (on) { throw new Error(); } else { expect(a).toBe(1); }",
    "if (a) { expect(a).toBe(1); } else if (b) { throw new Error(); } else { expect(c).toBe(1); }",
    "if (on) { await waitFor(() => expect(a).toBe(1)); } else { await withServer(async url => { expect(url).toBe(1); }); }",
  ],
}));

test("conditional-assert accepts an early exit only when it and the assertion after it are certain", () => judge(branches, {
  flagged: [
    "if (on) { expect(a).toBe(1); if (bail) return; }\nexpect(b).toBe(1);",
    "if (on) { expect(a).toBe(1); run(() => { return; }); }\nexpect(b).toBe(1);",
    'if (on) { expect(a).toBe(1); return; }\nemitter.on("x", () => { expect(1).toBe(1); });',
    "if (on) { expect(a).toBe(1); return; }\nemitter.on('x', () => expect(1).toBe(1));",
    "if (on) { expect(a).toBe(1); return; }\nif (bail) return;\nexpect(b).toBe(1);",
    "if (on) { expect(a).toBe(1); return; }\nready && expect(b).toBe(1);",
    "if (on) return expect(a).toBe(1);\ncleanup();",
    "if (on) { cleanup(); return; } else if (b) { expect(b).toBe(1); return; }\nexpect(c).toBe(1);",
  ],
  allowed: [
    "if (on) return expect(a).toBe(1);\nexpect(b).toBe(1);",
    "if (on) { expect(a).toBe(1); return; }\nif (b) { expect(b).toBe(1); return; }\nexpect(c).toBe(1);",
    "if (on) { expect(a).toBe(1); return; } else if (b) { expect(b).toBe(1); return; }\nexpect(c).toBe(1);",
    "if (on) { expect(a).toBe(1); return; }\nif (b) expect(b).toBe(1); else expect(b).toBe(2);",
    "if (on) { expect(a).toBe(1); return; }\nawait waitFor(() => expect(b).toBe(1));",
    "if (on) { expect(a).toBe(1); return; }\nfor (const n of [1, 2]) expect(n).toBe(1);",
    "for (const n of [1, 2]) {\n  if (n > 1) { expect(n).toBe(2); continue; }\n  expect(n).toBe(1);\n}",
  ],
}));

test("expect.assertions counts only when it always runs with a positive number", () => {
  const states = {
    flagged: [
      "if (strict) expect.assertions(1);",
      "if (strict) { expect.assertions(1); }",
      "strict && expect.assertions(1);",
      "for (const n of list) expect.assertions(1);",
      "setup(() => { expect.assertions(1); });",
      "setup(() => expect.assertions(1));",
      "if (skip) return;\nexpect.assertions(1);",
      "expect.assertions(items.length);",
      "expect.assertions(0);",
      "expect.assertions(0_0);",
      "expect.assertions(0.0);",
      "expect.assertions(1 - 1);",
      "expect.assertions(-1);",
    ],
    allowed: ["expect.assertions(1);", "expect.assertions(1_0);", "expect.assertions(2 * 3);", "const COUNT = 2;\nexpect.assertions(COUNT);"],
  };
  const before = code => Object.fromEntries(Object.entries(states).map(([key, list]) => [key, list.map(state => state + "\n" + code)]));
  judge(branches, before("if (el) expect(el).toBe(1);"));
  judge(loops, before("for (const item of items) expect(item).toBe(1);"));
});

test("conditional-assert allows an if that an earlier assertion on its condition has settled", () => judge(branches, {
  allowed: [
    "expect(r.ok).toBe(true);\nif (r.ok) { expect(r.value).toBe(42); }",
    'expect(el).not.toBeNull();\nif (el) { expect(el.textContent).toBe("hi"); }',
    "expect(el).toBeTruthy();\nif (el) { expect(el.id).toBe(1); }",
    "expect(el).toBeDefined();\nif (el !== undefined) { expect(el.id).toBe(1); }",
    'expect(r.kind).toBe("ok");\nif (r.kind === "ok") { expect(r.value).toBe(1); }',
    "expect(r.kind).toBe(\"ok\");\nif ('ok' === r.kind) { expect(r.value).toBe(1); }",
    "expect(r.ok).toBe(false);\nif (!r.ok) { expect(r.error).toBe(1); }",
    "expect(e).toBeInstanceOf(TypeError);\nif (e instanceof TypeError) { expect(e.message).toBe(1); }",
    "assert.ok(r.ok);\nif (r.ok) { assert.equal(r.value, 1); }",
    "assert.ok(r.ok && el);\nif (el && r.ok) { assert.equal(r.value, 1); }",
    'assert.equal(r.kind, "ok");\nif (r.kind === "ok") assert.equal(r.value, 1);',
    "if (!el) throw new Error();\nif (el) expect(el.id).toBe(1);",
    "expect(items.length).toBeGreaterThan(0);\nif (items.length > 0) expect(items[0]).toBe(1);",
    "expect(r.ok).toBe(true);\nif (r.ok) { expect(r.value).toBe(42); } else { cleanup(); }",
  ],
  flagged: [
    "expect(r.ok).toBe(false);\nif (r.ok) { expect(r.value).toBe(1); }",
    "expect(r.ok).not.toBe(true);\nif (r.ok) { expect(r.value).toBe(1); }",
    "expect(el).toBeNull();\nif (el) { expect(el.id).toBe(1); }",
    "expect(el).toBeFalsy();\nif (el) { expect(el.id).toBe(1); }",
    'expect(r.kind).toBe("error");\nif (r.kind === "ok") { expect(r.value).toBe(1); }',
    "expect(other.ok).toBe(true);\nif (r.ok) { expect(r.value).toBe(1); }",
    "expect(r.ok).toBe(true);\nif (r.ok && ready) { expect(r.value).toBe(1); }",
    "assert.ok(r.ok || ready);\nif (r.ok) { assert.equal(r.value, 1); }",
    "strict && expect(r.ok).toBe(true);\nif (r.ok) { expect(r.value).toBe(1); }",
    "if (strict) expect(r.ok).toBe(true); else expect(r.no).toBe(true);\nif (r.ok) { expect(r.value).toBe(1); }",
    "expect(r.ok).toBe(true);\nr = next();\nif (r.ok) { expect(r.value).toBe(1); }",
    "if (r.ok) { expect(r.value).toBe(1); }\nexpect(r.ok).toBe(true);",
    "expect(items.length).toBeGreaterThan(0);\nif (items.length > 1) expect(items[1]).toBe(1);",
  ],
}));

test("unguarded-loop-assert asks for as many items as the loop needs to run once", () => {
  const pairwise = [
    "for (let i = 0; i < items.length - 1; i++) expect(items[i]).toBe(items[i + 1]);",
    "for (let i = 1; i < items.length; i++) expect(items[i]).toBe(items[i - 1]);",
    "for (let i = items.length - 1; i > 0; i--) expect(items[i]).toBe(items[i - 1]);",
    "for (let i = 1, len = items.length; i < len; i++) expect(items[i]).toBe(items[i - 1]);",
  ];
  const one = ["expect(items.length).toBeGreaterThan(0);", "expect(items).toHaveLength(1);", "assert.ok(items.length);", "const items = [42];"];
  const two = [
    "expect(items.length).toBeGreaterThan(1);",
    "expect(items.length).toBeGreaterThanOrEqual(2);",
    "expect(items).toHaveLength(2);",
    "expect(items).toEqual([1, 2]);",
    "assert.ok(items.length > 1);",
    "if (items.length < 2) throw new Error();",
    "const items = [1, 2];",
  ];
  const full = [
    "for (let i = 0; i <= items.length - 1; i++) expect(items[i]).toBe(1);",
    "for (let i = items.length - 1; i >= 0; i--) expect(items[i]).toBe(1);",
    "for (let i = 0, len = items.length; i < len; i++) expect(items[i]).toBe(1);",
  ];
  const each = (guards, list) => guards.flatMap(guard => list.map(loop => guard + "\n" + loop));
  judge(loops, {
    flagged: [
      ...pairwise,
      ...full,
      ...each(one, pairwise),
      "for (let i = first; i <= last; i++) expect(at(i)).toBe(i);",
      "for (let i = first; i <= first + 5; i++) expect(at(i)).toBe(i);",
      "for (let i = 5; i < 3; i++) expect(at(i)).toBe(i);",
    ],
    allowed: [
      ...each(two, pairwise),
      ...each(one, full),
      "for (let i = 0; i <= items.length; i++) expect(at(i)).toBe(i);",
      "const START = 2;\nfor (let i = START; i <= 5; i++) expect(at(i)).toBe(i);",
    ],
  });
});

test("unguarded-loop-assert evaluates numbers, templates and expected values", () => {
  const loop = "\nfor (const item of items) expect(item).toBe(1);";
  const after = list => list.map(guard => guard + loop);
  judge(loops, {
    flagged: [
      ...["-1", "0_0", "0.0", "1 - 1", "(2 - 2) * 3"].map(bound => "for (let i = 0; i < " + bound + "; i++) expect(i).toBe(i);"),
      "for (const ch of `${prefix}`) expect(ch).toBe(1);",
      "for (const ch of ``) expect(ch).toBe(1);",
      ...after([
        "const empty = [];\nexpect(items).toEqual(empty);",
        "const empty = [];\nassert.deepEqual(items, empty);",
        "expect(items).toEqual(expected);",
        "expect(items).toHaveLength(expected.length);",
        "assert.equal(items.length, expected.length);",
        "expect(items).toHaveLength(0_0);",
        "expect(items).toHaveLength(0.0);",
        "expect(items.length).toBe(1 - 1);",
        "expect(items.length).toBeGreaterThan(-1);",
        "expect(items.length).toBeGreaterThanOrEqual(0_0);",
        "expect(items).not.toHaveLength(1);",
        "assert.ok(items.length > -1);",
        "expect(items).toEqual(expect.any(Array));",
        "expect(items).toEqual(expect.arrayContaining([]));",
      ]),
    ],
    allowed: [
      "for (let i = 0; i < 2 * (3 - 1); i++) expect(i).toBe(i);",
      "for (const ch of `a${prefix}`) expect(ch).toBe(1);",
      ...after([
        "const expected = [1, 2];\nexpect(items).toEqual(expected);",
        "const expected = [1, 2];\nexpect(items).toHaveLength(expected.length);",
        "expect(expected.length).toBeGreaterThan(0);\nexpect(items).toHaveLength(expected.length);",
        "const empty = [];\nexpect(items).not.toEqual(empty);",
        "expect(items).not.toHaveLength(0_0);",
        "const COUNT = 3;\nassert.equal(items.length, COUNT);",
        "expect(items).toContain(0);",
        "expect(items).toEqual(expect.arrayContaining([1]));",
      ]),
    ],
  });
  // Almost a number, 20,000 digits long: a backtracking pattern would hang here.
  assert.deepEqual(loops(inTest(`for (let i = 0; i < ${"1 ".repeat(20_000)}x; i++) expect(i).toBe(i);`)), [2]);
});

test("a guard counts only where the loop's own function always runs it", () => {
  const loop = "for (const item of items) expect(item).toBe(1);";
  judge(loops, {
    flagged: [
      "expect(items.length).toBeGreaterThan(0);\nfunction check(items) { " + loop + " }",
      "expect(items.length).toBeGreaterThan(0);\nconst check = items => { " + loop + " };",
      "expect(items.length).toBeGreaterThan(0);\nconst check = items => items.forEach(item => expect(item).toBe(1));",
      "const check = () => expect(items.length).toBeGreaterThan(0);\n" + loop,
      "const check = (): { ok: boolean } => { expect(items.length).toBeGreaterThan(0); return r; };\n" + loop,
      "const check = (): (() => void) => { expect(items.length).toBeGreaterThan(0); return r; };\n" + loop,
      "function check(): Promise<{ ok: boolean }> { expect(items.length).toBeGreaterThan(0); }\n" + loop,
      "const api = { check() { expect(items.length).toBeGreaterThan(0); } };\n" + loop,
      "page.on('load', () => expect(items.length).toBeGreaterThan(0));\n" + loop,
      "strict ? expect(items.length).toBeGreaterThan(0) : null;\n" + loop,
      "strict && expect(items.length).toBeGreaterThan(0);\n" + loop,
      "strict || expect(items.length).toBeGreaterThan(0);\n" + loop,
      "while (more()) expect.soft(items.length).toBeGreaterThan(0);\n" + loop,
      "schema.test(item, v => expect(items.length).toBe(1));\n" + loop,
      "const items = [1];\nfunction check(items: Row[]): { ok: boolean } { " + loop + " }",
      "const items = [1];\nconst check = (items: Row[]): Promise<{ ok: boolean }> => { " + loop + " };",
      "for (const key in map) expect(map[key]).toBe(1);",
    ],
    allowed: [
      "function check(items): { ok: boolean } { expect(items.length).toBeGreaterThan(0); " + loop + " }",
      "const check = (items): (() => void) => { expect(items.length).toBeGreaterThan(0); " + loop + " };",
      "declare function check(items: Row[]): void;\nexpect(items.length).toBeGreaterThan(0);\n{ " + loop + " }",
      "await waitFor(() => expect(items.length).toBeGreaterThan(0));\n" + loop,
      "expect(items.length).toBeGreaterThan(0);\nrender(<List items={items} />);\n" + loop,
      "const ready = a && b\nexpect(items.length).toBeGreaterThan(0)\n" + loop,
      "for (const key in { a: 1 }) expect(key).toBe('a');",
      "expect(Object.keys(map).length).toBeGreaterThan(0);\nfor (const key in map) expect(map[key]).toBe(1);",
    ],
  });
  assert.deepEqual(loops("for (const item of items) {\n  schema.test(item, v => expect(v).toBe(1));\n}"), [1], "a method called test registers no test");
});

test("unguarded-loop-assert reads generics, type annotations and shadowed names", () => judge(loops, {
  flagged: [
    "getItems<Row>().forEach(item => expect(item).toBe(1));",
  ],
  allowed: [
    "[1, 2].map<number>(double).forEach(n => expect(n).toBe(1));",
    "[1, 2].map<Array<() => void>>(wrap).forEach(n => expect(n).toBe(1));",
    "expect(getItems<Row>()).toHaveLength(2);\ngetItems<Row>().forEach(item => expect(item).toBe(1));",
    "const rows: { a: string; b: number }[] = [{ a: 'x', b: 1 }];\nfor (const row of rows) expect(row.b).toBe(1);",
    "const items = [1, 2];\nfor (const item of items) expect(item).toBe(1);\nfor (const items of batches) log(items);",
    "for (const items of batches) log(items);\nconst items = [1, 2];\nfor (const item of items) expect(item).toBe(1);",
    "for (const item of items) if (ready) prepare(el)!\nexpect(done).toBe(true);",
    "for (const item of items) count++\nexpect(done).toBe(true)",
  ],
}));

test("unguarded-loop-assert reads a const table declared below the test", () => {
  assert.deepEqual(loops(inTest("for (const row of ROWS) expect(row).toBe(1);") + "\nconst ROWS = [1, 2];"), []);
  assert.deepEqual(loops(inTest("for (const items of batches)\n  for (const item of items) expect(item).toBe(1);") + "\nconst items = [1];"), [2, 3]);
});

test("unguarded-loop-assert accepts a guard after the loop when nothing can come between them", () => {
  const rows = "for (const row of rows) { expect(row.ok).toBe(true); }\n";
  const stream = "for await (const chunk of stream()) { expect(chunk.ok).toBe(true); seen.push(chunk); }\n";
  judge(loops, {
    allowed: [
      rows + "expect(rows).toHaveLength(3);",
      "rows.forEach(row => expect(row.ok).toBe(true));\nassert.ok(rows.length > 0);",
      "for (const [id, row] of Object.entries(map)) expect(row.id).toBe(id);\nexpect(Object.keys(map)).toHaveLength(2);",
      "const seen = [];\n" + stream + "expect(seen.length).toBeGreaterThan(0);",
      "const seen: Chunk[] = [];\n" + stream + "expect(seen).toEqual(['a', 'b']);",
      "let count = 0;\nfor await (const chunk of stream()) { expect(chunk.ok).toBe(true); count++; }\nexpect(count).toBe(3);",
    ],
    flagged: [
      rows + "if (bail) return;\nexpect(rows).toHaveLength(3);",
      rows + "if (strict) expect(rows).toHaveLength(3);",
      rows + "emitter.on('end', () => { expect(rows).toHaveLength(3); });",
      rows + "rows = await reload();\nexpect(rows).toHaveLength(3);",
      rows + "rows.push(extra);\nexpect(rows).toHaveLength(1);",
      rows + "expect(rows).toHaveLength(0);",
      "const taken = [...rows];\nadvance();\nfor (const row of taken) expect(row.ok).toBe(true);\nexpect(rows).toHaveLength(6);",
      "const seen = [first];\n" + stream + "expect(seen.length).toBeGreaterThan(0);",
      "const seen = [];\nseen.push(first);\n" + stream + "expect(seen.length).toBeGreaterThan(0);",
      "const seen = [];\n" + stream + "expect(seen.length).toBe(0);",
    ],
  });
});

test("a cast ends where its type ends", () => {
  const loop = "\nfor (const item of items) expect(item).toBe(1);";
  judge(loops, {
    flagged: [
      "assert.ok(items.length as number === 0);" + loop,
      "assert.ok(items.length as number > 0 || skip);" + loop,
      "assert.ok(items.length as boolean ? skip : ready);" + loop,
    ],
    allowed: [
      "assert.ok(items.length as number > 0);" + loop,
      "assert.ok((items as unknown as Row[]).length > 0);" + loop,
      "expect(items as unknown as Row[]).toHaveLength(2);" + loop,
      "const items = [1, 2] as unknown as Map<string, Row>;" + loop,
    ],
  });
  judge(branches, {
    flagged: ["assert.ok(r.ok as boolean || other);\nif (r.ok) assert.equal(r.value, 1);"],
    allowed: ["assert.ok(r.ok as unknown as boolean);\nif (r.ok) assert.equal(r.value, 1);"],
  });
});

test("conditional-assert tells null, undefined and falsy apart", () => judge(branches, {
  flagged: [
    "expect(el).toBeDefined();\nif (el) expect(el.id).toBe(1);",
    "expect(el).toBeDefined();\nif (el !== null) expect(el.id).toBe(1);",
    "expect(el).toBeDefined();\nif (el != null) expect(el.id).toBe(1);",
    "expect(v).not.toBeNull();\nif (v !== undefined) expect(v).toBe(1);",
    "expect(v).not.toBeNull();\nif (v != null) expect(v).toBe(1);",
    "assert.ok(v == null);\nif (v === null) assert.equal(w, 1);",
  ],
  allowed: [
    // A DOM query returns an element or null.
    "expect(el).not.toBeNull();\nif (el) expect(el.id).toBe(1);",
    "if (el == null) throw new Error();\nif (el) expect(el.id).toBe(1);",
    "assert.ok(v != null);\nif (v !== undefined) assert.equal(v, 1);",
    "assert.ok(v != null);\nif (v !== null) assert.equal(v, 1);",
    "expect(v).toBeNull();\nif (v == null) expect(w).toBe(1);",
    "expect(v).toBeTruthy();\nif (v != null) expect(v.id).toBe(1);",
  ],
}));

test("literals that differ only in spaces or punctuation are not the same key", () => {
  judge(branches, {
    flagged: [
      'expect(r.kind).toBe("a b");\nif (r.kind === "ab") expect(r.id).toBe(1);',
      "expect(r.kind).toBe(`a b`);\nif (r.kind === `ab`) expect(r.id).toBe(1);",
      'if (r.kind !== "a b") throw new Error();\nif (r.kind === "ab") expect(r.id).toBe(1);',
      'expect(rows["a b"]).toBeTruthy();\nif (rows["ab"]) expect(r.id).toBe(1);',
      'expect(get("a?.b")).toBeTruthy();\nif (get("a.b")) expect(r.id).toBe(1);',
      'expect(get("a!.b")).toBeTruthy();\nif (get("a.b")) expect(r.id).toBe(1);',
      "expect(get(/a b/)).toBeTruthy();\nif (get(/ab/)) expect(r.id).toBe(1);",
    ],
    allowed: [
      'expect(r.kind).toBe("a b");\nif (r.kind === "a b") expect(r.id).toBe(1);',
      'expect(get( "a b", /c d/ )?.id).toBeTruthy();\nif (get("a b",/c d/)!.id) expect(r.id).toBe(1);',
    ],
  });
  judge(loops, {
    flagged: ['expect(get("a b").length).toBeGreaterThan(0);\nfor (const row of get("ab")) expect(row).toBe(1);'],
    allowed: ['expect(text).toContain(" ");\nfor (const char of text) expect(char).toBe(1);'],
  });
});

test("the code in a template's ${...} is compared as code, its text as spelled", () => {
  judge(branches, {
    flagged: ["expect(r.url).toBe(`/a b/${ id }`);\nif (r.url === `/ab/${id}`) expect(r.id).toBe(1);"],
    allowed: [
      "expect(r.url).toBe(`/users/${ id }`);\nif (r.url === `/users/${id}`) expect(r.id).toBe(1);",
      "expect(r.url).toBe(`/${a /* why */}-${ b!.c }/${`x ${ d }`}`);\nif (r.url === `/${a}-${b.c}/${`x ${d}`}`) expect(r.id).toBe(1);",
    ],
  });
  judge(loops, {
    flagged: ["expect(get(`row ${ id }`).length).toBeGreaterThan(0);\nfor (const x of get(`row${id}`)) expect(x).toBe(1);"],
    allowed: ["expect(get(`row-${ user?.id }`).length).toBeGreaterThan(0);\nfor (const x of get(`row-${user.id}`)) expect(x).toBe(1);"],
  });
});

test("a check proves nothing once a variable among its strings, templates or regexes is reassigned", () => {
  const calls = [
    "query(`SELECT *\nFROM t`, x, `ORDER BY\nid`)",
    "check(/don't/, x, /can't/)",
    "get(/don't/, x, 'y')",
    "get(`row-${x}`)",
    "get(`row-${`a ${ x }`}`)",
    "get(...x)",
  ];
  const settled = change => calls.map(call => `expect(${call}).toBeTruthy();\n${change}\nif (${call}) expect(r.id).toBe(1);`);
  const filled = change => calls.map(call => `expect(${call}.length).toBeGreaterThan(0);\n${change}\nfor (const item of ${call}) expect(item).toBe(1);`);
  // Words in the text of a literal name no variable.
  const unrelated = "row = next(); don = next(); t = next(); FROM = next();";
  judge(branches, { flagged: settled("x = next();"), allowed: settled(unrelated) });
  judge(loops, { flagged: filled("x = next();"), allowed: filled(unrelated) });
});

test("conditional-assert compares only values the source spells out", () => judge(branches, {
  flagged: [
    "expect(r.name).toBe(`${prefix}`);\nif (r.name) expect(r.id).toBe(1);",
    "expect(r.count).toBe(0 * n);\nif (r.count) expect(r.id).toBe(1);",
    "expect(r.count).toBe(1 + a);\nif (r.count !== 2) expect(r.id).toBe(1);",
    "expect(r.count).toBe(2);\nif (r.count !== 2.0) expect(r.id).toBe(1);",
    'expect(r.name).toBe("a" + b);\nif (r.name !== "c") expect(r.id).toBe(1);',
    "expect(r.kind).toBe(kind);\nkind = next();\nif (r.kind === kind) expect(r.id).toBe(1);",
  ],
  allowed: [
    "expect(r.count).toBe(2);\nif (r.count === 1 + 1) expect(r.id).toBe(1);",
    "expect(r.count).toBe(1);\nif (r.count !== 2) expect(r.id).toBe(1);",
    "expect(r.name).toBe(`a b`);\nif (r.name === 'a b') expect(r.id).toBe(1);",
    "expect(r.kind).toBe(kind);\nif (r.kind === kind) expect(r.id).toBe(1);",
  ],
}));

test("conditional-assert asks that the assertion of a branch always runs in it", () => judge(branches, {
  flagged: [
    "if (a) { expect(a).toBe(1); } else { if (skip) return; expect(b).toBe(1); }",
    "if (b) { if (skip) return; expect(b).toBe(1); return; }\nexpect(c).toBe(1);",
    "if (a) { expect(a).toBe(1); } else { b && expect(b).toBe(1); }",
    "if (a) { expect(a).toBe(1); } else b || expect(b).toBe(1);",
    "if (a) { expect(a).toBe(1); } else { b ? expect(b).toBe(1) : cleanup(); }",
    "if (a) { expect(a).toBe(1); } else { b && await waitFor(() => { find(); expect(b).toBe(1); }); }",
    "if (a) { expect(a).toBe(1); } else { b && run<A, B>(expect(b).toBe(1)); }",
    "if (a) { expect(a).toBe(1); } else { await withServer(async url => { if (skip) return; expect(url).toBe(1); }); }",
    "if (a) { expect(a).toBe(1); } else { for (const n of [1, 2]) { if (skip) continue; expect(n).toBe(1); } }",
    'expect(r.ok).toBe(true);\nif (r.ok) { cleanup(); } else { expect(r.error).toBe("bad"); }',
  ],
  allowed: [
    "if (a) { expect(a).toBe(1); } else { await withServer(async url => { expect(url).toBe(1); }); }",
    "if (a) { expect(a).toBe(1); } else { expect(b).toBe(1); if (skip) return; cleanup(); }",
    "if (a) { expect(a).toBe(1); } else { if (b) return expect(b).toBe(1); expect(c).toBe(1); }",
    "if (a) { expect(a).toBe(1); } else { for (const x of xs) { if (x) break; } expect(b).toBe(1); }",
    "if (a) { expect(a).toBe(1); } else { switch (b) { case 1: run(); break; } expect(b).toBe(1); }",
    "if (a) { expect(a).toBe(1); } else { ready && run(); expect(b).toBe(1); }",
    "expect(r.ok).toBe(true);\nif (r.ok) { cleanup(); } else { throw new Error(); }",
  ],
}));

test("a subtest of the test context is a test of its own", () => {
  const nodeTest = (code, context = "t") => `test("works", async ${context} => {\n${code}\n});`;
  const loop = "for (const item of items) assert.ok(item);";
  for (const [name, code, expectedLoops, expectedBranches = []] of [
    ["registered in a loop", nodeTest("for (const name of names) await t.test(name, () => { assert.ok(run(name)); });"), []],
    ["registered behind an if", nodeTest('if (mac) await t.test("mac", () => { assert.ok(run()); });'), []],
    ["typed context", nodeTest("for (const name of names) await t.test(name, () => assert.ok(run(name)));", "(t: TestContext)"), []],
    ["function callback", 'test("works", async function (t) {\n  for (const name of names) await t.test(name, () => assert.ok(run(name)));\n});', []],
    ["nested", nodeTest('await t.test("a", async sub => {\n  for (const name of names) await sub.test(name, () => assert.ok(run(name)));\n});'), []],
    ["hooks", nodeTest("for (const name of names) t.after(() => { assert.ok(gone(name)); });"), []],
    ["a loop inside a subtest", nodeTest(`await t.test("a", () => {\n  ${loop}\n});`), [3]],
    ["a guard of the outer test", nodeTest(`assert.ok(items.length > 0);\nawait t.test("a", () => {\n  ${loop}\n});`), [4]],
    ["a count of a subtest", nodeTest('await t.test("a", () => {\n  expect.assertions(1);\n  if (el) expect(el).toBe(1);\n});\nif (el) expect(el).toBe(1);'), [], [6]],
    ["a count of the outer test", nodeTest('expect.assertions(1);\nawait t.test("a", () => {\n  if (el) expect(el).toBe(1);\n});'), [], [4]],
    ["another object with a test method", nodeTest("for (const item of items) schema.test(item, v => assert.ok(v));"), [2]],
    ["a parameter shadowing the context", nodeTest("for (const item of items) each(t => t.test(item, v => assert.ok(v)));"), [2]],
    ["a table row, not a context", 'it.each(schemas)("works", schema => {\n  for (const item of items) schema.test(item, v => assert.ok(v));\n});', [2]],
  ]) {
    assert.deepEqual(loops(code), expectedLoops, name);
    assert.deepEqual(branches(code), expectedBranches, name);
  }
});

test("function types and type arguments are not code", () => {
  const loop = "\nfor (const item of items) expect(item).toBe(1);";
  const guard = "expect(items.length).toBeGreaterThan(0);";
  judge(loops, {
    flagged: [
      "assert.ok(getItems<Row>().length >= 0);\nfor (const item of getItems<Row>()) assert.ok(item);",
      "for (const item of items) expect<() => void>(item).toBe(1);",
      "for (const item of items) expect<Map<string, (a: A) => B>>(item).toBe(1);",
    ],
    allowed: [
      `await act<() => Promise<void>>(async () => { ${guard} });` + loop,
      `await waitFor<() => void>(() => { ${guard} });` + loop,
      `await waitFor<(a: A) => B>(() => ${guard.slice(0, -1)});` + loop,
      `await waitFor(<T>() => { ${guard} });` + loop,
      `await waitFor(async <T,>() => { ${guard} });` + loop,
      `const done: () => void = await waitFor(() => { ${guard} });` + loop,
      `const { done }: { done: () => void } = await waitFor(() => { ${guard} });` + loop,
      `await waitFor((done: () => void, next: (a: A) => B) => { ${guard} });` + loop,
      `await waitFor((done = skip ? a : () => 1) => { ${guard} });` + loop,
      `type Done = () => void\nawait waitFor(() => { ${guard} })` + loop,
      `const done = find() as () => void\nawait waitFor(() => { ${guard} })` + loop,
      "assert.ok(getItems<Row>().length > 0);\nfor (const item of getItems<Row>()) assert.ok(item);",
      "expect<Row[]>(items).toHaveLength(2);" + loop,
      "assert.equal<number>(items.length, 2);" + loop,
      "expect(items).toEqual<Row[]>([1, 2]);" + loop,
      "const early = before < 10; const wrap = x => (x);\n" + guard + loop,
    ],
  });
  // 20,000 comparisons in one expression: reading on to its end from each `<` would hang here.
  assert.deepEqual(loops(inTest(`compare(${"a<b, ".repeat(20_000)}c);${loop}`)), [3]);
});

test("unguarded-loop-assert asks every condition of an index loop to hold at its start", () => {
  const body = " expect(at(i)).toBe(i);";
  const some = "expect(items.length).toBeGreaterThan(0);\n";
  judge(loops, {
    flagged: [
      "for (let i = 0; i < 10 && i < items.length; i++)" + body,
      "for (let i = 0; ready && i < 3; i++)" + body,
      some + "for (let i = 0; i + 1 < items.length; i++)" + body,
      some + "for (let i = 0, len = items.length; i < len - 1; i++)" + body,
      "for (let i = first; i < 5; i++)" + body,
      "for (let i = 3; i >= min; i--)" + body,
      some + "for (let i = start; i < items.length; i++)" + body,
      "let i = 5;\nfor (; i < 3; i++)" + body,
      "let i = 0;\ni = 5;\nfor (; i < 3; i++)" + body,
      some + "for (; i < items.length; i++)" + body,
      "for (let i = -1; i < -3; i++)" + body,
    ],
    allowed: [
      some + "for (let i = 0; i < 10 && i < items.length; i++)" + body,
      "expect(items.length).toBeGreaterThan(1);\nfor (let i = 0; i + 1 < items.length; i++)" + body,
      "expect(items).toHaveLength(2);\nfor (let i = 0, len = items.length; i < len - 1; i++)" + body,
      some + "for (let i = 0; items.length > i; i++)" + body,
      some + "for (let len = items.length, i = len - 1; i >= 0; i--)" + body,
      "let i = 0;\nfor (; i < 3; i++)" + body,
      some + "let i = 0;\nfor (; i < items.length; i++)" + body,
      "for (let i = -3; i < -1; i++)" + body,
      "let ran = 0;\nfor (let i = 0; ready && i < 3; i++) { expect(at(i)).toBe(i); ran++; }\nexpect(ran).toBe(3);",
    ],
  });
});

test("unguarded-loop-assert follows a copy only while its source stays the same", () => judge(loops, {
  flagged: [
    "const taken = [...rows];\nrows.push(1);\nexpect(rows).toHaveLength(1);\nfor (const row of taken) expect(row).toBe(1);",
    "const count = rows.length;\nrows = more();\nexpect(rows).toHaveLength(1);\nfor (let i = 0; i < count; i++) expect(i).toBe(1);",
    "const rowsCopy = [...rows];\nadvance();\nfor (const row of rowsCopy) expect(row).toBe(1);\nexpect(rows).toHaveLength(6);",
  ],
  allowed: [
    "const taken = [...rows];\nexpect(rows).toHaveLength(1);\nfor (const row of taken) expect(row).toBe(1);",
    "const taken = [...rows];\nfor (const row of taken) expect(row).toBe(1);\nexpect(taken).toHaveLength(6);",
    "for (const row of rows.map(nameOf)) expect(row).toBe(1);\nexpect(rows).toHaveLength(6);",
  ],
}));

test("unguarded-loop-assert trusts only checks that exclude an empty collection", () => {
  const loop = "\nfor (const item of items) expect(item).toBe(1);";
  const count = "\nfor (let i = 0; i < count; i++) expect(at(i)).toBe(i);";
  judge(loops, {
    flagged: [
      "expect(items).toMatchObject({ length: 0 });" + loop,
      "const none = { length: 0 };\nexpect(items).toMatchObject(none);" + loop,
      "expect(count).toBeGreaterThan(min);" + count,
      "assert.ok(count > min);" + count,
      "expect(count).toBeGreaterThan(items.length - 1);" + count,
    ],
    allowed: [
      "expect(items).toMatchObject([{ id: 1 }]);" + loop,
      "expect(map).toMatchObject({ a: 1 });\nfor (const [k, v] of Object.entries(map)) expect(v).toBe(k);",
      "expect(count).toBeGreaterThan(items.length);" + count,
      "const before = items.length;\nitems.push(1);\nexpect(count).toBeGreaterThan(before);" + count,
      "expect(min).toBeGreaterThan(0);\nexpect(count).toBeGreaterThan(min);" + count,
    ],
  });
});

test("do...while, try...finally and blocks run what they hold", () => {
  const loop = "for (const item of items) expect(item).toBe(1);";
  const guard = "expect(items.length).toBeGreaterThan(0);";
  judge(loops, {
    flagged: [
      `try { ${guard} } catch {}\n${loop}`,
      `do { more(); } while (next())\n${loop}`,
    ],
    allowed: [
      `do { more(); } while (next())\n${guard}\n${loop}`,
      `do more(); while (next())\n${guard}\n${loop}`,
      `do { ${guard} } while (next());\n${loop}`,
      `for (const item of items) do item.next(); while (item.more)\nexpect(done).toBe(true);`,
      `try { expect.assertions(1); ${loop} } finally { cleanup(); }`,
      `try { run(); } finally { ${guard} }\n${loop}`,
      `run();\n{ ${guard} }\n${loop}`,
    ],
  });
  const labelled = state => `test(process.env.LABEL || "works", () => {\n  ${state}\n  if (el) expect(el).toBe(1);\n});`;
  assert.deepEqual(branches(labelled("expect.assertions(1);")), []);
  assert.deepEqual(branches(labelled("ready(), skip || expect.assertions(1);")), [3]);
});

test("the public entry point names, explains and scans the cannot-fail rules", () => {
  assert.deepEqual(CANNOT_FAIL_RULES, ["unguarded-loop-assert", "conditional-assert"]);
  assert.match(CANNOT_FAIL_HINTS["unguarded-loop-assert"], /toBeGreaterThan\(0\)/);
  assert.match(CANNOT_FAIL_HINTS["conditional-assert"], /expect\.assertions\(n\)/);
  const source = inTest("for (const item of items) expect(item).toBe(1);\nif (el) expect(el).toBe(1);");
  const scanned = scanExtraSource(source, CANNOT_FAIL_RULES);
  assert.deepEqual(Object.entries(scanned).map(([rule, found]) => [rule, lines(found)]), [["unguarded-loop-assert", [2]], ["conditional-assert", [3]]]);
  assert.deepEqual(Object.keys(scanExtraSource(source)).filter(rule => CANNOT_FAIL_RULES.includes(rule)), [], "not among the default rules");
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

  // Lowering: --update shrinks the counts, and --warn-lowered reports a stale baseline without failing.
  fs.writeFileSync(path.join(root, "a.test.ts"), inTest("for (const item of items) expect(item).toBe(1);"));
  const warned = run(split, ["--warn-lowered"]);
  assert.equal(warned.code, 0);
  assert.match(warned.err, /conditional-assert in a\.test\.ts/);
  assert.equal(run(split).code, 1, "a stale count fails without --warn-lowered");
  assert.equal(run(split, ["--update"]).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "extra.json"), "utf8")).rules, {
    "unguarded-loop-assert": { "a.test.ts": 1 },
    "conditional-assert": {},
  });
  assert.equal(run(split).code, 0);
});
