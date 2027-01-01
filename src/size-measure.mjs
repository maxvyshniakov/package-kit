// Measures the bundles of package-kit.config.mjs `size.bundles` from the built
// package: JavaScript through a minified `bun build` of a small consumer, CSS
// from the stylesheet and the files it imports. Only what loads with the entry
// counts as the bundle's size; chunks behind a dynamic import() are reported apart.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { isOwnModule, moduleOwner, normalizeModule } from "./module-owner.mjs";
import { exportsBySubpath, runtimeTarget } from "./packed-consumer.mjs";

const RELATIVE_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])(\.\.?(?:\/[^"'\n]*)?)\1/g;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?(?:(["'])([^"'\n]+)\1|([^"'\s);]+))/g;

const gzipSize = buffer => zlib.gzipSync(buffer, { level: 9 }).length;
const join = files => Buffer.concat(files.map(file => fs.readFileSync(file)));
const withoutQuery = specifier => specifier.split(/[?#]/)[0];

/**
 * The files of `root` that `entry` reaches by relative imports, and the packages its stylesheets import.
 * In a script a comment or a string can look like an import, so one that names no file of `root` is
 * passed over; a real one that is broken already fails the bundle.
 */
export function reachableFiles(entry, root) {
  const files = new Set();
  const packages = new Set();
  const visit = (file, from) => {
    if (files.has(file)) return;
    const by = from ? ` (imported by ${path.relative(root, from)})` : "";
    if (!file.startsWith(root + path.sep)) throw new Error(`${file}${by} is outside ${root}`);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`${file}${by} does not exist; build the package again`);
    files.add(file);
    const follow = specifier => visit(path.resolve(path.dirname(file), withoutQuery(specifier)), file);
    if (/\.[mc]?js$/.test(file)) {
      for (const [, , specifier] of fs.readFileSync(file, "utf8").matchAll(RELATIVE_SPECIFIER)) {
        const target = path.resolve(path.dirname(file), withoutQuery(specifier));
        if (target.startsWith(root + path.sep) && fs.existsSync(target) && fs.statSync(target).isFile()) visit(target, file);
      }
    } else if (file.endsWith(".css")) {
      for (const [, , quoted, bare] of fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(CSS_IMPORT)) {
        const specifier = quoted ?? bare;
        if (/^\.\.?\//.test(specifier)) follow(specifier);
        else if (!/^(?:[a-z][\w+.-]*:|\/)/i.test(specifier)) packages.add(specifier);
      }
    }
  };
  visit(entry);
  return { files: [...files].sort(), packages: [...packages].sort() };
}

/** Raw and gzipped bytes of every ./dist/ export with all it reaches: a report, never a gate. */
export function measureExports(pkg) {
  return Object.fromEntries(Object.entries(exportsBySubpath(pkg.manifest)).flatMap(([subpath, value]) => {
    const target = runtimeTarget(value);
    if (!target?.startsWith("./dist/") || target.includes("*") || !/\.(?:[mc]?js|css)$/.test(target)) return [];
    const { files } = reachableFiles(path.join(pkg.dir, target), pkg.dir);
    const combined = join(files);
    return [[subpath, { bytes: combined.length, gzipBytes: gzipSize(combined), files: files.length }]];
  }));
}

/** A module's name in the baseline: its path in the package, or after its own package's name. Null for no package. */
export function moduleKey(id, packageDir) {
  const file = normalizeModule(id);
  if (isOwnModule(file, packageDir)) return file.slice(normalizeModule(packageDir).length + 1);
  const owner = moduleOwner(file, packageDir);
  return owner && `${owner.name}${file.slice(owner.root.length)}`;
}

/** Splits a `bun build` metafile's outputs into those loaded with `entryFile` and those only import() reaches. */
export function splitOutputs(meta, { workDir, outDir, entryFile, name }) {
  const outputs = new Map(Object.entries(meta.outputs ?? {}).map(([key, output]) => {
    const inOut = path.resolve(outDir, key);
    return [fs.existsSync(inOut) ? inOut : path.resolve(workDir, key), output];
  }));
  const entries = [...outputs].filter(([file, { entryPoint }]) => !file.endsWith(".css") && entryPoint && path.resolve(workDir, entryPoint) === entryFile);
  if (entries.length !== 1) throw new Error(`bun build of "${name}" reported ${entries.length} outputs for its entry, expected 1`);
  const eager = new Set();
  const queue = [entries[0][0]];
  while (queue.length) {
    const file = queue.shift();
    if (eager.has(file)) continue;
    eager.add(file);
    const { imports = [], cssBundle } = outputs.get(file);
    // The stylesheets a script imports become one of its own, which loads with it.
    for (const { path: specifier, kind, external } of [...imports, ...(cssBundle ? [{ path: cssBundle }] : [])]) {
      if (external || kind === "dynamic-import" || !specifier) continue;
      const next = [outDir, path.dirname(file), workDir].map(dir => path.resolve(dir, specifier)).find(candidate => outputs.has(candidate));
      if (!next) throw new Error(`bun build of "${name}" reported an import of ${specifier} it did not build`);
      queue.push(next);
    }
  }
  return { outputs, eager: [...eager].sort(), lazy: [...outputs.keys()].filter(file => !eager.has(file)).sort() };
}

/** The bytes each module adds to `files`, by the module's absolute path, without the consumer's own source. */
function modulesOf(files, outputs, { workDir, entryFile }) {
  const modules = {};
  for (const file of files) {
    for (const [input, { bytesInOutput }] of Object.entries(outputs.get(file).inputs ?? {})) {
      const id = path.resolve(workDir, input);
      if (id === entryFile) continue;
      modules[id] = (modules[id] ?? 0) + bytesInOutput;
    }
  }
  return modules;
}

/** `modules` by their name in the baseline. */
function byModuleKey(modules, packageDir) {
  const bytes = {};
  for (const [id, size] of Object.entries(modules)) {
    const key = moduleKey(id, packageDir);
    if (key) bytes[key] = (bytes[key] ?? 0) + size;
  }
  return bytes;
}

function measureScript(name, source, { workDir, packageDir, externals }) {
  const entryFile = path.join(workDir, `${name}.jsx`);
  const outDir = path.join(workDir, `out-${name}`);
  const metaFile = path.join(workDir, `meta-${name}.json`);
  fs.writeFileSync(entryFile, source);
  const external = externals.flatMap(pkg => ["--external", pkg, "--external", `${pkg}/*`]);
  const built = spawnSync("bun", ["build", entryFile, "--outdir", outDir, "--target=browser", "--splitting", "--minify", "--production", ...external, `--metafile=${metaFile}`], {
    cwd: workDir,
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  if (built.error) throw built.error;
  if (built.status !== 0) throw new Error(`bun build of "${name}" failed:\n${built.stderr || built.stdout}`);
  const { outputs, eager, lazy } = splitOutputs(JSON.parse(fs.readFileSync(metaFile, "utf8")), { workDir, outDir, entryFile, name });
  // Bytes are the scripts'; the CSS they import counts for what the bundle holds.
  const isScript = file => file.endsWith(".js");
  const combined = join(eager.filter(isScript));
  const from = { workDir, entryFile };
  return {
    bytes: combined.length,
    gzipBytes: gzipSize(combined),
    lazyBytes: join(lazy.filter(isScript)).length,
    packageDir,
    modules: modulesOf(eager, outputs, from),
    lazyModules: modulesOf(lazy, outputs, from),
    moduleBytes: byModuleKey(modulesOf(eager.filter(isScript), outputs, from), packageDir),
  };
}

function measureStylesheet(entryFile, packageDir) {
  const { files, packages } = reachableFiles(entryFile, packageDir);
  const combined = join(files);
  const modules = Object.fromEntries(files.map(file => [file, fs.statSync(file).size]));
  return {
    bytes: combined.length,
    gzipBytes: gzipSize(combined),
    lazyBytes: 0,
    packageDir,
    // A stylesheet a package provides is left to the consumer's build; its package still counts.
    modules: { ...modules, ...Object.fromEntries(packages.map(specifier => [path.join(packageDir, "node_modules", specifier), 0])) },
    lazyModules: {},
    moduleBytes: byModuleKey(modules, packageDir),
  };
}

/** Every configured bundle of the built `pkg`, by name. `root` is the repository, whose node_modules the consumers use. */
export function measureBundles(pkg, { root, bundles, externals = [], tmp = os.tmpdir() }) {
  const packageDir = fs.realpathSync(pkg.dir);
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "package-kit-size-")));
  try {
    const modules = path.join(root, "node_modules");
    if (fs.existsSync(modules)) fs.symlinkSync(fs.realpathSync(modules), path.join(workDir, "node_modules"));
    return Object.fromEntries(Object.entries(bundles).map(([name, spec]) => {
      const subpath = spec.entry ?? ".";
      const target = runtimeTarget(exportsBySubpath(pkg.manifest)[subpath]);
      if (!target) throw new Error(`size.bundles.${name}: ${pkg.name} has no "${subpath}" export`);
      const entryFile = path.resolve(packageDir, target);
      if (!fs.existsSync(entryFile)) throw new Error(`size.bundles.${name}: ${target} is not built; run the build first`);
      const specifier = JSON.stringify(entryFile);
      const stylesheet = target.endsWith(".css");
      if (stylesheet && spec.source) throw new Error(`size.bundles.${name}: source cannot be used with a stylesheet entry`);
      const measured = stylesheet
        ? measureStylesheet(entryFile, packageDir)
        : measureScript(name, spec.source ? spec.source(entryFile) : `export * from ${specifier};\n`, { workDir, packageDir, externals });
      if (!Object.keys(measured.modules).some(id => isOwnModule(id, packageDir))) throw new Error(`size.bundles.${name} holds no module of ${pkg.name}; its source uses nothing from the package`);
      return [name, measured];
    }));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
