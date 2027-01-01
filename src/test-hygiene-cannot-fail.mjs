// Opt-in rules for assertions that a passing test may never have run:
//   unguarded-loop-assert  an assertion in a loop over a collection that may be empty
//   conditional-assert     an assertion behind an `if` whose other branches assert nothing
//
// Both judge one block at a time: the innermost test or hook call, or helper function.
// A loop or `if` around whole tests only registers them, so it is not judged.

import { collapseSnippet, enclosingScope, escapeRe, findMatchingClose, lineAt, maskJs, parseCallArgs } from "./test-hygiene-lex.mjs";
import {
  anglesStart,
  at,
  calleeEnd,
  callOpen,
  expressionEnd,
  matchAt,
  matchingOpen,
  readFlow,
  skipSpace,
  skipSpaceBack,
  splitTop,
  topLevel,
  typeEnd,
} from "./test-hygiene-flow.mjs";

export const CANNOT_FAIL_RULES = ["unguarded-loop-assert", "conditional-assert"];

export const CANNOT_FAIL_HINTS = {
  "unguarded-loop-assert": "Prove that the collection is not empty (e.g. expect(items.length).toBeGreaterThan(0) or assert.ok(items.length > 0)), or state the count with expect.assertions(n).",
  "conditional-assert": "Assert the condition itself (or throw when it does not hold) and drop the `if`, assert in every other branch too, or state the count with expect.assertions(n).",
};

