import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCodexHookOverride, buildCodexTuiLaunch, clearStaleCodexDaemonLink, codexHookFailureText, codexHookStartupError, codexStartupQuestion, codexStartupQuestionFrom, codexTuiReady, CodexTuiManager, resolveHookCommandPaths, spaceFreePath } from "./codex-tui.js";
import { SLASH_COMMAND_NO_TURN } from "./prompt-submit.js";
import * as history from "./codex-history.js";

describe("Codex hook identity", () => {
  let root = "";
  let manager: CodexTuiManager;
  afterEach(async () => {
    await manager?.stop();
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });
  async function setup() {
    root = await mkdtemp(path.join(os.tmpdir(), "promptor-hook-identity-"));
    manager = new CodexTuiManager("identity", { write: () => undefined } as any);
    return manager;
  }
  async function transcript(id: string, extra: object = {}) {
    const file = path.join(root, `${id}.jsonl`);
    await writeFile(file, JSON.stringify({ type: "session_meta", payload: { id, source: "cli", ...extra } }) + "\n");
    return file;
  }
  it("rejects a foreign path before changing session, transcript or active turn", async () => {
    await setup();
    const file = await transcript("a");
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "a", transcript_path: file });
    await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "a", turn_id: "turn-a", prompt: "still running" });
    const foreign = await transcript("b");
    await manager.handleHook({ hook_event_name: "Stop", session_id: "b", transcript_path: foreign, turn_id: "turn-a" });
    await expect(manager.handleHook({ hook_event_name: "SessionStart", session_id: "c", transcript_path: foreign })).rejects.toThrow("CODEX_HOOK_TRANSCRIPT_MISMATCH");
    expect(manager.session?.sessionId).toBe("a");
    expect(manager.session?.transcriptPath).toBe(file);
    expect(manager.rpc.activeTurnIds("a")).toEqual(["turn-a"]);
  });
  it("ignores inherited subagent hooks but still allows an explicit resume", async () => {
    await setup();
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "a", transcript_path: await transcript("a") });
    const child = await transcript("child", { source: { subagent: { spawn: { parent_thread_id: "a" } } } });
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "a", transcript_path: child, source: "startup" });
    expect(manager.session?.sessionId).toBe("a");
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "b", transcript_path: await transcript("b"), source: "resume" });
    expect(manager.session?.sessionId).toBe("b");
  });
  it("accepts compact on the current thread and a verified continuation only", async () => {
    await setup();
    const file = await transcript("a"), compacted = vi.fn();
    manager.on("compacted", compacted);
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "a", transcript_path: file });
    await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "a", turn_id: "turn-a", prompt: "work" });
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "a", transcript_path: file, source: "compact" });
    expect(manager.rpc.activeTurnIds("a")).toEqual(["turn-a"]);
    await expect(manager.handleHook({ hook_event_name: "SessionStart", session_id: "b", transcript_path: await transcript("b"), source: "compact" }))
      .rejects.toThrow("CODEX_COMPACT_THREAD_UNVERIFIED");
    const continuation = await transcript("b", { history_base: { thread_id: "a", end_byte_offset: 100 } });
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "b", transcript_path: continuation, source: "compact" });
    expect(manager.session?.sessionId).toBe("b");
    expect(compacted).toHaveBeenCalledTimes(2);
  });
  it("does not accept a different session during an explicit resume startup", async () => {
    await setup();
    await manager.beginLaunch({ cwd: root, launch: { mode: "resume", sessionId: "requested" }, hookScriptPath: "scripts/codex-hook.mjs" });
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "other", source: "startup" });
    expect(manager.session).toBeNull();
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "requested", source: "resume" });
    expect(manager.session?.sessionId).toBe("requested");
  });
  it("discards a SessionStart whose metadata read finishes after closing", async () => {
    await setup();
    let release!: (meta: history.CodexRolloutMetadata) => void;
    const delayed = new Promise<history.CodexRolloutMetadata>((resolve) => { release = resolve; });
    const read = vi.spyOn(history, "readCodexRolloutMetadata").mockReturnValue(delayed);
    const connected = vi.fn();
    manager.on("session", connected);
    const hook = manager.handleHook({ hook_event_name: "SessionStart", session_id: "a", transcript_path: path.join(root, "a.jsonl") });
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await manager.stop();
    release({ id: "a", source: "cli", historyBase: null });
    await hook;
    expect(manager.session).toBeNull();
    expect(connected).not.toHaveBeenCalled();
  });
  it("does not let a late hook reattach an exited terminal", async () => {
    await setup();
    manager.observeTerminalExit("closed");
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "late" });
    expect(manager.session).toBeNull();
  });
});

