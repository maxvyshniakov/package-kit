// `shoot` and `release-gate` lease themselves. The lease helpers live in
// templates/run-leased.mjs, which consumers copy to scripts/run-leased.mjs: it
// must run without package-kit installed, so this module imports it, not the
// other way round.
import { hasSlotfather, runLeased } from "../templates/run-leased.mjs";

/**
 * Re-runs this process under a lease unless it already holds one or there is
 * no slotfather; resolves to whether it did (process.exitCode then holds the
 * leased run's code).
 */
export async function leaseSelf(slots, { env = process.env, input, purpose = process.argv.slice(2, 4).map(arg => arg.replace(/^-+/, "")).join(" ") || "package-kit" } = {}) {
  if (env.SLOTFATHER_LEASE || !hasSlotfather(env)) return false;
  process.exitCode = await runLeased(slots, [process.execPath, ...process.argv.slice(1)], { env, input, purpose });
  return true;
}
