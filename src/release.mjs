// Cuts package releases: moves each package's "## Unreleased" entries under a
// new "## x.y.z - YYYY-MM-DD" heading and sets that version in package.json,
// in bun.lock's workspace entry and in the quick start's archive names. Publish the pushed
// release with `package-kit publish`.
//
//   package-kit release sid-kit:minor                 a package under packages/
//   package-kit release minor                         the only released package
//   package-kit release sid-kit:0.27.0 --date=2026-10-01
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { formatChangelog, nextVersion, parseChangelog } from "./changelog.mjs";
import { MANIFEST_FILE, releasedPackages } from "./packages.mjs";
import { prepareSizeRelease, withChangedLines } from "./size.mjs";

/** `lines` are added to the release's "### Changed": the bundle sizes, when the repository measures them. */
export function cutRelease(changelog, { version, date, lines = [] }) {
  const parsed = parseChangelog(changelog);
  if (parsed.errors.length) throw new Error(`changelog is malformed:\n  ${parsed.errors.join("\n  ")}`);
  if (!parsed.unreleased.trim()) throw new Error('"## Unreleased" has no entries to release');
  return formatChangelog({
    ...parsed,
    unreleased: "",
    releases: [{ version, date, body: lines.length ? withChangedLines(parsed.unreleased, lines) : parsed.unreleased }, ...parsed.releases],
  });
}

export function today(now = new Date()) {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, "0")).join("-");
}

/** Pairs each request ("<dir>:<level>" or a bare level for the only package) with its package. */
export function releaseRequests(requests, packages) {
  return requests.map(request => {
    const [first, second] = request.split(":");
    const [directory, level] = second === undefined ? [undefined, first] : [first, second];
    const pkg = directory === undefined
      ? (packages.length === 1 ? packages[0] : undefined)
      : packages.find(candidate => candidate.path === `packages/${directory}`);
    if (!pkg || !level) {
      const names = packages.filter(candidate => candidate.workspace).map(candidate => candidate.path.slice("packages/".length));
      throw new Error(`Expected ${names.length ? `<${names.join("|")}>:<level>` : "<level>"}, got ${request}`);
    }
    return { pkg, level };
  });
}

export async function runRelease(config, args, { size: sizeDeps = {} } = {}) {
  // A flag that does nothing would cut a real release: there is no dry run.
  const unknown = args.find(arg => arg.startsWith("-") && !arg.startsWith("--date="));
  if (unknown) throw new Error(`release: unknown argument ${unknown} (known: --date=YYYY-MM-DD)`);
  const date = args.find(arg => arg.startsWith("--date="))?.slice("--date=".length) ?? today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date must be YYYY-MM-DD, got ${date}`);
  const requests = args.filter(arg => !arg.startsWith("-"));
  if (!requests.length) {
    console.error("Usage: bun run release -- [<package>:]<patch|minor|major|x.y.z> [...] [--date=YYYY-MM-DD]");
    return 1;
  }
  const { root } = config;
  // Validate every package before writing any of them.
  const planned = releaseRequests(requests, releasedPackages(root)).map(({ pkg, level }) => {
    const manifestPath = path.join(pkg.dir, MANIFEST_FILE);
    const manifestText = fs.readFileSync(manifestPath, "utf8");
    const version = nextVersion(pkg.version, level);
    const changelogPath = path.join(pkg.dir, "CHANGELOG.md");
    const changelog = cutRelease(fs.readFileSync(changelogPath, "utf8"), { version, date });
    const manifest = pkg.withVersion(manifestText, pkg.version, version);
    return { pkg, manifestPath, manifest, version, changelogPath, changelog };
  });

  // bun.lock records workspace versions; set them before writing anything, so
  // a missing entry leaves no half-cut release.
  const lockfilePath = path.join(root, "bun.lock");
  const hasLockfile = fs.existsSync(lockfilePath);
  let lockfile = hasLockfile ? fs.readFileSync(lockfilePath, "utf8") : undefined;
  for (const { pkg, version } of planned) {
    if (hasLockfile) lockfile = pkg.withLockfileVersion(lockfile, version);
  }

  // The size gate refuses here, before the first write; its audit issue is opened
  // before it too, so a GitHub failure leaves no half-cut release.
  const size = await prepareSizeRelease(config, { ...sizeDeps, released: planned.map(({ pkg, version }) => ({ name: pkg.name, version })), date });
  if (size?.failures.length) {
    console.error("Release refused by the size gate; nothing was written:");
    for (const failure of size.failures) console.error(`  ${failure}`);
    return 1;
  }
  if (size) {
    const release = planned.find(({ pkg }) => pkg.name === size.name);
    release.changelog = cutRelease(fs.readFileSync(release.changelogPath, "utf8"), { version: release.version, date, lines: size.lines });
  }
  const writeSizeBaseline = await size?.openAudit();

  for (const { pkg, manifestPath, manifest, version, changelogPath, changelog } of planned) {
    fs.writeFileSync(changelogPath, changelog);
    fs.writeFileSync(manifestPath, manifest);
    console.log(`${pkg.name} ${pkg.version} -> ${version} (${date})`);
  }
  if (hasLockfile) fs.writeFileSync(lockfilePath, lockfile);
  writeSizeBaseline?.();
  for (const line of size?.lines ?? []) console.log(line.slice("- ".length));
  // The quick start names each archive by version.
  const quickStartPath = config.changelog.quickStart && path.join(root, config.changelog.quickStart);
  if (quickStartPath && fs.existsSync(quickStartPath)) {
    let quickStart = fs.readFileSync(quickStartPath, "utf8");
    for (const { pkg, version } of planned) {
      const from = pkg.archiveName(pkg.version);
      const to = pkg.archiveName(version);
      if (from && to) quickStart = quickStart.replaceAll(from, to);
    }
    fs.writeFileSync(quickStartPath, quickStart);
  }
  await config.release.afterCut?.({ root, released: planned.map(({ pkg, version }) => ({ ...pkg, previous: pkg.version, version })) });
  // The lockfile must still match the manifests after the cut.
  if (hasLockfile) execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: root, stdio: "inherit" });
  return 0;
}
