// Lexical masking and lightweight delimiter/scope helpers for JS/TS test-hygiene scanners.

const REGEX_KEYWORDS = new Set([
  "return", "case", "in", "of", "typeof", "void", "delete",
  "throw", "new", "yield", "await", "else", "do", "instanceof", "default",
]);
// A statement, not an operator, follows the `(...)` of these.
const HEADER_KEYWORDS = new Set(["if", "while", "for", "with"]);
const REGEX_AFTER_PUNCT = new Set(["(", "[", ",", ";", ":", "=", "?", "&", "|", "^", "~", "+", "-", "*", "%"]);

export const escapeRe = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A JSX tag opens where an expression may start: `<name` or `<>`. `<T extends X>` is a generic.
const TAG_OPEN = /<(?:([A-Za-z_$][\w$.:-]*)(?!\s+extends\b(?!\s*=))|(?=>))/y;
const TAG_CLOSE = /<\/\s*([\w$.:-]*)\s*>/y;
const matchAt = (re, text, index) => { re.lastIndex = index; return re.exec(text); };

/**
 * Return three same-length strings with exact line/column preservation, and the spans of literals:
 * - `noComments`: comments replaced with spaces (strings, templates, regexes and JSX text intact).
 * - `codeOnly`: comments, JSX text AND string/template/regex literal contents replaced with spaces.
 * - `strings`: only string and template literals (JSX attributes included), delimiters kept; all else is spaces.
 * - `literals`: `{ start, end }` of every string and template literal, delimiters included.
 * - `regexes`: the same of every regex literal, without its flags.
 *
 * Tracks JSX tags, attributes and text on a stack of modes. What looks like a tag but turns out to be a generic
 * or a cast (an unexpected character, no closing tag) is rewound and read as code. A quoted JS string stops at an
 * unescaped `\n`, so a stray quote never blanks the file. Regexes are told from division by the token before:
 * TypeScript non-null assertions (`width! / 2`), postfix `++/--` (`count++ / 2`), and `.keyword / 2` divide; a `)`
 * divides unless it closes the header of an `if`, `while`, `for` or `with` (`if (a) /b/.test(c)`).
 */
