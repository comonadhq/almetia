import {
  type AlmetiaDb,
  documents,
  documentSnapshots,
  highlights,
  notes,
  projectItems,
  projects,
  recallCards,
} from "@almetia/db";
import { and, asc, eq, gt, lt, sql } from "drizzle-orm";
import { z } from "zod";

const SnapshotXminRowSchema = z.object({
  xmin: z.coerce.number().int().nonnegative(),
});

export interface SyncPullCursor {
  readonly xid: number;
  readonly seq: number;
}

export interface PullSpaceDeltaParams {
  readonly sinceXid?: number | undefined;
  readonly sinceSeq: number;
  readonly limit: number;
}

type PullCursorMode =
  | {
      readonly kind: "composite";
      readonly sinceXid: number;
      readonly sinceSeq: number;
    }
  | {
      readonly kind: "sequence_only";
      readonly sinceSeq: number;
    };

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
  readonly documentId: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly provenance: string | null;
  readonly attributedTo: string | null;
  readonly attributedWork: string | null;
  readonly attributedUrl: string | null;
  readonly attributedLocator: string | null;
  readonly convertedFromDocumentId: string | null;
  readonly anchor: Record<string, unknown> | null;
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

interface SyncProjectDto {
  readonly id: string;
  readonly spaceId: string;
  readonly name: string;
  readonly descriptionMarkdown: string;
  readonly status: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

interface SyncProjectItemDto {
  readonly id: string;
  readonly spaceId: string;
  readonly projectId: string;
  readonly documentId: string | null;
  readonly highlightId: string | null;
  readonly noteId: string | null;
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
    }
  | {
      readonly kind: "project";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncProjectDto;
    }
  | {
      readonly kind: "projectItem";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncProjectItemDto;
    };

type SyncXidColumn =
  | typeof documents.syncXid
  | typeof documentSnapshots.syncXid
  | typeof highlights.syncXid
  | typeof recallCards.syncXid
  | typeof notes.syncXid
  | typeof projects.syncXid
  | typeof projectItems.syncXid;

type SyncSeqColumn =
  | typeof documents.syncSeq
  | typeof documentSnapshots.syncSeq
  | typeof highlights.syncSeq
  | typeof recallCards.syncSeq
  | typeof notes.syncSeq
  | typeof projects.syncSeq
  | typeof projectItems.syncSeq;

type SyncIdColumn =
  | typeof documents.id
  | typeof documentSnapshots.id
  | typeof highlights.id
  | typeof recallCards.id
  | typeof notes.id
  | typeof projects.id
  | typeof projectItems.id;

function cursorPredicate(
  cursorMode: PullCursorMode,
  syncXidCol: SyncXidColumn,
  syncSeqCol: SyncSeqColumn,
) {
  switch (cursorMode.kind) {
    case "composite":
      return sql`(${syncXidCol}, ${syncSeqCol}) > (${String(cursorMode.sinceXid)}::bigint, ${String(cursorMode.sinceSeq)}::bigint)`;
    case "sequence_only":
      return gt(syncSeqCol, cursorMode.sinceSeq);
    default: {
      const unhandled: never = cursorMode;
      return unhandled;
    }
  }
}

function cursorOrderBy(
  cursorMode: PullCursorMode,
  syncXidCol: SyncXidColumn,
  syncSeqCol: SyncSeqColumn,
  idCol: SyncIdColumn,
) {
  switch (cursorMode.kind) {
    case "composite":
      return [asc(syncXidCol), asc(syncSeqCol), asc(idCol)];
    case "sequence_only":
      return [asc(syncSeqCol), asc(idCol)];
    default: {
      const unhandled: never = cursorMode;
      return unhandled;
    }
  }
}

function compareTaggedSyncEntry(
  mode: PullCursorMode["kind"],
  left: TaggedSyncEntry,
  right: TaggedSyncEntry,
): number {
  switch (mode) {
    case "composite":
      if (left.syncXid !== right.syncXid) {
        return left.syncXid < right.syncXid ? -1 : 1;
      }
      if (left.syncSeq !== right.syncSeq) {
        return left.syncSeq < right.syncSeq ? -1 : 1;
      }
      break;
    case "sequence_only":
      if (left.syncSeq !== right.syncSeq) {
        return left.syncSeq < right.syncSeq ? -1 : 1;
      }
      if (left.syncXid !== right.syncXid) {
        return left.syncXid < right.syncXid ? -1 : 1;
      }
      break;
    default: {
      const unhandled: never = mode;
      return unhandled;
    }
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
  const cursorMode: PullCursorMode =
    sinceXid !== undefined
      ? { kind: "composite", sinceXid, sinceSeq }
      : { kind: "sequence_only", sinceSeq };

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
        cursorPredicate(cursorMode, documents.syncXid, documents.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        documents.syncXid,
        documents.syncSeq,
        documents.id,
      ),
    )
    .limit(fetchLimit);

  const snapRows = await tx
    .select()
    .from(documentSnapshots)
    .where(
      and(
        eq(documentSnapshots.spaceId, spaceId),
        lt(documentSnapshots.syncXid, snapshotXmin),
        cursorPredicate(
          cursorMode,
          documentSnapshots.syncXid,
          documentSnapshots.syncSeq,
        ),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        documentSnapshots.syncXid,
        documentSnapshots.syncSeq,
        documentSnapshots.id,
      ),
    )
    .limit(fetchLimit);

  const hlRows = await tx
    .select()
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        lt(highlights.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, highlights.syncXid, highlights.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        highlights.syncXid,
        highlights.syncSeq,
        highlights.id,
      ),
    )
    .limit(fetchLimit);

