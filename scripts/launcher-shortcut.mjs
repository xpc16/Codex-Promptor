import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

// Finder runs .command with a shell, whereas a desktop entry has its own
// quoting rules (including % field codes and a second layer of backslashes).
const shellArg = value => "'" + value.replaceAll("'", "'\\''") + "'";
const desktopArg = value => '"' + value.replaceAll("%", "%%")
  .replace(/["`$\\]/g, "\\$&").replaceAll("\\", "\\\\") + '"';

// process.execPath resolves Homebrew symlinks into a versioned Cellar.
// Keep the same formula (including node@22), but survive patch upgrades.
function macNode(executable) {
  const match = /^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/.exec(executable);
  if (match) {
    const stable = path.join(match[1], "opt", match[2], "bin", "node");
    try { if (realpathSync(stable) === executable) return stable; }
    catch { /* No matching opt link; keep the known executable. */ }
  }
  return executable;
}

function windowsLink(file, executable, script) {
  // Pass paths as data, never as interpolated PowerShell source.
  const command = `
    $ErrorActionPreference = 'Stop'
    if (Test-Path -LiteralPath $env:PROMPTOR_LINK_FILE) { exit 0 }
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($env:PROMPTOR_LINK_FILE)
    $link.TargetPath = $env:PROMPTOR_LINK_EXE
    $link.Arguments = '"' + $env:PROMPTOR_LINK_SCRIPT + '" --shortcut'
    $link.WorkingDirectory = Split-Path -LiteralPath $env:PROMPTOR_LINK_SCRIPT
    $link.Description = 'Codex Promptor'
    $link.Save()
  `;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    env: { ...process.env, PROMPTOR_LINK_FILE: file, PROMPTOR_LINK_EXE: executable, PROMPTOR_LINK_SCRIPT: script },
    windowsHide: true, timeout: 10_000, stdio: ["ignore", "ignore", "pipe"],
  });
}

export function ensureShortcut(root, platform = process.platform, executable = process.execPath) {
  const ext = platform === "win32" ? "lnk" : platform === "darwin" ? "command" : "desktop";
  const file = path.join(root, "Codex Promptor." + ext);
  if (existsSync(file)) return;
  const script = path.join(root, "start.mjs");
  try {
    if (platform === "win32") windowsLink(file, executable, script);
    else {
      const contents = platform === "darwin"
        ? `#!/bin/sh\nexec ${shellArg(macNode(executable))} ${shellArg(script)} --shortcut\n`
        : `[Desktop Entry]\nType=Application\nName=Codex Promptor\nExec=${desktopArg(executable)} ${desktopArg(script)} --shortcut\nTerminal=true\n`;
      writeFileSync(file, contents, { flag: "wx", mode: 0o755 });
    }
    console.log(`Shortcut created: ${file}`);
  } catch (error) {
    if (error.code !== "EEXIST") console.warn("Could not create the launcher shortcut:", error.message);
  }
}

export function openPage(url) {
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) return;
  const windows = process.platform === "win32";
  const command = windows ? "cmd.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(command, windows ? ["/d", "/c", "start", "", url] : [url], {
    detached: true, windowsHide: true, stdio: "ignore",
  });
  child.on("error", () => console.warn(`Open ${url} in your browser.`));
  child.unref();
}
