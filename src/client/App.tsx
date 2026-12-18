import {
  useCallback,
  useEffect,
  useLayoutEffect,
  lazy,
  useMemo,
  useReducer,
  useRef,
  useState,
  Suspense,
  type DragEvent,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import type { AgentProvider, AnswerRecord, Group, IndexFile, PromptRecord, RuntimeFile, TabBundle, TabMeta, TabRecordPage } from "../shared/schemas.js";
import type { A2aRootSummary } from "../shared/a2a.js";
import { extractDocumentTarget, isLoopbackHostname } from "../shared/document-link.js";
import { randomPassphrase } from "../shared/e2ee-keys.js";
import { KEY_CHANGED_CLOSE_CODE } from "../shared/e2ee-handshake.js";
import { applyRequirement, attachSocket, e2eeState, gateReceive, gateSend, noteSocketClosed, observeE2ee, type E2eeState } from "./e2ee-gate.js";
import type { RuntimeDelta } from "../shared/runtime-delta.js";
import { PROJECTION_VIEWPORT_ROWS, type TerminalScreenFrame, type TerminalTransportMode } from "../shared/terminal-protocol.js";
import { DOCUMENT_RAW_CATCH_UP_BYTES } from "../shared/document-protocol.js";
import { reorderPromptIds } from "../shared/prompt-order.js";
import { completionNoticeExpiresAt, displayedStallSince, latestQueueCompletion, runnerHasActiveWork, runnerIsWorking, stalledMinutes, tabVisualState, type TabActivitySummary } from "../shared/tab-activity.js";
import { EARLIER_ANSWER_PAGE, EARLIER_PROMPT_PAGE, INITIAL_ANSWER_WINDOW, INITIAL_PROMPT_WINDOW } from "../shared/tab-window.js";
import { createPortal } from "react-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { sameTerminalSize, TerminalCursorQuietScheduler, TerminalResizeScheduler } from "./terminal-resize.js";
import { terminalInputDisposition, terminalScrollbackWheelLines, terminalSubscriptionWanted } from "./terminal-visibility.js";
import { TERMINAL_INPUT_COMPACT_TYPE, terminalInputHandle, terminalInputIsPlain } from "../shared/terminal-input.js";
import { loadTabWithRetry, retainRecentTabIds } from "./tab-load.js";
import { MOBILE_PANES, type MobilePane } from "./mobile-pane.js";
import { dialogSurvivesIndex, nextSelectedTabId, shouldAdoptIndexRevision } from "./index-sync.js";
import { applyTabMessage } from "./tab-bundle-delta.js";
import { forgetCachedTab, readCachedTab, rememberTab, retainCachedTabs, windowLimits } from "./tab-cache.js";
import { clampPaneSize, CONSOLE_WIDTH, conversationSplit, queueTerminalSplit, readPaneSize, readStoredPaneSize, workspaceSplit, writePaneSize } from "./pane-size.js";
import { onPaneDragEnd, PaneDrag, paneDragActive } from "./pane-drag.js";
import { bufferedWheelHandoff, isAtBottom, isNearTop, settleAtTail, wheelDeltaPixels, type WheelHandoffBufferState } from "./scroll-anchor.js";
import { clearPromptDraft, readPromptDraft, readSessionFormDraft, writePromptDraft, writeSessionFormDraft } from "./prompt-draft.js";
import { clampPromptComposerHeight, draggedPromptComposerHeight, rememberPromptComposerHeight, rememberedPromptComposerHeight } from "./prompt-composer-resize.js";
import { promptActionsNeedOwnRow } from "./prompt-row-layout.js";
import { autoSizedHeight, readTextareaMetrics } from "./textarea-autosize.js";
import { createInputCoalescer } from "./input-coalescer.js";
import { applyIndexDelta } from "../shared/index-delta.js";
import { applyProjectionFrame, projectionScreenToAnsi, type ProjectionScreenState } from "./terminal-projection.js";
import { resolveAutomaticTerminalTransport } from "./terminal-preference.js";
import { altArrowSequence, terminalShortcutInput } from "./terminal-shortcut.js";
import { createConnectionAlarm, reconnectDelay } from "./socket-retry.js";
import { forgetCachedTerminal, readCachedProjection, readCachedRawTerminal, readCachedRenderedTerminal, rememberProjection, rememberRawTerminal, rememberRenderedTerminal, retainCachedTerminals } from "./terminal-cache.js";
import {
  createI18n,
  I18nContext,
  PromptorApiError,
  promptStatusLabel,
  runnerLabel,
  serviceStateLabel,
  terminalStateLabel,
  useI18n,
  type Locale,
} from "./i18n.js";
import { api, jsonBody, promptorToken as token } from "./api-client.js";
import { downloadConversationMarkdown } from "./conversation-export.js";
import { MarkdownView, preloadMarkdownView } from "./markdown-view.js";
import { DocumentView, useDocumentContent, useDocumentViewer, type DocumentOpenIntent } from "./document-viewer.js";
import { documentTransportFor } from "./document-loader.js";
import { scheduleDocumentNoticeDismissal } from "./document-notice.js";
import { DeviceContext, deviceFor, homeDevice, setHomeDeviceId, splitTabKey, useDevice, type Device } from "./device.js";
import { RemoteDeviceSync, initialRemoteState, unlockWithPassphrase, type RemoteDeviceState } from "./remote-device.js";
import { FEDERATION_OFF_VIEW, FederationClose, type DirectoryDevice, type FederationView } from "../shared/federation-protocol.js";
import { insertCommonPrompt, type DraftSelection } from "./prompt-insertion.js";
import { placeGroupAfter, placeTab } from "./navigation-placement.js";
import { LazyDialogBoundary } from "./lazy-dialog-boundary.js";

/** How many keystrokes to hold while a terminal subscription is away. */
const HELD_INPUT_KEYSTROKES = 32;

const TimerDialog = lazy(async () => ({ default: (await import("./timer-dialog.js")).TimerDialog }));
const CommonPromptDialog = lazy(async () => ({ default: (await import("./common-prompt-dialog.js")).CommonPromptDialog }));
const FederationDialog = lazy(async () => ({ default: (await import("./federation-dialog.js")).FederationDialog }));

/**
 * Sockets this screen closed on purpose -- leaving a tab, switching transport,
 * unmounting. A WebSocket reports an error for any abnormal close, including
 * one we asked for, and that error arrives a tick later: long enough for the
 * reader to have switched back and for the "is this tab still active" guard to
 * read true again. Marking the socket is the only account of intent that
 * survives that gap.
 */
const deliberateCloses = new WeakSet<WebSocket>();

function closeSocketQuietly(socket: WebSocket | null): void {
  if (!socket) return;
  deliberateCloses.add(socket);
  try { socket.close(); } catch { /* already gone */ }
}


let promptCompletionAudioContext: AudioContext | null = null;

function getPromptCompletionAudioContext(): AudioContext | null {
  if (promptCompletionAudioContext) return promptCompletionAudioContext;
  const AudioContextConstructor = window.AudioContext ?? (window as any).webkitAudioContext;
  if (!AudioContextConstructor) return null;
  try { promptCompletionAudioContext = new AudioContextConstructor(); }
  catch { return null; }
  return promptCompletionAudioContext;
}

async function primePromptCompletionSound(): Promise<void> {
  const context = getPromptCompletionAudioContext();
  if (context?.state === "suspended") await context.resume().catch(() => undefined);
}

async function playPromptCompletionSound(): Promise<void> {
  const context = getPromptCompletionAudioContext();
  if (!context) return;
  if (context.state === "suspended") await context.resume().catch(() => undefined);
  if (context.state !== "running") return;
  const start = context.currentTime + .01;
  const tone = (frequency: number, offset: number, duration: number, volume: number) => {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(frequency, start + offset);
    gain.gain.setValueAtTime(.0001, start + offset);
    gain.gain.exponentialRampToValueAtTime(volume, start + offset + .012);
    gain.gain.exponentialRampToValueAtTime(.0001, start + offset + duration);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(start + offset);
    oscillator.stop(start + offset + duration + .02);
  };
  tone(784, 0, .09, .045);
  tone(1_046.5, .072, .15, .04);
}

/** Dialogs about one machine's navigation. No `deviceId` means the machine serving this page. */
type TreeDialog =
  | { kind: "rename-tab"; tabId: string; initialValue: string }
  | { kind: "rename-group"; groupId: string; initialValue: string }
  | { kind: "delete-tab"; tabId: string; name: string }
  | { kind: "delete-group"; groupId: string; name: string; tabCount: number };
type AppDialog = ({ kind: "group" } | TreeDialog) & { deviceId?: string };

const COLLAPSED_DEVICES_KEY = "promptor.devices.collapsed";

/** Which device sections this browser folded. A per-browser convenience, so it may be absent. */
function readCollapsedDevices(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(COLLAPSED_DEVICES_KEY) ?? "{}") ?? {}; } catch { return {}; }
}