  const cardRows = await tx
    .select()
    .from(recallCards)
    .where(
      and(
        eq(recallCards.spaceId, spaceId),
        lt(recallCards.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, recallCards.syncXid, recallCards.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        recallCards.syncXid,
        recallCards.syncSeq,
        recallCards.id,
      ),
    )
    .limit(fetchLimit);

  const noteRows = await tx
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        lt(notes.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, notes.syncXid, notes.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(cursorMode, notes.syncXid, notes.syncSeq, notes.id),
    )
    .limit(fetchLimit);

  const projectRows = await tx
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        lt(projects.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, projects.syncXid, projects.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        projects.syncXid,
        projects.syncSeq,
        projects.id,
      ),
    )
    .limit(fetchLimit);

  const projectItemRows = await tx
    .select()
    .from(projectItems)
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        lt(projectItems.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, projectItems.syncXid, projectItems.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        projectItems.syncXid,
        projectItems.syncSeq,
        projectItems.id,
      ),
    )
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
        provenance: h.provenance,
        attributedTo: h.attributedTo,
        attributedWork: h.attributedWork,
        attributedUrl: h.attributedUrl,
        attributedLocator: h.attributedLocator,
        convertedFromDocumentId: h.convertedFromDocumentId,
        anchor:
          h.anchor !== null &&
          typeof h.anchor === "object" &&
          Object.keys(h.anchor).length > 0
            ? h.anchor
            : null,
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
    ...projectRows.map((p) => ({
      kind: "project" as const,
      syncXid: p.syncXid,
      syncSeq: p.syncSeq,
      id: p.id,
      row: {
        id: p.id,
        spaceId: p.spaceId,
        name: p.name,
        descriptionMarkdown: p.descriptionMarkdown,
        status: p.status,
        syncSeq: p.syncSeq,
        syncXid: p.syncXid,
        updatedAt: p.updatedAt.toISOString(),
        deletedAt: p.deletedAt?.toISOString() ?? null,
      },
    })),
    ...projectItemRows.map((pi) => ({
      kind: "projectItem" as const,
      syncXid: pi.syncXid,
      syncSeq: pi.syncSeq,
      id: pi.id,
      row: {
        id: pi.id,
        spaceId: pi.spaceId,
        projectId: pi.projectId,
        documentId: pi.documentId,
        highlightId: pi.highlightId,
        noteId: pi.noteId,
        syncSeq: pi.syncSeq,
        syncXid: pi.syncXid,
        updatedAt: pi.updatedAt.toISOString(),
        deletedAt: pi.deletedAt?.toISOString() ?? null,
      },
    })),
  ];

  merged.sort((left, right) =>
    compareTaggedSyncEntry(cursorMode.kind, left, right),
  );

  const hasMore = merged.length > limit;
  const page = merged.slice(0, limit);

  const pageDocuments: SyncDocumentDto[] = [];
  const pageSnapshots: SyncSnapshotDto[] = [];
  const pageHighlights: SyncHighlightDto[] = [];
  const pageRecallCards: SyncRecallCardDto[] = [];
  const pageNotes: SyncNoteDto[] = [];
  const pageProjects: SyncProjectDto[] = [];
  const pageProjectItems: SyncProjectItemDto[] = [];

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
      case "project":
        pageProjects.push(entry.row);
        break;
      case "projectItem":
        pageProjectItems.push(entry.row);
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
      : {
          xid: cursorMode.kind === "composite" ? cursorMode.sinceXid : 0,
          seq: cursorMode.sinceSeq,
        };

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
    projects: pageProjects,
    projectItems: pageProjectItems,
  };
}
