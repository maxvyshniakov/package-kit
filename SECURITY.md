# Security

## Reporting a vulnerability

Report it privately through GitHub: this repository's **Security** tab → **Report a vulnerability**. Please do not
open a public issue for a vulnerability. Include the affected version or commit, what an attacker controls, and the
smallest reproduction you have. Package-Kit is maintained by one person in spare time; expect an acknowledgement within
about a week, and a fix in the next release when the report holds.

Only the latest release is supported.

## What is in scope

- The pre-push, release-gate and publish commands: anything that lets a pushed commit, a package archive or a
  registry response run code or publish something the maintainer did not intend.
- The reusable workflows and the `setup-bun` action: token permissions, secret handling, and inputs reaching a shell.

## What is not

Verification runs the consumer's own configured commands with the invoking account's privileges. It is not a
sandbox, and a repository's `package-kit.config.mjs`, scripts and dependencies are trusted code.

## Running the workflows safely

The reusable workflows run on GitHub-hosted `ubuntu-latest` unless the caller names another runner, and in a public
repository they refuse a `runner` containing `self-hosted`. That guard covers the reusable jobs only. A pull request from a fork runs that pull request's own
workflow files, so in a public repository it can target any runner registered to that repository. Keep public pull
request checks on GitHub-hosted runners, register no self-hosted runner on a public repository (or require approval
for every outside contributor's workflow runs), and never check out pull-request code in a `pull_request_target`
workflow. The verification and browser jobs hold only `contents: read` and `packages: read`. `update-package-kit.yml` checks out with `persist-credentials: false`, accepts only an exact `x.y.z` `version` (refusing downgrades), uses its write token only when pushing or opening a fallback pull request, and `release-npm.yml`'s optional `notify` job dispatches only to repositories explicitly listed in `vars.PACKAGE_KIT_CONSUMERS` using `secrets.DISPATCH_TOKEN`.
