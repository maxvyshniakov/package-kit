// Deterministic seeded property-based tests for core package-kit modules (#36).
// Dependency-free: uses node:test + node:assert/strict and a local Mulberry32 PRNG.
// Override the base seed with `SEED=<int> node --test test/properties.test.mjs`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SECTION_NAMES, formatChangelog, parseChangelog } from "../src/changelog.mjs";
import { createMatcher, globToRegExp, normalizePath } from "../src/glob.mjs";
import { compareVersions, nextVersion, parseVersion, satisfiesCaret, satisfiesRange } from "../src/semver.mjs";
import { maskJs } from "../src/test-hygiene-lex.mjs";
import { normalizeSteps, runSteps, sizeSteps } from "../src/verify/steps.mjs";

const DEFAULT_SEED = 0x5eed1234;

function parseSeed(raw) {
  if (raw === undefined || raw === "") return DEFAULT_SEED;
  const parsed = Number.parseInt(raw, raw.startsWith("0x") || raw.startsWith("0X") ? 16 : 10);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid SEED=${JSON.stringify(raw)}`);
  return parsed >>> 0;
}

const BASE_SEED = parseSeed(process.env.SEED);

function hashString(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function createRng(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const bool = (prob = 0.5) => next() < prob;
  const pick = items => items[int(0, items.length - 1)];
  const shuffle = items => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = int(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };
  const str = (alphabet, minLen, maxLen) => {
    const len = int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i++) out += alphabet[int(0, alphabet.length - 1)];
    return out;
  };
  return { next, int, bool, pick, shuffle, str };
}

function formatFailure(name, iter, input, error) {
  const snippet = (() => {
    try {
      const json = JSON.stringify(input);
      return json.length > 600 ? `${json.slice(0, 600)}…` : json;
    } catch {
      return String(input);
    }
  })();
  const message = [
    `Property "${name}" failed at iteration ${iter}`,
    `Replay: SEED=${BASE_SEED} node --test test/properties.test.mjs`,
    `Input: ${snippet}`,
    `Cause: ${error?.message ?? error}`,
  ].join("\n");
  const wrapped = new Error(message, { cause: error });
  return wrapped;
}

function forAll(name, runs, gen, prop) {
  const rng = createRng((BASE_SEED ^ hashString(name)) >>> 0);
  for (let iter = 0; iter < runs; iter++) {
    const input = gen(rng);
    try {
      prop(input, rng);
    } catch (error) {
      throw formatFailure(name, iter, input, error);
    }
  }
}

async function forAllAsync(name, runs, gen, prop) {
  const rng = createRng((BASE_SEED ^ hashString(name)) >>> 0);
  for (let iter = 0; iter < runs; iter++) {
    const input = gen(rng);
    try {
      await prop(input, rng);
    } catch (error) {
      throw formatFailure(name, iter, input, error);
    }
  }
}

// ---------------------------------------------------------------------------
// 1. src/verify/steps.mjs (runSteps scheduling)
// ---------------------------------------------------------------------------

function flushMicrotasks(ticks) {
  let chain = Promise.resolve();
  for (let i = 0; i < ticks; i++) chain = chain.then(() => {});
  return chain;
}

function genVerifyDag(rng) {
  const count = rng.int(1, 14);
  const memoryCap = rng.pick([1, 2, 3, 4, 6, 8, 12]);
  const slotCap = rng.pick([1, 2, 3, 4]);
  const runWorkers = rng.int(1, 4);
  const workerMemory = rng.pick([0.5, 0.9, 1.2]);
  const includeCheap = rng.bool(0.35);

  const rawSteps = [];
  const ticksByName = {};
  for (let i = 0; i < count; i++) {
    const name = `s${i}`;
    const needs = [];
    for (let prev = 0; prev < i; prev++) {
      if (rng.bool(0.28)) needs.push(`s${prev}`);
    }
    const mode = rng.int(0, 3);
    const step = {
      name,
      command: ["run", name],
      ...(needs.length ? { needs } : {}),
    };
    if (mode === 0) {
      // usesCores step with optional base memory
      step.usesCores = true;
      if (rng.bool(0.5)) step.memory = rng.int(0, 10) / 10;
    } else if (mode === 1) {
      // fixed workers step
      step.workers = rng.int(1, 4);
      step.memory = rng.int(0, 60) / 10;
    } else {
      // plain memory step (occasionally exceeding memoryCap to test solo-over-cap rule)
      step.memory = rng.bool(0.15) ? memoryCap + rng.int(1, 4) : rng.int(0, memoryCap * 10) / 10;
    }
    if (rng.bool(0.45)) {
      // occasionally exceed slotCap to test solo-over-slot-cap rule
      step.slots = rng.bool(0.15) ? slotCap + rng.int(1, 2) : rng.int(1, slotCap);
    }
    if (includeCheap && rng.bool(0.3)) {
      step.cheap = true;
    }
    rawSteps.push(step);
    ticksByName[name] = rng.int(1, 5);
  }
  return { rawSteps, ticksByName, memoryCap, slotCap, runWorkers, workerMemory };
}

describe("properties: src/verify/steps.mjs", () => {
  it("runSteps respects DAG needs, memory/slot caps, and runs every step once", async () => {
    await forAllAsync("verify-runSteps", 120, genVerifyDag, async input => {
      const { rawSteps, ticksByName, memoryCap, slotCap, runWorkers, workerMemory } = input;
      const normalized = normalizeSteps(rawSteps);
      const sized = sizeSteps(normalized, { workers: runWorkers, workerMemory });

      const startCounts = new Map(sized.map(s => [s.name, 0]));
      const active = new Map();
      const completed = new Set();

      const start = step => {
        startCounts.set(step.name, (startCounts.get(step.name) ?? 0) + 1);

        // Every `need` must have completed before this step starts.
        for (const need of step.needs) {
          assert.ok(completed.has(need), `step ${step.name} started before need ${need} completed`);
        }

        active.set(step.name, step);

        // Active memory must not exceed memoryCap whenever > 1 step is active.
        const activeSteps = [...active.values()];
        const totalMem = activeSteps.reduce((sum, s) => sum + (s.memory ?? 0), 0);
        if (activeSteps.length > 1) {
          assert.ok(
            totalMem <= memoryCap + 1e-9,
            `active memory ${totalMem} exceeded cap ${memoryCap} with steps [${activeSteps.map(s => s.name).join(", ")}]`,
          );
        }

        // Active slot-taking steps must not exceed slotCap whenever > 1 slot-taking step is active.
        const slotTakers = activeSteps.filter(s => (s.slots ?? 0) > 0);
        const totalSlots = slotTakers.reduce((sum, s) => sum + s.slots, 0);
        if (slotTakers.length > 1) {
          assert.ok(
            totalSlots <= slotCap,
            `active slots ${totalSlots} exceeded cap ${slotCap} with steps [${slotTakers.map(s => s.name).join(", ")}]`,
          );
        }

        const done = flushMicrotasks(ticksByName[step.name]).then(() => {
          active.delete(step.name);
          completed.add(step.name);
          return true;
        });
        return { done, stop() {} };
      };

      const results = await runSteps(sized, start, { memory: memoryCap, slots: slotCap });

      assert.equal(results.length, sized.length, "result count matches step count");
      assert.equal(active.size, 0, "no steps left active");
      for (const step of sized) {
        assert.equal(startCounts.get(step.name), 1, `step ${step.name} ran exactly once`);
        const row = results.find(r => r.name === step.name);
        assert.equal(row?.status, "ok", `step ${step.name} succeeded`);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 2. src/semver.mjs
// ---------------------------------------------------------------------------

function refCompareTuple(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

function genVersionSpec(rng, { allowSuffix = false } = {}) {
  const major = rng.bool(0.3) ? 0 : rng.int(0, 25);
  const minor = rng.bool(0.3) ? 0 : rng.int(0, 25);
  const patch = rng.int(0, 25);
  const core = `${major}.${minor}.${patch}`;
  if (!allowSuffix || rng.bool(0.35)) {
    return { text: core, tuple: [major, minor, patch], strict: true };
  }
  const preTag = rng.pick(["alpha", "beta", "rc", "canary", "dev"]);
  const preNum = rng.int(0, 12);
  const build = rng.bool(0.5) ? `+build.${rng.int(1, 999)}.${rng.str("abcdef0123456789", 4, 7)}` : "";
  return {
    text: `${core}-${preTag}.${preNum}${build}`,
    tuple: [major, minor, patch],
    strict: false,
  };
}

describe("properties: src/semver.mjs", () => {
  it("strict compareVersions is a total order agreeing with tuple reference", () => {
    forAll(
      "semver-strict-order",
      250,
      rng => ({
        a: genVersionSpec(rng, { allowSuffix: false }),
        b: genVersionSpec(rng, { allowSuffix: false }),
        c: genVersionSpec(rng, { allowSuffix: false }),
      }),
      ({ a, b, c }) => {
        const cmp = (x, y) => Math.sign(compareVersions(x.text, y.text));
        // Reflexivity
        assert.equal(cmp(a, a), 0);
        // Antisymmetry
        assert.equal(cmp(a, b), -cmp(b, a) || 0);
        // Strict identity on canonical x.y.z
        assert.equal(cmp(a, b) === 0, a.text === b.text);
        // Transitivity
        if (cmp(a, b) <= 0 && cmp(b, c) <= 0) {
          assert.ok(cmp(a, c) <= 0, `transitivity failed for ${a.text}, ${b.text}, ${c.text}`);
        }
        // Reference agreement
        assert.equal(cmp(a, b), refCompareTuple(a.tuple, b.tuple));
        assert.equal(cmp(b, c), refCompareTuple(b.tuple, c.tuple));
        assert.equal(cmp(a, c), refCompareTuple(a.tuple, c.tuple));
      },
    );
  });

  it("lenient compareVersions is a total preorder across prerelease and build metadata", () => {
    forAll(
      "semver-lenient-order",
      250,
      rng => ({
        a: genVersionSpec(rng, { allowSuffix: true }),
        b: genVersionSpec(rng, { allowSuffix: true }),
        c: genVersionSpec(rng, { allowSuffix: true }),
      }),
      ({ a, b, c }) => {
        const opts = { lenient: true };
        const cmp = (x, y) => Math.sign(compareVersions(x.text, y.text, opts));
        // Reflexivity
        assert.equal(cmp(a, a), 0);
        // Antisymmetry
        assert.equal(cmp(a, b), -cmp(b, a) || 0);
        // Transitivity
        if (cmp(a, b) <= 0 && cmp(b, c) <= 0) {
          assert.ok(cmp(a, c) <= 0);
        }
        // Agrees with core [major, minor, patch] reference (lenient ignores prerelease/build)
        assert.equal(cmp(a, b), refCompareTuple(a.tuple, b.tuple));
        assert.deepEqual(parseVersion(a.text, opts), a.tuple);
        if (!a.strict) {
          assert.throws(() => parseVersion(a.text), /Not a release version/);
        }
      },
    );
  });

  it("satisfiesCaret, satisfiesRange, and nextVersion agree with reference semantics", () => {
    forAll(
      "semver-ranges-and-bumps",
      200,
      rng => ({
        base: genVersionSpec(rng, { allowSuffix: false }),
        cand: genVersionSpec(rng, { allowSuffix: false }),
        level: rng.pick(["patch", "minor", "major"]),
      }),
      ({ base, cand, level }) => {
        const [bMaj, bMin, bPat] = base.tuple;
        const [cMaj, cMin, cPat] = cand.tuple;
        const geBase = refCompareTuple(cand.tuple, base.tuple) >= 0;
        let refCaret;
        if (bMaj > 0) refCaret = geBase && cMaj === bMaj;
        else if (bMin > 0) refCaret = geBase && cMaj === 0 && cMin === bMin;
        else refCaret = geBase && cMaj === 0 && cMin === 0 && cPat === bPat;

        assert.equal(satisfiesCaret(`^${base.text}`, cand.text), refCaret);
        assert.equal(satisfiesRange(`^${base.text}`, cand.text), refCaret);

        const refTilde = geBase && cMaj === bMaj && cMin === bMin;
        assert.equal(satisfiesRange(`~${base.text}`, cand.text), refTilde);

        const bumped = nextVersion(base.text, level);
        assert.ok(compareVersions(bumped, base.text) > 0, `${bumped} should be > ${base.text}`);
      },
    );
  });
});

// ---------------------------------------------------------------------------
// 3. src/glob.mjs (agreement with independent naive recursive reference matcher)
// ---------------------------------------------------------------------------

function expandBracesRef(pattern) {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  const close = pattern.indexOf("}", open);
  const prefix = pattern.slice(0, open);
  const alts = pattern.slice(open + 1, close).split(",");
  const suffix = pattern.slice(close + 1);
  const rest = expandBracesRef(suffix);
  const out = [];
  for (const alt of alts) {
    for (const tail of rest) out.push(prefix + alt + tail);
  }
  return out;
}

function matchSinglePatternRef(pat, str) {
  const memo = new Map();
  const walk = (pi, si) => {
    const key = `${pi}:${si}`;
    if (memo.has(key)) return memo.get(key);
    let result = false;
    if (pi === pat.length) {
      result = si === str.length;
    } else if (pat[pi] === "*" && pat[pi + 1] === "*") {
      const atSegmentStart = pi === 0 || pat[pi - 1] === "/";
      if (atSegmentStart && pat[pi + 2] === "/") {
        // Zero directories or any prefix ending in "/".
        if (walk(pi + 3, si)) {
          result = true;
        } else {
          for (let k = si; k < str.length; k++) {
            if (str[k] === "/" && walk(pi + 3, k + 1)) {
              result = true;
              break;
            }
          }
        }
      } else {
        result = walk(pi + 2, si) || (si < str.length && walk(pi, si + 1));
      }
    } else if (pat[pi] === "*") {
      result = walk(pi + 1, si) || (si < str.length && str[si] !== "/" && walk(pi, si + 1));
    } else if (pat[pi] === "?") {
      result = si < str.length && str[si] !== "/" && walk(pi + 1, si + 1);
    } else {
      result = si < str.length && pat[pi] === str[si] && walk(pi + 1, si + 1);
    }
    memo.set(key, result);
    return result;
  };
  return walk(0, 0);
}

function refGlobMatch(glob, rawPath) {
  const normalizedGlob = glob.replace(/^(?:\.\/|\/)+/, "").replace(/\/$/, "/**");
  const normalizedPath = normalizePath(rawPath);
  return expandBracesRef(normalizedGlob).some(expanded => matchSinglePatternRef(expanded, normalizedPath));
}

const SEG_TOKENS = ["src", "test", "pkg", "a", "b", "foo.js", "bar.ts", "index.mjs", "x.d.ts", "a-b"];

function genGlobToken(rng) {
  const kind = rng.int(0, 6);
  if (kind === 0) return "**";
  if (kind === 1) return "*";
  if (kind === 2) return `?${rng.pick(["a", "b", ".js"])}`;
  if (kind === 3) return `*.${rng.pick(["js", "ts", "mjs"])}`;
  if (kind === 4) return `{${rng.pick(["a", "src", "*.js"])},${rng.pick(["b", "test", "*.ts"])}}`;
  if (kind === 5) return `${rng.pick(["a", "foo"])}*${rng.pick(["", ".js", "b"])}`;
  return rng.pick(SEG_TOKENS);
}

function genGlobCase(rng) {
  const segCount = rng.int(1, 4);
  const segs = [];
  for (let i = 0; i < segCount; i++) segs.push(genGlobToken(rng));
  const prefix = rng.pick(["", "./", "/"]);
  const trailingSlash = rng.bool(0.2) ? "/" : "";
  const glob = `${prefix}${segs.join("/")}${trailingSlash}`;

  const paths = [];
  for (let p = 0; p < 8; p++) {
    const pCount = rng.int(1, 4);
    const pSegs = [];
    for (let i = 0; i < pCount; i++) pSegs.push(rng.pick(SEG_TOKENS));
    const sep = rng.bool(0.15) ? "\\" : "/";
    const pPrefix = rng.pick(["", "./", "/"]);
    paths.push(`${pPrefix}${pSegs.join(sep)}`);
  }
  return { glob, paths };
}

describe("properties: src/glob.mjs", () => {
  it("globToRegExp and createMatcher agree with independent naive recursive matcher", () => {
    forAll("glob-ref-agreement", 200, genGlobCase, ({ glob, paths }) => {
      const re = globToRegExp(glob);
      const m = createMatcher([glob]);
      for (const file of paths) {
        const expected = refGlobMatch(glob, file);
        assert.equal(re.test(normalizePath(file)), expected, `glob=${glob} file=${file}`);
        assert.equal(m.match(file), expected, `createMatcher glob=${glob} file=${file}`);
      }
    });
  });

  it("createMatcher with includes and !excludes agrees with reference semantics", () => {
    forAll(
      "glob-include-exclude",
      120,
      rng => {
        const inc = genGlobCase(rng);
        const exc = genGlobCase(rng);
        return { includes: [inc.glob], excludes: [exc.glob], paths: [...inc.paths, ...exc.paths] };
      },
      ({ includes, excludes, paths }) => {
        const m = createMatcher([...includes, ...excludes.map(g => `!${g}`)]);
        for (const file of paths) {
          const expected = includes.some(g => refGlobMatch(g, file)) && !excludes.some(g => refGlobMatch(g, file));
          assert.equal(m.match(file), expected, `includes=${includes} excludes=${excludes} file=${file}`);
        }
      },
    );
  });

  it("character classes ([...]) are consistently rejected", () => {
    forAll(
      "glob-reject-char-class",
      80,
      rng => {
        const prefix = rng.pick(["", "src/", "**/"]);
        const body = rng.pick(["[a-z]", "[abc]", "foo[0-9].js", "{a,[bc]}", "x]y"]);
        const suffix = rng.pick(["", "/*.ts", ".mjs"]);
        return `${prefix}${body}${suffix}`;
      },
      glob => {
        assert.throws(() => globToRegExp(glob), /character classes/);
      },
    );
  });
});

// ---------------------------------------------------------------------------
// 4. src/changelog.mjs (parse -> format round-trip stability)
// ---------------------------------------------------------------------------

const WORDS = ["alpha", "beta", "gamma", "delta", "verify", "release", "hooks", "semver", "glob", "lex", "cache"];

function genSentence(rng) {
  const len = rng.int(3, 8);
  const out = [];
  for (let i = 0; i < len; i++) out.push(rng.pick(WORDS));
  return out.join(" ");
}

function genReleaseBody(rng, { isUnreleased = false } = {}) {
  if (rng.bool(0.2)) return "";
  const chosen = rng.shuffle(SECTION_NAMES).slice(0, rng.int(1, 4));
  const blocks = [];
  for (const section of chosen) {
    const entryCount = rng.int(1, 3);
    const lines = [`### ${section}`, ""];
    for (let i = 0; i < entryCount; i++) {
      lines.push(`- ${genSentence(rng)}.`);
      if (section === "Breaking" && isUnreleased) {
        lines.push(`  No transition period: ${genSentence(rng)}.`);
      } else if (rng.bool(0.3)) {
        lines.push(`  ${genSentence(rng)}.`);
      }
    }
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}

