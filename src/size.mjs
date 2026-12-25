// `package-kit size` and what `package-kit release` does with bundle sizes.
// Every command is a no-op or an error without `size` in package-kit.config.mjs,
// and `release` then behaves as if this file did not exist.
//
//   package-kit size [--json] [--warn-gone]    composition gate, jump check and size report; build first
//   package-kit size --init                    reference sizes for new bundles, none for removed ones
//   package-kit size --record-audit [--issue=<n>] [--date=YYYY-MM-DD]
//                                              today's sizes are the audited ones
//
// package-kit.config.mjs:
//   size: {
//     bundles: { "button-only": { source: entry => `import { Button } from ${JSON.stringify(entry)}; ...`, allowedPackages: ["clsx"] } },
//     externals: ["react", "react-dom"],
//   }
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { SECTION_NAMES } from "./changelog.mjs";
import { readJson, releasedPackages } from "./config.mjs";
import { gitRunner } from "./git.mjs";
import { client as githubClient, repositoryOf } from "./github.mjs";
import { AUDIT_LIMIT, auditCandidates, auditedBaseline, checkSizes, compositionFailures, initBaseline, isDate, JUMP_LIMIT, percent, releaseBaseline, releaseLines, signed } from "./size-check.mjs";
import { measureBundles, measureExports } from "./size-measure.mjs";
import { resolveToken } from "./token.mjs";

export { bundledPackages, compositionFailures, matchesModule } from "./size-check.mjs";
export { measureBundles } from "./size-measure.mjs";

export const AUDIT_LABEL = "audit";
export const AUDIT_TITLE = "Bundle size audit:";

const today = (now = new Date()) => [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, "0")).join("-");

/** config.size with its defaults and the package it measures, or null when the repository has no size gate. */
export function sizeOptions(config) {
  if (!config.size) return null;
  const { bundles, externals = [], baseline = "size-baseline.json", build = ["bun", "run", "build"], jump, audit } = config.size;
  const released = releasedPackages(config.root);
  const name = config.size.package;
  const pkg = name ? released.find(candidate => candidate.name === name) : released.length === 1 ? released[0] : undefined;
  if (!pkg) throw new Error(name ? `size.package: ${name} is not released here` : `size.package must name one of ${released.map(({ name: each }) => each).join(", ")}`);
  const limit = (value, fallback) => (value === false ? null : { ...fallback, ...value });
  return {
    root: config.root, pkg, bundles, externals, build,
    baselineFile: path.join(config.root, baseline),
    baselineName: baseline,
    jump: limit(jump, JUMP_LIMIT),
    audit: limit(audit, AUDIT_LIMIT),
  };
}

export function measureSizes({ root, pkg, bundles, externals }) {
  return { externals, consumers: measureBundles(pkg, { root, bundles, externals }), entries: measureExports(pkg) };
}

const readBaseline = file => (fs.existsSync(file) ? readJson(file) : null);
const writeBaseline = (file, baseline) => fs.writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);

export function parseSizeArgs(args) {
  const options = { json: false, warnGone: false, init: false, recordAudit: false, issue: null, date: null };
  for (const arg of args) {
    if (arg === "--json") options.json = true;
    else if (arg === "--warn-gone") options.warnGone = true;
    else if (arg === "--init") options.init = true;
    else if (arg === "--record-audit") options.recordAudit = true;
    else if (/^--issue=[1-9]\d*$/.test(arg)) options.issue = Number(arg.slice("--issue=".length));
    else if (arg.startsWith("--date=") && isDate(arg.slice("--date=".length))) options.date = arg.slice("--date=".length);
    else throw new Error(`size: unknown argument ${arg} (known: --json, --warn-gone, --init, --record-audit, --issue=<n>, --date=YYYY-MM-DD)`);
  }
  if (options.init && options.recordAudit) throw new Error("size: --init and --record-audit are separate steps");
  if ((options.issue || options.date) && !options.recordAudit) throw new Error("size: --issue and --date belong to --record-audit");
  return options;
}