describe("Codex native PTY/hooks provider", () => {
  it("lets the first queued prompt establish a new native session", async () => {
    const submitted: string[] = [];
    const manager = new CodexTuiManager("tab-first-prompt", {
      submitPrompt: (_tabId: string, prompt: string) => { submitted.push(prompt); return true; },
      write: () => undefined,
    } as any);
    try {
      await manager.beginLaunch({ cwd: "D:\\work", launch: { mode: "new" }, hookScriptPath: "scripts/codex-hook.mjs" });
      const starting = manager.rpc.startInitialTurn!("first queue prompt", "client-first", "D:\\work");
      await vi.waitFor(() => expect(submitted).toEqual(["first queue prompt"]));
      await manager.handleHook({ hook_event_name: "SessionStart", session_id: "new-session", cwd: "D:\\work" });
      await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "new-session", turn_id: "first-turn", prompt: "first queue prompt" });
      await expect(starting).resolves.toEqual({ threadId: "new-session", turnId: "first-turn" });
      await manager.handleHook({ hook_event_name: "Stop", session_id: "new-session", turn_id: "first-turn", last_assistant_message: "done" });
      expect((await manager.rpc.waitForTurn("first-turn")).turn.status).toBe("completed");
    } finally { await manager.stop(); }
  });

  it("releases an unconfirmed steer when its turn ends instead of blocking later prompts", async () => {
    const submitted: string[] = [];
    const manager = new CodexTuiManager("tab-steer-stop", {
      submitPrompt: (_tabId: string, prompt: string) => { submitted.push(prompt); return true; },
      write: () => undefined,
    } as any);
    try {
      await manager.beginLaunch({ cwd: "D:\\work", launch: { mode: "new" }, hookScriptPath: "scripts/codex-hook.mjs" });
      await manager.handleHook({ hook_event_name: "SessionStart", session_id: "session-steer", cwd: "D:\\work" });
      await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "session-steer", turn_id: "turn-1", prompt: "manual first" });
      const steering = manager.rpc.steerTurn("session-steer", "turn-1", "queued steer", "client-steer");
      const rejected = expect(steering).rejects.toThrow("CODEX_STEER_NOT_CONFIRMED_BEFORE_TURN_END");
      await vi.waitFor(() => expect(submitted).toEqual(["queued steer"]));
      await manager.handleHook({ hook_event_name: "Stop", session_id: "session-steer", turn_id: "turn-1", last_assistant_message: "done" });
      await rejected;
      const next = manager.rpc.startTurn("session-steer", "next prompt", "client-next", "D:\\work");
      await vi.waitFor(() => expect(submitted).toEqual(["queued steer", "next prompt"]));
      await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "session-steer", turn_id: "turn-2", prompt: "next prompt" });
      await expect(next).resolves.toEqual({ turnId: "turn-2" });
    } finally { await manager.stop(); }
  });

  it("recovers a steer from an individual rollout user message before a missing hook's Stop", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "promptor-steer-recovery-"));
    const file = path.join(root, "rollout.jsonl");
    const row = (payload: object) => JSON.stringify({ timestamp: "2026-09-28T01:00:00.000Z", payload }) + "\n";
    const submitted: string[] = [];
    const manager = new CodexTuiManager("tab-steer-recovery", {
      submitPrompt: (_tabId: string, prompt: string) => { submitted.push(prompt); return true; },
      write: () => undefined,
    } as any);
    try {
      await writeFile(file, JSON.stringify({ type: "session_meta", payload: { id: "session-recovery", source: "cli" } }) + "\n"
        + row({ type: "task_started", turn_id: "turn-recovery" })
        + row({ type: "item_completed", turn_id: "turn-recovery", item: { type: "UserMessage", content: [{ type: "input_text", text: "manual" }] } }));
      await manager.beginLaunch({ cwd: root, launch: { mode: "new" }, hookScriptPath: "scripts/codex-hook.mjs" });
      await manager.handleHook({ hook_event_name: "SessionStart", session_id: "session-recovery", cwd: root, transcript_path: file });
      await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "session-recovery", turn_id: "turn-recovery", prompt: "manual" });
      const steering = manager.rpc.steerTurn("session-recovery", "turn-recovery", "queued steer", "client-steer");
      await vi.waitFor(() => expect(submitted).toEqual(["queued steer"]));
      await appendFile(file, row({ type: "item_completed", turn_id: "turn-recovery", item: { type: "UserMessage", content: [{ type: "input_text", text: "queued steer" }] } })
        + row({ type: "task_complete", turn_id: "turn-recovery", last_agent_message: "done" }));
      await manager.handleHook({ hook_event_name: "Stop", session_id: "session-recovery", turn_id: "turn-recovery", last_assistant_message: "done" });
      await expect(steering).resolves.toBeUndefined();
    } finally { await manager.stop(); await rm(root, { recursive: true, force: true }); }
  });

  it("builds per-run hooks and keeps every Codex argument in an argv slot", () => {
    const hookPath = "D:\\promptor\\scripts\\codex-hook.mjs";
    const nodePath = "C:\\PROGRA~1\\nodejs\\node.exe";
    const commandPaths = { node: nodePath, script: hookPath };
    const override = buildCodexHookOverride(commandPaths);
    expect(override).toContain("SessionStart=[{hooks=[{");
    expect(override).toContain("UserPromptSubmit=[{hooks=[{");
    expect(override).toContain("PostCompact=[{hooks=[{");
    expect(override).toContain("codex-hook.mjs");
    // Codex splits a hook command on whitespace and does not honour quotes:
    // measured on 0.147.0, the same executable runs bare and reports
    // "SessionStart Failed" the moment it is wrapped in quotes.
    expect(override).not.toContain('\\"');

    const launch = buildCodexTuiLaunch(
      "D:\\work dir",
      { mode: "resume", sessionId: "00000000-0000-4000-8000-000000000001" },
      commandPaths,
    );
    expect(launch.executable).toBe("codex");
    expect(launch.args.slice(0, 2)).toEqual(["resume", "00000000-0000-4000-8000-000000000001"]);
    expect(launch.args).toContain("D:\\work dir");
    expect(launch.args).toContain("tui.raw_output_mode=true");
    expect(launch.args).not.toContain("--remote");
    expect(launch.args).not.toContain("--dangerously-bypass-hook-trust");
    expect(launch.args.at(-1)).toBe(override);
  });

  it("normalizes Codex hooks into the common queue turn protocol", async () => {
    const submitted: string[] = [];
    const writes: string[] = [];
    const manager = new CodexTuiManager("tab-codex", {
      submitPrompt: (_tabId: string, text: string) => { submitted.push(text); return true; },
      write: (_tabId: string, data: string) => { writes.push(data); },
    } as any);
    await manager.beginLaunch({ cwd: "D:\\work", launch: { mode: "new" }, hookScriptPath: "scripts/codex-hook.mjs" });
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "session-1", cwd: "D:\\work", transcript_path: "D:\\rollout.jsonl" });
    expect((await manager.waitForSession()).sessionId).toBe("session-1");

    const starting = manager.rpc.startTurn("session-1", "queue prompt", "client-1", "D:\\work");
    await expect(manager.rpc.startTurn("session-1", "racing prompt", "client-race", "D:\\work")).rejects.toThrow("CODEX_PROMPT_SUBMISSION_IN_FLIGHT");
    await vi.waitFor(() => expect(submitted).toEqual(["queue prompt"]));
    await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "session-1", turn_id: "turn-1", prompt: "queue prompt" });
    expect((await starting).turnId).toBe("turn-1");
    expect(manager.rpc.activeTurnIds("session-1")).toEqual(["turn-1"]);

    await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "session-1", turn_id: "turn-1", prompt: "manual follow-up" });
    expect(manager.rpc.activeTurnIds("session-1")).toEqual(["turn-1"]);
    await manager.handleHook({ hook_event_name: "Stop", session_id: "session-1", turn_id: "turn-1", last_assistant_message: "final response" });
    const completed = await manager.rpc.waitForTurn("turn-1");
    expect(completed.turn.status).toBe("completed");
    expect(completed.items.at(-1)).toMatchObject({ phase: "final_answer", text: "final response" });

    const interrupted = manager.rpc.startTurn("session-1", "interrupt me", "client-2", "D:\\work");
    await vi.waitFor(() => expect(submitted).toContain("interrupt me"));
    await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "session-1", turn_id: "turn-2", prompt: "interrupt me" });
    await interrupted;
    await manager.rpc.interruptTurn("session-1", "turn-2");
    expect(writes).toContain("\x1b");
    expect((await manager.rpc.waitForTurn("turn-2")).turn.status).toBe("interrupted");
  });

  it("keeps a queue turn linked when the hook omits smart double quotes", async () => {
    const submitted: string[] = [];
    const manager = new CodexTuiManager("tab-smart-quotes", {
      submitPrompt: (_tabId: string, text: string) => { submitted.push(text); return true; },
      write: () => undefined,
    } as any);
    await manager.beginLaunch({ cwd: "D:\\work", launch: { mode: "new" }, hookScriptPath: "scripts/codex-hook.mjs" });
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "session-smart-quotes", cwd: "D:\\work", transcript_path: null });

    const starting = manager.rpc.startTurn("session-smart-quotes", "repair \u201cno progress\u201d state", "client-smart-quotes", "D:\\work");
    await vi.waitFor(() => expect(submitted).toEqual(["repair \u201cno progress\u201d state"]));
    await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "session-smart-quotes", turn_id: "turn-smart-quotes", prompt: "repair no progress state" });

    await expect(starting).resolves.toEqual({ turnId: "turn-smart-quotes" });
    expect(manager.rpc.activeTurnIds("session-smart-quotes")).toEqual(["turn-smart-quotes"]);
    await manager.stop();
  });

  it("uses PostCompact to settle /compact without inventing a model turn", async () => {
    const submitted: string[] = [];
    const manager = new CodexTuiManager("tab-compact", {
      submitPrompt: (_tabId: string, text: string) => { submitted.push(text); return true; },
      write: () => undefined,
    } as any);
    await manager.beginLaunch({ cwd: "D:\\work", launch: { mode: "new" }, hookScriptPath: "scripts/codex-hook.mjs" });
    await manager.handleHook({ hook_event_name: "SessionStart", session_id: "session-compact", cwd: "D:\\work", transcript_path: null });

    const starting = manager.rpc.startTurn("session-compact", "/compact", "client-compact", "D:\\work");
    await vi.waitFor(() => expect(submitted).toEqual(["/compact"]));
    await manager.handleHook({ hook_event_name: "PostCompact", session_id: "session-compact" });

    await expect(starting).rejects.toThrow(SLASH_COMMAND_NO_TURN);
    expect(manager.rpc.activeTurnIds("session-compact")).toEqual([]);

    const accepted = manager.rpc.startTurn("session-compact", "/compact", "client-compact-accepted", "D:\\work");
    await vi.waitFor(() => expect(submitted).toEqual(["/compact", "/compact"]));
    await manager.handleHook({ hook_event_name: "UserPromptSubmit", session_id: "session-compact", turn_id: "turn-compact", prompt: "/compact" });
    expect((await accepted).turnId).toBe("turn-compact");
    await manager.handleHook({ hook_event_name: "PostCompact", session_id: "session-compact" });
    expect((await manager.rpc.waitForTurn("turn-compact")).turn.status).toBe("completed");
    await manager.stop();
  });

  it("fails closed when Codex reports that hooks are untrusted", () => {
    expect(codexHookStartupError("Warning: hook configuration is not trusted")).toBe("CODEX_HOOK_TRUST_REQUIRED");
    expect(codexHookStartupError("Codex ready")).toBeNull();
  });
});

