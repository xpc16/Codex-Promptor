import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  terminateProcessTree: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("node-pty", () => ({ spawn: mocks.spawn }));
vi.mock("./codex.js", () => ({ terminateProcessTree: mocks.terminateProcessTree }));

import { PtyManager } from "./pty.js";

function fakePty() {
  let exitHandler: ((event: { exitCode: number }) => void) | null = null;
  let dataHandler: ((data: string) => void) | null = null;
  const process = {
    pid: 12345,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: vi.fn((handler: (data: string) => void) => { dataHandler = handler; }),
    onExit: vi.fn((handler: (event: { exitCode: number }) => void) => { exitHandler = handler; }),
  };
  return { process, data: (value: string) => dataHandler?.(value), exit: (exitCode = 0) => exitHandler?.({ exitCode }) };
}

describe("PtyManager terminal sizing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.spawn.mockReset();
  });

  it("writes one draft space after Codex is ready and resets that guard for a new PTY", async () => {
    const first = fakePty();
    const second = fakePty();
    mocks.spawn.mockReturnValueOnce(first.process).mockReturnValueOnce(second.process);
    const manager = new PtyManager();

    expect(manager.primeCodexInput("tab-prime")).toBe(false);
    await manager.start("tab-prime", "C:\\work", "ws://127.0.0.1:4500", { mode: "new" });
    vi.advanceTimersByTime(180);
    // Windows types the startup command; Unix passes it as pwsh -Command.
    const startupWrites = process.platform === "win32" ? 1 : 0;
    expect(first.process.write).toHaveBeenCalledTimes(startupWrites);
    expect(manager.primeCodexInput("tab-prime")).toBe(true);
    expect(manager.primeCodexInput("tab-prime")).toBe(false);
    expect(first.process.write).toHaveBeenCalledTimes(startupWrites + 1);
    expect(first.process.write).toHaveBeenLastCalledWith(" ");

    await manager.start("tab-prime", "C:\\work", "ws://127.0.0.1:4501", { mode: "new" });
    vi.advanceTimersByTime(180);
    expect(manager.primeCodexInput("tab-prime")).toBe(true);
    expect(second.process.write).toHaveBeenCalledTimes(startupWrites + 1);
    expect(second.process.write).toHaveBeenLastCalledWith(" ");

    second.exit();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("uses a size received before launch and deduplicates later resizes", async () => {
    const child = fakePty();
    mocks.spawn.mockReturnValue(child.process);
    const manager = new PtyManager();

    expect(manager.resize("tab-1", 118, 27)).toBe(true);
    await manager.start("tab-1", "C:\\work", "ws://127.0.0.1:4500", { mode: "new" });

    expect(mocks.spawn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ cols: 118, rows: 27 }));
    expect(manager.resize("tab-1", 118, 27)).toBe(false);
    expect(child.process.resize).not.toHaveBeenCalled();

    expect(manager.resize("tab-1", 120, 28)).toBe(true);
    expect(manager.resize("tab-1", 120, 28)).toBe(false);
    expect(child.process.resize).toHaveBeenCalledTimes(1);
    expect(child.process.resize).toHaveBeenCalledWith(120, 28);

    child.exit();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("forgets a deleted tab's previously requested dimensions", async () => {
    const child = fakePty();
    mocks.spawn.mockReturnValue(child.process);
    const manager = new PtyManager();

    manager.resize("tab-2", 140, 35);
    manager.forgetSize("tab-2");
    await manager.start("tab-2", "C:\\work", "ws://127.0.0.1:4500", { mode: "new" });

    expect(mocks.spawn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ cols: 80, rows: 12 }));

    child.exit();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("feeds PTY data into the ordered headless screen and preserves the final screen after stop", async () => {
    vi.useRealTimers();
    const child = fakePty();
    mocks.spawn.mockReturnValue(child.process);
    const manager = new PtyManager();
    await manager.start("tab-screen", "C:\\work", "ws://127.0.0.1:4500", { mode: "new" });

    child.data("plain \x1b[32;1mready\x1b[0m");
    const live = await manager.screenSnapshot("tab-screen", 12);
    expect(live?.rows[0].runs).toEqual([
      { text: "plain ", style: { fg: "default", bg: "default", flags: [] } },
      { text: "ready", style: { fg: 2, bg: "default", flags: ["bold"] } },
    ]);

    await manager.stop("tab-screen", false);
    expect((await manager.screenSnapshot("tab-screen", 12))?.rows[0].runs[1].text).toBe("ready");
    manager.forget("tab-screen");
    expect(await manager.screenSnapshot("tab-screen", 12)).toBeNull();
  });
});

