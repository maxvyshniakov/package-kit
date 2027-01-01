// Opt-in rules for assertions that a passing test may never have run:
//   unguarded-loop-assert  an assertion in a loop over a collection that may be empty
//   conditional-assert     an assertion behind an `if` without `else`
//
// Both judge one test block at a time: the innermost test or hook call, outside of tests the innermost function.
// A loop or `if` around whole tests only registers them, so it is not judged.

import {
  collapseSnippet,
  enclosingScope,
  escapeRe,
  findMatchingClose,
  lineAt,
  maskJs,
  parseCallArgs,
} from "./test-hygiene-lex.mjs";

export const CANNOT_FAIL_RULES = ["unguarded-loop-assert", "conditional-assert"];

export const CANNOT_FAIL_HINTS = {
  "unguarded-loop-assert": "Prove the collection is not empty before looping over it (e.g. expect(items.length).toBeGreaterThan(0) or assert.ok(items.length > 0)), or state the count with expect.assertions(n).",
  "conditional-assert": "Assert the condition itself (or throw when it does not hold) and drop the `if`, assert in an `else` too, or state the count with expect.assertions(n).",
};

// `assert.fail()` is a guard, like `throw`; `console.assert()` fails nothing.
const ASSERTION = /(?<![\w$])(?<!\b(?:console\s*\.|function)\s*)(?:expect(?:\s*\.\s*(?:soft|poll|element))?|assert(?:\s*\.\s*(?!fail\b)\w+)*)\s*(?:<[^()]*>\s*)?\(/g;
const EXPECTED_COUNT = /(?<![\w$])expect\s*\.\s*assertions\s*\(\s*(?!0?\s*\))/g;
const TEST_CALL = /(?<![\w$])(?:test|it|before|after|beforeEach|afterEach|beforeAll|afterAll)((?:\s*\.\s*\w+)*)\s*(?:<[^()]*>\s*)?(?=[(`])/g;
const NOT_A_TEST = /\.\s*(?:describe|step|extend|use)\b/;
const FUNCTION = /\bfunction\b\s*\*?\s*[\w$]*\s*(?:<[^()]*>\s*)?\(/g;
const ARROW = /\b(?:const|let|var)\s+[\w$]+\s*(?::[^=;]+)?=\s*(?:async\b\s*)?(?:<[^()]*>\s*)?(?:(\()|[\w$]+\s*=>)/g;
const DECLARATION = /\b(const|let|var)\s+(?:([\w$]+)|[[{])/g;
const NUMERIC = /^[\d_.\s+*/()-]*\d[\d_.\s+*/()-]*$/;
// Operators that leave an expression open at the end or the start of a line.
const OPEN_END = /(?:[=(,&|+\-*/?:<>.![{]|\b(?:await|typeof|new|in|of|as|void))$/;
const OPEN_START = /[.?:&|+\-*/=,<>)]/;

// ---- source structure ------------------------------------------------------

const skipSpace = (code, pos) => {
  while (pos < code.length && /\s/.test(code[pos])) pos++;
  return pos;
};

const skipSpaceBack = (code, pos) => {
  while (pos >= 0 && /\s/.test(code[pos])) pos--;
  return pos;
};

const matchAt = (re, code, pos) => { re.lastIndex = pos; return re.exec(code); };

/** The opening delimiter of the `)` or `]` at `close`. */
function matchingOpen(code, close) {
  const open = code[close] === ")" ? "(" : "[";
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (code[i] === code[close]) depth++;
    else if (code[i] === open && --depth === 0) return i;
  }
  return 0;
}

/** Offsets in `start..end` outside brackets where `re` (sticky) matches. */
function topLevel(code, start, end, re) {
  const found = [];
  for (let i = start; i < end; i++) {
    if (/[([{]/.test(code[i])) { i = findMatchingClose(code, i); continue; }
    const match = matchAt(re, code, i);
    if (!match) continue;
    found.push({ start: i, end: i + match[0].length, text: match[0] });
    i += match[0].length - 1;
  }
  return found;
}

function splitTop(code, start, end, re) {
  const parts = [];
  let from = start;
  for (const separator of topLevel(code, start, end, re)) {
    parts.push({ start: from, end: separator.start });
    from = separator.end;
  }
  return [...parts, { start: from, end }];
}

/** The end of the expression at `start`: a `;`, a closing bracket, or a line end that completes it. */
function expressionEnd(code, start) {
  for (let i = start; i < code.length; i++) {
    const ch = code[i];
    if (/[([{]/.test(ch)) i = findMatchingClose(code, i);
    else if (/[;)\]}]/.test(ch)) return i;
    else if (ch === "\n" && i > start) {
      const next = code[skipSpace(code, i)];
      const before = code.slice(start, i).trimEnd().slice(-12);
      if (before && next !== undefined && !OPEN_END.test(before) && !OPEN_START.test(next)) return i;
    }
  }
  return code.length;
}

/** The end of the statement at `start`, which may be a block or a braceless `if`/`for`/`while` of its own. */
function statementEnd(code, start) {
  if (code[start] === "{") return findMatchingClose(code, start) + 1;
  const control = matchAt(/(if|for|while)\b\s*(?:await\s*)?\(/y, code, start);
  if (!control) {
    const end = expressionEnd(code, start);
    return code[end] === ";" ? end + 1 : end;
  }
  const bodyStart = skipSpace(code, findMatchingClose(code, start + control[0].length - 1) + 1);
  const end = statementEnd(code, bodyStart);
  const otherwise = control[1] === "if" ? elseAt(code, end) : null;
  return otherwise === null ? end : statementEnd(code, skipSpace(code, otherwise + 4));
}

function elseAt(code, end) {
  const pos = skipSpace(code, end);
  return matchAt(/else\b/y, code, pos) ? pos : null;
}

function testBlocks({ codeOnly: code, literals }) {
  const blocks = [];
  for (const match of code.matchAll(TEST_CALL)) {
    if (NOT_A_TEST.test(match[1])) continue;
    let open = match.index + match[0].length;
    // it.each`table`(name, fn)
    if (code[open] === "`") open = skipSpace(code, literals.find(({ start }) => start === open)?.end ?? code.length);
    if (code[open] !== "(") continue;
    let end = findMatchingClose(code, open);
    // it.each(table)(name, fn), test.skipIf(condition)(name, fn)
    for (let next = skipSpace(code, end + 1); code[next] === "("; next = skipSpace(code, end + 1)) {
      open = next;
      end = findMatchingClose(code, open);
    }
    // Without a callback it is another function: /pattern/.test(value).
    if (/=>|\bfunction\b/.test(code.slice(open, end))) blocks.push({ start: open, end });
  }
  return blocks;
}