function writeCollapsedDevices(value: Record<string, boolean>): void {
  try { localStorage.setItem(COLLAPSED_DEVICES_KEY, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

export function App() {
  const [index, setIndex] = useState<IndexFile | null>(null);
  const indexRef = useRef<IndexFile | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [service, setService] = useState<any>(null);
  const [rawError, setError] = useState<unknown | null>(null);
  useEffect(() => scheduleDocumentNoticeDismissal(rawError, () => {
    setError((current: unknown) => current === rawError ? null : current);
  }), [rawError]);
  // A call refused for want of the key is not a problem to report: the unlock
  // prompt is already on screen saying exactly that, and a toast beside it
  // would only make a barrier working as intended look like a fault.
  const error = rawError instanceof PromptorApiError && rawError.code === "E2EE_LOCKED" ? null : rawError;
  const [e2ee, setE2ee] = useState<E2eeState>(e2eeState);
  const [kdf, setKdf] = useState<{ salt: string; iterations: number } | null>(null);
  useEffect(() => observeE2ee(setE2ee), []);
  // Says that something changed which leaves no other mark on the page --
  // turning encryption on or off changes no visible control, only what crosses
  // the network, so without this the reader has no way to know it took.
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6_000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [retainedTabIds, setRetainedTabIds] = useState<string[]>([]);
  const [viewRefreshNonces, setViewRefreshNonces] = useState<Record<string, number>>({});
  const [dialog, setDialog] = useState<AppDialog | null>(null);
  const [clock, setClock] = useState(() => new Date());
  const [activities, setActivities] = useState<Record<string, TabActivitySummary>>({});
  const [recentCompletionExpiries, setRecentCompletionExpiries] = useState<Record<string, number>>({});
  // The console width lives on the element, not in state: dragging this divider
  // changes how many columns the terminal has, and a render per pointer event
  // put that cost on every frame of the gesture. See pane-drag.ts.
  const consoleWidthRef = useRef(readPaneSize(CONSOLE_WIDTH));
  const appShell = useRef<HTMLDivElement | null>(null);
  const consoleDrag = useRef<PaneDrag | null>(null);
  const applyConsoleWidth = useCallback((width: number) => {
    consoleWidthRef.current = width;
    appShell.current?.style.setProperty("grid-template-columns", `${width}px 7px minmax(0, 1fr)`);
  }, []);
  // A ref callback rather than a style prop, so no later render can put the
  // pre-drag width back. It runs on mount, which is where the stored width is
  // applied; nothing else ever changes it.
  const appShellRef = useCallback((node: HTMLDivElement | null) => {
    appShell.current = node;
    applyConsoleWidth(consoleWidthRef.current);
  }, [applyConsoleWidth]);
  // Highest index revision already applied, so a replayed or out-of-order push
  // cannot roll the sidebar back to an older shape.
  const appliedRevision = useRef(-1);
  const navigationBusy = useRef(false);
  // Other machines in this workspace (docs/MULTI_DEVICE_FEDERATION_IMPLEMENTATION.md §9).
  // Off means a list of none, and everything below renders as it always has.
  const [federation, setFederation] = useState<FederationView>(FEDERATION_OFF_VIEW);
  const [remoteStates, setRemoteStates] = useState<Record<string, RemoteDeviceState>>({});
  const [collapsedDevices, setCollapsedDevices] = useState<Record<string, boolean>>(readCollapsedDevices);
  const [unlockDeviceId, setUnlockDeviceId] = useState<string | null>(null);
  const [federationDialog, setFederationDialog] = useState<"unmounted" | "open" | "closed">("unmounted");
  const applyFederation = useCallback((view: FederationView) => {
    setHomeDeviceId(view.selfId);
    setFederation(view);
  }, []);
  const completionTimers = useRef(new Map<string, number>());
  const completionExpiries = useRef(new Map<string, number>());
  const locale: Locale = index?.ui.locale ?? "zh-CN";
  const i18n = useMemo(() => createI18n(locale), [locale]);
  const { t } = i18n;
  const markRecentCompletion = useCallback((tabId: string, completedAt: string | null, audible: boolean) => {
    const expiresAt = completionNoticeExpiresAt(completedAt);
    if (audible) void playPromptCompletionSound();
    if (!expiresAt || expiresAt <= Date.now()) return;
    const effectiveExpiry = Math.max(expiresAt, completionExpiries.current.get(tabId) ?? 0);
    completionExpiries.current.set(tabId, effectiveExpiry);
    const oldTimer = completionTimers.current.get(tabId);
    if (oldTimer !== undefined) window.clearTimeout(oldTimer);
    setRecentCompletionExpiries((current) => ({ ...current, [tabId]: effectiveExpiry }));
    const timer = window.setTimeout(() => {
      if (completionExpiries.current.get(tabId) !== effectiveExpiry) return;
      completionExpiries.current.delete(tabId);
      completionTimers.current.delete(tabId);
      setRecentCompletionExpiries((current) => {
        if (current[tabId] !== effectiveExpiry) return current;
        const next = { ...current };
        delete next[tabId];
        return next;
      });
    }, Math.max(0, effectiveExpiry - Date.now()));
    completionTimers.current.set(tabId, timer);
  }, []);

  // Applies a navigation index from either source — this page's own fetch or a
  // push telling us another viewer changed something — through one path, so a
  // remote rename lands exactly like a local one.
  const adoptIndex = useCallback((next: IndexFile) => {
    if (!shouldAdoptIndexRevision(next.revision, appliedRevision.current)) return;
    appliedRevision.current = next.revision;
    // The socket effect does not re-run when the index changes, so an index
    // delta has to read the current one from a ref rather than from state.
    indexRef.current = next;
    // Pane widths are deliberately absent here: they live in this browser's own
    // storage, so a push from another viewer never resizes what you are using.
    setIndex(next);
    const tabIds = next.tabs.map((tab) => tab.id);
    const groupIds = next.groups.map((group) => group.id);
    setSelectedId((current) => current && splitTabKey(current).deviceId ? current : nextSelectedTabId(current, tabIds));
    setDialog((current) => current?.deviceId || dialogSurvivesIndex(current, tabIds, groupIds) ? current : null);
  }, []);

  const adoptNavigation = useCallback((navigation: { index: IndexFile; activities: Record<string, TabActivitySummary> }) => {
    adoptIndex(navigation.index);
    setActivities(navigation.activities);
    for (const [tabId, activity] of Object.entries(navigation.activities)) {
      markRecentCompletion(tabId, activity.lastQueueCompletedAt, false);
    }
  }, [adoptIndex, markRecentCompletion]);

  const loadFederation = useCallback(async () => {
    // The directory is encrypted too. Without it, no member can load its own saved key.
    try { applyFederation(await api<FederationView>("/api/federation")); } catch { /* older server or offline */ }
  }, [applyFederation]);

  const refresh = useCallback(async () => {
    try {
      const data = await api<{ index: IndexFile | null; activities: Record<string, TabActivitySummary> | null; app: any; e2ee?: { required: boolean; fingerprint?: string; salt?: string; iterations?: number } }>("/api/bootstrap");
      await applyRequirement(data.e2ee);
      setE2ee(e2eeState());
      setKdf(data.e2ee?.required ? { salt: data.e2ee.salt ?? "", iterations: data.e2ee.iterations ?? 0 } : null);
      // A page that must prove a key is not sent the conversation list in the
      // clear; it arrives sealed once the key is proved (the effect below).
      if (data.index && data.activities) adoptNavigation({ index: data.index, activities: data.activities });
      else if (e2eeState().proved) adoptNavigation(await api("/api/navigation"));
      setService(data.app);
      setError(null);
      if (!data.e2ee?.required || e2eeState().proved) await loadFederation();
    } catch (reason) { setError(reason); }
  }, [adoptNavigation, loadFederation]);

  useEffect(() => { void refresh(); }, [refresh]);
  // The moment a key is proved, read what bootstrap withheld. The navigation
  // socket also replays the index then, but the queue lights have only this.
  useEffect(() => {
    if (!e2ee.required || !e2ee.proved) return;
    void loadFederation();
    api<{ index: IndexFile; activities: Record<string, TabActivitySummary> }>("/api/navigation")
      .then(adoptNavigation, (reason) => setError(reason));
  }, [e2ee.required, e2ee.proved, adoptNavigation, loadFederation]);
  // Off the critical path, but not left until the reader scrolls to an
  // answer: asked for once the page is painted and usable.
  useEffect(() => { preloadMarkdownView(); }, []);
  useEffect(() => { if (index) document.documentElement.dataset.theme = index.ui.theme; }, [index?.ui.theme]);
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  useEffect(() => {
    const prime = () => { void primePromptCompletionSound(); };
    document.addEventListener("pointerdown", prime, { once: true });
    document.addEventListener("keydown", prime, { once: true });
    return () => {
      document.removeEventListener("pointerdown", prime);
      document.removeEventListener("keydown", prime);
    };
  }, []);
  useEffect(() => () => {
    for (const timer of completionTimers.current.values()) window.clearTimeout(timer);
    completionTimers.current.clear();
    completionExpiries.current.clear();
  }, []);

  // Every conversation this page knows, on every machine: the plain id at
  // home, `<deviceId>/<tabId>` elsewhere. Caches and retained views are
  // pruned against this, so a removed machine takes its caches with it.
  const tabIdsKey = useMemo(() => {
    const keys = (index?.tabs ?? []).map((tab) => tab.id);
    for (const [deviceId, state] of Object.entries(remoteStates)) {
      for (const tab of state.index?.tabs ?? []) keys.push(`${deviceId}/${tab.id}`);
    }
    return keys.sort().join(",");
  }, [index, remoteStates]);
  useEffect(() => {
    const validIds = new Set(tabIdsKey ? tabIdsKey.split(",") : []);
    // Cached conversation records outlive the mounted views, so a deleted
    // conversation has to be dropped here or it would keep its bytes for the
    // life of the page.
    retainCachedTabs(validIds);
    retainCachedTerminals(validIds);
    setRetainedTabIds((current) => {
      const next = retainRecentTabIds(current, selectedId, validIds);
      return next.length === current.length && next.every((tabId, index) => tabId === current[index]) ? current : next;
    });
  }, [selectedId, tabIdsKey]);
  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let retryTimer: number | null = null;
    const protocol = location.protocol === "https:" ? "wss" : "ws";
    const connect = () => {
      if (disposed) return;
      const live = new WebSocket(`${protocol}://${location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ""}`);
      socket = live;
      // Encrypted frames are binary; without this they arrive as Blobs.
      live.binaryType = "arraybuffer";
      const sendSubscribe = () => gateSend(live, JSON.stringify({
        type: "subscribe",
        // Every conversation, present and future, without naming them. Listing
        // the ids made this 2.9 KB and tied the socket's life to the tab list,
        // so creating a conversation tore it down and reconnected it.
        allTabs: true,
        snapshots: false,
        details: false,
        // Only this socket wants navigation pushes; the per-tab terminal
        // sockets would just receive copies they have no use for.
        index: true,
        // What this page already holds. Every subscribe used to be answered
        // with the whole index -- and a subscribe is far more often a tab
        // change or a reconnect than a navigation change anyone made.
        indexRevision: indexRef.current?.revision ?? null,
      }));
      // Everything sent before the handshake finished was refused, this
      // subscribe included, so it is sent again the moment the far end says
      // the key is right.
      attachSocket(live, sendSubscribe);
      live.onopen = sendSubscribe;
      live.onmessage = async (event) => {
        // The gate answers challenges, opens sealed frames, and hands back
        // only what this page has business reading.
        const message = await gateReceive(live, event.data);
        if (!message) return;
        const tabId = typeof message.tabId === "string" ? message.tabId : "";
        // This socket keeps only three fields, so a delta without a runner
        // section says exactly what it needs to know: they did not move.
        const runnerSection = message.type === "runner.changed"
          ? (message.runner as RuntimeFile | undefined)?.runner ?? (message.delta as RuntimeDelta | undefined)?.runner
          : undefined;
        if (runnerSection && tabId) {
          setActivities((current) => ({
            ...current,
            [tabId]: {
              runnerState: runnerSection.state,
              desiredState: runnerSection.desiredState,
              activePromptId: runnerSection.activePromptId,
              activeTurnId: runnerSection.activeTurnId,
              lastQueueCompletedAt: current[tabId]?.lastQueueCompletedAt ?? null,
            },
          }));
        } else if ((message.type === "answer.activity" || message.type === "answer.added") && tabId && (["queue", "timer"].includes(message.origin) || ["queue", "timer"].includes(message.answer?.origin)) && (message.status === "completed" || message.answer?.status === "completed")) {
          const completedAt = String(message.completedAt ?? message.answer?.completedAt ?? message.answer?.recordedAt ?? "");
          setActivities((current) => ({
            ...current,
            [tabId]: {
              runnerState: current[tabId]?.runnerState ?? "paused",
              desiredState: current[tabId]?.desiredState ?? "paused",
              activePromptId: current[tabId]?.activePromptId ?? null,
              activeTurnId: current[tabId]?.activeTurnId ?? null,
              lastQueueCompletedAt: completedAt,
            },
          }));
          markRecentCompletion(tabId, completedAt, true);
        } else if (message.type === "federation.changed" && message.federation) {
          applyFederation(message.federation as FederationView);
        } else if (message.type === "service.changed") {
          setService((current: any) => ({ ...(current ?? {}), codex: message.codex }));
        } else if (message.type === "index.changed") {
          if (message.index) adoptIndex(message.index as IndexFile);
          else if (message.delta) {
            // A delta that does not line up with what this page holds cannot be
            // applied halfway. Re-subscribing is the existing path that replays
            // the whole index, so ask for that instead of guessing.
            const next = indexRef.current ? applyIndexDelta(indexRef.current, message.delta) : null;
            if (next) adoptIndex(next);
            // Deliberately without indexRevision: this page has just proved
            // it cannot line up with what the server holds, so it wants the
            // whole index, which is the one thing that always applies. Still
            // `allTabs`, or this re-subscribe would silently drop every
            // tab's lights until the next reconnect.
            else gateSend(live, JSON.stringify({ type: "subscribe", allTabs: true, index: true, snapshots: false, details: false, terminals: {} }));
          }
        }
      };
      live.onclose = (event) => {
        socket = null;
        noteSocketClosed(event.code);
        // The key changed, or encryption was turned off, on the machine at the
        // other end. What this page holds is stale either way, and bootstrap is
        // the one route that is never sealed -- so ask it before reconnecting.
        if (event.code === KEY_CHANGED_CLOSE_CODE) void refresh();
        if (!disposed) retryTimer = window.setTimeout(connect, 1_000);
      };
    };
    connect();
    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      socket?.close();
    };
  }, [adoptIndex, applyFederation, markRecentCompletion, refresh]);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const updatePreferences = useCallback(async (patch: Partial<IndexFile["ui"]>) => {
    setIndex((current) => {
      const next = current ? { ...current, ui: { ...current.ui, ...patch } } : current;
      indexRef.current = next;
      return next;
    });
    try { adoptIndex(await api<IndexFile>("/api/preferences", { method: "PATCH", body: JSON.stringify(patch) })); }
    catch (reason) { setError(reason); await refresh(); }
  }, [adoptIndex, refresh]);

  useEffect(() => {
    const move = (event: MouseEvent) => {
      consoleDrag.current?.move(clampPaneSize(Math.min(window.innerWidth * .46, event.clientX), CONSOLE_WIDTH));
    };
    const up = () => { consoleDrag.current?.end(); consoleDrag.current = null; };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      up();
    };
    // Refs and module-level helpers only: the drag listeners never need rebinding.
  }, []);

  /** A tab key back to its machine and conversation, or null if this page does not know it (yet). */
  const resolveTab = (key: string | null): { key: string; device: Device; tab: TabMeta } | null => {
    if (!key) return null;
    const { deviceId, tabId } = splitTabKey(key);
    if (!deviceId) {
      const tab = index?.tabs.find((entry) => entry.id === tabId);
      return tab ? { key, device: homeDevice(), tab } : null;
    }
    const tab = remoteStates[deviceId]?.index?.tabs.find((entry) => entry.id === tabId);
    return tab ? { key, device: deviceFor(deviceId), tab } : null;
  };
  const selectedEntry = resolveTab(selectedId);
  const selected = selectedEntry?.tab ?? null;
  const devicesListed = federation.devices;
  const multiDevice = devicesListed.length > 1;
  const remoteDevices = useMemo(() => devicesListed.filter((device) => device.id !== federation.selfId), [devicesListed, federation.selfId]);
  const homeVersion = devicesListed.find((device) => device.id === federation.selfId)?.version ?? null;
  // A machine that leaves the list takes its state with it.
  useEffect(() => {
    const listed = new Set(devicesListed.map((device) => device.id));
    setRemoteStates((current) => {
      const kept = Object.entries(current).filter(([id]) => listed.has(id));
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
  }, [devicesListed]);
  // A machine that comes back refreshes the views open on it: what they show
  // was read before it went away, and nothing else tells them to look again.
  const previouslyOnline = useRef<Record<string, boolean>>({});
  useEffect(() => {
    const revived = new Set<string>();
    for (const device of devicesListed) {
      if (previouslyOnline.current[device.id] === false && device.online) revived.add(device.id);
      previouslyOnline.current[device.id] = device.online;
    }
    if (!revived.size) return;
    setViewRefreshNonces((current) => {
      const next = { ...current };
      for (const key of retainedTabIds) {
        const { deviceId } = splitTabKey(key);
        if (deviceId && revived.has(deviceId)) next[key] = (next[key] ?? 0) + 1;
      }
      return next;
    });
  }, [devicesListed, retainedTabIds]);
  const updateRemote = useCallback((deviceId: string, change: (current: RemoteDeviceState) => RemoteDeviceState) => {
    setRemoteStates((current) => ({ ...current, [deviceId]: change(current[deviceId] ?? initialRemoteState(deviceFor(deviceId))) }));
  }, []);
  // One handler per machine for the life of the page: a view's callbacks
  // depend on it, and a new function each render would reload the view.
  const remoteBundleHandlers = useRef(new Map<string, (bundle: TabBundle) => void>());
  const remoteBundleHandler = (deviceId: string) => {
    let handler = remoteBundleHandlers.current.get(deviceId);
    if (!handler) {
      handler = (bundle: TabBundle) => updateRemote(deviceId, (current) => {
        if (!current.index) return current;
        const existing = current.index.tabs.find((tab) => tab.id === bundle.tab.id);
        const tabs = existing && existing.updatedAt !== bundle.tab.updatedAt
          ? current.index.tabs.map((tab) => tab.id === bundle.tab.id ? bundle.tab : tab)
          : current.index.tabs;
        return {
          ...current,
          index: tabs === current.index.tabs ? current.index : { ...current.index, tabs },
          activities: {
            ...current.activities,
            [bundle.tab.id]: {
              runnerState: bundle.runtime.runner.state,
              desiredState: bundle.runtime.runner.desiredState,
              activePromptId: bundle.runtime.runner.activePromptId,
              activeTurnId: bundle.runtime.runner.activeTurnId,
              lastQueueCompletedAt: latestQueueCompletion(bundle.prompts.prompts),
            },
          },
        };
      });
      remoteBundleHandlers.current.set(deviceId, handler);
    }
    return handler;
  };
  /** Every machine still waiting for a key, with what is needed to derive one for it. */
  const lockedDevices = () => {
    const list: Array<{ device: Device; kdf: { salt: string; iterations: number } | null }> = [];
    if (e2ee.required && !e2ee.proved) list.push({ device: homeDevice(), kdf });
    for (const entry of remoteDevices) {
      const state = remoteStates[entry.id];
      if (state?.e2ee.required && !state.e2ee.proved) list.push({ device: deviceFor(entry.id), kdf: state.kdf });
    }
    return list;
  };
  const unlockAll = async (passphrase: string) => (await unlockWithPassphrase(passphrase, lockedDevices())) > 0;
  /** Whether a machine can take a change now: listed as online and not waiting for its key. */
  const deviceWritable = (device: Device) => {
    if (device.home) return true;
    const state = remoteStates[device.id];
    return Boolean(devicesListed.find((entry) => entry.id === device.id)?.online) && !(state?.e2ee.required && !state.e2ee.proved);
  };
  // The sidebar's own buttons act on the selected conversation's machine
  // (docs/MULTI_DEVICE_FEDERATION_IMPLEMENTATION.md §9.3), so they say which
  // one, and wait while it cannot be reached.
  const defaultTarget = selectedEntry?.device ?? homeDevice();
  const defaultTargetWritable = deviceWritable(defaultTarget);
  const defaultTargetName = multiDevice ? devicesListed.find((entry) => entry.id === (defaultTarget.home ? federation.selfId : defaultTarget.id))?.name ?? null : null;
  const unlockTarget = unlockDeviceId ? remoteStates[unlockDeviceId] : null;
  useEffect(() => {
    if (unlockDeviceId && (!unlockTarget || unlockTarget.e2ee.proved || !unlockTarget.e2ee.required)) setUnlockDeviceId(null);
  }, [unlockDeviceId, unlockTarget]);
  const toggleDeviceCollapsed = (deviceId: string) => setCollapsedDevices((current) => {
    const next = { ...current, [deviceId]: !current[deviceId] };
    writeCollapsedDevices(next);
    return next;
  });
  const remoteCall = async (device: Device, url: string, method: string, body: unknown) => {
    try { await device.api(url, { method, body: JSON.stringify(body) }); }
    catch (reason) { setError(reason); }
  };
  /** Reorder on another machine: shown at once, then saved there; its socket brings back the truth. */
  const persistRemoteNavigation = async (device: Device, nextGroups: Group[], nextTabs: TabMeta[]) => {
    updateRemote(device.id, (current) => current.index ? { ...current, index: { ...current.index, groups: nextGroups, tabs: nextTabs } } : current);
    const groupIds = [...nextGroups].sort((a, b) => a.order - b.order).map((group) => group.id);
    const sections = [
      ...groupIds.map((groupId) => ({ groupId, tabIds: orderedTabIds(nextTabs, groupId) })),
      { groupId: null, tabIds: orderedTabIds(nextTabs, null) },
    ];
    await remoteCall(device, "/api/navigation/order", "PUT", { groupIds, sections });
  };
  const applyTabBundle = useCallback((bundle: TabBundle) => {
    setIndex((current) => {
      if (!current) return current;
      const existing = current.tabs.find((tab) => tab.id === bundle.tab.id);
      if (!existing || existing.updatedAt === bundle.tab.updatedAt) return current;
      return { ...current, tabs: current.tabs.map((tab) => tab.id === bundle.tab.id ? bundle.tab : tab) };
    });
    setActivities((current) => ({
      ...current,
      [bundle.tab.id]: {
        runnerState: bundle.runtime.runner.state,
        desiredState: bundle.runtime.runner.desiredState,
        activePromptId: bundle.runtime.runner.activePromptId,
        activeTurnId: bundle.runtime.runner.activeTurnId,
        lastQueueCompletedAt: latestQueueCompletion(bundle.prompts.prompts),
      },
    }));
  }, []);
  const retainedTabs = useMemo(() => {
    const validKeys = new Set(tabIdsKey ? tabIdsKey.split(",") : []);
    return retainRecentTabIds(retainedTabIds, selectedId, validKeys)
      .map((key) => resolveTab(key))
      .filter((entry): entry is { key: string; device: Device; tab: TabMeta } => entry !== null);
    // resolveTab reads index and remoteStates, which tabIdsKey follows.
  }, [tabIdsKey, index, remoteStates, retainedTabIds, selectedId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Which tab is currently the encryption switch, if any. There can only be
  // one, so every other tab's session panel needs to know it is taken.
  const encryptionTabId = useMemo(
    () => index?.tabs.find((tab) => tab.session.provider === "e2ee" && tab.session.state === "ready")?.id ?? null,
    [index],
  );
  // On a phone the four desktop panes become four full-screen pages, chosen
  // from the bar at the bottom. The attribute drives the layout and is inert
  // above the CSS breakpoint.
  const [mobilePane, setMobilePane] = useState<MobilePane>("console");
  const revealDocumentPane = useCallback(() => {
    // Match the layout, not the device or the connection. Only a paged layout
    // hides the viewer, and a later network reply must never steal navigation.
    if (window.matchMedia("(max-width: 640px)").matches) setMobilePane("terminal");
  }, []);
  // Picking a conversation from the console is a request to go read it, so the
  // phone follows the tap to the conversation page instead of staying on a
  // list whose selection just moved off-screen.
  const openTab = (tabId: string) => { setSelectedId(tabId); setMobilePane("conversation"); };

  /**
   * A new conversation on `target`: by default the machine of the selected
   * conversation, else this page's own. Placed after the selected one when
   * that one is on the same machine.
   */
  const createTab = async (target: Device = selectedEntry?.device ?? homeDevice()) => {
    try {
      const afterTabId = selectedEntry && selectedEntry.device.id === target.id ? selectedEntry.tab.id : null;
      const tab = await target.api<TabMeta>("/api/tabs", jsonBody({ name: t("dialog.defaultConversationName"), afterTabId }));
      // Another machine's list arrives over its socket; this one's is re-read.
      if (target.home) await refresh();
      openTab(target.cacheKey(tab.id));
    }
    catch (reason) { setError(reason); }
  };

  const submitDialog = async (value: string) => {
    if (!dialog) return;
    if (dialog.kind === "delete-tab" || dialog.kind === "delete-group") return;
    const target = dialog.deviceId ? deviceFor(dialog.deviceId) : homeDevice();
    try {
      if (dialog.kind === "group") await target.api("/api/groups", jsonBody({ name: value }));
      else if (dialog.kind === "rename-tab" && value !== dialog.initialValue) await target.api(`/api/tabs/${dialog.tabId}`, { method: "PATCH", body: JSON.stringify({ name: value }) });
      else if (dialog.kind === "rename-group" && value !== dialog.initialValue) await target.api(`/api/groups/${dialog.groupId}`, { method: "PATCH", body: JSON.stringify({ name: value }) });
      setDialog(null);
      if (target.home) await refresh();
    } catch (reason) {
      setError(reason);
      throw reason;
    }
  };

  const confirmDelete = async () => {
    if (!dialog || (dialog.kind !== "delete-tab" && dialog.kind !== "delete-group")) return;
    const target = dialog.deviceId ? deviceFor(dialog.deviceId) : homeDevice();
    const sourceIndex = target.home ? index : remoteStates[target.id]?.index ?? null;
    try {
      if (dialog.kind === "delete-tab") {
        const wasEncryption = sourceIndex?.tabs.find((entry) => entry.id === dialog.tabId)?.session.provider === "e2ee";
        await target.api(`/api/tabs/${dialog.tabId}`, { method: "DELETE" });
        forgetCachedTab(target.cacheKey(dialog.tabId));
        forgetCachedTerminal(target.cacheKey(dialog.tabId));
        if (wasEncryption) setNotice(t("session.e2eeOff"));
      }
      else await target.api(`/api/groups/${dialog.groupId}`, { method: "DELETE" });
      setDialog(null);
      if (target.home) await refresh();
    } catch (reason) {
      setError(reason);
      throw reason;
    }
  };

  const persistNavigation = async (nextGroups: Group[], nextTabs: TabMeta[]) => {
    if (!index || navigationBusy.current) return;
    navigationBusy.current = true;
    setIndex({ ...index, groups: nextGroups, tabs: nextTabs });
    const groupIds = [...nextGroups].sort((a, b) => a.order - b.order).map((group) => group.id);
    const sections = [
      ...groupIds.map((groupId) => ({ groupId, tabIds: orderedTabIds(nextTabs, groupId) })),
      { groupId: null, tabIds: orderedTabIds(nextTabs, null) },
    ];
    try { adoptIndex(await api<IndexFile>("/api/navigation/order", { method: "PUT", body: JSON.stringify({ groupIds, sections }) })); }
    catch (reason) { setError(reason); await refresh(); }
    finally { navigationBusy.current = false; }
  };

  const toggleGroup = async (group: Group) => {
    try { await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ collapsed: !group.collapsed }) }); await refresh(); }
    catch (reason) { setError(reason); }
  };

  const reloadSelected = async () => {
    const tabId = selectedId;
    await refresh();
    if (tabId) setViewRefreshNonces((current) => ({ ...current, [tabId]: (current[tabId] ?? 0) + 1 }));
  };
  const homeTree = index ? <NavigationTree
    index={index}
    activities={activities}
    recentCompletions={recentCompletionExpiries}
    keyOf={homeDevice().cacheKey}
    selectedKey={selectedId}
    native={homeDevice().native}
    readOnly={false}
    onOpen={openTab}
    onDialog={setDialog}
    onToggleGroup={(group) => void toggleGroup(group)}
    onToggleUngrouped={() => void updatePreferences({ ungroupedCollapsed: !index.ui.ungroupedCollapsed })}
    onPersist={(nextGroups, nextTabs) => void persistNavigation(nextGroups, nextTabs)}
  /> : null;

  if (!index) return <I18nContext.Provider value={i18n}><div className={`loading-screen ${error ? "failed" : ""}`}>
    {error ? <div className="startup-error-mark" aria-hidden="true">!</div> : <div className="orb" />}
    <p role={error ? "alert" : undefined}>{error ? i18n.errorText(error) : t("app.loading")}</p>
    <button onClick={() => void refresh()}>{t("action.retry")}</button>
    {/* Nothing to show until the key is proved: the list itself is sealed. */}
    {e2ee.required && !e2ee.proved && kdf && <E2eeUnlock state={e2ee} onError={setError} onUnlock={unlockAll} />}
  </div></I18nContext.Provider>;

  return <I18nContext.Provider value={i18n}><div className="app-shell" ref={appShellRef} data-mobile-pane={mobilePane}>
    <aside className="sidebar" aria-label={t("aria.console")}>
      <div className="brand"><img className="brand-mark" src="/favicon.svg" alt="" aria-hidden="true" draggable={false} /><div><strong>Promptor</strong><span>{t("brand.subtitle")}</span></div></div>
      <div className="sidebar-actions"><button className="primary small" disabled={!defaultTargetWritable} title={defaultTargetName ? t("device.newConversation", { name: defaultTargetName }) : undefined} onClick={() => void createTab()}>{t("nav.newConversation")}</button><button className="icon-button" disabled={!defaultTargetWritable} title={defaultTargetName ? t("device.newGroup", { name: defaultTargetName }) : t("nav.newGroupTitle")} onClick={() => setDialog({ kind: "group", ...(defaultTarget.home ? {} : { deviceId: defaultTarget.id }) })}>{t("nav.newGroup")}</button></div>
      <div className="tab-tree">
        {!multiDevice ? homeTree : [
          // This page's own machine first; the rest in the order the hub registered them.
          devicesListed.find((device) => device.id === federation.selfId),
          ...remoteDevices,
        ].filter((device): device is DirectoryDevice => Boolean(device)).map((entry) => {
          const isHome = entry.id === federation.selfId;
          const state = isHome ? null : remoteStates[entry.id];
          const device = isHome ? homeDevice() : deviceFor(entry.id);
          const collapsed = Boolean(collapsedDevices[entry.id]);
          const locked = Boolean(state?.e2ee.required && !state.e2ee.proved);
          const status = isHome
            ? null
            : !entry.online
              ? t(federation.mode === "member" && !federation.hubReachable ? "device.unreachable" : "device.offline")
              : locked ? t("device.locked") : null;
          const versionDiffers = !isHome && Boolean(entry.version && homeVersion && entry.version !== homeVersion);
          return <section className={`device-section ${entry.online ? "" : "offline"}`} key={entry.id} aria-label={entry.name}>
            <div className="device-heading">
              <button className="collapse-button" aria-label={t(collapsed ? "nav.expand" : "nav.collapse", { name: entry.name })} onClick={() => toggleDeviceCollapsed(entry.id)}>{collapsed ? "▸" : "▾"}</button>
              <span className="device-name" title={entry.version ? `${entry.name} · ${entry.version}` : entry.name}>{entry.name}</span>
              {isHome && <span className="device-badge">{t(isLoopbackHostname(location.hostname) ? "device.local" : "device.hub")}</span>}
              {status && (locked
                ? <button className="device-status locked" onClick={() => setUnlockDeviceId(entry.id)}>{status}</button>
                : <span className="device-status">{status}</span>)}
              {versionDiffers && <span className="device-status version" title={t("device.versionHint", { theirs: entry.version ?? "", ours: homeVersion ?? "" })}>{t("device.versionMismatch")}</span>}
              <button className="device-new" title={t("device.newConversation", { name: entry.name })} aria-label={t("device.newConversation", { name: entry.name })} disabled={!entry.online || locked} onClick={() => void createTab(device)}>＋</button>
            </div>
            {!collapsed && (isHome
              ? homeTree
              : state?.index
                ? <NavigationTree index={state.index} activities={state.activities} recentCompletions={recentCompletionExpiries} keyOf={device.cacheKey} selectedKey={selectedId} native={false} readOnly={!entry.online} onOpen={(tabId) => openTab(device.cacheKey(tabId))} onDialog={(target) => setDialog({ ...target, deviceId: entry.id })} onToggleGroup={(group) => void remoteCall(device, `/api/groups/${group.id}`, "PATCH", { collapsed: !group.collapsed })} onToggleUngrouped={() => void remoteCall(device, "/api/preferences", "PATCH", { ungroupedCollapsed: !state.index!.ui.ungroupedCollapsed })} onPersist={(nextGroups, nextTabs) => void persistRemoteNavigation(device, nextGroups, nextTabs)} />
                : <div className="device-placeholder">{locked
                  ? <button className="ghost" onClick={() => setUnlockDeviceId(entry.id)}>{t("device.unlock")}</button>
                  : t(entry.online ? "device.loading" : "device.neverLoaded")}</div>)}
          </section>;
        })}
      </div>
      <div className="sidebar-footer">
        <div className="footer-bottom-row">
          <button className="footer-compact-button theme-icon-toggle" title={t(index.ui.theme === "light" ? "theme.toDark" : "theme.toLight")} aria-label={t(index.ui.theme === "light" ? "theme.toDark" : "theme.toLight")} onClick={() => void updatePreferences({ theme: index.ui.theme === "light" ? "dark" : "light" })}><ThemeIcon theme={index.ui.theme} /></button>
          <button className="footer-compact-button refresh-icon-button" title={t("footer.refresh")} aria-label={t("footer.refresh")} onClick={() => void reloadSelected()}><RefreshIcon /></button>
          {isLoopbackHostname(location.hostname) && <button className={`footer-compact-button devices-icon-button ${federation.mode !== "off" ? "active" : ""}`} title={t("federation.open")} aria-label={t("federation.open")} onClick={() => setFederationDialog("open")}><DevicesIcon /></button>}
          <div className="service-status" title={t("service.title", { state: serviceStateLabel(i18n, service?.codex?.state) })}><span className={`status-dot ${service?.codex?.state === "ready" ? "ready" : service?.codex?.state === "error" ? "error" : ""}`} /><time>{i18n.formatClock(clock)}</time></div>
          <button className="footer-compact-button locale-toggle" title={t(locale === "zh-CN" ? "language.toEnglish" : "language.toChinese")} aria-label={t(locale === "zh-CN" ? "language.toEnglish" : "language.toChinese")} onClick={() => void updatePreferences({ locale: locale === "zh-CN" ? "en" : "zh-CN" })}><span className={locale === "zh-CN" ? "active" : ""}>中</span><span aria-hidden="true">/</span><span className={locale === "en" ? "active" : ""}>En</span></button>
        </div>
      </div>
    </aside>
    <div className="console-splitter" role="separator" aria-label={t("aria.resizeConsole")} onMouseDown={() => { consoleDrag.current = new PaneDrag(consoleWidthRef.current, applyConsoleWidth, (width) => writePaneSize(CONSOLE_WIDTH, width)); }} />
    <main className="workspace" aria-label={t("aria.conversationPage")}>
      {Boolean(error) && <div className="toast error-toast">{i18n.errorText(error)}<button onClick={() => setError(null)}>×</button></div>}
      {notice && <div className="toast notice-toast" role="status">{notice}<button onClick={() => setNotice(null)}>×</button></div>}
      {e2ee.required && !e2ee.proved && kdf && <E2eeUnlock state={e2ee} onError={setError} onUnlock={unlockAll} />}
      {unlockDeviceId && unlockTarget?.kdf && <E2eeUnlock state={unlockTarget.e2ee} title={t("e2ee.unlockDevice", { name: devicesListed.find((device) => device.id === unlockDeviceId)?.name ?? "" })} onError={setError} onUnlock={unlockAll} onCancel={() => setUnlockDeviceId(null)} />}
      {remoteDevices.map((entry) => <RemoteDeviceSync key={entry.id} device={deviceFor(entry.id)} online={entry.online} onChange={updateRemote} onCompletion={markRecentCompletion} onError={setError} />)}
      {retainedTabs.map(({ key, device, tab }) => {
        // Each view takes its machine from context for its whole life.
        const remote = device.home ? null : remoteStates[device.id];
        const app = device.home ? service : remote?.app;
        const online = device.home || Boolean(devicesListed.find((entry) => entry.id === device.id)?.online);
        return <DeviceContext.Provider key={key} value={device}><TabView tab={tab} onRevealDocumentPane={revealDocumentPane} active={key === selectedId} offline={!online} refreshNonce={viewRefreshNonces[key] ?? 0} theme={index.ui.theme} projectionSupported={app?.terminal?.modes?.includes?.("projection") !== false} codexNativeTui={app?.codexConnectionMode === "pty-hooks"} encryptionTabId={device.home ? encryptionTabId : remote?.index?.tabs.find((entry) => entry.session.provider === "e2ee" && entry.session.state === "ready")?.id ?? null} onBundleChanged={device.home ? applyTabBundle : remoteBundleHandler(device.id)} onError={setError} onNotice={setNotice} /></DeviceContext.Provider>;
      })}
      {!selected && <Welcome onCreate={() => void createTab()} />}
    </main>
    <nav className="mobile-pane-bar" aria-label={t("aria.paneSwitcher")}>
      {MOBILE_PANES.map((pane) => <button key={pane} className={pane === mobilePane ? "active" : ""} aria-current={pane === mobilePane ? "page" : undefined} onClick={() => setMobilePane(pane)}>{t(`pane.${pane}`)}</button>)}
    </nav>
    <Suspense fallback={null}>{federationDialog !== "unmounted" && <FederationDialog open={federationDialog === "open"} onClose={() => setFederationDialog("closed")} onError={setError} />}</Suspense>
    {dialog && (dialog.kind === "delete-tab" || dialog.kind === "delete-group" ? <ConfirmDialog
      title={t(dialog.kind === "delete-tab" ? "dialog.deleteConversation" : "dialog.deleteGroup")}
      message={dialog.kind === "delete-tab" ? t("dialog.deleteConversationMessage", { name: dialog.name }) : t("dialog.deleteGroupMessage", { name: dialog.name, count: dialog.tabCount })}
      confirmLabel={t("action.delete")}
      onCancel={() => setDialog(null)}
      onConfirm={confirmDelete}
    /> : <TextDialog
      key={dialog.kind === "group" ? "group" : dialog.kind === "rename-tab" ? `rename-tab-${dialog.tabId}` : `rename-group-${dialog.groupId}`}
      title={t(dialog.kind === "group" ? "dialog.newGroup" : dialog.kind === "rename-tab" ? "dialog.renameConversation" : "dialog.renameGroup")}
      label={t(dialog.kind === "rename-tab" ? "dialog.conversationName" : "dialog.groupName")}
      initialValue={dialog.kind === "group" ? t("dialog.defaultGroupName") : dialog.initialValue}
      confirmLabel={t(dialog.kind === "group" ? "action.create" : "action.save")}
      onCancel={() => setDialog(null)}
      onConfirm={submitDialog}
    />)}
  </div></I18nContext.Provider>;
}