// `assert.fail()` is a guard, like `throw`; `console.assert()` fails nothing.
const ASSERTION = /(?<![\w$])(?<!\b(?:console\s*\.|function)\s*)(?:expect(?:\s*\.\s*(?:soft|poll|element))?|assert(?:\s*\.\s*(?!fail\b)\w+)*)/g;
const EXPECTED_COUNT = /(?<![\w$])expect\s*\.\s*assertions\s*\(/g;
const FAIL_CALL = /(?<![\w$.])(?:[\w$]+\s*\.\s*)?fail\s*\(/g;
// Callbacks for something that may not happen before the test ends.
const DEFERS = /(?:\.\s*(?:on|once|addListener|addEventListener|subscribe)|\bsetTimeout|\bsetInterval)$/;
const DECLARATION = /\b(const|let|var)\s+(?:([\w$]+)|[[{])/g;

// ---- numbers and keys ------------------------------------------------------

/** The value of an expression of number literals, `+ - * /` and parentheses, or null. */
function numeric(text) {
  const tokens = text.match(/0[xob][\da-f_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[+-]?\d+)?|[^\s]/gi) ?? [];
  let i = 0;
  const unary = () => {
    const token = tokens[i++];
    if (token === "-") return -unary();
    if (token === "+") return unary();
    if (token === "(") { const value = sum(); return tokens[i++] === ")" ? value : NaN; }
    return /^[\d.]/.test(token ?? "") ? Number(token.replaceAll("_", "")) : NaN;
  };
  const product = () => {
    let value = unary();
    while (tokens[i] === "*" || tokens[i] === "/") value = tokens[i++] === "*" ? value * unary() : value / unary();
    return value;
  };
  const sum = () => {
    let value = product();
    while (tokens[i] === "+" || tokens[i] === "-") value = tokens[i++] === "+" ? value + product() : value - product();
    return value;
  };
  if (!/^[\s\d.(+-]/.test(text)) return null;
  const value = sum();
  return i === tokens.length && Number.isFinite(value) ? value : null;
}

/** The span without surrounding space, parentheses, `await`, `as <type>` and `!`. */
function bare(code, { start, end }) {
  for (;;) {
    start = skipSpace(code, start);
    end = skipSpaceBack(code, end - 1) + 1;
    if (start >= end) return { start, end: start };
    const cast = topLevel(code, start, end, /(?<=[\s)\]}])(?:as|satisfies)\s/y).at(-1);
    const wait = matchAt(/await\b/y, code, start);
    // In `a as number > 0` the cast is only a part.
    if (cast && cast.start > start && typeEnd(code, cast.end) >= end) end = cast.start;
    else if (wait) start += wait[0].length;
    else if (code[end - 1] === "!") end--;
    else if (code[start] === "(" && findMatchingClose(code, start) === end - 1) { start++; end--; }
    else return { start, end };
  }
}

/** The spans of a literal that hold text: all of a string, and what is not code in the `${...}` of a template. */
function literalText(code, { start, end }) {
  if (code[start] !== "`") return [{ start, end }];
  const spans = [];
  let from = start;
  for (let i = start + 1; i < end; i++) {
    if (!code.startsWith("${", i)) continue;
    spans.push({ start: from, end: i + 2 });
    from = i = findMatchingClose(code, i + 1);
  }
  return [...spans, { start: from, end }];
}

/**
 * An expression as a comparable key: `a?.b!.c` and `a.b.c` name the same thing. The text of literals stays as spelled.
 * `context.names` keeps the identifiers of each key for `rewritten`: the key itself no longer tells them from text.
 */
function keyOf({ code, source, verbatim, names }, span) {
  const { start, end } = bare(code, span);
  const plain = (from, to) => source.slice(from, to).replace(/\s+/g, "").replace(/\?\./g, ".").replace(/!(?=[.)\]])/g, "");
  let key = "", from = start;
  for (const literal of verbatim) {
    // One that began earlier is the text of a template around this expression.
    if (literal.start < from || literal.end > end) continue;
    key += plain(from, literal.start) + source.slice(literal.start, literal.end);
    from = literal.end;
  }
  key += plain(from, end);
  const found = code.slice(start, end).match(/(?<![\w$]|(?<!\.\.)\.\s*)(?!\$\{)[A-Za-z_$][\w$]*/g) ?? [];
  names.set(key, new Set([...(names.get(key) ?? []), ...found]));
  return key;
}

/** Whether `from..to` declares or assigns a variable of `key` (of `keyOf`, or a name), a property of it, or (`contents`) what it holds. */
function rewritten({ code, names }, key, from, to, contents = false) {
  const between = code.slice(from, to);
  return [...(names.get(key) ?? [key])].some(name => {
    const path = `(?<![\\w$.])${escapeRe(name)}(?:\\s*!?\\.\\s*[\\w$]+|\\[[^\\]]*\\])*`;
    // `name={...}` and `name="..."` are JSX attributes.
    return new RegExp(`${path}\\s*(?:(?:[-+*/%]|\\*\\*|&&|\\|\\||\\?\\?)?=(?![=>{"'])|\\+\\+|--)|(?:\\+\\+|--)\\s*${path}`).test(between)
      || new RegExp(`\\b(?:const|let|var)\\s+${escapeRe(name)}(?![\\w$])`).test(between)
      || (contents && new RegExp(`${path}\\s*\\.\\s*(?:push|unshift|splice|add|set|append)\\s*\\(`).test(between));
  });
}

// ---- source ----------------------------------------------------------------

/** What both rules ask about a source: its control flow, its assertions and what they prove. */
function analyze(masked) {
  const assertions = [...masked.codeOnly.matchAll(ASSERTION)]
    .map(({ index: pos, 0: name }) => ({ pos, open: callOpen(masked.codeOnly, pos + name.length), name }))
    .filter(({ open }) => masked.codeOnly[open] === "(");
  if (!assertions.length) return null;
  const flow = readFlow(masked);
  const { code, blockOf, unconditional, exitsBetween } = flow;
  const verbatim = [...masked.literals.flatMap(literal => literalText(code, literal)), ...masked.regexes].sort((a, b) => a.start - b.start);
  const context = { ...flow, source: masked.noComments, literals: masked.literals, verbatim, names: new Map(), assertions, inspected: new Map() };
  const fails = [...code.matchAll(FAIL_CALL)].map(match => match.index);

  /** Whether an assertion of the block around `pos` stands in `span`. */
  context.asserts = (pos, { start, end }) => assertions.some(assertion => (
    assertion.pos >= start && assertion.pos < end && blockOf(assertion.pos) === blockOf(pos)));
  /** Whether `span` always throws, or calls `fail()`. */
  context.throws = span => [...flow.exits.filter(({ word }) => word === "throw").map(({ pos }) => pos), ...fails]
    .some(pos => flow.holds(span, pos) && unconditional(pos, span) && blockOf(pos) === blockOf(span.start));
  /** Whether `pos` comes before `target`, in its block, and runs whenever `target` does. */
  context.precedes = (pos, target) => pos < target && blockOf(pos) === blockOf(target) && unconditional(pos, at(target));

  const counted = new Set([...code.matchAll(EXPECTED_COUNT)].filter(({ 0: text, index: pos }) => {
    const count = parseCallArgs(code, pos + text.length - 1)?.args[0];
    const block = blockOf(pos);
    return count && inspect(context, count, pos, "counts").least > 0 && unconditional(pos, block)
      && !exitsBetween(block.start, pos).length;
  }).map(({ index }) => blockOf(index)));
  context.statesCount = pos => counted.has(blockOf(pos));
  /** What may prove something: the assertions and the `if`s that throw. */
  context.guards = [...assertions, ...flow.ifs.filter(({ body, chained }) => !chained && context.throws(body))];
  return context;
}

// ---- collections and counts ------------------------------------------------

/** `items` of `items.length`, `items.size` or a locator's `items.count()`. */
function countedCollection(code, span) {
  const { start, end } = bare(code, span);
  const suffix = code.slice(start, end).match(/\??\.\s*(?:length|size|count\s*\(\s*\))$/);
  return suffix && suffix.index > 0 ? { start, end: start + suffix.index } : null;
}

/** The scope of the declaration at `index`: a loop for one in its header. */
function declarationScope({ code, loops }, index) {
  const loop = loops.find(({ header }) => index >= header.start && index < header.end);
  return loop ? { start: loop.pos, end: loop.body.end } : enclosingScope(code, index);
}

/** The initializer of the `const` (or any `kinds`) that `name` refers to at `pos`, or null when it is anything else. */
function initializerOf(context, name, pos, kinds = /^const$/) {
  const { code, functions, holds } = context;
  const word = new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`);
  let nearest = null;
  for (const match of code.matchAll(DECLARATION)) {
    const nameEnd = match.index + match[0].length;
    const pattern = match[2] === undefined ? code.slice(nameEnd - 1, findMatchingClose(code, nameEnd - 1)) : null;
    if (pattern === null ? match[2] !== name : !word.test(pattern)) continue;
    // Code of a function may run after a declaration below it.
    if (match.index >= pos && !functions.some(fn => holds(fn, pos) && !holds(fn, match.index))) continue;
    const scope = declarationScope(context, match.index);
    if (pos < scope.start || pos >= scope.end || (nearest && nearest.scope.start > scope.start)) continue;
    nearest = { scope, nameEnd, resolvable: kinds.test(match[1]) && pattern === null };
  }
  if (!nearest?.resolvable) return null;
  const { scope, nameEnd } = nearest;
  // A parameter of a function in between shadows it.
  if (functions.some(fn => holds(fn, pos) && fn.start > scope.start && word.test(code.slice(fn.params.start, fn.params.end)))) return null;
  const colon = skipSpace(code, nameEnd);
  const assign = matchAt(/\s*=(?![=>])/y, code, code[colon] === ":" ? typeEnd(code, colon + 1) : nameEnd);
  if (!assign) return null;
  const start = assign.index + assign[0].length;
  return { start, end: expressionEnd(code, start, { comma: true }) };
}

/** How many characters a string or template literal has at least: text in `${...}` may be empty. */
function literalLength({ code, source }, { start, end }) {
  let length = 0;
  for (let i = start + 1; i < end - 1; i++) {
    if (code[start] === "`" && code.startsWith("${", i)) { i = findMatchingClose(code, i + 1); continue; }
    if (source[i] === "\\") i++;
    length++;
  }
  return length;
}

const nothingKnown = () => ({
  least: 0, exact: null, natural: false, object: false, collections: new Map(), counts: new Map(), copied: new Set(),
});

/**
 * What is known about `span`, a collection or a count (`kind`): how many items it holds at `least`, its `exact` number
 * if known, and the `collections` and `counts` that tell its number once a test has checked one of them, each with the
 * most that a check of it can prove (two items may become one in a Set). `copied` are the keys that a `const` in `span`
 * was made from, `natural` tells a count that is never negative, and `object` an object literal.
 */
function inspect(context, span, pos, kind, known = nothingKnown(), cap = Infinity, depth = 0) {
  const { code, literals } = context;
  const { start, end } = bare(code, span);
  if (start >= end || depth > 8) return known;
  const again = (next, as = kind, most = cap) => inspect(context, next, pos, as, known, Math.min(cap, most), depth + 1);
  const holdsItems = (least, exact = true) => {
    known.least = Math.max(known.least, Math.min(cap, least));
    if (exact && (least <= cap || least === 0)) known.exact = least;
    return known;
  };
  const expression = code.slice(start, end);

  const number = numeric(expression);
  if (number !== null) return holdsItems(number);
  const counted = countedCollection(code, { start, end });
  if (counted) {
    known.natural = true;
    return again(counted, "collections");
  }
  known[kind].set(keyOf(context, { start, end }), cap);

  if (/[[{]/.test(code[start]) && findMatchingClose(code, start) === end - 1) {
    const entries = parseCallArgs(code, start)?.args ?? [];
    const spreads = entries.map(arg => skipSpace(code, arg.start)).map((open, i) => (code.startsWith("...", open) ? { start: open + 3, end: entries[i].end } : null)).filter(Boolean);
    for (const spread of spreads) again(spread);
    if (spreads.length) known.exact = null;
    if (code[start] === "{") known.object = true;
    return holdsItems(entries.length - spreads.length, !spreads.length);
  }
  const literal = literals.find(candidate => candidate.start === start && candidate.end === end);
  if (literal) return holdsItems(literalLength(context, literal), !expression.includes("${"));
  if (/^[\w$]+$/.test(expression)) {
    const initializer = initializerOf(context, expression, pos);
    if (!initializer) return known;
    // `[...a, ...a]` asks for `a` twice, and so does each `a` in turn.
    const question = [initializer.start, pos, kind, cap, depth].join();
    if (!context.inspected.has(question)) context.inspected.set(question, inspect(context, initializer, pos, kind, nothingKnown(), cap, depth + 1));
    const source = context.inspected.get(question);
    for (const each of ["collections", "counts"]) {
      for (const [key, most] of source[each]) {
        // A copy does not follow what it was made from.
        if (known[each].has(key) || rewritten(context, key, initializer.end, pos, true)) continue;
        known[each].set(key, most);
        known.copied.add(key);
      }
    }
    known.least = Math.max(known.least, source.least);
    // `const seen = []` may be filled later.
    known.exact = rewritten(context, expression, initializer.end, code.length, true) ? null : source.exact;
    known.natural ||= source.natural;
    known.object ||= source.object;
    return known;
  }

  if (code[end - 1] !== ")") return known;
  const open = matchingOpen(code, end - 1);
  const callee = code.slice(start, calleeEnd(code, open));
  const args = parseCallArgs(code, open)?.args ?? [];
  const view = callee.match(/^Object\s*\.\s*(?:entries|keys|values)$/);
  if (view && args.length) {
    addObjectViews(context, known, keyOf(context, args[0]), cap);
    return again(args[0]);
  }
  const copy = callee.match(/^(?:(?:new\s+)?(Set|Map)|Array\s*\.\s*from)$/);
  if (copy && !args.length) return copy[1] ? holdsItems(0) : known;
  if (copy) {
    const first = bare(code, args[0]);
    if (code[first.start] !== "{") return again(first, kind, copy[1] ? 1 : cap);
    // Array.from({ length: n })
    const length = matchAt(/\{\s*length\s*:/y, code, first.start);
    return length ? again({ start: first.start + length[0].length, end: first.end - 1 }, "counts") : known;
  }
  // Calls that keep the number of items.
  const same = callee.match(/\??\.\s*(entries|keys|values|map|sort|toSorted|reverse|toReversed|slice|all)$/);
  if (same && same.index > 0 && !(same[1] === "slice" && args.length)) return again({ start, end: start + same.index });
  return known;
}

function addObjectViews({ names }, known, object, cap = Infinity) {
  for (const name of ["entries", "keys", "values"]) {
    const view = `Object.${name}(${object})`;
    names.set(view, names.get(object));
    known.collections.set(view, cap);
  }
}

// ---- what a check proves ---------------------------------------------------

const FLIPPED = { ">": "<", ">=": "<=", "<": ">", "<=": ">=" };
const NEGATED = { ">": "<=", ">=": "<", "<": ">=", "<=": ">", "==": "!=", "!=": "==" };
const COMPARISON = /[=!]==?|<=|>=|<|(?<!=)>/y;
// Methods whose result holds no more than their array does; each item of `flatMap` may become several.
const DERIVED = "filter|map|flatMap|slice|sort|toSorted|reverse|toReversed|entries|keys|values";
const EQUALS = /^(?:toBe|toEqual|toStrictEqual)$/;

/** `items`, and the method, of `items.<method>(...)` when `methods` (a pattern) matches the method, else null. */
function methodReceiver(code, span, methods) {
  const { start, end } = bare(code, span);
  if (code[end - 1] !== ")") return null;
  const open = matchingOpen(code, end - 1);
  const method = code.slice(start, calleeEnd(code, open)).match(new RegExp(`\\??\\.\\s*(${methods})$`));
  return method && method.index > 0 ? { start, end: start + method.index, method: method[1], open } : null;
}

/** The matcher of an `expect(...)` at `open`: `{ actual, name, not, wanted }`. */
function matcherOf(code, open) {
  const call = parseCallArgs(code, open);
  const matcher = call?.args.length ? matchAt(/(?:\s*\.\s*\w+)+/y, code, call.end + 1) : null;
  const wanted = matcher && callOpen(code, call.end + 1 + matcher[0].length);
  if (code[wanted] !== "(") return null;
  const words = matcher[0].match(/\w+/g);
  if (words.includes("rejects")) return null;
  return { actual: call.args[0], name: words.at(-1), not: words.includes("not"), wanted: parseCallArgs(code, wanted)?.args[0] ?? null };
}

/**
 * How many items of `known` a guard (an assertion, or an `if` that throws) proves, when it always runs with `from` and
 * nothing between `from` and `to` changes the checked variable.
 */
function provenBy(context, guard, known, from, to, contents, depth = 0) {
  const { code } = context;
  const seen = new Set();
  const capOf = (kind, span) => {
    const key = keyOf(context, span);
    if (!known[kind].has(key)) return 0;
    seen.add(key);
    return known[kind].get(key);
  };
  /** The most a check of `span` can prove, 0 when it says nothing about `known`. */
  const collectionCap = span => {
    for (let next = span, most = Infinity; next; next = methodReceiver(code, next, DERIVED)) {
      if (next.method === "flatMap") most = 1;
      const cap = capOf("collections", next);
      if (cap) return Math.min(most, cap);
    }
    return 0;
  };
  const countCap = span => {
    const counted = countedCollection(code, span);
    return counted ? collectionCap(counted) : capOf("counts", span);
  };
  const valueOf = (span, kind) => {
    const value = inspect(context, span, guard.pos, kind);
    return { ...value, least: Math.max(value.least, depth < 3 ? provenBefore(context, value, guard.pos, depth + 1) : 0) };
  };
  const equals = (span, kind, not) => {
    const { exact, least } = valueOf(span, kind);
    return not ? (exact === 0 ? 1 : 0) : least;
  };
  const compares = (op, span) => {
    const { exact, least, natural } = valueOf(span, "counts");
    // More than an unknown number may still be negative.
    if (op === ">") return exact !== null ? Math.floor(exact) + 1 : least > 0 || natural ? least + 1 : 0;
    if (op === ">=" || op === "==") return least;
    return op === "!=" && exact === 0 ? 1 : 0;
  };

  /** What a condition proves when it is `truth`. */
  const condition = (span, truth) => {
    const part = bare(code, span);
    if (topLevel(code, part.start, part.end, /\?(?!\.)/y).length) return 0;
    for (const [separator, every] of [[/\|\|/y, truth], [/&&/y, !truth]]) {
      const parts = splitTop(code, part.start, part.end, separator);
      if (parts.length > 1) return (every ? Math.min : Math.max)(...parts.map(each => condition(each, truth)));
    }
    const compared = topLevel(code, part.start, part.end, COMPARISON)[0];
    if (!compared) {
      if (code[part.start] === "!") return condition({ start: part.start + 1, end: part.end }, !truth);
      const searched = methodReceiver(code, part, truth ? "some|includes" : "every");
      if (searched) return Math.min(1, collectionCap(searched));
      return truth ? Math.min(1, countCap(part)) : 0;
    }
    const op = compared.text.replace(/={2,}$/, text => (compared.text[0] === "!" ? "=" : text.slice(0, 2)));
    const left = { start: part.start, end: compared.start }, right = { start: compared.end, end: part.end };
    const prove = (cap, operator, value) => (cap ? Math.min(cap, compares(truth ? operator : NEGATED[operator], value)) : 0);
    return prove(countCap(left), op, right) || prove(countCap(right), FLIPPED[op] ?? op, left);
  };

  const expected = ({ actual, name, not, wanted }) => {
    const count = countCap(actual);
    if (count) {
      if (name === (not ? "toBeFalsy" : "toBeTruthy")) return Math.min(1, count);
      if (!wanted) return 0;
      if (EQUALS.test(name)) return Math.min(count, equals(wanted, "counts", not));
      if (!not && name === "toBeGreaterThan") return Math.min(count, compares(">", wanted));
      return !not && name === "toBeGreaterThanOrEqual" ? Math.min(count, compares(">=", wanted)) : 0;
    }
    // `expect(items.length > 0).toBe(true)`
    const truth = name === "toBeTruthy" ? "true" : name === "toBeFalsy" ? "false" : wanted && EQUALS.test(name) ? keyOf(context, wanted) : "";
    if (/^(?:true|false)$/.test(truth)) return not ? 0 : condition(actual, truth === "true");
    const cap = wanted ? collectionCap(actual) : 0;
    if (!cap) return 0;
    if (/^(?:toHaveLength|toHaveCount)$/.test(name)) return Math.min(cap, equals(wanted, "counts", not));
    const containing = code.slice(wanted.start, wanted.end).match(/^\s*expect\s*\.\s*arrayContaining\s*\(/);
    if (containing && !not && EQUALS.test(name)) {
      const contained = parseCallArgs(code, wanted.start + containing[0].length - 1)?.args[0];
      return contained ? Math.min(1, equals(contained, "collections", false)) : 0;
    }
    // `{ length: 0 }` matches an empty array; only what runs over the keys of an object learns from one.
    if (name === "toMatchObject" && valueOf(wanted, "collections").object && !known.collections.has(`Object.keys(${keyOf(context, actual)})`)) return 0;
    if (/^(?:toEqual|toStrictEqual)$/.test(name) || (!not && name === "toMatchObject")) return Math.min(cap, equals(wanted, "collections", not));
    // Every string contains "".
    return !not && /^(?:toContain|toContainEqual)$/.test(name) && !/^(["'`])\1$/.test(keyOf(context, wanted)) ? 1 : 0;
  };

  const asserted = ({ open, name }) => {
    const args = parseCallArgs(code, open)?.args ?? [];
    const method = name.match(/\w+$/)[0];
    if (!args.length) return 0;
    if (/^(?:assert|ok)$/.test(method)) return condition(args[0], true);
    const equality = method.match(/^(not)?(deep)?(?:strict)?equal$/i);
    if (!equality || args.length < 2) return 0;
    const not = Boolean(equality[1]);
    return Math.max(...[[args[0], args[1]], [args[1], args[0]]].map(([actual, wanted]) => {
      const count = countCap(actual);
      if (count) return Math.min(count, equals(wanted, "counts", not));
      const cap = /deep/i.test(method) ? collectionCap(actual) : 0;
      return cap ? Math.min(cap, equals(wanted, "collections", not)) : 0;
    }));
  };

  const matcher = guard.name?.startsWith("expect") ? matcherOf(code, guard.open) : null;
  const least = guard.condition ? condition(guard.condition, false) : matcher ? expected(matcher) : guard.name.startsWith("expect") ? 0 : asserted(guard);
  return least > 0 && ![...seen].some(key => rewritten(context, key, from, to, contents)) ? least : 0;
}

const guardEnd = ({ code }, guard) => guard.condition?.end ?? findMatchingClose(code, guard.open);

/** How many items of `known` the checks before `pos` prove. */
function provenBefore(context, known, pos, depth = 0) {
  return Math.max(0, ...context.guards.filter(guard => context.precedes(guard.pos, pos))
    .map(guard => provenBy(context, guard, known, guardEnd(context, guard), pos, false, depth)));
}

/** What the loop body fills or counts, which holds something only if the body ran. */
function collectors(context, { pos, body }) {
  const { code } = context;
  const known = { collections: new Map(), counts: new Map() };
  const inside = code.slice(body.start, body.end);
  for (const [kind, re, empty] of [
    ["collections", /(?<![\w$.])([\w$]+)\s*\.\s*(?:push|unshift|add|set)\s*\(/g, /^(?:\[\s*\]|new\s+(?:Set|Map)\s*(?:<.*>)?\s*(?:\(\s*\))?)$/s],
    ["counts", /(?<![\w$.])([\w$]+)\s*(?:\+\+|\+=)/g, /^0$/],
  ]) {
    for (const [, name] of inside.matchAll(re)) {
      const initial = initializerOf(context, name, pos, /^(?:const|let|var)$/);
      if (initial && empty.test(code.slice(initial.start, initial.end).trim()) && !rewritten(context, name, initial.end, pos, true)) known[kind].set(name, 1);
    }
  }
  return known;
}

/** Whether a check after the loop, in its scope and always reached from it, proves at least `need` items of `known`. */
function provenAfter(context, loop, known, need) {
  const { code, blockOf, unconditional, functions, braces, holds } = context;
  const end = loop.body.end;
  return context.guards.some(guard => guard.pos >= end && blockOf(guard.pos) === blockOf(loop.pos)
    && ![...functions, ...braces].some(span => holds(span, loop.pos) && !holds(span, guard.pos))
    && unconditional(guard.pos, at(loop.pos))
    && !context.exitsBetween(end, guard.pos).length
    && provenBy(context, guard, known, end, guard.pos, true) >= need);
}

// ---- conditional-assert ----------------------------------------------------

/** The `{ value }` of a literal the source spells out, or null. */
function literalOf({ code, source, literals }, span) {
  const { start, end } = bare(code, span);
  const words = { true: true, false: false, null: null, undefined };
  const word = source.slice(start, end);
  if (Object.hasOwn(words, word)) return { value: words[word] };
  const number = numeric(code.slice(start, end));
  if (number !== null) return { value: number };
  const quoted = literals.some(literal => literal.start === start && literal.end === end);
  // An escape may spell the same string in another way.
  return quoted && !/\$\{|\\/.test(word) ? { value: word.slice(1, -1) } : null;
}

/** One side of an equality: its key, and its value when it is a literal. */
const operand = (context, span) => ({ key: keyOf(context, span), literal: literalOf(context, span) });

/**
 * What holds when a condition is `truth`, as `{ key, is, to, loose }` (`is`: truthy, falsy, or equal or unequal `to` an
 * operand, `loose` with `==`); null if unclear.
 */
function factsOf(context, span, truth) {
  const { code } = context;
  const part = bare(code, span);
  if (topLevel(code, part.start, part.end, /\?(?!\.)/y).length) return null;
  const any = splitTop(code, part.start, part.end, truth ? /\|\||\?\?/y : /&&|\?\?/y);
  if (any.length > 1) return null;
  const all = splitTop(code, part.start, part.end, truth ? /&&/y : /\|\|/y);
  if (all.length > 1) {
    const facts = all.map(each => factsOf(context, each, truth));
    return facts.includes(null) ? null : facts.flat();
  }
  const equality = topLevel(code, part.start, part.end, /[=!]==?/y)[0];
  if (equality) {
    let sides = [{ start: part.start, end: equality.start }, { start: equality.end, end: part.end }].map(side => operand(context, side));
    if (sides[0].literal) sides = sides.reverse();
    return [equalFact(sides[0].key, sides[1], (equality.text[0] === "=") === truth, equality.text.length === 2)];
  }
  if (code[part.start] === "!") return factsOf(context, { start: part.start + 1, end: part.end }, !truth);
  return [{ key: keyOf(context, part), is: truth ? "truthy" : "falsy", span: part }];
}

const equalFact = (key, to, equal, loose = false) => ({ key, is: equal ? "equal" : "unequal", to, loose });

/** What an assertion, or an `if` that throws, proves about the values it checks. */
function provenFacts(context, guard) {
  const { code } = context;
  if (guard.condition) return factsOf(context, guard.condition, false) ?? [];
  if (!guard.name.startsWith("expect")) {
    const args = parseCallArgs(code, guard.open)?.args ?? [];
    const method = guard.name.match(/\w+$/)[0];
    if (/^(?:assert|ok)$/.test(method) && args.length) return factsOf(context, args[0], true) ?? [];
    const equality = method.match(/^(not)?(?:deep)?(?:strict)?equal$/i);
    return equality && args.length > 1 ? equated(context, args[0], args[1], !equality[1]) : [];
  }
  const matcher = matcherOf(code, guard.open);
  if (!matcher) return [];
  const { actual, name, not, wanted } = matcher;
  const key = keyOf(context, actual);
  if (wanted && EQUALS.test(name)) return equated(context, actual, wanted, !not);
  if (name === "toBeTruthy" || name === "toBeFalsy") return factsOf(context, actual, (name === "toBeTruthy") !== not) ?? [];
  if (name === "toBeNull") return [equalFact(key, { key: "null", literal: { value: null } }, !not)];
  if (name === "toBeUndefined" || name === "toBeDefined") return [equalFact(key, { key: "undefined", literal: { value: undefined } }, (name === "toBeUndefined") !== not)];
  if (name === "toBeInstanceOf" && wanted && !not) return [{ key, is: "truthy" }, { key: `${key}instanceof${keyOf(context, wanted)}`, is: "truthy" }];
  return /^(?:toBeInTheDocument|toBeVisible|toBeAttached)$/.test(name) && !not ? [{ key, is: "truthy" }] : [];
}

function equated(context, actual, wanted, equal) {
  const to = operand(context, wanted);
  const fact = equalFact(keyOf(context, actual), to, equal);
  return equal && typeof to.literal?.value === "boolean" ? [fact, ...(factsOf(context, actual, to.literal.value) ?? [])] : [fact];
}

// One value of each kind that a check may tell apart.
const SAMPLES = [undefined, null, false, true, 0, "", Symbol("any other value")];

/** Whether `sample` may be the value that a fact (about a literal, if about equality) describes. */
function admits({ is, to, loose }, sample) {
  if (!to) return Boolean(sample) === (is === "truthy");
  return (loose ? sample == to.literal.value : sample === to.literal.value) === (is === "equal");
}

/** Whether `need` holds for every value for which `fact` does. */
function entails(fact, need) {
  if (fact.key !== need.key) return false;
  // A DOM query finds an element or null, so `if (el)` after `expect(el).not.toBeNull()` only narrows the type.
  if (need.is === "truthy" && fact.is === "unequal" && fact.to.literal?.value === null) return true;
  // `===` implies `==`, and `!=` implies `!==`.
  if (fact.is === need.is && fact.to?.key === need.to?.key && (fact.loose === need.loose || fact.loose === (fact.is === "unequal"))) return true;
  const operands = [fact.to, need.to].filter(Boolean);
  if (operands.some(({ literal }) => !literal)) return false;
  return [...SAMPLES, ...operands.map(({ literal }) => literal.value)].every(sample => !admits(fact, sample) || admits(need, sample));
}

/** Whether the checks before the `if` at `pos` prove its `condition`, so that it only narrows a type. */
function isSettled(context, pos, condition) {
  const { code } = context;
  return splitTop(code, condition.start, condition.end, /&&/y).every(part => {
    const needs = factsOf(context, part, true);
    const before = context.guards.filter(guard => context.precedes(guard.pos, pos));
    if (needs?.every(need => before.some(guard => provenFacts(context, guard).some(fact => entails(fact, need))
      && ![need.key, ...(need.to ? [need.to.key] : [])].some(key => rewritten(context, key, guardEnd(context, guard), pos))))) return true;
    // `items.length`, `items.length > 1`
    const compared = topLevel(code, part.start, part.end, COMPARISON)[0];
    const counted = { start: part.start, end: compared?.start ?? part.end };
    if (!countedCollection(code, counted) || (compared && !/^>=?$/.test(compared.text))) return false;
    const bound = compared ? numeric(code.slice(compared.end, part.end)) : 0;
    const need = compared?.text === ">=" ? bound : Math.floor(bound ?? 0) + 1;
    return bound !== null && provenBefore(context, inspect(context, counted, pos, "counts"), pos) >= need;
  });
}

/**
 * The chain that starts at `head`: `all` its branches, and the `branches` up to its `else` or one that is certain to be
 * taken. Without either of these it is not `complete`.
 */
function chainOf(context, head) {
  const all = [];
  let taken = null;
  for (let next = head; ;) {
    all.push({ pos: next.pos, condition: next.condition, span: next.body });
    if (!taken && isSettled(context, next.pos, next.condition)) taken = [...all];
    if (!next.otherwise) return { all, branches: taken ?? all, complete: taken !== null, end: next.body.end };
    const inner = context.ifs.find(({ pos }) => pos === next.otherwise.start);
    if (!inner) {
      all.push({ pos: next.pos, condition: next.condition, span: next.otherwise });
      return { all, branches: taken ?? all, complete: true, end: next.otherwise.end };
    }
    next = inner;
  }
}

export function conditionalAssertFindings(text, masked = maskJs(text)) {
  const context = analyze(masked);
  if (!context) return [];
  const { code, ifs, loops, functions, holds, blockOf, functionOf, shortCircuited, unconditional } = context;

  const deferred = pos => functions.some(fn => holds(fn, pos) && fn.call !== null && !fn.runs && DEFERS.test(code.slice(0, calleeEnd(code, fn.call)).slice(-40)));
  /** Whether the branch asserts unless an inner `if` or loop, which is judged on its own, skips it. */
  const asserts = ({ span }) => context.assertions.some(({ pos }) => holds(span, pos) && blockOf(pos) === blockOf(span.start) && !deferred(pos)
    && !shortCircuited(pos, span) && reached(span.start, pos));
  /** Whether every exit in `from..pos` comes with an assertion of its own. */
  const reached = (from, pos) => context.exitsBetween(from, pos).every(exit => [...chains.values()].some(({ branches }) => (
    branches.some(branch => branch.pos >= from && holds(branch.span, exit.pos) && asserts(branch)))));
  const leaves = ({ pos, span }) => context.exits.some(exit => exit.word !== "break" && holds(span, exit.pos)
    && functionOf(exit.pos) === functionOf(pos) && unconditional(exit.pos, span));
  const chains = new Map(ifs.filter(({ chained }) => !chained).map(head => [head, chainOf(context, head)]));
  const isComplete = ({ branches, complete }) => complete && branches.every(branch => asserts(branch) || context.throws(branch.span));

  // The loops that always run, which an assertion may stand in.
  const running = new Set();
  for (const loop of assertingLoops(context)) if (alwaysRuns(context, loop)) running.add(loop.body.start);
  const runs = ({ body }) => running.has(body.start ?? body);

  /** Whether the code after the chain, in its scope, always asserts. */
  const assertsAfter = ({ pos: head }, end) => {
    const scopes = [enclosingScope(code, head), ...functions, ...loops.map(({ body }) => body), ...ifs.flatMap(({ body, otherwise }) => [body, otherwise ?? body])];
    const limit = Math.min(...scopes.filter(span => holds(span, head)).map(span => span.end));
    const certain = pos => pos >= end && pos < limit && blockOf(pos) === blockOf(head) && unconditional(pos, at(head), runs) && reached(end, pos);
    return context.assertions.some(({ pos }) => certain(pos)) || [...chains].some(([{ pos }, chain]) => isComplete(chain) && certain(pos));
  };

  const found = [];
  for (const [head, chain] of chains) {
    const { all, branches, complete, end } = chain;
    if (!all.some(({ span }) => context.asserts(head.pos, span) && !context.throws(span))) continue;
    if (context.statesCount(head.pos) || isComplete(chain)) continue;
    // `if (a) { expect(...); return; } expect(...)`: what follows is the else branch.
    if (!complete && branches.every(branch => context.throws(branch.span) || asserts(branch) === leaves(branch)) && assertsAfter(head, end)) continue;
    const silent = branches.find(branch => !asserts(branch) && !context.throws(branch.span)) ?? branches.at(-1);
    const why = complete ? "assertion in only some branches" : "assertion behind an if without else";
    found.push({ line: lineAt(text, silent.pos), text: `${why}: ${collapseSnippet(text, silent.pos, silent.condition.end + 1)}` });
  }
  return found.sort((a, b) => a.line - b.line);
}

// ---- unguarded-loop-assert -------------------------------------------------

/** The start of the expression whose method is called at the `.` (or `?.`) at `dot`. */
function receiverStart({ code, literals }, dot) {
  let i = dot;
  for (;;) {
    let last = skipSpaceBack(code, i - 1);
    while (code[last] === "!") last--;
    if (/["'`]/.test(code[last] ?? "")) return literals.find(({ end }) => end === last + 1)?.start ?? last;
    if (code[last] === ">") {
      const angles = anglesStart(code, last);
      if (angles === null) return i;
      i = angles;
      continue;
    }
    if (/[)\]]/.test(code[last] ?? "")) {
      i = matchingOpen(code, last);
      if (/[\w$)\]!.>]/.test(code[i - 1] ?? "") && !/(?:=>|\b(?:await|return))$/.test(code.slice(Math.max(0, i - 8), i))) continue;
      return i;
    }
    if (!/[\w$]/.test(code[last] ?? "")) return i;
    while (last >= 0 && /[\w$]/.test(code[last])) last--;
    i = last + 1;
    const before = skipSpaceBack(code, last);
    if (code[before] !== ".") return i;
    i = code[before - 1] === "?" ? before - 1 : before;
  }
}

/** `items.length - 1` as the span of `items.length` and -1. */
function withoutOffset(code, span) {
  const { start, end } = bare(code, span);
  if (numeric(code.slice(start, end)) !== null) return { over: { start, end }, offset: 0 };
  const last = topLevel(code, start, end, /[+-]/y).at(-1);
  const value = last && last.start > start ? numeric(code.slice(last.end, end)) : null;
  if (value === null) return { over: { start, end }, offset: 0 };
  const inner = withoutOffset(code, { start, end: last.start });
  return { over: inner.over, offset: inner.offset + (last.text === "-" ? -value : value) };
}

/**
 * What a loop needs to run once, as `{ kind, over, need }`: `need` items of `over`, the collection of a `for...of` or
 * `for...in`, or the larger side of each comparison of an index loop as it starts; null for any other loop.
 */
function iterated(context, pos, header) {
  const { code } = context;
  const parts = splitTop(code, header.start, header.end, /;/y);
  if (parts.length === 1) {
    const of = topLevel(code, header.start, header.end, /(?<=[\s\]}])(?:of|in)(?![\w$])/y)[0];
    return of ? [{ kind: "collections", over: { start: of.end, end: header.end }, need: 1, keys: of.text === "in" }] : null;
  }
  const initials = new Map();
  for (const part of splitTop(code, parts[0].start, parts[0].end, /,/y)) {
    const assign = matchAt(/\s*(?:(?:let|const|var)\s+)?([\w$]+)\s*(?::\s*number\s*)?=/y, code, part.start);
    if (assign) initials.set(assign[1], { start: part.start + assign[0].length, end: part.end });
  }
  const step = code.slice(parts[2]?.start ?? header.end, header.end).match(/([\w$]+)\s*(?:\+\+|--|[-+*/]=)|(?:\+\+|--)\s*([\w$]+)/);
  const index = step?.[1] ?? step?.[2];
  // `let i = 0; for (; i < n; i++)`
  const declared = index && !initials.has(index) ? initializerOf(context, index, pos, /^(?:const|let|var)$/) : null;
  if (declared && !rewritten(context, index, declared.end, pos)) initials.set(index, declared);
  /** `len - 1` of `let i = 0, len = items.length` as the span of `items.length` and -1. */
  const atStart = ({ over, offset }, depth = 0) => {
    const initial = depth < initials.size ? initials.get(code.slice(over.start, over.end)) : null;
    if (!initial) return { over, offset };
    const inner = atStart(withoutOffset(code, initial), depth + 1);
    return { over: inner.over, offset: inner.offset + offset };
  };

  let indexed = false;
  const needs = splitTop(code, parts[1].start, parts[1].end, /&&/y).map(part => {
    const unprovable = { kind: "counts", over: part, need: Infinity };
    const compared = topLevel(code, part.start, part.end, /<=?|>=?|!==?/y)[0];
    if (!compared) return unprovable;
    const sides = [{ start: part.start, end: compared.start }, { start: compared.end, end: part.end }].map(side => withoutOffset(code, side));
    const [left, right] = sides.map(({ over }) => code.slice(over.start, over.end));
    if (!/^[\w$]+$/.test(left) && right !== index) return unprovable;
    indexed = true;
    // `i !== n` holds when one is larger; the index starts as the smaller one, unless it counts down.
    const down = compared.text[0] === ">" || (compared.text[0] === "!" && /--|-=/.test(step?.[0] ?? "") === (left === index));
    const [small, large] = (down ? sides.reverse() : sides).map(side => atStart(side));
    const { exact } = inspect(context, small.over, pos, "counts");
    if (exact === null) return unprovable;
    const gap = exact + small.offset - large.offset;
    const need = /^[<>]=$/.test(compared.text) ? Math.ceil(gap) : Math.floor(gap) + 1;
    // `i <= items.length` from 0 always runs; an unknown number may be anything.
    const value = inspect(context, large.over, pos, "counts");
    return { kind: "counts", over: large.over, need: value.natural || value.exact !== null ? need : Math.max(1, need) };
  });
  return indexed ? needs : null;
}

function assertingLoops(context) {
  const { code } = context;
  const found = [];
  for (const { pos, keyword, header, body } of context.loops) {
    if (keyword !== "for" || !context.asserts(pos, body)) continue;
    const needs = iterated(context, pos, header);
    if (needs) found.push({ pos, start: pos, needs, body, headEnd: header.end + 1 });
  }
  for (const match of code.matchAll(/\??\.\s*forEach\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const end = findMatchingClose(code, open) + 1;
    if (!context.asserts(match.index, { start: open, end })) continue;
    const callback = context.functions.find(({ call }) => call === open);
    const over = { start: receiverStart(context, match.index), end: match.index };
    found.push({
      pos: match.index,
      start: over.start,
      needs: [{ kind: "collections", over, need: 1 }],
      body: { start: callback?.body ?? open, end },
      headEnd: open + 1,
    });
  }
  return found.sort((a, b) => a.pos - b.pos);
}

/** Whether the loop runs at least once in every passing test. */
function alwaysRuns(context, loop) {
  return provenAfter(context, loop, collectors(context, loop), 1) || loop.needs.every(({ kind, over, need, keys }) => {
    const known = inspect(context, over, loop.pos, kind);
    if (keys) addObjectViews(context, known, keyOf(context, over));
    if (known.exact < 0) return known.exact >= need;
    if (Math.max(known.least, provenBefore(context, known, loop.pos)) >= need) return true;
    // What `const taken = [...rows]` was copied from may have grown since.
    const direct = each => new Map([...known[each]].filter(([key]) => !known.copied.has(key)));
    return provenAfter(context, loop, { collections: direct("collections"), counts: direct("counts") }, need);
  });
}

export function unguardedLoopAssertFindings(text, masked = maskJs(text)) {
  const context = analyze(masked);
  if (!context) return [];
  return assertingLoops(context)
    .filter(loop => !context.statesCount(loop.pos) && !alwaysRuns(context, loop))
    .map(loop => ({
      line: lineAt(text, loop.pos),
      text: `assertions in a loop that may never run: ${collapseSnippet(text, loop.start, loop.headEnd)}`,
    }));
}