function functionBlocks(code) {
  const blocks = [];
  for (const match of code.matchAll(FUNCTION)) {
    const open = match.index + match[0].length - 1;
    const brace = code.indexOf("{", findMatchingClose(code, open));
    if (brace !== -1) blocks.push({ start: open, end: findMatchingClose(code, brace) });
  }
  for (const match of code.matchAll(ARROW)) {
    const end = match.index + match[0].length;
    let body = end;
    if (match[1]) {
      const close = findMatchingClose(code, end - 1);
      const arrow = matchAt(/\)\s*(?::[^=;]+)?=>/y, code, close);
      if (!arrow) continue;
      body = close + arrow[0].length;
    }
    body = skipSpace(code, body);
    blocks.push({ start: match.index, end: code[body] === "{" ? findMatchingClose(code, body) : expressionEnd(code, body) });
  }
  return blocks;
}

function ifStatements(code) {
  return [...code.matchAll(/(?<![\w$.])if\s*\(/g)].map(match => {
    const open = match.index + match[0].length - 1;
    const close = findMatchingClose(code, open);
    const bodyStart = skipSpace(code, close + 1);
    const bodyEnd = statementEnd(code, bodyStart);
    const otherwise = elseAt(code, bodyEnd);
    return {
      pos: match.index,
      condition: { start: open + 1, end: close },
      bodyStart,
      bodyEnd,
      otherwise: otherwise === null ? null : { start: otherwise, end: statementEnd(code, skipSpace(code, otherwise + 4)) },
    };
  });
}

/** What both rules ask about a source: its assertions, `if`s and the test block around a position. */
function analyze(masked) {
  const code = masked.codeOnly;
  const assertions = [...code.matchAll(ASSERTION)].map(match => ({ pos: match.index, open: match.index + match[0].length - 1, name: match[0] }));
  if (!assertions.length) return null;
  const tests = testBlocks(masked);
  const functions = functionBlocks(code);
  const file = { start: 0, end: code.length };
  const innermost = (blocks, pos) => blocks.reduce((best, block) => (
    pos > block.start && pos < block.end && (!best || block.start > best.start) ? block : best), null);
  const blockOf = pos => innermost(tests, pos) ?? innermost(functions, pos) ?? file;
  const expectedCounts = [...code.matchAll(EXPECTED_COUNT)].map(match => blockOf(match.index));
  return {
    code,
    source: masked.noComments,
    literals: masked.literals,
    assertions,
    ifs: ifStatements(code),
    blockOf,
    /** Whether an assertion of the block around `pos` stands in `start..end`. */
    asserts: (pos, start, end) => {
      const block = blockOf(pos);
      return assertions.some(assertion => assertion.pos >= start && assertion.pos < end && blockOf(assertion.pos) === block);
    },
    statesCount: pos => expectedCounts.includes(blockOf(pos)),
  };
}

// ---- conditional-assert ----------------------------------------------------

/** Whether the block body `start..end` leaves with `return`, `throw` or `continue` as its last statement. */
function leaves(code, start, end) {
  if (code[start] !== "{") return false;
  const last = topLevel(code, start + 1, end - 1, /(?<![\w$.])(?:return|throw|continue)\b/y).at(-1);
  return Boolean(last) && /^;?\s*$/.test(code.slice(expressionEnd(code, last.start), end - 1));
}

export function conditionalAssertFindings(text, masked = maskJs(text)) {
  const context = analyze(masked);
  if (!context) return [];
  const { code } = context;
  const found = [];
  for (const { pos, condition, bodyStart, bodyEnd, otherwise } of context.ifs) {
    if (otherwise || !context.asserts(pos, bodyStart, bodyEnd) || context.statesCount(pos)) continue;
    // `if (a) { expect(...); return; } expect(...)`: what follows is the else branch.
    if (leaves(code, bodyStart, bodyEnd) && context.asserts(pos, bodyEnd, enclosingScope(code, pos).end)) continue;
    found.push({ line: lineAt(text, pos), text: `assertion behind an if without else: ${collapseSnippet(text, pos, condition.end + 1)}` });
  }
  return found;
}

// ---- unguarded-loop-assert -------------------------------------------------

/** The span without surrounding space, parentheses, `await`, `as <type>` and `!`. */
function bare(code, { start, end }) {
  for (;;) {
    start = skipSpace(code, start);
    end = skipSpaceBack(code, end - 1) + 1;
    if (start >= end) return { start, end: start };
    const cast = topLevel(code, start, end, /(?<=[\s)\]])(?:as|satisfies)\s/y)[0];
    const wait = matchAt(/await\b/y, code, start);
    if (cast && cast.start > start) end = cast.start;
    else if (wait) start += wait[0].length;
    else if (code[end - 1] === "!") end--;
    else if (code[start] === "(" && findMatchingClose(code, start) === end - 1) { start++; end--; }
    else return { start, end };
  }
}