export function maskJs(text) {
  const n = text.length;
  const noComments = [];
  const codeOnly = [];
  const strings = [];
  const literals = [];
  const regexes = [];

  // Modes: `js` (depth: its open braces, parens: whether each open `(` starts a header), `template` (start), `tag` and `text` (name, start: the tag's `<`).
  const stack = [{ mode: "js", depth: 0, parens: [] }];
  const notTags = new Set();

  let canStartRegex = true;
  let prevWasDot = false;
  let headerNext = false;
  let i = 0;

  const blank = ch => (ch === "\n" ? "\n" : " ");
  const code = (count = 1) => {
    for (; count > 0 && i < n; count--, i++) { noComments[i] = codeOnly[i] = text[i]; strings[i] = blank(text[i]); }
  };
  const comment = count => {
    for (; count > 0 && i < n; count--, i++) noComments[i] = codeOnly[i] = strings[i] = blank(text[i]);
  };
  const delimiter = (count = 1) => {
    for (; count > 0 && i < n; count--, i++) noComments[i] = codeOnly[i] = strings[i] = text[i];
  };
  const stringText = (count = 1) => {
    for (; count > 0 && i < n; count--, i++) { noComments[i] = strings[i] = text[i]; codeOnly[i] = blank(text[i]); }
  };
  // A regex's body, or JSX text.
  const otherText = (count = 1) => {
    for (; count > 0 && i < n; count--, i++) { noComments[i] = text[i]; codeOnly[i] = strings[i] = blank(text[i]); }
  };
  const after = regexMayFollow => { canStartRegex = regexMayFollow; prevWasDot = false; headerNext = false; };

  const skipComment = () => {
    if (text[i] !== "/" || (text[i + 1] !== "/" && text[i + 1] !== "*")) return false;
    const block = text[i + 1] === "*";
    const close = text.indexOf(block ? "*/" : "\n", i + 2);
    comment((close === -1 ? n : close + (block ? 2 : 0)) - i);
    return true;
  };
  const openJs = () => { stack.push({ mode: "js", depth: 0, parens: [] }); after(true); };
  const openTag = () => {
    const open = notTags.has(i) ? null : matchAt(TAG_OPEN, text, i);
    if (!open) return false;
    stack.push({ mode: "tag", name: open[1] ?? "", start: i, literals: literals.length, regexes: regexes.length });
    code(open[0].length);
    // `<List<Item> ...>`: type arguments.
    for (let depth = 0; i < n && (depth > 0 || (open[1] && text[i] === "<")); code()) {
      if (text[i] === "<") depth++;
      else if (text[i] === ">" && text[i - 1] !== "=" && --depth === 0) { code(); break; }
    }
    return true;
  };
  const closeElement = () => { stack.pop(); after(false); };
  const rewind = frame => {
    notTags.add(frame.start);
    stack.length = stack.indexOf(frame);
    literals.length = frame.literals;
    regexes.length = frame.regexes;
    i = frame.start;
    after(true);
  };

  for (;;) {
    if (i >= n) {
      const unclosed = stack.find(({ mode }) => mode === "tag" || mode === "text");
      if (!unclosed) break;
      rewind(unclosed);
    }
    const frame = stack[stack.length - 1];
    const ch = text[i];
    const next = text[i + 1];

    if (frame.mode === "template") {
      if (ch === "\\") stringText(2);
      else if (ch === "$" && next === "{") { delimiter(2); openJs(); }
      else if (ch === "`") {
        delimiter();
        literals.push({ start: frame.start, end: i });
        stack.pop();
        after(false);
      } else stringText();
      continue;
    }

    if (frame.mode === "text") {
      if (ch === "{") { code(); openJs(); }
      else if (ch === "<" && next === "/") {
        const close = matchAt(TAG_CLOSE, text, i);
        if (close?.[1] === frame.name) { code(close[0].length); closeElement(); }
        else rewind(frame);
      } else if (ch !== "<" || !openTag()) otherText();
      continue;
    }

    if (frame.mode === "tag") {
      if (skipComment()) continue;
      if (ch === "/" && next === ">") { code(2); closeElement(); }
      else if (ch === ">") {
        const closing = new RegExp(`</\\s*${escapeRe(frame.name)}\\s*>`, "g");
        closing.lastIndex = i;
        if (closing.test(text)) { code(); frame.mode = "text"; }
        else rewind(frame);
      } else if (ch === "{") { code(); openJs(); }
      else if (ch === '"' || ch === "'") {
        // An attribute's string may span lines and has no escapes.
        const close = text.indexOf(ch, i + 1);
        if (close === -1) { rewind(frame); continue; }
        literals.push({ start: i, end: close + 1 });
        delimiter();
        stringText(close - i);
        delimiter();
      } else if (/[\w$:.\-=\s]/.test(ch)) code();
      else rewind(frame);
      continue;
    }

    // Close `${...}`, a JSX `{...}` attribute or child: resume what it interrupted.
    if (ch === "}" && stack.length > 1 && frame.depth === 0) {
      stack.pop();
      if (stack[stack.length - 1].mode === "template") delimiter();
      else code();
      continue;
    }

    if (skipComment()) continue;

    // Single or double quoted string.
    if (ch === "'" || ch === '"') {
      const start = i;
      delimiter();
      while (i < n && text[i] !== ch && text[i] !== "\n") stringText(text[i] === "\\" ? 2 : 1);
      if (text[i] === ch) delimiter();
      literals.push({ start, end: i });
      after(false);
      continue;
    }

    if (ch === "`") {
      stack.push({ mode: "template", start: i });
      delimiter();
      continue;
    }

    if (ch === "<" && canStartRegex && openTag()) continue;

    // Regex literal (never on JSX self-closing `/>` or when division follows an expression/postfix token).
    if (ch === "/" && next !== ">" && canStartRegex) {
      const start = i;
      code();
      let inClass = false;
      while (i < n && text[i] !== "\n") {
        const rc = text[i];
        if (rc === "\\") { otherText(2); continue; }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) { code(); break; }
        otherText();
      }
      regexes.push({ start, end: i });
      after(false);
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[\w$]/.test(text[i])) code();
      const word = text.slice(start, i);
      // `for await (`
      const header = !prevWasDot && (HEADER_KEYWORDS.has(word) || (headerNext && word === "await"));
      after(!prevWasDot && REGEX_KEYWORDS.has(word));
      headerNext = header;
      continue;
    }

    // Number literal
    if (/[0-9]/.test(ch)) {
      while (i < n && /[\w.]/.test(text[i])) code();
      after(false);
      continue;
    }

    // Postfix/prefix `++` and `--`: keep `canStartRegex` as-is (false after `count++`, true after `++` in prefix position).
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      code(2);
      prevWasDot = false;
      continue;
    }

    // Arrow `=>`: allows a regex body `() => /re/`.
    if (ch === "=" && next === ">") {
      code(2);
      after(true);
      continue;
    }

    // Non-null `!` after an expression keeps `canStartRegex = false`; logical `!` keeps `canStartRegex = true`.
    if (ch === "!" && next !== "=") {
      code();
      prevWasDot = false;
      continue;
    }

    if (ch === "{") frame.depth++;
    else if (ch === "}" && frame.depth > 0) frame.depth--;
    else if (ch === "(") frame.parens.push(headerNext);

    code();
    if (/\s/.test(ch)) continue;
    if (ch === ".") { canStartRegex = false; prevWasDot = true; }
    else if (ch === ")") after(frame.parens.pop() === true);
    else if (ch === "]" || ch === "<" || ch === ">") after(false);
    else if (ch === "{" || ch === "}" || ch === "/" || REGEX_AFTER_PUNCT.has(ch) || ch === "!") after(true);
    // A private name (`#if`) is no keyword either.
    else prevWasDot = ch === "#";
  }
  // A literal is recorded where it closes; a template's inner strings close before it.
  literals.sort((a, b) => a.start - b.start);
  return { noComments: noComments.join(""), codeOnly: codeOnly.join(""), strings: strings.join(""), literals, regexes };
}

