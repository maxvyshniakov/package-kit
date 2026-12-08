// Package-specific tracked Git hook (.githooks/commit-msg) and hooksPath activation.
//
//   package-kit hooks install   point core.hooksPath at .githooks (the `prepare` script, on bun install)
//   package-kit hooks sync      write the managed commit-msg hook into .githooks (when changelog.paths is set)
//   package-kit hooks check     fail when the managed commit-msg hook differs from what sync writes
//   package-kit hooks status    fail when Git would not run every tracked hook in .githooks
//
// Generic hooks (pre-push, reference-transaction) are owned by Lanefather (`lanefather hooks sync`).
// Other files in .githooks belong to the repository or Lanefather and are never overwritten.
import fs from "node:fs";
import path from "node:path";
import { git } from "./git.mjs";

// The changelog-entry guard (changelog-entries.mjs). Besides the installed kit
// it finds a `package-kit` on PATH, for a repository without node_modules. It
// fails open: when it cannot run the kit it warns and lets the commit through,
// and CI's check-changelog-entries remains the backstop.
export function commitMsgShim({ self = false } = {}) {
  const locate = self
    ? 'cli="$root/src/cli.mjs"'
    : `cli="$root/node_modules/@maxvyshniakov/package-kit/src/cli.mjs"
if [ ! -f "$cli" ]; then
  common=$(cd "$root" && cd "$(git rev-parse --git-common-dir)/.." && pwd)
  cli="$common/node_modules/@maxvyshniakov/package-kit/src/cli.mjs"
fi
if [ ! -f "$cli" ]; then
  cli=$(command -v package-kit 2>/dev/null) || cli=""
fi`;
  return `#!/bin/sh
# Managed by @maxvyshniakov/package-kit (package-kit hooks sync); do not edit.
# Checks that a change to changelog.paths adds a "## Unreleased" line or carries
# the trailer "Changelog: none (<reason>)"; skip once with git commit --no-verify.
# Without a kit to run it warns and lets the commit through.
skip() {
  echo "commit-msg: warning: $1. The changelog-entry check did not run; CI's check-changelog-entries still does." >&2
  exit 0
}
root=$(git rev-parse --show-toplevel)
${locate}
[ -n "$cli" ] && [ -f "$cli" ] || skip "package-kit is not installed; run bun install, or put package-kit on PATH"
command -v node >/dev/null 2>&1 || skip "node is not on PATH; install Node.js 22 or newer, or add it to the PATH Git hooks run with"
node "$cli" help 2>/dev/null | grep -q "commit-msg <message file>" || skip "this package-kit has no commit-msg command; update package-kit"
exec node "$cli" commit-msg "$@"
`;
}

export const MANAGED_HOOKS = ["commit-msg"];
const REMOVED_HOOKS = ["pre-push", "lane-check", "reference-transaction"];
const MANAGED_MARK = "# Managed by @maxvyshniakov/package-kit";
// What managed hooks said before the rename: sync still replaces those.
const LEGACY_MANAGED_MARK = "# Managed by @maxvyshniakov/repo-kit";
const isPackageKitManaged = text => text.includes(MANAGED_MARK) || text.includes(LEGACY_MANAGED_MARK);

/**
 * { name: contents } of every package-kit managed hook that applies:
 * `commit-msg` when `commitMsg` is true (`changelog.paths` configured);
 * `only` (`hooks.managed`) narrows the set (or `[]` opts out).
 */
export function managedHooks({ self = false, commitMsg = false, only } = {}) {
  const hooks = {
    ...(commitMsg ? { "commit-msg": commitMsgShim({ self }) } : {}),
  };
  if (only === undefined) return hooks;
  const list = Array.isArray(only) ? only : [only];
  const removed = list.filter(name => REMOVED_HOOKS.includes(name));
  if (removed.length) {
    throw new Error(`hooks.managed: ${removed.join(", ")} moved to Lanefather in 2.0.0 (run lanefather hooks sync --force); package-kit manages only ${MANAGED_HOOKS.join(", ")}`);
  }
  const unknown = list.filter(name => !MANAGED_HOOKS.includes(name));
  if (unknown.length) throw new Error(`hooks.managed: expected a list of ${MANAGED_HOOKS.join(", ")}, got ${JSON.stringify(only)}`);
  return Object.fromEntries(Object.entries(hooks).filter(([name]) => list.includes(name)));
}

