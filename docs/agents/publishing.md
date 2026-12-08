# Publishing

## Branch and gate

One active branch, `main`, also the cleanup base. Version tags mark releases.
Existing `dev` is historical and is not updated by ordinary work.
The Lanefather-managed pre-push hook runs `.lanefather.toml`'s steps on the exact
outgoing commit in a clean worktree; do not repeat the gate before pushing. Its
ordinary-main policy permits Unreleased changelog entries. Release validation remains explicit.

## Push

Fetch `origin`, rebase a task branch onto `origin/main`, then push its explicit SHA:
`git push origin <sha>:refs/heads/main`. Fast-forward the main checkout afterwards.
No Lanefather promote or landing token is needed in this repository.
Use task worktrees under `.claude/worktrees/` when the shared checkout is dirty;
remove only worktrees belonging to completed, integrated work.

## CI

`check.yml` (Library checks) runs on main and pull requests. Follow
`gh run list --repo maxvyshniakov/package-kit --commit <sha>` and
`gh run watch <run-id> --repo maxvyshniakov/package-kit --exit-status` to completion.
This repository's checks use GitHub-hosted Ubuntu runners; consumer reusable workflows have their own runner configuration.

## Release

Standing permission (owner, 2026-11-28): an orchestrator may cut and publish a green release to npmjs.org without asking first; follow [README versioning](../../README.md#versioning).
Cut the version and push main, then run
`gh workflow run release-npm.yml --repo maxvyshniakov/package-kit --ref main`: it verifies with
`--release`, publishes to npmjs.org (trusted publishing, provenance) and tags. Publication and
tags are separate from an ordinary push. Update consumer pins only
within their authorized tasks. Repository and package visibility change only by explicit owner decision.

## After push

No installation or deployment is implied. Report the SHA, remote main, CI result
and any consumer changes still pending.