export function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}

/** Collapse a span of source text into a single-line snippet capped at 120 characters. */
export function collapseSnippet(text, start, end, maxLen = 120) {
  const flat = text.slice(start, end).replace(/\s+/g, " ").trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

/** Find matching closing delimiter in `codeOnly` starting at the opening `(`, `[`, or `{`. */
export function findMatchingClose(codeOnly, openIndex) {
  const open = codeOnly[openIndex];
  const close = open === "{" ? "}" : open === "(" ? ")" : "]";
  let depth = 1;
  for (let i = openIndex + 1; i < codeOnly.length; i++) {
    if (codeOnly[i] === open) depth++;
    else if (codeOnly[i] === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return codeOnly.length - 1;
}

/** Split top-level call arguments in `codeOnly` starting at the opening `(`; returns `{ end, args: [{ start, end }] }`. */
export function parseCallArgs(codeOnly, openParenIndex) {
  let depth = 1;
  let argStart = openParenIndex + 1;
  const args = [];
  for (let i = openParenIndex + 1; i < codeOnly.length; i++) {
    const ch = codeOnly[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        if (codeOnly.slice(argStart, i).trim()) args.push({ start: argStart, end: i });
        return { end: i, args };
      }
    } else if (ch === "," && depth === 1) {
      args.push({ start: argStart, end: i });
      argStart = i + 1;
    }
  }
  return null;
}

/** Return `{ start, end }` of the nearest enclosing `{...}` block around `pos` (or the whole file if top-level). */
export function enclosingScope(codeOnly, pos) {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    if (codeOnly[i] === "}") depth++;
    else if (codeOnly[i] === "{") {
      if (depth === 0) return { start: i, end: findMatchingClose(codeOnly, i) };
      depth--;
    }
  }
  return { start: 0, end: codeOnly.length };
}

/** Whether `segment` declares `varName` at top-level of that segment (including comma-separated `let a = 0, spy;`). */
function declaresVar(segment, varName) {
  let depth = 0;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "{" || ch === "(" || ch === "[") { depth++; continue; }
    if (ch === "}" || ch === ")" || ch === "]") { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    if (i > 0 && /[\w$]/.test(segment[i - 1])) continue;
    const kw = segment.slice(i).match(/^(?:const|let|var)\s+/);
    if (!kw) continue;
    let j = i + kw[0].length;
    let stmtDepth = 0;
    let expectName = true;
    while (j < segment.length) {
      const c = segment[j];
      if (c === "{" || c === "(" || c === "[") { stmtDepth++; j++; continue; }
      if (c === "}" || c === ")" || c === "]") { stmtDepth = Math.max(0, stmtDepth - 1); j++; continue; }
      if (stmtDepth === 0 && (c === ";" || c === "\n")) break;
      if (stmtDepth === 0 && c === ",") { expectName = true; j++; continue; }
      if (stmtDepth === 0 && expectName) {
        if (/\s/.test(c)) { j++; continue; }
        const id = segment.slice(j).match(/^([A-Za-z_$][\w$]*)/);
        if (id) {
          if (id[1] === varName) return true;
          j += id[0].length;
          expectName = false;
          continue;
        }
        expectName = false;
      }
      j++;
    }
    i = j;
  }
  return false;
}

