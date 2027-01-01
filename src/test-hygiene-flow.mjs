// What runs in a JS/TS source, read from its masked code (`codeOnly` of test-hygiene-lex.mjs): expression and
// statement ends, TypeScript types, function spans, and whether one position is always reached with another.
// All spans are `{ start, end }` with `end` exclusive.

import { escapeRe, findMatchingClose } from "./test-hygiene-lex.mjs";

const FUNCTION_HEAD = /(?:\basync\s+)?\bfunction\b\s*\*?\s*[\w$]*$/;
const TEST_CALL = /(?<![\w$.])(?:test|it|before|after|beforeEach|afterEach|beforeAll|afterAll)((?:\s*\.\s*\w+)*)/g;
const NOT_A_TEST = /\.\s*(?:describe|step|extend|use)\b/;
// The callback of `it.each(table)` takes a row, not the test's context.
const TAKES_ROWS = /\.\s*(?:each|for)\b/;
// Calls that run their callback before they resolve, or fail.
const RUNS_CALLBACK = /(?<![\w$])(?:waitFor|act)$/;
const KEYWORD = /^(?:if|for|while|switch|catch|with|return|await|typeof|void|new|in|of|throw|case|else|do|yield|delete|instanceof)$/;
// Operators that leave an expression open at the end or the start of a line; `el!` and `n++` close theirs.
const OPEN_END = /(?:[=(,&|+\-*/?:<>.[{]|(?<![\w$)\]}"'`])!|\b(?:await|typeof|new|in|of|as|void))$/;
const CLOSED_END = /(?:\+\+|--)$/;
const OPEN_START = /[.?:&|+\-*/=,<>)]/;

export const matchAt = (re, code, pos) => { re.lastIndex = pos; return re.exec(code); };

export const skipSpace = (code, pos) => {
  while (pos < code.length && /\s/.test(code[pos])) pos++;
  return pos;
};

/** The offset of the last character at or before `pos` that is not space. */
export const skipSpaceBack = (code, pos) => {
  while (pos >= 0 && /\s/.test(code[pos])) pos--;
  return pos;
};

const OPENING = { ")": "(", "]": "[", "}": "{" };

/** The opening delimiter of the `)`, `]` or `}` at `close`. */
export function matchingOpen(code, close) {
  const open = OPENING[code[close]];
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (code[i] === code[close]) depth++;
    else if (code[i] === open && --depth === 0) return i;
  }
  return 0;
}

// Deeper than any type: it keeps a long row of comparisons from being read again from each `<`.
const MAX_ANGLES = 30;

/** The offset after the type arguments or parameters that open at the `<` at `pos`, or null when it is a comparison. */
function anglesEnd(code, pos) {
  let depth = 0;
  for (let i = pos; i < code.length; i++) {
    const ch = code[i];
    if (/[([{]/.test(ch)) i = findMatchingClose(code, i);
    else if (/[;)\]}]/.test(ch) || /^(?:&&|\|\||[=!]=)/.test(code.slice(i, i + 2)) || depth > MAX_ANGLES) return null;
    else if (ch === "<") depth++;
    else if (ch === ">" && code[i - 1] !== "=" && --depth === 0) return i + 1;
  }
  return null;
}

/** The `(` (or the template) of the call whose callee ends at `pos`, after any type arguments, else null. */
export function callOpen(code, pos) {
  let open = skipSpace(code, pos);
  if (code[open] === "<") open = skipSpace(code, anglesEnd(code, open) ?? open);
  return /[(`]/.test(code[open] ?? "") ? open : null;
}

/** The `(` or template after the type arguments of a call, when the character at `pos` is their `<`, else null. */
const genericCall = (code, pos) => (code[pos] === "<" && /[\w$]/.test(code[pos - 1] ?? "") ? callOpen(code, pos) : null);

/** The `<` of the type arguments that close at the `>` at `pos`, or null when it is no such `>`. */
export function anglesStart(code, pos) {
  let depth = 0;
  for (let i = pos; i >= 0; i--) {
    const ch = code[i];
    if (/[)\]}]/.test(ch)) i = matchingOpen(code, i);
    else if (/[;([{]/.test(ch) || depth > MAX_ANGLES) return null;
    else if (ch === ">" && code[i - 1] !== "=") depth++;
    else if (ch === "<" && --depth === 0) return anglesEnd(code, i) === pos + 1 ? i : null;
    if (depth === 0) return null;
  }
  return null;
}

/** The end of the callee before the `(` at `open`, without type arguments. */
export function calleeEnd(code, open) {
  const last = skipSpaceBack(code, open - 1);
  const angles = code[last] === ">" ? anglesStart(code, last) : null;
  return angles === null ? last + 1 : skipSpaceBack(code, angles - 1) + 1;
}

/** Offsets in `start..end` outside brackets, and the type arguments of calls, where `re` (sticky) matches. */
export function topLevel(code, start, end, re) {
  const found = [];
  for (let i = start; i < end; i++) {
    i = genericCall(code, i) ?? i;
    if (/[([{]/.test(code[i])) { i = findMatchingClose(code, i); continue; }
    const match = matchAt(re, code, i);
    if (!match) continue;
    found.push({ start: i, end: i + match[0].length, text: match[0] });
    i += match[0].length - 1;
  }
  return found;
}

export function splitTop(code, start, end, re) {
  const parts = [];
  let from = start;
  for (const separator of topLevel(code, start, end, re)) {
    parts.push({ start: from, end: separator.start });
    from = separator.end;
  }
  return [...parts, { start: from, end }];
}

/** Whether a line end at `pos`, after an expression that started at `start`, completes it. */
function completes(code, start, pos) {
  const next = code[skipSpace(code, pos)];
  const before = code.slice(Math.max(start, pos - 200), pos).trimEnd().slice(-12);
  return before !== "" && next !== undefined && !OPEN_START.test(next) && (!OPEN_END.test(before) || CLOSED_END.test(before));
}

/** The end of the expression at `start`: a `;`, a closing bracket, a line end that completes it, or a `,` if asked. */
export function expressionEnd(code, start, { comma = false } = {}) {
  for (let i = start; i < code.length; i++) {
    i = genericCall(code, i) ?? i;
    const ch = code[i];
    if (/[([{]/.test(ch)) i = findMatchingClose(code, i);
    else if (/[;)\]}]/.test(ch) || (comma && ch === ",")) return i;
    else if (ch === "\n" && i > start && completes(code, start, i)) return i;
  }
  return code.length;
}

/** The end of the statement at `start`, which may be a block or a braceless `if`/`for`/`while`/`do` of its own. */
function statementEnd(code, start) {
  if (code[start] === "{") return findMatchingClose(code, start) + 1;
  if (matchAt(/do\b/y, code, start)) return doTail(code, start).end;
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

/** The `while` (`pos`), its condition and the end of the `do <statement> while (...)` at `start`. */
function doTail(code, start) {
  const body = { start: skipSpace(code, start + 2) };
  body.end = statementEnd(code, body.start);
  const pos = skipSpace(code, body.end);
  const head = matchAt(/while\s*\(/y, code, pos);
  if (!head) return { pos: null, body, header: { start: pos, end: pos }, end: body.end };
  const open = pos + head[0].length - 1;
  const close = findMatchingClose(code, open);
  const end = skipSpace(code, close + 1);
  return { pos, body, header: between(open, close), end: code[end] === ";" ? end + 1 : close + 1 };
}

function elseAt(code, end) {
  const pos = skipSpace(code, end);
  return matchAt(/else\b/y, code, pos) ? pos : null;
}

/** The offset after the TypeScript type at `pos`. */
export function typeEnd(code, pos) {
  let extending = false, conditionals = 0;
  for (let i = pos; ;) {
    i = skipSpace(code, i);
    while (/[|&]/.test(code[i] ?? "")) i = skipSpace(code, i + 1);
    const ch = code[i];
    let params = false;
    if (ch === "<") {
      const end = anglesEnd(code, i);
      if (end === null) return i;
      i = end;
      continue;
    }
    if (/[([{]/.test(ch ?? "")) {
      const close = findMatchingClose(code, i);
      // `(string | null)` groups; `()`, `(a: A)` and `(...a)` are parameters.
      params = ch === "(" && (!code.slice(i + 1, close).trim() || topLevel(code, i + 1, close, /:|\.\.\./y).length > 0);
      i = close + 1;
    } else if (/["'`]/.test(ch ?? "")) {
      const close = code.indexOf(ch, i + 1);
      i = close === -1 ? code.length : close + 1;
    } else {
      const word = matchAt(/-?[\w$]+/y, code, i);
      if (!word) return i;
      i += word[0].length;
      if (/^(?:typeof|keyof|readonly|unique|infer|new|abstract|asserts)$/.test(word[0]) && /[\w$([{]/.test(code[skipSpace(code, i)] ?? "")) continue;
    }
    for (;;) {
      const next = skipSpace(code, i);
      if (code[next] === "[" && !code.slice(i, next).includes("\n")) { i = findMatchingClose(code, next) + 1; continue; }
      const angles = code[next] === "<" ? anglesEnd(code, next) : null;
      if (angles === null) break;
      i = angles;
    }
    const next = skipSpace(code, i);
    const operator = matchAt(/[|&](?![|&])|\.(?!\.)|=>|\b(?:is|extends)\b|\?(?![.?])|:/y, code, next)?.[0];
    if (!operator || (operator === "=>" && !params) || (operator === "?" && !extending) || (operator === ":" && conditionals === 0)) return i;
    if (operator === "extends") extending = true;
    if (operator === "?") conditionals++;
    if (operator === ":") conditionals--;
    i = next + operator.length;
  }
}

// ---- functions and tests ---------------------------------------------------

/** The `(` of the call that the expression starting at `start` is an argument of, else null. */
function callAround(code, start) {
  if (!/[(,]/.test(code[skipSpaceBack(code, start - 1)] ?? "")) return null;
  for (let i = start - 1; i >= 0; i--) {
    if (/[)\]}]/.test(code[i])) i = matchingOpen(code, i);
    else if (/[[{;]/.test(code[i])) return null;
    else if (code[i] === "(") {
      const end = calleeEnd(code, i);
      const word = code.slice(Math.max(0, end - 20), end).match(/[\w$]+$/)?.[0];
      return (word ? !KEYWORD.test(word) : /[)\]`]/.test(code[end - 1] ?? "")) ? i : null;
    }
  }
  return null;
}

/** The offsets of the `=>` of function types in type arguments, casts, type aliases and variable types. */
function typeArrows(code) {
  const arrows = new Set();
  const mark = (start, end) => { for (const { index } of code.slice(start, end).matchAll(/=>/g)) arrows.add(start + index); };
  for (const { index } of code.matchAll(/</g)) {
    const end = anglesEnd(code, index);
    // `f<() => void>`, or the type parameters of `<T extends () => void>(a: T) => ...`
    if (end !== null && (/[\w$]/.test(code[index - 1] ?? "") || code[skipSpace(code, end)] === "(")) mark(index, end);
  }
  for (const { index, 0: text } of code.matchAll(/(?<=[\s)\]}])(?:as|satisfies)\s/g)) mark(index, typeEnd(code, index + text.length));
  for (const { index, 0: text } of code.matchAll(/(?<![\w$.])type\s+[\w$]+\s*(?=[<=])/g)) {
    const name = index + text.length;
    const assign = code[name] === "<" ? skipSpace(code, anglesEnd(code, name) ?? name) : name;
    if (code[assign] === "=") mark(assign, typeEnd(code, assign + 1));
  }
  for (const { index, 0: text } of code.matchAll(/(?<![\w$.])(?:const|let|var)\s+(?:[\w$]+\s*!?|(?=[[{]))/g)) {
    const pattern = index + text.length;
    const colon = /[[{]/.test(code[pattern]) ? skipSpace(code, findMatchingClose(code, pattern) + 1) : pattern;
    if (code[colon] === ":") mark(colon, typeEnd(code, colon + 1));
  }
  return { arrows, mark };
}

/** The spans of the types of the parameters in `params`. */
function parameterTypes(code, params) {
  const types = [];
  for (let from = params.start; ;) {
    const next = topLevel(code, from, params.end, /:|=(?!>)/y)[0];
    if (!next) return types;
    const type = next.text === ":";
    const end = Math.max(next.end, type ? typeEnd(code, next.end) : expressionEnd(code, next.end, { comma: true }));
    if (type) types.push({ start: next.end, end });
    from = end;
  }
}

/**
 * Every function with a body: `start` (its parameters), `end`, `params`, `body`, and `call`, the `(` of the call that
 * takes it as an argument. One without `call` is a helper, which runs only where something calls it, unless `invoked`.
 */
function functionSpans(code) {
  const spans = [];
  const { arrows, mark } = typeArrows(code);
  const add = (start, params, bodyStart) => {
    const end = code[bodyStart] === "{" ? findMatchingClose(code, bodyStart) + 1 : expressionEnd(code, bodyStart, { comma: true });
    const call = callAround(code, start);
    const wrapped = skipSpace(code, end);
    const invoked = call === null && code[skipSpaceBack(code, start - 1)] === "("
      && (code[wrapped] === "(" || (code[wrapped] === ")" && code[skipSpace(code, wrapped + 1)] === "("));
    spans.push({ start, end, params, body: bodyStart, call, invoked });
  };
  for (let open = code.indexOf("("); open !== -1; open = code.indexOf("(", open + 1)) {
    const headEnd = calleeEnd(code, open);
    const head = code.slice(Math.max(0, headEnd - 120), headEnd);
    const word = head.match(/[\w$]+$/)?.[0];
    const close = findMatchingClose(code, open);
    const params = { start: open + 1, end: close };
    const colon = skipSpace(code, close + 1);
    const typed = code[colon] === ":" && code[skipSpaceBack(code, open - 1)] !== "?";
    const after = typed ? typeEnd(code, colon + 1) : close + 1;
    const addTyped = (start, bodyStart) => {
      for (const type of [...parameterTypes(code, params), { start: close, end: after }]) mark(type.start, type.end);
      add(start, params, bodyStart);
    };
    const next = skipSpace(code, after);
    const keyword = head.match(FUNCTION_HEAD);
    if (keyword) {
      // Without a body it is an overload or `declare function`.
      if (code[next] === "{") addTyped(headEnd - keyword[0].length, next);
      else mark(open, after);
    } else if ((!word || word === "async") && code.startsWith("=>", next)) {
      if (arrows.has(next)) continue;
      // `<T>() => ...` starts at its type parameters.
      addTyped(word ? headEnd - word.length : skipSpace(code, headEnd), skipSpace(code, next + 2));
      arrows.add(next);
    } else if (word && !KEYWORD.test(word) && code[next] === "{" && !/[.\w$][^\S\n]*$/.test(head.slice(0, -word.length).replace(/\b(?:async|static|get|set|public|private|protected|override)\s+$/, ""))
      && !code.slice(after, next).includes("\n")) {
      addTyped(headEnd - word.length, next);
    }
  }
  for (const match of code.matchAll(/(?<![\w$.])(?:async\s+)?([\w$]+)\s*=>/g)) {
    const arrow = match.index + match[0].length - 2;
    if (arrows.has(arrow)) continue;
    const name = match.index + match[0].lastIndexOf(match[1], match[0].length - 3);
    add(match.index, { start: name, end: name + match[1].length }, skipSpace(code, arrow + 2));
  }
  return spans;
}

/**
 * The argument lists of the test and hook calls that take a callback, those of a test's context (`t.test(...)`,
 * `t.after(...)` of node:test) included.
 */
function testSpans({ codeOnly: code, literals }, functions) {
  const spans = [];
  const add = (calleeStop, modifiers = "") => {
    let open = NOT_A_TEST.test(modifiers) ? null : callOpen(code, calleeStop);
    // it.each`table`(name, fn)
    if (code[open] === "`") open = skipSpace(code, literals.find(({ start }) => start === open)?.end ?? code.length);
    if (code[open] !== "(") return;
    let end = findMatchingClose(code, open);
    // it.each(table)(name, fn), test.skipIf(condition)(name, fn)
    for (let next = skipSpace(code, end + 1); code[next] === "("; next = skipSpace(code, end + 1)) {
      open = next;
      end = findMatchingClose(code, open);
    }
    // Without a callback it is another function.
    if (/=>|\bfunction\b/.test(code.slice(open, end))) spans.push({ start: open, end: end + 1, rows: TAKES_ROWS.test(modifiers) });
  };
  for (const match of code.matchAll(TEST_CALL)) add(match.index + match[0].length, match[1]);
  // Grows while it is read: a subtest has a context of its own.
  for (const { start, rows } of spans) {
    const callback = rows ? null : functions.findLast(({ call }) => call === start);
    const name = callback && code.slice(callback.params.start, callback.params.end).match(/^\s*([\w$]+)/)?.[1];
    if (!name) continue;
    const word = new RegExp(`(?<![\\w$.])${escapeRe(name)}(?![\\w$])`);
    const binds = ({ params }) => word.test(code.slice(params.start, params.end));
    const calls = new RegExp(`${word.source}\\s*\\.\\s*(?:test|before|after|beforeEach|afterEach)(?![\\w$])`, "g");
    for (const { index, 0: text } of code.slice(callback.body, callback.end).matchAll(calls)) {
      const pos = callback.body + index;
      if (innermost(functions.filter(binds), pos) === callback) add(pos + text.length);
    }
  }
  return spans;
}

// ---- control flow ----------------------------------------------------------

/** What stands between the brackets at `open` and `close`; nothing when the source ends at `open`. */
const between = (open, close) => ({ start: open + 1, end: Math.max(open + 1, close) });

function ifStatements(code) {
  return [...code.matchAll(/(?<![\w$.])if\s*\(/g)].map(match => {
    const open = match.index + match[0].length - 1;
    const close = findMatchingClose(code, open);
    const start = skipSpace(code, close + 1);
    const end = statementEnd(code, start);
    const at = elseAt(code, end);
    const elseStart = at === null ? null : skipSpace(code, at + 4);
    return {
      pos: match.index,
      condition: between(open, close),
      body: { start, end },
      otherwise: at === null ? null : { start: elseStart, end: statementEnd(code, elseStart) },
      chained: /(?<![\w$.])else\s*$/.test(code.slice(Math.max(0, match.index - 50), match.index)),
    };
  });
}

function loopStatements(code) {
  const dos = [...code.matchAll(/(?<![\w$.])do\b(?!\s*[:=(,.])/g)].map(({ index }) => ({ tail: doTail(code, index), index }));
  const tails = new Set(dos.map(({ tail }) => tail.pos));
  const loops = [...code.matchAll(/(?<![\w$.])(for|while)\s*(?:await\s*)?\(/g)].filter(({ index }) => !tails.has(index)).map(match => {
    const open = match.index + match[0].length - 1;
    const close = findMatchingClose(code, open);
    const start = skipSpace(code, close + 1);
    return { pos: match.index, keyword: match[1], header: between(open, close), body: { start, end: statementEnd(code, start) } };
  });
  return [...loops, ...dos.map(({ tail: { header, body }, index }) => ({ pos: index, keyword: "do", header, body }))];
}

function braceSpans(code) {
  const spans = [], open = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "{") open.push(i);
    else if (code[i] === "}" && open.length) spans.push({ start: open.pop(), end: i + 1 });
  }
  return spans;
}

/** What stands before the `(...)` that ends right before `pos`, else nothing. */
const headBefore = (code, pos) => {
  const close = skipSpaceBack(code, pos - 1);
  return code[close] === ")" ? code.slice(0, matchingOpen(code, close)).slice(-20) : "";
};

/** Whether the block in `span` runs whenever the code around it does. A `catch` may swallow what its `try` checks. */
function isPlainBlock(code, { start, end }) {
  const last = skipSpaceBack(code, start - 1);
  if (last < 0 || /[;{}]/.test(code[last])) return true;
  const word = code.slice(Math.max(0, last - 20), last + 1).match(/(?<![\w$.])(?:try|finally)$/)?.[0];
  return word === "finally" || (word === "try" && !matchAt(/catch\b/y, code, skipSpace(code, end)));
}

const holds = (span, pos) => pos >= span.start && pos < span.end;
const contains = (outer, inner) => outer.start <= inner.start && outer.end >= inner.end;
const innermost = (spans, pos) => spans.reduce((best, span) => (holds(span, pos) && (!best || span.start > best.start) ? span : best), null);

export const at = pos => ({ start: pos, end: pos + 1 });

/** The control flow of a source: its `ifs`, `loops`, `exits` and the questions both rules ask about positions. */
export function readFlow(masked) {
  const code = masked.codeOnly;
  const functions = functionSpans(code);
  const tests = testSpans(masked, functions);
  const ifs = ifStatements(code);
  const loops = loopStatements(code);
  const braces = braceSpans(code);
  const switches = braces.filter(({ start }) => /\bswitch\s*$/.test(headBefore(code, start)));
  // `end` is where a `return` is done with its value.
  const exits = [...code.matchAll(/(?<![\w$.])(return|throw|continue|break)\b(?!\s*:)/g)].map(({ index: pos, 1: word }) => ({
    pos, word, end: word === "return" ? expressionEnd(code, pos) : pos,
  }));
  const file = { start: 0, end: code.length };
  // A test's argument list, or a helper's own span.
  const blocks = [...tests, ...functions.filter(({ call, invoked }) => call === null && !invoked)];

  const blockOf = pos => innermost(blocks, pos) ?? file;
  const functionOf = pos => innermost(functions, pos);
  for (const fn of functions) {
    const block = blockOf(fn.start);
    // The test's own callback, also as `test(name, withServer(async url => ...))`.
    const own = tests.includes(block) && !functions.some(outer => outer !== fn && outer.start > block.start && holds(outer, fn.start));
    fn.runs = fn.invoked || (fn.call !== null && (own || RUNS_CALLBACK.test(code.slice(0, calleeEnd(code, fn.call)).slice(-40))));
  }

  /** Whether `&&`, `||`, `??` or `? :` before `pos`, in a statement that does not hold `within`, may skip it. */
  const shortCircuited = (pos, within) => {
    // What may skip `pos` then skips `within` too.
    if (pos === within.start) return false;
    // After a `,`, what stands before it in the same brackets decides nothing.
    let separate = false;
    for (let i = pos - 1; i >= 0; i--) {
      const ch = code[i];
      const next = skipSpace(code, i + 1);
      if (/[)\]]/.test(ch) || (ch === "}" && !/[\w$]/.test(code[next] ?? ""))) i = matchingOpen(code, i);
      else if (ch === ">") i = anglesStart(code, i) ?? i;
      else if (/[([]/.test(ch)) {
        if (i <= within.start && findMatchingClose(code, i) >= within.start) return false;
        separate = false;
      } else if (/[{};]/.test(ch) || (ch === "\n" && completes(code, 0, i))) {
        // The start of a statement: go on before the function that holds it.
        const fn = innermost(functions.filter(each => holds(each, next)), i);
        if (!fn || contains(fn, within)) return false;
        i = fn.start;
        separate = false;
      } else if (ch === ",") separate = true;
      else if (separate) continue;
      else if ((ch === "&" && code[i - 1] === "&") || (ch === "|" && code[i - 1] === "|")) return true;
      else if (ch === "?" && !/^\.(?!\d)/.test(code.slice(i + 1, i + 3))) return true;
    }
    return false;
  };

  /**
   * Whether `pos` runs whenever the code around both it and `within` does: no branch, loop, callback or short circuit
   * that holds `pos` but not `within` may skip it. `runs(loop)` tells a loop that always runs.
   */
  const unconditional = (pos, within, runs = () => false) => {
    const apart = span => holds(span, pos) && !contains(span, within);
    const entered = functions.filter(apart);
    if (!entered.every(fn => fn.runs || runs(fn))) return false;
    if (ifs.some(({ body, otherwise }) => apart(body) || (otherwise && apart(otherwise)))) return false;
    const around = loops.filter(({ body }) => apart(body));
    if (!around.every(loop => loop.keyword === "do" || runs(loop))) return false;
    const entries = new Set([...entered, ...around.map(({ body }) => ({ body: body.start }))].map(({ body }) => body));
    if (braces.some(span => apart(span) && !entries.has(span.start) && !isPlainBlock(code, span))) return false;
    // Another `case` of the same `switch`.
    const shared = innermost(braces.filter(span => holds(span, pos) && holds(span, within.start)), pos);
    if (switches.includes(shared)
      && topLevel(code, Math.min(pos, within.start), Math.max(pos, within.start), /(?<![\w$.])(?:case|default)\b/y).length) return false;
    return !shortCircuited(pos, within);
  };

  /** The `return`, `break` and `continue` in `from..to` that may leave the code before it reaches `to`. */
  const exitsBetween = (from, to) => exits.filter(({ pos, end, word }) => word !== "throw" && pos >= from && end <= to && pos < to
    && holds(functionOf(pos) ?? file, to)
    && (word === "return" || ![...loops.map(({ body }) => body), ...(word === "break" ? switches : [])]
      .some(span => span.start >= from && holds(span, pos) && !holds(span, to))));

  return { code, functions, ifs, loops, exits, braces, holds, blockOf, functionOf, shortCircuited, unconditional, exitsBetween };
}
