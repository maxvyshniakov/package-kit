// Migration drift check (`package-kit migrate --check`) and template sync
// (`package-kit migrate --sync`): catches recurring package-kit@2.0.0 migration
// issues in consumer repositories:
//   - stale AGENTS.md and docs/agents/** references to removed 1.x commands/hooks;
//   - scripts/run-leased.mjs drifting from the shipped templates/run-leased.mjs;
//   - missing explicit release.slots or unleased browser verification scripts.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CONFIG_FILE } from "./config.mjs";
import { gitResult } from "./git.mjs";

export const RUN_LEASED_TEMPLATE_PATH = fileURLToPath(new URL("../templates/run-leased.mjs", import.meta.url));
export const CONSUMER_RUN_LEASED_PATH = "scripts/run-leased.mjs";

const normalizeNewlines = text => text.replaceAll("\r\n", "\n");

export function readRunLeasedTemplate() {
  return normalizeNewlines(fs.readFileSync(RUN_LEASED_TEMPLATE_PATH, "utf8"));
}

const STALE_DOC_RULES = [
  {
    pattern: /\.githooks\/lane-check\b/,
    message: "stale reference to removed .githooks/lane-check; Lanefather manages verification hooks via `lanefather hooks sync`",
  },
  {
    pattern: /\bpackage-kit\s+verify\b/,
    message: "stale reference to removed `package-kit verify`; use `lanefather verify` or `bun run verify`",
  },
  {
    pattern: /\bpackage-kit\s+lane-check\b|\bpackage-kit-lane\b/,
    message: "stale reference to removed `package-kit lane-check` / `package-kit-lane`; Lanefather owns lane checks (`lanefather verify`)",
  },
  {
    pattern: /\bpackage-kit\s+pre-push\b/,
    message: "stale reference to removed `package-kit pre-push`; run `lanefather hooks sync` for `.githooks/pre-push`",
  },
  {
    pattern: /\bpackage-kit\s+heavy\b/,
    message: "stale reference to removed `package-kit heavy`; use `slotfather run` or `node scripts/run-leased.mjs`",
  },
  {
    pattern: /`package-kit\s+checks\b/,
    message: "stale reference to removed `package-kit checks`; browser workflows use `actions/browser-checks` directly",
  },
  {
    pattern: /\bpackage-kit\s+verified-tree\b/,
    message: "stale reference to removed `package-kit verified-tree`; use `verified-tree.yml` or `actions/verified-tree`",
  },
  {
    pattern: /\bpackage-kit\s+(?:file-budget|serve|friction)\b/,
    message: "stale reference to removed package-kit command (`file-budget`, `serve`, or `friction`)",
  },
  {
    pattern: /\brepo-kit\.config\.mjs\b|@maxvyshniakov\/repo-kit\b/,
    message: "stale pre-rename reference to repo-kit; use `@maxvyshniakov/package-kit` and `package-kit.config.mjs`",
  },
];

const HOOKS_SYNC_RE = /\bpackage-kit\s+hooks\s+sync\b/;
const LANEFATHER_HOOKS_SYNC_RE = /\blanefather\s+hooks\s+sync\b/;
const LANEFATHER_HOOKS_RE = /\b(?:pre-push|reference-transaction)\b/;
const NEGATION_RE = /\b(?:never|not|does\s+not|doesn't|no\s+longer|only\s+`?commit-msg`?|instead\s+of)\b/i;

/** Checks one agent markdown document for stale package-kit@1 references. */
export function staleAgentDocIssues(filePath, content) {
  const issues = [];
  const lines = normalizeNewlines(content).split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    for (const rule of STALE_DOC_RULES) {
      if (rule.pattern.test(line) && !NEGATION_RE.test(line)) {
        issues.push(`${filePath}:${index + 1}: ${rule.message}`);
      }
    }
  }
  // Check paragraphs for `package-kit hooks sync` claiming pre-push or
  // reference-transaction ownership (handling line wraps while respecting sentence boundaries).
  let paragraphStart = 0;
  let paragraphLines = [];
  const flushParagraph = () => {
    if (!paragraphLines.length) return;
    const joined = paragraphLines.join(" ");
    if (HOOKS_SYNC_RE.test(joined) && LANEFATHER_HOOKS_RE.test(joined)) {
      const clauses = joined.split(/(?<=[.!?])\s+|;\s+|\)\.\s+/);
      for (const clause of clauses) {
        if (
          HOOKS_SYNC_RE.test(clause)
          && LANEFATHER_HOOKS_RE.test(clause)
          && !LANEFATHER_HOOKS_SYNC_RE.test(clause)
          && !NEGATION_RE.test(clause)
        ) {
          const matchLine = paragraphLines.findIndex(line => HOOKS_SYNC_RE.test(line));
          const lineNo = paragraphStart + (matchLine >= 0 ? matchLine : 0) + 1;
          issues.push(
            `${filePath}:${lineNo}: \`package-kit hooks sync\` only manages \`.githooks/commit-msg\` in 2.0.0; \`lanefather hooks sync\` owns \`.githooks/pre-push\` and \`.githooks/reference-transaction\``,
          );
          break;
        }
      }
    }
    paragraphLines = [];
  };
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].trim()) {
      flushParagraph();
      paragraphStart = index + 1;
    } else {
      if (!paragraphLines.length) paragraphStart = index;
      paragraphLines.push(lines[index]);
    }
  }
  flushParagraph();
  return issues;
}

