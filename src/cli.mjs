#!/usr/bin/env node
// package-kit <command> [args]; see README.md.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const USAGE = `Usage: package-kit <command>
  shoot <story id filter...> [<storybook url>|--url=] [--theme=light,dark] [--width=1280,375]
        [--browser=chromium,firefox,webkit,safari] [--out=<dir>] [--viewport]
                                   screenshot Storybook stories, under a lease of shoot.slots
  test-hygiene [--init [--reason TEXT]|--update] [--base REF] [--warn-lowered]
                                   shrink-only test rules: fixed sleeps, timing assertions, UI/CSS/DOM/console/mock rules,
                                   cannot-fail rules: assertions in a loop or an if that may never run;
                                   consumer rules: eslint-disable without a reason, unmarked package overrides
  hooks <install|sync|check|status>
                                   manage the package-specific commit-msg changelog guard
  check                            managed hooks, workflow references and packageManager match the kit
  migrate --check                  check agent docs, scripts/run-leased.mjs, and release/browser slot leasing
  migrate --sync                   copy the canonical templates/run-leased.mjs to scripts/run-leased.mjs
  check-changelogs [--release]
  check-changelog-entries <base>..<head>
                                   each commit changing changelog.paths adds an Unreleased line or says "Changelog: none"
  commit-msg <message file>        the commit-msg hook: the same check on the commit being made
  size [--json] [--warn-gone]      what each bundle of size.bundles holds and weighs, after a build
  size --init                      reference sizes for new bundles
  size --record-audit [--issue=<n>] [--date=YYYY-MM-DD]
                                   today's sizes are the audited ones
  release [<package>:]<level> [--date=YYYY-MM-DD]
  release-gate [<ref>] [--rerun | --rerun-failed] [--no-attest]
                                   the local release gate on a commit (default HEAD); records its commit status
  release-gate --mode              print release.gate: local or ci
  ci-gate                          in a workflow: whether a job that needs the checks runs (PACKAGE_KIT_NEEDS)
  publish [--resume]
  publish --prerelease <preid> --dist-tag <tag> [--ref <ref>] [--dry-run]
  notify                           request publish.notify's workflows again
  packed-consumer [--keep]`;

// Removed commands: each exits 1 with what to do instead.
export const REMOVED_COMMANDS = {
  tls: "package-kit tls was removed in 0.10.0: Bun 1.4.4, the floor package-kit and its setup-bun action require, already rejects the eMudhra chains. Delete the security:tls script.",
  adopt: "package-kit adopt was removed in 0.10.0: bump @maxvyshniakov/* pins by hand, or with bun update.",
  rust: "package-kit rust was removed in 0.10.0: package-kit covers Bun JavaScript and TypeScript packages only. Run cargo directly.",
  friction: "package-kit friction was removed: the friction journal moved to mastack friction.",
  "file-budget": "package-kit file-budget was removed: use a project script or repository linter instead.",
  serve: "package-kit serve was removed: use a general HTTP server or project script instead.",
  verify: "package-kit verify was removed in 2.0.0: declare [[checks.steps]] in .lanefather.toml and run lanefather verify (or a project verify script).",
  "pre-push": "package-kit pre-push was removed in 2.0.0: run lanefather hooks sync --force so Lanefather manages .githooks/pre-push.",
  heavy: "package-kit heavy was removed in 2.0.0: run slotfather run -n <slots> -- <command> directly.",
  checks: "package-kit checks was removed in 2.0.0: browser.yml runs its checks via actions/browser-checks directly.",
  "verified-tree": "package-kit verified-tree was removed in 2.0.0: use the reusable verified-tree.yml workflow or actions/verified-tree action directly.",
};

export async function main([command, ...args]) {
  if (Object.keys(process.env).some(name => name.startsWith("REPO_KIT_"))) {
    const { legacyEnvironmentWarnings } = await import("./config.mjs");
    for (const warning of legacyEnvironmentWarnings()) console.error(warning);
  }
  if (Object.hasOwn(REMOVED_COMMANDS, command)) {
    console.error(REMOVED_COMMANDS[command]);
    return 1;
  }
  if (command === "check" && args[0] === "file-budget") {
    console.error(REMOVED_COMMANDS["file-budget"]);
    return 1;
  }
  if (command === "test-hygiene") {
    // A repository without package-kit.config.mjs (a Python one, say) gets the defaults.
    const [{ findRoot, loadConfig, LegacyConfigError }, { runTestHygiene }] = await Promise.all([import("./config.mjs"), import("./test-hygiene.mjs")]);
    let root = null;
    try {
      root = findRoot();
    } catch (error) {
      if (error instanceof LegacyConfigError) throw error;
      // No package-kit.config.mjs: the repository's defaults. A broken config still fails below.
    }
    let config;
    if (root) config = await loadConfig(root);
    else {
      const { execFileSync } = await import("node:child_process");
      config = { root: execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim() };
    }
    return runTestHygiene({ root: config.root, config, args });
  }
  if (!command || command === "help" || command === "--help") return usage(0);

  const { loadConfig } = await import("./config.mjs");
  const config = await loadConfig();
  switch (command) {
    case "shoot": {
      const [{ leaseSelf }, { parseShootArgs, runShoot }] = await Promise.all([import("./lease.mjs"), import("./shoot.mjs")]);
      // Bad arguments fail before the lease, not after a wait for it.
      parseShootArgs(args, { root: config.root, shoot: config.shoot });
      if (await leaseSelf(config.shoot.slots, { purpose: "shoot" })) return process.exitCode;
      return runShoot(config, args);
    }
    case "hooks": {
      const hooks = await import("./hooks.mjs");
      const [action] = args;
      if (action === "install") return hooks.installHooks(config.root), 0;
      if (action === "sync") return hooks.syncHooks(config.root, config), 0;
      if (action === "check" || action === "status") {
        const issues = action === "check" ? hooks.hookIssues(config.root, config) : hooks.hookStatus(config.root);
        return report(`Git hooks ${action}`, issues);
      }
      return usage();
    }
    case "check": {
      const { kitIssues } = await import("./check.mjs");
      return report("package-kit check", kitIssues(config.root, config));
    }
    case "migrate": {
      const { migrateIssues, syncRunLeasedTemplate } = await import("./migrate-check.mjs");
      const check = args.includes("--check");
      const sync = args.includes("--sync");
      const unknown = args.filter(arg => arg !== "--check" && arg !== "--sync");
      if (unknown.length || check === sync) return usage();
      if (sync) {
        const result = syncRunLeasedTemplate(config.root);
        console.log(`package-kit migrate --sync: ${result.changed ? `wrote ${result.path}` : `${result.path} already up to date`}`);
        return 0;
      }
      return report("package-kit migrate --check", await migrateIssues(config.root));
    }
    case "check-changelogs": {
      const { runCheckChangelogs } = await import("./check-changelogs.mjs");
      return runCheckChangelogs(config, { release: args.includes("--release") }) ? 0 : 1;
    }
    case "check-changelog-entries": {
      const { runCheckChangelogEntries } = await import("./changelog-entries.mjs");
      return runCheckChangelogEntries(config, args);
    }
    case "commit-msg": {
      const { runCommitMsg } = await import("./changelog-entries.mjs");
      return runCommitMsg(config, args);
    }
    case "size": {
      const { runSize } = await import("./size.mjs");
      return runSize(config, args);
    }
    case "release": {
      const { runRelease } = await import("./release.mjs");
      return runRelease(config, args);
    }
    case "release-gate": {
      const { releaseGate, runReleaseGate } = await import("./release-gate.mjs");
      if (args.includes("--mode")) return console.log(releaseGate(config)), 0;
      return runReleaseGate(config, args);
    }
    case "ci-gate": {
      const { runCiGate } = await import("./release-gate.mjs");
      return runCiGate(config);
    }
    case "publish": {
      const { parsePublishArgs, runPrerelease, runPublish } = await import("./publish.mjs");
      const options = parsePublishArgs(args);
      if (options.mode === "prerelease") return runPrerelease(config, options);
      return runPublish(config, { resume: options.resume });
    }
    case "notify": {
      const [{ notifyAll }, { resolveToken }] = await Promise.all([import("./notify.mjs"), import("./token.mjs")]);
      return (await notifyAll(config.publish.notify, resolveToken().token)) ? 0 : 1;
    }
    case "packed-consumer": {
      const { runPackedConsumer } = await import("./packed-consumer.mjs");
      return (await runPackedConsumer(config, { keep: args.includes("--keep"), args })) ? 0 : 1;
    }
    default:
      return usage();
  }
}

function usage(code = 1) {
  (code ? console.error : console.log)(USAGE);
  return code;
}

function report(label, issues) {
  if (!issues.length) {
    console.log(`${label}: ok`);
    return 0;
  }
  console.error(`${label}:`);
  for (const issue of issues) console.error(`  ${issue}`);
  return 1;
}

// realpath: a bin reached through a symlink (node_modules/.bin, a linked
// package) runs from the file the link names.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const code = await main(process.argv.slice(2));
    // Not process.exit: piped output is written asynchronously.
    if (code !== undefined) process.exitCode = code;
  } catch (error) {
    console.error(`package-kit: ${error.message}`);
    process.exitCode = 1;
  }
}
