// The rules of the bundle-size gate (package-kit.config.mjs `size`):
//   - composition is the hard gate: which packages and modules a bundle may hold;
//   - bytes are a report, except a jump above the last release, which needs a
//     `jumpNotes` entry in the baseline that a reviewer accepts;
//   - growth since the last audit is what opens an audit issue on release (size.mjs).

import { moduleOwner, normalizeModule as normalize } from "./module-owner.mjs";

export const JUMP_LIMIT = { percent: 5, bytes: 5_000 };
export const AUDIT_LIMIT = { percent: 5, bytes: 5_000 };
export const BASELINE_VERSION = 2;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const byName = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = object => Object.fromEntries(Object.entries(object).sort(byName));

export const isDate = value => typeof value === "string" && ISO_DATE.test(value);
export const signed = delta => `${delta >= 0 ? "+" : ""}${delta}`;
export const percent = (bytes, reference) => (reference > 0 ? `${signed(((bytes - reference) / reference * 100).toFixed(2))}%` : "n/a");

/** A pattern ending in "/" is a directory anywhere in the module's path; any other is the path's end. */
export function matchesModule(id, pattern) {
  const path = normalize(id);
  return pattern.endsWith("/") ? path.includes(pattern) : path.endsWith(pattern);
}

/** Each package among `moduleIds` but the measured one in `ownDir`, with the directories it was bundled from. */
export function bundledPackages(moduleIds, ownDir) {
  const packages = new Map();
  for (const id of moduleIds) {
    const owner = moduleOwner(id, ownDir);
    if (owner) packages.set(owner.name, (packages.get(owner.name) ?? new Set()).add(owner.root));
  }
  return packages;
}

/**
 * What one measured bundle holds against its rules. `modules` holds the bytes of
 * each module (by absolute path) loaded with the entry, `lazyModules` of those
 * only a dynamic import() loads, and `packageDir` is the measured package.
 */
export function compositionFailures(name, measured, spec = {}) {
  const label = `Bundle "${name}"`;
  if (!measured?.modules || !measured.lazyModules) return [`${label} was measured without its modules; its composition cannot be checked`];
  const { modules, lazyModules, packageDir } = measured;
  const moduleIds = Object.keys(modules);
  const lazyModuleIds = Object.keys(lazyModules);
  const everyId = [...moduleIds, ...lazyModuleIds];
  const failures = [];
  const holds = (ids, pattern) => ids.some(id => matchesModule(id, pattern));

  const missing = (spec.requiredModules ?? []).filter(pattern => !holds(moduleIds, pattern));
  if (missing.length) failures.push(`${label} lacks required module(s), so it no longer measures what it names: ${missing.join(", ")}`);

  const eager = (spec.lazyModules ?? []).filter(pattern => holds(moduleIds, pattern));
  if (eager.length) failures.push(`${label} loads lazy module(s) with its entry: ${eager.join(", ")}. Restore the dynamic import()`);

  const excluded = (spec.excludedModules ?? []).flatMap(pattern => {
    const id = everyId.find(candidate => matchesModule(candidate, pattern));
    return id ? [`${pattern} (${normalize(id)})`] : [];
  });
  if (excluded.length) failures.push(`${label} holds excluded module(s): ${excluded.join(", ")}`);

  for (const { pattern, maxBytes } of spec.boundedModules ?? []) {
    const bytes = [modules, lazyModules].flatMap(map => Object.entries(map))
      .filter(([id]) => matchesModule(id, pattern))
      .reduce((sum, [, value]) => sum + value, 0);
    if (Number.isNaN(bytes)) failures.push(`${label} holds an unknown number of bytes of ${pattern}; its limit of ${maxBytes} B cannot be checked`);
    else if (bytes > maxBytes) failures.push(`${label} holds ${bytes} B of ${pattern}, above its limit of ${maxBytes} B`);
  }

  const allowed = new Set(spec.allowedPackages ?? []);
  const eagerPackages = [...bundledPackages(moduleIds, packageDir).keys()];
  const refused = eagerPackages.filter(pkg => !allowed.has(pkg)).sort();
  if (refused.length) {
    failures.push(`${label} holds package(s) outside allowedPackages: ${refused.join(", ")}. A new runtime package is the owner's decision`);
  }
  const lazyAllowed = new Set([...allowed, ...(spec.allowedLazyPackages ?? [])]);
  const lazyRefused = [...bundledPackages(lazyModuleIds, packageDir).keys()].filter(pkg => !lazyAllowed.has(pkg) && !refused.includes(pkg)).sort();
  if (lazyRefused.length) {
    failures.push(`${label} loads package(s) lazily outside allowedLazyPackages: ${lazyRefused.join(", ")}. A new runtime package is the owner's decision`);
  }

  const copies = [...bundledPackages(everyId, packageDir)].filter(([, roots]) => roots.size > 1).sort(byName);
  if (copies.length) {
    failures.push(`${label} holds several copies of ${copies.map(([pkg, roots]) => `${pkg} (${roots.size})`).join(", ")}. Deduplicate them in the lockfile`);
  }
  return failures;
}

