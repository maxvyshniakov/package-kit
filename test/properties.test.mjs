// Deterministic seeded property-based tests for core package-kit modules (#36).
// Dependency-free: uses node:test + node:assert/strict and a local Mulberry32 PRNG.
// Override the base seed with `SEED=<int> node --test test/properties.test.mjs`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";

import { SECTION_NAMES, formatChangelog, parseChangelog } from "../src/changelog.mjs";
import { createMatcher, globToRegExp, normalizePath } from "../src/glob.mjs";
import { compareVersions, nextVersion, parseVersion, satisfiesCaret, satisfiesRange } from "../src/semver.mjs";
import { conditionalAssertFindings, unguardedLoopAssertFindings } from "../src/test-hygiene-cannot-fail.mjs";
import {
  anglesStart,
  at,
  calleeEnd,
  callOpen,
  expressionEnd,
  matchingOpen,
  readFlow,
  skipSpace,
  skipSpaceBack,
  splitTop,
  topLevel,
  typeEnd,
} from "../src/test-hygiene-flow.mjs";
import { findMatchingClose, maskJs } from "../src/test-hygiene-lex.mjs";

const DEFAULT_SEED = 0x5eed1234;

function parseSeed(raw) {
  if (raw === undefined || raw === "") return DEFAULT_SEED;
  if (!/^(?:0[xX][0-9a-fA-F]+|\d+)$/.test(raw)) {
    throw new Error(`Invalid SEED=${JSON.stringify(raw)} (expected non-negative decimal or 0x hex integer)`);
  }
  const parsed = Number.parseInt(raw, raw.startsWith("0x") || raw.startsWith("0X") ? 16 : 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffffffff) {
    throw new Error(`Invalid SEED=${JSON.stringify(raw)} (must be in 0..4294967295)`);
  }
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
      return JSON.stringify(input);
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

// ---------------------------------------------------------------------------
// 1. src/semver.mjs
// ---------------------------------------------------------------------------

function refCompareTuple(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

function formatSpec(tuple, rng, allowSuffix) {
  const core = `${tuple[0]}.${tuple[1]}.${tuple[2]}`;
  if (!allowSuffix || rng.bool(0.35)) {
    return { text: core, tuple, strict: true };
  }
  const preTag = rng.pick(["alpha", "beta", "rc", "canary", "dev"]);
  const preNum = rng.int(0, 12);
  const build = rng.bool(0.5) ? `+build.${rng.int(1, 999)}.${rng.str("abcdef0123456789", 4, 7)}` : "";
  return {
    text: `${core}-${preTag}.${preNum}${build}`,
    tuple,
    strict: false,
  };
}

function genVersionSpec(rng, { allowSuffix = false } = {}) {
  const bucket = rng.int(0, 2);
  const major = bucket === 0 ? 0 : rng.int(1, 25);
  const minor = bucket === 0 && rng.bool(0.5) ? 0 : rng.int(0, 25);
  const patch = rng.int(0, 25);
  return formatSpec([major, minor, patch], rng, allowSuffix);
}

function genNearbySpec(rng, baseTuple) {
  const [maj, min, pat] = baseTuple;
  const kind = rng.int(0, 7);
  if (kind === 0) return formatSpec([maj, min, pat], rng, false); // exact floor
  if (kind === 1) return formatSpec([maj, min, Math.max(0, pat - 1)], rng, false);
  if (kind === 2) return formatSpec([maj, min, pat + rng.int(1, 4)], rng, false);
  if (kind === 3) return formatSpec([maj, min + 1, 0], rng, false); // first excluded for ~ and ^0.x
  if (kind === 4) return formatSpec([maj, min + rng.int(1, 3), rng.int(0, 5)], rng, false);
  if (kind === 5) return formatSpec([maj + 1, 0, 0], rng, false); // first excluded for ^x (x>0)
  if (kind === 6) return formatSpec([Math.max(0, maj - 1), min, pat], rng, false);
  return genVersionSpec(rng, { allowSuffix: false });
}

function refCaretMatch(baseTuple, candTuple) {
  const [bMaj, bMin, bPat] = baseTuple;
  const [cMaj, cMin, cPat] = candTuple;
  const geBase = refCompareTuple(candTuple, baseTuple) >= 0;
  if (bMaj > 0) return geBase && cMaj === bMaj;
  if (bMin > 0) return geBase && cMaj === 0 && cMin === bMin;
  return geBase && cMaj === 0 && cMin === 0 && cPat === bPat;
}

function refTildeMatch(baseTuple, candTuple) {
  return refCompareTuple(candTuple, baseTuple) >= 0
    && candTuple[0] === baseTuple[0]
    && candTuple[1] === baseTuple[1];
}

describe("properties: src/semver.mjs", () => {
  it("strict compareVersions is a total order agreeing with tuple reference", () => {
    forAll(
      "semver-strict-order",
      250,
      rng => {
        const a = genVersionSpec(rng, { allowSuffix: false });
        const b = rng.bool(0.2) ? formatSpec([...a.tuple], rng, false) : genVersionSpec(rng, { allowSuffix: false });
        const c = rng.bool(0.2) ? formatSpec([...b.tuple], rng, false) : genVersionSpec(rng, { allowSuffix: false });
        return { a, b, c };
      },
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
      rng => {
        const a = genVersionSpec(rng, { allowSuffix: true });
        // Frequently share the core tuple with a different prerelease/build suffix.
        const b = rng.bool(0.35) ? formatSpec([...a.tuple], rng, true) : genVersionSpec(rng, { allowSuffix: true });
        const c = rng.bool(0.25) ? formatSpec([...b.tuple], rng, true) : genVersionSpec(rng, { allowSuffix: true });
        return { a, b, c };
      },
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

  it("satisfiesCaret, satisfiesRange (including compound ranges), and nextVersion agree with reference semantics", () => {
    forAll(
      "semver-ranges-and-bumps",
      300,
      rng => {
        const base = genVersionSpec(rng, { allowSuffix: false });
        const cand = genNearbySpec(rng, base.tuple);
        const upper = genNearbySpec(rng, base.tuple);
        const alt = genVersionSpec(rng, { allowSuffix: false });
        return { base, cand, upper, alt, level: rng.pick(["patch", "minor", "major"]) };
      },
      ({ base, cand, upper, alt, level }) => {
        const refCaret = refCaretMatch(base.tuple, cand.tuple);
        assert.equal(satisfiesCaret(`^${base.text}`, cand.text), refCaret);
        assert.equal(satisfiesRange(`^${base.text}`, cand.text), refCaret);

        const refTilde = refTildeMatch(base.tuple, cand.tuple);
        assert.equal(satisfiesRange(`~${base.text}`, cand.text), refTilde);

        // Space-joined intersection: >=base <upper
        const refBounded = refCompareTuple(cand.tuple, base.tuple) >= 0 && refCompareTuple(cand.tuple, upper.tuple) < 0;
        assert.equal(satisfiesRange(`>=${base.text} <${upper.text}`, cand.text), refBounded);

        // Union with ||: ^base || ~alt
        const refUnion = refCaret || refTildeMatch(alt.tuple, cand.tuple);
        assert.equal(satisfiesRange(`^${base.text} || ~${alt.text}`, cand.text), refUnion);

        // Exact nextVersion reference check
        const [bMaj, bMin, bPat] = base.tuple;
        const expectedBump = level === "major"
          ? `${bMaj + 1}.0.0`
          : level === "minor"
            ? `${bMaj}.${bMin + 1}.0`
            : `${bMaj}.${bMin}.${bPat + 1}`;
        assert.equal(nextVersion(base.text, level), expectedBump);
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

function refGlobMatchCanonical(canonicalGlob, canonicalPath) {
  return expandBracesRef(canonicalGlob).some(expanded => matchSinglePatternRef(expanded, canonicalPath));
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
  const trailingSlash = rng.bool(0.2);
  const glob = `${prefix}${segs.join("/")}${trailingSlash ? "/" : ""}`;
  const canonicalGlob = `${segs.join("/")}${trailingSlash ? "/**" : ""}`;

  const paths = [];
  for (let p = 0; p < 8; p++) {
    const pCount = rng.int(1, 4);
    const pSegs = [];
    for (let i = 0; i < pCount; i++) pSegs.push(rng.pick(SEG_TOKENS));
    const sep = rng.bool(0.15) ? "\\" : "/";
    const pPrefix = rng.pick(["", "./", "/"]);
    paths.push({
      raw: `${pPrefix}${pSegs.join(sep)}`,
      canonical: pSegs.join("/"),
    });
  }
  return { glob, canonicalGlob, paths };
}

describe("properties: src/glob.mjs", () => {
  it("globToRegExp and createMatcher agree with independent naive recursive matcher", () => {
    forAll("glob-ref-agreement", 200, genGlobCase, ({ glob, canonicalGlob, paths }) => {
      const re = globToRegExp(glob);
      const m = createMatcher([glob]);
      for (const file of paths) {
        const expected = refGlobMatchCanonical(canonicalGlob, file.canonical);
        assert.equal(normalizePath(file.raw), file.canonical, `normalizePath(${file.raw})`);
        assert.equal(re.test(normalizePath(file.raw)), expected, `glob=${glob} file=${file.raw}`);
        assert.equal(m.match(file.raw), expected, `createMatcher glob=${glob} file=${file.raw}`);
      }
    });
  });

  it("createMatcher with includes and !excludes agrees with reference semantics", () => {
    forAll(
      "glob-include-exclude",
      120,
      rng => {
        const inc = rng.bool(0.4)
          ? { glob: "**", canonicalGlob: "**", paths: genGlobCase(rng).paths }
          : genGlobCase(rng);
        const exc = genGlobCase(rng);
        return {
          includes: [{ raw: inc.glob, canonical: inc.canonicalGlob }],
          excludes: [{ raw: exc.glob, canonical: exc.canonicalGlob }],
          paths: [...inc.paths, ...exc.paths],
        };
      },
      ({ includes, excludes, paths }) => {
        const m = createMatcher([...includes.map(g => g.raw), ...excludes.map(g => `!${g.raw}`)]);
        for (const file of paths) {
          const expected = includes.some(g => refGlobMatchCanonical(g.canonical, file.canonical))
            && !excludes.some(g => refGlobMatchCanonical(g.canonical, file.canonical));
          assert.equal(
            m.match(file.raw),
            expected,
            `includes=${includes.map(g => g.raw)} excludes=${excludes.map(g => g.raw)} file=${file.raw}`,
          );
        }
      },
    );
  });

  it("character classes ([...]) are consistently rejected across all prefix/body/suffix combinations", () => {
    const prefixes = ["", "src/", "**/"];
    const bodies = ["[a-z]", "[abc]", "foo[0-9].js", "{a,[bc]}", "x]y"];
    const suffixes = ["", "/*.ts", ".mjs"];
    for (const prefix of prefixes) {
      for (const body of bodies) {
        for (const suffix of suffixes) {
          const glob = `${prefix}${body}${suffix}`;
          assert.throws(() => globToRegExp(glob), /character classes/, `expected rejection for ${glob}`);
        }
      }
    }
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

function genTaggedJsProgram(rng) {
  const count = rng.int(3, 12);
  let text = "";
  const spans = [];
  for (let i = 0; i < count; i++) {
    const kind = rng.int(0, 4);
    const id = `v${i}`;
    if (kind === 0) {
      const code = `const ${id} = ${rng.int(1, 99)};\n`;
      const start = text.length;
      text += code;
      spans.push({ kind: "code", start, end: start + `const ${id}`.length, expected: `const ${id}` });
    } else if (kind === 1) {
      const body = `// comment_${i} 'quoted' /* nested */\n`;
      const start = text.length;
      text += body;
      spans.push({ kind: "comment", start, end: start + body.length - 1 });
    } else if (kind === 2) {
      const body = `/* block_${i}\nline2_${i} "str" */\n`;
      const start = text.length;
      text += body;
      spans.push({ kind: "comment", start, end: start + body.length - 1 });
    } else if (kind === 3) {
      const quote = rng.bool(0.5) ? "'" : '"';
      const inner = `str_${i}_${rng.str("abc123", 2, 6)}`;
      const prefix = `const s${i} = `;
      const start = text.length;
      text += `${prefix}${quote}${inner}${quote};\n`;
      spans.push({ kind: "code", start, end: start + prefix.length - 1, expected: prefix.trimEnd() });
      spans.push({
        kind: "string",
        start: start + prefix.length + 1,
        end: start + prefix.length + 1 + inner.length,
        expected: inner,
      });
    } else {
      const inner = `tpl_${i}_${rng.str("xyz789", 2, 5)}`;
      const prefix = `const t${i} = `;
      const start = text.length;
      text += `${prefix}\`${inner}\`;\n`;
      spans.push({ kind: "code", start, end: start + prefix.length - 1, expected: prefix.trimEnd() });
      spans.push({
        kind: "string",
        start: start + prefix.length + 1,
        end: start + prefix.length + 1 + inner.length,
        expected: inner,
      });
    }
  }
  return { text, spans };
}

describe("properties: src/test-hygiene-lex.mjs", () => {
  it("maskJs preserves exact string length, newline positions, and masking invariants", () => {
    forAll("maskJs-invariants", 300, genJsSnippet, text => {
      const { noComments, codeOnly } = maskJs(text);

      assert.equal(noComments.length, text.length, "noComments length matches input");
      assert.equal(codeOnly.length, text.length, "codeOnly length matches input");

      for (let i = 0; i < text.length; i++) {
        const t = text[i];
        const nc = noComments[i];
        const co = codeOnly[i];
        assert.equal(nc === "\n", t === "\n", `noComments newline mismatch at index ${i}`);
        assert.equal(co === "\n", t === "\n", `codeOnly newline mismatch at index ${i}`);
        assert.ok(nc === t || nc === " ", `noComments mutated char at ${i}: ${JSON.stringify(t)} -> ${JSON.stringify(nc)}`);
        assert.ok(co === nc || co === " ", `codeOnly not a masking of noComments at ${i}: ${JSON.stringify(nc)} -> ${JSON.stringify(co)}`);
      }
    });
  });

  it("maskJs blanks comments in both outputs, blanks strings only in codeOnly, and preserves code tokens", () => {
    forAll("maskJs-semantics", 150, genTaggedJsProgram, ({ text, spans }) => {
      const { noComments, codeOnly } = maskJs(text);
      for (const span of spans) {
        const ncSlice = noComments.slice(span.start, span.end);
        const coSlice = codeOnly.slice(span.start, span.end);
        if (span.kind === "code") {
          assert.equal(ncSlice, span.expected, "noComments must preserve code token");
          assert.equal(coSlice, span.expected, "codeOnly must preserve code token");
        } else if (span.kind === "comment") {
          assert.match(ncSlice, /^[ \n]*$/, "noComments must blank comments");
          assert.match(coSlice, /^[ \n]*$/, "codeOnly must blank comments");
        } else if (span.kind === "string") {
          assert.equal(ncSlice, span.expected, "noComments must preserve string content");
          assert.match(coSlice, /^[ \n]*$/, "codeOnly must blank string content");
        }
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 6. src/test-hygiene-flow.mjs and src/test-hygiene-cannot-fail.mjs
// ---------------------------------------------------------------------------

// A backtracking or looping reader would block the process for good: stop it instead. Each run takes milliseconds.
const DEADLINE_MS = 30_000;
const terminates = run => vm.runInNewContext("run()", { run }, { timeout: DEADLINE_MS });

const FLOW_FRAGMENTS = [
  ...JS_FRAGMENTS,
  'it("a", async () => {', 'test.each([1, 2])("b", n => {', "it.each`a | b`('c', () => {", "describe('d', function () {", "t.test('e', t => {", "});",
  "if (a)", "if (a && b.c) {", "} else if (!a) {", "else", "for (const x of xs)", "for (const k in o) {", "for (let i = 0; i < xs.length; i++)",
  "for await (const c of s) {", "while (a)", "do {", "} while (a);", "do", "switch (a) { case 1:", "default:", "break;", "continue;", "return a", "throw new Error('x');",
  "try {", "} catch {", "} finally {", "expect(x).toBe(1);", "expect(xs.length).toBeGreaterThan(0);", "expect(xs).not.toEqual([]);", "assert.ok(xs.length > 0);",
  "assert.equal(a, 'b c');", "expect.assertions(2);", "xs.forEach(x => {", "xs?.filter(Boolean).forEach((x) =>", "const xs = [1, ...ys];", "const ys = new Set(xs);", "let n = xs.length - 1,",
  "function f<T extends U>(a: T, b?: () => void): a is T {", "type F = (a: string) => void;", "(a as Map<string, () => void>)", "a satisfies T", "x!.y?.z", "f<A, B>(c)", "a < b && c > d",
  "if", "for", "while", "a ? b : c", "a ?? b", "(", ")", "[", "]", "{", "<", ">", "=>", "=", ",", ":", "?", "!", "|", "&", "...", "async", "await", "as", "extends",
];

function genFlowSource(rng) {
  const parts = [];
  for (let count = rng.int(1, 25); count > 0; count--) parts.push(rng.pick(FLOW_FRAGMENTS), rng.pick(["", " ", " ", "\n"]));
  // Heads that the source ends in.
  if (rng.bool(0.2)) parts.push(rng.pick(["if (", "for (", "for await (", "while (", "do a(); while (", "if (a", "f("]));
  return parts.join("");
}

/** The `)`, `]` and `}` of `code` with the opening one of each, or null. */
function bracketPairs(code) {
  const pairs = new Map();
  for (const [open, close] of ["()", "[]", "{}"]) {
    const waiting = [];
    for (let i = 0; i < code.length; i++) {
      if (code[i] === open) waiting.push(i);
      else if (code[i] === close) pairs.set(i, waiting.pop() ?? null);
    }
  }
  return pairs;
}

const TYPES = ["T", "string[]", "A, B<C>", "() => void", "{ a: B; c: D }", "Map<string, (a: A) => B[]>"];
const ARGUMENTS = ["", "x", "a, b", "[1, 2], { a, b }", "() => { f(1, 2); }", "g<A, B>(c), d"];
const ITEMS = ["a", "f(a, b)", "[1, [2, 3]]", "{ a, b: [c, d] }", "g<A, B>(c, d)", "(a, b)", "a.b?.(c, d)", "x => [x, x]", "a < b", ""];
const spaces = rng => rng.pick(["", " ", "\n  "]);

// A() stands in each; `runs` tells whether what follows the statement implies it ran.
const AROUND_A = [
  ...["A();", "{ A(); }", "f(1, A());", "do { A(); } while (c);", "try { A(); } finally { d(); }", "try { d(); } finally { A(); }", "if (A()) d();"].map(code => ({ code, runs: true })),
  ...[
    "if (c) { A(); }", "if (c) A();", "if (c) { d(); } else { A(); }", "if (c) d(); else A();", "for (const x of xs) { A(); }", "while (c) A();",
    "c && A();", "c || A();", "c ?? A();", "c ? d() : A();", "xs.map(() => { A(); });", "switch (c) { case 1: A(); }", "try { A(); } catch { d(); }",
  ].map(code => ({ code, runs: false })),
];
// `leaves`: the exits that may skip what follows the statement. A `throw` fails the test.
const WITH_EXITS = [
  { code: "if (c) return;", leaves: ["return"] },
  { code: "if (c) { return f(1, 2); }", leaves: ["return"] },
  { code: "for (const x of xs) { if (x) continue; return x; }", leaves: ["return"] },
  { code: "if (c) { return 1; } else { return 2; }", leaves: ["return", "return"] },
  { code: "if (c) throw e;", leaves: [] },
  { code: "xs.map(x => { return x; });", leaves: [] },
  { code: "while (c) { if (d) break; }", leaves: [] },
  { code: "switch (c) { case 1: break; }", leaves: [] },
];

const isSpan = (code, { start, end }) => start >= 0 && start <= end && end <= code.length;

describe("properties: src/test-hygiene-flow.mjs", () => {
  it("the scan helpers stay in the source and move on from where they start", () => terminates(() => {
    forAll(
      "flow-helpers",
      400,
      rng => {
        const text = genFlowSource(rng);
        const [start, end] = [rng.int(0, text.length), rng.int(0, text.length)].sort((a, b) => a - b);
        return { text, start, end };
      },
      ({ text, start, end }) => {
        const code = maskJs(text).codeOnly;
        const inSource = pos => pos >= 0 && pos <= code.length;
        const positions = Array.from({ length: code.length }, (_, pos) => pos);
        const wrongAt = (name, chars, holdsAt) => {
          const wrong = positions.filter(pos => chars.test(code[pos]) && !holdsAt(pos));
          assert.deepEqual(wrong, [], `${name} at ${wrong[0]}`);
        };
        wrongAt("skipSpace", /[^]/, pos => {
          const to = skipSpace(code, pos);
          return to >= pos && /^\s*$/.test(code.slice(pos, to)) && (to === code.length || /\S/.test(code[to]));
        });
        wrongAt("skipSpaceBack", /[^]/, pos => {
          const to = skipSpaceBack(code, pos);
          return to <= pos && /^\s*$/.test(code.slice(to + 1, pos + 1)) && (to === -1 || /\S/.test(code[to]));
        });
        wrongAt("expressionEnd", /[^]/, pos => expressionEnd(code, pos) >= pos && inSource(expressionEnd(code, pos)));
        wrongAt("typeEnd", /[^]/, pos => typeEnd(code, pos) >= pos && inSource(typeEnd(code, pos)));
        wrongAt("callOpen", /[^]/, pos => {
          const open = callOpen(code, pos);
          return open === null || (open >= pos && /[(`]/.test(code[open]));
        });
        const pairs = bracketPairs(code);
        wrongAt("matchingOpen", /[)\]}]/, pos => matchingOpen(code, pos) === (pairs.get(pos) ?? 0));
        wrongAt("findMatchingClose", /[)\]}]/, pos => pairs.get(pos) === null || findMatchingClose(code, matchingOpen(code, pos)) === pos);
        wrongAt("calleeEnd", /\(/, pos => calleeEnd(code, pos) >= 0 && calleeEnd(code, pos) <= pos);
        wrongAt("anglesStart", />/, pos => {
          const open = anglesStart(code, pos);
          return open === null || (open < pos && code[open] === "<");
        });

        const commas = topLevel(code, start, end, /,/y);
        assert.deepEqual(commas.filter((comma, i) => code[comma.start] !== "," || comma.start < (commas[i - 1]?.end ?? start) || comma.end > end), []);
        const parts = splitTop(code, start, end, /,/y);
        assert.equal(parts.map(part => code.slice(part.start, part.end)).join(","), code.slice(start, end), "the parts make up the whole");
      },
    );
  }));

  it("topLevel and splitTop find the separators outside brackets and type arguments only", () => terminates(() => {
    forAll(
      "flow-split",
      200,
      rng => ({ before: rng.pick(["", "f(", "a, "]), items: Array.from({ length: rng.int(1, 6) }, () => spaces(rng) + rng.pick(ITEMS) + spaces(rng)) }),
      ({ before, items }) => {
        const code = `${before}${items.join(",")}), z`;
        const end = code.length - "), z".length;
        const parts = splitTop(code, before.length, end, /,/y);
        assert.deepEqual(parts.map(part => code.slice(part.start, part.end)), items, code);
        assert.deepEqual(
          topLevel(code, before.length, end, /,/y),
          parts.slice(1).map(({ start }) => ({ start: start - 1, end: start, text: "," })),
          code,
        );
      },
    );
  }));

  it("callOpen, calleeEnd and anglesStart agree on where a generic call has its parts", () => terminates(() => {
    forAll(
      "flow-calls",
      200,
      rng => ({ before: rng.pick(["", "a = ", "b(", "a < b; "]), name: rng.pick(["fn", "a.b", "$x"]), types: rng.pick(TYPES), gap: spaces(rng), args: rng.pick(ARGUMENTS) }),
      ({ before, name, types, gap, args }) => {
        const callee = before + name;
        const angles = `<${types}>`;
        const code = `${callee}${angles}${gap}(${args}); z`;
        const open = callee.length + angles.length + gap.length;
        assert.equal(callOpen(code, callee.length), open, code);
        assert.equal(calleeEnd(code, open), callee.length, code);
        assert.equal(anglesStart(code, callee.length + angles.length - 1), callee.length, code);
        const plain = `${callee}${gap}(${args}); z`;
        assert.equal(callOpen(plain, callee.length), callee.length + gap.length, plain);
        assert.equal(calleeEnd(plain, callee.length + gap.length), callee.length, plain);
        const comparison = `${callee} < b && (${args || "c"}) > d`;
        assert.equal(callOpen(comparison, callee.length), null, comparison);
        assert.equal(anglesStart(comparison, comparison.length - 3), null, comparison);
      },
    );
  }));

  it("expressionEnd and typeEnd stop where the expression or type does", () => terminates(() => {
    forAll(
      "flow-ends",
      200,
      rng => ({
        expression: rng.pick(ITEMS.filter(Boolean)),
        after: rng.pick([";", ")", "]", "}", "\nnext()", ", z"]),
        type: rng.pick(["T", "string[]", "A | B<C>", "() => void", "{ a: B; c: D }", "Map<string, (a: A) => B[]>", "typeof a.b"]),
        then: rng.pick([" = 1", ";", ")", ", b", " {"]),
      }),
      ({ expression, after, type, then }) => {
        const code = `a = ${expression}${after}`;
        assert.equal(expressionEnd(code, 4, { comma: true }), 4 + expression.length, code);
        assert.equal(expressionEnd(code, 4), after === ", z" ? code.length : 4 + expression.length, code);
        assert.equal(typeEnd(`a: ${type}${then}`, 2), 3 + type.length, type + then);
      },
    );
  }));

  it("readFlow tells what always runs with what follows it, and which exits may skip that", () => terminates(() => {
    const quiet = rng => Array.from({ length: rng.int(0, 2) }, () => `${rng.pick(QUIET_STATEMENTS)}\n`).join("");
    forAll(
      "flow-order",
      300,
      rng => ({ around: rng.pick(AROUND_A), exit: rng.pick(WITH_EXITS), quiet: [quiet(rng), quiet(rng), quiet(rng)], open: rng.pick(['it("a", () => {', "function helper() {", "{"]) }),
      ({ around, exit, quiet: [first, second, third], open }) => {
        const text = `${open}\n${first}${around.code}\n${second}B();\n${exit.code}\n${third}C();\n}`;
        const { unconditional, exitsBetween } = readFlow(maskJs(text));
        const [a, b, c] = ["A()", "B()", "C()"].map(call => text.indexOf(call));
        assert.equal(unconditional(a, at(b)), around.runs, `A with B: ${text}`);
        assert.equal(unconditional(b, at(a)), true, `B with A: ${text}`);
        assert.deepEqual(exitsBetween(a, b), [], text);
        assert.deepEqual(exitsBetween(b, c).map(({ word }) => word), exit.leaves, text);
      },
    );
  }));

  it("readFlow gives spans inside the source and answers for any two positions", () => terminates(() => {
    forAll(
      "flow-read",
      400,
      rng => {
        const text = genFlowSource(rng);
        return { text, pairs: Array.from({ length: 10 }, () => [rng.int(0, text.length), rng.int(0, text.length)]) };
      },
      ({ text, pairs }) => {
        const flow = readFlow(maskJs(text));
        const { code } = flow;
        const spans = [
          ...flow.braces,
          ...flow.functions.flatMap(fn => [fn, fn.params, { start: fn.body, end: fn.end }]),
          ...flow.ifs.flatMap(({ condition, body, otherwise }) => [condition, body, otherwise ?? body]),
          ...flow.loops.flatMap(({ header, body }) => [header, body]),
          ...flow.exits.map(({ pos, end }) => ({ start: pos, end })),
        ];
        assert.deepEqual(spans.filter(span => !isSpan(code, span)), []);
        const wrong = pairs.filter(([pos, other]) => {
          const [from, to] = pos < other ? [pos, other] : [other, pos];
          return !(pos === code.length || flow.holds(flow.blockOf(pos), pos))
            || typeof flow.unconditional(pos, at(other)) !== "boolean"
            || (pos < code.length && !flow.unconditional(pos, at(pos)))
            || flow.exitsBetween(from, to).some(exit => exit.pos < from || exit.pos >= to);
        });
        assert.deepEqual(wrong, []);
      },
    );
  }));
});

// Each is one whole statement or comment that asserts nothing and that nothing below it depends on.
const QUIET_STATEMENTS = [
  "// it's a `comment` with if (a) {",
  "/* expect(a).toBe(1);\n } */",
  "const quote = \"it's {\";",
  "const template = `a ${[1, 2].map(n => `<${n}>`).join(\"}\")} {`;",
  "if (quiet) /don't {/.test(name);",
  "while (quiet()) /`(/.exec(name);",
  "const ratio = (a + b) / 2 / c;",
  "const view = <p title=\"a > b\">Don't {count} / 2</p>;",
  "type Callback = (a: string) => void;",
  "function quietly<T extends object>(a: T): a is T { return Boolean(a); }",
];
const JUDGED = [
  { body: "for (const row of rows) expect(row).toBe(1);", loops: 1, branches: 0 },
  { body: "rows.forEach(row => { expect(row).toBe(1); });", loops: 1, branches: 0 },
  { body: "expect(rows.length).toBeGreaterThan(0);\nfor (const row of rows) expect(row).toBe(1);", loops: 0, branches: 0 },
  { body: "for (const row of [1, 2]) expect(row).toBe(1);", loops: 0, branches: 0 },
  { body: "if (row) { expect(row.id).toBe(1); }", loops: 0, branches: 1 },
  { body: "if (row) expect(row.id).toBe(1); else expect(none).toBe(true);", loops: 0, branches: 0 },
  { body: 'expect(row.kind).toBe("a b");\nif (row.kind === "a b") expect(row.id).toBe(1);', loops: 0, branches: 0 },
  { body: 'expect(row.kind).toBe("a b");\nif (row.kind === "ab") expect(row.id).toBe(1);', loops: 0, branches: 1 },
];

describe("properties: src/test-hygiene-cannot-fail.mjs", () => {
  it("both rules finish on any source and report lines of it, in order", () => terminates(() => {
    forAll("cannot-fail-any-source", 500, genFlowSource, text => {
      const lineCount = text.split("\n").length;
      for (const rule of [unguardedLoopAssertFindings, conditionalAssertFindings]) {
        const found = rule(text);
        assert.deepEqual(found.filter(({ line, text: shown }, i) => line < (found[i - 1]?.line ?? 1) || line > lineCount || !shown || shown.includes("\n")), []);
        assert.deepEqual(rule(text), found, "the same source gives the same findings");
      }
    });
  }));

  it("the verdict on a test does not depend on the statements around it", () => terminates(() => {
    const quiet = rng => Array.from({ length: rng.int(0, 4) }, () => rng.pick(QUIET_STATEMENTS)).join("\n");
    forAll(
      "cannot-fail-context",
      300,
      rng => ({ cases: Array.from({ length: rng.int(1, 4) }, () => ({ before: quiet(rng), inside: quiet(rng), after: quiet(rng), judged: rng.pick(JUDGED) })) }),
      ({ cases }) => {
        const text = cases.map(({ before, inside, after, judged }, i) => `${before}\nit("case ${i}", () => {\n${inside}\n${judged.body}\n${after}\n});`).join("\n");
        const expected = rule => cases.reduce((sum, { judged }) => sum + judged[rule], 0);
        assert.equal(unguardedLoopAssertFindings(text).length, expected("loops"), text);
        assert.equal(conditionalAssertFindings(text).length, expected("branches"), text);
      },
    );
  }));

  it("nesting and repetition do not multiply the work", () => terminates(() => {
    const repeated = [
      ...["if (a) ", "if (a) { ", "if (a) b(); else ", "do ", "f(", "f<", "() => ", "a < b, ", "<a>", "a ? b : ", "`${", "(a as T<", "!(", "a && "].map(part => part.repeat(150)),
      `const xs = [${"...xs, ".repeat(64)}];`,
      `const ys = [${"...xs, ".repeat(64)}];\nconst xs = [${"...ys, ".repeat(64)}];`,
      Array.from({ length: 40 }, (_, i) => `expect(xs${i}.length).toBe(xs${i + 1}.length);`).join("\n"),
    ];
    for (const part of repeated) {
      const text = `it("a", () => {\nexpect(a).toBe(1);\n${part}\nfor (const x of xs) expect(x).toBe(1);\n});`;
      assert.ok(Array.isArray(unguardedLoopAssertFindings(text)) && Array.isArray(conditionalAssertFindings(text)), part.slice(0, 40));
    }
  }));
});
