import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scheduleDocumentNoticeDismissal } from "./document-notice.js";
import { PromptorApiError } from "./i18n.js";

const apiError = (code: string) => new PromptorApiError(code, code, 400, false);

describe("temporary document notices", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["DOCUMENT_IS_DIRECTORY", "DOCUMENT_NOT_FOUND", "DOCUMENT_REMOTE_FORMAT_UNSUPPORTED"])(
    "keeps %s visible for one minute", (code) => {
      const dismiss = vi.fn();
      scheduleDocumentNoticeDismissal(apiError(code), dismiss);

      vi.advanceTimersByTime(59_999);
      expect(dismiss).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(dismiss).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["DOCUMENT_ACCESS_DENIED", "DOCUMENT_CHUNK_FAILED", "DOCUMENT_OPEN_FAILED", "RUNNER_ERROR"])(
    "does not schedule dismissal for %s", (code) => {
      const dismiss = vi.fn();
      expect(scheduleDocumentNoticeDismissal(apiError(code), dismiss)).toBeUndefined();
      vi.advanceTimersByTime(60_000);
      expect(dismiss).not.toHaveBeenCalled();
    },
  );

  it("cancels dismissal when a notice is closed or replaced", () => {
    const dismiss = vi.fn();
    const cancel = scheduleDocumentNoticeDismissal(apiError("DOCUMENT_IS_DIRECTORY"), dismiss);
    expect(cancel).toBeTypeOf("function");
    cancel?.();
    vi.advanceTimersByTime(60_000);
    expect(dismiss).not.toHaveBeenCalled();
  });
});