/** Whether `bytes` is above `reference` by both parts of `limit`; `inclusive` counts exactly the percentage too. */
export function grewPast(bytes, reference, limit, { inclusive = false } = {}) {
  const delta = bytes - reference;
  if (delta < limit.bytes) return false;
  return inclusive ? delta * 100 >= reference * limit.percent : delta * 100 > reference * limit.percent;
}

/** "ok", "covered" by a jump note, or why no note covers the jump: "missing", "invalid", "expired" or "exceeded". */
export function jumpStatus(name, bytes, baseline, limit) {
  const reference = baseline.consumers[name].bytes;
  if (!limit || !grewPast(bytes, reference, limit)) return { status: "ok" };
  const notes = (Array.isArray(baseline.jumpNotes) ? baseline.jumpNotes : []).filter(note => note?.bundle === name);
  if (!notes.length) return { status: "missing" };
  const valid = notes.filter(note => Number.isInteger(note.coversBytes) && note.coversBytes > 0 && isDate(note.date)
    && typeof note.reason === "string" && note.reason.trim().length > 5);
  if (!valid.length) return { status: "invalid", note: notes[0] };
  // A note explains growth since one release; the next release starts from its own sizes.
  const current = valid.filter(note => note.release === baseline.release);
  if (!current.length) return { status: "expired", note: valid[0] };
  const note = current.find(candidate => candidate.coversBytes >= bytes);
  return note ? { status: "covered", note } : { status: "exceeded", note: current[0] };
}

function jumpFailure(name, bytes, baseline, { status, note }) {
  const reference = baseline.consumers[name].bytes;
  const why = {
    missing: "no jump note explains it",
    invalid: "its jump note needs coversBytes, date (YYYY-MM-DD) and a reason",
    expired: `its jump note is for release ${note?.release}, not ${baseline.release}`,
    exceeded: `its jump note covers ${note?.coversBytes} B`,
  }[status];
  const example = JSON.stringify({ bundle: name, coversBytes: bytes, release: baseline.release, date: "YYYY-MM-DD", reason: "why" });
  return `Bundle "${name}" jumped ${percent(bytes, reference)} above ${baseline.release} (${bytes} B, was ${reference} B); ${why}. `
    + `Shrink it, or add ${example} to jumpNotes in the size baseline: the change's reviewer accepts the reason, the owner is not asked`;
}

/** A bundle's per-module bytes at the last release, or null when the baseline has none. */
export function referenceModules(baseline, name) {
  const shared = baseline?.referenceModules;
  if (!shared || !Object.keys(shared).length) return null;
  return { ...shared, ...baseline.consumers?.[name]?.moduleOverrides };
}