/** Whether the `{` at `bracePos` opens a `describe(...)` callback or function body. */
function isDescribeOrFunctionScope(codeOnly, bracePos) {
  const before = codeOnly.slice(Math.max(0, bracePos - 120), bracePos);
  return /(?:=>|\bfunction\b[^;{}]*\))\s*$/.test(before);
}

/**
 * Walk outward through enclosing `{...}` scopes to find the scope that declares `varName`.
 * When `varName` is undeclared in all enclosing scopes, cap the fallback to the nearest enclosing
 * `describe`/function scope (never the whole file) so sibling `describe` blocks stay isolated.
 */
export function findDeclarationScope(codeOnly, pos, varName) {
  let cursor = pos;
  let nearestFnScope = null;
  let nearestScope = null;
  while (cursor > 0) {
    const scope = enclosingScope(codeOnly, cursor);
    if (!nearestScope && scope.start > 0) nearestScope = scope;
    if (!nearestFnScope && scope.start > 0 && isDescribeOrFunctionScope(codeOnly, scope.start)) {
      nearestFnScope = scope;
    }
    const innerStart = scope.start > 0 ? scope.start + 1 : 0;
    if (declaresVar(codeOnly.slice(innerStart, pos), varName)) return scope;
    if (scope.start === 0) return nearestFnScope ?? nearestScope ?? scope;
    cursor = scope.start;
  }
  return { start: 0, end: codeOnly.length };
}

/** Whether the line at 0-based `index`, or the comment lines immediately above it, matches `marker`. */
export function hasLineMarker(rawLines, index, marker) {
  if (index < 0 || index >= rawLines.length) return false;
  if (marker.test(rawLines[index])) return true;
  for (let above = index - 1; above >= 0 && /^\s*(?:\/\/|#|\/?\*|\*)/.test(rawLines[above]); above--) {
    if (marker.test(rawLines[above])) return true;
  }
  return false;
}

/** End offset of an arrow function body starting at `bodyStart` in `codeOnly`. */
export function arrowBodyEnd(codeOnly, bodyStart) {
  if (codeOnly[bodyStart] === "{") return findMatchingClose(codeOnly, bodyStart) + 1;
  let depth = 0;
  let end = bodyStart;
  for (; end < codeOnly.length; end++) {
    const ch = codeOnly[end];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === ";" || ch === "\n")) break;
  }
  return end;
}
