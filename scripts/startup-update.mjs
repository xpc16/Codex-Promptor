// Fetch after readiness, fast-forward on the next launch. Never replace
// scripts, dependencies or assets underneath a running server.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function git(root, ...args) {
  // Only local operations before startup, even in a partial clone. Bound
  // read-only probes, but never interrupt Git while it writes the checkout.
  const result = spawnSync("git", args, {
    cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    timeout: args[0] === "merge" ? 0 : 2_000,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

const pending = "refs/promptor/downloaded-main";

function tracksMain(root) {
  return git(root, "rev-parse", "--abbrev-ref", "HEAD", "@{upstream}")?.replaceAll("\r", "") === "main\norigin/main";
}

function fetchMain(root, timeoutMs) {
  return new Promise(resolve => {
    const windows = process.platform === "win32";
    const child = spawn("git", ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance",
      "--no-write-fetch-head", "origin", `+refs/heads/main:${pending}`], {
      cwd: root, windowsHide: true, detached: !windows, stdio: "ignore",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never",
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes" },
    });
    const timer = setTimeout(() => {
      // Include git-remote-https / ssh. They must not finish a timed-out
      // fetch after the launcher has continued with the local version.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        if (windows) {
          spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 1000 });
          child.kill();
        } else {
          try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        }
      }
      child.unref();
      resolve("timeout");
    }, timeoutMs);
    child.once("error", () => { clearTimeout(timer); resolve("failed"); });
    child.once("exit", code => { clearTimeout(timer); resolve(code === 0 ? "ok" : "failed"); });
  });
}

export async function fetchAfterStart(root, timeoutMs = 10_000) {
  if (!existsSync(path.join(root, ".git"))) return;
  if (!tracksMain(root)) return console.warn("Update check skipped: Git unavailable or not on main tracking origin/main.");
  console.log("Checking origin/main for updates...");
  const result = await fetchMain(root, timeoutMs);
  if (result === "timeout") return console.warn(`Update check timed out after ${timeoutMs / 1000}s. Codex Promptor is still running.`);
  if (result !== "ok") return console.warn("Could not fetch origin/main. Codex Promptor is still running.");
  const next = git(root, "rev-parse", "--verify", pending);
  if (!next || next === git(root, "rev-parse", "HEAD")) return;
  if (git(root, "merge-base", "--is-ancestor", "HEAD", next) === null) {
    return console.warn("Local main is ahead or has diverged. No automatic merge will be attempted.");
  }
  console.log(`Update downloaded (${next.slice(0, 7)}). It will be applied on the next clean start.`);
}

// The Unix launcher can exit as soon as the URL is printed. A short-lived
// helper owns the deadline and Git processes, never the serving event loop.
export function checkInBackground(root) {
  if (!existsSync(path.join(root, ".git"))) return;
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: root, detached: true, windowsHide: true, stdio: ["ignore", "inherit", "inherit"],
  });
  worker.on("error", () => console.warn("Could not start the update check."));
  worker.unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await fetchAfterStart(process.cwd()).catch(() => console.warn("Update check failed. Codex Promptor is still running."));
}

export function applyDownloadedUpdate(root) {
  const skip = reason => {
    console.warn(`Update skipped: ${reason}. Starting the local version.`);
    return false;
  };
  if (!existsSync(path.join(root, ".git"))) return false; // ZIP or source export
  const next = git(root, "rev-parse", "--verify", pending);
  if (!next) return false;
  const head = git(root, "rev-parse", "HEAD");
  if (!head || head === next || !tracksMain(root) || next !== git(root, "rev-parse", "origin/main")) return false;
  if (git(root, "merge-base", "--is-ancestor", head, next) === null) return skip("local main is ahead or has diverged");
  if (git(root, "status", "--porcelain", "--untracked-files=no") !== "") return skip("local changes or unreadable working tree");
  if (git(root, "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", next) === null) {
    return skip("fast-forward failed; check git status");
  }
  console.log(`Updated Codex Promptor: ${head.slice(0, 7)} -> ${next.slice(0, 7)}`);
  return true;
}
