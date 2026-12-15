// One Node-only entry point: dependencies and dist may not exist yet.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyDownloadedUpdate, fetchAfterStart } from "./scripts/startup-update.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(root, "dist/server/main.js");
const client = path.join(root, "dist/client/index.html");
const windows = process.platform === "win32";
const pidFile = "logs/promptor.pid";
const log = "logs/promptor.log";
const usage = "Usage: node start.mjs [start|fg" + (windows ? "" : "|stop|restart") + "] [--force | --no-build] [--no-update]";

function parseArgs(args) {
  let action, build;
  const shortcut = args.includes("--shortcut");
  for (const arg of args) {
    if (arg === "--shortcut" || arg === "--no-update") continue;
    if (!action && ["start", "fg", "stop", "restart"].includes(arg)) action = arg;
    else if (!build && ["--force", "-force"].includes(arg.toLowerCase())) build = "force";
    else if (!build && ["--no-build", "-nobuild"].includes(arg.toLowerCase())) build = "skip";
    else throw new Error(usage);
  }
  if (action === "stop" && build) throw new Error(usage);
  if (windows && (action === "stop" || action === "restart")) {
    throw new Error("On Windows press Ctrl+C in the running terminal to stop, then run node start.mjs to restart.");
  }
  return { action: action ?? "start", build, shortcut, update: build !== "skip" && !args.includes("--no-update") };
}

function newerThan(file, time) {
  const info = statSync(file, { throwIfNoEntry: false });
  if (!info) return false;
  if (info.mtimeMs > time) return true;
  return info.isDirectory() && readdirSync(file, { withFileTypes: true })
    .some(item => !item.isSymbolicLink() && newerThan(path.join(file, item.name), time));
}

async function prepare(build) {
  const { ensureDependencies, runNpm } = await import("./scripts/ensure-dependencies.mjs");
  await ensureDependencies(root);
  const outputs = [entry, client].map(file => statSync(file, { throwIfNoEntry: false }));
  const complete = outputs.every(file => file?.isFile());
  if (build === "skip") {
    if (!complete) throw new Error("Missing build output. Run node start.mjs without --no-build first.");
    return;
  }
  const built = complete ? Math.min(...outputs.map(file => file.mtimeMs)) : 0;
  if (!complete || build === "force" || ["src", "config", "public", "index.html", "package.json", "package-lock.json"].some(file => newerThan(file, built))) {
    console.log(build === "force" ? "Rebuilding (forced)..." : "Building Codex Promptor...");
    await runNpm(root, ["run", "build"]);
  } else console.log("Build output is current; skipping rebuild.");
}

function exportSessionsOnce() {
  const script = path.join(root, "scripts/export-agent-sessions.ps1");
  if (!windows || !existsSync(script) || ["codex", "claude_code"].some(name => existsSync(`docs/${name}_sessions_exports.md`))) return;
  const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], {
    detached: true, stdio: "ignore", windowsHide: true,
  });
  child.on("error", error => console.warn("Session export skipped:", error.message));
  child.unref();
}

// Preserve the old macOS/Linux pid file, but never signal a recycled PID or
// another checkout. The detached server receives this exact absolute entry.
function backgroundPid() {
  if (windows || !existsSync(pidFile)) return null;
  const value = readFileSync(pidFile, "utf8").trim();
  if (!/^[1-9]\d{0,9}$/.test(value) || Number(value) < 2 || Number(value) > 0x7fffffff) return null;
  const ps = spawnSync("ps", ["-ww", "-p", value, "-o", "command="], { encoding: "utf8" });
  if (ps.error) throw ps.error;
  const command = ps.stdout.trim();
  const suffix = " " + entry;
  if (!command.endsWith(suffix) || !/^(node|nodejs)$/.test(path.basename(command.slice(0, -suffix.length)))) return null;
  return Number(value);
}

async function stop(pid) {
  if (pid) {
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 40 && backgroundPid() === pid; i++) await delay(250);
    if (backgroundPid() === pid) throw new Error(`Codex Promptor (pid ${pid}) is still shutting down.`);
  }
  rmSync(pidFile, { force: true });
  console.log(pid ? "Codex Promptor stopped." : "Codex Promptor is not running.");
}

