import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  SOFTWARE_SWITCHES,
  chromiumExecutables,
  chromiumHeadlessShellFor,
  compositingStatus,
  defaultBrowsersPath,
  shadowBrowsers,
  softwareCompositing,
  wrapperScript,
} from "../src/chromium.mjs";
import { tempRepository } from "./fixtures.mjs";

// A fake Playwright browsers directory: each "browser" is a shell script that
// prints the arguments it was started with.
const echoArgs = '#!/bin/sh\nprintf "%s\\n" "$@"\n';
const macChromium = "chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const macHelper = "chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/Frameworks/Google Chrome for Testing Framework.framework/Helpers/Google Chrome for Testing Helper.app/Contents/MacOS/Google Chrome for Testing Helper";
const macShell = "chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell";
const linuxChromium = "chromium-1248/chrome-linux64/chrome";
const linuxShell = "chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell";

function browsersDirectory(files) {
  const repository = tempRepository(Object.fromEntries(files.map(file => [file, echoArgs])));
  for (const file of files) fs.chmodSync(path.join(repository.root, file), 0o755);
  return repository;
}

test("the software switches are the Linux CI runner's: no GPU, so software compositing", () => {
  // Linux CI started agent-browser's Chromium with --disable-gpu; the Mac's
  // headless Chromium composites on the GPU (Metal) unless told otherwise, and
  // missed two Sid-Kit defects that broke only under software compositing.
  assert.deepEqual(SOFTWARE_SWITCHES, ["--disable-gpu"]);
});

test("the Chromium executables are the browsers Playwright starts, not their helpers", () => {
  const mac = browsersDirectory([macChromium, macHelper, macShell, "chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/Resources/x.pak", "firefox-1555/firefox/firefox"]);
  const linux = browsersDirectory([linuxChromium, linuxShell, "chromium-1248/chrome-linux64/chrome_crashpad_handler", "webkit-2370/pw_run.sh"]);
  try {
    assert.deepEqual(chromiumExecutables(mac.root).sort(), [macShell, macChromium].sort());
    assert.deepEqual(chromiumExecutables(linux.root).sort(), [linuxChromium, linuxShell].sort());
  } finally {
    mac.cleanup();
    linux.cleanup();
  }
});

test("a wrapper adds the switches before the caller's, logs the launch and runs the real browser", () => {
  const script = wrapperScript({ executable: "/real/Google Chrome's", switches: ["--disable-gpu"], log: "/tmp/launches log" });
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.ok(script.includes(`exec '/real/Google Chrome'\\''s' '--disable-gpu' "$@"`), script);
  assert.ok(script.includes(">> '/tmp/launches log'"), script);
});

test("the mirrored browsers directory starts every Chromium with the switches and leaves the rest as it was", () => {
  const real = browsersDirectory([macChromium, macHelper, macShell, "firefox-1555/firefox/firefox"]);
  const shadow = tempRepository();
  try {
    const mirror = path.join(shadow.root, "ms-playwright");
    const log = path.join(shadow.root, "launches.log");
    const wrapped = shadowBrowsers(real.root, mirror, { switches: SOFTWARE_SWITCHES, log });
    assert.deepEqual(wrapped.map(entry => path.relative(mirror, entry.wrapper)).sort(), [macShell, macChromium].sort());
    // The wrapped browser runs the real one with the switches first.
    const started = spawnSync(path.join(mirror, macChromium), ["--headless", "about:blank"], { encoding: "utf8" });
    assert.equal(started.status, 0, started.stderr);
    assert.deepEqual(started.stdout.trim().split("\n"), ["--disable-gpu", "--headless", "about:blank"]);
    assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 1, "one launch logged");
    // Everything else is the real directory's: helpers, resources, other browsers.
    assert.equal(fs.realpathSync(path.join(mirror, macHelper)), fs.realpathSync(path.join(real.root, macHelper)));
    assert.equal(fs.realpathSync(path.join(mirror, "firefox-1555")), fs.realpathSync(path.join(real.root, "firefox-1555")));
    assert.ok(fs.lstatSync(path.join(mirror, "firefox-1555")).isSymbolicLink());
    // The real directory is untouched.
    assert.equal(fs.readFileSync(path.join(real.root, macChromium), "utf8"), echoArgs);
  } finally {
    real.cleanup();
    shadow.cleanup();
  }
});