function ThemeIcon({ theme }: { theme: "light" | "dark" }) {
  return theme === "light"
    ? <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.2 15.3A8.5 8.5 0 0 1 8.7 3.8 8.5 8.5 0 1 0 20.2 15.3Z" /></svg>
    : <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>;
}

function RefreshIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" /></svg>;
}

function KeyInputIcon() {
  return <svg className="terminal-key-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5.5" width="14" height="12" rx="2" /><path d="M5.5 9h1M9.5 9h1M13.5 9h1M5.5 12h1M9.5 12h1M13.5 12h1M6 15h7" /><path d="m19 10 2 2 2-2" /></svg>;
}

function ConfirmDialog({ title, message, confirmLabel, onCancel, onConfirm }: { title: string; message: string; confirmLabel: string; onCancel: () => void; onConfirm: () => Promise<void> }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    try { await onConfirm(); } catch { /* parent displays the API error */ }
    finally { setBusy(false); }
  };
  return <div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onCancel(); }}>
    <div className="text-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-dialog-title" onKeyDown={(event) => { if (event.key === "Escape" && !busy) onCancel(); }}>
      <h3 id="confirm-dialog-title">{title}</h3><p className="confirm-copy">{message}</p>
      <div className="dialog-actions"><button type="button" className="ghost" disabled={busy} onClick={onCancel}>{t("action.cancel")}</button><button type="button" className="danger-action" disabled={busy} onClick={() => void confirm()}>{busy ? t("action.processing") : confirmLabel}</button></div>
    </div>
  </div>;
}

function TextDialog({ title, label, initialValue, confirmLabel, multiline = false, onCancel, onConfirm }: { title: string; label: string; initialValue: string; confirmLabel: string; multiline?: boolean; onCancel: () => void; onConfirm: (value: string) => Promise<void> }) {
  const { t } = useI18n();
  const [value, setValue] = useState(initialValue);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try { await onConfirm(trimmed); } catch { /* parent displays the API error */ }
    finally { setBusy(false); }
  };
  return <div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onCancel(); }}>
    <form className="text-dialog" role="dialog" aria-modal="true" aria-labelledby="text-dialog-title" onSubmit={(event) => void submit(event)} onKeyDown={(event) => { if (event.key === "Escape" && !busy) onCancel(); }}>
      <h3 id="text-dialog-title">{title}</h3><label htmlFor="text-dialog-value">{label}</label>
      {multiline ? <textarea id="text-dialog-value" autoFocus rows={7} value={value} onChange={(event) => setValue(event.target.value)} /> : <input id="text-dialog-value" autoFocus value={value} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setValue(event.target.value)} />}
      <div className="dialog-actions"><button type="button" className="ghost" disabled={busy} onClick={onCancel}>{t("action.cancel")}</button><button type="submit" className="primary" disabled={busy || !value.trim()}>{busy ? t("action.processing") : confirmLabel}</button></div>
    </form>
  </div>;
}

function RowActionsMenu({ subject, deleteTitle, deleteDisabled, onEdit, onDelete }: { subject: string; deleteTitle?: string; deleteDisabled?: boolean; onEdit: () => void; onDelete: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const positionMenu = () => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = 116;
    const height = 82;
    const gap = 4;
    const top = rect.bottom + gap + height <= window.innerHeight - 8 ? rect.bottom + gap : Math.max(8, rect.top - height - gap);
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width));
    setPosition({ top, left });
  };
  useEffect(() => {
    if (!open) return;
    const focusFrame = requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus());
    const dismiss = () => setOpen(false);
    const outsidePointer = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !menuRef.current?.contains(target)) dismiss();
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismiss();
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", outsidePointer);
    document.addEventListener("keydown", keyDown);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", outsidePointer);
      document.removeEventListener("keydown", keyDown);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [open]);
  const run = (action: () => void) => {
    setOpen(false);
    action();
  };
  return <span className="row-actions-anchor" onMouseDown={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
    <button ref={buttonRef} type="button" className="row-actions-button" aria-label={t("menu.moreFor", { subject })} aria-haspopup="menu" aria-expanded={open} title={t("menu.more")} draggable={false} onClick={(event) => { event.stopPropagation(); if (!open) positionMenu(); setOpen((value) => !value); }}>⋮</button>
    {open && createPortal(<div ref={menuRef} className="row-actions-menu" role="menu" aria-label={t("menu.actionsFor", { subject })} style={position} onPointerDown={(event) => event.stopPropagation()} onKeyDown={(event) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const direction = event.key === "ArrowDown" ? 1 : -1;
      items[(current + direction + items.length) % items.length]?.focus();
    }}><button type="button" role="menuitem" onClick={() => run(onEdit)}>{t("menu.edit")}</button><button type="button" role="menuitem" className="danger" title={deleteTitle} disabled={deleteDisabled} onClick={() => { if (!deleteDisabled) run(onDelete); }}>{t("menu.delete")}</button></div>, document.body)}
  </span>;
}

