// The repository's tracked Git hooks (.githooks) and their activation.
//
//   package-kit hooks install   point core.hooksPath at .githooks (the `prepare` script, on bun install)
//   package-kit hooks sync      write the managed hooks into .githooks
//   package-kit hooks check     fail when a managed hook differs from what sync writes (a verify step)
//   package-kit hooks status    fail when Git would not run every tracked hook (local diagnosis)
//
// Managed hooks: pre-push, a shim into package-kit's pre-push command;
// reference-transaction, a verbatim copy of Lanefather's hooks/reference-transaction
// (one writer for main and dev), pinned by REFERENCE_TRANSACTION_SHA256;
// lane-check, with a .lanefather.toml; and commit-msg, the changelog-entry guard,
// with changelog.paths. `hooks.managed` in package-kit.config.mjs narrows the set.
// Other files in .githooks belong to the repository.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "./git.mjs";
import { BUN_VERSION } from "./toolchain.mjs";

const kitRoot = fileURLToPath(new URL("..", import.meta.url));

export const REFERENCE_TRANSACTION_SHA256 = "92925634fb5a7009dce92ba3fd7645c44f79b7c2a6459dc4c447f0a304cd351a";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The pre-push shim finds package-kit in this checkout's node_modules, or in the
// main checkout's when a linked worktree has none installed. In package-kit's own
// repository it runs the sources.
export function prePushShim({ self = false } = {}) {
  const locate = self
    ? 'cli="$root/src/cli.mjs"'
    : `cli="$root/node_modules/@maxvyshniakov/package-kit/src/cli.mjs"
if [ ! -f "$cli" ]; then
  common=$(cd "$root" && cd "$(git rev-parse --git-common-dir)/.." && pwd)
  cli="$common/node_modules/@maxvyshniakov/package-kit/src/cli.mjs"
fi`;
  return `#!/bin/sh
# Managed by @maxvyshniakov/package-kit (package-kit hooks sync); do not edit.
# Runs \`bun run verify\` on the commits being pushed; skip once with git push --no-verify.
root=$(git rev-parse --show-toplevel)
${locate}
if [ ! -f "$cli" ]; then
  echo "pre-push: package-kit is not installed; run bun install. Nothing was pushed." >&2
  exit 1
fi
exec node "$cli" pre-push "$@"
`;
}

// This tracked entry also works in Lanefather's dependency-free smoke checkouts.
// The installed kit is used only to lease a frozen install; verification then
// runs from the target checkout's own locked package.
export function laneCheckShim() {
  return `#!/bin/sh
# Managed by @maxvyshniakov/package-kit (package-kit hooks sync); do not edit.
set -eu
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_QUARANTINE_PATH
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
cd "$root"
cli="$root/node_modules/@maxvyshniakov/package-kit/src/cli.mjs"
if [ ! -f "$cli" ]; then
  common=$(cd "$(git rev-parse --git-common-dir)/.." && pwd)
  cli="$common/node_modules/@maxvyshniakov/package-kit/src/cli.mjs"
fi
if [ ! -f "$cli" ]; then
  echo "package-kit lane: install dependencies in the main checkout with bun install first" >&2
  exit 1
fi
version=$(bun --version)
node -e 'const v=process.argv[1].split(/[.-]/).slice(0,3).map(Number), floor=${JSON.stringify(BUN_VERSION.split('.').map(Number))}; let c=0; for(let i=0;i<3;i++){if(v[i]!==floor[i]){c=v[i]-floor[i];break}} process.exit(Number.isNaN(c)||c<0?1:0)' "$version" || {
  echo "package-kit lane: Bun ${BUN_VERSION} or newer is required before installing" >&2
  exit 1
}
if [ -z "\${GITHUB_TOKEN:-}" ] && command -v gh >/dev/null 2>&1; then
  GITHUB_TOKEN=$(gh auth token 2>/dev/null) || GITHUB_TOKEN=""
  export GITHUB_TOKEN
fi
node "$cli" heavy 1 bun install --frozen-lockfile >&2
exec node "$root/node_modules/@maxvyshniakov/package-kit/src/lanefather.mjs" "$@"
`;
}

// The changelog-entry guard (changelog-entries.mjs). Besides the installed kit
// it finds a `package-kit` on PATH, for a repository without node_modules (a
// Python package, say). It fails open: when it cannot run the kit (no kit, no
// node, a kit without commit-msg) it warns and lets the commit through, and
// CI's check-changelog-entries remains the backstop.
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