/** The `limit` modules that grew most, or null without a reference to compare with. */
export function grownModules(moduleBytes = {}, reference, limit = 3) {
  if (!reference) return null;
  return Object.entries(moduleBytes)
    .map(([module, bytes]) => ({ module, delta: bytes - (reference[module] ?? 0) }))
    .filter(({ delta }) => delta > 0)
    .sort((a, b) => b.delta - a.delta || byName([a.module], [b.module]))
    .slice(0, limit);
}

const hasReference = entry => Number.isInteger(entry?.bytes) && entry.bytes > 0;

/** { failures, warnings, bundles } of `measured` against the baseline; `bundles` is the report by name. */
export function checkSizes(measured, baseline, { bundles, jump = JUMP_LIMIT, warnGone = false }) {
  const failures = [];
  const warnings = [];
  const report = {};
  const init = "run package-kit size --init and commit the baseline";
  for (const [name, actual] of Object.entries(measured.consumers)) {
    failures.push(...compositionFailures(name, actual, bundles[name]));
    const reference = baseline?.consumers?.[name];
    if (!hasReference(reference)) {
      failures.push(`Bundle "${name}" has no reference size; ${init}`);
      report[name] = { bytes: actual.bytes, gzipBytes: actual.gzipBytes, lazyBytes: actual.lazyBytes };
      continue;
    }
    const state = jumpStatus(name, actual.bytes, baseline, jump);
    if (!["ok", "covered"].includes(state.status)) failures.push(jumpFailure(name, actual.bytes, baseline, state));
    report[name] = {
      bytes: actual.bytes,
      gzipBytes: actual.gzipBytes,
      lazyBytes: actual.lazyBytes,
      referenceBytes: reference.bytes,
      jump: state.status,
      grew: grownModules(actual.moduleBytes, referenceModules(baseline, name)),
    };
  }
  for (const name of Object.keys(baseline?.consumers ?? {})) {
    if (Object.hasOwn(measured.consumers, name)) continue;
    const message = `Bundle "${name}" is in the baseline but no longer configured; ${init}`;
    (warnGone ? warnings : failures).push(message);
  }
  const externals = list => [...(list ?? [])].sort().join(", ");
  if (baseline?.externals && externals(baseline.externals) !== externals(measured.externals)) {
    warnings.push(`size.externals changed since ${baseline.release} (${externals(baseline.externals)}); deltas compare different bundles until the next release`);
  }
  return { failures, warnings, bundles: report };
}

/** The bundles far enough above the last audit to need another one. */
export function auditCandidates(measured, baseline, limit) {
  if (!limit) return [];
  return Object.entries(measured.consumers).flatMap(([name, { bytes }]) => {
    const auditBytes = baseline?.lastAudit?.consumers?.[name];
    return auditBytes > 0 && grewPast(bytes, auditBytes, limit, { inclusive: true }) ? [{ name, bytes, auditBytes }] : [];
  });
}

/** One changelog line per bundle: its size, the change since the last release and what grew. */
export function releaseLines(measured, baseline) {
  return Object.entries(measured.consumers).sort(byName).map(([name, actual]) => {
    const reference = baseline?.consumers?.[name];
    const size = `Bundle \`${name}\`: ${actual.bytes} B, ${actual.gzipBytes} B gzip`;
    if (!hasReference(reference)) return `- ${size}.`;
    const change = `${signed(actual.bytes - reference.bytes)} B / ${percent(actual.bytes, reference.bytes)} vs ${baseline.release}`;
    const grew = grownModules(actual.moduleBytes, referenceModules(baseline, name)) ?? [];
    // As many grown modules as fit a readable line.
    for (let count = grew.length; count > 0; count--) {
      const line = `- ${size} (${change}; grew: ${grew.slice(0, count).map(item => `${item.module} +${item.delta} B`).join(", ")}).`;
      if (line.length <= 160) return line;
    }
    return `- ${size} (${change}).`;
  });
}