function ConsoleTabRow({ tab, native, readOnly, activity, recentlyCompleted, selected, dropTarget, onClick, onRename, onDelete, onDragStart, onDragEnd, onDragOver, onDrop }: { tab: TabMeta; native: boolean; readOnly: boolean; activity?: TabActivitySummary; recentlyCompleted: boolean; selected: boolean; dropTarget: boolean; onClick: () => void; onRename: () => void; onDelete: () => void; onDragStart: (event: DragEvent<HTMLDivElement>) => void; onDragEnd: () => void; onDragOver: () => boolean; onDrop: () => void }) {
  const { t } = useI18n();
  const visualState = tabVisualState(tab.session.state, activity);
  // The encryption switch is set from the machine itself, so it is unset from
  // there too: a remote page that could delete it would be taking encryption
  // away from everyone, from the far side of the thing it protects.
  const encryptionLocked = tab.session.provider === "e2ee" && !native;
  const tabStatus = visualState === "closed"
    ? t("tab.closed")
    : visualState === "running"
      ? t("tab.running")
      : visualState === "idle"
        ? t("tab.idle")
        : visualState === "error"
          ? t("tab.error")
          : t("tab.unconfigured");
  return <div className={`tab-row ${selected ? "selected" : ""} ${dropTarget ? "navigation-drop-target" : ""}`} data-provider={tab.session.provider} draggable={!readOnly} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragOver={(event) => { if (!onDragOver()) return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; }} onDrop={(event) => { event.preventDefault(); event.stopPropagation(); onDrop(); }}>
    <span className="console-drag" title={t("nav.dragConversation")}>⠿</span><button className="tab-button" onClick={onClick}><span className="tab-label">{tab.name}</span><span className="tab-status-cluster">{recentlyCompleted && <span className="tab-completion-bell" role="img" aria-label={t("tab.justCompleted")} title={t("tab.justCompletedRecent")}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" /></svg></span>}<span className={`tab-status-indicator ${visualState}`} role="img" aria-label={tabStatus} title={tabStatus} /></span></button>{!readOnly && <RowActionsMenu subject={t("nav.conversationSubject", { name: tab.name })} deleteDisabled={encryptionLocked} deleteTitle={encryptionLocked ? t("session.e2eeLocalOnly") : undefined} onEdit={onRename} onDelete={onDelete} />}
  </div>;
}

/**
 * One machine's conversations: its groups, the ungrouped ones, and dragging
 * among them. Each machine gets its own tree with its own drag state, so a
 * conversation can never be dropped onto another machine -- that would be a
 * move of files between computers, which nothing here does.
 */
function NavigationTree({ index, activities, recentCompletions, keyOf, selectedKey, native, readOnly, onOpen, onDialog, onToggleGroup, onToggleUngrouped, onPersist }: {
  index: IndexFile;
  activities: Record<string, TabActivitySummary>;
  recentCompletions: Record<string, number>;
  keyOf: (tabId: string) => string;
  selectedKey: string | null;
  native: boolean;
  readOnly: boolean;
  onOpen: (tabId: string) => void;
  onDialog: (dialog: TreeDialog) => void;
  onToggleGroup: (group: Group) => void;
  onToggleUngrouped: () => void;
  onPersist: (groups: Group[], tabs: TabMeta[]) => void;
}) {
  const { t } = useI18n();
  const dragItem = useRef<{ type: "group" | "tab"; id: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const groups = useMemo(() => [...index.groups].sort((a, b) => a.order - b.order), [index]);
  const ungrouped = index.tabs.filter((tab) => !tab.groupId).sort((a, b) => a.order - b.order);
  const moveGroup = (sourceId: string, targetId: string) => {
    if (readOnly) return;
    const nextGroups = placeGroupAfter(groups, sourceId, targetId);
    if (nextGroups) onPersist(nextGroups, index.tabs);
  };
  const moveTab = (sourceId: string, targetId: string | null, groupId: string | null) => {
    if (readOnly) return;
    const nextTabs = placeTab(index.tabs, groups.map((group) => group.id), sourceId, targetId, groupId);
    if (nextTabs) onPersist(groups, nextTabs);
  };
  const row = (tab: TabMeta, groupId: string | null) => <ConsoleTabRow key={tab.id} tab={tab} native={native} readOnly={readOnly} activity={activities[tab.id]} recentlyCompleted={Boolean(recentCompletions[keyOf(tab.id)])} selected={keyOf(tab.id) === selectedKey} dropTarget={dropTarget === `tab:${tab.id}`} onClick={() => onOpen(tab.id)} onRename={() => onDialog({ kind: "rename-tab", tabId: tab.id, initialValue: tab.name })} onDelete={() => onDialog({ kind: "delete-tab", tabId: tab.id, name: tab.name })} onDragStart={(event) => { dragItem.current = { type: "tab", id: tab.id }; event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", tab.id); }} onDragEnd={() => { dragItem.current = null; setDropTarget(null); }} onDragOver={() => { if (dragItem.current?.type !== "tab") return false; setDropTarget(`tab:${tab.id}`); return true; }} onDrop={() => { const item = dragItem.current; dragItem.current = null; setDropTarget(null); if (item?.type === "tab") moveTab(item.id, tab.id, groupId); }} />;
  return <>
    {groups.map((group) => {
      const groupTabs = index.tabs.filter((tab) => tab.groupId === group.id).sort((a, b) => a.order - b.order);
      return <div className="group" key={group.id}>
        <div className={`group-heading ${dropTarget === `group:${group.id}` ? "navigation-drop-target" : ""}`} draggable={!readOnly} onDragStart={(event) => { dragItem.current = { type: "group", id: group.id }; event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", group.id); }} onDragEnd={() => { dragItem.current = null; setDropTarget(null); }} onDragOver={(event) => { if (!dragItem.current) return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDropTarget(`group:${group.id}`); }} onDrop={(event) => { event.preventDefault(); const item = dragItem.current; dragItem.current = null; setDropTarget(null); if (item?.type === "group") moveGroup(item.id, group.id); else if (item?.type === "tab") moveTab(item.id, null, group.id); }}>
          <button className="collapse-button" disabled={readOnly} aria-label={t(group.collapsed ? "nav.expand" : "nav.collapse", { name: group.name })} onClick={() => onToggleGroup(group)}>{group.collapsed ? "▸" : "▾"}</button><span className="group-name">{group.name}</span><em>{groupTabs.length}</em>{!readOnly && <RowActionsMenu subject={t("nav.groupSubject", { name: group.name })} deleteTitle={t("nav.deleteGroupHint")} onEdit={() => onDialog({ kind: "rename-group", groupId: group.id, initialValue: group.name })} onDelete={() => onDialog({ kind: "delete-group", groupId: group.id, name: group.name, tabCount: groupTabs.length })} />}
        </div>
        {!group.collapsed && groupTabs.map((tab) => row(tab, group.id))}
      </div>;
    })}
    <div className="group ungrouped-group">
      <div className={`group-heading ${dropTarget === "group:__ungrouped" ? "navigation-drop-target" : ""}`} onDragOver={(event) => { if (dragItem.current?.type !== "tab") return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDropTarget("group:__ungrouped"); }} onDrop={(event) => { event.preventDefault(); const item = dragItem.current; dragItem.current = null; setDropTarget(null); if (item?.type === "tab") moveTab(item.id, null, null); }}>
        <button className="collapse-button" disabled={readOnly} aria-label={t(index.ui.ungroupedCollapsed ? "nav.expand" : "nav.collapse", { name: t("nav.ungrouped") })} onClick={onToggleUngrouped}>{index.ui.ungroupedCollapsed ? "▸" : "▾"}</button><span className="group-name">{t("nav.ungrouped")}</span><em>{ungrouped.length}</em>
      </div>
      {!index.ui.ungroupedCollapsed && ungrouped.map((tab) => row(tab, null))}
    </div>
    {!groups.length && !ungrouped.length && <div className="empty-sidebar">{t("nav.empty")}<br /><span>{t("nav.emptyHint")}</span></div>}
  </>;
}

function DevicesIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="2.5" y="4" width="12" height="9" rx="1.5" /><path d="M6 16.5h5M8.5 13v3.5" /><rect x="16.5" y="7" width="5" height="12" rx="1.2" /><path d="M18.6 16.6h.8" /></svg>;
}

/**
 * The first thing a remote page shows when encryption is on.
 *
 * Ahead of everything else on purpose: the passphrase is what makes the rest
 * of the page legible, and asking for it after the terminal has failed to load
 * would present a key problem as a connection problem.
 */
function E2eeUnlock({ state, onError, title, onUnlock, onCancel }: {
  state: E2eeState;
  onError: (error: unknown) => void;
  title?: string;
  /** Tries the passphrase on every machine waiting for one; false when none took it. */
  onUnlock: (passphrase: string) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState("");
  const [working, setWorking] = useState(false);
  const [masked, setMasked] = useState(false);
  const [mismatch, setMismatch] = useState(false);
  const unlock = async () => {
    if (working || !value.trim()) return;
    setWorking(true);
    try {
      // Deriving takes a moment by design; the button says so rather than
      // looking stuck.
      const opened = await onUnlock(value.trim());
      setMismatch(!opened);
      if (opened) setValue("");
    } catch (reason) { onError(reason); }
    finally { setWorking(false); }
  };
  return <div className="e2ee-unlock" role="dialog" aria-modal="true">
    <div className="e2ee-unlock-card">
      <strong>{title ?? t("e2ee.unlockTitle")}</strong>
      <p>{t("e2ee.unlockBody")}</p>
      {(state.rejected || mismatch) && <div className="inline-error">{t("e2ee.wrongKey")}</div>}
      {/*
        A plain text field, not a password one. Windows and macOS disable the
        IME inside password inputs, so a passphrase in Chinese -- or any other
        language that composes -- simply cannot be typed into one. Masking it
        is the reader's choice instead, and choosing to mask means giving up
        the IME, which is a trade only they can make.
      */}
      <div className="e2ee-key-row">
        <input
          type={masked ? "password" : "text"}
          autoFocus
          value={value}
          disabled={working}
          autoComplete="off"
          spellCheck={false}
          placeholder={t("session.e2eeKeyPlaceholder")}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) void unlock(); }}
        />
        <button className="ghost" type="button" onClick={() => setMasked((current) => !current)}>{t(masked ? "e2ee.reveal" : "e2ee.mask")}</button>
      </div>
      <button className="primary" disabled={working || !value.trim()} onClick={() => void unlock()}>{t(working ? "e2ee.unlocking" : "e2ee.unlock")}</button>
      {onCancel && <button className="ghost" onClick={onCancel}>{t("e2ee.later")}</button>}
      <small className="field-hint">{t("e2ee.imeHint")}</small>
      {state.fingerprint && <small className="field-hint">{t("e2ee.expectFingerprint", { fingerprint: state.fingerprint })}</small>}
    </div>
  </div>;
}

function Welcome({ onCreate }: { onCreate: () => void }) {
  const { t } = useI18n();
  return <div className="welcome"><div className="welcome-icon">✦</div><h1>{t("welcome.title")}</h1><p>{t("welcome.body")}</p><button className="primary" onClick={onCreate}>{t("welcome.start")}</button></div>;
}

function useTailWindow<T>(items: readonly T[], contentKey: string, pageSize: number, hasEarlier = false, onLoadEarlier?: () => Promise<number>) {
  const [visibleCount, setVisibleCount] = useState(pageSize);
  // Whether the reader is following the tail. Recorded as they scroll, because
  // by the time the layout effect below runs the list has already grown.
  const following = useRef(true);
  // Scrolling to the top is the usual way back through history, but an opening
  // window of a few short records may not overflow its pane at all, leaving
  // nothing to scroll. The reveal is therefore also exposed as a control.
  const [revealing, setRevealing] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const prependAnchor = useRef<{ height: number; top: number } | null>(null);
  const loadingEarlier = useRef(false);
  const startIndex = Math.max(0, items.length - visibleCount);
  const visibleItems = items.slice(startIndex);

  const revealEarlier = useCallback(async () => {
    const element = scrollRef.current;
    if (!element || prependAnchor.current || loadingEarlier.current) return;
    if (visibleCount < items.length) {
      prependAnchor.current = { height: element.scrollHeight, top: element.scrollTop };
      setVisibleCount((current) => Math.min(items.length, current + pageSize));
      return;
    }
    if (!hasEarlier || !onLoadEarlier) return;
    loadingEarlier.current = true;
    setRevealing(true);
    prependAnchor.current = { height: element.scrollHeight, top: element.scrollTop };
    try {
      const added = await onLoadEarlier();
      if (added > 0) setVisibleCount((current) => current + added);
      else prependAnchor.current = null;
    } catch {
      prependAnchor.current = null;
    } finally {
      loadingEarlier.current = false;
      setRevealing(false);
    }
  }, [hasEarlier, items.length, onLoadEarlier, pageSize, visibleCount]);

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    following.current = isAtBottom(element);
    if (isNearTop(element)) void revealEarlier();
  }, [revealEarlier]);

  const followTail = useCallback(() => {
    following.current = true;
    settleAtTail(() => scrollRef.current);
  }, []);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const anchor = prependAnchor.current;
    if (anchor) {
      element.scrollTop = anchor.top + (element.scrollHeight - anchor.height);
      prependAnchor.current = null;
    } else if (following.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [contentKey, visibleCount]);

  useEffect(() => {
    setVisibleCount((current) => Math.max(Math.min(current, items.length), Math.min(pageSize, items.length)));
  }, [items.length, pageSize]);

  return { onScroll, scrollRef, startIndex, visibleItems, revealEarlier, revealing, followTail, canRevealEarlier: hasEarlier || visibleCount < items.length };
}

function LoadEarlier({ shown, busy, label, busyLabel, onReveal }: { shown: boolean; busy: boolean; label: string; busyLabel: string; onReveal: () => void }) {
  if (!shown) return null;
  return <button type="button" className="load-earlier" disabled={busy} onClick={onReveal}>{busy ? busyLabel : label}</button>;
}

function TabView({ tab, active, offline = false, refreshNonce, theme, projectionSupported, codexNativeTui, encryptionTabId, onRevealDocumentPane, onBundleChanged, onError, onNotice }: { tab: TabMeta; active: boolean; offline?: boolean; refreshNonce: number; theme: "light" | "dark"; projectionSupported: boolean; codexNativeTui: boolean; encryptionTabId: string | null; onRevealDocumentPane: () => void; onBundleChanged: (bundle: TabBundle) => void; onError: (error: unknown) => void; onNotice: (message: string) => void }) {
  // The machine that owns this conversation; every call below goes there.
  const device = useDevice();
  const { api } = device;
  const i18n = useI18n();
  const { t } = i18n;
  // Re-selecting a conversation paints from what this page already downloaded
  // instead of showing a spinner and fetching the same records again; the load
  // below still runs, but as a revalidation the server answers with a 304.
  const cached = readCachedTab(device.cacheKey(tab.id));
  const [bundle, setBundle] = useState<TabBundle | null>(cached?.bundle ?? null);
  const [loadError, setLoadError] = useState<unknown | null>(null);
  // The persisted tab layout is only the starting point for a browser that has
  // never been resized here; after that this screen keeps its own split.
  const splitSpec = useMemo(() => workspaceSplit(device.cacheKey(tab.id), tab.layout.leftWidthPercent), [device, tab.id, tab.layout.leftWidthPercent]);
  // Both workspace splits are written to the DOM rather than held in state: one
  // changes the terminal's columns and the other its rows, so a render per
  // pointer event became an xterm resize per frame. See pane-drag.ts.
  const leftWidthRef = useRef(readPaneSize(splitSpec));
  const splitDrag = useRef<PaneDrag | null>(null);
  const workspace = useRef<HTMLDivElement | null>(null);
  const applyLeftWidth = useCallback((value: number) => {
    leftWidthRef.current = value;
    workspace.current?.style.setProperty("grid-template-columns", `${value}fr 7px ${100 - value}fr`);
  }, []);
  const workspaceRef = useCallback((node: HTMLDivElement | null) => {
    workspace.current = node;
    applyLeftWidth(leftWidthRef.current);
  }, [applyLeftWidth]);
  // How tall the session card is, in this browser only. Null until dragged, so
  // an untouched conversation keeps sizing the card to its own content.
  const sessionSpec = useMemo(() => conversationSplit(device.cacheKey(tab.id)), [device, tab.id]);
  const [sessionHeight, setSessionHeight] = useState<number | null>(() => readStoredPaneSize(sessionSpec));
  const conversation = useRef<HTMLElement>(null);
  // The queue/terminal balance belongs to this browser origin. In particular,
  // dragging it through a tunnel cannot overwrite the loopback layout.
  const queueTerminalSpec = useMemo(() => queueTerminalSplit(device.cacheKey(tab.id)), [device, tab.id]);
  const queueHeightRef = useRef(readPaneSize(queueTerminalSpec));
  const queuePane = useRef<HTMLElement | null>(null);
  const queueSplitter = useRef<HTMLDivElement | null>(null);
  const applyQueueHeight = useCallback((value: number) => {
    queueHeightRef.current = value;
    queuePane.current?.style.setProperty("grid-template-rows", `minmax(0, ${value}fr) 14px minmax(0, ${100 - value}fr)`);
    queueSplitter.current?.setAttribute("aria-valuenow", String(Math.round(value)));
  }, []);
  const queuePaneRef = useCallback((node: HTMLElement | null) => {
    queuePane.current = node;
    applyQueueHeight(queueHeightRef.current);
  }, [applyQueueHeight]);
  const queueSplitterRef = useCallback((node: HTMLDivElement | null) => {
    queueSplitter.current = node;
    applyQueueHeight(queueHeightRef.current);
  }, [applyQueueHeight]);
  const [reopening, setReopening] = useState(false);
  const [documentIntent, setDocumentIntent] = useState<DocumentOpenIntent | null>(null);
  const documentIntentId = useRef(0);
  const documentOpenBusy = useRef(false);
  const lastDocumentClick = useRef<{ href: string; at: number } | null>(null);
  const loadSequence = useRef(0);
  const initialBundleApplied = useRef(Boolean(cached));
  const bundleRef = useRef<TabBundle | null>(cached?.bundle ?? null);
  // How deep this browser is currently scrolled, so a refresh re-reads the
  // same span rather than snapping back to the opening records.
  const windowDepth = useRef({ promptLimit: cached?.promptLimit ?? INITIAL_PROMPT_WINDOW, answerLimit: cached?.answerLimit ?? INITIAL_ANSWER_WINDOW });
  const keepBundle = useCallback((next: TabBundle) => {
    bundleRef.current = next;
    windowDepth.current = windowLimits(next);
    rememberTab(next, device.cacheKey(next.tab.id));
  }, []);
  const applyBundle = useCallback((next: TabBundle) => {
    initialBundleApplied.current = true;
    keepBundle(next);
    setBundle(next);
    setLoadError(null);
    onBundleChanged(next);
  }, [keepBundle, onBundleChanged]);
  /**
   * A snapshot that carries only the sections that moved.
   *
   * Merged rather than replaced. A reconnect is answered with the parts that
   * changed, and what changes on almost every event is `runtime` -- 455 bytes
   * of a 24 kB bundle. A page holding nothing yet is sent every section, so
   * the merge is a replacement in that case anyway.
   */
  const applySnapshot = useCallback((partial: Partial<TabBundle>) => {
    const held = bundleRef.current;
    const merged = held ? { ...held, ...partial } : partial;
    if (!merged.tab || !merged.prompts || !merged.answers || !merged.runtime) return;
    applyBundle(merged as TabBundle);
  }, [applyBundle]);
  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    const { promptLimit, answerLimit } = windowDepth.current;
    try {
      const next = await loadTabWithRetry(() => api<TabBundle>(`/api/tabs/${tab.id}?promptLimit=${promptLimit}&answerLimit=${answerLimit}`));
      if (!initialBundleApplied.current) {
        // A fast response followed by Markdown/xterm setup can otherwise land
        // before the browser paints this newly selected view, producing a
        // blank workspace until the expensive render completes.
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      }
      if (sequence === loadSequence.current) applyBundle(next);
      return next;
    } catch (reason) {
      if (sequence === loadSequence.current) {
        setLoadError(reason);
        onError(reason);
      }
      return null;
    }
  }, [applyBundle, tab.id, onError]);
  const applyRealtimeMessage = useCallback((message: any) => {
    const current = bundleRef.current;
    if (!current) return;
    const result = applyTabMessage(current, message);
    if (result.needsSnapshot) {
      void load();
      return;
    }
    if (!result.changed) return;
    keepBundle(result.bundle);
    setBundle(result.bundle);
    onBundleChanged(result.bundle);
  }, [keepBundle, load, onBundleChanged]);
  const loadEarlierPrompts = useCallback(async (): Promise<number> => {
    try {
      const current = bundleRef.current;
      const before = current?.window?.prompts.start ?? 0;
      if (!current || before <= 0) return 0;
      const page = await api<TabRecordPage<PromptRecord>>(`/api/tabs/${tab.id}/prompts/page?before=${before}&limit=${EARLIER_PROMPT_PAGE}`);
      if (bundleRef.current?.prompts.revision !== page.revision) { void load(); return 0; }
      const known = new Set(current.prompts.prompts.map((item) => item.id));
      const earlier = page.records.filter((item) => !known.has(item.id));
      const next: TabBundle = {
        ...current,
        prompts: { ...current.prompts, prompts: [...earlier, ...current.prompts.prompts] },
        window: { ...(current.window ?? { prompts: { start: 0, total: 0, completed: 0 }, answers: { start: 0, total: 0 } }), prompts: { start: page.start, total: page.total, completed: current.window?.prompts.completed ?? current.prompts.prompts.filter((prompt) => prompt.status === "completed").length } },
      };
      keepBundle(next);
      setBundle(next);
      onBundleChanged(next);
      return earlier.length;
    } catch (error) {
      onError(error);
      return 0;
    }
  }, [keepBundle, load, onBundleChanged, onError, tab.id]);
  const loadEarlierAnswers = useCallback(async (): Promise<number> => {
    try {
      const current = bundleRef.current;
      const before = current?.window?.answers.start ?? 0;
      if (!current || before <= 0) return 0;
      const page = await api<TabRecordPage<AnswerRecord>>(`/api/tabs/${tab.id}/answers/page?before=${before}&limit=${EARLIER_ANSWER_PAGE}`);
      if (bundleRef.current?.answers.revision !== page.revision) { void load(); return 0; }
      const known = new Set(current.answers.answers.map((item) => item.id));
      const earlier = page.records.filter((item) => !known.has(item.id));
      const next: TabBundle = {
        ...current,
        answers: { ...current.answers, answers: [...earlier, ...current.answers.answers] },
        window: { ...(current.window ?? { prompts: { start: 0, total: 0, completed: 0 }, answers: { start: 0, total: 0 } }), answers: { start: page.start, total: page.total } },
      };
      keepBundle(next);
      setBundle(next);
      onBundleChanged(next);
      return earlier.length;
    } catch (error) {
      onError(error);
      return 0;
    }
  }, [keepBundle, load, onBundleChanged, onError, tab.id]);
  /**
   * What a queue mutation reports back.
   *
   * These routes used to answer with the whole conversation and the screen
   * threw it away and reloaded anyway -- three transfers for one edited row.
   * Now they return the delta they just broadcast, and it goes through the
   * same realtime path: whichever copy lands second is a no-op, because the
   * delta is guarded by revision. Only a response carrying neither falls back
   * to a reload.
   */
  const applyServerEcho = useCallback((echo?: unknown) => {
    const data = echo as { delta?: unknown; runtime?: unknown } | null | undefined;
    if (data?.delta) applyRealtimeMessage({ type: "prompts.changed", delta: data.delta });
    else if (data?.runtime) applyRealtimeMessage({ type: "runtime.changed", runner: data.runtime });
    else void load();
  }, [applyRealtimeMessage, load]);
  useEffect(() => { void load(); }, [load, refreshNonce]);
  useEffect(() => {
    const move = (event: MouseEvent) => {
      const rect = workspace.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      splitDrag.current?.move(clampPaneSize(((event.clientX - rect.left) / rect.width) * 100, splitSpec));
    };
    const up = () => { splitDrag.current?.end(); splitDrag.current = null; };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
    return () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); up(); };
  }, [splitSpec]);
  // Pointer events rather than mouse: this divider is worth having on a phone,
  // where the conversation column is the whole screen.
  const dragSessionHeight = (event: PointerEvent<HTMLDivElement>) => {
    const pane = conversation.current;
    if (!pane) return;
    const rect = pane.getBoundingClientRect();
    if (rect.height <= 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    let latest = sessionHeight ?? 38;
    const move = (moveEvent: globalThis.PointerEvent) => {
      latest = Math.max(12, Math.min(80, ((moveEvent.clientY - rect.top) / rect.height) * 100));
      setSessionHeight(latest);
    };
    const release = () => {
      window.removeEventListener("pointermove", move);
      writePaneSize(sessionSpec, latest);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release, { once: true });
    window.addEventListener("pointercancel", release, { once: true });
  };
  const dragQueueTerminalHeight = (event: PointerEvent<HTMLDivElement>) => {
    const pane = queuePane.current;
    if (!pane) return;
    const rect = pane.getBoundingClientRect();
    if (rect.height <= 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const drag = new PaneDrag(queueHeightRef.current, applyQueueHeight, (value) => writePaneSize(queueTerminalSpec, value));
    const move = (moveEvent: globalThis.PointerEvent) => {
      drag.move(clampPaneSize(((moveEvent.clientY - rect.top) / rect.height) * 100, queueTerminalSpec));
    };
    const release = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      drag.end();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release, { once: true });
    window.addEventListener("pointercancel", release, { once: true });
  };
  if (!bundle) return <div className={`tab-view ${active ? "" : "tab-view-hidden"}`} aria-hidden={!active}><div className="loading-pane">{loadError ? <><strong>{t("conversation.loadFailed")}</strong><span>{i18n.errorText(loadError)}</span><button className="ghost" onClick={() => void load()}>{t("action.retry")}</button></> : <><div className="spinner" />{t("conversation.loading")}</>}</div></div>;
  const closed = bundle.tab.session.state === "closed";
  const runnable = bundle.tab.session.state === "ready"
    && (Boolean(bundle.tab.session.threadId) || (bundle.tab.session.provider === "codex" && codexNativeTui));
  const reopen = async () => {
    if (reopening) return;
    setReopening(true);
    try { applyBundle(await api<TabBundle>(`/api/tabs/${tab.id}/terminal/reopen`, { method: "POST" })); }
    catch (reason) { onError(reason); }
    finally { setReopening(false); }
  };
  const threadId = bundle.tab.session.threadId;
  const answers = threadId ? bundle.answers.answers.filter((answer) => answer.threadId === threadId) : [];
  const openDocumentLink = async (href: string, answerId: string) => {
    const clickedAt = Date.now();
    if (documentOpenBusy.current || lastDocumentClick.current?.href === href && clickedAt - lastDocumentClick.current.at < 600) return;
    lastDocumentClick.current = { href, at: clickedAt };
    const target = extractDocumentTarget(href);
    if (target.kind !== "local-file") return;
    const request = { href, tabId: tab.id, answerId };
    if (!device.native) {
      setDocumentIntent({ id: ++documentIntentId.current, request });
      onRevealDocumentPane();
      return;
    }
    documentOpenBusy.current = true;
    try {
      await api("/api/documents/open-local", jsonBody(request));
    } catch (reason) {
      if (reason instanceof PromptorApiError && reason.code === "DOCUMENT_CONFIRMATION_REQUIRED") {
        const confirmationToken = String(reason.details.confirmationToken ?? "");
        const name = String(reason.details.name ?? target.displayName ?? "");
        if (confirmationToken && window.confirm(t("document.confirmActive", { name }))) {
          try { await api("/api/documents/open-local", jsonBody({ ...request, confirmationToken })); }
          catch (error) { onError(error); }
        }
        return;
      }
      onError(reason);
    } finally { documentOpenBusy.current = false; }
  };
  return <div className={`tab-view ${active ? "" : "tab-view-hidden"} ${closed ? "conversation-closed" : ""}`} aria-hidden={!active}><div className="tab-workspace" ref={workspaceRef}>
    <section className="conversation-pane" ref={conversation}>{active && <>{offline && <div className="device-offline-banner" role="status">{t("device.offlineBanner")}</div>}<SessionPanel bundle={bundle} height={sessionHeight} reopening={reopening} offline={offline} encryptionElsewhere={encryptionTabId !== null && encryptionTabId !== tab.id} onReopen={reopen} onSyncHistory={async () => { await api(`/api/tabs/${tab.id}/history/sync`, { method: "POST" }); await load(); }} onBundle={applyBundle} onError={onError} onNotice={onNotice} /><div className="session-splitter" role="separator" aria-orientation="horizontal" title={t("conversation.sessionSplitter")} onPointerDown={dragSessionHeight} /><AnswerHistory key={`answers-${threadId ?? "none"}`} answers={answers} offline={offline} total={bundle.window?.answers.total ?? answers.length} hasEarlier={(bundle.window?.answers.start ?? 0) > 0} onLoadEarlier={loadEarlierAnswers} onDocumentLink={(href, answerId) => void openDocumentLink(href, answerId)} emptyKey={bundle.tab.session.provider === "shell" ? "answers.shellEmpty" : "answers.empty"} /></>}</section>
    <div className={`splitter ${closed ? "disabled" : ""}`} onMouseDown={() => { if (!closed) splitDrag.current = new PaneDrag(leftWidthRef.current, applyLeftWidth, (value) => writePaneSize(splitSpec, value)); }} title={t(closed ? "conversation.splitterClosed" : "conversation.splitter")} />
    <section className="queue-pane" ref={queuePaneRef}>{active && <PromptQueue key={`queue-${threadId ?? "none"}`} bundle={bundle} total={bundle.window?.prompts.total ?? bundle.prompts.prompts.length} hasEarlier={(bundle.window?.prompts.start ?? 0) > 0} onLoadEarlier={loadEarlierPrompts} disabled={closed} offline={offline} runnable={runnable} onChanged={applyServerEcho} onError={onError} />}<div className="queue-terminal-splitter" ref={queueSplitterRef} role="separator" aria-orientation="horizontal" aria-label={t("conversation.queueTerminalSplitter")} aria-valuemin={queueTerminalSpec.min} aria-valuemax={queueTerminalSpec.max} title={t("conversation.queueTerminalSplitter")} onPointerDown={dragQueueTerminalHeight} />{bundle.tab.session.provider === "chatgpt"
      ? <ChatGptPanel bundle={bundle} active={active} documentIntent={documentIntent} onError={onError} />
      : <TerminalPanel tabId={tab.id} provider={bundle.tab.session.provider} runtime={bundle.runtime} theme={theme} active={active} closed={closed} offline={offline} documentIntent={documentIntent} projectionSupported={projectionSupported} onBundle={applySnapshot} onMessage={applyRealtimeMessage} onError={onError} />}</section>
  </div></div>;
}

function orderedTabIds(tabs: TabMeta[], groupId: string | null): string[] {
  return tabs.filter((tab) => tab.groupId === groupId).sort((a, b) => a.order - b.order).map((tab) => tab.id);
}

