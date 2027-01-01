// Chromium with software compositing for the local release gate.
//
// The Linux CI runner has no GPU: its Chromium composites in software (Sid-Kit
// starts agent-browser's with --disable-gpu there). On this Mac headless
// Chromium composites on the GPU (Metal) unless told otherwise, and two Sid-Kit
// defects (ScrollArea edge fades, a rounded scroll clip) broke only under
// software compositing: a Mac run passed them, CI caught them.
//
// The gate cannot edit every launch site in every repository (Playwright's
// launch, agent-browser behind a wrapper of the repository's own, checks that
// launch a browser themselves). Every one of them starts the Chromium that
// Playwright installed, found through PLAYWRIGHT_BROWSERS_PATH. So the gate
// points that variable at a mirror of the real browsers directory, where each
// Chromium executable is a wrapper that logs the launch and starts the real
// browser with SOFTWARE_SWITCHES first; everything else in the mirror links to
// the real files. The gate then asks the wrapped Chromium itself (DevTools
// SystemInfo.getInfo) whether it composites in software, and counts the
// launches the checks made through the wrappers.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SOFTWARE_SWITCHES = ["--disable-gpu"];

/**
 * Switches that keep Chromium out of the macOS login keychain ("Chromium Safe
 * Storage"), which otherwise asks for the password. Playwright passes them
 * itself; a Chromium started any other way needs them.
 */
export function keychainSwitches(platform = process.platform) {
  return platform === "darwin" ? ["--use-mock-keychain", "--password-store=basic"] : [];
}

/** The directory Playwright installs browsers into. */
export function defaultBrowsersPath(env = process.env, { platform = process.platform, home = os.homedir() } = {}) {
  if (env.PLAYWRIGHT_BROWSERS_PATH) return env.PLAYWRIGHT_BROWSERS_PATH;
  if (platform === "darwin") return path.join(home, "Library/Caches/ms-playwright");
  if (platform === "win32") return path.join(env.LOCALAPPDATA ?? path.join(home, "AppData/Local"), "ms-playwright");
  return path.join(env.XDG_CACHE_HOME ?? path.join(home, ".cache"), "ms-playwright");
}

const isFile = file => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};
const children = dir => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * The Chromium executables Playwright starts, relative to `browsersDir`:
 * chromium-<rev>/<platform>/<App>.app/Contents/MacOS/<App> on macOS,
 * chromium-<rev>/<platform>/chrome on Linux, and each headless shell. Helper
 * apps inside the framework are left alone: the real browser starts them from
 * its own location.
 */
export function chromiumExecutables(browsersDir) {
  const found = [];
  for (const browser of children(browsersDir).filter(name => name.startsWith("chromium"))) {
    for (const platform of children(path.join(browsersDir, browser))) {
      const platformDir = path.join(browsersDir, browser, platform);
      for (const name of ["chrome", "chrome-headless-shell", "headless_shell"]) {
        if (isFile(path.join(platformDir, name))) found.push(path.join(browser, platform, name));
      }
      for (const app of children(platformDir).filter(name => name.endsWith(".app"))) {
        for (const name of children(path.join(platformDir, app, "Contents/MacOS"))) {
          if (isFile(path.join(platformDir, app, "Contents/MacOS", name))) found.push(path.join(browser, platform, app, "Contents/MacOS", name));
        }
      }
    }
  }
  return found;
}

const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

/** A wrapper that logs the launch and starts `executable` with `switches` before the caller's arguments. */
export function wrapperScript({ executable, switches, log }) {
  return [
    "#!/bin/sh",
    "# package-kit release-gate: Chromium with software compositing, as on the Linux CI runner.",
    `printf '%s\\n' "$$" >> ${shellQuote(log)}`,
    `exec ${shellQuote(executable)} ${switches.map(shellQuote).join(" ")} "$@"`,
    "",
  ].join("\n");
}

/**
 * Mirrors `realDir` at `mirrorDir`: each Chromium executable becomes a wrapper
 * (wrapperScript), every other entry a symbolic link to the real one. Returns
 * [{ real, wrapper }].
 */