function readyUrl() {
  return readFileSync(log, "utf8").match(/^Codex Promptor ready: (http:\/\/127\.0\.0\.1:\d+\/)$/m)?.[1];
}

async function startBackground(shortcut, openPage) {
  mkdirSync("logs", { recursive: true });
  if (existsSync(log)) renameSync(log, "logs/promptor.previous.log");
  const fd = openSync(log, "w");
  let child;
  try {
    child = spawn(process.execPath, [entry], { detached: true, stdio: ["ignore", fd, fd] });
    await once(child, "spawn");
  } finally { closeSync(fd); }
  child.unref();
  writeFileSync(pidFile, `${child.pid}\n`);
  for (let i = 0; i < 60; i++) {
    await delay(500);
    if (child.exitCode !== null || child.signalCode !== null) {
      rmSync(pidFile, { force: true });
      throw new Error("Codex Promptor did not start:\n" + readFileSync(log, "utf8").split("\n").slice(-20).join("\n"));
    }
    const url = readyUrl();
    if (url) {
      console.log(`Codex Promptor ready: ${url}\nBackground pid ${child.pid}. Log: ${log}. Stop: node start.mjs stop`);
      if (shortcut) openPage(url);
      return true;
    }
  }
  console.log(`Codex Promptor is still starting (pid ${child.pid}); see ${log}.`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) return console.log(usage);
  const { action, build, shortcut, update } = parseArgs(args);
  process.chdir(root);
  process.env.CODEX_PROMPTOR_ROOT = root;
  // Finder, Explorer and non-login shells may not inherit a Node manager's PATH.
  const extra = windows ? [] : [path.join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  process.env.PATH = [path.dirname(process.execPath), process.env.PATH, ...extra].filter(Boolean).join(path.delimiter);

  const pid = backgroundPid();
  if (action === "stop" || (action === "restart" && pid)) {
    await stop(pid);
    if (action === "stop") return;
  } else if (pid) {
    if (action === "fg") throw new Error(`Already running (pid ${pid}); run node start.mjs stop first.`);
    const { ensureShortcut, openPage } = await import("./scripts/launcher-shortcut.mjs");
    ensureShortcut(root);
    console.log(`Codex Promptor is already running (pid ${pid}).`);
    if (shortcut && existsSync(log)) openPage(readyUrl());
    return;
  }
  // A foreground server has no background pid file. Do not update or
  // reinstall dependencies under it if someone launches a second time.
  if (Number(process.env.PORT ?? 4317) > 0) {
    const url = `http://127.0.0.1:${Number(process.env.PORT ?? 4317)}/`;
    const page = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1500) })
      .then(response => response.ok ? response.text() : "").catch(() => "");
    if (page.includes("<title>Codex Promptor</title>")) {
      const { ensureShortcut, openPage } = await import("./scripts/launcher-shortcut.mjs");
      ensureShortcut(root);
      console.log(`Codex Promptor is already running: ${url}`);
      if (shortcut || (windows && process.env.CODEX_PROMPTOR_OPEN !== "0")) openPage(url);
      return;
    }
  }
  // Load the updated entry and its helpers in this process, exactly once.
  // A foreground server must keep receiving Ctrl+C directly.
  if (update && !new URL(import.meta.url).search && applyDownloadedUpdate(root)) {
    return import("./start.mjs?updated");
  }
  if (!windows && !process.env.PATH.split(":").some(dir => existsSync(path.join(dir, "pwsh")))) {
    console.warn("PowerShell 7 (pwsh) was not found. Install it before opening a terminal.");
  }
  await prepare(build);
  const { ensureShortcut, openPage } = await import("./scripts/launcher-shortcut.mjs");
  ensureShortcut(root);
  exportSessionsOnce();
  if (!windows && action !== "fg") {
    if (!await startBackground(shortcut, openPage)) return;
  } else {
    // Import resolves after app.listen; Ctrl+C goes straight to the server.
    await import(pathToFileURL(entry).href);
  }
  if (update) await fetchAfterStart(root);
}

try { await main(); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
