import React, { useEffect, useMemo, useRef, useState } from "react";

import { extractDocumentTarget } from "../shared/document-link.js";
import type { DocumentOpenRequest } from "../shared/document-protocol.js";
import { DocumentLoader, browserDocumentTransport, type DocumentTransport, type DocumentViewerState } from "./document-loader.js";
import { scheduleDocumentNoticeDismissal } from "./document-notice.js";
import { planMarkdownHeadingIds } from "./markdown-headings.js";
import { MarkdownView } from "./markdown-view.js";
import { useI18n } from "./i18n.js";

export type DocumentOpenIntent = {
  id: number;
  request: DocumentOpenRequest;
};

export function useDocumentViewer(intent: DocumentOpenIntent | null, active: boolean, transport: DocumentTransport = browserDocumentTransport) {
  // One loader per view; a view never changes device, so the transport it
  // started with is the right one for its whole life.
  const loader = useMemo(() => new DocumentLoader(transport), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [state, setState] = useState<DocumentViewerState>(loader.state);
  const handledIntent = useRef<number | null>(null);

  useEffect(() => loader.subscribe(setState), [loader]);
  useEffect(() => {
    if (!intent || handledIntent.current === intent.id) return;
    handledIntent.current = intent.id;
    void loader.open(intent.request);
  }, [intent, loader]);
  useEffect(() => { loader.setActive(active); }, [active, loader]);
  useEffect(() => () => loader.close(), [loader]);

  return {
    loader,
    state,
    // Opening performs only the small authorization POST. Terminal traffic is
    // retired after metadata succeeds, before chunk zero is requested.
    visible: state.viewerReserved && state.status !== "closed",
  };
}

/** The same preview lifecycle in the PTY card and the ChatGPT status card. */
export function useDocumentContent(viewer: ReturnType<typeof useDocumentViewer>, active: boolean, onError: (error: unknown) => void) {
  const { state, loader, visible } = viewer;
  useEffect(() => {
    if (active && visible && state.status === "open" && state.nextChunkIndex === 0 && !state.complete) {
      void loader.loadNext(true);
    }
  }, [active, loader, state.complete, state.documentEpoch, state.nextChunkIndex, state.status, visible]);
  const lastDocumentError = useRef<string | null>(null);
  useEffect(() => {
    if (state.status !== "error" || state.docId || !state.error) return;
    if (visible) {
      // A failed link inside a preview already has an inline notice. Don't
      // duplicate it with a toast, or close a new preview when the timer fires.
      const cancel = scheduleDocumentNoticeDismissal(state.error, () => {
        if (loader.state === state) loader.close();
      });
      if (cancel) return cancel;
    }
    const key = `${state.documentEpoch}:${state.error.message}`;
    if (lastDocumentError.current === key) return;
    lastDocumentError.current = key;
    onError(state.error);
  }, [state, onError, loader, visible]);
}

export function DocumentView({ state, loader, onClose }: { state: DocumentViewerState; loader: DocumentLoader; onClose: () => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const scroll = useRef<HTMLDivElement>(null);
  const scrollFrame = useRef<number | null>(null);
  const [anchorPending, setAnchorPending] = useState(false);
  const fragment = state.source ? extractDocumentTarget(state.source.href).fragment : null;
  const headingIds = useMemo(() => planMarkdownHeadingIds(state.markdownBlocks), [state.markdownBlocks]);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);

  useEffect(() => {
    if (!fragment || !scroll.current) { setAnchorPending(false); return; }
    const target = [...scroll.current.querySelectorAll<HTMLElement>("[id]")].find((node) => node.id === fragment);
    if (target) {
      target.scrollIntoView({ block: "start" });
      setAnchorPending(false);
    } else setAnchorPending(!state.complete);
  }, [fragment, state.loadedBytes, state.complete]);

  const onScroll = () => {
    if (scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      const node = scroll.current;
      if (!node || node.scrollHeight - node.scrollTop - node.clientHeight > 200) return;
      void loader.loadNext(false);
    });
  };
  useEffect(() => () => { if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current); }, []);

  const openNestedDocument = (href: string) => {
    if (!state.source || !state.docId) return;
    void loader.open({ href, tabId: state.source.tabId, parentDocId: state.docId });
  };
  const percent = state.totalBytes > 0 ? Math.min(100, Math.round(state.loadedBytes / state.totalBytes * 100)) : 100;
  const progressLabel = `${state.loadedBytes.toLocaleString()} / ${state.totalBytes.toLocaleString()} B · ${percent}%`;
  return <div className="document-view" role="region" aria-label={t("document.viewer")}>
    <div className="document-toolbar">
      <span className="document-title" title={state.name}>{state.name || t("document.opening")}</span>
      <span className="document-progress" title={progressLabel}>{progressLabel}</span>
      <button type="button" className="ghost compact document-close" aria-label={t("document.close")} title={t("document.close")} onClick={onClose}>{t("document.close")}</button>
    </div>
    <div className="document-scroll" ref={scroll} onScroll={onScroll}>
      {state.kind === "text" && <pre className="document-text">{state.textSegments}</pre>}
      {state.kind === "markdown" && <div className="document-markdown markdown">
        {state.markdownBlocks.map((block, index) => <div className="document-markdown-block" style={{ contentVisibility: "auto", containIntrinsicSize: "1px 160px" }} key={`${state.documentEpoch}:${index}`}><MarkdownView source={block} headingIds={headingIds[index]} onDocumentLink={openNestedDocument} /></div>)}
        {state.pendingMarkdown && <pre className="document-markdown-pending">{state.pendingMarkdown}</pre>}
      </div>}
      {state.status === "loading" && <div className="document-loading"><span className="spinner" />{t("document.loading")}</div>}
      {state.status === "opening" && <div className="document-loading"><span className="spinner" />{t("document.opening")}</div>}
      {state.status === "error" && <div className="document-error" role="alert"><strong>{i18n.errorText(state.error)}</strong><button className="ghost" onClick={() => void loader.retry()}>{t("action.retry")}</button></div>}
      {anchorPending && <div className="document-anchor-pending"><span>{t("document.anchorPending")}</span><button className="ghost" onClick={() => void loader.loadNext(true)}>{t("document.loadToAnchor")}</button></div>}
      {!state.complete && state.status !== "loading" && <button className="document-load-more ghost" onClick={() => void loader.loadNext(true)}>{t("document.loadMore")}</button>}
      {state.complete && <div className="document-complete">{t("document.complete")}</div>}
    </div>
  </div>;
}