function formatDate(daysSinceEpoch) {
  const d = new Date(Date.UTC(2024, 0, 1 + daysSinceEpoch));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function genChangelogAst(rng) {
  const title = `@scope/${rng.pick(WORDS)} Changelog`;
  const intro = rng.bool(0.5) ? `Intro: ${genSentence(rng)}.` : "";
  const unreleased = genReleaseBody(rng, { isUnreleased: true });

  const releaseCount = rng.int(0, 5);
  // Build strictly ascending versions & non-decreasing dates, then reverse for newest-first order.
  let major = rng.int(0, 2);
  let minor = rng.int(0, 5);
  let patch = rng.int(0, 5);
  let day = rng.int(0, 100);
  const ascending = [];
  for (let i = 0; i < releaseCount; i++) {
    const bump = rng.pick(["patch", "minor", "major"]);
    if (bump === "major") { major++; minor = 0; patch = 0; }
    else if (bump === "minor") { minor++; patch = 0; }
    else { patch++; }
    day += rng.int(0, 30);
    ascending.push({
      version: `${major}.${minor}.${patch}`,
      date: formatDate(day),
      body: genReleaseBody(rng, { isUnreleased: false }),
    });
  }
  return { title, intro, unreleased, releases: ascending.reverse() };
}

describe("properties: src/changelog.mjs", () => {
  it("formatChangelog -> parseChangelog -> formatChangelog round-trips cleanly", () => {
    forAll("changelog-roundtrip", 150, genChangelogAst, ast => {
      const text1 = formatChangelog(ast);
      const parsed1 = parseChangelog(text1);
      assert.deepEqual(parsed1.errors, [], `unexpected parse errors: ${parsed1.errors.join("; ")}`);
      assert.equal(parsed1.title, ast.title);
      assert.equal(parsed1.intro, ast.intro);
      assert.equal(parsed1.unreleased, ast.unreleased);
      assert.deepEqual(
        parsed1.releases.map(({ version, date, body }) => ({ version, date, body })),
        ast.releases,
      );

      const text2 = formatChangelog(parsed1);
      assert.equal(text2, text1, "second format pass must be byte-identical");

      // CRLF input normalizes to the exact same canonical output.
      const crlfParsed = parseChangelog(text1.replaceAll("\n", "\r\n"));
      assert.deepEqual(crlfParsed.errors, []);
      assert.equal(formatChangelog(crlfParsed), text1);
    });
  });
});

// ---------------------------------------------------------------------------
// 5. src/test-hygiene-lex.mjs (maskJs length and newline preservation)
// ---------------------------------------------------------------------------

const JS_FRAGMENTS = [
  "const x = 1;",
  "return /foo\\/bar[a/b]*/gi;",
  "const a = width! / 2;",
  "count++ / 2;",
  "obj.return / 3;",
  "'single \\'escaped\\' string'",
  '"double \\"escaped\\" string"',
  "'unterminated apostrophe don't",
  "`template ${a + `nested ${b}` + { k: 1 }.k} tail`",
  "`multiline\ntemplate\n\\`escaped\\` ${x}\nend`",
  "// line comment with 'quotes' and /* fake block */ and `backtick`",
  "/* block\ncomment\nwith 'strings' and // slash */",
  "/* unterminated block\ncomment",
  "() => /re[a/b]/;",
  "<Comp prop='a' />",
  "<div>Don't break</div>",
  "\\n",
  "\\",
  "/",
  "/*",
  "`${",
  "}",
  "\n",
  " ",
  ";",
];

function genJsSnippet(rng) {
  const count = rng.int(1, 20);
  const parts = [];
  for (let i = 0; i < count; i++) {
    if (rng.bool(0.8)) {
      parts.push(rng.pick(JS_FRAGMENTS));
    } else {
      parts.push(rng.str("ab01'\"`/*\\${}()[]!\n ", 1, 12));
    }
    if (rng.bool(0.4)) parts.push("\n");
  }
  return parts.join("");
}

describe("properties: src/test-hygiene-lex.mjs", () => {
  it("maskJs preserves exact string length, newline positions, and masking invariants", () => {
    forAll("maskJs-invariants", 300, genJsSnippet, text => {
      const { noComments, codeOnly } = maskJs(text);

      assert.equal(noComments.length, text.length, "noComments length matches input");
      assert.equal(codeOnly.length, text.length, "codeOnly length matches input");

      let textNewlines = 0;
      let ncNewlines = 0;
      let coNewlines = 0;

      for (let i = 0; i < text.length; i++) {
        const t = text[i];
        const nc = noComments[i];
        const co = codeOnly[i];
        if (t === "\n") textNewlines++;
        if (nc === "\n") ncNewlines++;
        if (co === "\n") coNewlines++;

        assert.equal(nc === "\n", t === "\n", `noComments newline mismatch at index ${i}`);
        assert.equal(co === "\n", t === "\n", `codeOnly newline mismatch at index ${i}`);
        assert.ok(nc === t || nc === " ", `noComments mutated char at ${i}: ${JSON.stringify(t)} -> ${JSON.stringify(nc)}`);
        assert.ok(co === nc || co === " ", `codeOnly not a masking of noComments at ${i}: ${JSON.stringify(nc)} -> ${JSON.stringify(co)}`);
      }

      assert.equal(ncNewlines, textNewlines, "noComments newline count matches");
      assert.equal(coNewlines, textNewlines, "codeOnly newline count matches");
    });
  });
});