function SessionPanel({ bundle, height, reopening, offline, encryptionElsewhere, onReopen, onSyncHistory, onBundle, onError, onNotice }: { bundle: TabBundle; height: number | null; reopening: boolean; offline: boolean; encryptionElsewhere: boolean; onReopen: () => Promise<void>; onSyncHistory: () => Promise<void>; onBundle: (bundle: TabBundle) => void; onError: (error: unknown) => void; onNotice: (message: string) => void }) {
  // The machine that owns this conversation; every call below goes there.
  const device = useDevice();
  const { api } = device;
  const i18n = useI18n();
  const { t } = i18n;
  const session = bundle.tab.session;
  const initialDraft = useRef(readSessionFormDraft(device.cacheKey(bundle.tab.id), {
    provider: session.state === "unconfigured" ? "codex" : session.provider,
    mode: "new",
    workingDirectory: session.state === "unconfigured" ? "" : session.workingDirectory ?? "",
    resumeId: "",
  })).current;
  const [cwd, setCwd] = useState(initialDraft.workingDirectory);
  const [mode, setMode] = useState<"new" | "resume">(initialDraft.mode);
  const [provider, setProvider] = useState<AgentProvider>(initialDraft.provider);
  const [resumeId, setResumeId] = useState(initialDraft.resumeId);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const restoring = session.state === "connecting" && Boolean(session.threadId && session.workingDirectory);
  const connected = session.state === "ready" || session.state === "closed" || restoring;
  // The native dialog runs on the machine that owns the conversation, so only
  // that machine's own page may open it.
  const localFolderPicker = device.native;
  useEffect(() => {
    writeSessionFormDraft(device.cacheKey(bundle.tab.id), { provider, mode, workingDirectory: cwd, resumeId });
  }, [bundle.tab.id, cwd, mode, provider, resumeId]);
  const connect = async () => {
    setBusy(true);
    try {
      // The mode switch and its id stay usable for every provider, but a p2p
      // tab has no conversation to start or resume, so neither is sent.
      const result = await api<{ bundle: TabBundle }>(`/api/tabs/${bundle.tab.id}/session`, jsonBody(isE2ee
        ? { provider, workingDirectory: cwd }
        : { provider, mode, workingDirectory: cwd, resumeId }));
      onBundle(result.bundle);
      if (isE2ee) {
        setCwd("");
        onNotice(t("session.e2eeOn"));
      }
    }
    catch (reason) { onError(reason); }
    finally { setBusy(false); }
  };
  const browse = async () => {
    if (browsing) return;
    setBrowsing(true);
    try {
      const result = await api<{ path: string | null }>("/api/dialog/select-directory", jsonBody({ initialPath: cwd }));
      if (result.path) setCwd(result.path);
    } catch (reason) { onError(reason); }
    finally { setBrowsing(false); }
  };
  const closeConversation = async () => {
    try {
      setBusy(true);
      onBundle(await api<TabBundle>(`/api/tabs/${bundle.tab.id}/session/close`, { method: "POST" }));
      if (isE2ee) onNotice(t("session.e2eeOff"));
    } catch (reason) { onError(reason); } finally { setBusy(false); }
  };
  const exportConversation = async () => {
    if (exporting) return;
    try { setExporting(true); await downloadConversationMarkdown(bundle.tab.id, i18n.locale); }
    catch (reason) { onError(reason); }
    finally { setExporting(false); }
  };
  const syncHistory = async () => {
    if (syncing) return;
    try { setSyncing(true); await onSyncHistory(); }
    catch (reason) { onError(reason); }
    finally { setSyncing(false); }
  };
  const activeProvider = connected ? session.provider : provider;
  const providerName = t(activeProvider === "claude" ? "provider.claude" : activeProvider === "cursor" ? "provider.cursor" : activeProvider === "shell" ? "provider.shell" : activeProvider === "e2ee" ? "provider.e2ee" : "provider.codex");
  // A terminal has no agent, so everything downstream of one is switched off.
  const isShell = activeProvider === "shell";
  const isE2ee = activeProvider === "e2ee";
  const visibleDirectory = connected ? session.workingDirectory : cwd;
  const pathHasBoundaryWhitespace = !isE2ee && Boolean(visibleDirectory && /(^\s|\s[\\/]*$)/u.test(visibleDirectory));
  // A web conversation lives in a browser page, so it needs no project
  // directory; the optional one only resolves relative /attach paths.
  const isWeb = activeProvider === "chatgpt";
  // An empty box means "keep the passphrase already set", which is what makes
  // reopening this tab harmless. It is only unusable when nothing is set yet.
  // One switch at a time: a second one would mean two passphrases and a winner
  // decided by tab order. The server refuses it either way; saying so here is
  // what stops it being a surprise at the end of typing a key.
  const e2eeReady = isE2ee && !encryptionElsewhere && (cwd.trim().length > 0 || Boolean(session.e2ee));
  /** Remote pages may read the switch and may not touch it (see ConsoleTabRow). */
  const encryptionLocked = isE2ee && !localFolderPicker;
  const sessionTitle = session.state === "ready"
    ? t("session.ready", { provider: providerName })
    : session.state === "closed"
      ? t("session.closed", { provider: providerName })
      : restoring
        ? t("session.restoring", { provider: providerName })
        : t("session.setup");
  const sessionHelp = restoring
    ? t("session.restoringHelp", { provider: providerName })
    : connected
      ? t(session.provider === "claude" ? "session.connectedHelp.claude" : session.provider === "cursor" ? "session.connectedHelp.cursor" : session.provider === "shell" ? "session.connectedHelp.shell" : session.provider === "e2ee" ? "session.connectedHelp.e2ee" : "session.connectedHelp.codex")
      : t("session.setupHelp");
  return <div className="session-card" style={height === null ? undefined : { height: `${height}%`, maxHeight: "none" }}>
    <div className="section-title"><span className="section-icon">◌</span><div><strong>{sessionTitle}</strong><small>{sessionHelp}</small></div></div>
    {connected ? <div className="session-ready">{session.state === "closed" && <div className="closed-notice" role="status">{t(session.provider === "e2ee" ? "session.e2eeClosedNotice" : "session.closedNotice")}</div>}<div className="session-path"><span>{t(session.provider === "e2ee" ? "session.e2eeFingerprint" : "session.workingDirectory")}</span><code>{session.provider === "e2ee" ? (session.e2ee?.fingerprint ?? "—") : session.workingDirectory}</code></div>{session.provider === "e2ee" && <div className="field-hint e2ee-hint">{t("session.e2eeCompare")}</div>}{encryptionLocked && <div className="closed-notice" role="status">{t("session.e2eeLocalOnly")}</div>}{session.provider !== "shell" && session.provider !== "e2ee" && <div className={`session-ids ${session.provider !== "codex" ? "single" : ""}`}>{session.provider === "codex" && <div><span>{t("session.threadId")}</span><code>{session.threadId}</code></div>}<div><span>{t("session.sessionId")}</span><code>{session.sessionId}</code></div></div>}{session.state === "ready" && !session.lastError && !bundle.runtime.terminal.lastError && session.lastThreadSwitch && session.lastThreadSwitch.toThreadId === session.threadId && session.lastThreadSwitch.switchedAt >= (session.connectedAt ?? "") && session.lastThreadSwitch.method !== "thread/fork" && <div className="thread-switch-notice" role="status" title={`${session.lastThreadSwitch.fromThreadId} → ${session.lastThreadSwitch.toThreadId}`}><strong>{t("session.followedSwitch")}</strong><span>/{session.lastThreadSwitch.method.split("/").at(-1)} · {i18n.formatTime(session.lastThreadSwitch.switchedAt)}</span></div>}<div className="session-actions"><button className="ghost" disabled={busy || reopening || restoring || syncing || encryptionLocked || offline} title={encryptionLocked ? t("session.e2eeLocalOnly") : undefined} onClick={() => void onReopen()}>{t(reopening || restoring ? "session.restoringAction" : "session.reopen")}</button>{session.state === "ready" && <><button className="danger-action" disabled={busy || syncing || encryptionLocked || offline} title={encryptionLocked ? t("session.e2eeLocalOnly") : undefined} onClick={() => void closeConversation()}>{t(busy ? "session.closing" : "session.close")}</button>{session.provider !== "shell" && session.provider !== "e2ee" && session.threadId && <button className="ghost" disabled={busy || reopening || syncing || offline} onClick={() => void syncHistory()}>{t("footer.syncHistory")}</button>}</>}{localFolderPicker && <button className="ghost" disabled={exporting} onClick={() => void exportConversation()}>{t(exporting ? "session.exporting" : "session.export")}</button>}</div></div> : <>
      <label className="field-label">{t(isE2ee ? "session.e2eeKey" : localFolderPicker ? "session.localPath" : "session.remotePath")}</label><div className={`path-row ${localFolderPicker && !isE2ee ? "" : "remote"}`}><input value={cwd} title={isE2ee ? undefined : cwd} onChange={(event) => setCwd(event.target.value)} placeholder={t(isE2ee ? "session.e2eeKeyPlaceholder" : "session.pathExample")} />{isE2ee ? <button className="ghost" onClick={() => setCwd(randomPassphrase())}>{t("session.e2eeGenerate")}</button> : localFolderPicker && <button className="ghost" disabled={browsing} onClick={() => void browse()}>{t(browsing ? "session.choosingFolder" : "session.chooseFolder")}</button>}</div>{isE2ee ? <small className="field-hint">{t(encryptionLocked ? "session.e2eeLocalOnly" : encryptionElsewhere ? "session.e2eeAlreadyOn" : session.e2ee ? "session.e2eeKeepHint" : "session.e2eeKeyHint")}</small> : <>{!localFolderPicker && <small className="field-hint">{t("session.remotePathHint")}</small>}{cwd && <code className="path-preview" title={cwd}>{cwd}</code>}{isShell && !cwd.trim() && <small className="field-hint">{t("session.shellPathHint")}</small>}</>}
      {isWeb && <small className="field-hint">{t("session.chatgptPathHint")}</small>}
      {!isShell && <div className="mode-switch"><button className={mode === "new" ? "active" : ""} onClick={() => setMode("new")}>{t("session.createNew")}</button><button className={mode === "resume" ? "active" : ""} onClick={() => setMode("resume")}>{t("session.resumeOld")}</button></div>}
      {!isShell && mode === "resume" && <input className="resume-input" value={resumeId} onChange={(event) => setResumeId(event.target.value)} placeholder={t("session.resumePlaceholder")} />}
      <div className="connect-row"><button className="primary connect" disabled={busy || encryptionLocked || offline || (isE2ee ? !e2eeReady : !isShell && !isWeb && !cwd.trim())} onClick={() => void connect()}>{t(busy ? "session.connecting" : "session.confirmOpen")}</button><select value={provider} disabled={busy} onChange={(event) => setProvider(event.target.value as AgentProvider)} aria-label={providerName}><option value="codex">{t("provider.codex")}</option><option value="claude">{t("provider.claude")}</option><option value="cursor">{t("provider.cursor")}</option><option value="chatgpt">{t("provider.chatgpt")}</option><option value="shell">{t("provider.shell")}</option><option value="e2ee">{t("provider.e2ee")}</option></select></div>
    </>}
    {pathHasBoundaryWhitespace && <small className="field-hint">{t("session.pathWhitespaceHint")}</small>}
    {session.lastError && <div className="inline-error">{i18n.errorText(session.lastError)}</div>}
  </div>;
}

function AnswerHistory({ answers, offline, total, hasEarlier, onLoadEarlier, onDocumentLink, emptyKey }: { answers: AnswerRecord[]; offline: boolean; total: number; hasEarlier: boolean; onLoadEarlier: () => Promise<number>; onDocumentLink: (href: string, answerId: string) => void; emptyKey: "answers.empty" | "answers.shellEmpty" }) {
  const i18n = useI18n();
  const { t } = i18n;
  const contentKey = answers.map((answer) => `${answer.id}:${answer.status}:${answer.completedAt ?? ""}:${answer.finalAnswer.length}`).join("|");
  const { onScroll, scrollRef, visibleItems, revealEarlier, revealing, canRevealEarlier } = useTailWindow(answers, contentKey, 12, hasEarlier, onLoadEarlier);
  return <div className="answers"><div className="answers-heading"><span>{t("answers.title")}</span><em>{total}</em></div><div className="answer-scroll" ref={scrollRef} onScroll={onScroll}>{answers.length === 0 ? <div className="empty-answers">{t(emptyKey)}</div> : <div className="answer-list"><LoadEarlier shown={canRevealEarlier} busy={revealing} label={t("answers.loadEarlier")} busyLabel={t("answers.loadingEarlier")} onReveal={() => void revealEarlier()} />{visibleItems.map((answer) => {
    // A turn that was running when its machine went away may have finished,
    // failed or still be going. Saying "running" would be a guess, and so
    // would "interrupted"; the machine's own push settles it once it is back.
    const unknown = offline && answer.status === "running";
    const statusLabel = unknown ? t("device.statusUnknown") : t(answer.status === "running" ? "answers.running" : answer.status === "completed" ? "answers.completed" : answer.status === "interrupted" ? "answers.interrupted" : "answers.failed");
    const unknownNotice = <div className="answer-lifecycle unknown"><strong>{statusLabel}</strong></div>;
    // A turn can end without a clean final answer (interrupted mid-stream, or
    // Claude's transcript never reaching end_turn) yet still carry the last
    // thing the agent said. Show that content instead of an empty card, with
    // a badge marking it as partial rather than a genuine completed answer.
    // A running turn already shows content as it streams; that is not a turn
    // that "did not finish", so it must never get the partial badge's wording.
    const isRunning = answer.status === "running";
    const isPartial = !isRunning && (answer.captureMode === "fallback_partial_answer" || (answer.status !== "completed" && Boolean(answer.finalAnswer)));
    return <article className={`answer-card ${unknown ? "unknown" : answer.status}`} key={answer.id}>
      <div className="answer-meta"><span className="answer-meta-left"><span>{t(answer.origin === "imported" ? "answers.imported" : answer.origin === "manual" ? "answers.manual" : answer.origin === "timer" ? "answers.timer" : "answers.queue")}</span><b className={`answer-state ${unknown ? "unknown" : answer.status}`}>{statusLabel}</b></span><time>{t("answers.startedAt")} {i18n.formatTime(answer.startedAt)}</time></div>
      <div className="answer-prompt">{answer.prompt}</div>
      {answer.finalAnswer ? <>
        {isRunning && (unknown ? unknownNotice : <div className="answer-lifecycle running"><span className="status-dot running" />{t("answers.waitingFinal")}</div>)}
        {isPartial && <div className={`answer-lifecycle partial ${answer.status}`}><strong>{answer.status === "completed" ? t("answers.partial") : statusLabel}</strong><span>{t("answers.partialDetail")}</span></div>}
        <div className="markdown"><MarkdownView source={answer.finalAnswer} onDocumentLink={(href) => onDocumentLink(href, answer.id)} /></div>
      </> : answer.status === "running" ? (unknown ? unknownNotice : <div className="answer-lifecycle running"><span className="status-dot running" />{t("answers.waitingFinal")}</div>) : <div className={`answer-lifecycle ${answer.status}`}><strong>{statusLabel}</strong><span>{answer.error ? i18n.errorText(answer.error) : t(answer.status === "interrupted" ? "answers.interruptedDetail" : "answers.failedDetail")}</span></div>}
      {answer.status !== "running" && <div className="answer-ended"><time>{t("answers.endedAt")} {i18n.formatTime(answer.completedAt)}</time></div>}
    </article>;
  })}</div>}</div></div>;
}

