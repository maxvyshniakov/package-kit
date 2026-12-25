// Consumer rules over an application's own sources (opt-in, testHygiene.consumer):
//   eslint-disable-reason  an `eslint-disable*` comment without ESLint's `-- <reason>`
//   package-override       a reach-in to a package's internals: a `[data-slot=...]` selector, a private
//                          package custom property (`--sk-*`), or `!important`, unless marked
//                          `UPSTREAM(owner/repo#N)` for a third-party package
import { matcher } from "./glob.mjs";
import { collapseSnippet, findMatchingClose, lineAt, maskJs } from "./test-hygiene-lex.mjs";

export const CONSUMER_RULES = ["eslint-disable-reason", "package-override"];

export const CONSUMER_HINTS = {
  "eslint-disable-reason": "Fix the lint finding, or say why the rule is wrong here: `// eslint-disable-next-line <rule> -- <reason>`.",
  "package-override": "Use the package's props, tokens or documented hooks (list documented or own ones in testHygiene.publicHooks), fix an owned package at its source, or mark a third-party workaround with `UPSTREAM(owner/repo#N)`.",
};

export const CONSUMER_DEFAULTS = {
  consumerBaseline: "consumer-hygiene-baseline.json",
  consumerFiles: ["**/*.{css,scss,less,js,mjs,cjs,ts,tsx,jsx,mts,cts}"],
  consumerExclude: ["**/node_modules/**", "**/dist/**", "**/fixtures/**"],
  publicHooks: [],
  privateProperties: ["--sk-*"],
  ownedOwners: ["maxvyshniakov"],
};

export const isStylesheet = file => /\.(?:css|scss|less)$/.test(file);

/** The span of each comment, from the JS mask: only a comment's own slashes are blanked there. */
function jsComments(text, noComments) {
  const comments = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "/" || noComments[i] !== " ") continue;
    const block = text[i + 1] === "*";
    const close = text.indexOf(block ? "*/" : "\n", i + 2);
    const end = close === -1 ? text.length : close + (block ? 2 : 0);
    comments.push({ start: i, end });
    i = end - 1;
  }
  return comments;
}

/**
 * maskJs for stylesheets: the same two same-length strings, and the comments' spans. The braces of an
 * interpolation (`#{$gap}`, `@{name}`, a template's `${gap}`) are blanked in `codeOnly`: they open no block.
 */
