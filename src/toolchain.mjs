// Shared toolchain facts: package-kit's own version and the Bun floor.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { compareVersions } from "./semver.mjs";

export const KIT_VERSION = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;

// The oldest Bun package-kit supports; the workflows pin the same version.
export const BUN_VERSION = "1.5.0";

export function compareBunVersions(a, b) {
  return compareVersions(a, b, { lenient: true });
}

/** An error message when the local Bun is older than BUN_VERSION, else undefined. */
export function bunTooOld(version) {
  if (!version) return "bun is not on PATH";
  return compareBunVersions(version, BUN_VERSION) < 0
    ? `bun ${version} predates ${BUN_VERSION}, the oldest Bun package-kit supports; upgrade Bun`
    : undefined;
}

/** The version of the `bun` on `env.PATH`, or undefined when there is none that runs. */
export function localBunVersion(env = process.env) {
  try {
    return execFileSync("bun", ["--version"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}