describe("hook commands Codex can actually run", () => {
  it("keeps simple executable and script paths direct", async () => {
    const node = process.platform === "win32" ? "C:\\PROGRA~1\\nodejs\\node.exe" : "/usr/bin/node";
    const script = process.platform === "win32" ? "D:\\app\\hook.mjs" : "/app/hook.mjs";
    await expect(spaceFreePath(node)).resolves.toBe(node);
    await expect(resolveHookCommandPaths(script, node)).resolves.toEqual({ node, script });
  });

  it.skipIf(process.platform === "win32")("will not reuse a hook alias pointing at another script", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "promptor-alias-"));
    try {
      vi.stubEnv("TMPDIR", root);
      const script = path.join(root, "a b", "hook.mjs");
      const alias = await spaceFreePath(script);
      expect(await spaceFreePath(script)).toBe(alias);
      await fs.unlink(alias!);
      await fs.symlink("/other/script", alias!);
      await expect(spaceFreePath(script)).rejects.toThrow("CODEX_HOOK_ALIAS_UNSAFE");
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32").each([
    ["D:\\Program Files\\nodejs\\node.exe", "D:\\Tools\\codex_promptor\\scripts\\codex-hook.mjs"],
    ["C:\\nodejs\\node.exe", "D:\\My Tools\\codex_promptor\\scripts\\codex-hook.mjs"],
  ])("selects a trusted launcher when just one path has no usable alias: %s, %s", async (node, script) => {
    const paths = await resolveHookCommandPaths(script, node, async value => /\s/u.test(value) ? null : value);
    expect(paths).toMatchObject({ node, script });
    expect(path.isAbsolute(paths.powershell!)).toBe(true);
  });

  it.runIf(process.platform === "win32")("diagnoses an unavailable system PowerShell instead of searching the working directory", async () => {
    vi.stubEnv("SystemRoot", "");
    try {
      await expect(resolveHookCommandPaths("D:\\app\\hook.mjs", "D:\\Program Files\\node.exe", async () => null))
        .rejects.toThrow("CODEX_HOOK_POWERSHELL_UNAVAILABLE");
    } finally { vi.unstubAllEnvs(); }
  });

  it("runs new and resumed session hooks with spaced paths and no 8.3 aliases", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "promptor-hook-no83-"));
    const nodeDir = path.join(root, "Program Files");
    const project = path.join(root, "Promptor's 中文 & test");
    const cwd = path.join(root, "unrelated working directory");
    const script = path.join(project, "codex-hook.mjs");
    const seen: Array<{ auth?: string; method?: string; url?: string; text: string }> = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      seen.push({ auth: request.headers.authorization, method: request.method, url: request.url, text: Buffer.concat(chunks).toString("utf8") });
      response.writeHead(204).end();
    });
    let junction = false;
    try {
      // A directory junction gives the real node.exe a spaced name without
      // copying it, requiring symlink privileges, or changing NTFS settings.
      const windows = process.platform === "win32";
      if (!windows) vi.stubEnv("TMPDIR", root);
      await fs.symlink(path.dirname(process.execPath), nodeDir, windows ? "junction" : "dir");
      junction = true;
      await fs.mkdir(project);
      await fs.mkdir(cwd);
      await fs.copyFile(new URL("../../scripts/codex-hook.mjs", import.meta.url), script);
      const node = path.join(nodeDir, path.basename(process.execPath));
      const shortPath = async (value: string) => /\s/u.test(value) ? null : value;
      const paths = await resolveHookCommandPaths(script, node, windows ? shortPath : spaceFreePath);
      expect(Boolean(paths.powershell)).toBe(windows);
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Test hook has no loopback port");
      const env = {
        ...process.env,
        CODEX_PROMPTOR_CODEX_HOOK_URL: "http://127.0.0.1:" + address.port + "/hook/test",
        CODEX_PROMPTOR_HOOK_SECRET: "regression-test-only",
      };
      const body = { session_id: "test-session", prompt: "第一行\n带引号的 \"文本\" & end", cwd };
      // Read actual commands from both launch modes and run them the way the
      // affected Codex hooks do: whitespace split, no shell interpreting quotes.
      for (const [mode, event] of [["new", "SessionStart"], ["resume", "Stop"]] as const) {
        const launch = buildCodexTuiLaunch(cwd, mode === "new" ? { mode } : { mode, sessionId: body.session_id }, paths);
        expect(launch.args).not.toContain("--dangerously-bypass-hook-trust");
        const prefix = event + '=[{hooks=[{type="command",command=';
        const json = launch.args.at(-1)?.split(prefix)[1]?.split(",timeout=")[0];
        if (!json) throw new Error("Missing command for " + event);
        const [exe, ...args] = (JSON.parse(json) as string).split(/\s+/u);
        await new Promise<void>((resolve, reject) => {
          const child = execFile(exe, args, { cwd, env, windowsHide: true, timeout: 10_000 }, (err, stdout, stderr) => {
            if (err) return reject(err);
            if (stdout || stderr) return reject(new Error("Hook was not silent: " + stdout + stderr));
            resolve();
          });
          child.stdin!.end(JSON.stringify(body));
        });
        const received = seen.at(-1);
        expect(received).toMatchObject({ auth: "Bearer regression-test-only", method: "POST", url: "/hook/test" });
        expect(JSON.parse(received!.text)).toEqual({ ...body, hook_event_name: event });
        if (event === "Stop") {
          // Make the real node child exit before the bridge runs; the wrapper
          // must return that exact code rather than reporting success to Codex.
          const exitCode = await new Promise<number | string | undefined>((resolve) => {
            execFile(exe, args, {
              cwd, windowsHide: true, timeout: 10_000,
              env: { ...env, NODE_OPTIONS: "--import=data:text/javascript,process.exit(37)" },
            }, err => resolve(err?.code ?? undefined)).stdin!.end();
          });
          expect(exitCode).toBe(37);
        }
      }
      expect(seen).toHaveLength(2);
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.unstubAllEnvs();
      if (junction) await fs.unlink(nodeDir);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("the questions Codex asks before a session exists", () => {
  // Both captured from codex-cli 0.147.0 through the PTY this app launches.
  const hooksReview = [
    "  Hooks need review",
    "  6 hooks are new or changed.",
    "  Hooks can run outside the sandbox after you trust them.",
    "",
    "› 1. Review hooks",
    "  2. Trust all and continue",
    "  3. Continue without trusting (hooks won't run)",
    "",
    "  Press enter to confirm or esc to go back",
  ].join(String.fromCharCode(10));
  const directoryTrust = [
    "> You are in C:\\work\\project",
    "",
    "  Do you trust the contents of this directory? Working with untrusted contents",
    "  comes with higher risk of prompt injection. Trusting the directory allows",
    "  project-local config, hooks, and exec policies to load.",
    "",
    "› 1. Yes, continue",
    "  2. No, quit",
    "",
    "  Press enter to continue",
  ].join(String.fromCharCode(10));

  it("reads a question as a question, not as a startup failure", () => {
    // Treating one as an error tore the terminal down, taking away the prompt
    // the reader was supposed to answer.
    expect(codexStartupQuestion(hooksReview)).toBe("Hooks need review");
    expect(codexHookStartupError(hooksReview)).toBeNull();
  });

  it("recognises a question this code has never seen by its shape", () => {
    // The hooks review is not the only screen that can stop a launch, and the
    // trust prompt comes first: matching wordings would still time out here.
    expect(codexStartupQuestion(directoryTrust))
      .toBe("Do you trust the contents of this directory? Working with untrusted contents");
  });

  it("survives the control sequences a real terminal wraps it in", () => {
    const painted = "\u001b[2J\u001b[1;1H\u001b[33m" + hooksReview + "\u001b[0m";
    expect(codexStartupQuestion(painted)).toBe("Hooks need review");
  });

  it("is not seen in ordinary output", () => {
    expect(codexStartupQuestion("codex resuming thread 01a0...")).toBeNull();
    // The composer's own prompt marker carries no option number.
    expect(codexStartupQuestion("› Implement {feature}\n gpt-5.6-sol · Context 100% left")).toBeNull();
    // A short terminal can cut the screen in half. Either half still means
    // Codex is waiting, so half a question is reported without a name.
    expect(codexStartupQuestion("› 1. Review hooks\n  2. Trust all and continue")).toBe("Codex 启动提问");
    expect(codexStartupQuestion("  Press enter to confirm or esc to go back")).toBe("Codex 启动提问");
  });

  it("stops the clock while a question is on screen, and names it when it is never answered", async () => {
    const manager = new CodexTuiManager("tab-question", { write: () => undefined } as any);
    await manager.beginLaunch({ cwd: "D:\\work", launch: { mode: "new" }, hookScriptPath: "scripts/codex-hook.mjs" });
    const started = Date.now();
    // A 20ms budget would have expired long before this resolves; the question
    // has to hold it open for the reader, then hand back what to answer.
    const waiting = manager.waitForStartup(
      { startupError: () => null, question: () => codexStartupQuestion(hooksReview), ready: () => false },
      { timeoutMs: 20, questionTimeoutMs: 300, pollMs: 20 },
    );
    await expect(waiting).rejects.toThrow("CODEX_STARTUP_QUESTION_UNANSWERED:Hooks need review");
    expect(Date.now() - started).toBeGreaterThan(250);
  });

  it("starts as soon as the TUI is taking input, without waiting for a hook", async () => {
    // Codex creates the session -- and fires SessionStart -- only on the first
    // prompt, so a launch that waited for that hook could never finish.
    const manager = new CodexTuiManager("tab-ready", { write: () => undefined } as any);
    await manager.beginLaunch({ cwd: "D:\\work", launch: { mode: "new" }, hookScriptPath: "scripts/codex-hook.mjs" });
    let screen = hooksReview;
    setTimeout(() => { screen = "  >_ OpenAI Codex (v0.147.0)\n› Implement {feature}"; }, 120);
    await manager.waitForStartup(
      { startupError: () => null, question: () => codexStartupQuestion(screen), ready: () => codexTuiReady(screen) },
      { timeoutMs: 50, questionTimeoutMs: 5_000, settleMs: 60_000, pollMs: 20 },
    );
    expect(codexTuiReady(hooksReview)).toBe(false);
    expect(codexTuiReady(directoryTrust)).toBe(false);
    // The composer, which is what a short or narrow terminal is left showing.
    expect(codexTuiReady("› Implement {feature}")).toBe(true);
  });

  it("does not count a loading composer as ready even after the fallback window", async () => {
    const loading = "  >_ OpenAI Codex (v0.177.3)\n  Resuming session…\n› Ask Codex to do anything\n  ? for shortcuts";
    expect(codexTuiReady(loading)).toBeNull();
    expect(codexTuiReady(loading.replace("Resuming session…", "   loading"))).toBeNull();
    expect(codexTuiReady(loading.replace("Resuming session…", "   ~/work"))).toBe(true);
    const manager = new CodexTuiManager("tab-loading", {} as any);
    await manager.beginLaunch({ cwd: process.cwd(), launch: { mode: "resume", sessionId: "thread-1" }, hookScriptPath: "scripts/codex-hook.mjs" });
    let polls = 0;
    await expect(manager.waitForStartup({
      startupError: () => polls > 1 ? "account/read failed: workspace routing discovery timed out" : null,
      question: () => null,
      ready: () => { polls++; return codexTuiReady(loading); },
    }, { settleMs: 0, pollMs: 5, timeoutMs: 1000 })).rejects.toThrow("workspace routing discovery timed out");
    expect(manager.session).toBeNull();
    await manager.stop();
  });

  it("adopts a session whose id the caller already knows", async () => {
    const manager = new CodexTuiManager("tab-resume", { write: () => undefined } as any);
    await manager.beginLaunch({ cwd: "D:\\work", launch: { mode: "resume", sessionId: "thread-1" }, hookScriptPath: "scripts/codex-hook.mjs" });
    await manager.attachKnownSession({ sessionId: "thread-1", cwd: "D:\\work", transcriptPath: null, source: "resume" });
    expect((await manager.waitForSession(50)).sessionId).toBe("thread-1");
    expect(manager.session?.sessionId).toBe("thread-1");
  });

  it("does not turn a rejected startup into a successful attachment", async () => {
    const manager = new CodexTuiManager("tab-dead", {} as any);
    const launch = { cwd: "D:\\work", launch: { mode: "resume", sessionId: "missing" } as const, hookScriptPath: "scripts/codex-hook.mjs" };
    await manager.beginLaunch(launch);
    manager.observeTerminalExit("No saved session found with ID missing");
    const probe = { startupError: () => null, question: () => null, ready: () => true };
    await expect(manager.waitForStartup(probe)).rejects.toThrow("No saved session found");
    await expect(manager.attachKnownSession({ sessionId: "missing", cwd: launch.cwd, transcriptPath: null, source: "resume" }))
      .rejects.toThrow("No saved session found");
    expect(manager.session).toBeNull();
    await manager.beginLaunch(launch);
    await expect(manager.waitForStartup(probe)).resolves.toBeUndefined();
    await manager.stop();
  });

  it("checks for an exit while waiting for the screen parser", async () => {
    const manager = new CodexTuiManager("tab-screen-exit", {} as any);
    await manager.beginLaunch({ cwd: "D:\\work", launch: { mode: "new" }, hookScriptPath: "scripts/codex-hook.mjs" });
    await expect(manager.waitForStartup({
      startupError: () => null, question: () => null,
      ready: async () => { manager.observeTerminalExit("exited during screen read"); return true; },
    })).rejects.toThrow("exited during screen read");
    await manager.stop();
  });

  it("tells the reader what to do about each hook failure", () => {
    const unanswered = codexHookFailureText("CODEX_STARTUP_QUESTION_UNANSWERED:Hooks need review");
    expect(unanswered).toContain("Hooks need review");
    expect(unanswered).toContain("Trust all and continue");
    expect(codexStartupQuestionFrom("CODEX_STARTUP_QUESTION_UNANSWERED:Hooks need review")).toBe("Hooks need review");
    expect(codexStartupQuestionFrom("CODEX_HOOK_TRUST_REQUIRED")).toBeNull();
    expect(codexHookFailureText("CODEX_HOOK_PATH_HAS_SPACES:C:/Program Files/node.exe")).toContain("空格");
    expect(codexHookFailureText("CODEX_HOOK_POWERSHELL_UNAVAILABLE")).toContain("Windows PowerShell");
    expect(codexHookFailureText("CODEX_TUI_LAUNCH_NOT_PREPARED")).toBeNull();
  });
});

// Windows needs elevation to create a symlink, and the link only exists where
// Codex runs a managed daemon; the cases that make one run elsewhere.
describe("a Codex app-server control link left by a reboot", () => {
  const made: string[] = [];
  afterEach(async () => {
    await Promise.all(made.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
  });

  async function controlLink(target: "missing" | "present", ageMs: number): Promise<{ home: string; link: string }> {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "promptor-codex-home-"));
    made.push(home);
    const control = path.join(home, "app-server-control");
    await fs.mkdir(control);
    const socket = path.join(home, "daemon-socket");
    if (target === "present") await fs.writeFile(socket, "");
    const link = path.join(control, "app-server-control.sock");
    await fs.symlink(socket, link);
    const when = new Date(Date.now() - ageMs);
    await fs.lutimes(link, when, when);
    return { home, link };
  }
  const exists = (link: string) => fs.lstat(link).then(() => true, () => false);

  it.skipIf(process.platform === "win32")("is removed once it points nowhere", async () => {
    const { home, link } = await controlLink("missing", 10 * 60_000);
    expect(await clearStaleCodexDaemonLink(home, "darwin")).toBe(true);
    expect(await exists(link)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("is left alone while a daemon may still be starting, or while it works", async () => {
    const fresh = await controlLink("missing", 5_000);
    expect(await clearStaleCodexDaemonLink(fresh.home, "darwin")).toBe(false);
    expect(await exists(fresh.link)).toBe(true);
    const live = await controlLink("present", 10 * 60_000);
    expect(await clearStaleCodexDaemonLink(live.home, "darwin")).toBe(false);
    expect(await exists(live.link)).toBe(true);
  });

  it("is not looked for on Windows, or where there is none", async () => {
    expect(await clearStaleCodexDaemonLink(path.join(os.tmpdir(), "no-such-codex-home"), "win32")).toBe(false);
    expect(await clearStaleCodexDaemonLink(path.join(os.tmpdir(), "no-such-codex-home"), "darwin")).toBe(false);
  });
});