export function shadowBrowsers(realDir, mirrorDir, { switches = SOFTWARE_SWITCHES, log }) {
  const executables = chromiumExecutables(realDir);
  const prefixes = new Set(executables.flatMap(relative => {
    const parts = relative.split(path.sep);
    return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join(path.sep));
  }));
  const wrapped = [];
  const mirror = relative => {
    fs.mkdirSync(path.join(mirrorDir, relative), { recursive: true });
    for (const name of children(path.join(realDir, relative))) {
      const child = path.join(relative, name);
      const real = path.join(realDir, child);
      const target = path.join(mirrorDir, child);
      if (prefixes.has(child)) mirror(child);
      else if (executables.includes(child)) {
        fs.writeFileSync(target, wrapperScript({ executable: real, switches, log }), { mode: 0o755 });
        wrapped.push({ real, wrapper: target });
      } else fs.symlinkSync(real, target);
    }
  };
  mirror("");
  return wrapped;
}

/** Whether Chromium's gpu.featureStatus says it composites in software. */
export function softwareCompositing(featureStatus) {
  return typeof featureStatus?.gpu_compositing === "string" && featureStatus.gpu_compositing.startsWith("disabled");
}

/**
 * The Chromium a checkout's Playwright starts (`chromium.executablePath()`),
 * under `env`; undefined when the checkout has no Playwright.
 */