/** An expression as a comparable key: `a?.b!.c` and `a.b.c` name the same thing. */
function keyOf({ code, source }, span) {
  const { start, end } = bare(code, span);
  return source.slice(start, end).replace(/\s+/g, "").replace(/\?\./g, ".").replace(/!(?=[.)\]])/g, "");
}

/** `items` of `items.length`, `items.size` or a locator's `items.count()`. */
function countedCollection(code, span) {
  const { start, end } = bare(code, span);
  const suffix = code.slice(start, end).match(/\??\.\s*(?:length|size|count\s*\(\s*\))$/);
  return suffix && suffix.index > 0 ? { start, end: start + suffix.index } : null;
}

/** Whether a function around `pos`, inside the scope starting at `outer`, has a parameter called `name`. */
function isParameter(code, name, pos, outer) {
  const word = new RegExp(`(?<![\\w$.])${escapeRe(name)}(?![\\w$])`);
  for (let scope = enclosingScope(code, pos); scope.start > outer; scope = enclosingScope(code, scope.start)) {
    const head = code.slice(0, scope.start);
    const single = head.slice(-200).match(/([\w$]+)\s*=>\s*$/);
    if (single) {
      if (single[1] === name) return true;
      continue;
    }
    const close = head.slice(-200).match(/\)\s*(?::[^(){};=]+)?(?:=>)?\s*$/);
    if (!close) continue;
    const closeAt = head.length - close[0].length;
    const open = matchingOpen(code, closeAt);
    if (/\b(?:if|for|while|switch)\s*(?:await\s*)?$/.test(code.slice(Math.max(0, open - 20), open))) continue;
    if (word.test(code.slice(open, closeAt))) return true;
  }
  return false;
}

