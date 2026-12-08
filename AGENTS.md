# package-kit

This repository owns `@maxvyshniakov/package-kit`. It holds the shared Bun/npm JS/TS package release, publish,
changelog, packed-consumer, Storybook/shoot, test-hygiene, and reusable CI workflow tooling.
Generic declarative verification (`[[checks.steps]]`, `lanefather verify`) and managed Git hooks (`lanefather hooks
sync`) live in Lanefather; non-package repositories do not need `@maxvyshniakov/package-kit`.
[README.md](README.md) is the reference for its commands, config, workflows and release order.

Changing repository/package visibility or publishing to another registry requires explicit owner authorization.

- Behavior changes need focused tests in `test/`. Consumer-visible changes go under `## Unreleased` in CHANGELOG.md.
- Keep it dependency-free (zero `dependencies` and zero `devDependencies`).
- Keep its behavior a union of what the consumers relied on: a fix to one consumer's needs must not drop another's.
- Checks: [docs/agents/checks.md](docs/agents/checks.md).
- Commit, push and release: [docs/agents/publishing.md](docs/agents/publishing.md).
- Parallel work: [docs/agents/orchestration.md](docs/agents/orchestration.md).
- Domain reference: [docs/agents/domain.md](docs/agents/domain.md).
- Issues: [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md).
- Several agents may share this working tree. Never stash, check out, restore or reset files you did not change.