function isSelf(root) {
  const manifest = path.join(root, "package.json");
  return fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, "utf8")).name === "@maxvyshniakov/package-kit";
}

/** managedHooks' options for a repository and its config (withDefaults; {} for the defaults). */
export function hookOptions(root, config = {}) {
  const paths = config.changelog?.paths;
  return {
    self: isSelf(root),
    commitMsg: paths !== undefined && paths !== null,
    only: config.hooks?.managed,
  };
}

export function syncHooks(root, config = {}) {
  const hooks = managedHooks(hookOptions(root, config));
  if (!Object.keys(hooks).length) return;
  const dir = path.join(root, ".githooks");
  fs.mkdirSync(dir, { recursive: true });
  const own = path.join(dir, "commit-msg");
  if (hooks["commit-msg"] && fs.existsSync(own) && !isPackageKitManaged(fs.readFileSync(own, "utf8"))) {
    throw new Error(".githooks/commit-msg is the repository's own; move its checks elsewhere (or rename it) before package-kit manages commit-msg");
  }
  for (const [name, contents] of Object.entries(hooks)) {
    fs.writeFileSync(path.join(dir, name), contents, { mode: 0o755 });
    fs.chmodSync(path.join(dir, name), 0o755);
    console.log(`Git hooks: wrote .githooks/${name}`);
  }
}

/** Problems with the tracked managed hooks, as messages. */
export function hookIssues(root, config = {}) {
  const issues = [];
  for (const [name, contents] of Object.entries(managedHooks(hookOptions(root, config)))) {
    const file = path.join(root, ".githooks", name);
    if (!fs.existsSync(file)) issues.push(`.githooks/${name} is missing; run package-kit hooks sync`);
    else if (fs.readFileSync(file, "utf8") !== contents) issues.push(`.githooks/${name} differs from package-kit's; run package-kit hooks sync`);
    else if (!(fs.statSync(file).mode & 0o111)) issues.push(`.githooks/${name} is not executable`);
  }
  const staleHooks = [
    ["pre-push", "run lanefather hooks sync --force to replace it with Lanefather's pre-push hook"],
    ["lane-check", "delete .githooks/lane-check and declare [[checks.steps]] in .lanefather.toml"],
  ];
  for (const [name, hint] of staleHooks) {
    const file = path.join(root, ".githooks", name);
    if (fs.existsSync(file) && isPackageKitManaged(fs.readFileSync(file, "utf8"))) {
      issues.push(`.githooks/${name} is a removed 1.x package-kit hook; ${hint}`);
    }
  }
  return issues;
}

function insideCheckout(root) {
  try {
    return git(root, "rev-parse", "--is-inside-work-tree") === "true";
  } catch {
    return false; // Not a Git checkout (for example an extracted archive).
  }
}

function hooksPath(root) {
  try {
    return git(root, "config", "--get", "core.hooksPath");
  } catch {
    return "";
  }
}

// Leaves a hooksPath that someone set deliberately to something else, and does
// nothing outside a Git checkout or in CI.
export function installHooks(root, env = process.env) {
  if (env.CI || !insideCheckout(root)) return;
  const current = hooksPath(root);
  if (!current) {
    git(root, "config", "--local", "core.hooksPath", ".githooks");
    console.log("Git hooks: core.hooksPath set to .githooks.");
  } else if (current !== ".githooks") {
    console.warn(`Git hooks: core.hooksPath is ${current}; not replacing it. Tracked hooks live in .githooks.`);
  }
}

/** Tracked hooks Git would not run as tracked, as messages; [] when all are active. */
export function hookStatus(root) {
  if (!insideCheckout(root)) return ["not a Git checkout"];
  const dir = path.join(root, ".githooks");
  const issues = [];
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const active = path.resolve(root, git(root, "rev-parse", "--git-path", `hooks/${name}`));
    let ok = false;
    try {
      fs.accessSync(active, fs.constants.X_OK);
      ok = fs.readFileSync(active).equals(fs.readFileSync(path.join(dir, name)));
    } catch {
      // missing or not executable
    }
    if (!ok) issues.push(`${name}: ${active} is not the tracked .githooks/${name}`);
  }
  return issues;
}
