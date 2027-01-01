// Independent-consumer check for the packed packages.
//
// Packs each released package the way it is published, installs the archives
// into a throwaway project in the OS temporary directory (so no workspace
// node_modules can leak into module resolution) and checks that:
//   - every export target is in the tarball, no test files ship, and the
//     packed manifest is publishable (no workspace: ranges, not private);
//   - every JavaScript entrypoint imports in plain Node;
//   - the declarations type-check under module/moduleResolution "nodenext"
//     with skipLibCheck disabled.
// Then it runs the repository's probes (server rendering, a bundler build, ...).
//
//   package-kit packed-consumer [--keep]   run `bun run build` first; --keep prints the project's path
//
// `publish` passes `tarballs`, the archives it is about to upload, so the
// check covers those exact bytes instead of packing again.
//
// package-kit.config.mjs:
//   packedConsumer: {
//     versionSources: ["package.json", "apps/storybook/package.json"], // where exact versions are pinned
//     dependencies: ["vite"], devDependencies: ["@types/node"],     // more consumer packages, at their pins
//     allowedDependencies: ["clsx"],                                 // every package an install may bring, transitive ones too
//     types: false,                                                  // the packages ship no declarations
//     probes: [async ({ consumerDir, run, ok, fail, writeFile, pinned, packages, args }) => {}],
//   }
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJson, releasedPackages } from "./config.mjs";
import { manifestName, normalizeModule } from "./module-owner.mjs";

const TEST_FILE = /(^|\/)(__tests__|fixtures)\/|\.(test|spec|stories)\.[cm]?[jt]sx?$/;

export function exportTargets(value) {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(exportTargets);
  return [];
}

/** The conditions Node's import() matches. */
const IMPORT_CONDITIONS = new Set(["node-addons", "node", "import", "module-sync", "default"]);

/** As Node resolves it: undefined when no condition matches, so the search goes on; null when the export is blocked. */
function resolveTarget(value) {
  if (typeof value === "string" || value === null) return value;
  if (Array.isArray(value)) return value.map(resolveTarget).find(target => target != null);
  if (typeof value !== "object") return undefined;
  for (const [condition, nested] of Object.entries(value)) {
    const target = IMPORT_CONDITIONS.has(condition) ? resolveTarget(nested) : undefined;
    if (target !== undefined) return target;
  }
  return undefined;
}

/** The file an export's import loads, through nested conditions in their order and fallback arrays; null for none. */
export function runtimeTarget(value) {
  return resolveTarget(value) ?? null;
}

/** A manifest's exports by subpath. A string, an array or a conditions object without subpaths is the root export. */
export function exportsBySubpath({ exports = {} }) {
  if (!exports) return {};
  const subpaths = typeof exports === "object" && !Array.isArray(exports) && Object.keys(exports).every(key => key.startsWith("."));
  return subpaths ? exports : { ".": exports };
}

/** The bare specifiers of a manifest's JavaScript entrypoints. */
export function entrySpecifiers(manifest) {
  return Object.entries(exportsBySubpath(manifest)).flatMap(([subpath, value]) => {
    const target = runtimeTarget(value);
    if (!target || /\.(css|json)$/.test(target) || subpath.includes("*")) return [];
    return [subpath === "." ? manifest.name : `${manifest.name}/${subpath.slice(2)}`];
  });
}

