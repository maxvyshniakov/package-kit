// What runs in a JS/TS source, read from its masked code (`codeOnly` of test-hygiene-lex.mjs): expression and
// statement ends, TypeScript types, function spans, and whether one position is always reached with another.
// All spans are `{ start, end }` with `end` exclusive.

import { findMatchingClose } from "./test-hygiene-lex.mjs";

const FUNCTION_HEAD = /(?:\basync\s+)?\bfunction\b\s*\*?\s*[\w$]*$/;
const TEST_CALL = /(?<![\w$.])(?:test|it|before|after|beforeEach|afterEach|beforeAll|afterAll)((?:\s*\.\s*\w+)*)\s*(?:<[^()]*>\s*)?(?=[(`])/g;
const NOT_A_TEST = /\.\s*(?:describe|step|extend|use)\b/;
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

/** The offset after the type arguments that open at the `<` at `pos`, or null when it is a comparison. */
function anglesEnd(code, pos) {
  let depth = 0;
  for (let i = pos; i < code.length; i++) {
    const ch = code[i];
    if (/[([{]/.test(ch)) i = findMatchingClose(code, i);
    else if (/[;)\]}]/.test(ch)) return null;
    else if (ch === "<") depth++;
    else if (ch === ">" && code[i - 1] !== "=" && --depth === 0) return i + 1;
  }
  return null;
}

/** The `<` of the type arguments that close at the `>` at `pos`, or null when it is no such `>`. */
export function anglesStart(code, pos) {
  let depth = 0;
  for (let i = pos; i >= 0; i--) {
    const ch = code[i];
    if (/[)\]}]/.test(ch)) i = matchingOpen(code, i);
    else if (/[;([{]/.test(ch)) return null;
    else if (ch === ">" && code[i - 1] !== "=") depth++;
    else if (ch === "<" && --depth === 0) return i;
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

/** Offsets in `start..end` outside brackets where `re` (sticky) matches. */
export function topLevel(code, start, end, re) {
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
    const ch = code[i];
    if (/[([{]/.test(ch)) i = findMatchingClose(code, i);
    else if (/[;)\]}]/.test(ch) || (comma && ch === ",")) return i;
    else if (comma && ch === "<" && /[\w$]/.test(code[i - 1] ?? "")) {
      const end = anglesEnd(code, i);
      if (end !== null && code[end] === "(") i = end - 1;
    } else if (ch === "\n" && i > start && completes(code, start, i)) return i;
  }
  return code.length;
}

/** The end of the statement at `start`, which may be a block or a braceless `if`/`for`/`while` of its own. */
export function statementEnd(code, start) {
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

/** The offset after the TypeScript type at `pos`. The `=>` of function types are added to `arrows`. */
export function typeEnd(code, pos, arrows = new Set()) {
  let conditionals = 0;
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
    if (!operator || (operator === "=>" && !params) || (operator === ":" && conditionals === 0)) return i;
    if (operator === "=>") arrows.add(next);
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

/**
 * Every function with a body: `start` (its parameters), `end`, `params`, `body`, and `call`, the `(` of the call that
 * takes it as an argument. One without `call` is a helper, which runs only where something calls it, unless `invoked`.
 */
function functionSpans(code) {
  const spans = [];
  const arrows = new Set();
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
    const types = new Set();
    const after = typed ? typeEnd(code, colon + 1, types) : close + 1;
    const next = skipSpace(code, after);
    const keyword = head.match(FUNCTION_HEAD);
    if (keyword) {
      for (const arrow of types) arrows.add(arrow);
      // Without a body it is an overload or `declare function`.
      if (code[next] === "{") add(headEnd - keyword[0].length, params, next);
    } else if ((!word || word === "async") && code.startsWith("=>", next)) {
      if (arrows.has(next)) continue;
      for (const arrow of types) arrows.add(arrow);
      arrows.add(next);
      add(word ? headEnd - word.length : open, params, skipSpace(code, next + 2));
    } else if (word && !KEYWORD.test(word) && code[next] === "{" && !/[.\w$][^\S\n]*$/.test(head.slice(0, -word.length).replace(/\b(?:async|static|get|set|public|private|protected|override)\s+$/, ""))
      && !code.slice(after, next).includes("\n")) {
      for (const arrow of types) arrows.add(arrow);
      add(headEnd - word.length, params, next);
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

/** The argument lists of the test and hook calls that take a callback. */
function testSpans({ codeOnly: code, literals }) {
  const spans = [];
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
    // Without a callback it is another function.
    if (/=>|\bfunction\b/.test(code.slice(open, end))) spans.push({ start: open, end: end + 1 });
  }
  return spans;
}

// ---- control flow ----------------------------------------------------------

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
      condition: { start: open + 1, end: close },
      body: { start, end },
      otherwise: at === null ? null : { start: elseStart, end: statementEnd(code, elseStart) },
      chained: /(?<![\w$.])else\s*$/.test(code.slice(Math.max(0, match.index - 50), match.index)),
    };
  });
}

function loopStatements(code) {
  return [...code.matchAll(/(?<![\w$.])(for|while)\s*(?:await\s*)?\(/g)].map(match => {
    const open = match.index + match[0].length - 1;
    const close = findMatchingClose(code, open);
    const start = skipSpace(code, close + 1);
    return { pos: match.index, keyword: match[1], header: { start: open + 1, end: close }, body: { start, end: statementEnd(code, start) } };
  });
}

function braceSpans(code) {
  const spans = [], open = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "{") open.push(i);
    else if (code[i] === "}" && open.length) spans.push({ start: open.pop(), end: i + 1 });
  }
  return spans;
}

const holds = (span, pos) => pos >= span.start && pos < span.end;
const innermost = (spans, pos) => spans.reduce((best, span) => (holds(span, pos) && (!best || span.start > best.start) ? span : best), null);

export const at = pos => ({ start: pos, end: pos + 1 });

/** The control flow of a source: its `ifs`, `loops`, `exits` and the questions both rules ask about positions. */
export function readFlow(masked) {
  const code = masked.codeOnly;
  const functions = functionSpans(code);
  const tests = testSpans(masked);
  const ifs = ifStatements(code);
  const loops = loopStatements(code);
  const braces = braceSpans(code);
  const exits = [...code.matchAll(/(?<![\w$.])(return|throw|continue|break)\b(?!\s*:)/g)].map(match => ({ pos: match.index, word: match[1] }));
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
    for (let i = pos - 1; i >= 0; i--) {
      const ch = code[i];
      if (/[)\]]/.test(ch)) i = matchingOpen(code, i);
      else if (ch === "}") {
        if (/[\w$]/.test(code[skipSpace(code, i + 1)] ?? "")) return false;
        i = matchingOpen(code, i);
      } else if (/[([]/.test(ch)) {
        if (i <= within.start && findMatchingClose(code, i) >= within.start) return false;
      } else if (ch === "{") {
        const fn = functions.find(({ body }) => body === i);
        if (!fn || (fn.start <= within.start && fn.end >= within.end)) return false;
        i = fn.start;
      } else if (ch === ";" || (ch === "\n" && completes(code, 0, i))) return false;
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
    const apart = span => holds(span, pos) && !(span.start <= within.start && span.end >= within.end);
    const entered = functions.filter(apart);
    if (!entered.every(fn => fn.runs || runs(fn))) return false;
    if (ifs.some(({ body, otherwise }) => apart(body) || (otherwise && apart(otherwise)))) return false;
    const around = loops.filter(({ body }) => apart(body));
    if (!around.every(runs)) return false;
    const entries = new Set([...entered, ...around.map(({ body }) => ({ body: body.start }))].map(({ body }) => body));
    if (braces.some(span => apart(span) && !entries.has(span.start))) return false;
    // Another `case` of the same `switch`.
    const shared = innermost(braces.filter(span => holds(span, pos) && holds(span, within.start)), pos);
    if (shared && /\bswitch\s*$/.test(code.slice(0, code[skipSpaceBack(code, shared.start - 1)] === ")" ? matchingOpen(code, skipSpaceBack(code, shared.start - 1)) : 0).slice(-20))
      && topLevel(code, Math.min(pos, within.start), Math.max(pos, within.start), /(?<![\w$.])(?:case|default)\b/y).length) return false;
    return !shortCircuited(pos, within);
  };

  return { code, functions, ifs, loops, exits, braces, holds, blockOf, functionOf, unconditional };
}