/** The initializer of the `const` that `name` refers to at `pos`, or null when it is anything else. */
function constInitializer(code, name, pos) {
  const word = new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`);
  let nearest = null;
  for (const match of code.matchAll(DECLARATION)) {
    const nameEnd = match.index + match[0].length;
    const pattern = match[2] === undefined ? code.slice(nameEnd - 1, findMatchingClose(code, nameEnd - 1)) : null;
    if (pattern === null ? match[2] !== name : !word.test(pattern)) continue;
    const scope = enclosingScope(code, match.index);
    if (pos < scope.start || pos > scope.end || (nearest && nearest.scope.start > scope.start)) continue;
    nearest = { scope, nameEnd, resolvable: match[1] === "const" && pattern === null };
  }
  if (!nearest?.resolvable || isParameter(code, name, pos, nearest.scope.start)) return null;
  const assign = matchAt(/\s*(?::[^;]*?)?=(?![=>])/y, code, nearest.nameEnd);
  if (!assign) return null;
  const start = nearest.nameEnd + assign[0].length;
  return { start, end: expressionEnd(code, start) };
}

const literalHasEntry = (code, open) => (
  parseCallArgs(code, open)?.args.some(({ start }) => !code.startsWith("...", skipSpace(code, start))) ?? false);

/**
 * What is known about `span`, a collection or a count (`kind`): whether it always holds something (`nonEmpty`), and
 * the `collections` and `counts` that prove it does once a test has checked one of them.
 */
function inspect(context, span, pos, kind, known = { nonEmpty: false, collections: new Set(), counts: new Set() }, depth = 0) {
  const { code, literals } = context;
  const { start, end } = bare(code, span);
  if (start >= end || depth > 8) return known;
  const again = (next, as = kind) => inspect(context, next, pos, as, known, depth + 1);
  const expression = code.slice(start, end);

  if (NUMERIC.test(expression)) {
    known.nonEmpty ||= !/^0+$/.test(expression);
    return known;
  }
  const counted = countedCollection(code, { start, end });
  if (counted) return again(counted, "collections");
  known[kind].add(keyOf(context, { start, end }));

  if (/[[{]/.test(code[start]) && findMatchingClose(code, start) === end - 1) {
    known.nonEmpty ||= literalHasEntry(code, start);
    for (const arg of parseCallArgs(code, start)?.args ?? []) {
      const spread = skipSpace(code, arg.start);
      if (code.startsWith("...", spread)) again({ start: spread + 3, end: arg.end });
    }
    return known;
  }
  if (literals.some(literal => literal.start === start && literal.end === end)) {
    known.nonEmpty ||= end - start > 2;
    return known;
  }
  if (/^[\w$]+$/.test(expression)) {
    const initializer = constInitializer(code, expression, pos);
    return initializer ? again(initializer) : known;
  }

  if (code[end - 1] !== ")") return known;
  const open = matchingOpen(code, end - 1);
  const callee = code.slice(start, open);
  const args = parseCallArgs(code, open)?.args ?? [];
  const view = callee.match(/^Object\s*\.\s*(?:entries|keys|values)\s*$/);
  if (view && args.length) {
    const object = keyOf(context, args[0]);
    for (const name of ["entries", "keys", "values"]) known.collections.add(`Object.${name}(${object})`);
    return again(args[0]);
  }
  if (/^(?:(?:new\s+)?(?:Set|Map)|Array\s*\.\s*from)\s*(?:<[^()]*>\s*)?$/.test(callee) && args.length) {
    const first = bare(code, args[0]);
    if (code[first.start] !== "{") return again(first);
    // Array.from({ length: n })
    const length = matchAt(/\{\s*length\s*:/y, code, first.start);
    return length ? again({ start: first.start + length[0].length, end: first.end - 1 }, "counts") : known;
  }
  // Calls that keep the number of items.
  const same = callee.match(/\??\.\s*(entries|keys|values|map|sort|toSorted|reverse|toReversed|slice|all)\s*(?:<[^()]*>\s*)?$/);
  if (same && same.index > 0 && !(same[1] === "slice" && args.length)) return again({ start, end: start + same.index });
  return known;
}

/** `items` of `items.<method>(...)` when `methods` (a pattern) matches the method, else null. */
function methodReceiver(code, span, methods) {
  const { start, end } = bare(code, span);
  if (code[end - 1] !== ")") return null;
  const callee = code.slice(start, matchingOpen(code, end - 1));
  const method = callee.match(new RegExp(`\\??\\.\\s*(?:${methods})\\s*(?:<[^()]*>\\s*)?$`));
  return method && method.index > 0 ? { start, end: start + method.index } : null;
}

/** The start of the expression whose method is called at the `.` (or `?.`) at `dot`. */
function receiverStart({ code, literals }, dot) {
  let i = dot;
  for (;;) {
    let last = skipSpaceBack(code, i - 1);
    while (code[last] === "!") last--;
    if (/["'`]/.test(code[last] ?? "")) return literals.find(({ end }) => end === last + 1)?.start ?? last;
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

