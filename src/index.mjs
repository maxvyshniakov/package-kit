// What a repository's package-kit.config.mjs may import.
export { KIT_VERSION, BUN_VERSION } from "./toolchain.mjs";

/** Identity, for editors: `export default defineConfig({ ... })`. */
export function defineConfig(config) {
  return config;
}
