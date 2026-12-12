import { PromptorApiError } from "./i18n.js";

// Expected link/preview limitations. Permission, server and document read
// failures are not notices and must remain visible for diagnosis or retry.
const temporaryDocumentCodes = new Set([
  "DOCUMENT_LINK_INVALID",
  "DOCUMENT_NOT_FOUND",
  "DOCUMENT_IS_DIRECTORY",
  "DOCUMENT_REMOTE_FORMAT_UNSUPPORTED",
  "DOCUMENT_ENCODING_UNSUPPORTED",
  "DOCUMENT_TOO_LARGE",
]);

export function scheduleDocumentNoticeDismissal(error: unknown, dismiss: () => void): (() => void) | undefined {
  if (!(error instanceof PromptorApiError) || !temporaryDocumentCodes.has(error.code)) return;
  const timer = setTimeout(dismiss, 60_000);
  return () => clearTimeout(timer);
}