/** Checks a consumer's scripts/run-leased.mjs against the canonical template. */
export function runLeasedIssues(content, { template = readRunLeasedTemplate(), file = CONSUMER_RUN_LEASED_PATH } = {}) {
  const normalized = normalizeNewlines(content);
  if (normalized === normalizeNewlines(template)) return [];
  const missing = [];
  if (!normalized.includes("--label")) missing.push("--label");
  for (const envVar of [
    "PACKAGE_KIT_SLOT_LABEL",
    "PACKAGE_KIT_SLOT_WAIT",
    "PACKAGE_KIT_SLOT_PRIORITY",
    "PACKAGE_KIT_SLOT_TICKET",
    "PACKAGE_KIT_SLOT_META",
    "PACKAGE_KIT_SLOT_YIELDABLE",
  ]) {
    if (!normalized.includes(envVar)) missing.push(envVar);
  }
  if (!/\.on\(\s*["']error["']/.test(normalized) || !/\b127\b/.test(normalized)) {
    missing.push("ENOENT -> exit 127");
  }
  if (!normalized.includes("SLOTFATHER_LEASE")) missing.push("SLOTFATHER_LEASE");
  const importsLocalHelper = /(?:from|import)\s+["']\.\.?\/|require\(\s*["']\.\.?\//.test(normalized);
  const detail = !importsLocalHelper && missing.length ? ` (missing: ${missing.join(", ")})` : "";
  return [
    `${file}: differs from @maxvyshniakov/package-kit's canonical templates/run-leased.mjs${detail}; run \`package-kit migrate --sync\` or copy templates/run-leased.mjs`,
  ];
}

function skipQuotedString(source, start) {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return source.length;
}

function stripTemplateLiteral(source, start) {
  let out = "`";
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      out += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      out += "`";
      return { text: out, end: i + 1 };
    }
    if (ch === "$" && source[i + 1] === "{") {
      out += "${";
      const expr = stripJsRange(source, i + 2, true);
      out += expr.text;
      i = expr.end;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: out, end: source.length };
}

function stripJsRange(source, start, stopAtBrace) {
  let out = "";
  let i = start;
  let braceDepth = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      const end = skipQuotedString(source, i);
      out += source.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "`") {
      const tpl = stripTemplateLiteral(source, i);
      out += tpl.text;
      i = tpl.end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i = Math.min(source.length, i + 2);
      out += " ";
      continue;
    }
    if (stopAtBrace) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        if (braceDepth === 0) {
          out += "}";
          return { text: out, end: i + 1 };
        }
        braceDepth--;
      }
    }
    out += ch;
    i++;
  }
  return { text: out, end: i };
}

function stripJsComments(source) {
  return stripJsRange(source, 0, false).text;
}

function skipTemplateLiteral(source, start) {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && source[i + 1] === "{") {
      i = skipBalanced(source, i + 1, "{", "}");
      continue;
    }
    i++;
  }
  return source.length;
}