/** Problems with a packed tarball's listing and manifest. */
export function tarballIssues({ manifest, packedManifest, files }) {
  const issues = [];
  for (const [subpath, value] of Object.entries(exportsBySubpath(manifest))) {
    for (const target of exportTargets(value)) {
      if (!target.includes("*") && !files.has(target.replace(/^\.\//, ""))) {
        issues.push(`${manifest.name} export "${subpath}" points at ${target}, which is not in the tarball`);
      }
    }
  }
  const testFiles = [...files].filter(file => TEST_FILE.test(file));
  if (testFiles.length) issues.push(`${manifest.name} ships test files: ${testFiles.slice(0, 5).join(", ")}${testFiles.length > 5 ? ", ..." : ""}`);
  for (const field of ["dependencies", "peerDependencies"]) {
    for (const [name, range] of Object.entries(packedManifest[field] ?? {})) {
      if (String(range).startsWith("workspace:")) issues.push(`${manifest.name} ${field}.${name} is ${range} in the tarball`);
    }
  }
  if (packedManifest.private) issues.push(`${manifest.name}: the packed manifest is private and cannot be published`);
  return issues;
}

/**
 * The peers a consumer installs beside the archives: every required peer the
 * manifests declare, and each optional one the repository pins (an entry may
 * import it, a declaration may name it). An optional peer with no version in
 * the repository is left out: package-kit's own Playwright, which only `package-kit
 * shoot` loads, from the repository using it. `pinned(name)` throws when no
 * version is declared; without it every optional peer is left out.
 */
export function requiredPeers(manifests, pinned = null) {
  const has = name => {
    if (!pinned) return false;
    try {
      pinned(name);
      return true;
    } catch {
      return false;
    }
  };
  return [...new Set(manifests.flatMap(({ peerDependencies = {}, peerDependenciesMeta = {} }) =>
    Object.keys(peerDependencies).filter(name => !peerDependenciesMeta[name]?.optional || has(name))))];
}

/**
 * A lookup of the versions the repository builds and tests against: the first
 * exact pin in the sources, else the first range a source declares (Text
 * Truncate declares its React peers as ^ ranges in devDependencies).
 */
export function pinnedVersions(manifests) {
  return name => {
    const declared = manifests.map(manifest => manifest.dependencies?.[name] ?? manifest.devDependencies?.[name]).filter(Boolean);
    const version = declared.find(candidate => /^\d+\.\d+\.\d+/.test(candidate)) ?? declared.find(candidate => !candidate.startsWith("workspace:"));
    if (!version) throw new Error(`No version of ${name} is declared in the repository manifests.`);
    return version;
  };
}

/** The packages shipped inside `dir` itself, in a node_modules at any depth. */
function shippedPackages(dir) {
  const packages = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => {
    const parent = path.basename(entry.parentPath);
    const scope = parent.startsWith("@") && path.basename(path.dirname(entry.parentPath)) === "node_modules";
    return entry.isDirectory() && !/^[.@]/.test(entry.name) && (parent === "node_modules" || scope);
  });
  return packages.map(entry => {
    const folder = path.join(entry.parentPath, entry.name);
    return manifestName(folder) ?? normalizeModule(folder).split("/node_modules/").at(-1);
  });
}

/**
 * Every package installing `name` in `consumerDir` brings, transitive ones too, by its own name
 * (an `npm:` alias is not one) with the package that asks for it first. The package's own peers
 * count, optional ones included: they are part of what it asks of an application. Further down only
 * required peers do. What its archive ships in a node_modules counts as well.
 */
export function installedDependencies(consumerDir, name) {
  const top = fs.realpathSync(consumerDir);
  const locate = (dependency, from) => {
    for (let dir = from; ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, "node_modules", dependency);
      if (fs.existsSync(path.join(candidate, "package.json"))) return fs.realpathSync(candidate);
      if (dir === top || dir === path.dirname(dir)) return undefined;
    }
  };
  const start = locate(name, top);
  if (!start) throw new Error(`${name} is not installed in ${consumerDir}`);
  const found = new Map();
  const add = (dependency, by) => { if (!found.has(dependency)) found.set(dependency, by); };
  const visited = new Set();
  const queue = [{ dir: start, by: name }];
  while (queue.length) {
    const { dir, by } = queue.shift();
    if (visited.has(dir)) continue;
    visited.add(dir);
    const { dependencies = {}, optionalDependencies = {}, peerDependencies = {}, peerDependenciesMeta = {} } = readJson(path.join(dir, "package.json"));
    const peers = Object.keys(peerDependencies).filter(peer => dir === start || !peerDependenciesMeta[peer]?.optional);
    for (const dependency of new Set([...Object.keys(dependencies), ...Object.keys(optionalDependencies), ...peers])) {
      const installed = locate(dependency, dir);
      const own = (installed && manifestName(installed)) ?? dependency;
      add(own, by);
      if (installed) queue.push({ dir: installed, by: own });
    }
  }
  for (const shipped of shippedPackages(start)) add(shipped, name);
  found.delete(name);
  return found;
}

/** Runs commands in the caller's `env`; a command's own `env` option adds to it. */
function runnerFor(env) {
  return (command, argv, options = {}) => {
    const result = spawnSync(command, argv, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      ...options,
      env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0", ...options.env },
    });
    if (result.error) throw result.error;
    return result;
  };
}

