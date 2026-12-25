// The rules of the bundle-size gate: composition, jump notes, audits and the baseline.
import assert from "node:assert/strict";
import test from "node:test";

import { configIssues } from "../src/config.mjs";
import {
  AUDIT_LIMIT, auditCandidates, auditedBaseline, checkSizes, compositionFailures, grewPast, initBaseline, JUMP_LIMIT, releaseBaseline, releaseLines,
} from "../src/size-check.mjs";
import { parseSizeArgs, withChangedLines } from "../src/size.mjs";

const own = "/repo/dist/index.js";
const bundle = ({ bytes = 100_000, modules = { [own]: 60_000 }, lazyModules = {}, moduleBytes = { "dist/index.js": 60_000 } } = {}) =>
  ({ bytes, gzipBytes: Math.round(bytes / 3), lazyBytes: 0, modules, lazyModules, moduleBytes });
const measured = (consumers = { full: bundle() }) => ({ externals: ["react"], consumers, entries: { ".": { bytes: 200_000, gzipBytes: 50_000 } } });
const bundles = { full: { allowedPackages: ["clsx"] } };
const baselineOf = (sizes = measured(), extra = {}) => ({ ...releaseBaseline(sizes, null, { version: "0.2.0", date: "2026-01-10" }), ...extra });
const check = (sizes, baseline = baselineOf(), options = {}) => checkSizes(sizes, baseline, { bundles, ...options });