function skipBalanced(source, start, open, close) {
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(source, i);
      continue;
    }
    if (ch === "`") {
      i = skipTemplateLiteral(source, i);
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return -1;
}

function parseObjectLiteralProperties(body) {
  const entries = new Map();
  let hasSpread = false;
  const parts = [];
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(body, i);
      continue;
    }
    if (ch === "`") {
      i = skipTemplateLiteral(body, i);
      continue;
    }
    if (ch === "{") {
      const end = skipBalanced(body, i, "{", "}");
      i = end < 0 ? body.length : end;
      continue;
    }
    if (ch === "[") {
      const end = skipBalanced(body, i, "[", "]");
      i = end < 0 ? body.length : end;
      continue;
    }
    if (ch === "(") {
      const end = skipBalanced(body, i, "(", ")");
      i = end < 0 ? body.length : end;
      continue;
    }
    if (ch === ",") {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  parts.push(body.slice(start));

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    if (part.startsWith("...")) {
      hasSpread = true;
      continue;
    }
    const quoted = /^(["'])((?:\\.|(?!\1).)*)\1\s*:\s*([\s\S]*)$/.exec(part);
    if (quoted) {
      entries.set(quoted[2], quoted[3].trim());
      continue;
    }
    const keyed = /^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]*)$/.exec(part);
    if (keyed) {
      entries.set(keyed[1], keyed[2].trim());
      continue;
    }
    const shorthand = /^([A-Za-z_$][\w$]*)$/.exec(part);
    if (shorthand) {
      entries.set(shorthand[1], null);
      continue;
    }
    const method = /^(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(part);
    if (method) {
      entries.set(method[1], "<method>");
    }
  }
  return { entries, hasSpread };
}

