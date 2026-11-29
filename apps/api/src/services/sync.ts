import {
  type AlmetiaDb,
  documents,
  documentSnapshots,
  highlights,
  notes,
  recallCards,
} from "@almetia/db";
import { and, asc, eq, gt } from "drizzle-orm";

export async function pullSpaceDelta(
  tx: AlmetiaDb,
  spaceId: string,
  sinceSeq: number,
  limit: number,
) {
  const [docRows, snapRows, hlRows, cardRows, noteRows] = await Promise.all([
    tx
      .select()
      .from(documents)
      .where(
        and(eq(documents.spaceId, spaceId), gt(documents.syncSeq, sinceSeq)),
      )
      .orderBy(asc(documents.syncSeq))
      .limit(limit),
    tx
      .select()
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          gt(documentSnapshots.syncSeq, sinceSeq),
        ),
      )
      .orderBy(asc(documentSnapshots.syncSeq))
      .limit(limit),
    tx
      .select()
      .from(highlights)
      .where(
        and(eq(highlights.spaceId, spaceId), gt(highlights.syncSeq, sinceSeq)),
      )
      .orderBy(asc(highlights.syncSeq))
      .limit(limit),
    tx
      .select()
      .from(recallCards)
      .where(
        and(
          eq(recallCards.spaceId, spaceId),
          gt(recallCards.syncSeq, sinceSeq),
        ),
      )
      .orderBy(asc(recallCards.syncSeq))
      .limit(limit),
    tx
      .select()
      .from(notes)
      .where(and(eq(notes.spaceId, spaceId), gt(notes.syncSeq, sinceSeq)))
      .orderBy(asc(notes.syncSeq))
      .limit(limit),
  ]);

  let cursorSeq = sinceSeq;
  for (const r of docRows) cursorSeq = Math.max(cursorSeq, r.syncSeq);
  for (const r of snapRows) cursorSeq = Math.max(cursorSeq, r.syncSeq);
  for (const r of hlRows) cursorSeq = Math.max(cursorSeq, r.syncSeq);
  for (const r of cardRows) cursorSeq = Math.max(cursorSeq, r.syncSeq);
  for (const r of noteRows) cursorSeq = Math.max(cursorSeq, r.syncSeq);

  const hasMore =
    docRows.length === limit ||
    snapRows.length === limit ||
    hlRows.length === limit ||
    cardRows.length === limit ||
    noteRows.length === limit;

  return {
    cursorSeq,
    hasMore,
    documents: docRows.map((d) => ({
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
      updatedAt: d.updatedAt.toISOString(),
      deletedAt: d.deletedAt?.toISOString() ?? null,
    })),
    snapshots: snapRows.map((s) => ({
      id: s.id,
      spaceId: s.spaceId,
      documentId: s.documentId,
      markdownContent: s.markdownContent,
      extractedWith: s.extractedWith,
      contentHash: s.contentHash,
      syncSeq: s.syncSeq,
      capturedAt: s.capturedAt.toISOString(),
      deletedAt: s.deletedAt?.toISOString() ?? null,
    })),
    highlights: hlRows.map((h) => ({
      id: h.id,
      spaceId: h.spaceId,
      documentId: h.documentId,
      text: h.text,
      note: h.note,
      color: h.color,
      locationStart: h.locationStart,
      contentHash: h.contentHash,
      syncSeq: h.syncSeq,
      updatedAt: h.updatedAt.toISOString(),
      deletedAt: h.deletedAt?.toISOString() ?? null,
    })),
    recallCards: cardRows.map((c) => ({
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
      updatedAt: c.updatedAt.toISOString(),
      deletedAt: c.deletedAt?.toISOString() ?? null,
    })),
    notes: noteRows.map((n) => ({
      id: n.id,
      spaceId: n.spaceId,
      title: n.title,
      slug: n.slug,
      bodyMarkdown: n.bodyMarkdown,
      syncSeq: n.syncSeq,
      updatedAt: n.updatedAt.toISOString(),
      deletedAt: n.deletedAt?.toISOString() ?? null,
    })),
  };
}
