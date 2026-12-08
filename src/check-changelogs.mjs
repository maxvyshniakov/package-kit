// Checks every released package's CHANGELOG.md against the changelog policy.
//
//   package-kit check-changelogs            format; package.json version = newest release;
//                                        for a workspace package, bun.lock's entry;
//                                        quick start archive names; peer ranges
//   package-kit check-changelogs --release  also require an empty "## Unreleased"
//
// CI runs the --release form: a change reaches main only after its entries
// were cut into a version with `package-kit release`.
import fs from "node:fs";
import path from "node:path";

import { NO_TRANSITION, parseChangelog, satisfiesCaret } from "./changelog.mjs";
import { MANIFEST_FILE, releasedPackages } from "./packages.mjs";

const MISPLACED_BREAKING = /^- breaking:/i;

function misplacedBreakingIssues(changelog) {
  const lines = changelog.replace(/\r\n/g, "\n").split("\n");
  const issues = [];
  let releaseHeading = null;
  let subsection = null;
  for (const [index, line] of lines.entries()) {
    if (line.startsWith("## ")) {
      releaseHeading = line;
      subsection = null;
      continue;
    }
    const heading = /^### (.+)$/.exec(line);
    if (heading) {
      subsection = heading[1];
      continue;
    }
    if (!releaseHeading || subsection === "Breaking") continue;
    if (MISPLACED_BREAKING.test(line)) {
      const location = subsection ? `under "### ${subsection}"` : `outside "### Breaking"`;
      const reason = releaseHeading === "## Unreleased"
        ? ` with its required "${NO_TRANSITION} <why>" explanation`
        : "";
      issues.push(
        `line ${index + 1}: breaking entry ${location} in "${releaseHeading}"; move it under "### Breaking"${reason}: "${line.slice(0, 60)}"`,
      );
    }
  }
  return issues;
}

export function changelogIssues({ name, version, changelog, lockedVersion, archiveVersions = [] }, { release = false, quickStart = "docs/GETTING_STARTED.md" } = {}) {
  if (changelog === undefined) return ["missing CHANGELOG.md"];
  const parsed = parseChangelog(changelog);
  const issues = [...parsed.errors, ...misplacedBreakingIssues(changelog)];
  if (parsed.title && parsed.title !== `${name} Changelog`) {
    issues.push(`title must be "# ${name} Changelog"`);
  }
  const newest = parsed.releases[0];
  if (!newest) issues.push("no released version");
  else if (newest.version !== version) {
    issues.push(`${MANIFEST_FILE} version ${version} does not match the newest changelog release ${newest.version}`);
  }
  if (lockedVersion !== undefined && lockedVersion !== version) {
    issues.push(`bun.lock records ${lockedVersion} for this workspace; ${MANIFEST_FILE} says ${version}`);
  }
  for (const archiveVersion of archiveVersions) {
    if (archiveVersion !== version) {
      issues.push(`${quickStart} names the ${archiveVersion} archive; ${MANIFEST_FILE} says ${version}`);
    }
  }
  if (release && parsed.unreleased.trim()) {
    issues.push('"## Unreleased" has entries; cut them into a version with `bun run release`');
  }
  return issues;
}

// A peer range must include the version the package is built and tested
// against: another workspace package's current version, or an exact
// devDependency pin. Moving that version past the range fails until the range
// is widened and this package is released too. Only peers in `scope` count.
export function peerIssues({ peerDependencies = {}, devDependencies = {} }, packages, { scope = "@maxvyshniakov/" } = {}) {
  const issues = [];
  for (const [name, range] of Object.entries(peerDependencies)) {
    const pinned = /^\d+\.\d+\.\d+$/.test(devDependencies[name] ?? "") ? devDependencies[name] : undefined;
    const version = packages.find(pkg => pkg.name === name)?.version ?? pinned;
    if (!version || !name.startsWith(scope)) continue;
    if (!/^\^\d+\.\d+\.\d+$/.test(range)) {
      issues.push(`peer range ${range} for ${name}: use a ^x.y.z range`);
    } else if (!satisfiesCaret(range, version)) {
      issues.push(`peer range ${range} for ${name} excludes its version ${version}; widen it and release this package too`);
    }
  }
  return issues;
}

/** releasedPackages with what changelogIssues and peerIssues read. */
export function changelogPackages(root, { quickStart = "docs/GETTING_STARTED.md" } = {}) {
  const lockfilePath = path.join(root, "bun.lock");
  const lockfile = fs.existsSync(lockfilePath) ? fs.readFileSync(lockfilePath, "utf8") : "";
  const quickStartPath = quickStart && path.join(root, quickStart);
  const quickStartText = quickStartPath && fs.existsSync(quickStartPath) ? fs.readFileSync(quickStartPath, "utf8") : "";
  return releasedPackages(root).map(pkg => {
    const changelogPath = path.join(pkg.dir, "CHANGELOG.md");
    return {
      ...pkg,
      peerDependencies: pkg.manifest.peerDependencies,
      devDependencies: pkg.manifest.devDependencies,
      changelog: fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, "utf8") : undefined,
      lockedVersion: pkg.lockfileVersion(lockfile),
      archiveVersions: pkg.archiveVersionsIn(quickStartText),
    };
  });
}

/** Prints each package's result; resolves to whether all passed. */
export function runCheckChangelogs(config, { release = false } = {}) {
  const { quickStart, peerScope } = config.changelog;
  const packages = changelogPackages(config.root, { quickStart });
  let failed = false;
  for (const pkg of packages) {
    const issues = [...changelogIssues(pkg, { release, quickStart }), ...peerIssues(pkg, packages, { scope: peerScope })];
    const label = `${pkg.name}@${pkg.version}`;
    if (issues.length) {
      failed = true;
      console.error(`FAIL ${label}`);
      for (const issue of issues) console.error(`  ${issue}`);
    } else {
      console.log(`ok   ${label}`);
    }
  }
  if (failed) console.error("\nSee docs/VERSIONING.md.");
  return !failed;
}
