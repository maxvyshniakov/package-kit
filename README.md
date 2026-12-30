# Package-Kit

Shared release, publishing, changelog, packed-consumer, Storybook/shoot, test-hygiene and reusable CI workflow tooling
for Bun-based JavaScript and TypeScript libraries.

When several library repositories copy the same changelog guards, archive checks, release scripts and GitHub Actions
workflows, they gradually disagree. Package-Kit puts the JS/TS package machinery in one versioned, dependency-free
package, while generic verification (`[[checks.steps]]`, `lanefather verify`) and managed Git hooks
(`lanefather hooks sync`) live in [Lanefather](https://github.com/maxvyshniakov/fathers/tree/main/lanefather).

## What it solves

| Pain | Package-Kit's part |
| --- | --- |
| Releases need a fragile sequence of manual commands | Version/changelog checks, release gates, archive validation, publishing and tags have explicit commands; partial publishing can resume. |
| Package tarballs break consumers in plain Node or strict TS | `packed-consumer` packs one archive, installs it in a temp consumer, imports every entrypoint and runs type/probe checks. |
| Shipped changes miss changelog entries | `commit-msg` and `check-changelog-entries` enforce `## Unreleased` entries or `Changelog: none` for configured paths. |
| Flaky sleeps and timing asserts creep into test suites | `test-hygiene` enforces shrink-only rules over tracked tests and browser checks. |
| A bundle quietly gains a package or grows release by release | `size` checks which packages and modules each bundle may hold, asks for a reviewed note on a jump, and a release opens an audit issue on growth. |
| GitHub Actions workflows drift across libraries | Reusable `verify.yml`, `browser.yml`, `verified-tree.yml`, `deploy-storybook.yml`, `release.yml` and `update-package-kit.yml` stay pinned to the kit tag. |

It is useful for a library or a family of libraries sharing Bun, Git and GitHub-based publishing. Tests and builds
remain your commands. Browser/Storybook checks, package-consumer probes and release notifications are optional.
Consumer commands and configuration run with the invoking account's privileges; verification is not a sandbox.
The publisher currently expects one publishable package; changelog/release helpers also understand workspaces. Every
released package keeps its version in `package.json`.

## Status

Package-Kit is one maintainer's working tooling, published as a reference and case study. It verifies and releases a
small family of the author's TypeScript libraries (a component kit, a data grid and two text utilities), each of
which pins an exact version. Before 1.0.0 a minor release may break configuration or commands; every change is in
the [changelog](CHANGELOG.md). Use it as is, fork it, or borrow its ideas. Issues are welcome; see
[contributing](CONTRIBUTING.md) for what to expect.

### Terms

| Term | Meaning here |
| --- | --- |
| Consumer | A repository that installs Package-Kit and declares its checks in `package-kit.config.mjs`. |
| Step / check | One command from that configuration, with its dependencies, memory and timeout. |
| Gate | A check whose result decides something: the pre-push gate, the release gate. |
| Slot, lease | A unit of machine capacity and a running command's reservation of it, both from [Slotfather](https://github.com/maxvyshniakov/fathers/tree/main/slotfather). Without Slotfather nothing is leased. |
| Lane | Lanefather's unit of parallel work: a task with a worktree, path claims and a verification receipt. |
| Catalog | A library's Storybook, built and deployed by the optional Storybook workflow. |

## How the tools fit

| Tool | Question it answers |
| --- | --- |
| **Package-Kit** | Is this Bun/npm JavaScript or TypeScript package ready to release and publish (changelog, packed consumer, Storybook/shoot, test hygiene, reusable CI workflows)? |
| [**Lanefather**](https://github.com/maxvyshniakov/fathers/tree/main/lanefather) | Who owns this task's paths, which declarative checks run (`[[checks.steps]]`, `lanefather verify`, `lanefather hooks sync`), and can its branch be integrated and promoted? |
| [**Slotfather**](https://github.com/maxvyshniakov/fathers/tree/main/slotfather) | When may this expensive command use the shared machine, and how much capacity does it reserve? |

Non-package repositories (apps, backend services, or monorepos that do not publish npm packages) do not need
`@maxvyshniakov/package-kit`: Lanefather owns generic declarative verification (`[[checks.steps]]` + `lanefather verify`)
and managed Git hooks (`lanefather hooks sync` / `install`). Use Package-Kit for JS/TS libraries that publish packages
or use its package-specific helpers (`release`, `publish`, `release-gate`, `check-changelog-entries`, `packed-consumer`,
`shoot`, `test-hygiene`). Add Slotfather when processes share a constrained machine; without it,
Package-Kit's commands run directly. Add Lanefather when coordinating parallel branches or agents.
A lane registration does not reserve machine capacity.

## Requirements and availability

- Node.js 22 or newer, Bun 1.5.0 or newer, Git, and macOS/Linux with POSIX process tools (`sh`, `ps`).
- The GitHub CLI (`gh`) for GitHub-backed release commands; local verification can run without it.
- GitHub authentication for GitHub Packages, remote release gates, publishing and notifications.
- Playwright and browser system dependencies only for features that use them. Native Safari automation requires macOS.
- Optional: [Slotfather](https://github.com/maxvyshniakov/fathers/tree/main/slotfather) on `PATH` to lease machine capacity for heavy
  commands, and Lanefather for parallel lanes. Neither is needed for verification, hooks or releases.

Process supervision and managed hooks assume POSIX behavior; native Windows is not a supported workflow.

Package releases use GitHub Packages by default. GitHub Packages' npm registry requires a token for every install,
even of a public package, and the package's own visibility is set separately from this repository's.
`publish: { registry: "npm" }` (or `["github", "npm"]`) publishes to npmjs.org from GitHub Actions instead, with npm
trusted publishing and, from a public repository, provenance:
[publishing to npmjs.org](docs/reference.md#publishing-to-npmjsorg). This README describes the development branch; use the documentation at your installed version's tag
when adopting a release.

## Install

Package-Kit is published to npmjs.org, with provenance; installing it needs no token:

```sh
bun add --dev --exact @maxvyshniakov/package-kit
```

Until 0.10.0 it was `@maxvyshniakov/repo-kit` on GitHub Packages. Moving from it: depend on
`@maxvyshniakov/package-kit`, rename `repo-kit.config.mjs` to `package-kit.config.mjs` (and its imports), call
`package-kit` instead of `repo-kit`, rename `REPO_KIT_*` variables to
`PACKAGE_KIT_*`, point workflows at `maxvyshniakov/package-kit/...`,
then run `package-kit hooks sync`. [CHANGELOG.md](CHANGELOG.md) lists every rename.

An exact pin and lockfile keep older commits verifiable with the kit they used.
To inspect or develop the tool from a source checkout:

```sh
git clone https://github.com/maxvyshniakov/package-kit.git
cd package-kit
bun install
bun run package-kit help
```

## A minimal setup

Add scripts to your project's `package.json`:

```json
{
  "scripts": {
    "prepare": "package-kit hooks install",
    "verify": "node scripts/verify.mjs",
    "check:kit": "package-kit check",
    "check:changelogs": "package-kit check-changelogs",
    "check:consumer": "package-kit packed-consumer",
    "release": "package-kit release",
    "release:publish": "package-kit publish"
  }
}
```

Create `package-kit.config.mjs`:

```js
export default {
  publish: { registry: "npm", access: "public" },
  changelog: { paths: ["src/**", "!src/**/*.test.ts"] },
  release: { gate: "local", slots: 2 },
};
```

Declare local verification steps in `.lanefather.toml` (`[[checks.steps]]`) and run `lanefather hooks sync` for `pre-push`
and `reference-transaction`; keep `"verify"` in `package.json` as a self-contained project script (supporting `--release`
for `main` / `release-gate`) so GitHub-hosted CI runners work without `lanefather`. Package-Kit rejects any unknown or
removed key in `package-kit.config.mjs` with its path and nearest known key (`unknown key release.slot; did you mean release.slots?`).

[Configuration and workspace examples](docs/reference.md#package-kitconfigmjs) ·
[Oracle and property tests](docs/reference.md#oracle-and-property-tests)

## Git hooks

To adopt the package-specific `commit-msg` changelog guard (when `changelog.paths` is set):

```sh
bun run package-kit hooks sync
bun run package-kit hooks install
```

`package-kit hooks sync` manages only `.githooks/commit-msg` and leaves repository and Lanefather hooks (`pre-push`,
`reference-transaction`) untouched. Run `lanefather hooks sync` for `pre-push` and `reference-transaction`.

## Changelog entries

A commit that changes what a package ships must say so in its changelog. List the shipped paths in
`package-kit.config.mjs`:

```js
export default {
  changelog: { paths: ["packages/sid-kit/src/**", "!packages/sid-kit/src/**/*.test.tsx"] },
};
```

Each commit touching those paths then adds, changes or removes a line under `## Unreleased` in that package's
`CHANGELOG.md`, or ends its message with the trailer `Changelog: none`, optionally with a reason:
`Changelog: none (tests only)`. One such trailer covers every package the commit changes.
Merge commits and release commits (the version cut `package-kit release` writes) are exempt. Without `changelog.paths`
nothing is checked.

`package-kit hooks sync` then also writes a managed `commit-msg` hook, which checks the commit being made; when it
cannot run the kit it warns and lets the commit through.
`package-kit check-changelog-entries origin/main..HEAD` checks every commit of a range, for a verify step or CI.
The check reads only Git: the same commits give the same answer everywhere.

[Configuration, CI and an AGENTS.md paragraph](docs/reference.md#changelog-entries)

## Working with Lanefather

[Lanefather](https://github.com/maxvyshniakov/fathers/tree/main/lanefather) owns generic declarative verification
(`[[checks.steps]]` in `.lanefather.toml`, `lanefather verify`), lane lifecycle, path claims, receipts, promotion, and
the `pre-push` / `reference-transaction` hooks (`lanefather hooks sync`). Package-Kit owns only JS/TS package concerns
(`release`, `publish`, `release-gate`, `ci-gate`, `notify`, `packed-consumer`, `check-changelogs`,
`check-changelog-entries`, `commit-msg`, `test-hygiene`, `shoot`, and reusable CI workflows).

[Working with Lanefather](docs/reference.md#working-with-lanefather)

## Commands

| Task | Command |
| --- | --- |
| Check configuration, hooks and workflow pins | `package-kit check` |
| Sync/install the `commit-msg` changelog guard | `package-kit hooks sync` / `hooks install` |
| Validate the packed package in a consumer | `package-kit packed-consumer` |
| Check what each bundle holds and weighs | `package-kit size` ([Bundle sizes](docs/reference.md#bundle-sizes)) |
| Check changelog entries of a commit range | `package-kit check-changelog-entries <base>..<head>` |
| Cut versions and changelogs | `package-kit release` |
| Verify an exact release revision | `package-kit release-gate <ref>` |
| Publish that verified revision | `package-kit publish` |
| Capture a catalog story | `package-kit shoot` |
| Keep fixed sleeps and timing asserts out of tests, shrink-only | `package-kit test-hygiene` |

[Full command reference](docs/reference.md#commands) · [Story screenshots](docs/reference.md#story-screenshots)

## Release gate

Verification, publication and deployment are separate results. The default local release gate checks an exact
revision in a temporary worktree and records a GitHub commit status. A project can instead require its configured
CI checks. Publishing validates the selected gate, package contents and source revision before uploading/tagging.

[Release gate and partial-publication recovery](docs/reference.md#release-gate)

## Workflows

Reusable verification, browser, release and catalog-deployment workflows are included. Pin the kit's release tag
and configure the token permissions for your repository. They run on GitHub-hosted `ubuntu-latest` unless the
caller passes `runner`; a private repository may pass a self-hosted runner, for example
`runner: '["self-hosted", "homelab"]'`. In a public repository a self-hosted label fails the job on a GitHub-hosted
runner before anything is checked out:

```yaml
jobs:
  check:
    uses: maxvyshniakov/package-kit/.github/workflows/verify.yml@v2.3.0
    permissions:
      contents: read
      packages: read
```

The verification and browser jobs never hold more than `contents: read` and `packages: read`; only `release.yml`
and `update-package-kit.yml` write. Package-Kit's own pull-request checks use GitHub-hosted runners. In a public repository, a pull request from a
fork runs the workflow files of that pull request, so it can choose any runner registered to the repository: do not
register a self-hosted runner on a public repository, or require approval for every outside contributor's workflow
runs. Before the heavy jobs, `verified-tree.yml` can look up a passed result for the same tree and plan (another branch,
a pull request head, last night's run, the local release gate) and let `verify.yml` and `browser.yml` skip with a
link to it. A workflow that runs the same checks on every branch passes `single-mode: true` to reuse a green `dev` run
on `main`; leave it off with `verify.yml`, which adds `--release` there. [docs/templates/check.yml](docs/templates/check.yml) is a complete caller: fast checks on main pushes,
the full suite nightly and on release tags, docs-only changes skipped and optional JUnit uploads.
See [workflow inputs and browser prerequisites](docs/reference.md#workflows) and [security](SECURITY.md).

## GITHUB_TOKEN

Use `read:packages` for installation and the required write scopes only for publishing or commit-status updates.
Local commands that need GitHub access can fall back to `gh auth token`; CI uses the caller's workflow token and
package access settings. [Authentication reference](docs/reference.md#github_token) ·
[GitHub Packages permissions](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages)

## Versioning

Pin package and workflow versions together. Changes are compatible first: a new form comes in beside the old one,
which is deprecated and removed later together with other deprecated forms in one minor release. A change is Breaking
only when no transition period could avoid it, and its changelog entry says why (`No transition period: …`);
`check-changelogs` fails a Breaking entry without that line. Releases follow consumer need, not every change.
Cut a release, publish the exact verified revision, then update consumer pins and managed hooks. Registry publication
and downstream adoption have their own checks and permissions.
[Versioning rules and maintainer release procedure](docs/reference.md#versioning)

## Developing

`bun run test` runs the tool's tests. `bun run verify` (`scripts/verify.mjs`) is its CI/local gate; the Lanefather-managed
pre-push hook runs `.lanefather.toml`'s steps on the outgoing commit, so do not duplicate it immediately before pushing. See [verification](docs/agents/checks.md) and
[repository publishing](docs/agents/publishing.md). The code uses Node's standard library without runtime dependencies;
optional browser functionality uses the consumer's Playwright installation.

[Contributing](CONTRIBUTING.md) · [Reporting a vulnerability](SECURITY.md)

## License

[MIT](LICENSE).
