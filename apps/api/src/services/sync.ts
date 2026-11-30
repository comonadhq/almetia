import {
  type AlmetiaDb,
  documents,
  documentSnapshots,
  highlights,
  notes,
  recallCards,
} from "@almetia/db";
import { and, asc, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";

const SnapshotXminRowSchema = z.object({
  xmin: z.coerce.number().int().nonnegative(),
});

export interface SyncPullCursor {
  readonly xid: number;
  readonly seq: number;
}

export interface PullSpaceDeltaParams {
  readonly sinceXid: number;
  readonly sinceSeq: number;
  readonly limit: number;
}

interface SyncDocumentDto {
  readonly id: string;
  readonly spaceId: string;
  readonly kind: string;
  readonly title: string;
  readonly author: string | null;
  readonly canonicalUrl: string | null;
  readonly readingStatus: string;
  readonly brainStatus: string;
  readonly fetchStatus: string;
  readonly readingProgress: number;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

interface SyncSnapshotDto {
  readonly id: string;
  readonly spaceId: string;
  readonly documentId: string;
  readonly markdownContent: string;
  readonly extractedWith: string;
  readonly contentHash: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly capturedAt: string;
  readonly deletedAt: string | null;
}

interface SyncHighlightDto {
  readonly id: string;
  readonly spaceId: string;
  readonly documentId: string;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly contentHash: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

interface SyncRecallCardDto {
  readonly id: string;
  readonly spaceId: string;
  readonly highlightId: string | null;
  readonly mode: string;
  readonly front: string;
  readonly back: string | null;
  readonly dueAt: string;
  readonly reps: number;
  readonly muted: boolean;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

interface SyncNoteDto {
  readonly id: string;
  readonly spaceId: string;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

type TaggedSyncEntry =
  | {
      readonly kind: "document";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncDocumentDto;
    }
  | {
      readonly kind: "snapshot";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncSnapshotDto;
    }
  | {
      readonly kind: "highlight";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncHighlightDto;
    }
  | {
      readonly kind: "recallCard";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncRecallCardDto;
    }
  | {
      readonly kind: "note";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncNoteDto;
    };

function compareTaggedSyncEntry(
  left: TaggedSyncEntry,
  right: TaggedSyncEntry,
): number {
  if (left.syncXid !== right.syncXid) {
    return left.syncXid < right.syncXid ? -1 : 1;
  }
  if (left.syncSeq !== right.syncSeq) {
    return left.syncSeq < right.syncSeq ? -1 : 1;
  }
  if (left.kind !== right.kind) {
    return left.kind < right.kind ? -1 : 1;
  }
  if (left.id !== right.id) {
    return left.id < right.id ? -1 : 1;
  }
  return 0;
}

export async function pullSpaceDelta(
  tx: AlmetiaDb,
  spaceId: string,
  params: PullSpaceDeltaParams,
) {
  const { sinceXid, sinceSeq, limit } = params;
  const fetchLimit = limit + 1;
  const sinceXidParam = String(sinceXid);
  const sinceSeqParam = String(sinceSeq);

  const rawXmin = await tx.execute(
    sql`select pg_snapshot_xmin(pg_current_snapshot())::text::bigint as xmin`,
  );
  const xminRow = Array.from(rawXmin)[0];
  const snapshotXmin = SnapshotXminRowSchema.parse(xminRow).xmin;

  const docRows = await tx
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        lt(documents.syncXid, snapshotXmin),
        sql`(${documents.syncXid}, ${documents.syncSeq}) > (${sinceXidParam}::bigint, ${sinceSeqParam}::bigint)`,
      ),
    )
    .orderBy(asc(documents.syncXid), asc(documents.syncSeq), asc(documents.id))
    .limit(fetchLimit);

  const snapRows = await tx
    .select()
    .from(documentSnapshots)
    .where(
      and(
        eq(documentSnapshots.spaceId, spaceId),
        lt(documentSnapshots.syncXid, snapshotXmin),
        sql`(${documentSnapshots.syncXid}, ${documentSnapshots.syncSeq}) > (${sinceXidParam}::bigint, ${sinceSeqParam}::bigint)`,
      ),
    )
    .orderBy(
      asc(documentSnapshots.syncXid),
      asc(documentSnapshots.syncSeq),
      asc(documentSnapshots.id),
    )
    .limit(fetchLimit);

  const hlRows = await tx
    .select()
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        lt(highlights.syncXid, snapshotXmin),
        sql`(${highlights.syncXid}, ${highlights.syncSeq}) > (${sinceXidParam}::bigint, ${sinceSeqParam}::bigint)`,
      ),
    )
    .orderBy(
      asc(highlights.syncXid),
      asc(highlights.syncSeq),
      asc(highlights.id),
    )
    .limit(fetchLimit);

  const cardRows = await tx
    .select()
    .from(recallCards)
    .where(
      and(
        eq(recallCards.spaceId, spaceId),
        lt(recallCards.syncXid, snapshotXmin),
        sql`(${recallCards.syncXid}, ${recallCards.syncSeq}) > (${sinceXidParam}::bigint, ${sinceSeqParam}::bigint)`,
      ),
    )
    .orderBy(
      asc(recallCards.syncXid),
      asc(recallCards.syncSeq),
      asc(recallCards.id),
    )
    .limit(fetchLimit);

  const noteRows = await tx
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        lt(notes.syncXid, snapshotXmin),
        sql`(${notes.syncXid}, ${notes.syncSeq}) > (${sinceXidParam}::bigint, ${sinceSeqParam}::bigint)`,
      ),
    )
    .orderBy(asc(notes.syncXid), asc(notes.syncSeq), asc(notes.id))
    .limit(fetchLimit);

  const merged: TaggedSyncEntry[] = [
    ...docRows.map((d) => ({
      kind: "document" as const,
      syncXid: d.syncXid,
      syncSeq: d.syncSeq,
      id: d.id,
      row: {
        id: d.id,
        spaceId: d.spaceId,
        kind: d.kind,
        title: d.title,
        author: d.author,
        canonicalUrl: d.canonicalUrl,
        readingStatus: d.readingStatus,
        brainStatus: d.brainStatus,
        fetchStatus: d.fetchStatus,
        readingProgress: d.readingProgress,
        syncSeq: d.syncSeq,
        syncXid: d.syncXid,
        updatedAt: d.updatedAt.toISOString(),
        deletedAt: d.deletedAt?.toISOString() ?? null,
      },
    })),
    ...snapRows.map((s) => ({
      kind: "snapshot" as const,
      syncXid: s.syncXid,
      syncSeq: s.syncSeq,
      id: s.id,
      row: {
        id: s.id,
        spaceId: s.spaceId,
        documentId: s.documentId,
        markdownContent: s.markdownContent,
        extractedWith: s.extractedWith,
        contentHash: s.contentHash,
        syncSeq: s.syncSeq,
        syncXid: s.syncXid,
        capturedAt: s.capturedAt.toISOString(),
        deletedAt: s.deletedAt?.toISOString() ?? null,
      },
    })),
    ...hlRows.map((h) => ({
      kind: "highlight" as const,
      syncXid: h.syncXid,
      syncSeq: h.syncSeq,
      id: h.id,
      row: {
        id: h.id,
        spaceId: h.spaceId,
        documentId: h.documentId,
        text: h.text,
        note: h.note,
        color: h.color,
        locationStart: h.locationStart,
        contentHash: h.contentHash,
        syncSeq: h.syncSeq,
        syncXid: h.syncXid,
        updatedAt: h.updatedAt.toISOString(),
        deletedAt: h.deletedAt?.toISOString() ?? null,
      },
    })),
    ...cardRows.map((c) => ({
      kind: "recallCard" as const,
      syncXid: c.syncXid,
      syncSeq: c.syncSeq,
      id: c.id,
      row: {
        id: c.id,
        spaceId: c.spaceId,
        highlightId: c.highlightId,
        mode: c.mode,
        front: c.front,
        back: c.back,
        dueAt: c.dueAt.toISOString(),
        reps: c.reps,
        muted: c.muted,
        syncSeq: c.syncSeq,
        syncXid: c.syncXid,
        updatedAt: c.updatedAt.toISOString(),
        deletedAt: c.deletedAt?.toISOString() ?? null,
      },
    })),
    ...noteRows.map((n) => ({
      kind: "note" as const,
      syncXid: n.syncXid,
      syncSeq: n.syncSeq,
      id: n.id,
      row: {
        id: n.id,
        spaceId: n.spaceId,
        title: n.title,
        slug: n.slug,
        bodyMarkdown: n.bodyMarkdown,
        syncSeq: n.syncSeq,
        syncXid: n.syncXid,
        updatedAt: n.updatedAt.toISOString(),
        deletedAt: n.deletedAt?.toISOString() ?? null,
      },
    })),
  ];

  merged.sort(compareTaggedSyncEntry);

  const hasMore = merged.length > limit;
  const page = merged.slice(0, limit);

  const pageDocuments: SyncDocumentDto[] = [];
  const pageSnapshots: SyncSnapshotDto[] = [];
  const pageHighlights: SyncHighlightDto[] = [];
  const pageRecallCards: SyncRecallCardDto[] = [];
  const pageNotes: SyncNoteDto[] = [];

  for (const entry of page) {
    switch (entry.kind) {
      case "document":
        pageDocuments.push(entry.row);
        break;
      case "snapshot":
        pageSnapshots.push(entry.row);
        break;
      case "highlight":
        pageHighlights.push(entry.row);
        break;
      case "recallCard":
        pageRecallCards.push(entry.row);
        break;
      case "note":
        pageNotes.push(entry.row);
        break;
      default: {
        const unhandled: never = entry;
        return unhandled;
      }
    }
  }

  const lastEntry = page[page.length - 1];
  const nextCursor: SyncPullCursor =
    lastEntry !== undefined
      ? { xid: lastEntry.syncXid, seq: lastEntry.syncSeq }
      : { xid: sinceXid, seq: sinceSeq };

  return {
    cursorXid: nextCursor.xid,
    cursorSeq: nextCursor.seq,
    nextCursor,
    hasMore,
    documents: pageDocuments,
    snapshots: pageSnapshots,
    highlights: pageHighlights,
    recallCards: pageRecallCards,
    notes: pageNotes,
  };
}
