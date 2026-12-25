// Which package a bundled file belongs to, by its nearest package.json: a
// workspace sibling or a `link:` package is bundled from outside node_modules,
// and an `npm:` alias is installed under another name than its own.
import fs from "node:fs";
import path from "node:path";

const names = new Map();

/** The `name` in `dir`/package.json, or undefined without a file or a name. */
export function manifestName(dir) {
  if (!names.has(dir)) {
    const file = path.join(dir, "package.json");
    names.set(dir, fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).name : undefined);
  }
  return names.get(dir);
}

export const normalizeModule = id => String(id).replaceAll("\\", "/").split("?")[0];

/** Whether `id` is a file of the package in `ownDir` itself, not of one installed inside it. */
export function isOwnModule(id, ownDir) {
  const file = normalizeModule(id);
  const own = `${normalizeModule(ownDir)}/`;
  return file.startsWith(own) && !file.slice(own.length - 1).includes("/node_modules/");
}

/** { name, root } of the package that `id` comes from; null for `ownDir`'s own files and a file of no package. */
export function moduleOwner(id, ownDir) {
  const file = normalizeModule(id);
  if (ownDir && isOwnModule(file, ownDir)) return null;
  const at = file.lastIndexOf("/node_modules/");
  if (at >= 0) {
    const inside = at + "/node_modules/".length;
    const [first, second] = file.slice(inside).split("/");
    const folder = first.startsWith("@") && second ? `${first}/${second}` : first;
    const root = file.slice(0, inside + folder.length);
    return { name: manifestName(root) ?? folder, root };
  }
  // dist/package.json often holds only { "type": "module" }: the package is further up.
  for (let dir = path.posix.dirname(file); dir !== path.posix.dirname(dir); dir = path.posix.dirname(dir)) {
    if (manifestName(dir)) return { name: manifestName(dir), root: dir };
  }
  return null;
}
