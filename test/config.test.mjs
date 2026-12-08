import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { CONFIG_FILE, CONFIG_KEYS, configIssues, findRoot, LEGACY_CONFIG_FILE, LegacyConfigError, legacyEnvironmentWarnings, loadConfig, NOTIFY_KEYS, PUBLISH_ACCESS, PUBLISH_REGISTRIES, REMOVED_KEYS, validateConfig, withDefaults } from "../src/config.mjs";
import { REGISTRIES } from "../src/registry.mjs";
import { kitRoot, tempRepository } from "./fixtures.mjs";

const notify = [{ repository: "maxvyshniakov/data-grid", workflow: "update-catalog-dependencies.yml", ref: "main" }];

// The package-focused shapes of consumer package-kit.config.mjs files in 2.0.0.
const CONSUMERS = {
  "data-grid": {
    testHygiene: { ui: true },
    release: { gate: "local", slots: 2, browser: true },
    changelog: { paths: ["packages/data-grid/src/**"] },
  },
  "sid-kit": {
    testHygiene: { ui: true },
    release: { gate: "local", slots: 3, browser: true },
    publish: { notify },
    changelog: { paths: ["packages/sid-kit/src/**"] },
  },
  "inline-measure": {
    publish: { registry: "npm", access: "public", notify },
  },
  "text-truncate": {
    publish: { registry: "npm", access: "public", notify },
  },
};

for (const [name, config] of Object.entries(CONSUMERS)) {
  test(`${name}'s config shape passes validation`, () => {
    assert.deepEqual(configIssues(config), []);
    const full = withDefaults(validateConfig(config));
    assert.equal(full.release.gate, "local");
  });
}

test("package-kit's own config passes validation", async () => {
  const config = await loadConfig(kitRoot);
  assert.equal(config.root, kitRoot);
  assert.equal(config.publish.registry, "npm");
});

test("package-kit publishes itself to npmjs.org, publicly, with no publishConfig to send it elsewhere", async () => {
  const { default: own } = await import("../package-kit.config.mjs");
  assert.deepEqual(own.publish, { registry: "npm", access: "public" });
  const manifest = JSON.parse(fs.readFileSync(path.join(kitRoot, "package.json"), "utf8"));
  assert.equal(manifest.name, "@maxvyshniakov/package-kit");
  assert.equal(manifest.publishConfig, undefined);
  assert.deepEqual(Object.keys(manifest.bin), ["package-kit"]);
  // Consumers keep GitHub Packages unless they opt in.
  assert.equal(withDefaults({}).publish.registry, "github");
});

test("a repository with only the pre-rename repo-kit.config.mjs fails with what to rename", async () => {
  assert.equal(CONFIG_FILE, "package-kit.config.mjs");
  assert.equal(LEGACY_CONFIG_FILE, "repo-kit.config.mjs");
  const legacy = tempRepository({ "repo-kit.config.mjs": "export default {};\n", "nested/file.txt": "" });
  try {
    const expected = /repo-kit\.config\.mjs: @maxvyshniakov\/repo-kit is now @maxvyshniakov\/package-kit: rename repo-kit\.config\.mjs to package-kit\.config\.mjs, and change its imports of "@maxvyshniakov\/repo-kit" to "@maxvyshniakov\/package-kit"/;
    assert.throws(() => findRoot(path.join(legacy.root, "nested")), error => error instanceof LegacyConfigError && expected.test(error.message));
    await assert.rejects(loadConfig(legacy.root), expected);
    // Once renamed, the new file wins even while the old one is still there.
    fs.writeFileSync(path.join(legacy.root, CONFIG_FILE), "export default {};\n");
    assert.equal(findRoot(path.join(legacy.root, "nested")), legacy.root);
    assert.equal((await loadConfig(legacy.root)).root, legacy.root);
  } finally {
    legacy.cleanup();
  }
});

