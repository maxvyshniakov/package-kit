// Deterministic seeded property-based tests for core package-kit modules (#36).
// Dependency-free: uses node:test + node:assert/strict and a local Mulberry32 PRNG.
// Override the base seed with `SEED=<int> node --test test/properties.test.mjs`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SECTION_NAMES, formatChangelog, parseChangelog } from "../src/changelog.mjs";
import { createMatcher, globToRegExp, normalizePath } from "../src/glob.mjs";
import { compareVersions, nextVersion, parseVersion, satisfiesCaret, satisfiesRange } from "../src/semver.mjs";
import { maskJs } from "../src/test-hygiene-lex.mjs";
import { USES_CORES_BASE_GIB } from "../src/verify/budget.mjs";
import { normalizeSteps, runSteps, sizeSteps } from "../src/verify/steps.mjs";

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

function expectedCheapTier(steps) {
  const byName = new Map(steps.map(s => [s.name, s]));
  const tier = new Set();
  const stack = steps.filter(s => s.cheap).map(s => s.name);
  while (stack.length) {
    const name = stack.pop();
    if (tier.has(name) || !byName.has(name)) continue;
    tier.add(name);
    for (const need of byName.get(name).needs ?? []) stack.push(need);
  }
  return tier;
}

describe("properties: src/verify/steps.mjs", () => {
  it("runSteps respects DAG needs, cheap tier, worker sizing, memory/slot caps, and runs every step once", async () => {
    await forAllAsync("verify-runSteps", 120, genVerifyDag, async input => {
      const { rawSteps, ticksByName, memoryCap, slotCap, runWorkers, workerMemory } = input;
      const normalized = normalizeSteps(rawSteps);
      const sized = sizeSteps(normalized, { workers: runWorkers, workerMemory });

      // Reference check for sizeSteps worker and memory sizing.
      for (let i = 0; i < normalized.length; i++) {
        const raw = normalized[i];
        const s = sized[i];
        if (raw.usesCores) {
          assert.equal(s.workers, runWorkers, `${s.name}: usesCores workers`);
          const expectedMem = runWorkers * workerMemory + (raw.memory ?? USES_CORES_BASE_GIB);
          assert.ok(Math.abs(s.memory - expectedMem) < 1e-9, `${s.name}: usesCores memory ${s.memory} != ${expectedMem}`);
        } else {
          assert.equal(s.workers, raw.workers, `${s.name}: fixed workers preserved`);
          assert.equal(s.memory, raw.memory ?? 0, `${s.name}: plain memory preserved`);
        }
      }

      const cheapNames = expectedCheapTier(sized);
      const startCounts = new Map(sized.map(s => [s.name, 0]));
      const active = new Map();
      const completed = new Set();
      const violations = [];

      const start = step => {
        startCounts.set(step.name, (startCounts.get(step.name) ?? 0) + 1);

        // Every `need` must have completed before this step starts.
        for (const need of step.needs) {
          if (!completed.has(need)) {
            violations.push(`step ${step.name} started before need ${need} completed`);
          }
        }

        // Non-cheap steps must not start until the entire cheap tier has completed.
        if (cheapNames.size > 0 && !cheapNames.has(step.name)) {
          for (const cheapName of cheapNames) {
            if (!completed.has(cheapName)) {
              violations.push(`non-cheap step ${step.name} started before cheap-tier step ${cheapName} completed`);
            }
          }
        }

        active.set(step.name, step);

        // Active memory must not exceed memoryCap whenever > 1 step is active.
        const activeSteps = [...active.values()];
        const totalMem = activeSteps.reduce((sum, s) => sum + (s.memory ?? 0), 0);
        if (activeSteps.length > 1 && totalMem > memoryCap + 1e-9) {
          violations.push(
            `active memory ${totalMem} exceeded cap ${memoryCap} with steps [${activeSteps.map(s => s.name).join(", ")}]`,
          );
        }

        // Active slot-taking steps must not exceed slotCap whenever > 1 slot-taking step is active.
        const slotTakers = activeSteps.filter(s => (s.slots ?? 0) > 0);
        const totalSlots = slotTakers.reduce((sum, s) => sum + s.slots, 0);
        if (slotTakers.length > 1 && totalSlots > slotCap) {
          violations.push(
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

      assert.deepEqual(violations, [], `scheduler invariant violations:\n${violations.join("\n")}`);
      assert.equal(results.length, sized.length, "result count matches step count");
      assert.equal(active.size, 0, "no steps left active");
      for (const step of sized) {
        assert.equal(startCounts.get(step.name), 1, `step ${step.name} ran exactly once`);
        const row = results.find(r => r.name === step.name);
        assert.equal(row?.status, "ok", `step ${step.name} succeeded`);
      }
    });
  });

  it("runSteps blocks dependents on failure and honours keepGoing vs fail-fast halt", async () => {
    await forAllAsync(
      "verify-runSteps-failures",
      100,
      rng => {
        const dag = genVerifyDag(rng);
        const failSet = [];
        for (const step of dag.rawSteps) {
          if (rng.bool(0.25)) failSet.push(step.name);
        }
        if (!failSet.length) failSet.push(rng.pick(dag.rawSteps).name);
        return { ...dag, failSet, keepGoing: rng.bool(0.5) };
      },
      async input => {
        const { rawSteps, ticksByName, memoryCap, slotCap, runWorkers, workerMemory, failSet, keepGoing } = input;
        const normalized = normalizeSteps(rawSteps);
        const sized = sizeSteps(normalized, { workers: runWorkers, workerMemory });
        const failing = new Set(failSet);
        const cheapNames = expectedCheapTier(sized);

        const started = new Set();
        const completedOk = new Set();
        const violations = [];
        let firstFailSeen = false;

        const start = step => {
          if (firstFailSeen && !keepGoing) {
            violations.push(`step ${step.name} started after a failure with keepGoing=false`);
          }
          for (const need of step.needs) {
            if (!completedOk.has(need)) {
              violations.push(`step ${step.name} started without ok need ${need}`);
            }
          }
          started.add(step.name);
          const handle = {
            stopped: false,
            stop() {
              handle.stopped = true;
            },
          };
          handle.done = flushMicrotasks(ticksByName[step.name]).then(() => {
            if (handle.stopped) return false;
            const ok = !failing.has(step.name);
            if (ok) completedOk.add(step.name);
            return ok;
          });
          queueMicrotask(() => {
            handle.done.then(ok => {
              if (!ok && !handle.stopped) firstFailSeen = true;
            });
          });
          return handle;
        };

        const results = await runSteps(sized, start, { memory: memoryCap, slots: slotCap, keepGoing });
        assert.deepEqual(violations, [], `failure-path violations:\n${violations.join("\n")}`);

        const byName = new Map(results.map(r => [r.name, r]));
        // No step whose need did not pass may have started.
        for (const step of sized) {
          if (started.has(step.name)) {
            for (const need of step.needs) {
              assert.equal(byName.get(need)?.status, "ok", `${step.name} ran despite non-ok need ${need}`);
            }
          }
        }

        // With keepGoing=true, every step in the active tier whose transitive needs all passed must have run.
        if (keepGoing) {
          const expectedOk = new Set();
          const checkTier = tierSteps => {
            for (const step of tierSteps) {
              const needsAllOk = step.needs.every(n => expectedOk.has(n));
              if (needsAllOk) {
                assert.ok(started.has(step.name), `keepGoing=true should have run runnable step ${step.name}`);
                if (!failing.has(step.name)) expectedOk.add(step.name);
              } else {
                assert.ok(!started.has(step.name), `dependent ${step.name} should not have started`);
              }
            }
          };
          if (cheapNames.size > 0) {
            const firstTier = sized.filter(s => cheapNames.has(s.name));
            const restTier = sized.filter(s => !cheapNames.has(s.name));
            checkTier(firstTier);
            const firstFailed = firstTier.some(s => !expectedOk.has(s.name));
            if (firstFailed) {
              for (const step of restTier) {
                assert.ok(!started.has(step.name), `non-cheap step ${step.name} should not run after cheap-tier failure`);
              }
            } else {
              checkTier(restTier);
            }
          } else {
            checkTier(sized);
          }
        }
      },
    );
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
