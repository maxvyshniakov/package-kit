# Package-Kit reference

[Overview and quick start](../README.md)

Configuration, command details and integration contracts for the shared toolkit. Examples use the package's
own GitHub scope and some existing consumers; replace consumer repositories, endpoints and runner choices with
your project's values. The [README](../README.md) explains fit, requirements and the minimal setup.

## Install

```sh
bun add --dev --exact @maxvyshniakov/package-kit
```

The package is on npmjs.org, so installing it needs no token. A repository's other `@maxvyshniakov` packages on
GitHub Packages still need the scope in `bunfig.toml` and a token: [GITHUB_TOKEN](#github_token).
Before the rename it was `@maxvyshniakov/repo-kit` (GitHub Packages, 0.10.0 and older); a repository that still has
`repo-kit.config.mjs` and no `package-kit.config.mjs` fails with what to rename, and a `REPO_KIT_*` variable that is
still set is named on stderr with its `PACKAGE_KIT_*` replacement.

Pin the exact version. Each commit is verified by the kit its lockfile records, so the pre-push hook
checks an older commit with that commit's kit.

## package.json

The package scripts stay concise:

```json
{
  "scripts": {
    "prepare": "package-kit hooks install",
    "verify": "node scripts/verify.mjs",
    "verify:browser": "node scripts/verify.mjs --browser",
    "check:kit": "package-kit check",
    "check:changelogs": "package-kit check-changelogs",
    "check:consumer": "package-kit packed-consumer",
    "release": "package-kit release",
    "release:publish": "package-kit publish",
    "shoot:stories": "package-kit shoot"
  }
}
```

`package-kit shoot` and `package-kit release-gate` take their own slotfather lease (`shoot.slots`, `release.slots`)
when `slotfather` is on `PATH` and no outer `SLOTFATHER_LEASE` is held. Other heavy scripts can copy the canonical
`templates/run-leased.mjs` wrapper (via `package-kit migrate --sync`) to `scripts/run-leased.mjs` or wrap themselves
directly with `slotfather run -n K -- <command>`. `PACKAGE_KIT_SLOT_WAIT=<seconds>` makes every lease give up after
that long (slotfather exits 75).

## package-kit.config.mjs

At the repository root. Every section is optional.

```js
export default {
  publish: {
    checks: "check.yml",   // the workflow publish waits for on the release commit; false: none can run yet
    notify: [{ repository: "maxvyshniakov/data-grid", workflow: "update-catalog-dependencies.yml", ref: "main" }],
    registry: "github",    // "github" (GitHub Packages, the default), "npm" (npmjs.org) or ["github", "npm"], in that order
    access: "public",      // npm's --access on npmjs.org: "public" (the default) or "restricted"
  },
  changelog: {
    quickStart: "docs/GETTING_STARTED.md", // archive names checked and moved by release, when the file exists
    peerScope: "@maxvyshniakov/",          // peer ranges checked against workspace versions and exact devDependency pins
    paths: ["packages/sid-kit/src/**"],    // shipped paths: the changelog-entry guard (Changelog entries); default none, off
  },
  hooks: {
    managed: ["commit-msg"], // managed hooks sync writes and check expects (only "commit-msg" in 2.0.0; [] opts out)
  },
  release: {
    gate: "local",   // what publish requires: "local" (default), a passed `package-kit release-gate`; "ci", the checks workflow
    slots: 1,        // slotfather slots `release-gate` leases (default 1)
    browser: false,  // true (runs verify -- --browser --release) or explicit argv array; verify:browser script and .lanefather.toml browser suite are also detected
    afterCut({ root, released }) {}, // runs after the version is cut, before bun install
  },
  packedConsumer: {
    versionSources: ["packages/sid-kit/package.json", "package.json"], // exact pins for consumer packages
    dependencies: ["vite"],
    allowedDependencies: ["tiny-lib"], // every package installing the archive may bring; default: not checked
    probes: [async ({ consumerDir, run, ok, fail, writeFile, pinned }) => {}],
  },
  size: {            // Bundle sizes; default none, off
    bundles: { full: { allowedPackages: ["tiny-lib"] } },
    externals: ["react", "react-dom"],
  },
  shoot: {
    url: "http://127.0.0.1:6010",
    storybookDir: "apps/storybook",
    slots: 1,
  },
};
```

The released package is the one directory under `packages/` with a `package.json`, or the root package when there is
no `packages/`. `release` and `check-changelogs` handle several workspace packages; `publish` expects exactly one.

Every released package keeps its name and version in `package.json`; a repository without one fails with
"package.json not found". `changelog.versionSource` and `pyproject.toml` packages were removed in 0.10.0; `verify` and
`prePush` were removed in 2.0.0 (declare `[[checks.steps]]` in `.lanefather.toml` and run `lanefather hooks sync`).

### Unknown keys

`loadConfig` rejects any unknown or removed key before a command runs. The error names the key's path, the nearest
known key and the keys the section takes:

```text
package-kit: package-kit.config.mjs:
  unknown key release.slot; did you mean release.slots? (known: gate, slots, browser, afterCut)
  verify: package-kit verify was removed in 2.0.0; declare [[checks.steps]] in .lanefather.toml and run lanefather verify
```

The keys are `CONFIG_KEYS` and `NOTIFY_KEYS` in `src/config.mjs`; a test keeps them equal to the keys `src/` reads.

## Commands

| Command | Does |
|---|---|
| `hooks install` | `prepare`: points `core.hooksPath` at `.githooks`, unless someone set another path or `CI` is set. |
| `hooks sync` | Writes `.githooks/commit-msg` when `changelog.paths` is configured (`hooks.managed` can opt out with `[]`). Never replaces a repository's own `commit-msg` or Lanefather-managed hooks (`pre-push`, `reference-transaction`). |
| `hooks check` / `hooks status` | The tracked managed `commit-msg` hook matches the kit / Git would run every tracked hook. |
| `check` | `hooks check`. Every `maxvyshniakov/package-kit/...@` reference in `.github/workflows` names the installed version. `packageManager` names `bun@1.5.0`. |
| `migrate --check` / `migrate --sync` | `--check`: fails on stale `package-kit@1` references in `AGENTS.md` and `docs/agents/**`, consumer `scripts/run-leased.mjs` drifting from the shipped `templates/run-leased.mjs`, or missing explicit `release.slots` / unleased browser verification scripts. `--sync`: copies `templates/run-leased.mjs` to `scripts/run-leased.mjs`. Also enforced pre-flight by `release-gate`. |
| `check-changelogs [--release]` | Changelog format (including one `### <Heading>` of each kind per release, and rejecting `- Breaking:` outside `### Breaking`), version agreement (`package.json`, the newest release, `bun.lock`, quick start archives) and peer ranges. `--release`: no unreleased entries. |
| `check-changelog-entries <base>..<head>` | The [changelog-entry guard](#changelog-entries) on every commit of the range. Without `changelog.paths`, nothing. |
| `commit-msg <message file>` | Runs from `.githooks/commit-msg`: the same guard on the commit being made. Skip once with `git commit --no-verify`. |
| `size [--json] [--warn-gone]` / `size --init` / `size --record-audit [--issue=<n>] [--date=]` | Checks what each bundle of `size.bundles` holds and weighs, after a build ([Bundle sizes](#bundle-sizes)). |
| `release [<package>:]<patch\|minor\|major\|x.y.z> [--date=]` | An unknown argument is refused; there is no dry run. Cuts `## Unreleased` into a version; sets `package.json`, `bun.lock` and the quick start. With `size`, it first passes the [size gate](#on-release). |
| `release-gate [<ref>] [--rerun \| --rerun-failed] [--no-attest]` | The local [release gate](#release-gate) on a commit (default `HEAD`): refuses when the loaded kit is older than the target commit's pinned version, then runs a clean worktree, frozen install, `verify --release`, and the browser verification leg with Chromium in software compositing; records the commit status `Library checks (local, <os>-<arch>)`, such as `(local, darwin-arm64)`, and per-commit outcome state in `.git/package-kit-gate/<sha>.state.json`. `--rerun-failed` retries from the failed leg, skipping already-passed legs and classifying the retry (`flaky-under-load`, `flaky`, `regression`, `changed-failure`, `unknown-failure`). `--mode` prints `release.gate`. |
| `ci-gate` | In a workflow job that needs the checks (`deploy-storybook.yml`): writes `run=true` under gate `local`, or under gate `ci` when every job in `PACKAGE_KIT_NEEDS` (the caller's `toJSON(needs)`) passed. |
| `publish [--resume]` / `publish --prerelease <preid> --dist-tag <tag> [--ref <ref>] [--dry-run]` | Release mode: HEAD must be `origin/main` by SHA (any branch, worktree or detached HEAD); the [release gate](#release-gate) on that commit: a passed `release-gate` status (gate `local`) or the checks workflow (gate `ci`), not inside Actions; publishes to `publish.registry` ([npmjs.org](#publishing-to-npmjsorg) packs one archive and checks it first), waits until every registry serves the version, tags `v<version>` (GH007 recovery printed when the tag push is declined), then requests `publish.notify`. `--resume` finishes a partial publication: the registries still missing the version, then the tag. [Prerelease mode](#prerelease-publishing): archives a captured commit (`HEAD` or `--ref`), bumps `X.Y.Z-<preid>.N` from the registry, skips the release gate, never tags or mutates the checkout, refuses `--dist-tag latest`, and prints the published version on the last line of stdout. |
| `notify` | Requests `publish.notify`'s workflows again. |
| `packed-consumer [--keep]` | Packs (or, from `publish`, takes the archive it is about to upload), installs into a temporary consumer, imports every entrypoint in plain Node, type-checks under `nodenext` without `skipLibCheck`, then runs the probes. Optional peers are not installed. |
| `shoot <story id filter...> [<url>\|--url=] [--theme=] [--width=] [--browser=] [--out=] [--viewport]` | [Story screenshots](#story-screenshots) from a running Storybook, under a lease of `shoot.slots`. |
| `test-hygiene [--init [--reason TEXT]\|--update] [--base REF] [--warn-lowered]` | [Shrink-only test rules](#test-hygiene): fixed sleeps, timing assertions outside the perf suite, and opt-in UI, CSS/DOM, browser-sleep, console-spy, browser-mock and cannot-fail rules; opt-in [consumer rules](#consumer-rules) over application sources. Runs without `package-kit.config.mjs` too. |
| `tls`, `adopt`, `rust` | Removed in 0.10.0: each exits 1 and says what to use instead. |
| `friction`, `file-budget`, `serve` | Removed in 2.0.0: each exits 1 and says what to use instead (`mastack friction`, a project script/linter, or a general HTTP server). |
| `verify`, `pre-push`, `heavy`, `checks`, `verified-tree` | Removed in 2.0.0: each exits 1 and points to `lanefather verify`, `lanefather hooks sync`, `slotfather run`, `actions/browser-checks`, or `verified-tree.yml`. |

## Test hygiene

`package-kit test-hygiene` (also exported as `@maxvyshniakov/package-kit/test-hygiene` with unified `maskJs` and rule functions) scans the test and configured browser-check files Git tracks (or would track) and counts, per rule and file:

| Rule | Finds | Allowed |
|---|---|---|
| `fixed-sleep` | `waitForTimeout(...)` and Python's `wait_for_timeout(...)` whatever the argument; a `new Promise(resolve => setTimeout(resolve, <n or NAME>))`, `sleep(<n>)`, `delay(<n>)` and `Bun.sleep(<n>)` of 50 ms or more; Python `time.sleep(<n>)`/`asyncio.sleep(<n>)` of 0.2 s or more; `Thread.sleep`, `Task.sleep`, a bare `sleep`/`usleep`, `runMain(for:)`, `thread::sleep` | a `sleep-ok: <reason>` comment on the line or right above it |
| `timing-assert` | an assertion bounding a measured duration from above: `assert.ok(Date.now() - started < 2000)`, `expect(elapsed).toBeLessThan(100)` (or chai's `below`, `lessThan`, `most`), `self.assertLess(elapsed, 0.2)` (ported from Straylight's `tools/perf-budget-check.py`; also Swift and Rust) | a budget through `perfBudget` / `perf_budget`; a deadline with a literal bound of at least 30 s, or a tighter one with a `load-tolerant: <why>` comment |
| `ui-assertion` (opt-in) | `toHaveClass(...)`, an asserted `.className`, `classList`, `getAttribute("class")`, or `.matches(".<class>")`, a string holding a CSS declaration (`"color: var(--x);"`) in an assertion | roles, states and data attributes (including `.matches("[role='button']")` and `.matches("[data-state='open']")`) |
| `classname-split` (opt-in) | splitting `.className` strings in tests (`.className.split(...)`, `?.trim().split(...)`, `(el.className ?? "").split(...)`) | roles, states and data attributes |
| `css-file-read` (opt-in) | reading `.css` files with `readFileSync` (directly, through tracked variables/loops/local helpers) or `readDataGridCss()` in tests | non-CSS file reads; browser/story computed-style checks |
| `unasserted-computed-style-spy` (opt-in) | spying on `window`/`globalThis.getComputedStyle` without a positive call assertion | `toHaveBeenCalled*()`, `toHaveBeenCalledTimes(1+)`, positive `mock.calls` length/equality assertions |
| `browser-fixed-sleep` (opt-in) | fixed sleeps in `browserChecks` minus `browserExclude`: `waitForTimeout(...)`, `new Promise(... setTimeout(..., ms))`, unpaired `setTimeout(..., ms)`, local/imported sleep wrappers (`pause`, `sleep`, `delay`, `wait`, including default-parameter wrappers), `browser("wait", <ms>)` CLI-wrapper waits (numeric literals, numeric strings, and pure numeric expressions), and string-evaluated sleeps in `eval`/`evaluate`/`page`/`chrome`/`browser("eval", ...)` | `setTimeout(..., 0)`, `browser("wait", 0)` and non-numeric `browser("wait", <selector>)`, 1-arg `setTimeout(cb)` macrotask yields, `clearTimeout(<handle>)`-paired watchdogs, and `// sleep-ok: <reason>` comments |
| `unfiltered-console-spy` (opt-in) | suppressing `spyOn(console, "error" \| "warn")` (`.mockImplementation*` / `.mockReturnValue*`) without total call accountability, including `beforeEach` spies missing `afterEach` checks, negated partial matchers, and subset filters | `expect(spy).not.toHaveBeenCalled()` (or `expect(console.error).not.toHaveBeenCalled()`), `toHaveBeenCalledTimes(0)`, exhaustive `spy.mock.calls` equality, or exact call-count paired with positive argument assertions |
| `inline-browser-mock` (opt-in) | inline `ResizeObserver` / `matchMedia` `stubGlobal`, `Object.defineProperty`, `spyOn`, direct dot/bracket assignments (including TypeScript casts), and inline `ResizeObserver` classes in test files outside `mockAdapters` | shared adapters matching `mockAdapters` and restoring a saved original global in scope |
| `unguarded-loop-assert` (opt-in) | `expect(...)` / `assert.*(...)` inside a `for...of`, a `for...in`, an index loop (`i < items.length`, `i < count`) or a `.forEach(...)` over a collection that may be empty, so the test passes without asserting | array literals, `const` tables of them and numeric bounds; a check in the same test, before the loop or after it in the same scope with no `return` or reassignment in between, that the collection is not empty: `expect(items.length).toBeGreaterThan(0)`, `expect(items).toHaveLength(<n>)`, `expect(items).not.toHaveLength(0)`, equality with a value the source shows to be non-empty (`[1, 2]`, a `const` of it, or one checked before: not an unknown `expected`), `assert.ok(items.length > 0)`, `assert.ok(items.some(...))`, `if (items.length === 0) throw ...`; after a `for await`, a check of the array or counter its body fills. A pairwise loop (`i < items.length - 1`, `i + 1 < items.length`, or from 1) needs at least two items. Every `&&` part of an index loop's condition must hold at its start, so a start the source does not show (`let i = first`) is a finding. `expect.assertions(<n>)` that always runs, with `<n>` known to be above 0 |
| `conditional-assert` (opt-in) | `expect(...)` / `assert.*(...)` inside an `if` chain with a branch, or a missing `else`, that neither asserts nor throws, so the test passes when that branch is taken | chains where every branch, the final `else` too, asserts (not after `&&`, `\|\|` or `?`, nor after a `return` without an assertion), throws or calls `.fail(...)`; a branch that always returns before assertions that always run; guards (`if (!el) throw ...`, `assert.fail(...)`); an `if` whose condition an earlier assertion proves, to narrow a type (`expect(r.ok).toBe(true); if (r.ok) ...`; `expect(el).not.toBeNull()` settles `if (el)`, as a DOM query returns an element or null, but `toBeDefined()` does not); `expect.assertions(<n>)` as above |

The last two rules judge each test on its own: a loop or `if` around whole `test(...)` calls, or `t.test(...)` subtests of `node:test`, is not a finding, and a
guard in another test, or outside the helper function that holds the loop, does not count. They read the source without running it: a guard behind another `if`, on another
expression, or inside a helper the test calls is not seen.

Only the helper exempts a timing assertion, in the perf suite as anywhere. Each file calling it must match `perfSuite`, or its
budgets never hold: that fails outright. The perf suite is the repository's own command: it runs those files alone,
with `PACKAGE_KIT_PERF_BUDGETS=enforce`, and the ordinary test command leaves them out.

The counts live in a baseline (`test-hygiene-baseline.json`, plus an optional `extraBaseline` for the eight extra rules, `classname-split` to `conditional-assert`) and only shrink:

- `package-kit test-hygiene --init` writes any missing configured baseline file(s) with today's counts, and adds rules that an existing baseline does not hold yet; it never changes the counts of a rule the baseline holds, and exits 1 when there is nothing to add.
- **Enabling another rule later:** add it to `rules`, run `package-kit test-hygiene --init` and commit the baseline. Until then the check and `--update` fail and name the rules the baseline file does not hold, also those without findings: `--init` records `"<rule>": {}` for them, and from then on the base commit limits them too. `--update` does not add them.
- **Without a baseline file** nothing is allowed: the check fails on every finding, and `--update` writes no file. Run `--init` only to keep existing findings.
- **Turning a rule off** keeps its counts, and its reason, in the baseline file through `--init` and `--update`.
- The check fails when a file gains a finding or a new file has one, naming each line.
- It fails when a count went down and the baseline still holds the old one: `--update` lowers it (and never raises, printing a message and skipping writes for any baseline that raises entries above the base commit). `--warn-lowered` prints lowered counts as a warning and exits 0 when no growth or raise occurred (still failing on any growth, raise, unrun perf budget, or rule the baseline does not hold).
- Compared with the baseline of the base commit, no entry may rise. The base commit is resolved from `--base <ref>` (or `--base=<ref>`), `PACKAGE_KIT_HYGIENE_BASE`, or `PACKAGE_KIT_BASE`—an explicit base that cannot be resolved fails loudly with exit code 1. Without an explicit base, it picks the closest merge-base ancestor among `origin/dev`, `origin/HEAD`, and `origin/main` (falling back to `HEAD~1` when already on that ref, or `HEAD`). An entry may move with its file: the entries of files that no longer exist can be given to new paths.
- Counts are per file, so one wait can replace another in the same file; the lines are printed when a count grows.
- **Migrating when an existing rule expands:** when a kit upgrade broadens an existing rule (for example, `browser-fixed-sleep` newly catching `browser("wait", <ms>)`), raising counts under an existing rule key in the baseline is rejected by the shrink-only ratchet. Consumers with pre-existing calls either replace literal waits with condition-based waits (`waitFor`/`settle`) or annotate legitimate waits with `// sleep-ok: <reason>`.

```js
// package-kit.config.mjs, all optional
testHygiene: {
  baseline: "test-hygiene-baseline.json",
  // extraBaseline: "test-hygiene-extra-baseline.json", // optional separate baseline for the 8 extra rules
  tests: ["**/*.{test,spec}.{js,mjs,cjs,ts,tsx,jsx,mts,cts}", "test/**/*.{js,mjs,cjs,ts,tsx,py}", "tests/**/*.{js,mjs,cjs,ts,tsx,py,rs,swift}", /* ... */],
  exclude: ["**/node_modules/**", "**/dist/**", "**/fixtures/**"],
  perfSuite: ["**/*.perf.{js,mjs,ts,tsx}", "**/perf/**", "**/test_perf_*.py", "**/*perf*.test.*"],
  // browserChecks: ["scripts/check-*.mjs", "scripts/*.browser.mjs", "scripts/lib/*.mjs"],
  // browserExclude: ["**/node_modules/**", "**/dist/**"],
  // mockAdapters: ["packages/my-lib/src/test/**"],
  // consumer: true,                         // adds the consumer rules (below)
  ui: true,                                  // adds ui-assertion (unit tests: keep end-to-end tests out of `tests`)
  // rules: ["fixed-sleep", "timing-assert", "ui-assertion", "classname-split", "css-file-read", "unasserted-computed-style-spy", "browser-fixed-sleep", "unfiltered-console-spy", "inline-browser-mock", "unguarded-loop-assert", "conditional-assert"],
},
```

A budget goes through a `perfBudget(holds, message)` / `perf_budget` helper the repository defines beside its tests:
it fails a missed budget only in the perf suite, which runs alone on a quiet machine, and elsewhere reports it and
lets the test go on. `test-hygiene` recognises the helper by its name. (Package-Kit shipped one as
`@maxvyshniakov/package-kit/perf-budget` until 0.10.0.)

### Consumer rules

`testHygiene: { consumer: true }` adds two rules over an application's own sources, to `rules` when that is set too:

| Rule | Finds | Allowed |
|---|---|---|
| `eslint-disable-reason` | an `eslint-disable`, `eslint-disable-line` or `eslint-disable-next-line` comment without a reason, tests included | `// eslint-disable-next-line <rule> -- <reason>` |
| `package-override` | outside `tests` and `browserChecks` (both may query slots): a `[data-slot=...]` selector (also Tailwind's `data-[slot=...]:`), a private package custom property (`privateProperties`), and `!important`, in stylesheets and in JS/TS strings (there `! important` with a space counts only before `;` or `}`: otherwise it is prose) | a name in `publicHooks`; an `UPSTREAM(owner/repo#N)` comment for a third-party package |

An `UPSTREAM(owner/repo#N)` comment excuses the line it trails. On a line of its own it excuses the next line of code
or, in a stylesheet, the next declaration or rule with its block; above a block that holds further rules (`@layer`,
nesting) it excuses only that block's selector. In JS/TS it also covers the whole of a multi-line string or template
that opens on the excused line, and a `/* UPSTREAM(owner/repo#N) */` inside a template works as in a stylesheet. It
excuses nothing when `owner` is in `ownedOwners`: fix an owned package at its source.

```js
// package-kit.config.mjs, all optional; the defaults are shown
testHygiene: {
  consumer: true,                                      // default false
  consumerBaseline: "consumer-hygiene-baseline.json",  // a file of its own
  consumerFiles: ["**/*.{css,scss,less,js,mjs,cjs,ts,tsx,jsx,mts,cts}"],
  consumerExclude: ["**/node_modules/**", "**/dist/**", "**/fixtures/**"], // add generated and vendored code
  publicHooks: [],                                     // slots and properties you own or a package documents: ["storefront-*"]
  privateProperties: ["--sk-*"],
  ownedOwners: ["maxvyshniakov"],
},
```

Existing findings go into the baseline with a reason: `package-kit test-hygiene --init --reason "<why they stay>"`
writes it under `reasons`, for each rule it adds, where it can be edited. A rule with entries and no reason fails. The counts
only shrink, as above. Set `publicHooks` and `consumerExclude` before `--init`, so the baseline holds real findings only.

### Adopting it

Nothing runs until a repository adds the step, so a release of the kit turns no gate red. Run
`package-kit test-hygiene --init`, commit the baseline, then add the check to the gate:

- **Sid-Kit and Data Grid:** a verify step `{ name: "test hygiene", command: ["run", "package-kit", "test-hygiene"] }`
  (or a `check:hygiene` script) and `testHygiene: { ui: true }`. Measured on 2026-11-12: Sid-Kit 2 fixed sleeps,
  2 timing assertions and 757 UI assertions in 239 test files; Data Grid 0, 0 and 87 in 229. Their perf scripts
  (`perf:*`, run under a whole-machine lease) belong in `perfSuite`.
- **fathers** (Python, no `package-kit.config.mjs`): `bunx @maxvyshniakov/package-kit test-hygiene` from the repository
  root in `tools/check.py`, or a CI step. Measured: 23 fixed sleeps and 9 timing assertions in 85 test files,
  among them godfather's four `assertLess(time.monotonic() - started, ...)`.
- A scan of a few hundred test files takes 0.1–0.5 s.

## Oracle and property tests

Consumer libraries adopting [`@tanstack/oracles`](https://github.com/TanStack/oracles) share one convention so every
repository wires fast push-gate checks, deep fuzzing, and failing-seed replays the same way. Package-Kit itself needs
no new runtime dependency or custom check helper: the existing `{ name, command, needs, memory, usesCores, workers,
timeout, slots }` step shape (and Lanefather's `[[checks.steps]]`) already runs consumer-declared oracle steps.

- **Dependencies:** pin both `@tanstack/oracles` (for example `"0.0.1"`) and `fast-check` to exact versions (no `^` or `~`,
  so `Replay:` seeds stay reproducible across installs) in the consumer's `devDependencies` only.
  `@maxvyshniakov/package-kit` stays dependency-free (zero `dependencies` and zero `devDependencies`); its own
  property suite lives in `test/properties.test.mjs` using a small deterministic seeded PRNG under `node:test`
  (`SEED=<int>` override).
- **File layout:** place oracle suites as `*.oracle.test.ts` inside an `oracles/` directory beside the module under
  test, with sibling `*-model.ts` reference models (matching Lanefather's full-review classification). Keep
  `*.oracle.test.ts` out of `bun test` (for example by naming unit test globs explicitly or ignoring `**/oracles/**` in
  `bunfig.toml` / Vitest config) so the fast unit runner never executes them directly.
- **Fast push gate (`bun run verify` / `.lanefather.toml` `[[checks.steps]]`):** declare an `oracles` step running
  only deterministic units—fixed-seed, calibration, and determinism tests—so pushes stay fast and reproducible.
  Every deterministic oracle `it(...)` title must include one of the agreed tokens (`fixed seed`, `calibration`, or
  `determinism`), and `--passWithNoTests=false` ensures a renamed title fails loudly instead of exiting `0` with zero
  tests run:

  ```js
  // package-kit.config.mjs
  { name: "oracles", command: ["run", "test:oracles"], memory: 0.6 }
  ```

  ```toml
  # .lanefather.toml equivalent
  [[checks.steps]]
  name = "oracles"
  command = ["bun", "run", "test:oracles"]
  inputs = ["src/**", "package.json", "bun.lock"]
  memory = 0.6
  ```

  ```json
  {
    "scripts": {
      "test:oracles": "vitest run --passWithNoTests=false --dir src oracle.test -t 'fixed seed|calibration|determinism'",
      "test:oracles:deep": "ORACLE_RUNS_MULTIPLIER=25 vitest run --dir src oracle.test"
    }
  }
  ```

  Alternatively, pin `ORACLE_SEED` for deterministic runs when the suite reads it.
- **Deep fuzzing (on demand / nightly):** run `bun run test:oracles:deep` (`ORACLE_RUNS_MULTIPLIER=25`, including
  random-seed units) plus `bunx oracle-gaps` to track coverage gaps. Never put deep fuzzing or `oracle-gaps` in
  the push gate, and parse the `oracle-gaps` summary output because it exits `0` even when gaps are reported. Nightly
  fuzzing failures open tracking issues rather than blocking pushes.
- **Failing-seed replay contract:**
  1. Copy the verbatim `Replay:` line from the failure output into the tracking issue.
  2. Reduce the failing sequence to a minimal hand-run reproducer before filing a product bug.
  3. Add the shrunk history to the module's constructed histories so the regression stays covered deterministically.

## Changelog entries

A package's changelog misses changes when nothing asks for an entry. The guard asks, deterministically, from Git alone:
a commit that changes a package's shipped paths adds, changes or removes a line under `## Unreleased` in that package's
`CHANGELOG.md`, or ends its message with the trailer `Changelog: none` and an optional reason.

```js
// package-kit.config.mjs
export default {
  changelog: {
    // One package (or globs inside packages/<name>/ when there are several):
    paths: ["packages/sid-kit/src/**", "packages/sid-kit/package.json", "!packages/sid-kit/src/**/*.test.tsx"],
    // Or keyed by package directory, for globs outside it:
    // paths: { "packages/sid-kit": ["packages/sid-kit/src/**", "tokens/**"] },
  },
};
```

Globs are repository-relative: `*` and `?` stay within a path segment, `**` spans segments, `{a,b}` is either, a
trailing `/` means everything below a directory, and a leading `!` excludes what the others include. Character
classes (`[...]`), nested braces and `**` inside braces are configuration errors. A bare directory such as `src`
matches only a file of that name: write `src/**`. `check-changelog-entries` warns about every include glob that
matches no tracked file. With no `changelog.paths` the guard is off.

| A commit | Result |
|---|---|
| changes no shipped path | passes |
| changes one and adds, changes or removes a non-blank, non-heading line under `## Unreleased` of that package's changelog (a revert takes its entry back out) | passes |
| changes one and carries `Changelog: none` or `Changelog: none (<reason>)` as a trailer | passes |
| is a merge commit (more than one parent) | exempt |
| cuts that package's release: its newest changelog release is newer and is the version the manifest now records, as after `package-kit release` | exempt |
| anything else, including only reordering lines or editing older releases' lines | fails, naming the files and the changelog |

The trailer is read as `git interpret-trailers` parses trailers: it belongs to the message's last paragraph, beside
`Co-Authored-By:` for example, not on the subject line. A `Changelog:` trailer with any other value fails and says so.
One `Changelog: none` covers the whole commit: in a repository with several packages it exempts every package the
commit changes. Split a commit that changes one package visibly and another invisibly, so the trailer cannot
cover a missing entry.

### Where it runs

- **commit-msg hook.** `package-kit hooks sync` writes `.githooks/commit-msg` when `changelog.paths` is set; `package-kit hooks
  install` (the `prepare` script) activates `.githooks`. It checks the index against `HEAD`, and against `HEAD`'s
  parent for `git commit --amend`, read from the `git` command line. An amend that line does not show (an alias, a
  hook manager, a GUI) usually keeps `HEAD`'s message: a commit with `HEAD`'s message that fails against `HEAD` is
  checked against its parent too, so the amended commit's entry counts. It skips merges in progress and `fixup!`,
  `squash!` and `amend!` commits, which the range check sees after they are folded in. It runs the installed kit,
  the main checkout's in a linked worktree, or a `package-kit` on `PATH` for a repository without `node_modules`. When
  it cannot run the kit (none installed, no `node` on the `PATH` Git hooks get, a kit without `commit-msg`) it prints
  one warning naming the fix and lets the commit through: the range check in verify or CI is the backstop.
  `git commit --no-verify` skips it once.
- **verify step.** `{ name: "changelog entries", command: ["run", "check:changelog-entries"] }` with
  `"check:changelog-entries": "package-kit check-changelog-entries origin/main..HEAD"` (the branch commits integrate into).
  The base must be in the checkout: in CI call `verify.yml` with `fetch-depth: 0`. A range Git cannot resolve fails.
- **CI on its own.** On a pull request: `package-kit check-changelog-entries ${{ github.event.pull_request.base.sha }}..${{ github.sha }}`
  after a checkout with `fetch-depth: 0`.

The range form checks every commit of the range against the current checkout's `changelog.paths`: adopt it in a
commit of its own, or with a base past the commits from before.

### For an AGENTS.md

A repository's agent instructions can link here and carry this paragraph:

> A commit that changes a shipped path (`changelog.paths` in `package-kit.config.mjs`) adds or changes a line under
> `## Unreleased` in that package's `CHANGELOG.md`, in the same commit. When the change is invisible to the package's
> users (tests, internal refactoring, tooling), end the message with the trailer `Changelog: none (<reason>)` instead.
> The commit-msg hook and `package-kit check-changelog-entries` enforce it; merges and release cuts are exempt, and one
> trailer covers every package the commit changes.

## Working with Lanefather

[Lanefather](https://github.com/maxvyshniakov/fathers/tree/main/lanefather) owns generic declarative verification
(`[[checks.steps]]` in `.lanefather.toml`, `lanefather verify`), lane lifecycle, path claims, integration, independent
review, protected-branch promotion, and the `pre-push` / `reference-transaction` hooks (`lanefather hooks sync`).
Non-package repositories do not need `@maxvyshniakov/package-kit`.

Package-Kit owns only Bun/npm JS/TS package concerns: `release`, `release-gate`, `ci-gate`, `publish`, `notify`,
`packed-consumer`, `check-changelogs`, `check-changelog-entries`, `commit-msg`, `test-hygiene`, `shoot`, and reusable
CI workflows. Slotfather leases the machine while heavy commands execute; an active lane itself holds no machine slots.

A consumer using Lanefather's `dev`/`main` branch policy can promote commits with:

```sh
lanefather promote COMMIT_SHA                # dev
lanefather promote RELEASE_COMMIT_SHA --ship  # dev and main, for an authorized release
```

Keep `.githooks/pre-push` synced via `lanefather hooks sync` and `.githooks/commit-msg` (when `changelog.paths` is
configured) synced via `package-kit hooks sync`. Let the configured promotion/pre-push path run the full gate; running
`bun run verify` manually immediately before pushing duplicates work.

Package-Kit's own repository uses `.lanefather.toml` (`[[checks.steps]]`) for local `lanefather verify` and
`.githooks/pre-push`, plus `scripts/verify.mjs` for GitHub-hosted CI runners. Its task-worktree process is in
[orchestration](agents/orchestration.md); the explicit-SHA push, pre-push gate and CI procedure is in
[publishing](agents/publishing.md).

## Bundle sizes

A repository with a `size` section measures the bundles it names. Without one nothing here runs, and `release` works as
before.

Three rules, from hard to soft:

1. **Composition fails the check.** A bundle may hold only the packages in its allowlist, must keep the modules it is
   named for, and must not hold the ones it excludes.
2. **A jump needs a reviewed reason.** Bytes are a report, except growth of more than 5% and at least 5,000 B since the
   last release, which fails until `jumpNotes` explains it.
3. **Slow growth opens an audit.** A release that is 5% or more, and at least 5,000 B, above the last audit opens an
   issue. The next release is refused while that issue is open.

```js
size: {
  package: "@scope/library",         // needed only when the repository releases several packages
  externals: ["react", "react-dom"], // left out of every bundle, with their subpaths
  bundles: {
    // The whole package: `export * from` the entry.
    full: { allowedPackages: ["tiny-lib"], allowedLazyPackages: ["heavy-lib"] },
    // One import an application makes. `source` gets the entry's absolute path.
    button: {
      source: entry => `import { Button } from ${JSON.stringify(entry)}; console.log(Button);`,
      allowedPackages: [],
      requiredModules: ["/dist/button.js"],
      excludedModules: ["/dist/dialog.js", "/dist/charts/"],
    },
    styles: { entry: "./styles.css", allowedPackages: [] },
  },
  baseline: "size-baseline.json",    // default
  build: ["bun", "run", "build"],    // what a release runs before it measures (default); false: the build is current
  jump: { percent: 5, bytes: 5000 }, // default; false: no jump check
  audit: { percent: 5, bytes: 5000 },// default; false: no audit, and a release never contacts GitHub for it
},
```

| Bundle key | Meaning |
| --- | --- |
| `entry` | The export it measures (default `"."`). A `.css` export is measured with its `@import`s. |
| `source` | A function returning the module to bundle. Default: `export * from` the entry. |
| `allowedPackages` | Required. Every npm package the bundle may hold, `[]` for none. |
| `allowedLazyPackages` | Packages that only a dynamic `import()` may load, beyond `allowedPackages`. |
| `requiredModules` | Must load with the entry, or the bundle no longer measures what it names. |
| `lazyModules` | Must not load with the entry; a dynamic `import()` may load them. |
| `excludedModules` | Must not be in the bundle at all, lazy chunks included. |
| `boundedModules` | `[{ pattern, maxBytes }]`: a generated module that may be present up to a size. |

A module pattern is the end of the module's path (`/dist/button.js`), or a directory anywhere in it when it ends with
`/` (`/dist/charts/`). A package counts by the name in its own `package.json`, so a workspace sibling, a `link:` package
and an `npm:` alias are found too. Two installed copies of one package also fail. A module that tree shaking removes entirely does
not count.

Bytes are what `bun build --minify --production --splitting` writes for the entry and the chunks it loads at once;
chunks behind a dynamic `import()` are reported apart as `lazy`. CSS that a script imports counts for the composition,
not for the bytes; give a stylesheet its own bundle to weigh it. Sizes from different Bun versions can differ, so pin one.

### Commands

| Command | What it does |
| --- | --- |
| `package-kit size` | Checks the built package and prints the report. `--json` prints it as JSON. |
| `package-kit size --warn-gone` | Only warns about a bundle that is in the baseline but no longer configured. |
| `package-kit size --init` | Adds reference sizes for new bundles and drops removed ones; never moves an existing reference. |
| `package-kit size --record-audit --issue=<n>` | Makes today's sizes the audited ones. |

### The baseline

`size-baseline.json` is committed. `release` rewrites the sizes, so nobody edits them by hand; the one part to edit is
`jumpNotes`:

```json
"jumpNotes": [
  { "bundle": "full", "coversBytes": 131000, "release": "1.4.0", "date": "2026-01-15", "reason": "keyboard navigation" }
]
```

`release` is the release the growth is measured from, and `coversBytes` the size the note accepts: a bundle above it
needs a new note. The reviewer of the change accepts the reason. A release drops the notes.

### On release

`package-kit release` first asks whether the tracked audit issue is still open, then builds, measures and checks. A refusal comes
before any file is written. Otherwise the changelog's `### Changed` gets one line per bundle:

```text
- Bundle `full`: 128400 B, 41200 B gzip (+900 B / +0.71% vs 1.4.0; grew: dist/table.js +610 B).
```

A due audit opens an issue labelled `audit`, also before the first write, so a GitHub failure leaves the working tree
unchanged. This needs a [token](#github_token) that may read and write issues.

`openAudit` in the baseline tracks the one issue: opened, then `recorded` by `size --record-audit`, and gone once a
release sees it closed. Without a due or tracked audit a release does not contact GitHub.
To finish an audit: remove what is dead, duplicated or needlessly eager, build, run `size --record-audit --issue=<n>`,
commit the baseline and close the issue.

`size` is not a check by itself: run it after the build, as a step of your verification.

### Dependency allowlist without bundles

`packedConsumer.allowedDependencies` lists every package that installing the archive may bring: transitive ones, peers
and what the archive ships in a `node_modules` of its own, each by the name in its `package.json`. `packed-consumer` fails on any other, which is enough for a small library that promises few dependencies.

## Story screenshots

```sh
bun run shoot:stories -- button--default
bun run shoot:stories -- field --theme=light,dark --width=1280,375 --out=/tmp/shots
bun run shoot:stories -- showcase --browser=chromium,firefox,webkit,safari
bun run shoot:stories -- http://127.0.0.1:6020 badge --viewport     # no full page
```

`package-kit shoot` screenshots every story whose id contains one of the filters, in each theme (the `theme` global),
width (900 px high) and browser, and prints each file: `<out>/<story-id>-<theme>-<width>.png`, with `-<browser>`
appended for every browser but Chromium. The defaults are `--theme=light --width=1280 --browser=chromium`, full-page
pictures, and `--out` `<tmpdir>/<repository folder>-shots`. A full page taller than 16384 px is cut to its top 16384 px
with a warning: Firefox refuses a picture over 65535 px, and Chromium writes one nothing opens (Data Grid's showcase
is 390104 px tall).

The Storybook is the first bare `http(s)` argument or `--url=`, else `SID_KIT_STORYBOOK_URL`, `STORYBOOK_URL`, then
`shoot.url` (default `http://127.0.0.1:6010`, `bun run storybook`). It also works against a static build served by
the repository's own server.

Before each picture it waits, in order, for Storybook's rendered mark (`sb-show-main` on `body`, or the error
display), a 1.2 s settle for mounted content, then every image in the viewport `complete` with a `naturalWidth`
(up to 15 s, then a warning), each loaded one `decode()`d (up to 5 s more). Safari paints lazy, async-decoded images late, and a wait over an
empty list of images passes before the content mounts, so the settle comes first. A dev server keeps a failed story
index until the broken file changes again: shoot touches the file the error names (under `shoot.storybookDir`, default
`apps/storybook`) and retries, and reloads a story that shows the Vite error overlay, up to 6 times. A story the
overlay never leaves, or one on Storybook's error display, gets no picture: the run goes on with the others and
then fails naming them.

| `--browser=` | Engine |
|---|---|
| `chromium` | Playwright's Chromium, the `chromium` channel (not the headless shell). |
| `firefox` | The installed `/Applications/Firefox.app` over WebDriver BiDi (Playwright's `moz-firefox` channel). Playwright's own patched Firefox does not start on macOS 27 ("Could not find profile folder"), and it is not the Firefox users run. |
| `webkit` | Playwright's WebKit. It renders like Safari but has none of Safari's scrolling or settings: static layout only. |
| `safari` | Real Safari Technology Preview through the background transport. Viewport pictures only; `fullPage` is ignored. |

Playwright stays the repository's own pinned devDependency: package-kit declares it as an optional peer (`>=1.50.0`)
and loads it from the repository root, and `safari` needs none. `firefox` needs Firefox installed and Playwright 1.57
or later, the first that launches the `moz-firefox` channel; on an older one `--browser=firefox` fails before it
starts, naming both versions, and the other browsers run as before.

Safari uses the background route extracted from Data Grid's real-STP harness: a shared lock,
non-activating `NSWorkspace` launch (the native `open -g` equivalent), a tokenized local page bridge, Accessibility window sizing, window capture and
continuous frontmost monitoring. It does not start WebDriver or activate another app afterward.
An already running STP instance is left alone and reported busy. The run closes only its owned
PID, page bridge and watcher; it also sweeps newly started Safari sync services while preserving the pre-run baseline. The lock is shared with existing real-STP checks. Launch is asynchronous and bounded; cleanup confirms process exit before succeeding.

STP, Swift command-line tools, and existing Accessibility/Screen Recording permissions are
required. Missing permissions fail without requesting a prompt. Placement keeps a 20-point band below maximized owner windows; capture checks page visibility. Hiding, minimising or fully covering the window stops rendering. A focus-guard failure aborts the run;
it is not a passed screenshot. A viewport width Safari cannot provide fails instead of writing a
mislabelled image; a height the display cannot fit warns. This transport's native runtime
acceptance must include frontmost monitoring, viewport cropping and cleanup; mocked tests alone
do not establish those properties on a machine.

```js
// package-kit.config.mjs; every field is optional
export default {
  shoot: { url: "http://127.0.0.1:6010", storybookDir: "apps/storybook", slots: 1 },
};
```

The background transport pieces (`acquireLock`, `startPage`, `backgroundLaunchArgs`) are exported
as `@maxvyshniakov/package-kit/safari-background` so native gesture harnesses can share the same
lock and page bridge after adopting this release, instead of maintaining copied launchers.

The module is exported as `@maxvyshniakov/package-kit/shoot` (`parseShootArgs`, `launchBrowser`, `shootStories`) for a
check that needs the same engines.

## Release gate

`publish` publishes a commit only after the release gate passed on it. `package-kit.config.mjs` chooses the gate with one
line:

```js
export default {
  release: { gate: "local" }, // the default: a local run of package-kit release-gate
  // release: { gate: "ci" }, // the configured remote checks workflow
};
```

Gate `local` is the default. It verifies a release revision on the invoking machine and records its result.
Its browser checks use software compositing where configured. Choose `ci` when publication must depend on the
configured remote workflow results rather than a local gate.

### Gate `local`

```sh
git fetch origin && bun run package-kit release-gate origin/main   # after the release commit is pushed
bun run release:publish
```

`package-kit release-gate [<ref>]` (default `HEAD`) runs under one slotfather lease (`release.slots`, default `1`):

1. the Bun floor, package-kit drift against the target commit's `bun.lock`/`package.json` (refusing when the loaded kit is older than the target pin, warning on other drift), and the token, before any install;
2. a clean temporary worktree of the exact commit and `bun install --frozen-lockfile`;
3. when the commit has Playwright: installs pinned Chromium (`bunx playwright install chromium` on macOS so both full
   Chromium and `chrome-headless-shell` are present, `bunx playwright install --no-shell chromium` elsewhere as
   `browser.yml` does), then creates a mirror of Playwright's browsers directory in which every Chromium executable
   starts the real one with `--disable-gpu` (on macOS also `--use-mock-keychain --password-store=basic`, so no launch
   asks for the login keychain). Every check that starts Playwright's Chromium (Playwright's `launch`,
   agent-browser behind a repository's wrapper, a check's own `chromium.launch`) runs through it, because the gate
   points `PLAYWRIGHT_BROWSERS_PATH` at the mirror. Before the checks, the gate asks the wrapped Chromium (and on macOS
   the wrapped `chrome-headless-shell` too) via DevTools `SystemInfo.getInfo` and stops unless it reports
   `gpu_compositing: disabled_software`; on a Mac full Chromium reports `enabled` (Metal) without the switch.
   `PACKAGE_KIT_CHROMIUM_SWITCHES` names the compositing switch (`--disable-gpu`) for a runner that starts a browser of
   its own; it leaves out the macOS keychain switches, which such a runner passes itself;
4. `bun run verify -- --release`;
5. the browser verification leg (`bun run verify:browser` — with `-- --release` for kit/script verify wrappers — or `release.browser` in `package-kit.config.mjs`). The gate fails if that starts no
   Chromium through the mirror, and fails if the commit declares browser checks but has no Playwright.

On a pass it records the commit status `Library checks (local, darwin-arm64)` (the gate's `<os>-<arch>`, in Node's
names) and, with the same state, the deprecated `Library checks (local, macOS)` (`Linux`, `Windows`) that package-kit 0.6.0
and older wrote, so a branch protection rule requiring the old name keeps passing; the next batched minor release stops
writing the old name. The status carries a summary: host, duration, kit version,
the number of software-compositing Chromium launches, and the local log, `.git/package-kit-gate/<sha>.log`. A failure
records `failure` and writes `.git/package-kit-gate/<sha>.state.json` (failed leg, command, failed step names, exit code,
host load, and environment metadata). Without a token with `repo` scope it refuses to start.

A commit that passed is listed in `.git/package-kit-gate/passed` and is not run again: a commit GitHub did not have yet
passes, and the run after the push only records its status. `--rerun` runs the full gate again; `--rerun-failed` retries
from the failed leg using the saved state (skipping `verify --release` when it already passed, appending to the log, and
classifying the outcome as `flaky-under-load`, `flaky`, `regression`, `changed-failure`, or `unknown-failure`);
`--no-attest` records nothing on GitHub.

`publish` reads the commit's newest `Library checks (local, …)` status and refuses unless it is `success`: missing,
pending and failed statuses each name the command to run. Inside GitHub Actions, as in Data Grid's automated catalog
release, the calling workflow's jobs gate the publication under either gate; publish says so.

Measured on a consumer: a scroll-fade check broken by a rounded-clip defect passed on a Mac's GPU path and failed
through the mirror with the Linux CI failure's assertion; after the fix it passed through the mirror.

### Gate `ci`

`release: { gate: "ci" }` restores the behaviour from before `release.gate` existed: `publish` waits for `publish.checks`
(`check.yml`) on the commit and refuses when it failed, was cancelled or never started; `publish.checks: false` skips
the wait with a warning. `release-gate` still runs, and its status is for information only.

### The workflows under each gate

The reusable workflows remain available in both modes and use the runner configured by each consumer. Under gate `local` they are advisory:
nothing waits for them.

| Job | Gate `local` | Gate `ci` |
|---|---|---|
| `check.yml`: `verify.yml`, `browser.yml` | advisory | `publish` waits for the run |
| `deploy-storybook.yml` | runs whatever the checks concluded (`package-kit ci-gate`) | runs only after every needed job passed |
| Data Grid's `dependency-release` (`release.yml`) | stays behind its own check jobs in CI | the same |

The deploy and Data Grid's catalog automation stay in CI because they need the `storybook` environment's Cloudflare
token and the workflow's registry token there. They do not gate anything. For the deploy to run after a failed check,
its caller job needs `if: ${{ !cancelled() && … }}` and `needs: ${{ toJSON(needs) }}` (see [Workflows](#workflows));
a caller left as before still deploys only after its checks passed. A deploy could also run from a workstation
(`bun run storybook:prepare-deploy && bun run storybook:deploy` with `CLOUDFLARE_API_TOKEN` set), which would take
the runner out of the release path entirely; it is not wired up.

Package-Kit does not need branch protection or a ruleset: the commit statuses are the record and `publish` the
enforcement. If a repository enables protection, require `Library checks (local, darwin-arm64)` under gate `local`, or the
`check.yml` jobs under gate `ci`, not both. A rule that still requires the deprecated `Library checks (local, macOS)`
passes until the next batched minor; move it to the new context before then.

## Publishing to npmjs.org

`publish: { registry: "npm" }` publishes to npmjs.org instead of GitHub Packages, with npm trusted publishing: GitHub
Actions' OIDC token instead of a long-lived npm token, and from a public repository a provenance attestation. While
consumers still install the package from GitHub Packages (`bunfig.toml` and `.npmrc` map a whole scope to one
registry), `registry: ["github", "npm"]` publishes to both, in that order. `"github"` stays the default and runs
`bun publish` as before.

With npm in the list, `publish`:

1. Refuses outside GitHub Actions, naming `gh workflow run release-npm.yml --ref main`; refuses a job without
   `id-token: write` (no `ACTIONS_ID_TOKEN_REQUEST_URL`), an npm older than 11.5.1, and a `publishConfig.registry`
   other than `https://registry.npmjs.org/` (beside GitHub Packages, any `publishConfig.registry`).
2. Packs one archive with `bun pm pack` (prepack builds it; `workspace:` and `catalog:` ranges are resolved) and runs
   [packed-consumer](#commands) on those bytes.
3. Uploads that archive to each registry: GitHub Packages with `bun publish <archive>`, npmjs.org with
   `npm publish <archive> --access <publish.access>` from outside the repository, so an `.npmrc` scope mapping
   cannot send it elsewhere. `--provenance` is added only when the repository is public and `publish.access` is
   `public`: npm refuses provenance from a private repository.
4. Waits (up to five minutes) until every registry serves the version, then tags only if each serves the archive's
   `sha512` integrity and, when provenance was requested, npmjs.org lists a provenance attestation
   (`dist.attestations`). A mismatch prints the registry, the served and the expected integrity, and leaves the
   version untagged.

`--resume` publishes to the registries still missing the version. When one already serves it, `publish` downloads
that registry's tarball, checks it against its `dist.integrity` and uploads the same bytes to the others.

`release.yml` keeps its permissions: adding `id-token: write` there would fail every caller that does not grant it.
The npm publication runs in the caller's own job instead, from
[`docs/templates/release-npm.yml`](templates/release-npm.yml): a `check` job (`verify.yml`) and a `publish` job that
grants `contents: write` and `id-token: write`, checks out, sets up Bun and runs `actions/npm-publish`. npm matches a
trusted publisher per package and by the caller's workflow file, so configure it on each package's own access page
(`https://www.npmjs.com/package/<package>/access` — never on a shared kit package) or via
`npm trust github <package> --file release-npm.yml --repo <owner>/<repo>`, enable "Allow npm publish", and validate
with one real publish within 48 hours. If `npm publish` fails with `ENEEDAUTH`, `publish` prints the package's own
access URL.

Reading npmjs.org needs no token for a public package; for a restricted one, set `NPM_TOKEN` to a read token so
`publish` can see the version. Publishing a package to npmjs.org for the first time, like any change of registry,
is the owner's decision.

## Prerelease publishing

```sh
package-kit publish --prerelease integration --dist-tag integration
package-kit publish --prerelease integration --dist-tag integration --ref <ref> --dry-run
```

Publishes a prerelease (`X.Y.Z-<preid>.N`) of a single committed tree under an explicit non-`latest` dist-tag so
downstream consumers (such as Data Grid's integration branch) can install unreleased APIs by exact version without
duplicating publish or token plumbing:

- **Options:** `--prerelease <preid>` and `--dist-tag <tag>` are required together, cannot be combined with `--resume`,
  and must be lowercase identifiers (`[a-z][a-z0-9-]*`, no trailing hyphen). `--dist-tag latest` is always refused.
  `--ref <ref>` selects the commit to archive (default: `HEAD`; without `--ref`, uncommitted working-tree changes are
  refused). `--dry-run` builds, packs, checks the tarball and provenance, and passes `--dry-run` to the registry
  publish command.
- **Version:** picks the next minor after the newest stable release (local `package.json` or registry packument), or
  the next major when `## Unreleased` in `CHANGELOG.md` has a breaking entry from `1.0.0` onward, then increments `N`
  past any existing `X.Y.Z-<preid>.N` on the registry (starting at `1`).
- **Immutable archive:** captures the full 40-hex commit SHA, extracts it with `git archive` into a temporary checkout
  with sanitized `GIT_*` environment variables and `GIT_CEILING_DIRECTORIES` set so working-tree dirt and outer repos
  cannot leak in, rewrites only the temp `package.json` with `version` and `gitHead`, runs `prepack` (if declared) then
  `bun pm pack --ignore-scripts` (avoiding `prepare`), checks the packed tarball with `inspectTarball` and
  `tarballIssues`, and verifies `name`, `version`, and `gitHead` before uploading with `--tag=<tag>`.
- **Safety & output:** skips the release gate, creates no Git tags, sends no `publish.notify` dispatches, and leaves
  the caller's working tree untouched. Non-dry-run uploads refuse if the target registry has no established stable
  `latest` version (a first upload may assign `latest` even with `--tag`), and poll after upload to verify the served
  `gitHead`, `dist.integrity` (and npm provenance attestation when requested), `dist-tags[tag]`, and unchanged
  `dist-tags.latest`. On success (including `--dry-run`), prints the bare prerelease version on the last line of stdout
  so wrapper scripts can capture it cleanly.

## GITHUB_TOKEN

`bunfig.toml` reads `@maxvyshniakov` packages with `token = "$GITHUB_TOKEN"`. Every `bun install` in these
repositories needs it, when the lockfile contains those packages:

- **Locally:** `export GITHUB_TOKEN=$(gh auth token)`. The token needs `read:packages` to install and `write:packages`
  to publish (`gh auth refresh -s write:packages`).
- **publish** and **release-gate:** fall back to `gh auth token` when `GITHUB_TOKEN` is unset. The release gate's commit status needs `repo`
  scope (`gh` grants it by default).
- **CI:** the workflow token. The caller grants `packages: read`, and the package's Actions access lists the repository
  (Package settings → Manage Actions access).

## Workflows

The caller keeps `.github/workflows/check.yml` (publish waits for it under gate `ci`; under gate `local` it is
advisory), with its triggers, concurrency and permissions, and calls the reusable workflows at the installed kit's tag:

```yaml
name: Library checks
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:
permissions:
  contents: read
  packages: read
concurrency:
  group: checks-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
jobs:
  check:
    uses: maxvyshniakov/package-kit/.github/workflows/verify.yml@v2.4.0
  browser:
    uses: maxvyshniakov/package-kit/.github/workflows/browser.yml@v2.4.0
    with:
      checks: '[{"name": "stories", "run": "bun run check:stories -- --no-build"}]'
  # !cancelled() lets the deploy start when a check failed; package-kit ci-gate then
  # deploys under release.gate "local" and does nothing under "ci".
  deploy:
    needs: [check, browser]
    if: ${{ !cancelled() && github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') }}
    uses: maxvyshniakov/package-kit/.github/workflows/deploy-storybook.yml@v2.4.0
    with:
      url: https://catalog.example.com
      needs: ${{ toJSON(needs) }}
    secrets: inherit   # the job reads STORYBOOK_CLOUDFLARE_API_TOKEN from the storybook environment
```

| Workflow | Inputs |
|---|---|
| `verify.yml` | `args` (none; `--release` is added for `main` and pull requests into `main`), `slots` (`all`), `slot-wait` (0: wait as long as the job runs), `runner`, `timeout-minutes` (20), `fetch-depth` (1; 0 for a [changelog-entries](#changelog-entries) range step), `verified-url`, `junit`, `junit-artifact` |
| `browser.yml` | `checks` (JSON list of `{name, run}`), `build` (`bun run build && bun run storybook:build`), `playwright` (true), `slots` (`all`: the build and every check lease them together), `slot-wait` (0), `runner`, `timeout-minutes` (45: the wait, the build and every check), `verified-url`, `junit`, `junit-artifact` |
| `deploy-storybook.yml` | `url`, `needs` (the caller's `toJSON(needs)`, for `package-kit ci-gate`; default `{}`), `environment` (`storybook`), `runner`, `slots` (`all`, for the builds and `storybook:prepare-deploy`), `slot-wait` (0), `timeout-minutes` (30); `STORYBOOK_CLOUDFLARE_API_TOKEN` from that environment, with `secrets: inherit` |
| `release.yml` | `command` (`bun run release:publish`), `enabled` (true), `slots` (`all`), `slot-wait` (0), `runner`, `timeout-minutes` (30); the caller grants `contents: write`, `packages: write` |
| `actions/npm-publish` (an action, in the caller's own job) | `command` (`bun run release:publish`), `node-version` (26), `npm-version` (11.19.1; 11.5.1 or newer), `slots` (`all`), `slot-wait` (0), `token` (`${{ github.token }}`); the job grants `contents: write`, `id-token: write`. See [publishing to npmjs.org](#publishing-to-npmjsorg) |
| `actions/safe-checkout` (an action, used by every reusable checkout workflow) | `ref` (default), `fetch-depth` (`1`), `persist-credentials` (`true`), `token` (`${{ github.token }}`), `require-file` (`package.json`); unsets `core.sparseCheckout`, removes `.git/info/sparse-checkout`, wipes corrupt/stale workspaces before checkout, and asserts `require-file` exists after checkout with one clean wipe-and-retry before failing |
| `verified-tree.yml` | `plans` (required), `branches` (`["main", "dev"]`), `depth` (100), `force` (false), `single-mode` (false), `platform` (the lookup runner's), `runner`; outputs `urls`, `tree`, `platform`; the caller grants `contents: read`, `checks: read`, `statuses: read`, `actions: read` to this job |
| `update-package-kit.yml` | `version` (required `x.y.z`), `branch` (`dev`: the branch updated, pushed to and used as the pull request's base), `runner`, `timeout-minutes` (20); optional secret `token` (PAT/App token for pushing workflow edits or bypassing branch rules); bumps `@maxvyshniakov/package-kit` and workflow `@vX.Y.Z` refs, runs `package-kit hooks sync` when managed hooks are present and `package-kit migrate --sync` when `scripts/run-leased.mjs` is, commits with `Changelog: none`, runs `bun run verify`, and pushes directly when green or opens a pull request on a failure or a major version bump (`release-npm.yml` dispatches `package-kit-released` when `vars.PACKAGE_KIT_CONSUMERS` and `secrets.DISPATCH_TOKEN` are set) |

`runner` is `runs-on` as JSON and defaults to `'["ubuntu-latest"]'`. A private repository may name a self-hosted
runner, for example `'["self-hosted", "homelab"]'`. When the caller's repository is public and `runner` contains
`self-hosted`, the job runs on `ubuntu-latest` instead and its first step fails: a pull request from a fork chooses
the code a public repository's runner executes. Name self-hosted runners with the `self-hosted` label so the guard
sees them. A `schedule` event carries no repository visibility, so the guard does not act on nightly runs; they run
the default branch's own workflow, not a fork's.

Every heavy step of these workflows runs under a slotfather lease where the runner has slotfather: `verify`, the
browser build and checks, the Storybook builds and `storybook:prepare-deploy`, and the release command. What runs
outside one is light: checkout, `bun install`, the cached Playwright browser and the Cloudflare upload.
`slots` defaults to `all`, the whole runner, so no heavy job runs beside another and each gets the runner's memory; a job waits
for the lease instead. `verify.yml` leases `bun run verify` directly via `slotfather run -n "$SLOTS"` when `slotfather`
is on `PATH`.

`browser.yml` builds once and runs its checks one after another in one job via `actions/browser-checks`: every check runs,
after a failed one too, and the job fails naming the failed ones. Under a lease of the whole runner a job per check
could not run side by side with another anyway, and each built Storybook again: three concurrent builds exhausted a
10 GiB runner. Set
`timeout-minutes` to cover the lease wait plus the build and every check.

### Skipping a verified tree

A check result belongs to a tree and a plan, not to a branch or a commit. The tree (`git rev-parse <sha>^{tree}`)
holds the workflow files, `package-kit.config.mjs` and the lockfile, so two commits with one tree run the same checks
the same way: promoting dev to main, merging a pull request that was up to date, or a nightly run on an unchanged
main. `verified-tree.yml` looks for such a result before the heavy jobs start:

1. It reads the tree of the workflow's commit and compares it with the newest `depth` commits of each of
   `branches`, the commit itself and a pull request's head.
2. On each commit with that tree it reads the check runs (the jobs of earlier workflow runs, named
   `<caller job> / <job>`) and the commit statuses (the newest per context, such as the local release gate's
   `Library checks (local, darwin-arm64)`).
3. `plans` maps each plan name to the check names or status contexts that count as passing it; a trailing `*`
   accepts a prefix. A plan reuses the first success it accepts. A plan whose checks changed never matches,
   because a renamed or added check changes the job name (`browser.yml`'s job is named by its checks joined with
   ` + `, so `[{"name": "stories"}]` runs as `browser / stories`).
   A check run counts only when GitHub Actions ran it from the caller's own workflow file in the same release
   mode: `verify.yml` adds `--release` on `main` and on pull requests into `main`, so a pull request into `dev`
   never verifies a main push. `single-mode: true` drops the release-mode condition, for a workflow that runs the
   same checks on every branch: a green `dev` run then stands for the push of that tree to `main`, and the other way
   round. Leave it off when a plan's job is `verify.yml`: its `dev` run never made the `--release` checks.
   The platform is part of the plan: a tree counts as verified only for the OS and architecture it was checked on
   (`platform`, `<os>-<arch>` in Node's names, by default the lookup runner's). A commit status counts only when its
   context ends with that platform, in the local gate's parentheses (`Library checks (local, linux-x64)`) or after
   a slash (`verified-tree/linux-x64`, for a status another tool posts). The deprecated gate context
   `Library checks (local, macOS)` (`Linux`, `Windows`) names the OS only and counts for it on any architecture
   (`darwin-*`), but only on a commit without a gate status naming its platform: a 0.6.1 gate writes both, and then
   only the platform one counts. Any other context naming no platform counts for none. A check run counts unless its job's runner labels name another OS or
   architecture: GitHub's hosted images by name (`ubuntu-*` and `windows-*` are x64 unless `-arm`, `macos-*` arm64
   but for `macos-13`, `-intel` and `-large`) and a self-hosted runner's `Linux`, `macOS`, `Windows`, `X64`, `ARM64`.
   Pass `platform` when the heavy jobs run on another runner than the lookup. A green local gate
   on the Mac therefore never skips the Linux run, and a second run of the tree on the same platform is skipped.
4. The `urls` output maps each plan to that result's link, or `""`. `verify.yml` and `browser.yml` take it as
   `verified-url`: when it is set the job runs no step but one, which links the reused result in the job summary,
   and the job passes. Give those jobs `if: ${{ !cancelled() }}` and
   `verified-url: ${{ needs.tree.result == 'success' && fromJSON(needs.tree.outputs.urls).verify || '' }}`, so a
   failed lookup runs the checks instead of skipping them. `force: true` (the template passes it on a manual run)
   runs every plan.

The lookup checks nothing out and installs nothing: `actions/verified-tree` runs `actions/verified-tree/verified-tree.mjs` with
Node against GitHub's API. When GitHub cannot answer, every plan runs.

The runner is outside the tree too, which is why the platform is part of the plan: a local gate status on the Mac
stands only for a lookup whose `platform` is the Mac's.

### Triggers: fast checks on main, the full suite nightly and on release

[docs/templates/check.yml](templates/check.yml) is a complete caller. Main pushes run `verify`; the browser suite
runs nightly (`schedule`), on `v*` tags, on pull requests and on a manual run; changes to Markdown and `docs/` start
no run (`paths-ignore`); every heavy job first asks `verified-tree.yml`. Under release gate `local` the checks are
advisory, so moving the browser suite off main pushes costs at most a day of Linux coverage; releases are gated on
the Mac. A pull request whose checks are required stays pending when `paths-ignore` starts no run: keep required
checks off docs-only pull requests, or drop the filter there.

### JUnit reports

`junit` names paths or globs (one per line) of JUnit reports the job's commands write, for example a test runner's
`--reporter=junit` output; after the job they are uploaded as the artifact `junit-artifact` (default
`junit-<job>-<attempt>`) for 30 days, after a failed or timed-out job too. In `browser.yml`, `actions/browser-checks` also writes its per-check results and
times to `package-kit-junit/checks.xml` (`PACKAGE_KIT_CHECKS_JUNIT`) and that file is uploaded with them. A workflow
calling `browser.yml` twice with `junit` gives each call its own `junit-artifact`.

Jobs show as `<caller job> / <reusable job>`, for example `check / verify`, `browser / browser + stories` (named by
its checks) and `deploy / Publish private Storybook`.

A cancelled run counts as failed for `publish` under gate `ci`, so `cancel-in-progress` covers pull requests only.

`actions/setup-bun` installs Bun 1.5.0, then runs `bun install --frozen-lockfile` with `token`.
Jobs that do not use a reusable workflow call it directly:
`uses: maxvyshniakov/package-kit/actions/setup-bun@v2.4.0`.

Any repository can call these while package-kit is public. A private copy needs its Settings → Actions → General →
Access set to "Accessible from repositories owned by the user".

The default `runner`, `["ubuntu-latest"]`, is GitHub-hosted; a private repository may pass its own. The verification,
browser and Storybook jobs declare `contents: read` and `packages: read`, and `release.yml` `contents: write` and
`packages: write`: a called job never receives more than its caller grants, and these never more than they declare.
None of the workflows uses `pull_request_target`. Do not route pull requests from forks to a self-hosted runner.

## Versioning

package-kit follows the same changelog rules as the libraries. Consumer-visible changes go under `## Unreleased`.
Changelog sections: Breaking, Added, Changed, Deprecated, Removed, Fixed and Security. Before 1.0.0, a breaking
change is a minor release.

- **Compatible first.** A new form comes in beside the old one, and the old one is marked Deprecated with the release
  that removes it. A change is Breaking only when a consumer must act on upgrade and no transition period could avoid
  it.
- **Removals are batched.** Deprecated forms go together in one minor release, not one at a time.
- **Release when a consumer needs it**, or on a cadence, not after every change. Fixes can still ship as patches;
  consumers pin exact versions and upgrade when they choose.
- **Enforced:** every `### Breaking` entry under `## Unreleased` carries an indented line saying why no transition
  period was possible, and `check-changelogs` fails without one:

  ```markdown
  ### Breaking

  - Removed the `size` prop.
    No transition period: <why the old form could not stay, deprecated, for a while>
  ```

A release:

1. Cut the version with `bun run release -- <patch|minor|major>`. This also moves every `maxvyshniakov/package-kit/...@v`
   reference in the workflows, README and this reference to the new tag. The reusable workflows reference the action at that
   tag, which `publish` creates on the release commit.
2. Push the release commit to `main`.
3. Run `gh workflow run release-npm.yml --repo maxvyshniakov/package-kit --ref main`. Its `check` job runs
   `verify --release`; its `publish` job publishes to npmjs.org with trusted publishing and provenance, then tags the
   release commit (`publish` refuses npmjs.org outside GitHub Actions). Both use `./actions/...` from the commit
   itself, so they run before the tag exists. npmjs.org trusts that workflow file once, the owner's step:
   `npm trust github @maxvyshniakov/package-kit --file release-npm.yml --repo maxvyshniakov/package-kit`.
4. Raise the pinned version in each repository and run `bun run package-kit hooks sync`. Update the workflow references;
   `package-kit check` fails until they match.

## Developing

`bun run verify` (`scripts/verify.mjs`) and `.lanefather.toml` (`lanefather verify`) run:

- the changelog check;
- `package-kit check` on this repository;
- `package-kit test-hygiene`;
- the tests;
- the packed-consumer check.

The pre-push hook (managed by `lanefather hooks sync`) runs `.lanefather.toml`'s steps on outgoing commits. This
repository uses `main` for everyday work; version tags identify releases, so ordinary main pushes stay compatible with
`## Unreleased` entries while `release-gate` and `release-npm.yml` run `bun run verify -- --release`.

Agent commands and repository policy: [checks](agents/checks.md),
[publishing](agents/publishing.md), [orchestration](agents/orchestration.md).