function PromptQueue({ bundle, total, hasEarlier, onLoadEarlier, disabled, offline, runnable, onChanged, onError }: { bundle: TabBundle; total: number; hasEarlier: boolean; onLoadEarlier: () => Promise<number>; disabled: boolean; offline: boolean; runnable: boolean; onChanged: (echo?: unknown) => void; onError: (error: unknown) => void }) {
  // The machine that owns this conversation; every call below goes there.
  const device = useDevice();
  const { api } = device;
  const i18n = useI18n();
  const { t } = i18n;
  // The composer holds unsaved work, so it is restored from this browser rather
  // than reset every time the queue remounts (switching conversations, a reload,
  // or the tab falling out of the retained set).
  const tabId = bundle.tab.id;
  const draftKey = device.cacheKey(tabId);
  const [newText, setNewText] = useState(() => readPromptDraft(draftKey));
  const draftVersion = useRef(0);
  const composer = useRef<HTMLTextAreaElement>(null);
  const composerBox = useRef<HTMLDivElement>(null);
  const composerResize = useRef<{ pointerId: number; startY: number; startHeight: number } | null>(null);
  const commonSelection = useRef<DraftSelection | null>(null);
  const [timerOpen, setTimerOpen] = useState(false);
  const [timerMounted, setTimerMounted] = useState(false);
  const [commonOpen, setCommonOpen] = useState(false);
  const [commonMounted, setCommonMounted] = useState(false);
  const editDraft = (text: string) => { draftVersion.current += 1; setNewText(text); writePromptDraft(draftKey, text); };
  const [adding, setAdding] = useState(false);
  const addInFlight = useRef(false);
  const [runnerAction, setRunnerAction] = useState<"start" | "pause" | "interrupt" | null>(null);
  const nativeDragSource = useRef<string | null>(null);
  const nativeDragTarget = useRef<string | null>(null);
  const reorderInFlight = useRef(false);
  const threadId = bundle.tab.session.threadId;
  const currentAnswerPromptIds = new Set(bundle.answers.answers
    .filter((answer) => answer.threadId === threadId)
    .map((answer) => answer.promptId));
  const prompts = bundle.prompts.prompts.filter((prompt) => prompt.threadId === threadId
    || (!prompt.threadId && currentAnswerPromptIds.has(prompt.id))
    || (prompt.status === "pending" && !prompt.threadId));
  const promptContentKey = prompts.map((prompt) => prompt.id).join("|");
  // A stalled turn is marked once and then left alone, so the elapsed label has
  // to move on its own or it would read "5 minutes" for an hour. Only ticks
  // while something is actually stalled.
  const [, stallTick] = useReducer((count: number) => count + 1, 0);
  const stalledSince = displayedStallSince(bundle.runtime.runner);
  useEffect(() => {
    if (!stalledSince) return;
    const timer = window.setInterval(stallTick, 30_000);
    return () => window.clearInterval(timer);
  }, [stalledSince]);
  const stalledFor = stalledSince ? stalledMinutes(stalledSince, Date.now()) : null;
  const { onScroll: onPromptScroll, scrollRef: promptWindow, startIndex: promptStartIndex, visibleItems: visiblePrompts, revealEarlier: revealEarlierPrompts, revealing: revealingPrompts, followTail: followPromptTail, canRevealEarlier: canRevealEarlierPrompts } = useTailWindow(prompts, promptContentKey, 24, hasEarlier, onLoadEarlier);
  const runtime = bundle.runtime;
  // Two different facts, and they come apart: the agent can be idle between
  // prompts while the queue is still set to keep feeding it, and the agent can
  // be finishing a turn while the queue is already set to stop after it.
  // "armed" is the third: idle, but the next prompt added will run.
  const queueStateKey = runtime.runner.desiredState === "running"
    ? "queue.rolling"
    : runtime.runner.desiredState === "armed" ? "queue.armed" : "queue.notRolling";
  const queueRolling = runtime.runner.desiredState !== "paused";
  // A terminal conversation has no agent to hand prompts to. The runner buttons
  // are already off (runnable needs a threadId); this closes the composer too
  // so nothing can be queued that could never run.
  const isShell = bundle.tab.session.provider === "shell";
  // The purple light belongs to the set of unfinished roots this conversation
  // joined, not to its queue: waiting for someone else is still collaborating.
  const a2aRoots = bundle.a2a?.roots ?? [];
  const activeRoots = a2aRoots.filter((root) => root.status === "running" || root.status === "ending");
  const notebookOnly = !disabled && !isShell && !runnable;
  // Nothing here can be changed while the owning machine is away. Typing a
  // draft still works: it is kept in this browser and added once it is back.
  const locked = disabled || offline;
  const runnerControlsDisabled = locked || !runnable;
  const changeRunner = async (action: "start" | "pause" | "interrupt") => {
    if (runnerControlsDisabled || runnerAction) return;
    setRunnerAction(action);
    try {
      onChanged(await api(`/api/tabs/${bundle.tab.id}/runner/${action}`, jsonBody({})));
    } catch (reason) {
      onError(reason);
    } finally {
      setRunnerAction(null);
    }
  };
  const add = async () => {
    const text = newText.trim();
    if (!text || addInFlight.current || locked || isShell) return;
    addInFlight.current = true;
    const sentVersion = draftVersion.current;
    const sentDraft = readPromptDraft(draftKey);
    setAdding(true);
    try {
      const echo = await api<{ duplicate?: boolean; promptId?: string }>(`/api/tabs/${tabId}/prompts`, jsonBody({ text }));
      // A slow acknowledgement must not clear the next prompt being typed.
      if (draftVersion.current === sentVersion) {
        setNewText("");
        if (readPromptDraft(draftKey) === sentDraft) clearPromptDraft(draftKey);
      }
      followPromptTail();
      // A lost first response may require a refresh, but a visible duplicate
      // needs neither a second queue delta nor a full tab download.
      if (!echo.duplicate || !prompts.some((item) => item.id === echo.promptId)) onChanged(echo);
    }
    catch (reason) { onError(reason); }
    finally { addInFlight.current = false; setAdding(false); }
  };
  // The move is checked here so an impossible drag never leaves the screen,
  // but only the two ids are sent: the server owns the order and recomputes it
  // with this same function, so a queue of any length costs one small request.
  const reorder = async (sourceId: string, targetId: string) => {
    if (locked || !sourceId || sourceId === targetId || reorderInFlight.current) return;
    if (!reorderPromptIds(prompts.filter((item) => item.status === "pending").map((item) => item.id), sourceId, targetId)) return;
    reorderInFlight.current = true;
    try { onChanged(await api(`/api/tabs/${bundle.tab.id}/prompts/order`, { method: "PUT", body: JSON.stringify({ sourceId, targetId }) })); }
    catch (reason) { onError(reason); }
    finally { reorderInFlight.current = false; nativeDragSource.current = null; nativeDragTarget.current = null; }
  };
  const runnerState = runnerLabel(i18n, runtime);
  // Starting while a turn is already active only arms the remaining queue.
  // Keep the live turn's label and indicator visible while that small request
  // is in flight instead of presenting it as a fresh startup.
  const showStartPending = runnerAction === "start"
    && !runnerIsWorking(runtime.runner.state)
    && !runtime.runner.activePromptId;
  const completedCount = bundle.window?.prompts.completed ?? prompts.filter((item) => item.status === "completed").length;
  const openCommonPrompts = () => {
    const element = composer.current;
    commonSelection.current = {
      start: element?.selectionStart ?? newText.length,
      end: element?.selectionEnd ?? newText.length,
      version: draftVersion.current,
    };
    setCommonMounted(true);
    setCommonOpen(true);
  };
  const insertFromLibrary = (text: string) => {
    const inserted = insertCommonPrompt(newText, text, commonSelection.current, draftVersion.current);
    draftVersion.current += 1;
    setNewText(inserted.value);
    writePromptDraft(draftKey, inserted.value);
    setCommonOpen(false);
    requestAnimationFrame(() => { composer.current?.focus(); composer.current?.setSelectionRange(inserted.cursor, inserted.cursor); });
  };
  // Resizing is a layout gesture, not an editing one: it stays available on a
  // conversation that is closed, or a terminal that has no queue at all. The
  // composer below is disabled there -- there is nothing to type into -- but
  // the reader still wants to give the list above it more or less room.
  const beginComposerResize = (event: PointerEvent<HTMLDivElement>) => {
    const box = composerBox.current;
    if (!box || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    composerResize.current = { pointerId: event.pointerId, startY: event.clientY, startHeight: box.getBoundingClientRect().height };
  };
  const moveComposerResize = (event: PointerEvent<HTMLDivElement>) => {
    const drag = composerResize.current;
    const box = composerBox.current;
    if (!drag || !box || drag.pointerId !== event.pointerId) return;
    const height = draggedPromptComposerHeight(drag.startHeight, drag.startY, event.clientY, window.innerHeight);
    box.style.height = `${height}px`;
    rememberPromptComposerHeight(height);
  };
  const endComposerResize = (event: PointerEvent<HTMLDivElement>) => {
    if (composerResize.current?.pointerId !== event.pointerId) return;
    composerResize.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const nudgeComposerHeight = (delta: number) => {
    const box = composerBox.current;
    if (!box) return;
    const height = clampPromptComposerHeight(box.getBoundingClientRect().height + delta, window.innerHeight);
    box.style.height = `${height}px`;
    rememberPromptComposerHeight(height);
  };
  // Restored before the first paint, so opening a conversation -- which
  // remounts this queue -- does not snap the composer back to its default.
  useLayoutEffect(() => {
    const box = composerBox.current;
    const remembered = rememberedPromptComposerHeight(window.innerHeight);
    if (box && remembered !== null) box.style.height = `${remembered}px`;
  }, []);
  return <div className="queue-card"><div className="queue-heading"><div className="queue-summary"><h3>{t("queue.title")}</h3><span className="queue-count">{completedCount}/{total}</span>{notebookOnly ? <span className="queue-state notebook" title={t("queue.notebookHelp")}><i className="status-dot" /><span>{t("queue.notebook")}</span></span> : offline ? <span className="queue-state unknown" title={t("device.offlineBanner")}><i className="status-dot" /><span>{t("device.statusUnknown")}</span></span> : <><span className={`queue-state ${runtime.runner.state === "error" ? "error" : ""}`} title={activeRoots.length > 0 ? t("a2a.runningHelp", { count: activeRoots.length }) : runnerState}><i className={`status-dot ${runtime.runner.state === "error" ? "error" : activeRoots.length > 0 ? "a2a" : runnerHasActiveWork(runtime.runner) ? "running" : ""}`} /><span>{runnerState}</span></span><span className={`queue-state ${runtime.runner.desiredState}`} title={t(queueStateKey)}><i className={`status-dot ${runtime.runner.desiredState === "running" ? "running" : queueRolling ? "armed" : ""}`} /><span>{t(queueStateKey)}</span></span>{stalledFor !== null && <span className="queue-state stalled" title={t("queue.stalledHelp", { minutes: stalledFor })}><i className="status-dot" /><span>{t("queue.stalled", { minutes: stalledFor })}</span></span>}</>}</div><div className="runner-actions"><button className="primary runner-start-button" disabled={runnerControlsDisabled} aria-busy={showStartPending || undefined} onClick={() => void changeRunner("start")}>{t(showStartPending ? "queue.starting" : "queue.start")}</button><button className="pause-button" disabled={runnerControlsDisabled} aria-busy={runnerAction === "pause"} onClick={() => void changeRunner("pause")}>{t(runnerAction === "pause" ? "queue.pausing" : "queue.pause")}</button><button className="interrupt-button" disabled={runnerControlsDisabled} aria-busy={runnerAction === "interrupt"} onClick={() => void changeRunner("interrupt")}>{t(runnerAction === "interrupt" ? "queue.interrupting" : "queue.interrupt")}</button></div></div>
    {runtime.runner.lastError && <div className="runner-error" role="alert">{i18n.errorText(runtime.runner.lastError)}</div>}
    {activeRoots.map((root) => <A2aRootBar key={root.rootId} root={root} disabled={offline} onError={onError} />)}
    <div className="prompt-list" ref={promptWindow} onScroll={onPromptScroll}>{prompts.length === 0 && <div className="empty-prompts">{t(notebookOnly ? "queue.notebookEmpty" : "queue.empty")}</div>}<LoadEarlier shown={canRevealEarlierPrompts} busy={revealingPrompts} label={t("queue.loadEarlier")} busyLabel={t("queue.loadingEarlier")} onReveal={() => void revealEarlierPrompts()} />{visiblePrompts.map((prompt, visibleIndex) => { const index = promptStartIndex + visibleIndex; return <PromptRow key={prompt.id} prompt={prompt} index={index} tabId={bundle.tab.id} locked={locked} statusUnknown={offline} executionDisabled={!runnable} onDrop={reorder} onNativeDragStart={(sourceId) => { nativeDragSource.current = sourceId; if (!sourceId) nativeDragTarget.current = null; }} onNativeDragTarget={(targetId) => { if (nativeDragSource.current) nativeDragTarget.current = targetId; }} onNativeDrop={() => { const sourceId = nativeDragSource.current; const targetId = nativeDragTarget.current; nativeDragSource.current = null; nativeDragTarget.current = null; if (sourceId && targetId) void reorder(sourceId, targetId); }} onChanged={onChanged} onError={onError} />; })}</div>
    {isShell && <div className="queue-shell-notice" role="status">{t("queue.shellNotice")}</div>}
    <div className="add-prompt"><div className="prompt-composer" ref={composerBox}><textarea ref={composer} disabled={disabled || isShell} value={newText} onChange={(event) => editDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void add(); } }} placeholder={t(disabled ? "queue.closedPlaceholder" : offline ? "device.offlineInput" : "queue.inputPlaceholder")} /><div className="prompt-composer-resizer" role="separator" aria-orientation="horizontal" aria-label={t("queue.resizeInput")} title={t("queue.resizeInput")} tabIndex={0} onPointerDown={beginComposerResize} onPointerMove={moveComposerResize} onPointerUp={endComposerResize} onPointerCancel={endComposerResize} onLostPointerCapture={() => { composerResize.current = null; }} onKeyDown={(event) => { if (event.key === "ArrowUp" || event.key === "ArrowDown") { event.preventDefault(); nudgeComposerHeight(event.key === "ArrowUp" ? 20 : -20); } }} /></div><div className="compose-tools"><button className="compose-tool" disabled={!runnable || offline} title={t(runnable ? "queue.timers" : "queue.connectForTimers")} aria-label={t("queue.timers")} onClick={() => { if (!runnable || offline) return; setTimerMounted(true); setTimerOpen(true); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3 4 6M17 3l3 3M5.5 11a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm6.5-3v3.5l2.2 1.4M8 19l-1.5 2M16 19l1.5 2" /></svg></button><button className="compose-tool" disabled={offline} title={t("queue.commonPrompts")} aria-label={t("queue.commonPrompts")} onClick={openCommonPrompts}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg></button></div><button className="primary" disabled={locked || isShell || adding || !newText.trim()} onClick={() => void add()}>{t(adding ? "queue.adding" : "queue.add")}</button></div>
    {timerMounted && <LazyDialogBoundary open={timerOpen} label={t("queue.timers")} onClose={() => setTimerOpen(false)}><Suspense fallback={timerOpen ? <LazyDialogFallback label={t("queue.timers")} /> : null}><TimerDialog open={timerOpen} tabId={tabId} sessionReady={runnable && !isShell} currentThreadId={bundle.tab.session.threadId} provider={bundle.tab.session.provider} onClose={() => setTimerOpen(false)} onError={onError} /></Suspense></LazyDialogBoundary>}
    {commonMounted && <LazyDialogBoundary open={commonOpen} label={t("queue.commonPrompts")} onClose={() => setCommonOpen(false)}><Suspense fallback={commonOpen ? <LazyDialogFallback label={t("queue.commonPrompts")} /> : null}><CommonPromptDialog open={commonOpen} canInsert={!disabled && !isShell} onClose={() => setCommonOpen(false)} onInsert={insertFromLibrary} onError={onError} /></Suspense></LazyDialogBoundary>}
  </div>;
}

/**
 * One unfinished collaboration, on the conversation that is in it.
 *
 * It shows what the root has spent and how long it has been going, and it
 * carries the only two controls a person needs: finish and stop. Elapsed time
 * counts wall clock -- waiting for a reply and a pause are part of it -- so it
 * ticks locally instead of asking the server.
 */
function A2aRootBar({ root, disabled, onError }: { root: A2aRootSummary; disabled: boolean; onError: (error: unknown) => void }) {
  const { api } = useDevice();
  const { t } = useI18n();
  const [busy, setBusy] = useState<"finish" | "stop" | null>(null);
  const [, tick] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const timer = window.setInterval(tick, 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const act = async (action: "finish" | "stop") => {
    if (busy) return;
    setBusy(action);
    try { await api(`/api/a2a/roots/${root.rootId}/${action}`, jsonBody({})); }
    catch (reason) { onError(reason); }
    finally { setBusy(null); }
  };
  const started = root.startedAt ? Date.parse(root.startedAt) : Number.NaN;
  const minutes = Number.isFinite(started) ? Math.max(0, Math.round((Date.now() - started) / 60_000)) : null;
  const duration = minutes === null ? "-" : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${minutes % 60}m`;
  return <div className="a2a-bar" role="status">
    <i className="status-dot a2a" />
    <strong>{t("a2a.root", { skill: root.skill })}</strong>
    <span>{t("a2a.role", { role: root.role, level: root.level })}</span>
    <span className="a2a-soft">{t("a2a.soft")}</span>
    <span>{t("a2a.participants", { count: root.participants })}</span>
    <span>{t("a2a.budget", { used: root.usedMessages, total: root.limits.messages })}</span>
    <span>{t("a2a.elapsed", { duration })}</span>
    {root.status === "ending" && <span className="a2a-note">{t("a2a.ending")}</span>}
    {root.sessionClosed && <span className="a2a-note">{t("a2a.sessionClosed")}</span>}
    {root.advice !== "continue" && <span className="a2a-note">{t(`a2a.advice.${root.advice}` as "a2a.advice.wrap_up")}</span>}
    <span className="a2a-actions">
      <button className="link-button" disabled={busy !== null || disabled} onClick={() => void act("finish")}>{t(busy === "finish" ? "a2a.finishing" : "a2a.finish")}</button>
      <button className="link-button" disabled={busy !== null || disabled} title={root.status === "ending" ? t("a2a.stopAgain") : undefined} onClick={() => void act("stop")}>{t(busy === "stop" ? "a2a.finishing" : "a2a.stop")}</button>
    </span>
  </div>;
}

function LazyDialogFallback({ label }: { label: string }) {
  const { t } = useI18n();
  return <div className="modal-overlay" role="status"><div className="modal-shell lazy-dialog"><div className="spinner" /><strong>{label}</strong><span>{t("action.processing")}</span></div></div>;
}

/**
 * Sizes a queue row's text box to the prompt it holds, up to a cap.
 *
 * The measurement has to happen after layout and at the box's real width, so
 * it reruns when the text changes, when editing swaps the padding, and when
 * the column is resized. The observer compares widths only: reacting to the
 * height it just set would loop.
 */
/**
 * Send: a right-pointing arrow whose tail is notched inward, with a short
 * stroke running right out of that notch. The queue's other control is a
 * glyph, so this is drawn as strokes at the same weight rather than filled.
 */
function SendIcon() {
  return <svg className="send-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M3.4 3.6 20.6 12 3.4 20.4 6.4 12Z" />
    <path d="M6.4 12h6.2" />
  </svg>;
}

function useAutoSizedTextarea(ref: { current: HTMLTextAreaElement | null }, text: string, editing: boolean): void {
  const measuredWidth = useRef(0);
  const resize = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = "auto";
    const metrics = readTextareaMetrics(element);
    element.style.height = `${autoSizedHeight(metrics)}px`;
  }, [ref]);
  useLayoutEffect(() => { resize(); }, [resize, text, editing]);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    measuredWidth.current = element.clientWidth;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      if (Math.abs(width - measuredWidth.current) < 1) return;
      measuredWidth.current = width;
      resize();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, resize]);
}

let promptTextMeasureContext: CanvasRenderingContext2D | null | undefined;

function measuredPromptTextWidth(element: HTMLTextAreaElement, text: string): number {
  if (promptTextMeasureContext === undefined) promptTextMeasureContext = document.createElement("canvas").getContext("2d");
  const context = promptTextMeasureContext;
  if (!context) return Number.NaN;
  const style = getComputedStyle(element);
  context.font = `${style.fontStyle} ${style.fontVariant} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const letterSpacing = Number.parseFloat(style.letterSpacing);
  const widthOf = (line: string) => context.measureText(line).width + (Number.isFinite(letterSpacing) ? Math.max(0, Array.from(line).length - 1) * letterSpacing : 0);
  const textWidth = Math.max(0, ...text.replace(/\r\n?/g, "\n").split("\n").map(widthOf));
  const boxWidth = [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth]
    .reduce((total, value) => total + (Number.parseFloat(value) || 0), 0);
  // A small caret allowance makes "touching" the action bar wrap before the
  // glyphs visually collide at fractional browser zoom levels.
  return Math.ceil(textWidth + boxWidth + 2);
}

function usePromptActionsBelow(
  rowRef: { current: HTMLDivElement | null },
  editorRef: { current: HTMLTextAreaElement | null },
  actionRef: { current: HTMLDivElement | null },
  text: string,
  editing: boolean,
): boolean {
  const [below, setBelow] = useState(() => /[\r\n]/.test(text));
  const measure = useCallback(() => {
    const row = rowRef.current;
    const editor = editorRef.current;
    const actions = actionRef.current;
    if (!row || !editor || !actions) return;
    const rowStyle = getComputedStyle(row);
    const rowRect = row.getBoundingClientRect();
    const editorRect = editor.getBoundingClientRect();
    const rightInset = (Number.parseFloat(rowStyle.paddingRight) || 0) + (Number.parseFloat(rowStyle.borderRightWidth) || 0);
    const fullWidth = Math.max(0, rowRect.right - rightInset - editorRect.left);
    const next = promptActionsNeedOwnRow({
      hasHardLineBreak: /[\r\n]/.test(text),
      textWidth: measuredPromptTextWidth(editor, text),
      fullWidth,
      actionWidth: actions.getBoundingClientRect().width,
      gap: Number.parseFloat(rowStyle.columnGap) || 0,
    });
    setBelow((current) => current === next ? current : next);
  }, [actionRef, editing, editorRef, rowRef, text]);
  useLayoutEffect(() => { measure(); }, [measure]);
  useEffect(() => {
    const row = rowRef.current;
    const actions = actionRef.current;
    if (!row || !actions || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(actions);
    return () => observer.disconnect();
  }, [actionRef, measure, rowRef]);
  return below;
}

/**
 * A long prompt owns the wheel only while its four-line textarea can move in
 * that direction. At either edge, move the queue list explicitly so disabled
 * and read-only textareas behave the same across Chromium versions.
 */
const promptWheelHandoffBuffers = new WeakMap<HTMLTextAreaElement, WheelHandoffBufferState>();

function handoffPromptTextareaWheel(event: ReactWheelEvent<HTMLDivElement>) {
  const target = event.target instanceof Element ? event.target.closest("textarea") : null;
  if (!(target instanceof HTMLTextAreaElement) || !event.currentTarget.contains(target)) return;
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) { promptWheelHandoffBuffers.delete(target); return; }
  const promptList = event.currentTarget.closest<HTMLElement>(".prompt-list");
  if (!promptList) return;
  const lineHeight = Number.parseFloat(getComputedStyle(target).lineHeight);
  const delta = wheelDeltaPixels(event.deltaY, event.deltaMode, lineHeight, promptList.clientHeight);
  const decision = bufferedWheelHandoff(target, delta, promptWheelHandoffBuffers.get(target) ?? null, event.timeStamp);
  if (decision.state) promptWheelHandoffBuffers.set(target, decision.state);
  else promptWheelHandoffBuffers.delete(target);
  if (!decision.consume) return;
  event.preventDefault();
  event.stopPropagation();
  if (decision.outerDelta) promptList.scrollTop += decision.outerDelta;
}

function PromptRow({ prompt, index, tabId, locked, statusUnknown, executionDisabled, onDrop, onNativeDragStart, onNativeDragTarget, onNativeDrop, onChanged, onError }: { prompt: PromptRecord; index: number; tabId: string; locked: boolean; statusUnknown: boolean; executionDisabled: boolean; onDrop: (sourceId: string, targetId: string) => void; onNativeDragStart: (sourceId: string | null) => void; onNativeDragTarget: (targetId: string) => void; onNativeDrop: () => void; onChanged: (echo?: unknown) => void; onError: (error: unknown) => void }) {
  const { api } = useDevice();
  const i18n = useI18n();
  const { t } = i18n;
  const editable = !locked && !["completed", "running", "dispatching"].includes(prompt.status);
  const [text, setText] = useState(prompt.text);
  const [editing, setEditing] = useState(false);
  const [insertingNow, setInsertingNow] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  useAutoSizedTextarea(editor, text, editing);
  const actionsBelow = usePromptActionsBelow(row, editor, actions, text, editing);
  useEffect(() => { setText(prompt.text); setEditing(false); }, [prompt.text, prompt.status]);
  const beginEdit = () => { if (!editable) return; setEditing(true); requestAnimationFrame(() => { editor.current?.focus({ preventScroll: true }); editor.current?.select(); }); };
  const save = async () => {
    if (!editable) return;
    if (!text.trim()) { onError(new PromptorApiError("PROMPT_EMPTY", t("queue.promptEmpty"), 400, false)); return; }
    if (text.trim() === prompt.text) { setEditing(false); return; }
    // The row shows the clean prompt, so the prefix is rebuilt from the
    // metadata on the way back -- the server parses the same string it wrote.
    try { const echo = await api(`/api/tabs/${tabId}/prompts/${prompt.id}`, { method: "PATCH", body: JSON.stringify({ text: text.trim() }) }); setEditing(false); onChanged(echo); }
    catch (reason) { onError(reason); }
  };
  const remove = async () => { try { onChanged(await api(`/api/tabs/${tabId}/prompts/${prompt.id}`, { method: "DELETE" })); } catch (reason) { onError(reason); } };
  const retry = async () => { if (executionDisabled) return; try { onChanged(await api(`/api/tabs/${tabId}/prompts/${prompt.id}/retry`, jsonBody({}))); } catch (reason) { onError(reason); } };
  const skip = async () => { if (executionDisabled) return; try { onChanged(await api(`/api/tabs/${tabId}/prompts/${prompt.id}/skip`, jsonBody({}))); } catch (reason) { onError(reason); } };
  const insertNow = async () => {
    if (locked || executionDisabled || insertingNow || prompt.status !== "pending") return;
    const replacementText = editing ? text.trim() : undefined;
    if (editing && !replacementText) { onError(new PromptorApiError("PROMPT_EMPTY", t("queue.promptEmpty"), 400, false)); return; }
    setInsertingNow(true);
    try {
      onChanged(await api(`/api/tabs/${tabId}/prompts/${prompt.id}/insert-now`, jsonBody(replacementText === undefined ? {} : { text: replacementText })));
      setEditing(false);
    }
    catch (reason) { onError(reason); }
    finally { setInsertingNow(false); }
  };
  const pendingStatus = prompt.status === "pending";
  const pending = pendingStatus && !locked;
  // In flight when its machine went away: neither "running" nor "interrupted"
  // is known to be true until that machine says so again.
  const shownStatus = statusUnknown && (prompt.status === "running" || prompt.status === "dispatching") ? "unknown" : prompt.status;
  const pointerDown = (event: PointerEvent<HTMLDivElement>) => { if (!pending || event.pointerType === "mouse" || event.button !== 0) return; event.currentTarget.setPointerCapture(event.pointerId); event.currentTarget.classList.add("dragging"); };
  const pointerUp = (event: PointerEvent<HTMLDivElement>) => { if (event.pointerType === "mouse") return; event.currentTarget.classList.remove("dragging"); if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); const targetId = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(".prompt-row.pending")?.dataset.promptId; if (pending && targetId) onDrop(prompt.id, targetId); };
  const mouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!pending || event.button !== 0 || (event.target as HTMLElement).closest("textarea, button")) return;
    const handle = event.currentTarget.querySelector<HTMLElement>(".drag-handle") ?? event.currentTarget; handle.classList.add("dragging");
    const release = (releaseEvent: globalThis.MouseEvent) => { const targetId = document.elementFromPoint(releaseEvent.clientX, releaseEvent.clientY)?.closest<HTMLElement>(".prompt-row.pending")?.dataset.promptId; handle.classList.remove("dragging"); if (targetId && targetId !== prompt.id) onDrop(prompt.id, targetId); };
    window.addEventListener("mouseup", release, { once: true });
  };
  const nativeDragStart = (event: DragEvent<HTMLDivElement>) => { if ((event.target as HTMLElement).closest("textarea, button")) { event.preventDefault(); return; } event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", prompt.id); onNativeDragStart(prompt.id); };
  return <div ref={row} className={`prompt-row ${shownStatus} ${locked ? "locked" : ""} ${actionsBelow ? "actions-below" : "actions-inline"}`} data-prompt-id={prompt.id} draggable={pending && !editing} onWheelCapture={handoffPromptTextareaWheel} onMouseDown={mouseDown} onDragStart={nativeDragStart} onDragEnd={() => onNativeDragStart(null)} onDragEnter={(event) => { if (pending) { event.preventDefault(); onNativeDragTarget(prompt.id); } }} onDragOver={(event) => { if (pending) { event.preventDefault(); onNativeDragTarget(prompt.id); } }} onDrop={(event) => { if (!pending) return; event.preventDefault(); event.stopPropagation(); onNativeDrop(); }}><div className="prompt-index">{prompt.status === "completed" ? "✓" : index + 1}</div><div className={`drag-handle ${pending ? "enabled" : ""}`} title={pending ? t("queue.drag") : undefined} onPointerDown={pointerDown} onPointerUp={pointerUp} onPointerCancel={(event) => event.currentTarget.classList.remove("dragging")}>⠿</div><textarea ref={editor} value={text} disabled={!editable} readOnly={!editing} className={editing ? "editing" : ""} onChange={(event) => setText(event.target.value)} onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); void save(); } }} rows={1} /><div ref={actions} className="prompt-side"><span className="prompt-status">{prompt.a2a && <span className="a2a-badge" title={prompt.a2a.fromTabId ? `rootId ${prompt.a2a.rootId}` : t("a2a.root", { skill: prompt.a2a.skill })}>{t("a2a.badge", { skill: prompt.a2a.skill })}</span>}{prompt.status === "completed" && prompt.completedAt && <time>{i18n.formatTime(prompt.completedAt)}</time>}<span>{shownStatus === "unknown" ? t("device.statusUnknown") : promptStatusLabel(i18n, prompt.status)}</span></span>{pendingStatus && <div className="prompt-icon-group"><button className="prompt-edit-button" aria-label={t(editing ? "action.save" : "queue.edit")} title={t(editing ? "action.save" : "queue.edit")} disabled={locked || insertingNow} onClick={() => editing ? void save() : beginEdit()}>{editing ? "✓" : "✎"}</button><button className="prompt-send-button insert-now-button" aria-label={t(insertingNow ? "queue.insertingNow" : "queue.insertNow")} aria-busy={insertingNow || undefined} title={t("queue.insertNowHelp")} disabled={locked || executionDisabled || insertingNow} onClick={() => void insertNow()}><SendIcon /></button></div>}{prompt.status === "failed" || prompt.status === "interrupted" ? <><button className="link-button" disabled={locked || executionDisabled} onClick={() => void retry()}>{t("queue.retry")}</button><button className="link-button" disabled={locked || executionDisabled} onClick={() => void skip()}>{t("queue.skip")}</button></> : null}{editable && <button className="delete-button" aria-label={t("queue.deletePrompt")} onClick={() => void remove()}>×</button>}</div></div>;
}