test("Playwright's browsers live in PLAYWRIGHT_BROWSERS_PATH or the platform's cache", () => {
  assert.equal(defaultBrowsersPath({ PLAYWRIGHT_BROWSERS_PATH: "/x" }, { platform: "darwin", home: "/h" }), "/x");
  assert.equal(defaultBrowsersPath({}, { platform: "darwin", home: "/h" }), "/h/Library/Caches/ms-playwright");
  assert.equal(defaultBrowsersPath({}, { platform: "linux", home: "/h" }), "/h/.cache/ms-playwright");
  assert.equal(defaultBrowsersPath({ XDG_CACHE_HOME: "/c" }, { platform: "linux", home: "/h" }), "/c/ms-playwright");
});

test("software compositing is what Chromium reports with the GPU off", () => {
  // SystemInfo.getInfo's gpu.featureStatus on this Mac: Metal by default,
  // "disabled_software" with --disable-gpu.
  assert.equal(softwareCompositing({ gpu_compositing: "disabled_software", rasterization: "disabled_software" }), true);
  assert.equal(softwareCompositing({ gpu_compositing: "enabled", rasterization: "enabled" }), false);
  assert.equal(softwareCompositing({}), false);
  assert.equal(softwareCompositing(undefined), false);
});

const fakeChromiumScript = `#!/usr/bin/env node
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const args = process.argv.slice(2);
fs.writeFileSync(process.argv[1] + ".args", JSON.stringify(args));
const profileArg = args.find(a => a.startsWith("--user-data-dir="));
const profile = profileArg ? profileArg.slice("--user-data-dir=".length) : "";
if (!args.includes("--no-sandbox")) {
  process.stderr.write("[FATAL:zygote_host_impl_linux.cc:145] No usable sandbox! Ubuntu AppArmor disabled unprivileged user namespaces.\\n");
  process.kill(process.pid, "SIGTRAP");
  process.exit(1);
}
const server = http.createServer((req, res) => {
  if (req.url === "/json/version") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:" + server.address().port + "/devtools/browser" }));
    return;
  }
  res.writeHead(404).end();
});
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  socket.on("data", () => {
    const payload = Buffer.from(JSON.stringify({ id: 1, result: { gpu: { featureStatus: { gpu_compositing: "disabled_software", rasterization: "disabled_software" } } } }));
    const header = payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
    socket.write(Buffer.concat([header, payload]));
  });
});
server.listen(0, "127.0.0.1", () => {
  fs.writeFileSync(path.join(profile, "DevToolsActivePort"), server.address().port + "\\n/devtools/browser\\n");
});
process.on("SIGTERM", () => { server.close(); process.exit(0); });
`;

// The fake's SystemInfo.getInfo answer, for tests that replace it.
const answer = /socket\.on\("data", \(\) => \{[\s\S]*?\n {2}\}\);/;

