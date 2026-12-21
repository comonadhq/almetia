import { z } from "zod";
import { buildPortalDocumentUrl } from "./clipper";

const targetId = z.string().trim().min(1).nullable().optional();
const replyFields = z.object({
  mode: z.enum(["page_as_seen", "url_only"]).optional(),
  truncatedToUrlOnly: z.boolean().optional(),
  queuedOffline: z.boolean().optional(),
  queuedChainedWork: z.boolean().optional(),
  queueEntryId: z.string().min(1).optional(),
  captureEventId: targetId,
  documentId: targetId,
  highlightId: targetId,
  highlightCaptureEventId: targetId,
  duplicate: z.boolean().optional(),
  deduplicated: z.boolean().optional(),
  resolvedToInbox: z.boolean().optional(),
  transcriptAttached: z.boolean().optional(),
  authExpired: z.boolean().optional(),
  spaceLapsed: z.boolean().optional(),
  error: z.string().optional(),
  notice: z.string().optional(),
});
export const SaveReplySchema = z.discriminatedUnion("ok", [
  replyFields.extend({ ok: z.literal(false) }),
  replyFields.extend({ ok: z.literal(true) }).refine((reply) => {
    if (reply.queuedOffline || reply.queuedChainedWork)
      return Boolean(reply.queueEntryId);
    return Boolean(
      reply.documentId ||
      reply.highlightId ||
      (reply.captureEventId && reply.queueEntryId),
    );
  }),
]);
export type SaveReply = z.infer<typeof SaveReplySchema>;

export function savedUrl(
  base: string,
  documentId: string | null,
  highlightId: string | null,
): string | null {
  if (documentId === null)
    return highlightId === null
      ? null
      : base + "/highlights/" + encodeURIComponent(highlightId);
  const documentUrl = buildPortalDocumentUrl(documentId, base);
  return highlightId === null
    ? documentUrl
    : documentUrl + "?highlight=" + encodeURIComponent(highlightId);
}

export type SaveFeedback = {
  state: "saved" | "pending" | "queued" | "failed";
  message: string;
  detail?: string | undefined;
  portalUrl?: string | null | undefined;
  queueEntryId?: string | undefined;
  captureEventId?: string | null | undefined;
};

export function describeSave(
  reply: SaveReply,
  request: {
    projectName: string | null;
    portalBase: string;
    standalone: boolean;
    video: boolean;
    linkPassage: boolean;
    pageAsSeen: boolean;
    existingDocumentId: string | null;
  },
): SaveFeedback {
  const { captureEventId, queueEntryId } = reply;
  const progress = { captureEventId, queueEntryId };
  const failed = (message: string): SaveFeedback => ({
    ...progress,
    state: "failed",
    message,
  });
  if (!reply.ok)
    return failed(
      reply.error ?? "The save failed. Check the draft and try again.",
    );
  const fallback = reply.resolvedToInbox && request.projectName !== null;
  const target = fallback
    ? "Inbox"
    : (request.projectName ?? (request.standalone ? "Highlights" : "Inbox"));
  const detail = fallback ? "The selected Project was unavailable." : undefined;
  const urlOnly =
    request.pageAsSeen &&
    (reply.mode === "url_only" || reply.truncatedToUrlOnly);
  const prefix = reply.truncatedToUrlOnly
    ? "Page exceeded 5 MB."
    : "Page DOM unavailable.";
  if (reply.queuedOffline) {
    return {
      ...progress,
      state: "queued",
      message: "Saved to offline queue. Will sync automatically.",
      detail:
        reply.notice ??
        (urlOnly ? prefix + " Only the URL is queued." : detail),
    };
  }
  const documentId = reply.documentId ?? null;
  const highlightId = reply.highlightId ?? null;
  if (
    reply.queuedChainedWork ||
    (documentId === null &&
      !request.standalone &&
      captureEventId &&
      !highlightId)
  ) {
    return {
      ...progress,
      state: "pending",
      message: "Saving to " + target + ".",
      detail:
        reply.notice ??
        (urlOnly ? prefix + " Almetia will fetch the URL." : detail),
    };
  }
  if (
    (request.linkPassage && !highlightId) ||
    (!request.standalone && !documentId) ||
    (request.existingDocumentId && request.existingDocumentId !== documentId) ||
    (request.standalone && (!highlightId || documentId))
  ) {
    return failed(
      "Could not confirm this save. Check Almetia before you retry.",
    );
  }
  const portalUrl = savedUrl(request.portalBase, documentId, highlightId);
  const duplicate = highlightId ? reply.deduplicated : reply.duplicate;
  let message: string;
  if (request.existingDocumentId)
    message = duplicate ? "Passage already saved." : "Passage saved.";
  else if (duplicate)
    message =
      "Already saved. Open the existing " +
      (highlightId ? "passage" : "page") +
      (fallback ? " in Inbox." : ".");
  else if (request.video)
    message = reply.transcriptAttached
      ? highlightId
        ? "Video, transcript, and highlight saved."
        : "Video and transcript saved."
      : highlightId
        ? "Video and highlight saved."
        : "Video saved.";
  else if (urlOnly)
    message =
      prefix +
      (highlightId
        ? " Saved URL and highlight for server fetch."
        : " Saved URL only for server fetch.");
  else message = "Saved to " + target + ".";
  return {
    ...progress,
    state: "saved",
    message,
    portalUrl,
    detail:
      reply.notice ??
      (request.existingDocumentId
        ? undefined
        : (request.video || urlOnly) && !duplicate
          ? "Find it in " + target + "."
          : detail),
  };
}