test("a pre-rename REPO_KIT_* variable is named with its PACKAGE_KIT_* replacement", () => {
  assert.deepEqual(legacyEnvironmentWarnings({ PATH: "/bin", PACKAGE_KIT_SLOT_WAIT: "5" }), []);
  assert.deepEqual(legacyEnvironmentWarnings({ REPO_KIT_SLOT_LABEL: "lane", REPO_KIT_FORCE: "1" }), [
    "package-kit: REPO_KIT_FORCE is ignored since the rename from repo-kit; set PACKAGE_KIT_FORCE",
    "package-kit: REPO_KIT_SLOT_LABEL is ignored since the rename from repo-kit; set PACKAGE_KIT_SLOT_LABEL",
  ]);
});

test("release.slots and release.browser are validated", () => {
  assert.deepEqual(configIssues({ release: { slots: 2, browser: true } }), []);
  assert.deepEqual(configIssues({ release: { slots: 1, browser: ["bun", "run", "e2e"] } }), []);
  assert.match(configIssues({ release: { slots: 0 } })[0], /release\.slots must be a positive integer/);
  assert.match(configIssues({ release: { slots: 1.5 } })[0], /release\.slots must be a positive integer/);
  assert.match(configIssues({ release: { browser: [] } })[0], /release\.browser must be a boolean or a non-empty command array/);
  assert.match(configIssues({ release: { browser: "yes" } })[0], /release\.browser must be a boolean or a non-empty command array/);
});

test("empty or undefined sections pass validation", () => {
  assert.deepEqual(configIssues({}), []);
  assert.deepEqual(configIssues({ release: undefined, publish: undefined }), []);
});