/** What a loop runs over: the collection of a `for...of` or the bound of an index loop; null for any other loop. */
function iterated(code, header) {
  const parts = splitTop(code, header.start, header.end, /;/y);
  if (parts.length === 1) {
    const of = topLevel(code, header.start, header.end, /(?<=[\s\]}])of(?![\w$])/y)[0];
    return of ? { kind: "collections", over: { start: of.end, end: header.end } } : null;
  }
  for (const part of splitTop(code, parts[1].start, parts[1].end, /&&/y)) {
    const compared = matchAt(/\s*([\w$]+)\s*(<=?|>=?|!==?)\s*/y, code, part.start);
    if (!compared) continue;
    let bound = { start: part.start + compared[0].length, end: part.end };
    if (compared[2][0] === ">") {
      // A countdown runs when it starts high enough.
      const initial = code.slice(parts[0].start, parts[0].end).match(new RegExp(`\\b${escapeRe(compared[1])}\\s*(?::\\s*number\\s*)?=`));
      if (!initial) return null;
      bound = splitTop(code, parts[0].start + initial.index + initial[0].length, parts[0].end, /,/y)[0];
    }
    const offset = code.slice(bound.start, bound.end).match(/\S(\s*-\s*1\s*)$/);
    return { kind: "counts", over: offset ? { start: bound.start, end: bound.end - offset[1].length } : bound };
  }
  return null;
}