function inspectReleaseConfigText(source) {
  if (typeof source !== "string") return { hasBrowser: false, hasSlots: null };
  const cleaned = stripJsComments(source);
  const exportMatch = /\bexport\s+default\s*\{/.exec(cleaned);
  if (!exportMatch) return { hasBrowser: false, hasSlots: null };
  const openBrace = exportMatch.index + exportMatch[0].length - 1;
  const closeEnd = skipBalanced(cleaned, openBrace, "{", "}");
  if (closeEnd < 0) return { hasBrowser: false, hasSlots: null };
  const rootBody = cleaned.slice(openBrace + 1, closeEnd - 1);
  const rootProps = parseObjectLiteralProperties(rootBody);
  if (!rootProps.entries.has("release")) {
    return { hasBrowser: false, hasSlots: rootProps.hasSpread ? null : false };
  }
  const releaseValue = rootProps.entries.get("release");
  if (typeof releaseValue !== "string" || !releaseValue.startsWith("{")) {
    return { hasBrowser: false, hasSlots: null };
  }
  const releaseEnd = skipBalanced(releaseValue, 0, "{", "}");
  if (releaseEnd < 0) return { hasBrowser: false, hasSlots: null };
  const releaseProps = parseObjectLiteralProperties(releaseValue.slice(1, releaseEnd - 1));
  const browserValue = releaseProps.entries.get("browser");
  const hasBrowser = typeof browserValue === "string" && (browserValue === "true" || browserValue.startsWith("["));
  const hasSlots = releaseProps.entries.has("slots") ? true : releaseProps.hasSpread ? null : false;
  return { hasBrowser, hasSlots };
}

const LANEFATHER_BROWSER_SUITE_RE = /\bsuites?\s*=\s*(?:\[[^\]]*["']browser["'][^\]]*\]|["']browser["'])/;
const MULTI_SLOT_SCRIPT_RE = /\b(?:run-leased\.mjs|slotfather\s+run\s+-n)\s+(?:all|[2-9]|[1-9]\d+)\b/;
const SELF_LEASE_TOKENS_RE = /\b(?:leaseSelf|runLeased|slotfather)\b/;
const LEADING_ENV_RE = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/;

function isLeasedCommand(command, { scripts = {}, readFile = () => null, visited = new Set() } = {}) {
  if (typeof command !== "string" || !command.trim()) return false;
  if (/\brun-leased\.mjs\b/.test(command)) return true;
  if (/\bslotfather\s+run\b/.test(command)) return true;
  if (/\blanefather\s+verify\b/.test(command)) return true;
  const stripped = command.trim().replace(LEADING_ENV_RE, "");
  const bunRunMatch = /^bun\s+run\s+([\w:./-]+)/.exec(stripped);
  if (bunRunMatch) {
    const target = bunRunMatch[1];
    if (!visited.has(target) && typeof scripts[target] === "string") {
      visited.add(target);
      if (isLeasedCommand(scripts[target], { scripts, readFile, visited })) return true;
    }
  }
  const scriptMatch = /\b(?:node|bun(?:\s+run)?)\s+(?:--[\w=-]+\s+)*([\w./-]+\.[cm]?[jt]s)\b/.exec(stripped);
  if (scriptMatch) {
    const source = readFile(scriptMatch[1]);
    if (typeof source === "string" && SELF_LEASE_TOKENS_RE.test(source)) return true;
  }
  return false;
}

/**
 * Checks release.slots and browser-step leasing configuration against
 * package.json, package-kit.config.mjs, and .lanefather.toml.
 */
export function releaseAndBrowserLeasingIssues({
  packageJson = null,
  rawConfig,
  rawConfigText,
  lanefatherToml = "",
  readFile = () => null,
} = {}) {
  const issues = [];
  const scripts = packageJson?.scripts ?? {};
  const hasVerifyBrowser = typeof scripts["verify:browser"] === "string" && scripts["verify:browser"].trim().length > 0;
  const textInspection = rawConfig === undefined ? inspectReleaseConfigText(rawConfigText) : null;
  const hasConfigBrowser = rawConfig !== undefined
    ? Boolean(rawConfig?.release?.browser)
    : textInspection.hasBrowser;
  const hasLanefatherBrowser = typeof lanefatherToml === "string" && LANEFATHER_BROWSER_SUITE_RE.test(lanefatherToml);
  const hasMultiSlotScript = Object.values(scripts).some(
    cmd => typeof cmd === "string" && MULTI_SLOT_SCRIPT_RE.test(cmd),
  );
  const needsExplicitReleaseSlots = hasVerifyBrowser || hasConfigBrowser || hasLanefatherBrowser || hasMultiSlotScript;
  const hasConfig = rawConfig !== undefined || typeof rawConfigText === "string";
  const hasExplicitReleaseSlots = rawConfig !== undefined
    ? rawConfig?.release?.slots !== undefined
    : textInspection.hasSlots;

  if (needsExplicitReleaseSlots && hasConfig && hasExplicitReleaseSlots === false) {
    issues.push(
      `${CONFIG_FILE}: release.slots is not set explicitly; set release.slots (e.g. release: { slots: 1 }) when browser or leased release verification is configured`,
    );
  }

  for (const scriptName of ["verify:browser", "check:browser"]) {
    const cmd = scripts[scriptName];
    if (typeof cmd !== "string" || !cmd.trim()) continue;
    if (/\bscripts\/run-leased\.mjs\b/.test(cmd) && readFile(CONSUMER_RUN_LEASED_PATH) === null) {
      issues.push(
        `package.json scripts["${scriptName}"]: references ${CONSUMER_RUN_LEASED_PATH}, which does not exist; run \`package-kit migrate --sync\``,
      );
    } else if (!isLeasedCommand(cmd, { scripts, readFile })) {
      issues.push(
        `package.json scripts["${scriptName}"]: runs browser checks without a Slotfather lease; wrap with \`node ${CONSUMER_RUN_LEASED_PATH} <slots> ...\` or self-lease via slotfather`,
      );
    }
  }

  return issues;
}

function collectAgentDocPaths(root) {
  const files = [];
  const rootAgents = path.join(root, "AGENTS.md");
  if (fs.existsSync(rootAgents) && fs.statSync(rootAgents).isFile()) files.push("AGENTS.md");
  const agentsDir = path.join(root, "docs", "agents");
  if (fs.existsSync(agentsDir) && fs.statSync(agentsDir).isDirectory()) {
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith(".md")) {
          files.push(path.relative(root, full).split(path.sep).join("/"));
        }
      }
    };
    walk(agentsDir);
  }
  return files;
}