/**
 * A web conversation's right pane.
 *
 * The browser window is a real window of its own -- `chatgpt.com` refuses to
 * be framed, and an iframe would be a different, signed-out context anyway --
 * so this is a status panel, not a terminal. Remotely it is the same panel
 * minus the controls that only mean something on the machine running the
 * browser; the conversation link is deliberately there, because opening it in
 * your own browser is the remote equivalent of looking at the window.
 */
function ChatGptPanel({ bundle, active, documentIntent, onError }: { bundle: TabBundle; active: boolean; documentIntent: DocumentOpenIntent | null; onError: (error: unknown) => void }) {
  const device = useDevice();
  const { api, native: localControls } = device;
  const viewer = useDocumentViewer(documentIntent, active, documentTransportFor(device));
  useDocumentContent(viewer, active, onError);
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const session = bundle.tab.session;
  const conversationId = session.threadId ?? session.sessionId;
  const url = conversationId ? `https://chatgpt.com/c/${conversationId}` : "https://chatgpt.com/";
  // "Connecting" here almost always means one thing: the window is open and
  // waiting to be signed in. Saying that beats a spinner.
  const state = session.state === "error" || bundle.runtime.terminal.state === "error"
    ? "error"
    : session.state === "ready" ? "ready" : "signIn";
  const files = bundle.answers.answers.at(-1)?.metadata?.files;
  const reimportProfile = async () => {
    if (busy) return;
    setBusy(true);
    try { await api("/api/chatgpt/profile/refresh", jsonBody({})); }
    catch (reason) { onError(reason); }
    finally { setBusy(false); }
  };
  const bringToFront = async () => {
    if (busy) return;
    setBusy(true);
    try { await api(`/api/tabs/${bundle.tab.id}/chatgpt/front`, jsonBody({})); }
    catch (reason) { onError(reason); }
    finally { setBusy(false); }
  };
  return <div className="terminal-card chatgpt-card">
    <div className="terminal-heading">
      <span><i className={`status-dot ${state === "ready" ? "running" : state === "error" ? "error" : ""}`} /><span className="terminal-title-text">{t("provider.chatgpt")}</span></span>
      <span className="terminal-meta">{t(state === "ready" ? "chatgpt.ready" : state === "error" ? "chatgpt.error" : "chatgpt.signIn")}</span>
    </div>
    {viewer.visible ? <div className="terminal-body"><DocumentView state={viewer.state} loader={viewer.loader} onClose={() => viewer.loader.close()} /></div> : <div className="chatgpt-body">
      <div className="chatgpt-row"><span>{t("chatgpt.conversation")}</span><a href={url} target="_blank" rel="noreferrer">{conversationId ?? t("chatgpt.noConversation")}</a></div>
      {Array.isArray(files) && files.length > 0 && <div className="chatgpt-row"><span>{t("chatgpt.files")}</span><code>{(files as string[]).map((file) => file.split(/[\/]/).at(-1)).join("、")}</code></div>}
      {state === "signIn" && <p className="field-hint chatgpt-signin">{t(localControls ? "chatgpt.signInHint" : "chatgpt.signInRemote")}</p>}
      <p className="field-hint">{t(localControls ? "chatgpt.localHint" : "chatgpt.remoteHint")}</p>
      {localControls && <div className="session-actions">
        <button className="ghost" disabled={busy} onClick={() => void bringToFront()}>{t("chatgpt.bringToFront")}</button>
        <button className="ghost" disabled={busy} title={t("chatgpt.reimportHelp")} onClick={() => void reimportProfile()}>{t("chatgpt.reimport")}</button>
      </div>}
    </div>}
  </div>;
}

