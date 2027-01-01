# @maxvyshniakov/package-kit Changelog

Versions and release rules: [README.md](README.md#versioning).

## Unreleased

### Added

- `test-hygiene`: two opt-in rules (`testHygiene.rules`) for assertions a passing test may never have run. `unguarded-loop-assert` flags assertions in a loop over a collection that may be empty, without a check before or after the loop that it is not; `conditional-assert` flags assertions behind an `if` when another branch, or a missing `else`, asserts nothing. An `expect.assertions(n)` that always runs satisfies both. They are exported as `CANNOT_FAIL_RULES`, `CANNOT_FAIL_HINTS`, `unguardedLoopAssertFindings` and `conditionalAssertFindings`, apart from `EXTRA_RULES`; `scanExtraSource` runs them when its `rules` name them, and their counts go into `extraBaseline` when set (#46).
- `test-hygiene --init` adds rules enabled after the baseline was written to the existing file (`baseline`, `extraBaseline` or `consumerBaseline`, the last with `--reason`) and leaves every other count alone. It refused with "exists; use --update", and `--update` recorded zero for them, so their counts had to be written by hand. The check and `--update` now fail on every enabled rule that an existing baseline file does not hold, also one without findings, and name it: the base commit limits only rules its baseline holds. Run `--init` once to record them (#46).

### Fixed

- `test-hygiene --update` keeps the counts and reasons a baseline holds for rules that are off, as `--init` does, instead of deleting them, and writes no baseline file where there is none (#46).
- `test-hygiene`: read a regex right after the header of a braceless `if`, `while`, `for` or `with` (`if (a) /don't/.test(b)`) as a regex. It was read as a division, so a quote or backtick in it hid the rest of the line or the file from the extra rules. `maskJs` also returns the spans of `regexes` (#46).
- `release-gate`: on macOS, the software-compositing probe and the wrapped Chromium executables start with `--use-mock-keychain --password-store=basic`, so a Chromium started without Playwright does not ask for access to the login keychain ("Chromium Safe Storage").
- `release-gate`: a Chromium that cannot be started (missing or not executable) fails the gate's `software Chromium` leg with the reason, instead of crashing the gate and leaving a `package-kit-chromium-*` directory in the temporary directory.
- `release-gate`: the software-compositing probe reports every failure to start Chromium as `Chromium did not start: <reason>` with the original error as `cause`, and fails as soon as Chromium exits or closes its DevTools connection, with the exit code and stderr, instead of waiting for the timeout.
- `release-gate`: a step whose command cannot be started (not a program, arguments and environment too long) fails its leg and records the failed gate, instead of ending the gate with a bare `spawn` error and no record.
- `release-gate`: the software-compositing probe leaves no timer, DevTools request or connection attempt behind when it ends, retries removing its temporary profile while a process Chromium left behind still writes to it, and never reports a failed removal instead of the reason Chromium failed.
- `templates/run-leased.mjs`, `shoot` and `release-gate`: a leased command that `spawn` refuses (not a program, arguments and environment too long, out of file descriptors) exits 127 with the reason and removes its signal handlers, instead of crashing and leaving `SIGTERM`, `SIGHUP` and `SIGINT` handled. Run `package-kit migrate --sync` to update a repository's `scripts/run-leased.mjs`; `migrate --check` and `release-gate` fail until then.
- `shoot` and `release-gate` lease through the shipped `templates/run-leased.mjs` instead of an older copy of it, so a signal or a second event after their command ended no longer matters. Their message when `PACKAGE_KIT_SLOT_WAIT` runs out now starts with `run-leased:`.
- `safari`: a focus watcher that cannot start because the process is out of file descriptors fails the launch with that reason, instead of a `TypeError` followed by an unhandled rejection.
- `release-gate`: the Bun version check runs the `bun` on the `PATH` the gate's steps use, when a caller passes its own environment, instead of the one on the gate process's `PATH`.
- `publish`: a caller that passes its own environment to `runPublish` or `runPrerelease` gets its `GITHUB_TOKEN`, `PATH` and the rest of it used for the token lookup (`gh` included), the npm version check, `git`, packing, the packed-consumer check and `bun publish`, instead of the publishing process's own. A token from `gh` also reaches packing and the packed-consumer check's `bun install`.
- `packed-consumer`: `runPackedConsumer`, `packedArchives` and `inspectTarball` take an `env` for the commands they run, `process.env` by default.
- `update-package-kit.yml`: a repository with a `scripts/run-leased.mjs` gets it synced to the new version's template (`package-kit migrate --sync`) and committed with the update, so `migrate --check` and `release-gate` do not fail on the old copy. When syncing it or the managed hooks fails, the fallback pull request says so.
- `update-package-kit.yml`: the pull request for a major version bump says the bump needs a review, instead of claiming that a direct push was rejected.
- `publish`: `runPublish` started from a Git hook drops the hook's `GIT_DIR`, `GIT_WORK_TREE` and related variables, as `runPrerelease` does, so `git`, packing and the uploads work on the published repository.
- `publish`: `runPublish` requests the `publish.notify` workflows through the `fetch` its caller passes, instead of the global one.
- `packed-consumer` and `size`: `"exports": "./index.mjs"`, or a conditions object without subpaths, is the package's root export. A string was read character by character, and `size` found no `"."` export.
- `packed-consumer` and `size`: an export with nested conditions, a fallback array or a `node` condition resolves to the file Node's `import` loads, the first matching condition in the manifest's order. Nested conditions crashed `size`; `packed-consumer` did not import an entrypoint exported through an array or `node` alone.
- `docs/reference.md`: the `update-package-kit.yml` inputs match the workflow: `branch` defaults to `dev`, `timeout-minutes` (20) is listed, and the nonexistent `verify` is gone.
- `docs/reference.md`: `browser.yml`'s `build` and the actions' `token` list their defaults, and the default `runner` is `["ubuntu-latest"]` everywhere.

## 2.4.0 - 2026-12-30

### Added

- `verified-tree.yml` and `actions/verified-tree`: `single-mode: true` reuses a green run of the same tree, workflow file and platform from any branch, so pushing a verified `dev` tree to `main` skips the repeat. For workflows without a separate `--release` mode; off by default, and callers of `verify.yml` leave it off (#45).

## 2.3.0 - 2026-12-25

### Added

- `test-hygiene`: add opt-in consumer rules (`testHygiene.consumer: true`) over application sources: `eslint-disable-reason` flags `eslint-disable*` comments without `-- <reason>`, and `package-override` flags `[data-slot=...]` selectors, private package custom properties (`--sk-*`) and `!important` unless marked `UPSTREAM(owner/repo#N)` for a third-party package. Existing findings go into a shrink-only `consumer-hygiene-baseline.json` that requires a reason per rule (`--init --reason "<why>"`); `publicHooks`, `privateProperties`, `ownedOwners`, `consumerFiles`, `consumerExclude` and `consumerBaseline` configure them (#44).
- `size`: check what a package's bundles hold and weigh. Each bundle in `size.bundles` has a package allowlist and optional required, lazy, excluded and size-bounded modules; bytes are a report, except a jump above 5% (and 5,000 B) since the last release, which needs a `jumpNotes` entry. `release` refuses on a failed check or an open audit issue before it writes anything, adds the sizes to the changelog, and opens an audit issue when a bundle grew 5% since the last audit. Off without a `size` section ([Bundle sizes](docs/reference.md#bundle-sizes)).
- `packed-consumer`: `packedConsumer.allowedDependencies` fails on any package that installing the archive brings beyond the list.
- The GitHub client reads, lists and creates issues.

### Fixed

- `release` refuses an unknown argument: `release patch --dry-run` cut a real release.
- `test-hygiene`: read JSX as JSX in the extra test rules: multi-line attributes, text with apostrophes, slashes or URLs, and tags told from TypeScript generics no longer hide or invent findings on the rest of the line. `maskJs` also returns `strings` and `literals` (#44).

## 2.2.0 - 2026-12-21

### Changed

- Raise the Bun toolchain floor (`BUN_VERSION`, `actions/setup-bun`, `packageManager`, `engines.bun`) from `1.4.4` to `1.5.0`.
- Update `actions/npm-publish` to `actions/setup-node@v7.2.0` with default `node-version: "26"` (Node 26 LTS).

## 2.1.1 - 2026-12-15

### Changed

- `release-gate` now installs Playwright Chromium with `chrome-headless-shell` on macOS (`bunx playwright install chromium`, keeping `--no-shell` on non-macOS platforms), requires and wraps the matching headless shell alongside full Chromium, and probes software compositing on both binaries.

## 2.1.0 - 2026-12-09

### Added

- Add composite action `actions/safe-checkout` (used by `verify.yml`, `browser.yml`, `deploy-storybook.yml`, `release.yml`, and `update-package-kit.yml`) to heal stale `core.sparseCheckout` / `.git/info/sparse-checkout` / `skip-worktree` or corrupt Git state before checkout, assert `package.json` exists afterward, and wipe-and-retry checkout once before failing (#41).
- Ship a tested canonical `templates/run-leased.mjs` wrapper in the published npm tarball (`files` and `./templates/run-leased.mjs` export) supporting `--label`, `PACKAGE_KIT_SLOT_*`, `ENOENT` -> exit `127`, and Slotfather self-lease fallback (#42).
- Add `package-kit migrate --check` (and `package-kit migrate --sync`) to fail on stale `package-kit@1` references in `AGENTS.md` / `docs/agents/**`, consumer `scripts/run-leased.mjs` drifting from `templates/run-leased.mjs`, and missing explicit `release.slots` or unleased browser verification scripts, and wire it into `release-gate` pre-flight alongside the stale-package-kit check (#42).

### Changed

- `test-hygiene`: extend `browser-fixed-sleep` to flag `browser("wait", <ms>)` and `browser('wait', <ms>)` CLI-wrapper fixed waits while continuing to allow `// sleep-ok: <reason>` justifications, zero waits, non-numeric selector/flag waits, and non-wait `browser(...)` calls (#43).
- `release-gate` now enforces `migrate --check` in pre-flight before running verification legs; consumers can run `package-kit migrate --sync` to sync `scripts/run-leased.mjs` and resolve reported migration drift (#42).

## 2.0.0 - 2026-12-08

### Breaking

- Remove the non-package commands `friction`, `file-budget` (`check file-budget`), and `serve`, along with the `@maxvyshniakov/package-kit/serve` and `@maxvyshniakov/package-kit/friction-contract.json` exports, the top-level `file-budget` helpers, and the `fileBudget` config section (#39). Each removed command exits 1 with what to use instead (`mastack friction`, a project script or repository linter, or a general HTTP server / project script). To upgrade, delete any `fileBudget` section from `package-kit.config.mjs`, remove `file-budget` / `check file-budget` / `serve` / `friction` scripts, and replace any `@maxvyshniakov/package-kit/serve` or top-level `file-budget` helper imports.
  No transition period: `friction` was deprecated in 0.10.0 in favor of `mastack friction`, and a cross-repository audit of all four library consumers (`sid-kit`, `data-grid`, `inline-measure`, `text-truncate`) confirmed zero consumers use `package-kit file-budget`, `fileBudget`, `package-kit serve`, or `@maxvyshniakov/package-kit/serve`; consumers pin exact versions so nothing breaks until they upgrade.
- Remove duplicate generic verification, lane-adapter, slot-wrapper, and generic hook machinery (`verify`, `pre-push`, `package-kit-lane`, `heavy`, `checks`, `verified-tree` CLI commands; `src/verify*`, `src/pre-push.mjs`, `src/lanefather.mjs`, `src/plan.mjs`, `src/failure-evidence.mjs`, `src/slotfather.mjs`, `hooks/reference-transaction`; `package-kit-lane` bin, `./plan` export, `chain`/`plan*` top-level exports, and `verify`/`prePush` config sections), slimming `package-kit hooks` to manage only the package-specific `commit-msg` changelog guard and moving reusable workflow helpers into `actions/browser-checks` and `actions/verified-tree` (#40). Each removed command exits 1 pointing to `lanefather verify`, `lanefather hooks sync`, `slotfather run`, `actions/browser-checks`, or `verified-tree.yml`. To upgrade, move verification steps into `.lanefather.toml` `[[checks.steps]]`, run `lanefather hooks sync` for `pre-push` and `reference-transaction`, replace `package-kit heavy` calls with `slotfather run`, and configure release-gate slots/browser via `release.slots` / `release.browser` or `verify:browser` scripts.
  No transition period: Lanefather natively owns `[[checks.steps]]` verification and managed hooks (`fathers#303`), `1.3.0` already bridged the transition by auto-deferring hooks, and all consumers pin exact `@maxvyshniakov/package-kit` tarballs/versions so `2.0.0` breaks nothing until a consumer opts in.

### Added

- Document the shared `@tanstack/oracles` convention (`docs/reference.md`: exact devDependency pin, `oracles/*.oracle.test.ts` + `*-model.ts` layout, deterministic push-gate `oracles` step vs nightly `ORACLE_RUNS_MULTIPLIER=25` + `oracle-gaps`, and the failing-seed `Replay:` contract) (#35).
- Add dependency-free deterministic seeded property tests (`test/properties.test.mjs`, `SEED` override) covering `semver` total ordering, compound ranges and `nextVersion`, `glob` agreement with an independent recursive reference matcher, `changelog` parse/format round-trip stability, and `maskJs` length, newline and comment/string masking semantics (#36).
- `release-gate`: record per-leg outcome state (passed legs, failed leg/command, parsed failed step names, exit code, host load, environment metadata) in `.git/package-kit-gate/<sha>.state.json`, and support `--rerun-failed` to skip already-passed legs, rerun only the failed leg, and classify retry outcomes as `flaky-under-load`, `flaky`, `regression`, `changed-failure`, or `unknown-failure` (#32).
- Add reusable workflow `.github/workflows/update-package-kit.yml` to bump `@maxvyshniakov/package-kit` and workflow refs in consumer repositories, sync managed hooks when present, run `bun run verify`, and push directly when green or open a pull request on failure (#30).
- Add an optional `notify` job in `.github/workflows/release-npm.yml` (gated on `vars.PACKAGE_KIT_CONSUMERS` and `secrets.DISPATCH_TOKEN`) that sends `repository_dispatch` (`package-kit-released`) with the published version to configured consumer repositories (#30).
- Export `./safari` (`./src/safari.mjs`) from `package.json` (#24).

### Changed

- Bump pinned `actions/checkout` references across `.github/workflows/*.yml` and `docs/templates/*.yml` to `3d3c42e5aac5ba805825da76410c181273ba90b1` (`v7.0.1`, Node 24 compatible) (#24).

### Fixed

- `release-gate`: check the target commit's `@maxvyshniakov/package-kit` pin / `bun.lock` version before running, refusing with a `bun install` hint when the loaded `package-kit` is older than the target commit and warning on other version drift (#31).
- `release-gate`: pass `--release` to the browser verification leg (`verify -- --browser --release` / `verify:browser -- --release` for kit-backed scripts) (#24).
- `check-changelogs` rejects `- Breaking:` bullets (case-insensitive) placed outside a `### Breaking` section and instructs moving them under `### Breaking` (with `No transition period:` when under `## Unreleased`) (#24).

## 1.3.0 - 2026-12-08

### Changed

- Clarify the scope boundary between `@maxvyshniakov/package-kit` (JS/TS package release, publish, changelog, packed-consumer, Storybook/shoot, file-budget, test-hygiene, and CI workflows) and Lanefather's built-in declarative verify runner and `lanefather hooks sync` (`fathers#303`, #38): non-package repositories no longer need `@maxvyshniakov/package-kit`.
- `package-kit hooks sync` and `package-kit check` (`hookOptions` / `managedHooks` / `usesLanefatherBuiltinVerify`) automatically defer `pre-push` and `lane-check` to Lanefather when `.lanefather.toml` declares `[[checks.steps]]`, and `syncHooks` refuses to overwrite a Lanefather-managed `.githooks/pre-push` unless `hooks.managed` explicitly selects `"pre-push"` (#38).

## 1.2.2 - 2026-11-29

### Changed

- Sync the pinned `hooks/reference-transaction` copy (and `REFERENCE_TRANSACTION_SHA256`) with Lanefather so unlocked `main` and `dev` ref updates are refused in Antigravity (`ANTIGRAVITY_*`) and T3 Code (`T3CODE_*`, `T3_*`) agent sessions alongside `CLAUDECODE=1` and `CODEX_*` (requiring non-empty session values while ignoring empty variables and static `*_CLI_PATH`, `*_HOME`, `T3CODE_LAN`, `T3_BOOT_*`, and `T3_SERVICE_*` settings), naming the matched variable in the refusal message (#29).

## 1.2.1 - 2026-11-28

### Fixed

- `test-hygiene`: permit newly adopted rules whose key is absent from the committed base baseline file, instead of flagging their initial entries as raises from `0`.

## 1.2.0 - 2026-11-28

### Added

- Export `@maxvyshniakov/package-kit/test-hygiene` (`src/test-hygiene.mjs`) with unified JS/TS lexical masking (`maskJs`) and consolidated shrink-only rules: `classname-split`, `css-file-read`, `unasserted-computed-style-spy`, `browser-fixed-sleep`, `unfiltered-console-spy`, and `inline-browser-mock` (Refs #28).
- Support `--base <ref>` (with closest merge-base resolution across `origin/dev`, `origin/HEAD`, and `origin/main`), `--warn-lowered`, and `testHygiene.{extraBaseline,browserChecks,browserExclude,mockAdapters}` in `package-kit test-hygiene` (Refs #28).

## 1.1.0 - 2026-11-27

### Added

- `package-kit publish --prerelease <preid> --dist-tag <tag> [--ref <ref>] [--dry-run]` publishes an immutable prerelease (`X.Y.Z-<preid>.N`) from a captured commit archive under an explicit non-`latest` dist-tag, skipping the release gate and never creating Git tags or mutating the working tree (#20).
- `package-kit-lane` emits strictly-typed `failure_evidence` v1 (`{ version: 1, comparable, context, cases }`) on `failed` check rows so `lanefather check` can classify pre-existing base failures across worktrees, emitting `comparable: false` for timed-out, signal-killed, interrupted, oversized-log, incomplete, or empty-log failures and omitting `failure_evidence` on non-`failed` rows.
- `package-kit-lane` plans (`planChecks`, `planSmoke`) and verification reports advertise `capabilities: ["base"]` so Lanefather passes `--base <ref>` on scoped lane check runs and their solo reruns (Refs #27).
- `test-hygiene` `ui-assertion` catches asserted `getAttribute("class")` / `getAttribute('class')` and `.matches(".<class>")` class-pinning evasions while allowing ARIA and data-attribute selectors such as `.matches("[role='button']")` and `.matches("[data-state='open']")` (Refs #27).

### Fixed

- `release-gate` Chromium compositing probe (`compositingStatus`) fails fast when Chromium dies on a signal, uses `/tmp` when `TMPDIR` is too long for Unix domain sockets, and retries once with `--no-sandbox` on Linux hosts where AppArmor blocks unprivileged user namespaces.
- `verify` process tracking detects orphaned step daemons reparented to an ancestor subreaper (such as `systemd --user` on Linux) in addition to PID 1, so peak memory accounting and timeout cleanup catch orphaned child daemons on systemd-user hosts.
- `check-changelogs` fails a release section (`## Unreleased` or `## x.y.z`) that holds the same `### <Heading>` twice, as a `merge=union` merge of two branches that each added `### Added` leaves it, naming the section, the heading and both lines.

### Changed

- Print the package's own `npmjs.com/package/<name>/access` trusted-publishing checklist when `npm publish` fails with `ENEEDAUTH`, and document per-package trusted-publisher setup in `docs/reference.md`.
- Sync the pinned `hooks/reference-transaction` copy (and `REFERENCE_TRANSACTION_SHA256`) with Lanefather (`2b54f8a`): allow `git pack-refs` / `git gc --auto` no-op updates, block `0->0` branch deletions, allow `ORIG_HEAD` deletion, and guard case-insensitive `main`/`dev` on macOS.
- `package-kit-lane` stamps the verified tree via `lanefather stamp record` after a passing full run on a clean checkout, emitting `Verified tree <tree> stamped.` for Lanefather while staying backwards compatible when `lanefather` is older or unavailable.

## 1.0.1 - 2026-11-23

### Changed

- Document enabling "Allow npm publish" and running `release-npm.yml` once to validate npmjs.org trusted publishing in `docs/templates/release-npm.yml` (Refs #23).

## 1.0.0 - 2026-11-23

### Breaking

- `@maxvyshniakov/repo-kit` is now `@maxvyshniakov/package-kit`, published to npmjs.org with provenance instead of GitHub Packages, from the renamed repository `maxvyshniakov/package-kit` (Refs #23). To move a consumer:
  - Depend on `@maxvyshniakov/package-kit` instead of `@maxvyshniakov/repo-kit`, and import `@maxvyshniakov/package-kit` (and its `/changelog`, `/plan`, `/publish`, `/release`, `/serve`, `/shoot`, `/packed-consumer`, `/safari-background`, `/friction-contract.json` exports).
  - The commands are `package-kit` and `package-kit-lane` (were `repo-kit` and `repo-kit-lane`); a `package.json` script named `repo-kit` becomes `package-kit`.
  - Rename `repo-kit.config.mjs` to `package-kit.config.mjs`. A repository that has only `repo-kit.config.mjs` fails every command that reads the config, saying what to rename.
  - Every `REPO_KIT_*` variable is now `PACKAGE_KIT_*` (`PACKAGE_KIT_SLOT_WAIT`, `PACKAGE_KIT_VERIFY_SLOTS`, `PACKAGE_KIT_CHECKS`, ...). `package-kit` and `package-kit-lane` name each `REPO_KIT_*` variable still set on stderr, with its replacement. With Lanefather, set `slot_env = "PACKAGE_KIT_SLOT"` in `.lanefather.toml`.
  - Workflows call `maxvyshniakov/package-kit/.github/workflows/...` and `maxvyshniakov/package-kit/actions/...`; `package-kit check` fails until they do.
  - Run `package-kit hooks sync` and commit `.githooks`: the managed hooks now run `node_modules/@maxvyshniakov/package-kit`. Sync replaces hooks the old package wrote, `commit-msg` included.
  - `release-gate` keeps its record in `.git/package-kit-gate/` (was `.git/repo-kit-gate/`), temporary files and caches take the `package-kit` name, and the managed pre-push hook records passed commits in `package-kit-verified`. Commits recorded under the old names still count as passed.
  `publish.registry` still defaults to `"github"`: consumers keep publishing to GitHub Packages unless they set `"npm"` or `["github", "npm"]`. The friction journal keeps `source: "repo-kit"` for entries `package-kit friction log` writes, so readers see one writer.
  No transition period: the package name and its commands are what consumers install and call, and npmjs.org gets a new package rather than a new version of the old one, so each consumer switches once when it moves its pin. `@maxvyshniakov/repo-kit` 0.10.0 and older stay on GitHub Packages, so pinned consumers keep working until they move.

### Added

- `.github/workflows/release-npm.yml` publishes package-kit itself to npmjs.org: a `check` job runs `verify --release`, then a `publish` job with `contents: write` and `id-token: write` runs `./actions/npm-publish` from the same commit (Refs #23).
- `actions/npm-publish` takes `kit`, the package-kit executable that leases the publication (default `node_modules/.bin/package-kit`).

## 0.10.0 - 2026-11-23

### Breaking

- Repo-Kit is now a kit for Bun JavaScript and TypeScript packages only (repo-kit#23). These commands, exports and options are gone:
  - `repo-kit tls`, the TLS gate, the `security:tls` script it backed, and its step in `actions/setup-bun`, `release-gate` and `publish`.
  - `repo-kit adopt` and `@maxvyshniakov/repo-kit/adopt` (with its top-level exports `planAdopt`, `runAdopt` and the rest).
  - `repo-kit rust` and `@maxvyshniakov/repo-kit/rust`.
  - `repo-kit publish --prerelease PREID --dist-tag TAG [--dry-run]` and `@maxvyshniakov/repo-kit/publish-prerelease`.
  - `@maxvyshniakov/repo-kit/perf-budget`. `repo-kit test-hygiene` still treats a call to a `perfBudget` / `perf_budget` helper as a budget; a repository that wants one defines it beside its tests.
  - `pyproject.toml` version sources (`changelog.versionSource`). `check-changelogs`, `release`, `check-changelog-entries` and `publish` read `package.json` only, and a repository without one fails with "package.json not found".

  `repo-kit tls`, `adopt` and `rust` exit 1 with a message saying what to use instead, and `publish --prerelease` fails the same way. To upgrade, delete the `security:tls` script from `package.json`. Bun 1.4.4, the oldest Bun Repo-Kit and `actions/setup-bun` accept, already rejects the eMudhra chains the gate looked for.
  No transition period: a cross-repository audit (2026-11-23) found no consumer that calls `adopt`, `rust`, `publish --prerelease`, `perf-budget` or a `pyproject.toml` version source. No verify step or workflow runs `security:tls`, and the Bun floor already checks what the TLS gate checked. Consumers pin exact tags, so nothing changes until one moves its pins, and that same change deletes the script.
- `repo-kit.config.mjs` is validated when it loads. An unknown section or key fails every command that reads the config. So does an unknown key of a `publish.notify` target or of a verify step (in `verify.steps` and `verify.browser`). The error names the key's path, the nearest known key ("unknown key verify.cheapp; did you mean cheap? It is a key of each verify step") and the keys that section takes. Keys earlier releases read (`adopt`, `rust`, `changelog.versionSource`) instead say which release removed them. Every key the consumer configs set today passes.
  No transition period: Repo-Kit ignoring a key it doesn't know is the defect being fixed. A warning-only period would keep a typo like `stepTimout` doing nothing in every CI run that doesn't show its log.

### Added

- `publish` can publish to npmjs.org (repo-kit#23). `publish.registry` is `"github"` (GitHub Packages, the default, unchanged), `"npm"` or `["github", "npm"]`, and `publish.access` is npm's `--access` (`"public"` by default, or `"restricted"`). With npm listed, `publish` packs one archive, runs `packed-consumer` on it, uploads those bytes to each registry (npmjs.org with `npm publish`, trusted publishing and, from a public repository, `--provenance`), waits until every registry serves the version and tags only when each serves the archive's integrity and npmjs.org holds the provenance attestation it should. It refuses outside GitHub Actions, without `id-token: write`, with npm older than 11.5.1, or with a `publishConfig.registry` that sends the upload elsewhere. `--resume` publishes to the registries still missing the version, with the bytes one already serves.
- `actions/npm-publish` installs npm 11.5.1 or newer for trusted publishing and runs the publish command; `docs/templates/release-npm.yml` is the caller job that grants it `id-token: write`. `release.yml`'s permissions are unchanged, so its callers need no change.
- `packed-consumer` checks given archives instead of packing (`runPackedConsumer(config, { tarballs })`), so `publish` checks the exact archive it uploads.

### Changed

- Upgrading from 0.6.0 (Data Grid, Sid-Kit and Flow Canvas pin it today) also switches on keys those configs already set but 0.6.0 never read. Since 0.9.0, `cheap: true` runs a step in the cheap-first tier, `verify.canary` adds those checks to `--changed` plans when a `verify.runner` path changes, and `verify.inert` paths change no plan. Check the effect after the bump with `repo-kit verify --changed --plan`.
- `actions/setup-bun` is now named "Set up Bun". It installs Bun and runs `bun install --frozen-lockfile`, nothing else.

### Deprecated

- `repo-kit friction log|report|export` is moving to Mastack's `friction` command, which already writes the journal. It works as before but prints a deprecation line on stderr, so piped `report --json` and `export` output is unchanged. It will be removed once Mastack ships `report` and `export`.

## 0.9.0 - 2026-11-22

### Added

- Change-aware verification planning (repo-kit#5): steps in `verify.steps` and `verify.browser` may now declare `inputs` (repository-relative path globs with `*`, `?`, `**`, `{a,b}`, trailing `/`, and `!` exclusions), `always: true` (runs on every non-empty change while its `inputs` still own their paths), `cheap: true` (runs in the cheap-first tier before heavier steps; a red cheap step stops heavier steps from starting), `smoke: true` (tags steps for narrow post-merge smoke), and `scopeArgs({ paths, matchedPaths, full, release })` (appends dynamic arguments on scoped runs while full runs stay unfiltered). `verify` also accepts `inert` (tracked paths no check reads), `runner` + `canary` (canary checks when gate config/runner files change), and `smoke` (array or `({ paths, plan, checks }) => ids` for narrow post-merge smoke).
- `repo-kit verify --changed [--base REF] [--plan] [--json] [--no-reuse]`: selects and runs only the checks whose inputs (or transitive producers' inputs) changed against `REF` (default `HEAD`), plus `always` checks, falling back to a full run when an unowned path changed. `--plan` prints the selection without acquiring a lease or running checks.
- Local verified-tree check reuse: on a clean committed Git checkout, passed checks are cached per `(HEAD^{tree}, platform, step command)` under the repository's shared Git common dir and reused on repeat runs (only when all dependents of a producer are also reusable, so artifact-producing steps still run when a dependent must run). Pass `--no-reuse` or `REPO_KIT_NO_REUSE=1` to bypass.
- Yield between checks under a `--yieldable` Slotfather lease (`SLOTFATHER_YIELD`): `verify` drains running steps, calls `slotfather yield`, and resumes once slots are regained, while stripping `SLOTFATHER_YIELD` from child step environments.
- `@maxvyshniakov/repo-kit/plan` (and top-level exports `planChecks`, `planSmoke`, `changedPaths`, `createMatcher`).
- Add explicit prerelease publication from a captured commit, with a non-latest dist-tag and dry-run support (repo-kit#20). Validate packed provenance before upload, refuse first uploads that could assign `latest`, and preserve configured package eligibility; keep stable release gates and Git refs unchanged.
- `repo-kit serve <dir> [--port N] [--host 127.0.0.1]` and `@maxvyshniakov/repo-kit/serve` (repo-kit#22): a dependency-free HTTP/1.1 Keep-Alive static preview server with a 2048-connection listen backlog, `GET`/`HEAD` support, `Cache-Control: no-cache` on `.html` and `.json` (`iframe.html`, `index.json`), `public, max-age=31536000, immutable` on hashed `/assets/*`, a strict path-traversal and symlink-escape guard (`403`), clean MIME types, and graceful `SIGINT`/`SIGTERM` shutdown, replacing `python3 -m http.server` behind HTTP/2 reverse proxies.
- `repo-kit adopt [--json] [--apply] [--only <names>]` and `@maxvyshniakov/repo-kit/adopt` (repo-kit#2): inspects `@maxvyshniakov/*` registry pins and `file:.../*.tgz` vendored archives across a consumer's `package.json` files, queries GitHub Packages metadata, and selects the newest stable compatible set satisfying all intra-set `peerDependencies` ranges while reporting packages waiting on a peer or held via `adopt.hold`. Exits `0` when up to date, `10` when a newer compatible set exists, and `1` (warning without changing files) on lookup failure; `--apply` updates registry pins via `bun add --exact` and vendored archives under `<scope>-<name>-<version>-<sha12>.tgz` followed by `bun install`.

### Changed

- `repo-kit-lane --changed --base REF --plan [--smoke] --json` now returns scoped change-aware plans (and narrow `--smoke` plans) instead of always answering `full: true` when steps declare `inputs`, `always`, `inert`, or `runner`. Consumers that have not declared path scopes keep the existing `full: true` behavior unchanged.
- Safari story screenshots use the existing background STP launch/bridge pattern instead of WebDriver and focus handback (repo-kit#21). Runs share a lock with the canonical harness, monitor focus, refuse a pre-existing STP instance, and clean up only their own resources. A bounded native run verified viewport capture, no observed STP activation and owned-process cleanup. Lifecycle hardening also propagates finalization focus failures, cancels closed page polling, preserves background window visibility and sweeps newly started sync services; that hardening awaits renewed native acceptance before release.

## 0.8.0 - 2026-11-16

### Added

- `friction-contract.json`, shipped in the package and exported as `@maxvyshniakov/repo-kit/friction-contract.json`, is the friction journal format's source (repo-kit#19): schema version, fields with their types and required ones, kinds, limits, validation order and line encoding, how an event is built, the fingerprint rule and the export redaction rules, with golden build, validate, fingerprint and redact cases. `src/friction.mjs` reads its constants from it and runs every case in the tests; a change to the schema part fails the tests until it bumps the schema version and adds cases. A writer in another language keeps a pinned copy with its SHA-256. The friction module also exports `journalEvent` (the contract's write rule), `eventLine` (the journal line of an event) and `fingerprint(...parts)` (the contract's fingerprint rule). Built events and their lines are unchanged. An event handed to `appendEvent` as is is now written in schema order (missing fields as null, unnamed ones after them) with a long detail cut to 500 characters instead of refused; an invalid one still throws.

## 0.7.0 - 2026-11-13

### Added

- `repo-kit friction log|report|export`: a local, append-only journal of moments agents misread or misuse a package (schema version 1, `~/.local/state/friction/events.jsonl`, `FRICTION_JOURNAL` moves or turns it off). `report` ranks kinds, components and rules over a period; `export` writes a redacted bundle (counts and paraphrases, no projects, sessions, files or detail text) for a person to send. Runs without a `repo-kit.config.mjs` and never uploads anything.

## 0.6.2 - 2026-11-13

### Fixed

- The TLS gate no longer fails a machine just because `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` or `SSL_CERT_DIR` is set, as on a Mac with Homebrew's CA bundle. It reads the bundles they name (files, and the hashed-name and `.pem`/`.crt` files of the directories) and fails only when one holds an eMudhra incident root, naming the variable, the file and the certificate's subject, or when it cannot read a named path or finds no certificate there. `REPO_KIT_TLS_ALLOW_CA_ENV=1` now only lets such unreadable paths, and the operating system's and OpenSSL's default stores, through unchecked; it never allows an incident root. `npm_config_cafile` and `npm_config_ca`, which Bun does not read, are no longer checked. Nothing to change on upgrade; a machine that set `REPO_KIT_TLS_ALLOW_CA_ENV=1` only for a CA bundle can drop it.

## 0.6.1 - 2026-11-13

### Added

- The changelog check fails an Unreleased `### Breaking` entry that lacks an indented line `No transition period: <why>`, saying why a transition period could not avoid the break. Only Unreleased is checked; released sections stay as they are. A consumer with such an entry adds the line when it upgrades.

### Changed

- A tree counts as verified only for the platform it was checked on (owner decision 2026-11-13). `verified-tree.yml`, `actions/verified-tree` and `repo-kit verified-tree` take `platform` (`REPO_KIT_PLATFORM`; `<os>-<arch>` in Node's names, by default the lookup runner's) and count a commit status only when its context ends with that platform (the local gate's `Library checks (local, linux-x64)`, or `.../linux-x64` for a status another tool posts), and a check run only when its job's runner labels name no other OS or architecture; a new `platform` output says which platform counted. A green local gate on the Mac no longer skips a Linux run; a second run of the tree on the same platform still does. The deprecated `Library checks (local, macOS)` counts for macOS on any architecture (`darwin-*`), `(local, Linux)` and `(local, Windows)` likewise, unless the same commit also has a status naming the platform, as every 0.6.1 gate writes. Nothing to change on upgrade.
- The local release gate also records its commit status as `Library checks (local, <os>-<arch>)`, such as `Library checks (local, darwin-arm64)`, beside the old `Library checks (local, macOS)`. `publish` accepts either. A branch protection rule can require the new context now.
- `repo-kit shoot --browser=firefox` on a Playwright older than 1.57.0 (the first that launches the `moz-firefox` channel) fails at once, naming the version it needs and the one installed. The optional Playwright peer stays `>=1.50.0`; the other browsers need nothing new.
- `repo-kit shoot`: a story the Vite overlay never leaves, or one on Storybook's error display, gets no picture and the run fails naming it after the others; such a story used to be pictured with exit 0.

- The TLS gate (repo-kit#17) is offline and deterministic, about 2 ms instead of 6 s or more: Bun 1.4.4 or later, none of the eMudhra incident roots (by SHA-256 fingerprint) in `tls.rootCertificates`, and no environment variable that adds certificate authorities (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_USE_SYSTEM_CA`, `--use-system-ca`/`--use-openssl-ca` in `NODE_OPTIONS` or `BUN_OPTIONS`, `npm_config_cafile`/`npm_config_ca`). A machine that sets one of them (a Homebrew or corporate CA bundle) fails the gate until it unsets it or sets `REPO_KIT_TLS_ALLOW_CA_ENV=1`, which allows such variables when the bundles they name hold no incident root. The live probe of the incident hosts runs its 26 requests side by side and fails only when an incident host answers; timeouts and DNS errors warn instead of failing. `publish` still requires `registry.npmjs.org` to answer. The live probe stops asking the incident hosts on 2027-02-01. `repo-kit tls --offline` runs the gate alone.

### Deprecated

- The local release gate's status context `Library checks (local, macOS)` (and `(local, Linux)`, `(local, Windows)`): the gate writes it beside `Library checks (local, <os>-<arch>)` until the next batched minor release removes it. Move branch protection rules to the new context.

### Fixed

- `repo-kit shoot` (the overall review in repo-kit#3): the image decode no longer waits forever on an image that never loaded; the Vite overlay counts as a shown story, so its reloads run; SIGTERM and SIGHUP close the browser first, also one still launching, give up on a hung close after 10 s and exit at once on a second signal; Safari treats a safaridriver a killed run started (recorded by pid and start time) as dead and any other as live, stops its driver on every failed launch, quits only the automation window its own session started, fails a viewport narrower than Safari allows and warns about a shorter one.
- `packed-consumer` installs the optional peers the repository pins again, leaving out only those it declares no version of.

## 0.6.0 - 2026-11-12

### Breaking

- `verify.yml`, `browser.yml`, `deploy-storybook.yml` and `release.yml` default `runner` to `'["ubuntu-latest"]'` instead of the maintainer's self-hosted labels. A private repository that wants its self-hosted runner passes `runner: '["self-hosted", "homelab"]'` (or its own labels) when it moves its workflow pins to this release. In a public repository a `runner` containing `self-hosted` runs the job on `ubuntu-latest` and fails its first step. The guard sees the `self-hosted` label only, and not on `schedule` runs, whose event carries no repository visibility; it does not replace keeping self-hosted runners off public repositories (SECURITY.md).

### Added

- `verified-tree.yml` and `actions/verified-tree` (also `repo-kit verified-tree`): before the heavy jobs, look up a passed check run or commit status, accepted by a plan, on any commit with the same tree (the newest commits of main and dev, the commit itself, a pull request's head). Its `urls` output feeds the new `verified-url` input of `verify.yml` and `browser.yml`, which then skip every step and link the reused result. Opt-in: callers that do not add the job run as before.
- `verify.yml` and `browser.yml` take `junit` (and `junit-artifact`) to upload the JUnit reports their commands write; `repo-kit checks` writes per-check results and times as JUnit to `REPO_KIT_CHECKS_JUNIT`, which `browser.yml` uploads with them.
- `repo-kit test-hygiene [--init|--update]`: shrink-only rules over test files with a baseline (`test-hygiene-baseline.json`): fixed sleeps (`sleep-ok: <reason>` allows one), timing assertions outside the perf suite (ported from Straylight's perf budget check; a perf-helper caller outside the perf suite fails), and opt-in class-name and CSS-text assertions (`testHygiene.ui`). It runs only where a repository adds it, and without `repo-kit.config.mjs` too.
- `@maxvyshniakov/repo-kit/perf-budget`: `perfBudget(holds, message)` fails only under `REPO_KIT_PERF_BUDGETS=enforce` (the perf suite) and reports elsewhere.
- `chain()` takes a list of steps as one entry: a group that runs side by side after the entry before it. A step's `slots` option bounds side-by-side steps by the run's lease, and the step sees its share as `REPO_KIT_STEP_SLOTS`.
- `docs/templates/check.yml`: a caller running fast checks on main pushes, the full suite nightly and on release tags, skipping docs-only changes and verified trees.

### Changed

- `repo-kit-lane` leases the slots Lanefather passes with `--jobs` (capped by the configured `slots`/`browserSlots`) instead of always the configured ones: a Sid-Kit lane check given one job held three slots and used 1.6 cores. Where a slot has memory, it still leases enough slots for its largest step; a smaller lease is also a smaller memory budget.
- Slotfather lease labels name the project or lane and what runs (`sid-kit verify`, `lane-sk-api-surfaces check`, `sid-kit check:stories`) instead of the directory name, which in a worktree said nothing.

## 0.5.0 - 2026-11-11

### Added

- `changelog.versionSource: "pyproject.toml"` reads and releases a Python package's version from `pyproject.toml`'s `[project]` table; a repository without a root `package.json` uses it by default. `check-changelogs` compares it with the newest release and `release` sets it.
- The changelog-entry guard: with `changelog.paths` set, a commit changing those paths must add, change or remove a line under `## Unreleased` in its package's `CHANGELOG.md`, or carry the trailer `Changelog: none (<reason>)`, which covers the whole commit; merges and release cuts are exempt. `repo-kit check-changelog-entries <base>..<head>` checks a range, and `hooks sync` writes a managed `commit-msg` hook that checks each commit, skips `fixup!`/`squash!` commits, and warns instead of blocking when it cannot run the kit.
- `hooks.managed` limits the managed hooks `hooks sync` writes and `hooks check` expects, for a repository that wants only some of them.
- `verify.yml` takes `fetch-depth`, for a verify step that checks a range against its base branch.

### Changed

- `verify.yml` and `browser.yml` jobs declare `contents: read` and `packages: read`. Every current caller grants exactly these, so nothing changes for them; a caller granting more no longer passes it to the checks.
- Public-repository documentation: status and terms in the README, SECURITY.md and CONTRIBUTING.md, workflow runner guidance for outside callers, package metadata, and maintainer-specific hosts and links replaced with self-contained explanations.

## 0.4.0 - 2026-11-07

### Added

- `repo-kit-lane` exposes configured verification steps through Lanefather's plan/report contract, with real step logs, dependency outcomes, cancellation and committed-input checks.
- Consumers with `.lanefather.toml` receive a managed `lane-check` entry from `hooks sync`; it prepares the target checkout's frozen dependencies before running its locked adapter.
- Lane verification leases carry configured labels, named priority/ticket and metadata through the `REPO_KIT_SLOT_*` execution context.

- `prePush.releaseBranches` selects branches requiring release validation; the default remains `main` for consumers.

### Changed

- Replace the README's maintainer-specific introduction with use cases, a minimal setup and explicit tool boundaries; keep the detailed contract in the packaged reference.
- Repo-Kit's own pull-request checks use GitHub-hosted runners with checkout credentials disabled; reusable consumer runner defaults remain explicit configuration.

- The consumer protected-branch hook follows Lanefather's canonical source. `check:upstream` uses `LANEFATHER_DIR` (default `~/lanefather`) instead of Straylight's project copy; the pinned hash still guards installations without a source checkout.
- Document the Mastack/Lanefather/repo-kit/Slotfather workflow boundaries for consumers, including the lane adapter and pre-push evidence contracts. Repo-kit's own main-only publishing contract remains separate.

- Repo-kit's own workflow uses one `main` branch with ordinary push checks and an explicit release gate. Its own hooks omit the Straylight branch-movement guard; consumer hooks retain it.

### Fixed

- The lane adapter honors `--keep-going`: independent checks finish after a failure while dependants remain blocked; ordinary verification remains fail-fast.

- Refresh the canonical consumer branch guard so refusals name lane sync and its backup-preserving recovery command.

## 0.3.1 - 2026-11-04

### Added

- `repo-kit shoot` (`"shoot:stories": "repo-kit shoot"`) screenshots Storybook stories by story id filter, in each `--theme`, `--width` and `--browser=chromium,firefox,webkit,safari`, full page or `--viewport`, into `--out`, from a Storybook given as a bare URL or `--url=`. `firefox` is the installed Firefox (Playwright's `moz-firefox` channel; Playwright's own Firefox does not start on macOS 27), `safari` is Safari Technology Preview over its safaridriver, with focus handed back to the app that had it and its automation window quit after the run that started it. Before each picture it waits for `sb-show-main`, a settle, then the viewport's images loaded and decoded. A full page over 16384 px is cut to its top 16384 px with a warning (Firefox refuses one over 65535 px; Data Grid's showcase is 390104 px tall). A Safari Technology Preview left paired by a run that died is restarted when no other safaridriver holds it. It leases `shoot.slots` (default 1) as `repo-kit heavy` does, and loads the repository's own Playwright, now an optional peer. It replaces Sid-Kit's and Data Grid's `scripts/shoot-stories.mjs`, `scripts/lib/browsers.mjs` and `scripts/lib/safari.mjs`, which had drifted: Sid-Kit's had no Safari and no image waits.
- `@maxvyshniakov/repo-kit/shoot` exports the parser, the engine launcher and the screenshot loop.

### Changed

- `packed-consumer` does not install optional peers.

## 0.3.0 - 2026-11-03

### Breaking

- `release:publish` requires the release gate chosen by `release.gate` in `repo-kit.config.mjs`. The default, `"local"`, requires a passed `repo-kit release-gate` status (`Library checks (local, macOS)`) on the commit it publishes and refuses without one, naming the command to run; it no longer waits for the checks workflow. `release: { gate: "ci" }` restores the old behaviour exactly: publish waits for `publish.checks` on the commit. No consumer needs a config change to adopt the local gate; a repository that keeps CI as its gate adds that one line. Owner decision 2026-11-03: over 33 days the homelab runner's 52 failed attempts held 2 real library defects and delayed about 9 releases. Inside GitHub Actions (Data Grid's automated catalog release) the calling workflow's jobs still gate publication under either gate.

### Added

- `repo-kit release-gate [<ref>]`: the local release gate on a commit (default `HEAD`), under one slotfather lease. The TLS gate, then a clean temporary worktree of the exact commit, `bun install --frozen-lockfile`, `verify --release`, and `verify --browser` when the commit declares browser checks. A pass or a failure is recorded as the commit status `Library checks (local, <platform>)`, with the host, duration, kit version and the local log (`.git/repo-kit-gate/<sha>.log`). A commit that passed is not run again, so the run after pushing a commit GitHub did not have yet only records its status. `--rerun` runs it again, `--no-attest` records nothing, and `--mode` prints the configured gate.
- The release gate runs every check against Playwright's Chromium with software compositing (`--disable-gpu`), as on the Linux CI runner. It points `PLAYWRIGHT_BROWSERS_PATH` at a mirror whose Chromium executables add the switch, so Playwright launches, agent-browser behind a repository's wrapper and a check's own `chromium.launch` all get it without changes in the repository. Before the checks it asks that Chromium over DevTools and stops unless `gpu_compositing` is `disabled_software`; on this Mac it reports `enabled` (Metal) without the switch. It also fails when browser checks start no Chromium through the mirror. Replayed on Sid-Kit before its rounded scroll clip fix, `check-scroll-fade-edges` passes on the Mac's GPU path and fails through the mirror, as it failed on CI.
- `repo-kit ci-gate` and a `needs` input on `deploy-storybook.yml`: with the caller's `toJSON(needs)` and `!cancelled()` in its `if`, the Storybook deploy runs whatever the checks concluded under gate `local` and only after every needed job passed under gate `ci`. A caller left as before still deploys only after its checks passed.

### Changed

- README: a "Release gate" section on both gates, the one-line switch, how the workflows relate to each gate, and why no branch protection requires a check (the repositories' plan offers none).

## 0.2.3 - 2026-11-03

### Added

- A verify step that runs past its timeout fails: `verify.stepTimeout` minutes (default 15; 0: no limit), or the step's own `timeout`. Its whole process tree gets SIGTERM, SIGKILL 5 s later, and verify stops waiting for its output 2 s after that, with `[step] timed out after …s` and `FAIL step (…, timed out)` in the summary. A repo-kit check hung for 15 minutes after its last output until the job limit cancelled it, with nothing naming the step (run 41630008769). A step that was stopped and still runs at its timeout is killed the same way.

### Changed

- README: how a repository declares its steps' `memory` and `verify.workerMemory` from the summary's measured peaks.
- `browser.yml` builds once and runs every check after it in one job, under one lease, through the new `repo-kit checks`: every check runs, after a failed one too, and the job fails naming the failed ones. The job is named by its checks (`browser + stories`). A job per check built Storybook once per check, and with the whole runner leased the checks ran one after another anyway; Sid-Kit 0.41.1's checks failed when three Storybook builds ran at once (straylight#656). Its default `timeout-minutes` rises from 30 to 45 to cover every check; callers with several long checks set it to the lease wait plus all of them.
- `deploy-storybook.yml` runs `storybook:prepare-deploy`, which installs and builds the retained releases' Storybooks, under the lease too.

### Fixed

- A step's measured peak counts its whole process tree: its process group, every descendant by parent pid, processes it started that were since reparented, and daemons orphaned before a sample saw them (agent-browser's), which carry the step's `REPO_KIT_STEP` in their environment. Browsers that start sessions of their own (Chromium, agent-browser) used to fall outside the group, so Sid-Kit's browser checks read 0.4 GiB while the runner peaked at 8.85 GB (straylight#656). On Linux the summary also shows the job cgroup's peak: `memory.peak`, reset for the run where the kernel allows (6.12 and later), else the per-second samples of `memory.current`; it includes page cache.
- The pre-push hook works out which pushed commits have not passed before it takes its lease, and takes none when every one has. A push of commits that had passed used to wait for `prePush.slots` like a real verification: on this Mac pushes at 3 slots waited 1071–2426 s to run for 2–38 s (straylight#656).

## 0.2.2 - 2026-11-03

### Changed

- Every heavy step of the reusable workflows runs under a slotfather lease of the whole runner by default (`slots: all`): verify (through `REPO_KIT_VERIFY_SLOTS`, which overrides `verify.slots` and `verify.browserSlots`), the build and check of `browser.yml`, the Storybook builds of `deploy-storybook.yml` and the command of `release.yml`. On the homelab runner a 1-slot verify used to run beside browser jobs and other repositories' builds that ran outside any lease, until the runners' memory cap stalled its tests (Sid-Kit 0.41.1, straylight#656). `deploy-storybook.yml` and `release.yml` take `slot-wait` too, and their default time limits rise to 30 minutes to cover the wait.

## 0.2.1 - 2026-11-03

### Fixed

- `repo-kit heavy` handles SIGTERM, SIGHUP and SIGINT before its command starts. A signal that came between the start and the handlers (the command writes to the same stdout, so its reader can signal at once) killed repo-kit and left the command running; under load on Linux this hung 9 of 30 runs of its signal test, and Library checks for 0.2.0, which was never published. It also lets go of the handlers when the command cannot start.

## 0.2.0 - 2026-11-03

### Added

- Verify steps declare `memory`, the GiB they hold at their peak. A step starts only when it fits beside the running steps in the run's memory: the leased slots times slotfather's `gib_per_slot`, capped by the job's cgroup limit and Linux's MemAvailable (`REPO_KIT_VERIFY_MEMORY_GIB` overrides it). A step that never fits runs alone. Taken from Data Grid's parallel verify (straylight#656).
- A `usesCores` step gets no more workers than half the run's memory holds at `verify.workerMemory` GiB each (default 0.9), and is planned with that memory plus its own `memory` (default 0.25).
- `workers` on a step: a fixed `VITEST_MAX_WORKERS` and `REPO_KIT_WORKERS`, for example Storybook tests on 2.
- The verify summary shows the peak RSS of the steps, sampled every second, and each step's measured peak beside its declared `memory`.
- A reaper stops every step's process group when verify itself is killed outright, SIGKILL included.
- `REPO_KIT_SLOT_WAIT=<seconds>` (or Sid-Kit's `SID_KIT_SLOT_WAIT`) makes a lease give up after that long, through `slotfather run --wait`, and says so; `verify.yml` and `browser.yml` take it as `slot-wait`.

### Changed

- `browser.yml` runs the build and the check under one `repo-kit heavy` lease (`slots`, default 2), so the build queues with the runner's other jobs instead of running outside any lease.

## 0.1.2 - 2026-11-03

### Changed

- `verify.yml` runs `verify --release` only for `main` and for pull requests into `main`, as the pre-push hook does; on `dev`, other branches and manual runs there it runs without `--release`, so `## Unreleased` entries no longer fail it. `args` no longer defaults to `--release`; callers that set `--release` themselves can drop it.

## 0.1.1 - 2026-11-03

### Fixed

- `packed-consumer` installs a peer the repository declares only as a range (Text Truncate's `react: ^19.3.0`), as Inline Measure's and Text Truncate's own checks did; an exact pin still wins.

## 0.1.0 - 2026-11-03

### Added

- `repo-kit verify`: the repository's gate, with steps declared in `repo-kit.config.mjs`. Steps run as soon as the steps they need have passed, stream their output with a step prefix, stop on the first failure and forward signals. A step marked `usesCores` gets the lease's share of the cores. Taken from Sid-Kit's `scripts/verify.mjs`.
- `repo-kit pre-push`: verifies each pushed commit in a clean worktree, as a release for `main`, under one slotfather lease (`prePush.slots`). It installs with `GITHUB_TOKEN`, or `gh auth token` when that is unset, and refuses a Bun older than 1.4.4.
- `repo-kit hooks install|sync|check|status`: the tracked `.githooks` (a `pre-push` shim and Straylight's `reference-transaction`, pinned by hash), their activation, and drift checks.
- `repo-kit check`: managed hooks, `maxvyshniakov/repo-kit` workflow references and `packageManager` match the installed kit.
- `repo-kit check-changelogs`, `release` and `publish` for a root package or a workspace under `packages/`. Union of the four repositories' copies:
  - publication by SHA from any branch, worktree or detached HEAD at `origin/main`;
  - waits for the checks workflow (`publish.checks: false` skips the wait, with a warning, while no runner can run the checks);
  - runs the TLS gate itself;
  - handles GH007 tag pushes;
  - `--resume` for a partial publication;
  - `publish.notify` workflow requests.
- `repo-kit heavy`, `tls` and `packed-consumer`: the slotfather wrapper, the Bun TLS gate and the packed-consumer check, with probes declared by the repository.
- Subpath exports `./changelog`, `./release`, `./publish` and `./packed-consumer` for repository scripts such as Data Grid's catalog update.
- Reusable workflows `verify.yml`, `browser.yml`, `deploy-storybook.yml` and `release.yml`, and the composite action `actions/setup-bun`: Bun 1.4.4, the TLS gate, then `bun install`.