async function loadRawConfig(root) {
  const file = path.join(root, CONFIG_FILE);
  if (!fs.existsSync(file)) return { rawConfig: undefined, rawConfigText: undefined };
  const rawConfigText = fs.readFileSync(file, "utf8");
  try {
    const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`);
    return { rawConfig: mod.default ?? {}, rawConfigText };
  } catch {
    return { rawConfig: undefined, rawConfigText };
  }
}

/** Runs all migration checks on a repository working tree; resolves to issue strings. */
export async function migrateIssues(root) {
  const issues = [];
  for (const rel of collectAgentDocPaths(root)) {
    const content = fs.readFileSync(path.join(root, rel), "utf8");
    issues.push(...staleAgentDocIssues(rel, content));
  }
  const runLeasedFile = path.join(root, CONSUMER_RUN_LEASED_PATH);
  if (fs.existsSync(runLeasedFile) && fs.statSync(runLeasedFile).isFile()) {
    issues.push(...runLeasedIssues(fs.readFileSync(runLeasedFile, "utf8")));
  }
  const manifestPath = path.join(root, "package.json");
  let packageJson = null;
  if (fs.existsSync(manifestPath)) {
    try { packageJson = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch { packageJson = null; }
  }
  const lanefatherPath = path.join(root, ".lanefather.toml");
  const lanefatherToml = fs.existsSync(lanefatherPath) ? fs.readFileSync(lanefatherPath, "utf8") : "";
  const { rawConfig, rawConfigText } = await loadRawConfig(root);
  const readFile = rel => {
    const full = path.join(root, rel);
    return fs.existsSync(full) && fs.statSync(full).isFile() ? fs.readFileSync(full, "utf8") : null;
  };
  issues.push(...releaseAndBrowserLeasingIssues({ packageJson, rawConfig, rawConfigText, lanefatherToml, readFile }));
  return issues;
}

/**
 * Runs all migration checks on an exact git commit `sha` (used by `release-gate`).
 * Historical commits without `package-kit.config.mjs` are skipped.
 */
export function commitMigrationIssues(root, sha, { env } = {}) {
  const showFile = rel => {
    const result = gitResult(root, ["show", `${sha}:${rel}`], { env, allowFailure: true });
    return result.status === 0 ? result.stdout : null;
  };
  const rawConfigText = showFile(CONFIG_FILE);
  if (rawConfigText === null) return [];

  const issues = [];
  const treeResult = gitResult(root, ["ls-tree", "-r", "--name-only", sha, "--", "AGENTS.md", "docs/agents"], {
    env,
    allowFailure: true,
  });
  if (treeResult.status === 0 && treeResult.stdout.trim()) {
    const docPaths = treeResult.stdout
      .trim()
      .split("\n")
      .filter(file => file === "AGENTS.md" || file.endsWith(".md"))
      .sort();
    for (const rel of docPaths) {
      const content = showFile(rel);
      if (content !== null) issues.push(...staleAgentDocIssues(rel, content));
    }
  }

  const runLeasedContent = showFile(CONSUMER_RUN_LEASED_PATH);
  if (runLeasedContent !== null) {
    issues.push(...runLeasedIssues(runLeasedContent));
  }

  const manifestText = showFile("package.json");
  let packageJson = null;
  if (manifestText !== null) {
    try { packageJson = JSON.parse(manifestText); } catch { packageJson = null; }
  }
  const lanefatherToml = showFile(".lanefather.toml") ?? "";
  issues.push(...releaseAndBrowserLeasingIssues({
    packageJson,
    rawConfigText,
    lanefatherToml,
    readFile: showFile,
  }));
  return issues;
}

/** Copies the canonical templates/run-leased.mjs into `scripts/run-leased.mjs`. */
export function syncRunLeasedTemplate(root) {
  const template = readRunLeasedTemplate();
  const target = path.join(root, CONSUMER_RUN_LEASED_PATH);
  const existing = fs.existsSync(target) ? normalizeNewlines(fs.readFileSync(target, "utf8")) : null;
  if (existing === template) return { path: CONSUMER_RUN_LEASED_PATH, changed: false };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, template, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
  return { path: CONSUMER_RUN_LEASED_PATH, changed: true };
}
