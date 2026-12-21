import type { PageCaptureResult } from "@almetia/schemas";

export type CaptureFacts = PageCaptureResult;

export type CaptureReceipt = Pick<
  CaptureFacts,
  "captureEventId" | "duplicate" | "resolvedToInbox"
> &
  (
    | { state: "completed"; documentId: string }
    | { state: "pending"; documentId: null }
    | { state: "failed"; documentId: null; error: string }
    | { state: "discarded"; documentId: null; error: string }
  );

export function resolveCapture(facts: CaptureFacts): CaptureReceipt {
  const { captureEventId, duplicate, resolvedToInbox, documentId } = facts;
  const identity = { captureEventId, duplicate, resolvedToInbox };
  if (documentId !== null)
    return { ...identity, state: "completed", documentId };
  if (facts.jobQueued || duplicate)
    return { ...identity, state: "pending", documentId: null };
  return {
    ...identity,
    state: "failed",
    documentId: null,
    error: "The server could not start the save.",
  };
}