function printReport({ bundles, warnings }, measured, baseline) {
  console.log(`Bundles${measured.externals.length ? ` (without ${measured.externals.join(", ")})` : ""}:`);
  for (const [name, { bytes, gzipBytes, lazyBytes, referenceBytes, jump, grew }] of Object.entries(bundles)) {
    const change = referenceBytes ? ` (${signed(bytes - referenceBytes)} B / ${percent(bytes, referenceBytes)} vs ${baseline.release})` : "";
    console.log(`  ${name}: ${bytes} B${change}, gzip ${gzipBytes} B${lazyBytes ? `, lazy ${lazyBytes} B` : ""}${jump === "covered" ? ", jump note accepted" : ""}`);
    if (grew?.length) console.log(`    grew most: ${grew.map(({ module, delta }) => `${module} +${delta} B`).join(", ")}`);
  }
  console.log("Exports as built (report only):");
  for (const [name, { bytes, gzipBytes }] of Object.entries(measured.entries)) {
    const reference = baseline?.entries?.[name]?.bytes;
    console.log(`  ${name}: ${bytes} B${reference ? ` (${signed(bytes - reference)} B)` : ""}, gzip ${gzipBytes} B`);
  }
  for (const warning of warnings) console.warn(`  warning: ${warning}`);
}

