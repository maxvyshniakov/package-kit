import assert from "node:assert/strict";
import test from "node:test";

import { changelogIssues } from "../src/check-changelogs.mjs";
import { changelog } from "./fixtures.mjs";

const pkg = { name: "@maxvyshniakov/example", version: "0.2.0" };

test("rejects - Breaking: bullets inside non-Breaking sections (case-insensitive)", () => {
  for (const [heading, bullet] of [
    ["Added", "- Breaking: dropped support for Node 18."],
    ["Changed", "- breaking: renamed the default export."],
    ["Fixed", "- BREAKING: removed legacy fallback path."],
  ]) {
    const text = changelog.replace(
      "### Fixed\n\n- Fixed a thing.\n",
      `### ${heading}\n\n${bullet}\n`,
    );
    const issues = changelogIssues({ ...pkg, changelog: text });
    assert.equal(issues.length, 1, `${heading}: ${issues.join("\n")}`);
    assert.match(issues[0], new RegExp(`under "### ${heading}" in "## Unreleased"`));
    assert.match(issues[0], /move it under "### Breaking"/);
    assert.match(issues[0], /No transition period:/);
  }
});

test("rejects - Breaking: bullets placed directly under a release heading without ### Breaking", () => {
  const text = changelog.replace(
    "### Fixed\n\n- Fixed a thing.\n",
    "- Breaking: removed old flag.\n",
  );
  const issues = changelogIssues({ ...pkg, changelog: text });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /outside "### Breaking" in "## Unreleased"/);
  assert.match(issues[0], /move it under "### Breaking"/);
  assert.match(issues[0], /No transition period:/);
});

test("rejects - Breaking: in a released non-Breaking section without requiring Unreleased transition text", () => {
  const text = changelog.replace(
    "### Breaking\n\n- Breaking: removed a prop.\n",
    "### Changed\n\n- Breaking: removed a prop.\n",
  );
  const issues = changelogIssues({ ...pkg, changelog: text });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /under "### Changed" in "## 0\.2\.0 - 2026-09-20"/);
  assert.match(issues[0], /move it under "### Breaking"/);
  assert.doesNotMatch(issues[0], /No transition period:/);
});

test("allows - Breaking: inside ### Breaking and ordinary bullets mentioning breaking without the prefix", () => {
  const text = changelog.replace(
    "### Fixed\n\n- Fixed a thing.\n",
    [
      "### Breaking",
      "",
      "- Breaking: removed the old flag.",
      "  No transition period: the flag was never functional.",
      "",
      "### Fixed",
      "",
      "- Fixed a non-breaking edge case.",
      "- Breaking changes in upstream docs are now linked.",
      "",
    ].join("\n"),
  );
  assert.deepEqual(changelogIssues({ ...pkg, changelog: text }), []);
});