export const MANAGED_HOOKS = ["pre-push", "reference-transaction", "lane-check", "commit-msg"];
const MANAGED_MARK = "# Managed by @maxvyshniakov/package-kit";
// What the managed hooks said before the rename: sync still replaces those.
const LEGACY_MANAGED_MARK = "# Managed by @maxvyshniakov/repo-kit";
const LANEFATHER_MANAGED_MARK = "# Managed by lanefather";
const BUILTIN_VERIFY_RE = /^\s*\[\[checks\.steps\]\]\s*(?:#.*)?$/m;

/** True when `.lanefather.toml` declares Lanefather's built-in `[[checks.steps]]` runner (fathers#303). */
export function usesLanefatherBuiltinVerify(root) {
  const file = path.join(root, ".lanefather.toml");
  if (!fs.existsSync(file)) return false;
  return BUILTIN_VERIFY_RE.test(fs.readFileSync(file, "utf8"));
}

/**
 * { name: contents } of every managed hook that applies: lane-check with
 * `lane`, commit-msg with `commitMsg`, reference-transaction outside package-kit
 * itself; when `lanefatherHooks` is true (Lanefather's built-in `[[checks.steps]]`
 * runner), pre-push and lane-check are deferred to `lanefather hooks sync`;
 * `only` (hooks.managed) keeps just the hooks it names.
 */
export function managedHooks({ self = false, lane = false, commitMsg = false, lanefatherHooks = false, only } = {}) {
  const hooks = {
    ...(!lanefatherHooks ? { "pre-push": prePushShim({ self }) } : {}),
    ...(lane && !lanefatherHooks ? { "lane-check": laneCheckShim() } : {}),
    ...(commitMsg ? { "commit-msg": commitMsgShim({ self }) } : {}),
    ...(!self ? { "reference-transaction": fs.readFileSync(path.join(kitRoot, "hooks/reference-transaction"), "utf8") } : {}),
  };
  if (only === undefined) return hooks;
  const unknown = Array.isArray(only) ? only.filter(name => !MANAGED_HOOKS.includes(name)) : [only];
  if (unknown.length) throw new Error(`hooks.managed: expected a list of ${MANAGED_HOOKS.join(", ")}, got ${JSON.stringify(only)}`);
  return Object.fromEntries(Object.entries(hooks).filter(([name]) => only.includes(name)));
}

function isSelf(root) {
  const manifest = path.join(root, "package.json");
  return fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, "utf8")).name === "@maxvyshniakov/package-kit";
}

/** managedHooks' options for a repository and its config (withDefaults; {} for the defaults). */
export function hookOptions(root, config = {}) {
  const paths = config.changelog?.paths;
  const builtinVerify = usesLanefatherBuiltinVerify(root);
  return {
    self: isSelf(root),
    lane: !builtinVerify && fs.existsSync(path.join(root, ".lanefather.toml")),
    commitMsg: paths !== undefined && paths !== null,
    lanefatherHooks: builtinVerify,
    only: config.hooks?.managed,
  };
}

export function syncHooks(root, config = {}) {
  const dir = path.join(root, ".githooks");
  fs.mkdirSync(dir, { recursive: true });
  const retired = path.join(dir, "reference-transaction");
  if (isSelf(root) && fs.existsSync(retired)) {
    const canonical = fs.readFileSync(path.join(kitRoot, "hooks/reference-transaction"), "utf8");
    if (fs.readFileSync(retired, "utf8") !== canonical) throw new Error("Preserve the customized reference-transaction hook before syncing package-kit's own hooks");
    fs.unlinkSync(retired);
  }
  const hooks = managedHooks(hookOptions(root, config));
  // commit-msg became managed later than the others: never replace a repository's own.
  const own = path.join(dir, "commit-msg");
  const managed = text => text.includes(MANAGED_MARK) || text.includes(LEGACY_MANAGED_MARK);
  if (hooks["commit-msg"] && fs.existsSync(own) && !managed(fs.readFileSync(own, "utf8"))) {
    throw new Error(".githooks/commit-msg is the repository's own; move its checks elsewhere (or rename it) before package-kit manages commit-msg");
  }
  const prePushFile = path.join(dir, "pre-push");
  if (
    hooks["pre-push"]
    && !config.hooks?.managed?.includes("pre-push")
    && fs.existsSync(prePushFile)
    && fs.readFileSync(prePushFile, "utf8").includes(LANEFATHER_MANAGED_MARK)
  ) {
    throw new Error(".githooks/pre-push is managed by lanefather; configure [[checks.steps]] in .lanefather.toml or set hooks.managed explicitly");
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
  const copy = fs.readFileSync(path.join(kitRoot, "hooks/reference-transaction"));
  if (sha256(copy) !== REFERENCE_TRANSACTION_SHA256) {
    issues.push("package-kit's hooks/reference-transaction does not match REFERENCE_TRANSACTION_SHA256");
  }
  for (const [name, contents] of Object.entries(managedHooks(hookOptions(root, config)))) {
    const file = path.join(root, ".githooks", name);
    if (!fs.existsSync(file)) issues.push(`.githooks/${name} is missing; run package-kit hooks sync`);
    else if (fs.readFileSync(file, "utf8") !== contents) issues.push(`.githooks/${name} differs from package-kit's; run package-kit hooks sync`);
    else if (!(fs.statSync(file).mode & 0o111)) issues.push(`.githooks/${name} is not executable`);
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
    console.log("Git hooks: core.hooksPath set to .githooks (pre-push runs bun run verify).");
  } else if (current !== ".githooks") {
    console.warn(`Git hooks: core.hooksPath is ${current}; not replacing it. The pre-push gate lives in .githooks.`);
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
