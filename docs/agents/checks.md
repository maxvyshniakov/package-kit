# Checks

Focused behavior: `slotfather run -n 1 --priority interactive -- node --test test/<area>.test.mjs`.
Full gate: `bun run verify` (`scripts/verify.mjs`, or `lanefather verify` via `.lanefather.toml`) runs changelog,
configuration, test-hygiene, unit and packed-consumer checks. The Lanefather-managed pre-push hook runs it
on the outgoing tree; reuse that result rather than running it twice.
`bun run package-kit release-gate <sha>` additionally requires release-ready changelogs
and any configured browser checks; an ordinary main push is not a package release.

Keep consumer behavior covered when changing shared commands. Browser/Safari
capture changes need their focused integration acceptance in addition to parser
tests. Tool versions live in package.json and the reusable setup action.
