import {
  type AlmetiaDb,
  documents,
  documentSnapshots,
  highlights,
  learningEnrolments,
  notes,
} from "@almetia/db";
import { isUnreadNoneDocument } from "@almetia/domain-recall";
import {
  type LearningSubject,
  type MemoriseInput,
  type MemoriseReceipt,
  type MemoriseSource,
  type PreviewRecallInput,
  type PreviewRecallResult,
  MemoriseDraftSchema,
  MemoriseReceiptSchema,
  missingPhrase,
  prepareHighlight,
  projectMarkdownToReaderText,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import {
  principalHasScope,
  sha256Hex,
  type SpacePrincipal,
} from "../auth/jwks";
import { createHighlightAndIndex, draftRecallCard } from "./brain";
import {
  completeCaptureEventInTx,
  computeCapturePayloadDigest,
  recordCaptureEventInTx,
} from "./captures";
import { createRecallCard, lastRetirement } from "./learning";

export function requireMemoriseAccess(
  principal: SpacePrincipal,
  source: MemoriseSource,
  confirm: boolean,
) {
  const permitted =
    source.kind === "note"
      ? principalHasScope(principal, "brain:read")
      : principalHasScope(principal, "highlights:read") &&
        (source.kind !== "selection" ||
          (principalHasScope(principal, "documents:read") &&
            principalHasScope(principal, "source:read") &&
            (!confirm || principalHasScope(principal, "highlights:write"))));
  if (!permitted || principal.grantId !== undefined) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This source requires additional access.",
    });
  }
}

function stale(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: "The source changed. Open a new preview.",
  });
}

function missing(): never {
  throw new TRPCError({ code: "NOT_FOUND", message: "Source unavailable." });
}

async function sourceDetail(
  tx: AlmetiaDb,
  actor: SpacePrincipal,
  source: MemoriseSource,
) {
  const { spaceId } = actor;
  switch (source.kind) {
    case "note": {
      const [note] = await tx
        .select({
          title: notes.title,
          body: notes.bodyMarkdown,
          revision: notes.syncSeq,
        })
        .from(notes)
        .where(
          and(
            eq(notes.spaceId, spaceId),
            eq(notes.id, source.noteId),
            isNull(notes.deletedAt),
          ),
        )
        .limit(1)
        .for("share");
      if (!note) return missing();
      return {
        subject: source,
        text: note.body.trim() || note.title,
        title: note.title,
        author: null,
        revision: note.revision,
        eligible: true,
      };
    }
    case "highlight": {
      const [row] = await tx
        .select({
          text: highlights.text,
          title: highlights.attributedWork,
          author: highlights.attributedTo,
          revision: highlights.syncSeq,
          documentId: highlights.documentId,
        })
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.id, source.highlightId),
            isNull(highlights.deletedAt),
          ),
        )
        .limit(1)
        .for("share");
      if (!row) return missing();
      const doc = row.documentId
        ? await readDocument(tx, spaceId, row.documentId)
        : null;
      const visible = !doc || principalHasScope(actor, "documents:read");
      return {
        subject: source,
        text: row.text,
        title: visible
          ? (doc?.title ?? row.title ?? "Standalone Highlight")
          : "Highlight",
        author: visible ? (doc?.author ?? row.author) : null,
        revision: row.revision,
        eligible: !isUnreadNoneDocument(doc?.readingStatus, doc?.brainStatus),
      };
    }
    case "selection": {
      const doc = await readDocument(tx, spaceId, source.documentId);
      const [snapshot] = await tx
        .select({
          id: documentSnapshots.id,
          markdown: documentSnapshots.markdownContent,
        })
        .from(documentSnapshots)
        .where(
          and(
            eq(documentSnapshots.spaceId, spaceId),
            eq(documentSnapshots.documentId, source.documentId),
            isNull(documentSnapshots.deletedAt),
          ),
        )
        .orderBy(
          desc(documentSnapshots.capturedAt),
          desc(documentSnapshots.syncSeq),
          desc(documentSnapshots.id),
        )
        .limit(1)
        .for("share");
      const { anchor } = source;
      if (!snapshot || snapshot.id !== anchor.snapshotId) return stale();
      const { plainText } = projectMarkdownToReaderText(snapshot.markdown);
      const { startOffset, endOffset, exact, prefix, suffix } = anchor;
      if (
        !exact.trim() ||
        endOffset > plainText.length ||
        plainText.slice(startOffset, endOffset) !== exact ||
        !plainText.slice(0, startOffset).endsWith(prefix) ||
        !plainText.slice(endOffset).startsWith(suffix)
      )
        return stale();
      const prepared = prepareHighlight({
        kind: "document",
        documentId: source.documentId,
        text: exact,
        anchor,
      });
      const [duplicate] = await tx
        .select({ id: highlights.id, revision: highlights.syncSeq })
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.documentId, source.documentId),
            eq(highlights.contentHash, sha256Hex(prepared.hashMaterial)),
            isNull(highlights.deletedAt),
          ),
        )
        .limit(1)
        .for("share");
      const subject: LearningSubject | null = duplicate
        ? { kind: "highlight", highlightId: duplicate.id }
        : null;
      return {
        subject,
        text: exact,
        title: doc.title,
        author: doc.author,
        revision: duplicate?.revision ?? null,
        eligible: !isUnreadNoneDocument(doc.readingStatus, doc.brainStatus),
      };
    }
    default: {
      const invalid: never = source;
      return invalid;
    }
  }
}