export function playwrightChromium(cwd, env = process.env) {
  const script = `const req = require("node:module").createRequire(require("node:path").join(process.cwd(), "package.json"));
let pw;
for (const name of ["playwright", "playwright-core"]) { try { pw = req(name); break; } catch {} }
if (pw) console.log(pw.chromium.executablePath());`;
  const result = spawnSync(process.execPath, ["-e", script], { cwd, env, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`reading Playwright's Chromium path failed: ${result.stderr.trim()}`);
  return result.stdout.trim() || undefined;
}

/**
 * Given a Playwright full-Chromium executable path
 * (`<browsersDir>/chromium-<rev>/...`), resolves the matching sibling
 * `chromium_headless_shell-<rev>` executable (`chrome-headless-shell` or
 * `headless_shell`) if installed; otherwise returns undefined.
 */
export function chromiumHeadlessShellFor(chromiumExecutable) {
  if (!chromiumExecutable) return undefined;
  let dir = path.dirname(chromiumExecutable);
  let browsersDir;
  let revision;
  while (true) {
    const base = path.basename(dir);
    const match = /^chromium-(.+)$/.exec(base);
    if (match) {
      browsersDir = path.dirname(dir);
      revision = match[1];
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  const shellRoot = path.join(browsersDir, `chromium_headless_shell-${revision}`);
  for (const platform of children(shellRoot).sort()) {
    const platformDir = path.join(shellRoot, platform);
    for (const name of ["chrome-headless-shell", "headless_shell"]) {
      const candidate = path.join(platformDir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

const LINUX_SANDBOX_ERROR = /No usable sandbox|SUID sandbox helper|unprivileged user namespaces/i;

function shortTmpDir(platform = process.platform) {
  const dir = os.tmpdir();
  if (platform !== "win32" && dir.length > 40 && fs.existsSync("/tmp")) return "/tmp";
  return dir;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Waits for `promise`, but at most `ms`. The timer holds the event loop while
 * it waits, so Node cannot exit before the caller cleans up, and not after.
 */
function waitAtMost(promise, ms) {
  let timer;
  const expired = new Promise(resolve => { timer = setTimeout(resolve, ms); });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

async function probeCompositing(executable, { timeout = 30_000, platform = process.platform, extraArgs = [] } = {}) {
  const baseTmp = shortTmpDir(platform);
  const profile = fs.mkdtempSync(path.join(baseTmp, "package-kit-chromium-"));
  const spawnEnv = baseTmp !== os.tmpdir() ? { ...process.env, TMPDIR: baseTmp } : process.env;
  const args = [
    ...extraArgs,
    ...keychainSwitches(platform),
    "--headless",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "about:blank",
  ];
  let stderr = "";
  const deadline = Date.now() + timeout;
  let child;
  let exited;
  let settled;
  let startError;
  let socket;
  let timer;
  let failed = false;
  const request = new AbortController();
  try {
    // A browser that cannot start reports it as an "error" event (ENOENT,
    // EACCES) or as a throw (ENOTDIR), depending on the code.
    try {
      child = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"], env: spawnEnv });
    } catch (error) {
      throw new Error(`Chromium did not start: ${error.message}`, { cause: error });
    }
    const closed = new Promise(resolve => { child.on("close", resolve); });
    exited = new Promise(resolve => {
      child.on("exit", resolve);
      child.on("error", error => {
        if (child.pid !== undefined) return;
        startError = error;
        resolve();
      });
    });
    // The rest of stderr arrives by "close", which a surviving child of the
    // browser can hold back: wait for it, but not for long.
    settled = exited.then(() => waitAtMost(closed, 1000));
    const hasExited = () => child.exitCode !== null || child.signalCode !== null;
    const exitError = async () => {
      await settled;
      return new Error(`Chromium exited ${child.exitCode ?? child.signalCode}: ${stderr.trim()}`);
    };
    // No pipe when the process is out of file descriptors (EMFILE).
    child.stderr?.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
    let port;
    while (!port) {
      if (startError) throw new Error(`Chromium did not start: ${startError.message}`, { cause: startError });
      if (hasExited()) throw await exitError();
      if (Date.now() > deadline) throw new Error(`Chromium did not open DevTools within ${timeout / 1000}s: ${stderr.trim()}`);
      const file = path.join(profile, "DevToolsActivePort");
      if (fs.existsSync(file)) port = fs.readFileSync(file, "utf8").split("\n")[0].trim();
      if (!port) await sleep(100);
    }
    const query = async () => {
      const version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: request.signal })).json();
      // The probe can end while this waits; nothing would close the socket then.
      request.signal.throwIfAborted();
      socket = new WebSocket(version.webSocketDebuggerUrl);
      return await new Promise((resolve, reject) => {
        socket.addEventListener("open", () => socket.send(JSON.stringify({ id: 1, method: "SystemInfo.getInfo" })));
        socket.addEventListener("message", event => {
          const message = JSON.parse(event.data);
          if (message.id === 1) message.error ? reject(new Error(message.error.message)) : resolve(message.result);
        });
        // A dropped connection fires "error" first, a clean close only "close".
        const lost = () => reject(new Error("DevTools connection closed before SystemInfo.getInfo answered"));
        socket.addEventListener("error", lost);
        socket.addEventListener("close", lost);
      });
    };
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("SystemInfo.getInfo timed out")), Math.max(1000, deadline - Date.now()));
    });
    try {
      const info = await Promise.race([query(), timedOut, exited.then(async () => { throw await exitError(); })]);
      return info.gpu.featureStatus;
    } catch (error) {
      // A dying browser drops its connection just before its exit is seen; the
      // exit and its stderr say more (and decide the --no-sandbox retry).
      if (!hasExited()) await waitAtMost(exited, 500);
      throw hasExited() ? await exitError() : error;
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    request.abort();
    clearTimeout(timer);
    socket?.close();
    if (child) {
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await settled;
      clearTimeout(killer);
      child.stderr?.destroy();
    }
    // A surviving child of the browser can still write here. Not rmSync: on
    // Node 26 it gives up at once, without waiting retryDelay (50 ms).
    try {
      await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      // The probe's own error says more, and decides the --no-sandbox retry.
      if (!failed) throw error;
    }
  }
}

/**
 * Starts `executable` headless and returns DevTools' SystemInfo.getInfo
 * gpu.featureStatus: what this Chromium actually composites with.
 * On Linux hosts where AppArmor blocks unprivileged user namespaces,
 * retries once with `--no-sandbox`.
 */
export async function compositingStatus(executable, options = {}) {
  const { platform = process.platform, extraArgs = [] } = options;
  try {
    return await probeCompositing(executable, options);
  } catch (error) {
    if (platform === "linux" && !extraArgs.includes("--no-sandbox") && LINUX_SANDBOX_ERROR.test(error.message)) {
      return await probeCompositing(executable, { ...options, extraArgs: [...extraArgs, "--no-sandbox"] });
    }
    throw error;
  }
}