/** The files (without the package/ prefix) and the manifest inside a packed archive. */
export function inspectTarball(tarball, { env = process.env } = {}) {
  const run = runnerFor(env);
  const listing = run("tar", ["-tzf", tarball]);
  if (listing.status !== 0) throw new Error(`${tarball} is not a readable tarball:\n${listing.stderr}`);
  // Directory entries, which an archive not packed by bun may hold, are not files.
  const files = new Set(listing.stdout.split("\n").filter(entry => entry && !entry.endsWith("/")).map(entry => entry.replace(/^package\//, "")));
  const packedManifest = JSON.parse(run("tar", ["-xzOf", tarball, "package/package.json"]).stdout);
  return { files, packedManifest };
}

/**
 * Each released package with the archive the check installs: packed into
 * `tarballDir`, or, given `tarballs` (paths of archives already packed),
 * copied there and matched to its package by the packed manifest's name.
 */
export function packedArchives(released, { tarballDir, tarballs, env = process.env } = {}) {
  if (tarballs) {
    const byName = new Map(tarballs.map(source => {
      const tarball = path.join(tarballDir, path.basename(source));
      fs.copyFileSync(source, tarball);
      const inspected = inspectTarball(tarball, { env });
      return [inspected.packedManifest.name, { tarball, ...inspected }];
    }));
    return released.map(pkg => {
      const packed = byName.get(pkg.name);
      if (!packed) throw new Error(`No prebuilt tarball for ${pkg.name}; got ${[...byName.keys()].join(", ") || "none"}.`);
      if (packed.packedManifest.version !== pkg.version) throw new Error(`The prebuilt tarball of ${pkg.name} is ${packed.packedManifest.version}, not ${pkg.version}.`);
      return { ...pkg, ...packed };
    });
  }
  const run = runnerFor(env);
  return released.map(pkg => {
    const distTargets = Object.values(exportsBySubpath(pkg.manifest)).flatMap(exportTargets).filter(target => target.startsWith("./dist/"));
    if (distTargets.length && !fs.existsSync(path.join(pkg.dir, "dist"))) throw new Error(`${pkg.name} has no dist; run \`bun run build\` first.`);
    const packed = run("bun", ["pm", "pack", "--ignore-scripts", "--quiet", "--destination", tarballDir], { cwd: pkg.dir });
    if (packed.status !== 0) throw new Error(`bun pm pack failed for ${pkg.name}:\n${packed.stderr}`);
    const tarball = packed.stdout.trim().split("\n").at(-1);
    if (!fs.existsSync(tarball)) throw new Error(`bun pm pack did not produce ${tarball}`);
    return { ...pkg, tarball, ...inspectTarball(tarball, { env }) };
  });
}

function writeFile(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

/** Resolves to whether every check passed. Every command, the probes' `run` included, gets `env`. */
export async function runPackedConsumer(config, { keep = false, args = [], tarballs, env = process.env } = {}) {
  const run = runnerFor(env);
  const { root } = config;
  const options = config.packedConsumer;
  const failures = [];
  const fail = message => {
    failures.push(message);
    console.error(`  FAIL ${message}`);
  };
  const ok = message => console.log(`  ok ${message}`);
  const released = releasedPackages(root);
  const sources = (options.versionSources ?? [...new Set([...released.map(pkg => path.join(pkg.path, "package.json")), "package.json"])])
    .map(file => readJson(path.join(root, file)));
  const pinned = pinnedVersions(sources);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "package-kit-consumer-"));
  const tarballDir = path.join(workDir, "tarballs");
  const consumerDir = path.join(workDir, "consumer");
  fs.mkdirSync(tarballDir);
  fs.mkdirSync(consumerDir);
  try {
    console.log(tarballs ? `Checking the prebuilt archives in ${tarballDir}` : `Packing into ${tarballDir}`);
    const packages = packedArchives(released, { tarballDir, tarballs, env });
    for (const pkg of packages) console.log(`  ${pkg.name}: ${path.basename(pkg.tarball)} (${pkg.files.size} files)`);

    console.log("\nTarball contents");
    const before = failures.length;
    for (const pkg of packages) for (const issue of tarballIssues(pkg)) fail(issue);
    if (failures.length === before) ok("every export target is packed, no test files ship, the manifests are publishable");

    console.log(`\nInstalling a consumer in ${consumerDir}`);
    const names = new Set(packages.map(pkg => pkg.name));
    const peers = requiredPeers(packages.map(pkg => pkg.manifest), pinned).filter(name => !names.has(name));
    const at = list => Object.fromEntries(list.map(name => [name, pinned(name)]));
    // Declarations are checked unless the config says the packages ship none
    // (types: false); then typescript must be pinned, so a range cannot skip it.
    const checkTypes = options.types !== false;
    const typePackages = [
      ...(checkTypes ? ["typescript"] : []),
      ...peers.map(peer => `@types/${peer.replace("@", "").replace("/", "__")}`).filter(name => {
        try {
          pinned(name);
          return true;
        } catch {
          return false;
        }
      }),
    ];
    const archives = Object.fromEntries(packages.map(pkg => [pkg.name, `file:${pkg.tarball}`]));
    writeFile(path.join(consumerDir, "package.json"), `${JSON.stringify({
      name: "packed-consumer",
      private: true,
      type: "module",
      dependencies: { ...archives, ...at(peers), ...at(options.dependencies ?? []) },
      devDependencies: at([...typePackages, ...(options.devDependencies ?? [])]),
      // A package that depends on another released here gets the local archive too.
      overrides: archives,
    }, null, 2)}\n`);
    // Dependencies on other @maxvyshniakov packages come from GitHub Packages.
    if (fs.existsSync(path.join(root, "bunfig.toml"))) fs.copyFileSync(path.join(root, "bunfig.toml"), path.join(consumerDir, "bunfig.toml"));
    const install = run("bun", ["install", "--no-progress"], { cwd: consumerDir });
    if (install.status !== 0) throw new Error(`bun install failed in the consumer:\n${install.stdout}\n${install.stderr}`);
    ok("installed the archives");

    if (options.allowedDependencies) {
      console.log("\nDependencies");
      const allowed = new Set([...names, ...options.allowedDependencies]);
      for (const { name } of packages) {
        const refused = [...installedDependencies(consumerDir, name)].filter(([dependency]) => !allowed.has(dependency));
        if (refused.length) fail(`installing ${name} brings package(s) outside packedConsumer.allowedDependencies: ${refused.map(([dependency, by]) => `${dependency} (from ${by})`).join(", ")}`);
        else ok(`installing ${name} brings only ${options.allowedDependencies.join(", ") || "itself"}`);
      }
    }

    console.log("\nPlain Node imports");
    const specifiers = packages.flatMap(pkg => entrySpecifiers(pkg.manifest));
    for (const specifier of specifiers) {
      const result = run("node", ["--input-type=module", "-e", `const m = await import(${JSON.stringify(specifier)}); if (!Object.keys(m).length) throw new Error("no exports");`], { cwd: consumerDir });
      if (result.status === 0) ok(`import("${specifier}")`);
      else fail(`import("${specifier}"): ${result.stderr.trim().split("\n").filter(Boolean).at(-1)}`);
    }

    if (checkTypes) {
      console.log("\nDeclarations");
      writeFile(path.join(consumerDir, "index.ts"), `${specifiers.map((specifier, index) => `import * as entry${index} from ${JSON.stringify(specifier)};`).join("\n")}\nexport const entries = [${specifiers.map((_, index) => `entry${index}`).join(", ")}];\n`);
      writeFile(path.join(consumerDir, "tsconfig.json"), `${JSON.stringify({
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "ES2022", strict: true, noEmit: true, skipLibCheck: false, lib: ["ES2023", "DOM", "DOM.Iterable"], types: [] },
        files: ["index.ts"],
      }, null, 2)}\n`);
      const typecheck = run(path.join(consumerDir, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], { cwd: consumerDir });
      if (typecheck.status === 0) ok('declarations type-check under "nodenext" without skipLibCheck');
      else fail(`tsc (nodenext):\n${typecheck.stdout}${typecheck.stderr}`);
    }

    for (const probe of options.probes ?? []) {
      await probe({ root, workDir, consumerDir, packages, specifiers, run, ok, fail, writeFile, pinned, args });
    }
  } catch (error) {
    fail(error.message);
  } finally {
    if (keep) console.log(`\nKept ${workDir}`);
    else fs.rmSync(workDir, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error(`\nPacked consumer check failed (${failures.length}):`);
    for (const failure of failures) console.error(`  ${failure}`);
    return false;
  }
  console.log("\nPacked consumer check passed.");
  return true;
}