test("a bundle may hold only allowed packages, whether loaded with its entry or lazily", () => {
  const spec = { allowedPackages: ["clsx"], allowedLazyPackages: ["@scope/lazy"] };
  const at = pkg => `/repo/node_modules/.bun/${pkg.replace("/", "+")}@1.0.0/node_modules/${pkg}/index.js`;
  assert.deepEqual(compositionFailures("full", bundle({ modules: { [own]: 1, [at("clsx")]: 1 }, lazyModules: { [at("@scope/lazy")]: 1 } }), spec), []);

  const [added] = compositionFailures("full", bundle({ modules: { [own]: 1, [at("lodash")]: 1 } }), spec);
  assert.match(added, /Bundle "full" holds package\(s\) outside allowedPackages: lodash\. .*owner's decision/);
  const [lazily] = compositionFailures("full", bundle({ lazyModules: { [at("lodash")]: 1 } }), spec);
  assert.match(lazily, /loads package\(s\) lazily outside allowedLazyPackages: lodash/);
  // A package allowed only lazily may not load with the entry.
  const [eager] = compositionFailures("full", bundle({ modules: { [own]: 1, [at("@scope/lazy")]: 1 } }), spec);
  assert.match(eager, /outside allowedPackages: @scope\/lazy/);
  // Without a list nothing is allowed.
  assert.equal(compositionFailures("full", bundle({ modules: { [own]: 1, [at("clsx")]: 1 } }), {}).length, 1);
});

test("required, lazy, excluded and bounded modules and duplicate packages each fail", () => {
  const failures = (sizes, spec) => compositionFailures("full", bundle(sizes), { allowedPackages: ["dup"], ...spec });
  assert.match(failures({}, { requiredModules: ["/dist/button.js"] })[0], /lacks required module\(s\).*\/dist\/button\.js/);
  assert.match(failures({}, { lazyModules: ["/dist/index.js"] })[0], /loads lazy module\(s\) with its entry/);
  assert.deepEqual(failures({ lazyModules: { "/repo/dist/heavy.js": 1 } }, { lazyModules: ["/dist/heavy.js"] }), []);
  // Excluded means nowhere: not in a lazy chunk either, by file or by directory.
  assert.match(failures({ lazyModules: { "/repo/dist/menu/item.js": 1 } }, { excludedModules: ["/dist/menu/"] })[0], /holds excluded module\(s\): \/dist\/menu\/ /);
  assert.deepEqual(failures({ modules: { "/repo/dist/menu.jsx": 1 } }, { excludedModules: ["/dist/menu.js"] }), []);

  const table = { boundedModules: [{ pattern: "/repo/dist/table.js", maxBytes: 4_096 }] };
  assert.deepEqual(failures({ modules: { "/repo/dist/table.js": 4_096 } }, table), []);
  assert.match(failures({ modules: { "/repo/dist/table.js": 4_000 }, lazyModules: { "/repo/dist/table.js": 97 } }, table)[0], /holds 4097 B of .*above its limit of 4096 B/);

  const copies = { "/repo/node_modules/dup/a.js": 1, "/repo/node_modules/other/node_modules/dup/a.js": 1 };
  assert.match(failures({ modules: copies })[0], /several copies of dup \(2\)/);
  assert.match(compositionFailures("full", { bytes: 1 }, {})[0], /measured without its modules/);
});

test("a jump needs both the percentage and the bytes", () => {
  assert.equal(grewPast(105_000, 100_000, JUMP_LIMIT), false);
  assert.equal(grewPast(105_001, 100_000, JUMP_LIMIT), true);
  assert.equal(grewPast(105_000, 100_000, AUDIT_LIMIT, { inclusive: true }), true);
  assert.equal(grewPast(14_999, 10_000, JUMP_LIMIT), false);
  assert.equal(grewPast(15_000, 10_000, JUMP_LIMIT), true);
});

test("a jump fails until a note for this release covers it", () => {
  const jumped = measured({ full: bundle({ bytes: 110_000, moduleBytes: { "dist/index.js": 61_000, "clsx/index.js": 9_000 } }) });
  const note = { bundle: "full", coversBytes: 110_000, release: "0.2.0", date: "2026-01-11", reason: "new date picker" };
  const withNotes = (...jumpNotes) => check(jumped, baselineOf(measured(), { jumpNotes }));

  const [missing] = check(jumped).failures;
  assert.match(missing, /jumped \+10\.00% above 0\.2\.0 \(110000 B, was 100000 B\); no jump note explains it/);
  assert.match(missing, /"coversBytes":110000,"release":"0\.2\.0"/);
  assert.match(missing, /the owner is not asked/);
  assert.deepEqual(withNotes(note).failures, []);
  assert.equal(withNotes(note).bundles.full.jump, "covered");
  assert.match(withNotes({ ...note, coversBytes: 109_999 }).failures[0], /covers 109999 B/);
  assert.match(withNotes({ ...note, release: "0.1.0" }).failures[0], /is for release 0\.1\.0, not 0\.2\.0/);
  for (const reason of ["", "why", "  ok  "]) assert.match(withNotes({ ...note, reason }).failures[0], /needs coversBytes, date/);
  assert.match(withNotes({ ...note, bundle: "other" }).failures[0], /no jump note/);
  // Bytes are only a report without the jump rule; the modules that grew are named either way.
  assert.deepEqual(check(jumped, baselineOf(), { jump: null }).failures, []);
  assert.deepEqual(check(jumped).bundles.full.grew, [{ module: "clsx/index.js", delta: 9_000 }, { module: "dist/index.js", delta: 1_000 }]);
});

test("a bundle without a reference and a reference without a bundle fail; --init repairs both and moves no known size", () => {
  const next = measured({ full: bundle({ bytes: 104_000 }), extra: bundle({ bytes: 7_000 }) });
  const config = { bundles: { ...bundles, extra: { allowedPackages: [] } } };
  const stale = baselineOf(measured({ full: bundle(), gone: bundle() }));
  assert.deepEqual(check(next, stale, config).failures.map(line => line.split(";")[0]), [
    'Bundle "extra" has no reference size', 'Bundle "gone" is in the baseline but no longer configured',
  ]);
  const released = check(next, stale, { ...config, warnGone: true });
  assert.equal(released.failures.length, 1);
  assert.equal(released.warnings.length, 1);

  const { baseline, added, dropped } = initBaseline(next, stale, { version: "9.9.9", date: "2026-02-01" });
  assert.deepEqual([added, dropped], [["extra"], ["gone"]]);
  assert.equal(baseline.consumers.full.bytes, 100_000);
  assert.equal(baseline.release, "0.2.0");
  // The new bundle is audited from its first size on.
  assert.deepEqual(baseline.lastAudit.consumers, { extra: 7_000, full: 100_000 });
  assert.deepEqual(check(next, baseline, config).failures, []);
});

test("a changed externals list is reported, since sizes then compare different bundles", () => {
  assert.match(check({ ...measured(), externals: ["react", "vue"] }).warnings[0], /size\.externals changed since 0\.2\.0/);
});

test("an audit is due at the limit since the last audit, not since the last release", () => {
  const audited = { lastAudit: { issue: 4, date: "2026-01-01", consumers: { full: 100_000 } } };
  const slow = measured({ full: bundle({ bytes: 105_000 }) });
  const baseline = baselineOf(measured({ full: bundle({ bytes: 104_000 }) }), audited);
  assert.deepEqual(check(slow, baseline).failures, []);
  assert.deepEqual(auditCandidates(slow, baseline, AUDIT_LIMIT), [{ name: "full", bytes: 105_000, auditBytes: 100_000 }]);
  assert.deepEqual(auditCandidates(measured({ full: bundle({ bytes: 104_999 }) }), baseline, AUDIT_LIMIT), []);
  assert.deepEqual(auditCandidates(slow, baseline, null), []);
});

test("a release moves the reference and drops the notes but not the audit; recording the audit moves that", () => {
  const before = baselineOf(measured(), { jumpNotes: [{ bundle: "full" }], lastAudit: { issue: 4, date: "2026-01-01", consumers: { full: 90_000 } } });
  const grown = measured({ full: bundle({ bytes: 110_000 }), light: bundle({ bytes: 9_000, moduleBytes: { "dist/index.js": 8_000 } }) });
  const openAudit = { issue: 5, openedByRelease: "0.3.0" };
  const after = releaseBaseline(grown, before, { version: "0.3.0", date: "2026-02-01", openAudit });
  assert.deepEqual([after.release, after.consumers.full.bytes, after.jumpNotes, after.openAudit], ["0.3.0", 110_000, [], openAudit]);
  assert.deepEqual(after.lastAudit, { issue: 4, date: "2026-01-01", consumers: { full: 90_000, light: 9_000 } });
  // Modules two bundles share are stored once, with the differences apart.
  assert.deepEqual(after.referenceModules, { "dist/index.js": 60_000 });
  assert.deepEqual(after.consumers.light.moduleOverrides, { "dist/index.js": 8_000 });

  const audited = auditedBaseline(grown, after, { issue: null, date: "2026-02-02" });
  assert.deepEqual(audited.lastAudit, { issue: 5, date: "2026-02-02", consumers: { full: 110_000, light: 9_000 } });
  assert.deepEqual(audited.openAudit, { ...openAudit, recorded: "2026-02-02" }, "tracked until a release sees it closed");
  // Recording again, now without the number, neither loses the issue nor lifts the refusal.
  const again = auditedBaseline(grown, audited, { issue: null, date: "2026-02-03" });
  assert.deepEqual([again.lastAudit.issue, again.openAudit.issue, again.openAudit.recorded], [5, 5, "2026-02-03"]);
  assert.equal(auditedBaseline(grown, before, { issue: null, date: "2026-02-02" }).openAudit, null, "an audit without an issue");
  assert.equal(audited.release, "0.3.0");
});

test("each bundle gets one release line, with as many grown modules as fit", () => {
  const long = "x".repeat(90);
  const grown = measured({ full: bundle({ bytes: 104_000, moduleBytes: { "dist/index.js": 60_500, [`${long}.js`]: 3_500 } }) });
  assert.deepEqual(releaseLines(grown, baselineOf()), ["- Bundle `full`: 104000 B, 34667 B gzip (+4000 B / +4.00% vs 0.2.0)."]);
  const short = measured({ full: bundle({ bytes: 100_500, moduleBytes: { "dist/index.js": 60_500 } }) });
  assert.match(releaseLines(short, baselineOf())[0], /vs 0\.2\.0; grew: dist\/index\.js \+500 B\)\.$/);
  assert.match(releaseLines(measured(), null)[0], /^- Bundle `full`: 100000 B, 33333 B gzip\.$/);
});