/** Kills the process whose pid a fake browser wrote to `file`, if it did and the process still runs. */
function killRecorded(file) {
  if (!fs.existsSync(file)) return;
  try {
    process.kill(Number(fs.readFileSync(file, "utf8")), "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

/**
 * Runs `run` with a TMPDIR of its own, so a probe running elsewhere on the
 * machine is not taken for a leak; short, because the probe swaps a long one
 * for /tmp.
 */
async function withProbeTmp(run) {
  const tmp = fs.mkdtempSync(path.join(fs.existsSync("/tmp") ? "/tmp" : os.tmpdir(), "pk-probe-"));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    await run(tmp);
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    for (const entry of fs.readdirSync(tmp)) {
      const locked = path.join(tmp, entry, "locked");
      if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
    }
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("compositingStatus retries once with --no-sandbox on Linux when Chromium dies with a sandbox error", async () => {
  const dir = tempRepository({ "fake-chrome": fakeChromiumScript });
  const exe = path.join(dir.root, "fake-chrome");
  fs.chmodSync(exe, 0o755);
  try {
    const status = await compositingStatus(exe, { platform: "linux", timeout: 5000 });
    assert.equal(softwareCompositing(status), true);
  } finally {
    dir.cleanup();
  }
});

test("compositingStatus fails fast on signal death without retrying --no-sandbox on non-Linux", async () => {
  const dir = tempRepository({ "fake-chrome": fakeChromiumScript });
  const exe = path.join(dir.root, "fake-chrome");
  fs.chmodSync(exe, 0o755);
  try {
    await assert.rejects(
      compositingStatus(exe, { platform: "darwin", timeout: 5000 }),
      /Chromium exited (SIGTRAP|1): .*No usable sandbox/,
    );
  } finally {
    dir.cleanup();
  }
});

test("compositingStatus reports a DevTools connection or a Chromium lost before the answer, not a timeout", { concurrency: true }, async t => {
  assert.match(fakeChromiumScript, answer);
  const die = 'process.stderr.write("GPU process crashed\\n", () => process.exit(3));';
  await Promise.all([
    ["connection dropped, Chromium alive", "socket.destroy();", /DevTools connection closed/],
    ["connection closed cleanly, Chromium alive", "socket.end(Buffer.from([0x88, 0]));", /DevTools connection closed/],
    ["Chromium exits", die, /Chromium exited 3: GPU process crashed/],
    // A process the browser started can hold its connection and stderr open. It
    // outlives the subtest's timeout, so waiting for it fails the subtest.
    ["Chromium exits, a child of its keeps the connection", `const held = require("node:child_process").spawn("sleep", ["120"], { stdio: ["ignore", "ignore", "inherit", socket], detached: true }); fs.writeFileSync(process.argv[1] + ".pid", String(held.pid)); held.unref(); ${die}`, /Chromium exited 3: GPU process crashed/],
  ].map(([name, onRequest, expected]) => t.test(name, { timeout: 15_000 }, async t => {
    const dir = tempRepository({ "fake-chrome": fakeChromiumScript.replace(answer, () => `socket.once("data", () => { ${onRequest} });`) });
    const exe = path.join(dir.root, "fake-chrome");
    fs.chmodSync(exe, 0o755);
    // A hook, not finally: it also runs when the subtest times out.
    t.after(() => {
      killRecorded(`${exe}.pid`);
      dir.cleanup();
    });
    await assert.rejects(compositingStatus(exe, { platform: "darwin", timeout: 4000, extraArgs: ["--no-sandbox"] }), expected);
  })));
});

test("compositingStatus leaves no timer running", async () => {
  const timers = () => process.getActiveResourcesInfo().filter(resource => resource === "Timeout").length;
  for (const [name, onRequest, expected] of [
    ["answered"],
    ["Chromium exits", "process.exit(3);", /Chromium exited 3/],
    ["connection dropped, then Chromium exits", "socket.destroy(); setTimeout(() => process.exit(3), 20);", /Chromium exited 3/],
  ]) {
    const script = onRequest ? fakeChromiumScript.replace(answer, () => `socket.once("data", () => { ${onRequest} });`) : fakeChromiumScript;
    const dir = tempRepository({ "fake-chrome": script });
    const exe = path.join(dir.root, "fake-chrome");
    fs.chmodSync(exe, 0o755);
    try {
      const before = timers();
      const probe = compositingStatus(exe, { platform: "darwin", timeout: 5000, extraArgs: ["--no-sandbox"] });
      if (expected) await assert.rejects(probe, expected, name);
      else await probe;
      assert.equal(timers() - before, 0, name);
    } finally {
      dir.cleanup();
    }
  }
});

test("compositingStatus drops a DevTools request that is answered after Chromium exited", { timeout: 30_000 }, async () => {
  // The fake browser hands the accepted /json/version connection to a helper and
  // exits. The helper answers once the probe has rejected, unless the probe
  // closed the connection; what the probe does next arrives at `devtools`.
  let report;
  const outcome = new Promise(resolve => { report = resolve; });
  let probeDone;
  const rejected = new Promise(resolve => { probeDone = resolve; });
  const devtools = http.createServer(async (request, response) => {
    if (request.url === "/closed") report("request closed");
    else await rejected;
    response.end();
  });
  devtools.on("upgrade", (request, socket) => {
    socket.destroy();
    report("WebSocket opened");
  });
  await new Promise(resolve => { devtools.listen(0, "127.0.0.1", resolve); });
  const base = `127.0.0.1:${devtools.address().port}`;
  const body = JSON.stringify({ webSocketDebuggerUrl: `ws://${base}/devtools/browser` });
  const helper = `
const net = require("node:net");
const socket = new net.Socket({ fd: 3 });
const closed = () => fetch("http://${base}/closed").finally(() => process.exit());
socket.on("error", closed).on("end", closed).resume();
fetch("http://${base}/rejected").then(() => socket.write(${JSON.stringify(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`)}));
`;
  const jsonVersion = /res\.writeHead\(200[\s\S]*?\n {4}return;/;
  assert.match(fakeChromiumScript, jsonVersion);
  const handOver = `const helper = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { stdio: ["ignore", "ignore", "ignore", req.socket], detached: true });
    fs.writeFileSync(process.argv[1] + ".pid", String(helper.pid));
    process.exit(3);`;
  const dir = tempRepository({ "fake-chrome": fakeChromiumScript.replace(jsonVersion, () => handOver) });
  const exe = path.join(dir.root, "fake-chrome");
  fs.chmodSync(exe, 0o755);
  try {
    await assert.rejects(compositingStatus(exe, { platform: "darwin", timeout: 5000, extraArgs: ["--no-sandbox"] }), /Chromium exited 3/);
    probeDone();
    assert.equal(await outcome, "request closed");
  } finally {
    killRecorded(`${exe}.pid`);
    devtools.closeAllConnections();
    devtools.close();
    dir.cleanup();
  }
});

test("compositingStatus removes a profile that a child of the exited Chromium still writes to", async () => {
  await withProbeTmp(async tmp => {
    // Writes for 250 ms after its first file; the browser exits once that exists.
    const writer = `
const fs = require("node:fs");
const end = Date.now() + 250;
try { for (let i = 0; Date.now() < end; i += 1) fs.writeFileSync(process.argv[1] + "/crash-" + i, ""); } catch {}
`;
    const exe = path.join(tmp, "fake-chrome");
    fs.writeFileSync(exe, `#!/usr/bin/env node
const fs = require("node:fs");
const profile = process.argv.find(arg => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writer)}, profile], { stdio: "ignore", detached: true }).unref();
while (!fs.existsSync(profile + "/crash-0"));
process.exit(3);
`, { mode: 0o755 });
    await assert.rejects(compositingStatus(exe, { platform: "darwin", timeout: 5000 }), /Chromium exited 3/);
    assert.deepEqual(fs.readdirSync(tmp), ["fake-chrome"]);
  });
});

test("a profile that cannot be removed does not hide why Chromium failed, nor the --no-sandbox retry", { skip: process.getuid?.() === 0 && "root removes files from a read-only directory" }, async () => {
  await withProbeTmp(async tmp => {
    const exe = path.join(tmp, "fake-chrome");
    const lockProfile = 'fs.mkdirSync(profile + "/locked"); fs.writeFileSync(profile + "/locked/file", ""); fs.chmodSync(profile + "/locked", 0o500);';
    const sandboxed = 'if (!args.includes("--no-sandbox")) {';
    assert.ok(fakeChromiumScript.includes(sandboxed));
    fs.writeFileSync(exe, fakeChromiumScript.replace(sandboxed, () => `${sandboxed} ${lockProfile}`), { mode: 0o755 });
    await assert.rejects(compositingStatus(exe, { platform: "darwin", timeout: 5000 }), /Chromium exited .*No usable sandbox/);
    assert.equal(softwareCompositing(await compositingStatus(exe, { platform: "linux", timeout: 5000 })), true);
  });
});

test("compositingStatus starts Chromium with a mock keychain on macOS only", async () => {
  // Without these the probe's Chromium opens "Chromium Safe Storage" in the
  // login keychain, and macOS asks for the password in the middle of a gate.
  const keychain = ["--use-mock-keychain", "--password-store=basic"];
  const dir = tempRepository({ "fake-chrome": fakeChromiumScript });
  const exe = path.join(dir.root, "fake-chrome");
  fs.chmodSync(exe, 0o755);
  try {
    for (const [platform, expected] of [["darwin", keychain], ["linux", []]]) {
      await compositingStatus(exe, { platform, timeout: 5000, extraArgs: ["--no-sandbox"] });
      const args = JSON.parse(fs.readFileSync(`${exe}.args`, "utf8"));
      assert.deepEqual(args.filter(arg => keychain.includes(arg)), expected, platform);
    }
  } finally {
    dir.cleanup();
  }
});

test("compositingStatus rejects and removes its profile when Chromium cannot be started", async () => {
  await withProbeTmp(async tmp => {
    const notExecutable = path.join(tmp, "not-executable");
    fs.writeFileSync(notExecutable, "#!/bin/sh\n", { mode: 0o644 });
    for (const [executable, code] of [
      [path.join(tmp, "missing"), "ENOENT"],
      [notExecutable, "EACCES"],
      // spawn() throws this one instead of emitting "error".
      [path.join(notExecutable, "chrome"), "ENOTDIR"],
    ]) {
      await assert.rejects(compositingStatus(executable, { timeout: 1000 }), error => {
        assert.match(error.message, new RegExp(`^Chromium did not start: .*${code}`));
        assert.equal(error.cause?.code, code);
        return true;
      });
      assert.deepEqual(fs.readdirSync(tmp), ["not-executable"], `${code} left a profile behind`);
    }
  });
});

test("chromiumHeadlessShellFor resolves the matching revision's headless shell on macOS and Linux, or undefined when absent", () => {
  const legacyLinuxShell = "chromium_headless_shell-1200/chrome-linux/headless_shell";
  const otherRevisionShell = "chromium_headless_shell-9999/chrome-headless-shell-mac-arm64/chrome-headless-shell";
  const mac = browsersDirectory([macChromium, macShell, otherRevisionShell]);
  const linux = browsersDirectory([linuxChromium, linuxShell]);
  const legacy = browsersDirectory(["chromium-1200/chrome-linux/chrome", legacyLinuxShell]);
  const noShell = browsersDirectory([macChromium, otherRevisionShell]);
  try {
    assert.equal(
      chromiumHeadlessShellFor(path.join(mac.root, macChromium)),
      path.join(mac.root, macShell),
    );
    assert.equal(
      chromiumHeadlessShellFor(path.join(linux.root, linuxChromium)),
      path.join(linux.root, linuxShell),
    );
    assert.equal(
      chromiumHeadlessShellFor(path.join(legacy.root, "chromium-1200/chrome-linux/chrome")),
      path.join(legacy.root, legacyLinuxShell),
    );
    assert.equal(
      chromiumHeadlessShellFor(path.join(noShell.root, macChromium)),
      undefined,
      "ignores a headless shell from a different revision",
    );
    assert.equal(chromiumHeadlessShellFor("/usr/local/bin/chromium"), undefined);
    assert.equal(chromiumHeadlessShellFor(undefined), undefined);
  } finally {
    mac.cleanup();
    linux.cleanup();
    legacy.cleanup();
    noShell.cleanup();
  }
});
