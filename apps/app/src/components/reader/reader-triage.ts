import type { TriageState } from "@almetia/schemas";
import { ZodError } from "zod";
import {
  ApiClientError,
  type DocumentItem,
  isOfflineNetworkFailure,
} from "@/lib/api";

export type ReaderState = Pick<
  DocumentItem,
  "id" | "readingStatus" | "brainStatus" | "syncSeq"
>;

export type ArchiveUndo = {
  readonly kind: "undo";
  readonly queue: "inbox" | "later";
  readonly revision: number;
};

export type ReaderIntent =
  | { readonly kind: "move"; readonly queue: TriageState }
  | { readonly kind: "toggleKeep" }
  | ArchiveUndo;

export type ReaderDecision = {
  readonly documentId: string;
  readonly baseSyncSeq: number;
} & (
  | { readonly readingStatus: TriageState }
  | { readonly brainStatus: "none" | "evergreen" }
);

export function resolveReader(
  document: ReaderState,
  intent: ReaderIntent,
): ReaderDecision | null {
  const documentId = document.id;
  const baseSyncSeq = document.syncSeq;
  if (baseSyncSeq === undefined) return null;
  switch (intent.kind) {
    case "move":
      return { documentId, baseSyncSeq, readingStatus: intent.queue };
    case "toggleKeep":
      return {
        documentId,
        baseSyncSeq,
        brainStatus: document.brainStatus === "none" ? "evergreen" : "none",
      };
    case "undo":
      return {
        documentId,
        baseSyncSeq: intent.revision,
        readingStatus: intent.queue,
      };
    default: {
      const unhandled: never = intent;
      return unhandled;
    }
  }
}

type ReaderResult =
  | {
      readonly kind: "saved";
      readonly document: ReaderState;
      readonly undo: ArchiveUndo | null;
    }
  | {
      readonly kind: "reconciled";
      readonly document: ReaderState;
      readonly error: unknown;
    }
  | { readonly kind: "failed"; readonly error: unknown };

export async function applyReader(
  decision: ReaderDecision | null,
  api: {
    readonly write: (change: ReaderDecision) => Promise<{
      readonly document: ReaderState;
      readonly previousReadingStatus?: TriageState | undefined;
    }>;
    readonly read: () => Promise<ReaderState>;
  },
): Promise<ReaderResult> {
  if (decision === null) {
    return {
      kind: "failed",
      error: new Error("Reload the document to check its current state."),
    };
  }
  try {
    const { document, previousReadingStatus } = await api.write(decision);
    const undo =
      "readingStatus" in decision &&
      decision.readingStatus === "archived" &&
      document.readingStatus === "archived" &&
      document.syncSeq !== undefined &&
      (previousReadingStatus === "inbox" || previousReadingStatus === "later")
        ? ({
            kind: "undo",
            queue: previousReadingStatus,
            revision: document.syncSeq,
          } satisfies ArchiveUndo)
        : null;
    return { kind: "saved", document, undo };
  } catch (error) {
    if (
      (error instanceof ApiClientError &&
        (error.status === 409 || error.status >= 500)) ||
      error instanceof ZodError ||
      isOfflineNetworkFailure(error)
    ) {
      try {
        const document = await api.read();
        if (document.id !== decision.documentId)
          return { kind: "failed", error };
        const confirmed =
          "readingStatus" in decision
            ? document.readingStatus === decision.readingStatus
            : document.brainStatus === decision.brainStatus;
        const changed =
          (error instanceof ApiClientError && error.status === 409) ||
          (document.syncSeq !== undefined &&
            document.syncSeq > decision.baseSyncSeq);
        if (!confirmed && !changed) return { kind: "failed", error };
        return {
          kind: "reconciled",
          document: {
            id: document.id,
            readingStatus: document.readingStatus,
            brainStatus: document.brainStatus,
            syncSeq: document.syncSeq,
          },
          error,
        };
      } catch {
        return { kind: "failed", error };
      }
    }
    return { kind: "failed", error };
  }
}