test("release lines join the Changed section, which is added in changelog order", () => {
  assert.equal(withChangedLines("### Changed\n\n- One.\n\n### Fixed\n\n- Two.", ["- Size."]), "### Changed\n\n- One.\n- Size.\n\n### Fixed\n\n- Two.");
  assert.equal(withChangedLines("### Added\n\n- One.\n\n### Fixed\n\n- Two.", ["- Size."]), "### Added\n\n- One.\n\n### Changed\n\n- Size.\n\n### Fixed\n\n- Two.");
  assert.equal(withChangedLines("- One.", ["- Size."]), "- One.\n\n### Changed\n\n- Size.");
  assert.equal(withChangedLines("### Fixed\n\n- Two.", ["- Size."]), "### Changed\n\n- Size.\n\n### Fixed\n\n- Two.");
});

test("a mistyped size rule is an error, never an open gate", () => {
  const issues = (spec, rest = {}) => configIssues({ size: { bundles: { full: { allowedPackages: [], ...spec } }, ...rest } });
  assert.deepEqual(issues({ source: () => "", excludedModules: ["/x/"], boundedModules: [{ pattern: "/a.js", maxBytes: 1 }] }, { jump: false, audit: { percent: 3 }, build: false }), []);
  assert.match(issues({ excludedModule: [] })[0], /^unknown key size\.bundles\.full\.excludedModule; did you mean size\.bundles\.full\.excludedModules\?/);
  assert.match(issues({ boundedModules: [{ pattern: "/a.js", maxByte: 1 }] })[0], /boundedModules must be an array of \{ pattern, maxBytes \}/);
  assert.match(issues({ allowedPackages: "clsx" })[0], /allowedPackages must be an array of strings/);
  assert.match(issues({}, { jump: { percents: 5 } })[0], /unknown key size\.jump\.percents; did you mean size\.jump\.percent\?/);
  assert.match(issues({}, { audit: true })[0], /size\.audit must be false or/);
  assert.match(configIssues({ size: { bundles: { full: {} } } })[0], /size\.bundles\.full\.allowedPackages is required/);
  assert.match(configIssues({ size: {} })[0], /size\.bundles must name at least one bundle/);
  assert.match(configIssues({ size: { bundles: { "../x": { allowedPackages: [] } } } })[0], /a bundle name holds only/);
  assert.match(configIssues({ packedConsumer: { allowedDependencies: "clsx" } })[0], /allowedDependencies must be an array/);
});