function maskCss(text, lineComments) {
  const noComments = [...text.split("")];
  const codeOnly = [...noComments];
  const comments = [];
  const interpolations = []; // per open brace, whether it interpolates
  const blank = (target, start, end) => {
    for (let i = start; i < end; i++) if (target[i] !== "\n") target[i] = " ";
  };
  for (let i = 0; i < text.length; i++) {
    const block = text.startsWith("/*", i);
    // `//` after a colon is a URL's.
    if (block || (lineComments && text.startsWith("//", i) && text[i - 1] !== ":")) {
      const close = text.indexOf(block ? "*/" : "\n", i + 2);
      const end = close === -1 ? text.length : close + (block ? 2 : 0);
      blank(noComments, i, end);
      blank(codeOnly, i, end);
      comments.push({ start: i, end });
      i = end - 1;
    } else if (text[i] === '"' || text[i] === "'") {
      let end = i + 1;
      while (end < text.length && text[end] !== text[i] && text[end] !== "\n") end += text[end] === "\\" ? 2 : 1;
      blank(codeOnly, i + 1, Math.min(end, text.length));
      i = end;
    } else if (text[i] === "{") {
      interpolations.push(/[#@$]/.test(text[i - 1] ?? ""));
      if (interpolations.at(-1)) codeOnly[i] = " ";
    } else if (text[i] === "}" && interpolations.pop()) codeOnly[i] = " ";
  }
  return { noComments: noComments.join(""), codeOnly: codeOnly.join(""), comments };
}

// ---- eslint-disable-reason --------------------------------------------------

const DISABLE = /^\/[/*]\s*eslint-disable(?:-next-line|-line)?(?![\w-])/;
// ESLint's own separator, then a reason with at least one letter or digit.
const REASON = /\s-{2,}\s[\s\S]*[\p{L}\p{N}]/u;

export function eslintDisableFindings(text, masked = maskJs(text)) {
  return jsComments(text, masked.noComments)
    .map(({ start, end }) => ({ start, end, body: text.slice(start, end) }))
    .filter(({ body }) => DISABLE.test(body) && !REASON.test(body))
    .map(({ start, end }) => ({ line: lineAt(text, start), text: `eslint-disable without a reason: ${collapseSnippet(text, start, end)}` }));
}

// ---- package-override -------------------------------------------------------

// `[data-slot="x"]`, `[data-slot^=x]`, and Tailwind's `data-[slot=x]:`. The name is empty when it is computed.
const SLOT = /(?:\[\s*data-slot|\bdata-\[\s*slot)\s*[~|^$*]?=\s*[\\"']*([\w-]*)/g;
const PROPERTY = /(?<![\w-])--[A-Za-z_][\w-]*/g;
const IMPORTANT = /!\s*important\b/gi;
// A JS string may be prose ("Saved! Important: reload."): with a space it is CSS only where the declaration ends.
const IMPORTANT_IN_JS = /!(?:important\b|[ \t]+important[ \t]*[;}])/gi;
const UPSTREAM = /\bUPSTREAM\(([\w.-]+)\/[\w.-]+#\d+\)/g;

const lineStart = (text, offset) => text.lastIndexOf("\n", offset - 1) + 1;
const lineEnd = (text, offset) => {
  const end = text.indexOf("\n", offset);
  return end === -1 ? text.length : end;
};

/**
 * What a stylesheet marker excuses. Trailing code: its line. On its own: the next declaration, or the next
 * rule with its block; above a block that holds further rules (`@layer`, nesting), only that block's prelude.
 */
function cssMarkerSpan(codeOnly, { start, end }) {
  if (codeOnly.slice(lineStart(codeOnly, start), start).trim()) return [lineStart(codeOnly, start), lineEnd(codeOnly, end)];
  const stop = codeOnly.slice(end).search(/[;{}]/);
  if (stop === -1) return [start, codeOnly.length];
  const at = end + stop;
  if (codeOnly[at] !== "{") return [start, at];
  const close = findMatchingClose(codeOnly, at);
  return [start, codeOnly.slice(at + 1, close).includes("{") ? at : close];
}

/**
 * What a JS marker excuses: its line when it trails code, otherwise the next line holding code; and all of a
 * string or template literal that opens on that line.
 */
function jsMarkerSpan(noComments, literals, { start, end }) {
  const withLiterals = (from, to) => [from, literals.reduce((last, literal) => (literal.start >= from && literal.start < to ? Math.max(last, literal.end) : last), to)];
  const from = lineStart(noComments, start);
  // `{/* ... */}` is a JSX comment: its braces are not code.
  const isCode = (a, b) => /[^\s{}]/.test(noComments.slice(a, b));
  if (isCode(from, start)) return withLiterals(from, lineEnd(noComments, end));
  let to = lineEnd(noComments, end);
  let lineFrom = from;
  while (to < noComments.length && !isCode(lineFrom, to)) {
    lineFrom = to + 1;
    to = lineEnd(noComments, lineFrom);
  }
  return withLiterals(from, to);
}

/** The CSS comments inside template literals, each with what it excuses there, as in a stylesheet. */
function templateMarkers(strings, literals) {
  return literals.filter(({ start }) => strings[start] === "`").flatMap(({ start, end }) => {
    const { codeOnly, comments } = maskCss(strings.slice(start + 1, end - 1), false);
    return comments.map(comment => ({
      start: comment.start + start + 1,
      end: comment.end + start + 1,
      span: cssMarkerSpan(codeOnly, comment).map(offset => offset + start + 1),
    }));
  });
}

/** Every reach-in of one application source file, in order. */
export function packageOverrideFindings(file, text, settings = {}, masked = null) {
  const { publicHooks, privateProperties, ownedOwners } = { ...CONSUMER_DEFAULTS, ...settings };
  const isPublic = matcher(publicHooks, [], "testHygiene.publicHooks");
  const isPrivate = matcher(privateProperties, [], "testHygiene.privateProperties");
  const owned = new Set(ownedOwners.map(owner => owner.toLowerCase()));

  const css = isStylesheet(file);
  const mask = css ? maskCss(text, !file.endsWith(".css")) : masked ?? maskJs(text);
  const { noComments, codeOnly, strings, literals } = mask;
  // In JS, CSS lives in strings: a regex, JSX text and code (`ready && !important`) hold none.
  const source = css ? noComments : strings;
  const isMarker = ({ start, end }) => [...text.slice(start, end).matchAll(UPSTREAM)].some(([, owner]) => !owned.has(owner.toLowerCase()));
  const excused = css
    ? mask.comments.filter(isMarker).map(comment => cssMarkerSpan(codeOnly, comment))
    : [
      ...jsComments(text, noComments).filter(isMarker).map(comment => jsMarkerSpan(noComments, literals, comment)),
      ...(text.includes("UPSTREAM(") ? templateMarkers(strings, literals).filter(isMarker).map(({ span }) => span) : []),
    ];

  const found = [];
  const add = (index, what) => {
    if (excused.some(([start, end]) => index >= start && index < end)) return;
    found.push({ index, line: lineAt(text, index), text: `${what}: ${collapseSnippet(text, lineStart(text, index), lineEnd(text, index))}` });
  };
  for (const match of source.matchAll(SLOT)) {
    if (!match[1] || !isPublic(match[1])) add(match.index, "data-slot selector");
  }
  for (const match of source.matchAll(PROPERTY)) {
    if (isPrivate(match[0]) && !isPublic(match[0])) add(match.index, `private property ${match[0]}`);
  }
  for (const match of source.matchAll(css ? IMPORTANT : IMPORTANT_IN_JS)) {
    if (css && codeOnly[match.index] !== "!") continue; // A stylesheet's string holds text.
    add(match.index, "!important");
  }
  return found.sort((a, b) => a.index - b.index).map(({ line, text: message }) => ({ line, text: message }));
}