async function readDocument(tx: AlmetiaDb, spaceId: string, id: string) {
  const [doc] = await tx
    .select({
      title: documents.title,
      author: documents.author,
      readingStatus: documents.readingStatus,
      brainStatus: documents.brainStatus,
    })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, id),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
  return doc ?? missing();
}

export async function loadMemoriseSource(
  tx: AlmetiaDb,
  actor: SpacePrincipal,
  source: MemoriseSource,
  enrolmentLock: "share" | "update",
) {
  const { spaceId } = actor;
  const detail = await sourceDetail(tx, actor, source);
  const { subject, text, title, author, eligible } = detail;
  const [enrolment] = subject
    ? await tx
        .select({ status: learningEnrolments.status })
        .from(learningEnrolments)
        .where(
          and(
            eq(learningEnrolments.spaceId, spaceId),
            isNull(learningEnrolments.deletedAt),
            subject.kind === "note"
              ? eq(learningEnrolments.noteId, subject.noteId)
              : eq(learningEnrolments.highlightId, subject.highlightId),
          ),
        )
        .limit(1)
        .for(enrolmentLock)
    : [];
  const paused = enrolment?.status === "paused";
  const version = computeCapturePayloadDigest({
    spaceId,
    source,
    detail,
    paused,
    retirement: subject
      ? await lastRetirement(tx, spaceId, subject)
      : undefined,
  });
  return { version, text, title, author, eligible, paused };
}

export async function suggestRecall(
  preview: Omit<PreviewRecallResult, "suggestion">,
  mode: PreviewRecallInput["mode"],
): Promise<PreviewRecallResult> {
  const draft = await draftRecallCard(
    preview.text.slice(0, 20_000),
    preview.title,
    mode,
  ).catch(() => null);
  const parsed = MemoriseDraftSchema.safeParse(
    mode === "cloze" && draft ? { mode, front: draft.front } : draft,
  );
  if (
    !parsed.success ||
    parsed.data.mode !== mode ||
    (mode === "cloze" &&
      !preview.text.includes(missingPhrase(parsed.data.front) ?? ""))
  ) {
    return { ...preview, suggestion: null };
  }
  return { ...preview, suggestion: parsed.data };
}

export async function memorise(
  tx: AlmetiaDb,
  actor: SpacePrincipal,
  input: MemoriseInput,
): Promise<MemoriseReceipt> {
  const { source, draft, version, operationId } = input;
  const { spaceId } = actor;
  const capture = await recordCaptureEventInTx(tx, actor, {
    provider: "api",
    idempotencyKey: `memorise:${operationId}`,
    payload: {
      kind: "memorise",
      requestDigest: computeCapturePayloadDigest({ source, draft, version }),
    },
  });
  if (capture.kind === "existing" && capture.event.state === "completed") {
    return MemoriseReceiptSchema.parse(capture.event.resultSummary);
  }
  if (capture.kind !== "claimed") {
    throw new TRPCError({
      code: "CONFLICT",
      message: "This confirmation already belongs to another request.",
    });
  }
  const current = await loadMemoriseSource(tx, actor, source, "update");
  if (current.version !== version) return stale();
  const back = draft.mode === "qa" ? draft.back : missingPhrase(draft.front);
  if (!back || (draft.mode === "cloze" && !current.text.includes(back))) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Choose a phrase from the source.",
    });
  }
  let subject: LearningSubject;
  if (source.kind === "selection") {
    const saved = await createHighlightAndIndex(tx, spaceId, {
      documentId: source.documentId,
      text: source.anchor.exact,
      anchor: source.anchor,
      note: source.note,
      color: source.color,
    });
    if (saved.kind !== "ok") return stale();
    subject = { kind: "highlight", highlightId: saved.value.highlight.id };
  } else {
    subject = source;
  }
  const result = await createRecallCard(tx, spaceId, {
    subject,
    mode: draft.mode,
    front: draft.front,
    back,
  });
  if (result.kind !== "ok") return stale();
  const receipt = { cardId: result.value.card.id, subject };
  const completion = await completeCaptureEventInTx(tx, spaceId, {
    eventId: capture.event.id,
    claimToken: capture.claimToken,
    resultHighlightId:
      subject.kind === "highlight" ? subject.highlightId : null,
    resultNoteId: subject.kind === "note" ? subject.noteId : null,
    resultSummary: receipt,
  });
  if (completion.kind !== "updated") return stale();
  return receipt;
}
