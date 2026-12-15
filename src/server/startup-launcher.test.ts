import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = process.cwd();
let temp: string;
let origin: string;
let checkout: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
  cwd, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trim();

beforeEach(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "promptor launcher "));
  origin = path.join(temp, "origin");
  checkout = path.join(temp, "working copy");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(temp, { recursive: true, force: true });
});

async function commit(cwd: string, message: string) {
  git(cwd, "add", ".");
  git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", message);
}

async function fixture() {
  await mkdir(path.join(origin, "scripts"), { recursive: true });
  await mkdir(path.join(origin, "dist/server"), { recursive: true });
  await mkdir(path.join(origin, "dist/client"), { recursive: true });
  for (const file of ["start.mjs", "scripts/startup-update.mjs", "scripts/launcher-shortcut.mjs"]) {
    await cp(path.join(source, file), path.join(origin, file));
  }
  await writeFile(path.join(origin, "scripts/ensure-dependencies.mjs"),
    'export async function ensureDependencies() {} export function runNpm() { throw Error("unexpected build"); }');
  await writeFile(path.join(origin, "dist/client/index.html"), "fixture");
  await writeFile(path.join(origin, "dist/server/main.js"), 'console.log("ready v1");');
  await writeFile(path.join(origin, ".gitignore"), "Codex Promptor.*\n");
  git(origin, "init", "-b", "main");
  await commit(origin, "v1");
  git(temp, "clone", "--quiet", origin, checkout);
  // Avoid touching platform GUI services. Actual shortcuts are tested separately.
  for (const ext of ["lnk", "command", "desktop"]) await writeFile(path.join(checkout, "Codex Promptor." + ext), "existing");
  await writeFile(path.join(origin, "dist/server/main.js"), 'console.log("ready v2");');
  await writeFile(path.join(origin, "start.mjs"), 'console.log("new launcher");\n' + await readFile(path.join(origin, "start.mjs"), "utf8"));
  await commit(origin, "v2");
}

function launch(...args: string[]) {
  return execFileSync(process.execPath, [path.join(checkout, "start.mjs"), "fg", ...args], {
    cwd: temp, windowsHide: true, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: "0", CODEX_PROMPTOR_OPEN: "0" },
  });
}

describe("cross-platform startup", () => {
  it("treats missing Git as an optional update failure", async () => {
    await fixture();
    const updater = await import(pathToFileURL(path.join(source, "scripts/startup-update.mjs")).href);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("PATH", temp);
    expect(updater.applyDownloadedUpdate(checkout)).toBe(false);
    await updater.fetchAfterStart(checkout);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Git unavailable"));
  }, 15_000);

  it("fails closed for missing build output, a failed forced build and conflicting options", async () => {
    await fixture();
    expect(() => launch("--force", "--no-build")).toThrow(/Usage: node start.mjs/);
    expect(() => launch("-Force", "--no-update")).toThrow(/unexpected build/);
    await rm(path.join(checkout, "dist/client/index.html"));
    expect(() => launch("--no-build")).toThrow(/Missing build output/);
    expect(() => launch("--no-update")).toThrow(/unexpected build/);
  }, 15_000);

  it("fetches after readiness and applies a fast-forward (including the launcher) only on the next start", async () => {
    await fixture();
    const first = git(checkout, "rev-parse", "HEAD");
    const output = launch();
    expect(output).toMatch(/ready v1[\s\S]*Checking origin\/main[\s\S]*Update downloaded/);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(first);
    expect(launch("--no-update")).not.toMatch(/new launcher|Checking origin|ready v2/);
    expect(launch("-NoBuild")).toContain("ready v1");
    expect(launch()).toMatch(/new launcher[\s\S]*ready v2/);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "HEAD"));
    expect(git(checkout, "status", "--porcelain")).toBe("");
  }, 30_000);

  it("leaves uncommitted work and diverging commits untouched", async () => {
    await fixture();
    launch();
    const entry = path.join(checkout, "dist/server/main.js");
    await writeFile(entry, 'console.log("local work");');
    expect(launch()).toContain("local work");
    await commit(checkout, "local work");
    const local = git(checkout, "rev-parse", "HEAD");
    expect(launch()).toContain("local work");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(local);
  }, 30_000);

  it("gives up on an unresponsive remote once, without changing the checkout", async () => {
    await fixture();
    const { fetchAfterStart } = await import(pathToFileURL(path.join(source, "scripts/startup-update.mjs")).href);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stalled = createServer(() => { /* deliberate no response */ });
    await new Promise<void>(resolve => stalled.listen(0, "127.0.0.1", resolve));
    try {
      const addr = stalled.address();
      if (!addr || typeof addr === "string") throw Error("Missing test port");
      git(checkout, "remote", "set-url", "origin", `http://127.0.0.1:${addr.port}/repo.git`);
      git(checkout, "config", "http.proxy", "");
      const initial = git(checkout, "rev-parse", "HEAD");
      await fetchAfterStart(checkout, 500);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("timed out"));
      expect(git(checkout, "rev-parse", "HEAD")).toBe(initial);
    } finally {
      stalled.closeAllConnections();
      stalled.close();
    }
  }, 15_000);

  it.skipIf(process.platform === "win32")("keeps the matching Homebrew formula across Node upgrades", async () => {
    const { ensureShortcut } = await import(pathToFileURL(path.join(source, "scripts/launcher-shortcut.mjs")).href);
    const root = await realpath(temp);
    const keg = path.join(root, "Cellar/node@22/22.1.0");
    const executable = path.join(keg, "bin/node");
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(executable, "");
    await mkdir(path.join(root, "opt"));
    await symlink(keg, path.join(root, "opt/node@22"));
    ensureShortcut(root, "darwin", executable);
    const body = await readFile(path.join(root, "Codex Promptor.command"), "utf8");
    expect(body).toContain(path.join(root, "opt/node@22/bin/node"));
    expect(body).not.toContain("/Cellar/");
    const other = path.join(root, "Cellar/node@22/22.0.0/bin/node");
    ensureShortcut(keg, "darwin", other);
    expect(await readFile(path.join(keg, "Codex Promptor.command"), "utf8")).toContain(other);
  });

  it.each([["darwin", "command"], ["linux", "desktop"]])("creates a portable %s shortcut only once", async (platform, extension) => {
    const { ensureShortcut } = await import(pathToFileURL(path.join(source, "scripts/launcher-shortcut.mjs")).href);
    const root = path.join(temp, "folder with ' & 100%");
    await mkdir(root);
    ensureShortcut(root, platform, "/opt/node bin/node");
    const link = path.join(root, "Codex Promptor." + extension);
    const body = await readFile(link, "utf8");
    expect(body).toContain("/opt/node bin/node");
    expect(body).toContain("start.mjs");
    expect(body).toContain("--shortcut");
    expect(body).toContain(platform === "darwin" ? "'\\''" : "100%%");
    await writeFile(link, "keep my shortcut");
    ensureShortcut(root, platform, "/other/node");
    expect(await readFile(link, "utf8")).toBe("keep my shortcut");
  });
});