function assertingLoops(context) {
  const { code } = context;
  const loops = [];
  for (const match of code.matchAll(/(?<![\w$.])for\s*(?:await\s*)?\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = findMatchingClose(code, open);
    const bodyStart = skipSpace(code, close + 1);
    if (!context.asserts(match.index, bodyStart, statementEnd(code, bodyStart))) continue;
    const over = iterated(code, { start: open + 1, end: close });
    if (over) loops.push({ pos: match.index, ...over, end: close + 1 });
  }
  for (const match of code.matchAll(/\??\.\s*forEach\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    if (!context.asserts(match.index, open, findMatchingClose(code, open))) continue;
    loops.push({ pos: match.index, kind: "collections", over: { start: receiverStart(context, match.index), end: match.index }, end: open + 1 });
  }
  return loops.sort((a, b) => a.pos - b.pos);
}

const FLIPPED = { ">": "<", ">=": "<=", "<": ">", "<=": ">=" };
// Methods whose result holds something only if their array does.
const DERIVED = "filter|map|flatMap|slice|sort|toSorted|reverse|toReversed|entries|keys|values";
const isZero = value => /^0$/.test(value);
const isEmpty = value => /^(?:0|\[\]|\{\}|)$/.test(value);

/** Whether a check before the loop proves that `known` holds something. */
function isGuarded(context, loop, known) {
  const { code } = context;
  const value = span => keyOf(context, span);
  const isCollection = span => {
    for (let next = span; next; next = methodReceiver(code, next, DERIVED)) if (known.collections.has(value(next))) return true;
    return false;
  };
  const isCount = span => {
    const counted = countedCollection(code, span);
    return counted ? isCollection(counted) : known.counts.has(value(span));
  };

  /** `items.length > 0` as `{ count: true, op: ">", number: 0 }`, whichever side the number is on. */
  const comparison = part => {
    const op = topLevel(code, part.start, part.end, /[=!]==?|<=|>=|<|(?<!=)>/y)[0];
    if (!op) return null;
    const left = { start: part.start, end: op.start }, right = { start: op.end, end: part.end };
    const number = span => (/^\d+$/.test(value(span)) ? Number(value(span)) : null);
    if (isCount(left) && number(right) !== null) return { op: op.text, number: number(right) };
    if (isCount(right) && number(left) !== null) return { op: FLIPPED[op.text] ?? op.text, number: number(left) };
    return null;
  };
  const provesItems = condition => splitTop(code, condition.start, condition.end, /&&/y).some(part => {
    const { op, number } = comparison(part) ?? {};
    if (op === undefined) {
      const searched = methodReceiver(code, part, "some|includes");
      return searched ? isCollection(searched) : isCount(part);
    }
    return op === ">" || (op === ">=" && number > 0) || (/^!/.test(op) && number === 0) || (/^==/.test(op) && number > 0);
  });
  const holdsWhenEmpty = condition => splitTop(code, condition.start, condition.end, /\|\|/y).some(part => {
    const { op, number } = comparison(part) ?? {};
    if (op === undefined) {
      const not = skipSpace(code, part.start);
      return code[not] === "!" && isCount({ start: not + 1, end: part.end });
    }
    return op === "<=" || (op === "<" && number > 0) || (/^==/.test(op) && number === 0) || (/^!/.test(op) && number > 0);
  });

  const expectProves = ({ open }) => {
    const call = parseCallArgs(code, open);
    const matcher = call?.args.length ? matchAt(/\s*((?:\.\s*\w+\s*)+)\(/y, code, call.end + 1) : null;
    if (!matcher) return false;
    const words = matcher[1].match(/\w+/g);
    const name = words.at(-1), not = words.includes("not");
    const wanted = parseCallArgs(code, call.end + matcher[0].length)?.args[0];
    const want = wanted ? value(wanted) : "";
    if (isCount(call.args[0])) {
      if (name === "toBeGreaterThan" && !not && !want.startsWith("-")) return true;
      if (name === "toBeGreaterThanOrEqual" && !not && !isZero(want) && !want.startsWith("-")) return true;
      if (/^(?:toBe|toEqual|toStrictEqual)$/.test(name) && /^\d+$/.test(want)) return not === isZero(want);
      if (/^(?:toBe|toEqual|toStrictEqual)$/.test(name)) return !not;
      if (name === (not ? "toBeFalsy" : "toBeTruthy")) return true;
    }
    if (!isCollection(call.args[0]) || want.startsWith("expect.any")) return false;
    if (/^(?:toHaveLength|toHaveCount|toEqual|toStrictEqual)$/.test(name)) return not === isEmpty(want);
    return /^(?:toContain|toContainEqual|toMatchObject)$/.test(name) && !not && !isEmpty(want);
  };
  const assertProves = ({ open, name }) => {
    const args = parseCallArgs(code, open)?.args ?? [];
    const method = name.match(/(\w+)\s*\($/)?.[1];
    if (!args.length) return false;
    if (/^(?:assert|ok)$/.test(method)) return provesItems(args[0]);
    const equality = method?.match(/^(not)?(deep)?(?:strict)?equal$/i);
    if (!equality || args.length < 2) return false;
    const compares = actual => isCount(actual) || (/deep/i.test(method) && isCollection(actual));
    return [[args[0], args[1]], [args[1], args[0]]].some(([actual, expected]) => (
      compares(actual) && Boolean(equality[1]) === isEmpty(value(expected))));
  };

  /** Whether the loop is only reached through `pos`: no branch or callback in between may skip it. */
  const precedes = pos => {
    if (pos >= loop.pos || context.blockOf(pos) !== context.blockOf(loop.pos)) return false;
    const skips = ({ start, end }) => pos >= start && pos < end && loop.pos >= end;
    if (context.ifs.some(({ bodyStart, bodyEnd, otherwise }) => (
      skips({ start: bodyStart, end: bodyEnd }) || (otherwise && skips(otherwise))))) return false;
    for (let scope = enclosingScope(code, pos); loop.pos > scope.end; scope = enclosingScope(code, scope.start)) {
      if (!/\b(?:waitFor|act)\s*\(\s*(?:async\s*)?\(\s*\)\s*=>\s*$/.test(code.slice(Math.max(0, scope.start - 80), scope.start))) return false;
    }
    return true;
  };

  return context.assertions.some(assertion => precedes(assertion.pos)
      && (assertion.name.startsWith("expect") ? expectProves(assertion) : assertProves(assertion)))
    || context.ifs.some(({ pos, condition, bodyStart, bodyEnd }) => precedes(pos)
      && /^\{?\s*(?:throw\b|[\w$]+\s*\.\s*fail\s*\()/.test(code.slice(bodyStart, bodyEnd)) && holdsWhenEmpty(condition));
}

export function unguardedLoopAssertFindings(text, masked = maskJs(text)) {
  const context = analyze(masked);
  if (!context) return [];
  const found = [];
  for (const loop of assertingLoops(context)) {
    if (context.statesCount(loop.pos)) continue;
    const known = inspect(context, loop.over, loop.pos, loop.kind);
    if (known.nonEmpty || isGuarded(context, loop, known)) continue;
    const start = Math.min(loop.pos, loop.over.start);
    found.push({ line: lineAt(text, loop.pos), text: `assertions in a loop that may never run: ${collapseSnippet(text, start, loop.end)}` });
  }
  return found;
}