test("size arguments: an unknown one, and options without their command, are refused", () => {
  assert.deepEqual(parseSizeArgs(["--record-audit", "--issue=7", "--date=2026-02-01"]), {
    json: false, warnGone: false, init: false, recordAudit: true, issue: 7, date: "2026-02-01",
  });
  for (const args of [["--update"], ["--issue=0", "--record-audit"], ["--date=today", "--record-audit"]]) assert.throws(() => parseSizeArgs(args), /unknown argument/);
  assert.throws(() => parseSizeArgs(["--issue=7"]), /belong to --record-audit/);
  assert.throws(() => parseSizeArgs(["--init", "--record-audit"]), /separate steps/);
});

test("a bounded module of unknown size fails its bound", () => {
  const spec = { allowedPackages: [], boundedModules: [{ pattern: "/table.js", maxBytes: 4_096 }] };
  const failures = compositionFailures("full", bundle({ modules: { [own]: 1, "/repo/dist/table.js": NaN } }), spec);
  assert.match(failures.join("\n"), /holds an unknown number of bytes of \/table\.js/);
});

test("a rule that cannot work as written is refused with the config", () => {
  const issues = (spec, extra = {}) => configIssues({ size: { bundles: { full: { allowedPackages: [], ...spec } }, ...extra } }).join("\n");
  assert.match(issues({ boundedModules: [{ pattern: "/a.js", maxBytes: 0 }] }), /boundedModules must be/);
  assert.match(issues({ boundedModules: [{ pattern: "/a.js", maxBytes: 5, maxGzip: 2 }] }), /unknown key size\.bundles\.full\.boundedModules\[0\]\.maxGzip/);
  assert.match(issues({ entry: "./styles.css", source: () => "" }), /source cannot be used with a stylesheet entry/);
  assert.match(issues({}, { build: [] }), /size\.build must be a command array/);
  assert.equal(issues({ boundedModules: [{ pattern: "/a.js", maxBytes: 1 }] }, { build: ["make"] }), "");
});