function TerminalPanel({ tabId, provider, runtime, theme, active, closed, offline, documentIntent, projectionSupported, onBundle, onMessage, onError }: { tabId: string; provider: AgentProvider; runtime: RuntimeFile; theme: "light" | "dark"; active: boolean; closed: boolean; offline: boolean; documentIntent: DocumentOpenIntent | null; projectionSupported: boolean; onBundle: (partial: Partial<TabBundle>) => void; onMessage: (message: any) => void; onError: (error: unknown) => void }) {
  // Sockets, keys and caches all belong to the machine that owns this
  // conversation (docs/MULTI_DEVICE_FEDERATION_IMPLEMENTATION.md §9).
  const device = useDevice();
  const cacheKey = device.cacheKey(tabId);
  const gateSend = (socket: WebSocket, text: string) => device.gate.send(socket, text);
  const gateReceive = (socket: WebSocket, data: unknown) => device.gate.receive(socket, data);
  const attachSocket = (socket: WebSocket, onReady: () => void) => device.gate.attachSocket(socket, onReady);
  const i18n = useI18n();
  const { t } = i18n;
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const terminalInput = useRef<(data: string) => void>(() => undefined);
  const socket = useRef<WebSocket | null>(null);
  const reconnect = useRef<(() => void) | null>(null);
  const scheduleLayout = useRef<(() => void) | null>(null);
  const activeRef = useRef(active);
  const closedRef = useRef(closed);
  // The owning machine is away: there is nothing to connect to until it is
  // back, and every attempt in between would only be a failure to report.
  const offlineRef = useRef(offline);
  const themeRef = useRef(theme);
  const providerRef = useRef(provider);
  const callbacks = useRef({ onBundle, onMessage, onError });
  const subscriptionController = useRef<((includeTerminal: boolean) => void) | null>(null);
  const documentViewer = useDocumentViewer(documentIntent, active, documentTransportFor(device));
  const { loader: documentLoader, state: documentState, visible: documentVisible } = documentViewer;
  const documentVisibleRef = useRef(documentVisible);
  const [connected, setConnected] = useState(false);
  const [hasOutput, setHasOutput] = useState(false);
  const [projectionFailed, setProjectionFailed] = useState(false);
  // The full raw stream only for the machine serving a loopback page; any
  // conversation reached through another machine gets projection, even from
  // localhost (docs/MULTI_DEVICE_FEDERATION_IMPLEMENTATION.md §9.5).
  const transportMode: TerminalTransportMode = projectionSupported && !projectionFailed
    ? (device.native ? resolveAutomaticTerminalTransport(location.hostname) : "projection")
    : "raw";
  const runnerBusy = runnerHasActiveWork(runtime.runner);
  closedRef.current = closed;
  activeRef.current = active;
  offlineRef.current = offline;
  themeRef.current = theme;
  providerRef.current = provider;
  callbacks.current = { onBundle, onMessage, onError };
  documentVisibleRef.current = documentVisible;
  useEffect(() => {
    if (!host.current) return;
    setConnected(false);
    setHasOutput(false);
    let disposed = false;
    let reconnectTimer: number | null = null;
    let connectFrame: number | null = null;
    let resizeFrame: number | null = null;
    let terminalWriteSequence = 0;
    let terminalWriteEpoch = 0;
    let terminalWriteQueue = Promise.resolve();
    let connectedOnce = false;
    const alarm = createConnectionAlarm();
    const projectionMode = transportMode === "projection";
    // Reconnecting with no cursor makes the server resend the whole scroll
    // buffer. Prefer the last parsed terminal checkpoint; raw bytes remain a
    // fallback until the first checkpoint has been captured.
    const remembered = transportMode === "projection" ? null : readCachedRawTerminal(cacheKey);
    const rendered = transportMode === "projection" ? null : readCachedRenderedTerminal(cacheKey);
    const restore = rendered && (!remembered || rendered.generation === remembered.generation) ? rendered : null;
    const cached = restore ?? remembered;
    const cursor: { generation: string | null; nextOffset: number | null } = cached
      ? { generation: cached.generation, nextOffset: cached.nextOffset }
      : { generation: null, nextOffset: null };
    if (restore) rememberRawTerminal(cacheKey, restore.generation, restore.nextOffset, new Uint8Array(), true);
    let projectionState: ProjectionScreenState | null = transportMode === "projection" ? readCachedProjection(cacheKey) : null;
    let projectionRenderPending = 0;
    let rawLeaseWritable = true;
    let awaitingRawOneShot = false;
    let rawOneShotAttempts = 0;
    /** The last subscription this socket asked for, replayed once it is proved. */
    let lastSubscription: { includeTerminal: boolean; snapshots: boolean; boundedCatchUp: boolean } | null = null;
    /**
     * Which sections of the bundle this socket already holds, so a reconnect
     * fetches only what moved. Four hashes rather than one over the whole
     * bundle: the section that changes on almost every event is `runtime`, and
     * it is 2% of the bytes.
     */
    let heldSnapshotTags: Record<string, string> | null = null;
    // What was last asked for, so the wanted state can be reconciled against
    // it from whatever the page's visibility actually is. A latched transition
    // could not recover from an event that never arrived.
    let terminalSubscribed = false;
    // Keys pressed while the subscription is briefly away, replayed in order
    // once it is back. Bounded because a page that never resubscribes should
    // forget what was typed at it, not accumulate it.
    const heldInput: string[] = [];
    const pendingProjectionInput: string[] = [];
    const initialSize = restore
      ? { cols: restore.cols, rows: restore.rows }
      : !projectionMode && runtime.terminal.cols !== null && runtime.terminal.rows !== null
        ? { cols: runtime.terminal.cols, rows: runtime.terminal.rows }
        : null;
    const term = new Terminal({ ...(initialSize ?? (projectionMode ? { cols: 80, rows: PROJECTION_VIEWPORT_ROWS } : {})), cursorBlink: false, cursorStyle: "block", cursorInactiveStyle: "none", fontFamily: "Cascadia Code, Consolas, monospace", fontSize: 14, lineHeight: 1.18, theme: getTerminalTheme(themeRef.current), scrollback: projectionMode ? 0 : 5000, allowProposedApi: true });
    host.current.classList.toggle("projection", projectionMode);
    const hostElement = host.current;
    const fit = new FitAddon(); const serializer = new SerializeAddon();
    term.loadAddon(fit); term.loadAddon(serializer); term.open(hostElement); term.blur(); terminal.current = term;
    // In raw mode xterm either scrolls its main buffer or forwards the wheel
    // to a mouse-aware TUI. Blocking both paths left long CLI conversations
    // stuck at the visible window even though their history was available.
    term.attachCustomWheelEventHandler((event) => {
      if (!projectionMode) {
        if (term.buffer.active.type === "normal" && term.buffer.active.baseY > 0) {
          const lines = terminalScrollbackWheelLines(event.deltaY, event.deltaMode, term.rows);
          if (lines) {
            term.scrollLines(lines);
            event.preventDefault();
            event.stopPropagation();
            return false;
          }
        }
        return true;
      }
      event.preventDefault();
      event.stopPropagation();
      return false;
    });
    let paintedGeneration: string | null = null;
    let paintedOffset = 0;
    let checkpointValid = true;
    const cursorQuietScheduler = new TerminalCursorQuietScheduler((suppressed) => {
      host.current?.classList.toggle("terminal-updating", suppressed);
    });
    const resizeScheduler = new TerminalResizeScheduler(({ cols, rows }) => {
      if (documentVisibleRef.current || projectionMode || !rawLeaseWritable) return;
      const ws = socket.current;
      if (ws?.readyState === WebSocket.OPEN) gateSend(ws, JSON.stringify({ type: "terminal.resize", tabId, cols, rows }));
    }, 220, initialSize);
    const beginTerminalUpdate = () => {
      const sequence = ++terminalWriteSequence;
      cursorQuietScheduler.beginWrite();
      return sequence;
    };
    const finishTerminalUpdate = (sequence: number) => {
      if (sequence !== terminalWriteSequence) return;
      cursorQuietScheduler.finishWrite();
    };
    const queueTerminalWrite = (fresh: Uint8Array, sequence: number, epoch: number, checkpoint?: { generation: string; nextOffset: number }, reveal = false) => {
      const owned = fresh.slice();
      terminalWriteQueue = terminalWriteQueue.then(async () => {
        if (disposed || epoch !== terminalWriteEpoch) { finishTerminalUpdate(sequence); return; }
        const chunkBytes = owned.length >= 64 * 1024 ? 32 * 1024 : Math.max(1, owned.length);
        let wroteChunk = false;
        for (let offset = 0; offset < owned.length; offset += chunkBytes) {
          if (disposed || epoch !== terminalWriteEpoch) {
            if (wroteChunk) checkpointValid = false;
            finishTerminalUpdate(sequence);
            return;
          }
          const chunk = owned.subarray(offset, Math.min(owned.length, offset + chunkBytes));
          await new Promise<void>((resolve) => term.write(chunk, resolve));
          wroteChunk = true;
          if (disposed || epoch !== terminalWriteEpoch) {
            checkpointValid = false;
            finishTerminalUpdate(sequence);
            return;
          }
          if (offset + chunkBytes < owned.length) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        if (checkpoint) { paintedGeneration = checkpoint.generation; paintedOffset = checkpoint.nextOffset; }
        if (reveal) hostElement.classList.remove("terminal-restoring");
        term.options.cursorBlink = false;
        finishTerminalUpdate(sequence);
      }).catch(() => {
        checkpointValid = false;
        if (reveal) hostElement.classList.remove("terminal-restoring");
        finishTerminalUpdate(sequence);
      });
    };
    const protocol = location.protocol === "https:" ? "wss" : "ws";
    const inputHandle = terminalInputHandle(tabId);
    const writeInput = (data: string) => {
      const ws = socket.current;
      if (closedRef.current || ws?.readyState !== WebSocket.OPEN) return;
      // 92 bytes to carry one character, 21,759 times in a measured day, at
      // 1.03x compression. The tab id becomes a handle the server resolves
      // against this socket's own subscriptions, and printable text skips
      // base64 -- together about 36 bytes for the same keystroke.
      gateSend(ws, JSON.stringify(terminalInputIsPlain(data)
        ? { type: TERMINAL_INPUT_COMPACT_TYPE, s: inputHandle, d: data }
        : { type: TERMINAL_INPUT_COMPACT_TYPE, s: inputHandle, b: encodeBase64(data) }));
    };
    // One frame per character: 3,682 of them in a measured hour, all 92 bytes,
    // none compressed. Typed characters are batched for less time than the gap
    // between keystrokes; anything that is a command rather than a character
    // goes out with whatever is buffered, in order.
    const inputCoalescer = createInputCoalescer(writeInput);
    const sendInputNow = (data: string) => {
      // Dropped, not held: keys typed at a machine that is away must not
      // arrive in a burst once it is back (§6.3).
      if (offlineRef.current || documentVisibleRef.current || (!projectionMode && !rawLeaseWritable)) return;
      const disposition = terminalInputDisposition({
        subscribed: terminalSubscribed,
        wanted: terminalSubscriptionWanted({ hidden: pageIsHidden(), documentVisible: documentVisibleRef.current, active: activeRef.current }),
        snapshotInFlight: awaitingRawOneShot,
      });
      if (disposition === "send") { inputCoalescer.push(data); return; }
      if (disposition === "drop") return;
      if (heldInput.length < HELD_INPUT_KEYSTROKES) heldInput.push(data);
      if (disposition === "hold-and-resubscribe") sendSubscription(true, false, true);
    };
    const flushProjectionInput = () => {
      if (projectionRenderPending > 0 || pendingProjectionInput.length === 0) return;
      for (const data of pendingProjectionInput.splice(0)) sendInputNow(data);
    };
    const sendInput = (data: string) => {
      // A projection frame carries the input modes used to encode the next
      // keystroke. Hold input for the few milliseconds in which xterm applies
      // those controlled mode sequences, then forward it immediately.
      if (projectionMode && projectionRenderPending > 0) {
        pendingProjectionInput.push(data);
        return;
      }
      sendInputNow(data);
    };
    terminalInput.current = sendInput;
    const queueProjectionWrite = (state: ProjectionScreenState, sequence: number, epoch: number, reset: boolean) => {
      projectionRenderPending += 1;
      let settled = false;
      const settleProjectionWrite = () => {
        if (settled) return;
        settled = true;
        projectionRenderPending = Math.max(0, projectionRenderPending - 1);
        finishTerminalUpdate(sequence);
        flushProjectionInput();
      };
      terminalWriteQueue = terminalWriteQueue.then(async () => {
        try {
          if (disposed || epoch !== terminalWriteEpoch) return;
          if (reset) term.reset();
          if (term.cols !== state.cols || term.rows !== state.viewportRows) term.resize(state.cols, state.viewportRows);
          await new Promise<void>((resolve) => term.write(projectionScreenToAnsi(state), resolve));
          term.options.cursorBlink = false;
        } finally {
          settleProjectionWrite();
        }
      }).catch(() => {
        settleProjectionWrite();
      });
    };
    const inputDisposable = term.onData(sendInput);
    // Alt+Up / Alt+Down reach the PTY as themselves. xterm.js would rewrite
    // them into Ctrl+Up / Ctrl+Down, which is why Codex's "Alt+↑ to answer"
    // did nothing; see altArrowSequence. Every event type of the chord is
    // taken from xterm so it cannot also emit its own version.
    term.attachCustomKeyEventHandler((event) => {
      const sequence = altArrowSequence(event);
      if (!sequence) return true;
      if (event.type === "keydown") sendInput(sequence);
      return false;
    });
    const foregroundQuery = term.parser.registerOscHandler(10, (data) => {
      if (!projectionMode && data.trim() === "?") sendInput(`\x1b]10;${themeRef.current === "light" ? "rgb:1d1d/2727/3838" : "rgb:e5e5/eded/f8f8"}\x1b\\`);
      return true;
    });
    const backgroundQuery = term.parser.registerOscHandler(11, (data) => {
      if (!projectionMode && data.trim() === "?") sendInput(`\x1b]11;${themeRef.current === "light" ? "rgb:f8f8/fafa/fcfc" : "rgb:0f0f/1717/2222"}\x1b\\`);
      return true;
    });
    const colorSchemeQuery = term.parser.registerCsiHandler({ prefix: "?", final: "n" }, (params) => {
      if (params[0] !== 996) return false;
      if (!projectionMode) sendInput(themeRef.current === "light" ? "\x1b[?997;2n" : "\x1b[?997;1n");
      return true;
    });
    const cursorBlinkOn = term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      if (params.length !== 1 || params[0] !== 12) return false;
      term.options.cursorBlink = false;
      return true;
    });
    const cursorBlinkOff = term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      if (params.length !== 1 || params[0] !== 12) return false;
      term.options.cursorBlink = false;
      return true;
    });
    const sendSize = () => {
      resizeFrame = null;
      if (!activeRef.current || documentVisibleRef.current || projectionMode) return;
      // A divider drag walks the pane through one intermediate size per frame.
      // Resizing xterm for each rebuilds every visible row, and the PTY resize
      // behind it repaints the TUI's whole screen. The gesture finishes first;
      // onPaneDragEnd below runs this once, at the size it stopped at.
      if (paneDragActive()) return;
      try {
        const dimensions = fit.proposeDimensions();
        if (!dimensions) return;
        const cols = Math.max(20, dimensions.cols);
        const rows = Math.max(5, dimensions.rows);
        // The emulator follows whatever the PTY will actually be running at,
        // never the raw proposal. Small changes are deliberately not forwarded
        // to ConPTY (Codex repaints its whole screen on every PTY resize, which
        // is enormous for a resumed long thread) -- but the emulator must then
        // hold the PTY's size too, or the two wrap text differently and a
        // cursor-repainting TUI degrades a little more with every frame.
        const target = resizeScheduler.effectiveSize({ cols, rows });
        if (!sameTerminalSize({ cols: term.cols, rows: term.rows }, target)) term.resize(target.cols, target.rows);
        if (socket.current?.readyState === WebSocket.OPEN) resizeScheduler.schedule({ cols, rows });
      } catch { /* element can be between layouts */ }
    };
    const scheduleSize = () => {
      if (resizeFrame !== null) return;
      resizeFrame = requestAnimationFrame(sendSize);
    };
    scheduleLayout.current = scheduleSize;
    const applyPageVisibility = () => {
      const wanted = terminalSubscriptionWanted({ hidden: pageIsHidden(), documentVisible: documentVisibleRef.current, active: activeRef.current });
      if (wanted === terminalSubscribed || socket.current?.readyState !== WebSocket.OPEN) return;
      if (!wanted) {
        awaitingRawOneShot = false;
        sendSubscription(false);
        return;
      }
      // Bounded, so the server answers a short absence with the few bytes that
      // were missed and a long one with catchUpExceeded -- which comes back as
      // a single screen snapshot instead of a replay.
      rawOneShotAttempts = 0;
      sendSubscription(true, false, true);
      scheduleSize();
    };
    // Three listeners for one question: a browser that drops a visibilitychange
    // (or never sends one because the page was restored from the back/forward
    // cache) still tells us on focus or pageshow, and the reconciliation above
    // makes acting on any of them idempotent.
    document.addEventListener("visibilitychange", applyPageVisibility);
    window.addEventListener("pageshow", applyPageVisibility);
    window.addEventListener("focus", applyPageVisibility);
    const observer = new ResizeObserver(scheduleSize); observer.observe(host.current);
    const releasePaneDrag = onPaneDragEnd(scheduleSize);
    const currentTerminalSubscription = (boundedCatchUp = false) => projectionMode
      ? {
        mode: "projection",
        viewportRows: PROJECTION_VIEWPORT_ROWS,
        fps: 2,
        generation: projectionState?.generation ?? null,
        revision: projectionState?.revision ?? null,
        sizeEpoch: projectionState?.sizeEpoch ?? null,
      }
      : {
        mode: "raw",
        generation: cursor.generation,
        nextOffset: cursor.nextOffset,
        ...(boundedCatchUp ? { maxCatchUpBytes: DOCUMENT_RAW_CATCH_UP_BYTES } : {}),
      };
    const pageIsHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
    const sendSubscription = (includeTerminal: boolean, snapshots = false, boundedCatchUp = false) => {
      const ws = socket.current;
      if (ws?.readyState !== WebSocket.OPEN) return;
      // Remembered so it can be sent again once the handshake completes: the
      // first one went out while the connection was still unproved, and the
      // server refuses everything but the proof until then.
      lastSubscription = { includeTerminal, snapshots, boundedCatchUp };
      terminalSubscribed = includeTerminal;
      if (!includeTerminal) heldInput.length = 0;
      // After the subscribe, never before it: the socket keeps them in order,
      // so the server has the stream back by the time the keys arrive.
      else for (const held of heldInput.splice(0)) inputCoalescer.push(held);
      gateSend(ws, JSON.stringify({
        type: "subscribe",
        terminalProtocolVersion: 2,
        tabIds: [tabId],
        snapshots,
        details: true,
        ...(snapshots && heldSnapshotTags ? { snapshotTags: { [tabId]: heldSnapshotTags } } : {}),
        terminals: includeTerminal ? { [tabId]: currentTerminalSubscription(boundedCatchUp) } : {},
      }));
    };
    const requestRawOneShot = () => {
      const ws = socket.current;
      if (projectionMode || ws?.readyState !== WebSocket.OPEN) return;
      if (rawOneShotAttempts >= 2) {
        callbacks.current.onError({ code: "TERMINAL_SCREEN_UNAVAILABLE", message: t("terminal.screenUnavailable") });
        return;
      }
      rawOneShotAttempts += 1;
      awaitingRawOneShot = true;
      // Retire the raw stream first. The following one-shot is generated from
      // the server's parsed screen and carries the matching raw cursor.
      sendSubscription(false);
      gateSend(ws, JSON.stringify({ type: "terminal.screen.snapshot.request", tabId, viewportRows: Math.max(5, Math.min(60, term.rows)), oneShot: true }));
    };
    const requestSync = () => {
      const ws = socket.current;
      if (ws?.readyState !== WebSocket.OPEN) return;
      if (projectionMode) {
        gateSend(ws, JSON.stringify({
          type: "terminal.screen.snapshot.request",
          tabId,
          generation: projectionState?.generation ?? null,
          streamId: projectionState?.streamId ?? null,
          revision: projectionState?.revision ?? null,
          sizeEpoch: projectionState?.sizeEpoch ?? null,
          viewportRows: PROJECTION_VIEWPORT_ROWS,
        }));
      } else {
        gateSend(ws, JSON.stringify({ type: "terminal.sync", tabId, cursor }));
      }
    };
    const handleOutput = (message: any) => {
      if (documentVisibleRef.current) return;
      if (message.catchUpExceeded === true) {
        requestRawOneShot();
        return;
      }
      const generation = String(message.generation ?? "");
      const startOffset = Number(message.startOffset);
      const endOffset = Number(message.endOffset);
      if (!generation || !Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset) || endOffset < startOffset) return;
      let updateSequence: number | null = null;
      let resetApplied = false;
      if (message.reset || cursor.generation !== generation || cursor.nextOffset === null) {
        terminalWriteEpoch += 1;
        updateSequence = beginTerminalUpdate();
        hostElement.classList.add("terminal-restoring");
        term.reset();
        term.options.cursorBlink = false;
        cursor.generation = generation;
        cursor.nextOffset = startOffset;
        paintedGeneration = generation;
        paintedOffset = startOffset;
        resetApplied = true;
        setHasOutput(false);
      }
      if (cursor.generation !== generation) { if (updateSequence !== null) finishTerminalUpdate(updateSequence); requestSync(); return; }
      if (startOffset > cursor.nextOffset!) { if (updateSequence !== null) finishTerminalUpdate(updateSequence); requestSync(); return; }
      if (endOffset <= cursor.nextOffset!) {
        if (resetApplied) hostElement.classList.remove("terminal-restoring");
        if (updateSequence !== null) finishTerminalUpdate(updateSequence);
        return;
      }
      const bytes = Uint8Array.from(atob(String(message.dataBase64 ?? "")), (char) => char.charCodeAt(0));
      const overlap = Math.max(0, cursor.nextOffset! - startOffset);
      const fresh = bytes.subarray(Math.min(overlap, bytes.length));
      cursor.nextOffset = endOffset;
      rememberRawTerminal(cacheKey, generation, endOffset, fresh, Boolean(message.reset) || updateSequence !== null);
      if (fresh.length) {
        updateSequence ??= beginTerminalUpdate();
        setHasOutput(true);
        const sequence = updateSequence;
        queueTerminalWrite(fresh, sequence, terminalWriteEpoch, { generation, nextOffset: endOffset }, resetApplied);
      } else {
        if (endOffset > 0) setHasOutput(true);
        if (updateSequence !== null) hostElement.classList.remove("terminal-restoring");
        if (updateSequence !== null) finishTerminalUpdate(updateSequence);
      }
    };
    const handleScreen = (message: TerminalScreenFrame) => {
      if (documentVisibleRef.current) return;
      const result = applyProjectionFrame(projectionState, message);
      if (result.needsSnapshot) {
        requestSync();
        return;
      }
      if (!result.applied || !result.state) return;
      const reset = message.full;
      if (reset) terminalWriteEpoch += 1;
      projectionState = result.state;
      rememberProjection(cacheKey, result.state);
      const sequence = beginTerminalUpdate();
      setHasOutput(true);
      queueProjectionWrite(result.state, sequence, terminalWriteEpoch, reset);
    };
    const handleRawOneShot = (message: TerminalScreenFrame) => {
      if (!awaitingRawOneShot || message.oneShot !== true) return;
      const rawNextOffset = Number(message.rawNextOffset);
      const result = applyProjectionFrame(null, message);
      if (!Number.isSafeInteger(rawNextOffset) || rawNextOffset < 0 || !result.applied || !result.state) {
        awaitingRawOneShot = false;
        callbacks.current.onError({ code: "TERMINAL_SCREEN_UNAVAILABLE", message: t("terminal.screenUnavailable") });
        return;
      }
      awaitingRawOneShot = false;
      rawOneShotAttempts = 0;
      const state = result.state;
      const bytes = new TextEncoder().encode(projectionScreenToAnsi(state));
      terminalWriteEpoch += 1;
      hostElement.classList.add("terminal-restoring");
      term.reset();
      term.options.cursorBlink = false;
      cursor.generation = message.generation;
      cursor.nextOffset = rawNextOffset;
      paintedGeneration = null;
      rememberRawTerminal(cacheKey, message.generation, rawNextOffset, bytes, true);
      setHasOutput(true);
      queueTerminalWrite(bytes, beginTerminalUpdate(), terminalWriteEpoch, { generation: message.generation, nextOffset: rawNextOffset }, true);
      sendSubscription(true, false, true);
      scheduleSize();
    };
    const connect = () => {
      if (disposed || closedRef.current || offlineRef.current || !activeRef.current || socket.current?.readyState === WebSocket.OPEN || socket.current?.readyState === WebSocket.CONNECTING) return;
      const ws = new WebSocket(device.wsUrl());
      socket.current = ws;
      // Encrypted frames are binary; without this they arrive as Blobs.
      ws.binaryType = "arraybuffer";
      // The subscribe sent on open was refused while this connection was still
      // unproved, so it is asked for again the moment the far end confirms the
      // key. Without this the terminal stays blank until something else
      // happens to resubscribe it.
      attachSocket(ws, () => {
        if (lastSubscription) sendSubscription(lastSubscription.includeTerminal, lastSubscription.snapshots, lastSubscription.boundedCatchUp);
      });
      ws.onopen = () => {
        if (disposed || closedRef.current || offlineRef.current || !activeRef.current) { closeSocketQuietly(ws); return; }
        alarm.noteSuccess();
        setConnected(true);
        const reconnecting = connectedOnce;
        if (!projectionMode && reconnecting) resizeScheduler.invalidate();
        connectedOnce = true;
        // TabView already loaded its bundle over REST. This socket needs the
        // terminal cursor snapshot and live tab events, not a duplicate bundle.
        subscriptionController.current = (documentIsVisible) => {
          if (documentIsVisible) {
            awaitingRawOneShot = false;
            rawOneShotAttempts = 0;
            sendSubscription(false);
          } else if (projectionMode) sendSubscription(true);
          else requestRawOneShot();
        };
        const wanted = terminalSubscriptionWanted({ hidden: pageIsHidden(), documentVisible: documentVisibleRef.current, active: activeRef.current });
        sendSubscription(wanted, reconnecting);
        if (!projectionMode && wanted) scheduleSize();
      };
      ws.onmessage = async (event) => {
        try {
          const message = await gateReceive(ws, event.data);
          if (!message) return;
          if (!projectionMode && message.type === "terminal.output") handleOutput(message);
          else if (!projectionMode && message.type === "terminal.screen" && message.oneShot === true) handleRawOneShot(message as TerminalScreenFrame);
          else if (projectionMode && message.type === "terminal.screen") handleScreen(message as TerminalScreenFrame);
          else if (!projectionMode && message.type === "terminal.lease" && message.tabId === tabId) rawLeaseWritable = message.writable === true;
          else if (message.type === "snapshot" && message.data) {
            // Remembered only after the sections are handed over, so a tag
            // never claims more than this page actually holds.
            callbacks.current.onBundle(message.data as Partial<TabBundle>);
            heldSnapshotTags = message.snapshotTags && typeof message.snapshotTags === "object" ? message.snapshotTags : null;
          }
          else if (["runner.changed", "runtime.changed", "prompts.changed", "answers.changed", "answer.added", "answer.changed", "tab.changed", "terminal.state"].includes(message.type)) {
            callbacks.current.onMessage(message);
            if (message.type === "terminal.state") {
              if (!projectionMode && (message.state === "starting" || message.state === "running")) resizeScheduler.invalidate();
              if (!projectionMode) scheduleSize();
            }
          } else if (message.type === "error" && message.error) {
            // The server and this page disagree about whether the terminal is
            // subscribed. That is something to fix, not something to report:
            // reconciling puts the stream back if the page should have one.
            if (String(message.error.code ?? "") === "TERMINAL_NOT_SUBSCRIBED") {
              terminalSubscribed = false;
              applyPageVisibility();
              return;
            }
            if (awaitingRawOneShot && String(message.error.code ?? "").startsWith("TERMINAL_")) awaitingRawOneShot = false;
            if (projectionMode && String(message.error.code ?? "").startsWith("TERMINAL_PROJECTION")) setProjectionFailed(true);
            callbacks.current.onError(message.error);
          }
        } catch { /* ignore malformed terminal frames */ }
      };
      // Errors are counted, not announced. The close handler below decides
      // whether the reader needs to know, because only it can tell a drop that
      // reconnects from an outage that does not.
      ws.onerror = () => { /* handled on close */ };
      ws.onclose = (event) => {
        noteSocketClosed(event.code);
        if (socket.current !== ws) return;
        socket.current = null;
        if (subscriptionController.current) subscriptionController.current = null;
        if (disposed) return;
        setConnected(false);
        if (closedRef.current || offlineRef.current || !activeRef.current || deliberateCloses.has(ws)) return;
        // The hub saying the machine is gone is not this terminal failing:
        // the sidebar shows it and the view refreshes when it is back. It
        // still backs off, in case that news is slow to reach this page.
        const machineAway = event.code === FederationClose.deviceUnavailable || event.code === FederationClose.hubUnreachable;
        if (alarm.noteFailure() && !machineAway) callbacks.current.onError({ code: "TERMINAL_WEBSOCKET_FAILED", message: t("terminal.connectionLost") });
        reconnectTimer = window.setTimeout(scheduleConnect, reconnectDelay(alarm.failures()));
      };
    };
    const scheduleConnect = () => {
      if (disposed || connectFrame !== null || closedRef.current || offlineRef.current || !activeRef.current) return;
      // Let React paint the selected conversation before replaying a large TUI
      // buffer. Otherwise xterm parsing can make the whole page look blank on
      // the first tab switch even though its data has already loaded.
      connectFrame = requestAnimationFrame(() => {
        connectFrame = requestAnimationFrame(() => {
          connectFrame = null;
          connect();
        });
      });
    };
    reconnect.current = scheduleConnect;
    // Repaint from memory before reconnecting. A parsed checkpoint avoids
    // visually fast-forwarding through a long TUI's old repaint stream.
    if (restore?.ansi) {
      hostElement.classList.add("terminal-restoring");
      setHasOutput(true);
      queueTerminalWrite(new TextEncoder().encode(restore.ansi), beginTerminalUpdate(), terminalWriteEpoch, { generation: restore.generation, nextOffset: restore.nextOffset }, true);
    } else if (remembered?.data.length) {
      hostElement.classList.add("terminal-restoring");
      setHasOutput(true);
      queueTerminalWrite(remembered.data, beginTerminalUpdate(), terminalWriteEpoch, { generation: remembered.generation, nextOffset: remembered.nextOffset }, true);
    } else if (projectionState) {
      setHasOutput(true);
      queueProjectionWrite(projectionState, beginTerminalUpdate(), terminalWriteEpoch, true);
    }
    if (!closedRef.current && activeRef.current) scheduleConnect();
    return () => {
      disposed = true;
      reconnect.current = null;
      subscriptionController.current = null;
      scheduleLayout.current = null;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (connectFrame !== null) cancelAnimationFrame(connectFrame);
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      resizeScheduler.dispose();
      cursorQuietScheduler.dispose();
      terminalWriteSequence += 1;
      observer.disconnect();
      document.removeEventListener("visibilitychange", applyPageVisibility);
      window.removeEventListener("pageshow", applyPageVisibility);
      window.removeEventListener("focus", applyPageVisibility);
      releasePaneDrag();
      inputDisposable.dispose(); foregroundQuery.dispose(); backgroundQuery.dispose(); colorSchemeQuery.dispose(); cursorBlinkOn.dispose(); cursorBlinkOff.dispose();
      inputCoalescer.flush(); inputCoalescer.dispose();
      if (terminalInput.current === sendInput) terminalInput.current = () => undefined;
      closeSocketQuietly(socket.current); terminal.current = null; socket.current = null;
      // Save the parsed terminal, not the raw TUI repaint stream. A later tab
      // selection restores one bounded screen/scrollback checkpoint and asks
      // the server only for bytes emitted after the last painted offset.
      void terminalWriteQueue.finally(() => {
        if (!projectionMode && checkpointValid && paintedGeneration) {
          try {
            rememberRenderedTerminal(cacheKey, {
              generation: paintedGeneration,
              nextOffset: paintedOffset,
              cols: term.cols,
              rows: term.rows,
              ansi: serializer.serialize({ scrollback: 1000 }),
            });
          } catch { /* fall back to the byte cache if the terminal was reset */ }
        }
        term.dispose();
      });
    };
  }, [tabId, transportMode]);
  useEffect(() => {
    subscriptionController.current?.(documentVisible);
    if (documentVisible) {
      terminal.current?.blur();
    }
    else if (activeRef.current) scheduleLayout.current?.();
  }, [documentVisible]);
  useDocumentContent(documentViewer, active, onError);
  useEffect(() => {
    if (!active) {
      closeSocketQuietly(socket.current);
      setConnected(false);
      terminal.current?.blur();
      return;
    }
    reconnect.current?.();
    const frame = requestAnimationFrame(() => {
      scheduleLayout.current?.();
      const term = terminal.current;
      if (term) term.refresh(0, Math.max(0, term.rows - 1));
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);
  useEffect(() => { if (runnerBusy) terminal.current?.blur(); }, [runnerBusy]);
  useEffect(() => {
    themeRef.current = theme;
    if (terminal.current) terminal.current.options.theme = getTerminalTheme(theme);
  }, [theme]);
  useEffect(() => {
    closedRef.current = closed;
    if (closed) {
      closeSocketQuietly(socket.current);
      setConnected(false);
    } else reconnect.current?.();
  }, [closed]);
  useEffect(() => {
    offlineRef.current = offline;
    if (offline) {
      closeSocketQuietly(socket.current);
      setConnected(false);
      terminal.current?.blur();
    } else reconnect.current?.();
  }, [offline]);
  const sendTerminalShortcut = (value: string) => {
    const data = terminalShortcutInput(value);
    if (!data || closed || offline || !connected || documentVisible) return;
    terminalInput.current(data);
  };
  const placeholder = t(runtime.terminal.state === "stopped" ? "terminal.notStarted" : runtime.terminal.state === "starting" ? "terminal.startingHelp" : runtime.terminal.state === "running" ? "terminal.runningHelp" : runtime.terminal.state === "error" ? "terminal.failedHelp" : "terminal.exitedHelp");
  const terminalProvider = provider === "claude" ? t("provider.claude") : provider === "cursor" ? t("provider.cursor") : provider === "shell" ? t("provider.shell") : provider === "chatgpt" ? t("provider.chatgpt") : t("provider.codex");
  const terminalStatus = closed ? t("terminal.closed") : terminalStateLabel(i18n, runtime.terminal.state);
  const inputStatus = t(closed ? "terminal.inputDisabled" : offline ? "device.offline" : connected ? "terminal.inputConnected" : "terminal.inputConnecting");
  const transportLabel = t(transportMode === "projection" ? "terminal.modeProjection" : "terminal.modeRaw");
  return <div className={`terminal-card ${closed ? "locked" : ""} ${runnerBusy ? "runner-busy" : ""} ${documentVisible ? "document-open" : ""}`}>
    <div className="terminal-heading">
      <span><i className={`status-dot ${runtime.terminal.state === "running" ? "running" : runtime.terminal.state === "error" ? "error" : ""}`} role="img" aria-label={terminalStatus} title={terminalStatus} /><span className="terminal-title-text">PowerShell / {terminalProvider}</span></span>
      <span className="terminal-meta">
        <label className="terminal-key-control" title={t("terminal.keyInputHelp")}>
          <span className="sr-only">{t("terminal.keyInput")}</span>
          <select aria-label={t("terminal.keyInput")} defaultValue="" disabled={closed || offline || !connected || documentVisible} onChange={(event) => { sendTerminalShortcut(event.currentTarget.value); event.currentTarget.value = ""; }}>
            <option value="">{t("terminal.keyInput")}</option>
            <option value="shift-tab">Shift+Tab</option>
            <option value="shift-left">Shift+←</option>
            <option value="shift-up">Shift+↑</option>
            <option value="escape-twice">Esc*2</option>
            <option value="escape">Esc</option>
            <option value="tab">Tab</option>
            <option value="alt-up">Alt+↑</option>
          </select>
          <KeyInputIcon />
        </label>
        <span className={`terminal-channel-status ${transportMode}`} title={`${inputStatus} · ${transportLabel}`}>
          <i className={`connection-dot ${connected ? "connected" : ""}`} role="img" aria-label={inputStatus} />
          <strong>{transportLabel}</strong>
        </span>
      </span>
    </div>
    {runtime.terminal.lastError && <div className="terminal-error">{i18n.errorText(runtime.terminal.lastError)}</div>}
    <div className={`terminal-body ${theme} ${transportMode} ${closed ? "locked" : ""}`} onMouseDown={() => { if (!closed && !offline && !documentVisible) terminal.current?.focus(); }}><div className={`terminal-host ${documentVisible ? "document-hidden" : ""}`} ref={host} />{documentVisible ? <DocumentView state={documentState} loader={documentLoader} onClose={() => documentLoader.close()} /> : <>{!hasOutput && <div className="terminal-placeholder">{closed ? t("terminal.closedPlaceholder") : placeholder}</div>}</>}</div>
  </div>;
}

function getTerminalTheme(theme: "light" | "dark") {
  return theme === "light" ? {
    background: "#f8fafc", foreground: "#1d2738", cursor: "#3157c8", selectionBackground: "#9bb4ff66",
    black: "#1d2738", brightBlack: "#64728a", white: "#e7edf6", brightWhite: "#ffffff",
  } : {
    background: "#0f1722", foreground: "#e5edf8", cursor: "#9bb4ff", selectionBackground: "#526baf88",
    black: "#263246", brightBlack: "#a6b4c9", white: "#dbe5f5", brightWhite: "#f8fafc",
  };
}

function encodeBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