test("an unknown key names its path, the nearest known key and the keys it could be", () => {
  const [typo] = configIssues({ release: { slot: 2 } });
  assert.match(typo, /^unknown key release\.slot; did you mean release\.slots\? \(known: gate, slots, browser, afterCut\)/);
  const [section] = configIssues({ pubish: {} });
  assert.match(section, /^unknown key pubish; did you mean publish\? \(known: publish,/);
  // Far from every key: no suggestion, only the known keys.
  assert.match(configIssues({ release: { zzzzzz: 1 } })[0], /^unknown key release\.zzzzzz \(known: /);
  assert.match(configIssues({ publish: { notify: [{ repository: "a/b", workflw: "x.yml" }] } })[0],
    /^unknown key publish\.notify\[0\]\.workflw; did you mean publish\.notify\[0\]\.workflow\?/);
});

test("removed keys say they were removed and what to do", () => {
  assert.deepEqual(configIssues({ adopt: { hold: {} }, rust: {}, changelog: { versionSource: "pyproject.toml" }, fileBudget: {}, verify: {}, prePush: {} }), [
    `adopt: ${REMOVED_KEYS.adopt}`,
    `rust: ${REMOVED_KEYS.rust}`,
    `changelog.versionSource: ${REMOVED_KEYS["changelog.versionSource"]}`,
    `fileBudget: ${REMOVED_KEYS.fileBudget}`,
    `verify: ${REMOVED_KEYS.verify}`,
    `prePush: ${REMOVED_KEYS.prePush}`,
  ]);
  for (const key of ["adopt", "rust", "changelog.versionSource"]) {
    assert.match(REMOVED_KEYS[key], /removed in 0\.10\.0/);
  }
  assert.match(REMOVED_KEYS.fileBudget, /removed\b/);
  assert.match(REMOVED_KEYS.verify, /lanefather verify/);
  assert.match(REMOVED_KEYS.prePush, /lanefather hooks sync/);
});

test("sections and notify targets must be objects", () => {
  assert.deepEqual(configIssues({ release: () => ({}) }), ["release must be an object, got function"]);
  assert.deepEqual(configIssues({ hooks: [] }), ["hooks must be an object, got an array"]);
  assert.deepEqual(configIssues({ publish: { notify: {} } }), ["publish.notify must be an array of { repository, workflow, ref }"]);
  assert.deepEqual(configIssues({ publish: { notify: ["x"] } }), ["publish.notify[0] must be an object { repository, workflow, ref }"]);
  assert.deepEqual(configIssues(null), ["package-kit.config.mjs must export an object, got null"]);
});

test("publish.registry names GitHub Packages, npmjs.org or both, and publish.access npm's access", () => {
  for (const registry of ["github", "npm", ["npm"], ["github", "npm"], ["npm", "github"]]) {
    assert.deepEqual(configIssues({ publish: { registry } }), [], JSON.stringify(registry));
  }
  for (const access of PUBLISH_ACCESS) assert.deepEqual(configIssues({ publish: { registry: "npm", access } }), []);
  for (const registry of ["npmjs", [], ["npm", "npm"], ["github", "jsr"], 1]) {
    assert.deepEqual(configIssues({ publish: { registry } }),
      [`publish.registry must be "github", "npm" or a list of both without repeats, got ${JSON.stringify(registry)}`]);
  }
  assert.deepEqual(configIssues({ publish: { access: "private" } }), ['publish.access must be "public" or "restricted", got "private"']);
  assert.match(configIssues({ publish: { registries: ["npm"] } })[0], /^unknown key publish\.registries; did you mean publish\.registry\?/);
  // GitHub Packages stays the default: configs that set neither key publish as before.
  assert.deepEqual(withDefaults({}).publish, { checks: "check.yml", notify: [], registry: "github", access: "public" });
  assert.deepEqual(withDefaults({ publish: { registry: "npm", access: "restricted" } }).publish.registry, "npm");
  // The schema and the registry adapter know the same registries.
  assert.deepEqual(PUBLISH_REGISTRIES, REGISTRIES);
});

test("validateConfig throws every issue at once", () => {
  assert.throws(() => validateConfig({ release: { slot: 1 }, adopt: {} }), error => {
    assert.match(error.message, /^package-kit\.config\.mjs:\n {2}unknown key release\.slot;.*\n {2}adopt: package-kit adopt was removed/);
    return true;
  });
});

test("loadConfig rejects an unknown key before any command runs", async () => {
  const repository = tempRepository({ "package-kit.config.mjs": "export default { shoot: { slot: 2 } };\n" });
  try {
    await assert.rejects(loadConfig(repository.root), /unknown key shoot\.slot; did you mean shoot\.slots\?/);
  } finally {
    repository.cleanup();
  }
});

// The schema and the code that reads it stay in step: src/ reads no key the
// schema lacks, and every key the schema lists is read somewhere.
test("CONFIG_KEYS match the keys src/ reads", () => {
  const files = fs.readdirSync(path.join(kitRoot, "src"), { recursive: true })
    .filter(file => file.endsWith(".mjs"))
    .map(file => path.join("src", file));
  const sources = Object.fromEntries(files.map(file => [file, fs.readFileSync(path.join(kitRoot, file), "utf8")]));
  const sections = Object.keys(CONFIG_KEYS);
  for (const [file, text] of Object.entries(sources)) {
    // File names such as package-kit.config.mjs are not reads.
    for (const [, section, key] of text.replace(/[\w./-]+\.mjs\b/g, "").matchAll(/\bconfig\??\.(\w+)(?:\??\.(\w+))?/g)) {
      if (section === "root") continue;
      assert.ok(sections.includes(section), `${file} reads config.${section}, which CONFIG_KEYS lacks`);
      if (key) assert.ok(CONFIG_KEYS[section].includes(key), `${file} reads config.${section}.${key}, which CONFIG_KEYS.${section} lacks`);
    }
  }
  const readers = files.filter(file => file !== "src/config.mjs").map(file => sources[file]).join("\n");
  const read = key => new RegExp(String.raw`\??\.${key}\b|\{[^}]*\b${key}\b[^}]*\}\s*=`).test(readers);
  for (const [section, keys] of Object.entries(CONFIG_KEYS)) {
    for (const key of keys) assert.ok(read(key), `CONFIG_KEYS.${section}.${key} is read nowhere in src/`);
  }
  for (const key of NOTIFY_KEYS) assert.ok(read(key), `NOTIFY_KEYS ${key} is read nowhere in src/`);
});