describe("PtyManager prompt submission", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.spawn.mockReset();
  });

  it("sends the pasted prompt and its Enter as separate writes", async () => {
    const term = fakePty();
    mocks.spawn.mockReturnValueOnce(term.process);
    const manager = new PtyManager();
    await manager.start("tab-submit", "C:\\work", "ws://127.0.0.1:4500", { mode: "new" });
    vi.advanceTimersByTime(180);
    term.process.write.mockClear();

    expect(manager.submitPrompt("tab-submit", "hello")).toBe(true);
    // The paste alone: an Enter riding in the same chunk is the one a busy TUI
    // drops, leaving the prompt sitting in the input box unsent.
    expect(term.process.write).toHaveBeenCalledTimes(1);
    expect(term.process.write).toHaveBeenLastCalledWith("\x1b[200~hello\x1b[201~");

    vi.advanceTimersByTime(200);
    expect(term.process.write).toHaveBeenCalledTimes(2);
    expect(term.process.write).toHaveBeenLastCalledWith("\r");

    // Recovery path: the queue re-arms Enter without re-pasting the prompt.
    expect(manager.submitEnter("tab-submit")).toBe(true);
    expect(term.process.write).toHaveBeenCalledTimes(3);
    expect(term.process.write).toHaveBeenLastCalledWith("\r");

    term.exit();
    expect(manager.submitPrompt("tab-submit", "after exit")).toBe(false);
    expect(manager.submitEnter("tab-submit")).toBe(false);
    vi.clearAllTimers();
    vi.useRealTimers();
  });
});

describe("PtyManager argv launch", () => {
  it("does not overwrite an early agent failure with the delayed running event", async () => {
    vi.useFakeTimers();
    mocks.spawn.mockReset();
    const term = fakePty();
    mocks.spawn.mockReturnValueOnce(term.process);
    const manager = new PtyManager();
    const events: any[] = [];
    manager.on("event", (event) => { if (event.type === "state") events.push(event); });
    await manager.startArgvCommand("tab-fast-exit", "D:\\work", { executable: "codex", args: [] }, "scripts/launch-agent.ps1", "Codex", "__EXIT__:fast:", {}, "light");
    term.data("ERROR: No saved session found with ID 01a06a46-1538-7a42-b01d-e668743bbf27.\r\n__EXIT__:fast:1\r\n");
    vi.advanceTimersByTime(180);
    expect(events.map((event) => event.state)).toEqual(["starting", "error"]);
    expect(events.at(-1).message).toContain("No saved session found");
    expect(manager.submitPrompt("tab-fast-exit", "not a shell command")).toBe(false);
    term.exit();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("passes an encoded argv specification to the tracked PowerShell launcher", async () => {
    vi.useFakeTimers();
    mocks.spawn.mockReset();
    const term = fakePty();
    mocks.spawn.mockReturnValueOnce(term.process);
    const manager = new PtyManager();
    await manager.startArgvCommand(
      "tab-argv",
      "D:\\work dir",
      { executable: "codex", args: ["resume", "session", "-c", "hooks={value=\"x y\"}"] },
      "D:\\Promptor dir\\scripts\\launch-agent.ps1",
      "Codex",
      "__EXIT__:test:",
      { CODEX_PROMPTOR_HOOK_SECRET: "secret" },
      "dark",
    );
    const [, shellArgs, options] = mocks.spawn.mock.calls[0];
    expect(shellArgs).toContain("D:\\Promptor dir\\scripts\\launch-agent.ps1");
    const decoded = JSON.parse(Buffer.from(options.env.CODEX_PROMPTOR_AGENT_SPEC_BASE64, "base64").toString("utf8"));
    expect(decoded).toEqual({
      executable: "codex",
      args: ["resume", "session", "-c", "hooks={value=\"x y\"}"],
      cwd: "D:\\work dir",
      theme: "dark",
      exitMarker: "__EXIT__:test:",
      nodePath: process.execPath,
    });
    expect(options.env.CODEX_PROMPTOR_HOOK_SECRET).toBe("secret");
    vi.advanceTimersByTime(180);
    expect(term.process.write).not.toHaveBeenCalled();
    term.exit();
    vi.clearAllTimers();
    vi.useRealTimers();
  });
});