/** Per-module bytes shared by the bundles, and each bundle's differences from them, so the file stays small. */
function moduleReference(consumers) {
  const shared = {};
  const largestFirst = Object.entries(consumers).sort(([, a], [, b]) => b.bytes - a.bytes);
  for (const [, { moduleBytes = {} }] of largestFirst) {
    for (const [module, bytes] of Object.entries(moduleBytes)) if (bytes > 0) shared[module] ??= bytes;
  }
  const overrides = name => sorted(Object.fromEntries(
    Object.entries(consumers[name].moduleBytes ?? {}).filter(([module, bytes]) => bytes > 0 && shared[module] !== bytes),
  ));
  return { shared: sorted(shared), overrides };
}

const auditSizes = (measured, previous = {}) => Object.fromEntries(
  Object.entries(measured.consumers).sort(byName).map(([name, { bytes }]) => [name, previous[name] ?? bytes]),
);

/** The baseline a release writes: its own sizes, no jump notes, and the audit still owed. */
export function releaseBaseline(measured, baseline, { version, date, openAudit = null }) {
  const { shared, overrides } = moduleReference(measured.consumers);
  const sizes = ({ bytes, gzipBytes }) => ({ bytes, gzipBytes });
  return {
    schemaVersion: BASELINE_VERSION,
    note: "Bundle sizes at the last release and the last size audit. Written by package-kit; only jumpNotes is edited by hand.",
    release: version,
    releaseDate: date,
    externals: measured.externals,
    consumers: Object.fromEntries(Object.entries(measured.consumers).sort(byName).map(([name, actual]) => {
      const moduleOverrides = overrides(name);
      return [name, { ...sizes(actual), ...(Object.keys(moduleOverrides).length ? { moduleOverrides } : {}) }];
    })),
    jumpNotes: [],
    lastAudit: {
      issue: baseline?.lastAudit?.issue ?? null,
      date: baseline?.lastAudit?.date ?? date,
      // A bundle added since the last audit starts from its first released size.
      consumers: auditSizes(measured, baseline?.lastAudit?.consumers),
    },
    openAudit,
    referenceModules: shared,
    entries: Object.fromEntries(Object.entries(measured.entries).sort(byName).map(([name, entry]) => [name, sizes(entry)])),
  };
}

/**
 * The baseline with a reference for each new bundle and none for bundles no
 * longer configured. The sizes of bundles that have one stay: only a release moves them.
 */
export function initBaseline(measured, baseline, { version, date }) {
  if (!baseline) return { baseline: releaseBaseline(measured, null, { version, date }), added: Object.keys(measured.consumers), dropped: [] };
  const known = name => hasReference(baseline.consumers?.[name]);
  const added = Object.keys(measured.consumers).filter(name => !known(name));
  const dropped = Object.keys(baseline.consumers ?? {}).filter(name => !Object.hasOwn(measured.consumers, name));
  const consumers = {};
  for (const [name, { bytes, gzipBytes, moduleBytes = {} }] of Object.entries(measured.consumers)) {
    if (known(name)) {
      consumers[name] = baseline.consumers[name];
      continue;
    }
    const shared = baseline.referenceModules ?? {};
    const moduleOverrides = Object.fromEntries(Object.entries(moduleBytes).filter(([module, size]) => size > 0 && shared[module] !== size));
    consumers[name] = { bytes, gzipBytes, ...(Object.keys(moduleOverrides).length ? { moduleOverrides: sorted(moduleOverrides) } : {}) };
  }
  const lastAudit = { issue: null, date, ...baseline.lastAudit, consumers: auditSizes(measured, baseline.lastAudit?.consumers) };
  return { baseline: { ...baseline, consumers: sorted(consumers), lastAudit }, added, dropped };
}

/**
 * The baseline after an audit, also one that found nothing to remove. The issue
 * stays tracked, as recorded, until a release sees it closed (size.mjs).
 */
export function auditedBaseline(measured, baseline, { issue, date }) {
  const tracked = issue ?? baseline.openAudit?.issue ?? null;
  return {
    ...baseline,
    lastAudit: {
      issue: tracked,
      date,
      consumers: auditSizes(measured),
    },
    openAudit: tracked ? { ...baseline.openAudit, issue: tracked, recorded: date } : null,
  };
}