/** `package-kit size`; resolves to the exit code. */
export async function runSize(config, args = []) {
  const { json, warnGone, init, recordAudit, issue, date } = parseSizeArgs(args);
  const options = sizeOptions(config);
  if (!options) throw new Error("package-kit.config.mjs has no size section");
  const { pkg, bundles, jump, baselineFile, baselineName } = options;
  const baseline = readBaseline(baselineFile);
  const measured = measureSizes(options);

  if (init || recordAudit) {
    // Neither may write sizes of a bundle that holds what it must not.
    const failures = Object.entries(measured.consumers).flatMap(([name, actual]) => compositionFailures(name, actual, bundles[name]));
    if (recordAudit && !baseline) failures.push(`${baselineName} does not exist; run package-kit size --init first`);
    const tracked = baseline?.openAudit?.issue;
    if (recordAudit && issue && tracked && issue !== tracked) failures.push(`${baselineName} tracks issue #${tracked}, not #${issue}`);
    if (failures.length) return printFailures("Size baseline not written", failures);
    if (recordAudit) {
      const next = auditedBaseline(measured, baseline, { issue, date: date ?? today() });
      writeBaseline(baselineFile, next);
      console.log(`${baselineName}: recorded the audit of ${next.lastAudit.date}${next.lastAudit.issue ? `; close issue #${next.lastAudit.issue}, a release is refused while it is open` : ""}`);
      return 0;
    }
    const next = initBaseline(measured, baseline, { version: pkg.version, date: today() });
    writeBaseline(baselineFile, next.baseline);
    console.log(`${baselineName}: added ${next.added.join(", ") || "nothing"}; dropped ${next.dropped.join(", ") || "nothing"}`);
    return 0;
  }

  const result = checkSizes(measured, baseline, { bundles, jump, warnGone });
  if (json) {
    console.log(JSON.stringify({ passed: !result.failures.length, release: baseline?.release ?? null, ...result, entries: measured.entries }, null, 2));
    return result.failures.length ? 1 : 0;
  }
  printReport(result, measured, baseline);
  if (result.failures.length) return printFailures("Size check failed", result.failures);
  console.log("Size check passed.");
  return 0;
}

function printFailures(label, failures) {
  console.error(`${label} (${failures.length}):`);
  for (const failure of failures) console.error(`  ${failure}`);
  return 1;
}

/** A release's changelog body with `lines` at the end of its "### Changed", which is added in its place when missing. */
export function withChangedLines(body, lines) {
  const rows = body.split("\n");
  const headings = rows.flatMap((row, index) => (row.startsWith("### ") ? [{ name: row.slice(4), index }] : []));
  const changed = headings.find(({ name }) => name === "Changed");
  const later = changed
    ? headings.find(({ index }) => index > changed.index)
    : headings.find(({ name }) => SECTION_NAMES.indexOf(name) > SECTION_NAMES.indexOf("Changed"));
  const end = later?.index ?? rows.length;
  const before = rows.slice(0, end).join("\n").trimEnd();
  const added = changed ? lines.join("\n") : `### Changed\n\n${lines.join("\n")}`;
  // A list continues right after its last entry; a bare heading or a new section needs a blank line.
  const gap = !before ? "" : changed && !before.endsWith("### Changed") ? "\n" : "\n\n";
  return [`${before}${gap}${added}`, rows.slice(end).join("\n")].filter(Boolean).join("\n\n");
}

function auditBody({ version, candidates, lastAudit, limit, baselineName }) {
  return [
    `Release ${version} is ${limit.percent}% or more (and at least ${limit.bytes} B) above the audit of ${lastAudit.date}${lastAudit.issue ? ` (#${lastAudit.issue})` : ""}:`,
    "",
    ...candidates.map(({ name, bytes, auditBytes }) => `- \`${name}\`: ${bytes} B, was ${auditBytes} B (${percent(bytes, auditBytes)})`),
    "",
    "- Remove dead, duplicated and needlessly eager code. Do not compact readable code.",
    `- Then, also when nothing was found, build, run \`package-kit size --record-audit --issue=<this issue>\`, commit \`${baselineName}\` and close this issue.`,
    "- The next release is refused while this issue is open.",
  ].join("\n");
}

/**
 * What a release needs from the size gate, decided before anything is written.
 * Builds and measures, and resolves to null (no gate, or its package is not in
 * this release) or { failures, lines, openAudit() }. `openAudit` opens the audit
 * issue when one is due and resolves to a function that writes the baseline;
 * run it before the release's own files, so that a GitHub failure leaves the
 * working tree as it was.
 */
export async function prepareSizeRelease(config, { released, date, fetch: fetcher, token = () => resolveToken().token, measure = measureSizes, build = runBuild }) {
  if (!config.size) return null;
  const options = sizeOptions(config);
  const { root, pkg, bundles, jump, audit, baselineFile, baselineName } = options;
  const version = released.find(entry => entry.name === pkg.name)?.version;
  if (!version) return null;

  let github;
  const issues = () => {
    if (github) return github;
    const value = token();
    if (!value) throw new Error(`the size audit needs GitHub: export GITHUB_TOKEN with a token that may read and write issues, or run gh auth login`);
    return github = githubClient({ token: value, repository: () => repositoryOf(gitRunner(root)("remote", "get-url", "origin")), ...(fetcher ? { fetch: fetcher } : {}) });
  };

  const baseline = readBaseline(baselineFile);
  if (!baseline) return { failures: [`${baselineName} does not exist; run package-kit size --init and commit it`] };
  const failures = [];
  if (audit) {
    // The tracked issue is open, or recorded: audited, but nobody saw it closed yet. Once this
    // sees it closed, the release forgets it (releaseBaseline).
    const { issue, openedByRelease, recorded } = baseline.openAudit ?? {};
    if (issue && (await issues().issue(issue)).state === "open") {
      failures.push(`size audit issue #${issue}${openedByRelease ? `, opened by release ${openedByRelease},` : ""} is open. `
        + (recorded ? "Its audit is recorded; close it" : `Finish the audit, run package-kit size --record-audit --issue=${issue}, and close it`));
    }
    // No use building for a release that is refused.
    if (failures.length) return { failures };
  }

  if (options.build) build(options);
  const measured = await measure(options);
  failures.push(...checkSizes(measured, baseline, { bundles, jump }).failures);
  const candidates = auditCandidates(measured, baseline, audit);
  // Fails here, not after the cut, when GitHub cannot be reached.
  const open = !failures.length && candidates.length ? await issues().openIssues(AUDIT_LABEL) : [];

  return {
    failures,
    name: pkg.name,
    lines: releaseLines(measured, baseline),
    async openAudit() {
      let opened = null;
      if (candidates.length) {
        // A cut that was undone and repeated finds the issue it opened the first time.
        const issue = open.find(({ title }) => title.startsWith(`${AUDIT_TITLE} ${pkg.name}: `)) ?? await issues().createIssue({
          title: `${AUDIT_TITLE} ${pkg.name}: ${candidates.map(({ name }) => name).join(", ")}`,
          body: auditBody({ version, candidates, lastAudit: baseline.lastAudit, limit: audit, baselineName }),
          labels: [AUDIT_LABEL],
        });
        opened = { issue: issue.number, openedByRelease: version, date, bundles: candidates.map(({ name }) => name) };
        console.log(`Size audit due: ${issue.url}`);
      }
      return () => writeBaseline(baselineFile, releaseBaseline(measured, baseline, { version, date, openAudit: opened }));
    },
  };
}

function runBuild({ root, build: [command, ...args] }) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`size.build failed: ${[command, ...args].join(" ")}`);
}
