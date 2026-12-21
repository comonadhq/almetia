import {
  type AlmetiaDb,
  chunks,
  documents,
  highlights,
  knowledgeLinks,
  notes,
  projectItems,
} from "@almetia/db";
import { embedTextsWithFallback } from "@almetia/domain-ai";
import { chunkMarkdown } from "@almetia/domain-ingestion";
import { retireLearning } from "./learning";
import { clearDailyQuoteForSubject } from "./daily-quote";
import {
  collectUniqueNoteLinks,
  extractBacklinkExcerpt,
  type KnowledgeEntityType,
  type KnowledgeRelation,
  type NoteBacklinkDto,
  type NoteCreateInput,
  type NoteLinkInput,
  type NoteOutgoingLinkDto,
  type NoteUpdateInput,
  type ReconciledNoteLinks,
  slugifyNoteTitle,
  USER_KNOWLEDGE_RELATIONS,
  type UserKnowledgeRelation,
} from "@almetia/schemas";
import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";

export interface NoteSummaryDto {
  readonly id: string;
  readonly spaceId: string;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly outgoingLinkCount: number;
  readonly backlinkCount: number;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NoteRecordDto {
  readonly id: string;
  readonly spaceId: string;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NoteDetailDto {
  readonly note: NoteRecordDto;
  readonly outgoingLinks: readonly NoteOutgoingLinkDto[];
  readonly backlinks: readonly NoteBacklinkDto[];
}

export interface NoteWriteResultDto extends NoteDetailDto {
  readonly reconciledLinks: ReconciledNoteLinks;
}

export interface NoteDeleteResult {
  readonly id: string;
  readonly deletedAt: string;
  readonly deletedLinkCount: number;
  readonly deletedChunkCount: number;
  readonly deletedProjectItemCount: number;
  readonly deletedRecallCardCount: number;
}

export type NoteOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string };

function isPgErrorCode(error: unknown, code: string): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current === "object") {
      if ("code" in current && current.code === code) {
        return true;
      }
      current = "cause" in current ? current.cause : null;
    } else {
      break;
    }
  }
  return false;
}

function asKnowledgeEntityType(value: string): KnowledgeEntityType {
  if (value === "document" || value === "highlight") {
    return value;
  }
  return "note";
}

function asKnowledgeRelation(value: string): KnowledgeRelation {
  if (
    value === "supports" ||
    value === "contradicts" ||
    value === "related_ai"
  ) {
    return value;
  }
  return "backlink";
}

function asUserKnowledgeRelation(value: string): UserKnowledgeRelation {
  if (value === "supports" || value === "contradicts") {
    return value;
  }
  return "backlink";
}

function serializeNoteRecord(row: typeof notes.$inferSelect): NoteRecordDto {
  return {
    id: row.id,
    spaceId: row.spaceId,
    title: row.title,
    slug: row.slug,
    bodyMarkdown: row.bodyMarkdown,
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const NOTE_CHUNK_EMBED_BATCH_SIZE = 64;
const NOTE_CHUNK_INSERT_BATCH_SIZE = 200;

function buildNoteChunks(
  title: string,
  bodyMarkdown: string,
): readonly {
  readonly chunkIndex: number;
  readonly content: string;
  readonly anchor: Record<string, unknown>;
}[] {
  const searchable = `${title}\n\n${bodyMarkdown}`;
  const pieces = chunkMarkdown(searchable);
  if (pieces.length === 0) {
    return [{ chunkIndex: 0, content: searchable, anchor: {} }];
  }
  return pieces.map((piece) => ({
    chunkIndex: piece.chunkIndex,
    content: piece.content,
    anchor: { ...piece.anchor },
  }));
}

async function embedTextsInBatches(
  texts: readonly string[],
): Promise<readonly (readonly number[])[]> {
  const results: (readonly number[])[] = [];
  for (
    let start = 0;
    start < texts.length;
    start += NOTE_CHUNK_EMBED_BATCH_SIZE
  ) {
    const batch = texts.slice(start, start + NOTE_CHUNK_EMBED_BATCH_SIZE);
    const vectors = await embedTextsWithFallback(batch);
    for (let idx = 0; idx < batch.length; idx += 1) {
      results.push(vectors[idx] ?? []);
    }
  }
  return results;
}

async function upsertNoteSearchChunk(
  tx: AlmetiaDb,
  spaceId: string,
  noteId: string,
  title: string,
  bodyMarkdown: string,
): Promise<void> {
  const pieces = buildNoteChunks(title, bodyMarkdown);
  const embeddings = await embedTextsInBatches(
    pieces.map((piece) => piece.content),
  );
  const first = pieces[0];
  if (pieces.length === 1 && first !== undefined) {
    const vector = embeddings[0] ?? [];
    const vectorValues = vector.length === 1536 ? [...vector] : null;
    await tx
      .update(chunks)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(chunks.spaceId, spaceId),
          eq(chunks.noteId, noteId),
          ne(chunks.chunkIndex, 0),
          isNull(chunks.deletedAt),
        ),
      );
    const updated = await tx
      .update(chunks)
      .set({
        content: first.content,
        anchor: first.anchor,
        embedding: vectorValues,
      })
      .where(
        and(
          eq(chunks.spaceId, spaceId),
          eq(chunks.noteId, noteId),
          eq(chunks.chunkIndex, 0),
          isNull(chunks.deletedAt),
        ),
      )
      .returning({ id: chunks.id });
    if (updated.length === 0) {
      await tx.insert(chunks).values({
        spaceId,
        noteId,
        chunkIndex: 0,
        content: first.content,
        anchor: first.anchor,
        embedding: vectorValues,
      });
    }
    return;
  }

  await tx
    .update(chunks)
    .set({ deletedAt: new Date() })
    .where(
      and(
        eq(chunks.spaceId, spaceId),
        eq(chunks.noteId, noteId),
        isNull(chunks.deletedAt),
      ),
    );
  const rowsToInsert = pieces.map((piece, idx) => {
    const vector = embeddings[idx] ?? [];
    return {
      spaceId,
      noteId,
      chunkIndex: piece.chunkIndex,
      content: piece.content,
      anchor: piece.anchor,
      embedding: vector.length === 1536 ? [...vector] : null,
    };
  });
  for (
    let start = 0;
    start < rowsToInsert.length;
    start += NOTE_CHUNK_INSERT_BATCH_SIZE
  ) {
    await tx
      .insert(chunks)
      .values(rowsToInsert.slice(start, start + NOTE_CHUNK_INSERT_BATCH_SIZE));
  }
}

function linkKey(link: {
  readonly toType: string;
  readonly toId: string;
  readonly relation: string;
}) {
  return `${link.toType}:${link.toId.toLowerCase()}:${link.relation}`;
}

async function lockLiveTargets(
  tx: AlmetiaDb,
  spaceId: string,
  sourceNoteId: string,
  desired: readonly NoteLinkInput[],
): Promise<ReadonlySet<string>> {
  const live = new Set([`note:${sourceNoteId.toLowerCase()}`]);
  const documentIds = Array.from(
    new Set(
      desired
        .filter((link) => link.toType === "document")
        .map((link) => link.toId),
    ),
  ).sort();
  const highlightIds = Array.from(
    new Set(
      desired
        .filter((link) => link.toType === "highlight")
        .map((link) => link.toId),
    ),
  ).sort();
  const otherNoteIds = Array.from(
    new Set(
      desired
        .filter((link) => link.toType === "note" && link.toId !== sourceNoteId)
        .map((link) => link.toId),
    ),
  ).sort();

  if (documentIds.length > 0) {
    const foundDocs = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          inArray(documents.id, documentIds),
          isNull(documents.deletedAt),
        ),
      )
      .orderBy(asc(documents.id))
      .for("share");
    for (const { id } of foundDocs) live.add(`document:${id}`);
  }

  if (highlightIds.length > 0) {
    const foundHighlights = await tx
      .select({ id: highlights.id })
      .from(highlights)
      .where(
        and(
          eq(highlights.spaceId, spaceId),
          inArray(highlights.id, highlightIds),
          isNull(highlights.deletedAt),
        ),
      )
      .orderBy(asc(highlights.id))
      .for("share");
    for (const { id } of foundHighlights) live.add(`highlight:${id}`);
  }

  if (otherNoteIds.length > 0) {
    const foundNotes = await tx
      .select({ id: notes.id })
      .from(notes)
      .where(
        and(
          eq(notes.spaceId, spaceId),
          inArray(notes.id, otherNoteIds),
          isNull(notes.deletedAt),
        ),
      )
      .orderBy(asc(notes.id))
      .for("share");
    for (const { id } of foundNotes) live.add(`note:${id}`);
  }

  return live;
}

/** Locks a Note FOR UPDATE and active same-Space targets FOR SHARE, reconciling user links while leaving related_ai intact. */
export async function reconcileNoteLinks(
  tx: AlmetiaDb,
  spaceId: string,
  noteId: string,
  bodyMarkdown: string,
  explicitLinks?: readonly NoteLinkInput[],
  previousBody?: string,
): Promise<NoteOutcome<ReconciledNoteLinks>> {
  const lockedNotes = await tx
    .select({ id: notes.id })
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        eq(notes.id, noteId),
        isNull(notes.deletedAt),
      ),
    )
    .limit(1)
    .for("update");
  if (lockedNotes[0] === undefined) {
    return { kind: "not_found", message: "Note not found" };
  }

  const requested = collectUniqueNoteLinks(bodyMarkdown, explicitLinks);
  const live = await lockLiveTargets(tx, spaceId, noteId, requested);

  const existingUserRows = await tx
    .select({
      id: knowledgeLinks.id,
      toType: knowledgeLinks.toType,
      toId: knowledgeLinks.toId,
      relation: knowledgeLinks.relation,
      deletedAt: knowledgeLinks.deletedAt,
    })
    .from(knowledgeLinks)
    .where(
      and(
        eq(knowledgeLinks.spaceId, spaceId),
        eq(knowledgeLinks.fromType, "note"),
        eq(knowledgeLinks.fromId, noteId),
        inArray(knowledgeLinks.relation, [...USER_KNOWLEDGE_RELATIONS]),
      ),
    )
    .orderBy(asc(knowledgeLinks.createdAt), asc(knowledgeLinks.id))
    .for("update");

  const activeByKey = new Map<string, string[]>();
  const deletedByKey = new Map<string, string[]>();

  for (const row of existingUserRows) {
    const key = linkKey(row);
    const bucket = row.deletedAt === null ? activeByKey : deletedByKey;
    const list = bucket.get(key);
    if (list === undefined) {
      bucket.set(key, [row.id]);
    } else {
      list.push(row.id);
    }
  }

  const desired: NoteLinkInput[] = [];
  let previousKeys: ReadonlySet<string> | undefined;
  for (const link of requested) {
    if (live.has(`${link.toType}:${link.toId}`)) {
      desired.push(link);
      continue;
    }
    previousKeys ??= new Set(
      collectUniqueNoteLinks(previousBody ?? "").map(linkKey),
    );
    const key = linkKey(link);
    if (!previousKeys.has(key) || !deletedByKey.has(key)) {
      return {
        kind: "not_found",
        message: "Linked target not found in this Space",
      };
    }
  }
  const desiredKeys = new Set<string>();
  const idsToSoftDelete: string[] = [];
  const reconciledLinks: {
    readonly id: string;
    readonly toType: KnowledgeEntityType;
    readonly toId: string;
    readonly relation: UserKnowledgeRelation;
  }[] = [];

  let inserted = 0;
  let reactivated = 0;
  let retained = 0;

  for (const link of desired) {
    const key = linkKey(link);
    desiredKeys.add(key);

    const activeIds = activeByKey.get(key);
    if (activeIds !== undefined && activeIds[0] !== undefined) {
      retained += 1;
      reconciledLinks.push({
        id: activeIds[0],
        toType: link.toType,
        toId: link.toId,
        relation: link.relation,
      });
      for (const extraId of activeIds.slice(1)) {
        idsToSoftDelete.push(extraId);
      }
      continue;
    }

    const deletedIds = deletedByKey.get(key);
    if (deletedIds !== undefined && deletedIds[0] !== undefined) {
      const reactivatedId = deletedIds[0];
      await tx
        .update(knowledgeLinks)
        .set({ deletedAt: null })
        .where(
          and(
            eq(knowledgeLinks.spaceId, spaceId),
            eq(knowledgeLinks.id, reactivatedId),
          ),
        );
      reactivated += 1;
      reconciledLinks.push({
        id: reactivatedId,
        toType: link.toType,
        toId: link.toId,
        relation: link.relation,
      });
      continue;
    }

    const [created] = await tx
      .insert(knowledgeLinks)
      .values({
        spaceId,
        fromType: "note",
        fromId: noteId,
        toType: link.toType,
        toId: link.toId,
        relation: link.relation,
      })
      .returning({ id: knowledgeLinks.id });
    if (created === undefined) {
      throw new Error("Failed to insert knowledge link");
    }
    inserted += 1;
    reconciledLinks.push({
      id: created.id,
      toType: link.toType,
      toId: link.toId,
      relation: link.relation,
    });
  }

  for (const [key, activeIds] of activeByKey.entries()) {
    if (desiredKeys.has(key)) continue;
    for (const id of activeIds) {
      idsToSoftDelete.push(id);
    }
  }

  if (idsToSoftDelete.length > 0) {
    await tx
      .update(knowledgeLinks)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(knowledgeLinks.spaceId, spaceId),
          inArray(knowledgeLinks.id, idsToSoftDelete),
          isNull(knowledgeLinks.deletedAt),
        ),
      );
  }

  return {
    kind: "ok",
    value: {
      inserted,
      reactivated,
      deleted: idsToSoftDelete.length,
      retained,
      links: reconciledLinks,
    },
  };
}

async function resolveOutgoingLinks(
  tx: AlmetiaDb,
  spaceId: string,
  noteId: string,
): Promise<readonly NoteOutgoingLinkDto[]> {
  const linkRows = await tx
    .select({
      id: knowledgeLinks.id,
      toType: knowledgeLinks.toType,
      toId: knowledgeLinks.toId,
      relation: knowledgeLinks.relation,
      createdAt: knowledgeLinks.createdAt,
    })
    .from(knowledgeLinks)
    .where(
      and(
        eq(knowledgeLinks.spaceId, spaceId),
        eq(knowledgeLinks.fromType, "note"),
        eq(knowledgeLinks.fromId, noteId),
        isNull(knowledgeLinks.deletedAt),
      ),
    )
    .orderBy(asc(knowledgeLinks.createdAt), asc(knowledgeLinks.id));

  if (linkRows.length === 0) {
    return [];
  }

  const docIds = linkRows
    .filter((row) => row.toType === "document")
    .map((row) => row.toId);
  const hlIds = linkRows
    .filter((row) => row.toType === "highlight")
    .map((row) => row.toId);
  const noteIds = linkRows
    .filter((row) => row.toType === "note")
    .map((row) => row.toId);

  const titleByKey = new Map<string, string>();

  if (docIds.length > 0) {
    const docRows = await tx
      .select({ id: documents.id, title: documents.title })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          inArray(documents.id, docIds),
          isNull(documents.deletedAt),
        ),
      );
    for (const row of docRows) {
      titleByKey.set(`document:${row.id}`, row.title);
    }
  }

  if (hlIds.length > 0) {
    const hlRows = await tx
      .select({ id: highlights.id, text: highlights.text })
      .from(highlights)
      .where(
        and(
          eq(highlights.spaceId, spaceId),
          inArray(highlights.id, hlIds),
          isNull(highlights.deletedAt),
        ),
      );
    for (const row of hlRows) {
      const compact = row.text.replace(/\s+/g, " ").trim();
      titleByKey.set(
        `highlight:${row.id}`,
        compact.length > 80 ? `${compact.slice(0, 79).trimEnd()}…` : compact,
      );
    }
  }

  if (noteIds.length > 0) {
    const targetNotes = await tx
      .select({ id: notes.id, title: notes.title })
      .from(notes)
      .where(
        and(
          eq(notes.spaceId, spaceId),
          inArray(notes.id, noteIds),
          isNull(notes.deletedAt),
        ),
      );
    for (const row of targetNotes) {
      titleByKey.set(`note:${row.id}`, row.title);
    }
  }

  const resolved: NoteOutgoingLinkDto[] = [];
  for (const row of linkRows) {
    const toType = asKnowledgeEntityType(row.toType);
    const title = titleByKey.get(`${toType}:${row.toId}`);
    if (title === undefined) continue;
    resolved.push({
      id: row.id,
      toType,
      toId: row.toId,
      toTitle: title,
      relation: asKnowledgeRelation(row.relation),
      createdAt: row.createdAt.toISOString(),
    });
  }
  return resolved;
}

async function targetExistsInSpace(
  tx: AlmetiaDb,
  spaceId: string,
  targetType: KnowledgeEntityType,
  targetId: string,
): Promise<boolean> {
  switch (targetType) {
    case "document": {
      const rows = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, targetId),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1);
      return rows[0] !== undefined;
    }
    case "highlight": {
      const rows = await tx
        .select({ id: highlights.id })
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.id, targetId),
            isNull(highlights.deletedAt),
          ),
        )
        .limit(1);
      return rows[0] !== undefined;
    }
    case "note": {
      const rows = await tx
        .select({ id: notes.id })
        .from(notes)
        .where(
          and(
            eq(notes.spaceId, spaceId),
            eq(notes.id, targetId),
            isNull(notes.deletedAt),
          ),
        )
        .limit(1);
      return rows[0] !== undefined;
    }
    default: {
      const exhaustive: never = targetType;
      return exhaustive;
    }
  }
}

/** Lists active Evergreen Notes citing a Document, Highlight, or Evergreen Note in the active Space. */
export async function listNoteBacklinks(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly targetType: KnowledgeEntityType;
    readonly targetId: string;
    readonly limit: number;
  },
): Promise<NoteOutcome<{ readonly backlinks: readonly NoteBacklinkDto[] }>> {
  const exists = await targetExistsInSpace(
    tx,
    spaceId,
    input.targetType,
    input.targetId,
  );
  if (!exists) {
    return { kind: "not_found", message: "Target not found in this Space" };
  }

  const rows = await tx
    .select({
      linkId: knowledgeLinks.id,
      fromNoteId: notes.id,
      fromNoteTitle: notes.title,
      fromNoteSlug: notes.slug,
      fromNoteBody: notes.bodyMarkdown,
      relation: knowledgeLinks.relation,
      updatedAt: notes.updatedAt,
    })
    .from(knowledgeLinks)
    .innerJoin(
      notes,
      and(
        eq(notes.spaceId, spaceId),
        eq(notes.id, knowledgeLinks.fromId),
        isNull(notes.deletedAt),
      ),
    )
    .where(
      and(
        eq(knowledgeLinks.spaceId, spaceId),
        eq(knowledgeLinks.fromType, "note"),
        eq(knowledgeLinks.toType, input.targetType),
        eq(knowledgeLinks.toId, input.targetId),
        isNull(knowledgeLinks.deletedAt),
      ),
    )
    .orderBy(desc(notes.updatedAt), desc(knowledgeLinks.createdAt))
    .limit(input.limit);

  return {
    kind: "ok",
    value: {
      backlinks: rows.map((row) => ({
        linkId: row.linkId,
        fromNoteId: row.fromNoteId,
        fromNoteTitle: row.fromNoteTitle,
        fromNoteSlug: row.fromNoteSlug,
        relation: asKnowledgeRelation(row.relation),
        excerpt: extractBacklinkExcerpt(
          row.fromNoteBody,
          input.targetType,
          input.targetId,
        ),
        updatedAt: row.updatedAt.toISOString(),
      })),
    },
  };
}

async function attachNoteLinkCounts(
  tx: AlmetiaDb,
  spaceId: string,
  noteRows: readonly (typeof notes.$inferSelect)[],
): Promise<readonly NoteSummaryDto[]> {
  if (noteRows.length === 0) {
    return [];
  }

  const noteIds = noteRows.map((row) => row.id);

  const outgoingRows = await tx
    .select({ fromId: knowledgeLinks.fromId })
    .from(knowledgeLinks)
    .where(
      and(
        eq(knowledgeLinks.spaceId, spaceId),
        eq(knowledgeLinks.fromType, "note"),
        inArray(knowledgeLinks.fromId, noteIds),
        isNull(knowledgeLinks.deletedAt),
      ),
    );

  const incomingRows = await tx
    .select({ toId: knowledgeLinks.toId })
    .from(knowledgeLinks)
    .innerJoin(
      notes,
      and(
        eq(notes.spaceId, spaceId),
        eq(notes.id, knowledgeLinks.fromId),
        isNull(notes.deletedAt),
      ),
    )
    .where(
      and(
        eq(knowledgeLinks.spaceId, spaceId),
        eq(knowledgeLinks.fromType, "note"),
        eq(knowledgeLinks.toType, "note"),
        inArray(knowledgeLinks.toId, noteIds),
        isNull(knowledgeLinks.deletedAt),
      ),
    );

  const outgoingCounts = new Map<string, number>();
  for (const row of outgoingRows) {
    outgoingCounts.set(row.fromId, (outgoingCounts.get(row.fromId) ?? 0) + 1);
  }

  const backlinkCounts = new Map<string, number>();
  for (const row of incomingRows) {
    backlinkCounts.set(row.toId, (backlinkCounts.get(row.toId) ?? 0) + 1);
  }

  return noteRows.map((row) => ({
    ...serializeNoteRecord(row),
    outgoingLinkCount: outgoingCounts.get(row.id) ?? 0,
    backlinkCount: backlinkCounts.get(row.id) ?? 0,
  }));
}

export async function hydrateNotesByIds(
  tx: AlmetiaDb,
  spaceId: string,
  noteIds: readonly string[],
): Promise<readonly NoteSummaryDto[]> {
  if (noteIds.length === 0) {
    return [];
  }
  const rows = await tx
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        inArray(notes.id, [...noteIds]),
        isNull(notes.deletedAt),
      ),
    );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered: (typeof notes.$inferSelect)[] = [];
  for (const id of noteIds) {
    const row = byId.get(id);
    if (row !== undefined) {
      ordered.push(row);
    }
  }
  return attachNoteLinkCounts(tx, spaceId, ordered);
}

/** Lists active Evergreen Notes in a Space with outgoing link and backlink counts. */
export async function listNotes(
  tx: AlmetiaDb,
  spaceId: string,
  input: { readonly query?: string | undefined; readonly limit: number },
): Promise<readonly NoteSummaryDto[]> {
  const conditions = [eq(notes.spaceId, spaceId), isNull(notes.deletedAt)];
  const trimmedQuery = input.query?.trim();
  if (trimmedQuery !== undefined && trimmedQuery.length > 0) {
    conditions.push(
      sql`${notes.searchTsv} @@ websearch_to_tsquery('english', ${trimmedQuery})`,
    );
  }

  const noteRows = await tx
    .select()
    .from(notes)
    .where(and(...conditions))
    .orderBy(desc(notes.updatedAt), desc(notes.id))
    .limit(input.limit);

  return attachNoteLinkCounts(tx, spaceId, noteRows);
}

/** Loads one Evergreen Note with resolved outgoing links and incoming backlinks. */
export async function getNoteById(
  tx: AlmetiaDb,
  spaceId: string,
  noteId: string,
): Promise<NoteOutcome<NoteDetailDto>> {
  const rows = await tx
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        eq(notes.id, noteId),
        isNull(notes.deletedAt),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (row === undefined) {
    return { kind: "not_found", message: "Note not found" };
  }

  const [outgoingLinks, backlinksOutcome] = await Promise.all([
    resolveOutgoingLinks(tx, spaceId, row.id),
    listNoteBacklinks(tx, spaceId, {
      targetType: "note",
      targetId: row.id,
      limit: 100,
    }),
  ]);

  return {
    kind: "ok",
    value: {
      note: serializeNoteRecord(row),
      outgoingLinks,
      backlinks:
        backlinksOutcome.kind === "ok" ? backlinksOutcome.value.backlinks : [],
    },
  };
}

async function resolveAvailableSlug(
  tx: AlmetiaDb,
  spaceId: string,
  baseSlug: string,
): Promise<string> {
  const existing = await tx
    .select({ slug: notes.slug })
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        isNull(notes.deletedAt),
        or(eq(notes.slug, baseSlug), ilike(notes.slug, `${baseSlug}-%`)),
      ),
    );
  const taken = new Set(existing.map((row) => row.slug));
  if (!taken.has(baseSlug)) {
    return baseSlug;
  }
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${baseSlug.slice(0, 110)}-${String(suffix)}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  return `${baseSlug.slice(0, 100)}-${String(Date.now())}`;
}

/** Creates an Evergreen Note, indexes its search chunk, and reconciles typed links atomically. */
export async function createNote(
  tx: AlmetiaDb,
  spaceId: string,
  input: NoteCreateInput,
): Promise<NoteOutcome<NoteWriteResultDto>> {
  let abortedOutcome: NoteOutcome<NoteWriteResultDto> | null = null;
  const trimmedTitle = input.title.trim();

  try {
    const written = await tx.transaction(async (sp) => {
      const slug =
        input.slug ??
        (await resolveAvailableSlug(
          sp,
          spaceId,
          slugifyNoteTitle(trimmedTitle),
        ));

      let created: typeof notes.$inferSelect | undefined;
      try {
        const inserted = await sp.transaction(async (inner) =>
          inner
            .insert(notes)
            .values({
              spaceId,
              title: trimmedTitle,
              slug,
              bodyMarkdown: input.bodyMarkdown,
            })
            .returning(),
        );
        created = inserted[0];
      } catch (error) {
        if (isPgErrorCode(error, "23505")) {
          abortedOutcome = {
            kind: "conflict",
            message: "A Note with this slug already exists",
          };
          return sp.rollback();
        }
        throw error;
      }

      if (created === undefined) {
        throw new Error("Note insert returned no row");
      }

      const reconciled = await reconcileNoteLinks(
        sp,
        spaceId,
        created.id,
        created.bodyMarkdown,
        input.links,
      );
      if (reconciled.kind !== "ok") {
        abortedOutcome = reconciled;
        return sp.rollback();
      }

      await upsertNoteSearchChunk(
        sp,
        spaceId,
        created.id,
        created.title,
        created.bodyMarkdown,
      );

      const outgoingLinks = await resolveOutgoingLinks(sp, spaceId, created.id);
      return {
        note: serializeNoteRecord(created),
        outgoingLinks,
        backlinks: [] as readonly NoteBacklinkDto[],
        reconciledLinks: reconciled.value,
      };
    });

    return { kind: "ok", value: written };
  } catch (error) {
    if (error instanceof TransactionRollbackError && abortedOutcome !== null) {
      return abortedOutcome;
    }
    throw error;
  }
}

export async function updateAgentNote(
  tx: AlmetiaDb,
  spaceId: string,
  input: NoteUpdateInput,
): Promise<NoteOutcome<NoteWriteResultDto>> {
  if (input.slug !== undefined || input.links !== undefined) {
    return {
      kind: "conflict",
      message:
        "Agent Grants can change a Note's title and Markdown, with its existing links",
    };
  }
  const target = and(
    eq(notes.spaceId, spaceId),
    eq(notes.id, input.id),
    isNull(notes.deletedAt),
  );
  const [existing] = await tx.select().from(notes).where(target).for("update");
  if (existing === undefined)
    return { kind: "not_found", message: "Note not found" };
  if (input.bodyMarkdown !== undefined) {
    const referenceKeys = (body: string) =>
      collectUniqueNoteLinks(body).map(linkKey).sort().join(",");
    if (
      referenceKeys(input.bodyMarkdown) !== referenceKeys(existing.bodyMarkdown)
    ) {
      return {
        kind: "conflict",
        message: "Editing a Note's typed links requires an owner session",
      };
    }
  }
  const [updated] = await tx
    .update(notes)
    .set({
      title: input.title?.trim(),
      bodyMarkdown: input.bodyMarkdown,
    })
    .where(target)
    .returning();
  if (updated === undefined)
    return { kind: "not_found", message: "Note not found" };
  if (
    updated.title !== existing.title ||
    updated.bodyMarkdown !== existing.bodyMarkdown
  ) {
    const pieces = buildNoteChunks(updated.title, updated.bodyMarkdown);
    const storedEmbedded =
      updated.bodyMarkdown === existing.bodyMarkdown
        ? await tx
            .select({
              chunkIndex: chunks.chunkIndex,
              content: chunks.content,
            })
            .from(chunks)
            .where(
              and(
                eq(chunks.spaceId, spaceId),
                eq(chunks.noteId, updated.id),
                isNull(chunks.deletedAt),
                isNotNull(chunks.embedding),
              ),
            )
        : [];
    const embeddedByIndex = new Map<number, Set<string>>();
    for (const row of storedEmbedded) {
      const contents = embeddedByIndex.get(row.chunkIndex);
      if (contents === undefined) {
        embeddedByIndex.set(row.chunkIndex, new Set([row.content]));
      } else {
        contents.add(row.content);
      }
    }
    const embedIndexes: number[] = [];
    for (let idx = 0; idx < pieces.length; idx += 1) {
      const piece = pieces[idx];
      if (
        piece !== undefined &&
        !(embeddedByIndex.get(idx)?.has(piece.content) ?? false)
      ) {
        embedIndexes.push(idx);
      }
    }
    const freshEmbeddings = await embedTextsInBatches(
      embedIndexes.map((idx) => pieces[idx]?.content ?? ""),
    );
    const embeddingsByIndex = new Map<number, readonly number[]>();
    for (let offset = 0; offset < embedIndexes.length; offset += 1) {
      const targetIndex = embedIndexes[offset];
      const vector = freshEmbeddings[offset];
      if (targetIndex !== undefined && vector !== undefined) {
        embeddingsByIndex.set(targetIndex, vector);
      }
    }
    const payload = pieces.map((piece, idx) => {
      const vector = embeddingsByIndex.get(idx) ?? [];
      return {
        content: piece.content,
        anchor: piece.anchor,
        embedding: vector.length === 1536 ? `[${vector.join(",")}]` : null,
      };
    });
    await tx.execute(
      sql`select private.replace_agent_note_chunks(${updated.id}::uuid, ${JSON.stringify(payload)}::jsonb)`,
    );
  }
  const detail = await getNoteById(tx, spaceId, input.id);
  if (detail.kind !== "ok") return detail;
  const links = detail.value.outgoingLinks.flatMap(
    ({ id, toType, toId, relation }) =>
      relation === "related_ai" ? [] : [{ id, toType, toId, relation }],
  );
  return {
    kind: "ok",
    value: {
      ...detail.value,
      reconciledLinks: {
        inserted: 0,
        deleted: 0,
        reactivated: 0,
        retained: links.length,
        links,
      },
    },
  };
}

/** Updates an Evergreen Note by ID, re-indexes its chunk, and reconciles typed links atomically. */
export async function updateNoteById(
  tx: AlmetiaDb,
  spaceId: string,
  input: NoteUpdateInput,
): Promise<NoteOutcome<NoteWriteResultDto>> {
  let abortedOutcome: NoteOutcome<NoteWriteResultDto> | null = null;

  try {
    const written = await tx.transaction(async (sp) => {
      const existingRows = await sp
        .select()
        .from(notes)
        .where(
          and(
            eq(notes.spaceId, spaceId),
            eq(notes.id, input.id),
            isNull(notes.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const existing = existingRows[0];
      if (existing === undefined) {
        abortedOutcome = { kind: "not_found", message: "Note not found" };
        return sp.rollback();
      }

      const nextTitle =
        input.title !== undefined ? input.title.trim() : existing.title;
      const nextSlug = input.slug ?? existing.slug;
      const nextBody = input.bodyMarkdown ?? existing.bodyMarkdown;

      if (nextSlug !== existing.slug) {
        const colliding = await sp
          .select({ id: notes.id })
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceId),
              eq(notes.slug, nextSlug),
              ne(notes.id, existing.id),
              isNull(notes.deletedAt),
            ),
          )
          .limit(1);
        if (colliding[0] !== undefined) {
          abortedOutcome = {
            kind: "conflict",
            message: "A Note with this slug already exists",
          };
          return sp.rollback();
        }
      }

      let updated: typeof notes.$inferSelect | undefined;
      try {
        const rows = await sp.transaction(async (inner) =>
          inner
            .update(notes)
            .set({
              title: nextTitle,
              slug: nextSlug,
              bodyMarkdown: nextBody,
            })
            .where(
              and(
                eq(notes.spaceId, spaceId),
                eq(notes.id, existing.id),
                isNull(notes.deletedAt),
              ),
            )
            .returning(),
        );
        updated = rows[0];
      } catch (error) {
        if (isPgErrorCode(error, "23505")) {
          abortedOutcome = {
            kind: "conflict",
            message: "A Note with this slug already exists",
          };
          return sp.rollback();
        }
        throw error;
      }

      if (updated === undefined) {
        abortedOutcome = { kind: "not_found", message: "Note not found" };
        return sp.rollback();
      }

      let reconciledLinks: ReconciledNoteLinks;
      if (input.bodyMarkdown !== undefined || input.links !== undefined) {
        const reconciled = await reconcileNoteLinks(
          sp,
          spaceId,
          updated.id,
          updated.bodyMarkdown,
          input.links,
          existing.bodyMarkdown,
        );
        if (reconciled.kind !== "ok") {
          abortedOutcome = reconciled;
          return sp.rollback();
        }
        reconciledLinks = reconciled.value;
      } else {
        const currentLinks = await sp
          .select({
            id: knowledgeLinks.id,
            toType: knowledgeLinks.toType,
            toId: knowledgeLinks.toId,
            relation: knowledgeLinks.relation,
          })
          .from(knowledgeLinks)
          .where(
            and(
              eq(knowledgeLinks.spaceId, spaceId),
              eq(knowledgeLinks.fromType, "note"),
              eq(knowledgeLinks.fromId, updated.id),
              inArray(knowledgeLinks.relation, [...USER_KNOWLEDGE_RELATIONS]),
              isNull(knowledgeLinks.deletedAt),
            ),
          );
        reconciledLinks = {
          inserted: 0,
          reactivated: 0,
          deleted: 0,
          retained: currentLinks.length,
          links: currentLinks.map((row) => ({
            id: row.id,
            toType: asKnowledgeEntityType(row.toType),
            toId: row.toId,
            relation: asUserKnowledgeRelation(row.relation),
          })),
        };
      }

      if (nextTitle !== existing.title || nextBody !== existing.bodyMarkdown) {
        await upsertNoteSearchChunk(
          sp,
          spaceId,
          updated.id,
          updated.title,
          updated.bodyMarkdown,
        );
      }

      const [outgoingLinks, backlinksOutcome] = await Promise.all([
        resolveOutgoingLinks(sp, spaceId, updated.id),
        listNoteBacklinks(sp, spaceId, {
          targetType: "note",
          targetId: updated.id,
          limit: 100,
        }),
      ]);

      return {
        note: serializeNoteRecord(updated),
        outgoingLinks,
        backlinks:
          backlinksOutcome.kind === "ok"
            ? backlinksOutcome.value.backlinks
            : [],
        reconciledLinks,
      };
    });

    return { kind: "ok", value: written };
  } catch (error) {
    if (error instanceof TransactionRollbackError && abortedOutcome !== null) {
      return abortedOutcome;
    }
    throw error;
  }
}

export async function removeKnowledgeLinks(
  tx: AlmetiaDb,
  spaceId: string,
  kind: KnowledgeEntityType,
  id: string,
  now: Date,
) {
  return tx
    .update(knowledgeLinks)
    .set({ deletedAt: now })
    .where(
      and(
        eq(knowledgeLinks.spaceId, spaceId),
        isNull(knowledgeLinks.deletedAt),
        or(
          and(eq(knowledgeLinks.fromType, kind), eq(knowledgeLinks.fromId, id)),
          and(eq(knowledgeLinks.toType, kind), eq(knowledgeLinks.toId, id)),
        ),
      ),
    )
    .returning({ id: knowledgeLinks.id });
}

export async function deleteNoteById(
  tx: AlmetiaDb,
  spaceId: string,
  noteId: string,
): Promise<NoteOutcome<NoteDeleteResult>> {
  const locked = await tx
    .select({ id: notes.id })
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        eq(notes.id, noteId),
        isNull(notes.deletedAt),
      ),
    )
    .limit(1)
    .for("update");
  const existing = locked[0];
  if (existing === undefined) {
    return { kind: "not_found", message: "Note not found" };
  }

  const now = new Date();

  const deletedLinks = await removeKnowledgeLinks(
    tx,
    spaceId,
    "note",
    existing.id,
    now,
  );

  const deletedChunks = await tx
    .update(chunks)
    .set({ deletedAt: now })
    .where(
      and(
        eq(chunks.spaceId, spaceId),
        eq(chunks.noteId, existing.id),
        isNull(chunks.deletedAt),
      ),
    )
    .returning({ id: chunks.id });

  const deletedProjectItems = await tx
    .update(projectItems)
    .set({ deletedAt: now })
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        eq(projectItems.noteId, existing.id),
        isNull(projectItems.deletedAt),
      ),
    )
    .returning({ id: projectItems.id });

  const retired = await retireLearning(
    tx,
    spaceId,
    { kind: "note", noteId: existing.id },
    now,
  );

  await tx
    .update(notes)
    .set({ deletedAt: now })
    .where(and(eq(notes.spaceId, spaceId), eq(notes.id, existing.id)));

  await clearDailyQuoteForSubject(tx, spaceId, {
    kind: "note",
    noteId: existing.id,
  });

  return {
    kind: "ok",
    value: {
      id: existing.id,
      deletedAt: now.toISOString(),
      deletedLinkCount: deletedLinks.length,
      deletedChunkCount: deletedChunks.length,
      deletedProjectItemCount: deletedProjectItems.length,
      deletedRecallCardCount: retired.cardCount,
    },
  };
}

/** Upserts a Note by `(space_id, noteId)` when given, else `(space_id, slug)`, reconciling typed links atomically. */
export async function upsertNoteWithLinks(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly noteId?: string | undefined;
    readonly createOnly?: boolean | undefined;
    readonly title: string;
    readonly slug: string;
    readonly bodyMarkdown: string;
    readonly links?: readonly NoteLinkInput[] | undefined;
  },
): Promise<
  NoteOutcome<{
    readonly note: NoteRecordDto;
    readonly linksCreated: number;
    readonly reconciledLinks: ReconciledNoteLinks;
  }>
> {
  let abortedOutcome: NoteOutcome<{
    readonly note: NoteRecordDto;
    readonly linksCreated: number;
    readonly reconciledLinks: ReconciledNoteLinks;
  }> | null = null;

  try {
    const written = await tx.transaction(async (sp) => {
      let noteRow: typeof notes.$inferSelect | undefined;
      let previousBody: string | undefined;

      if (input.noteId !== undefined) {
        const byIdRows = await sp
          .select()
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceId),
              eq(notes.id, input.noteId),
              isNull(notes.deletedAt),
            ),
          )
          .limit(1)
          .for("update");
        const existingById = byIdRows[0];
        if (existingById === undefined) {
          abortedOutcome = { kind: "not_found", message: "Note not found" };
          return sp.rollback();
        }
        previousBody = existingById.bodyMarkdown;
        if (input.slug !== existingById.slug) {
          const colliding = await sp
            .select({ id: notes.id })
            .from(notes)
            .where(
              and(
                eq(notes.spaceId, spaceId),
                eq(notes.slug, input.slug),
                ne(notes.id, existingById.id),
                isNull(notes.deletedAt),
              ),
            )
            .limit(1);
          if (colliding[0] !== undefined) {
            abortedOutcome = {
              kind: "conflict",
              message: "A Note with this slug already exists",
            };
            return sp.rollback();
          }
        }
        try {
          const updated = await sp.transaction(async (inner) =>
            inner
              .update(notes)
              .set({
                title: input.title,
                slug: input.slug,
                bodyMarkdown: input.bodyMarkdown,
              })
              .where(
                and(
                  eq(notes.spaceId, spaceId),
                  eq(notes.id, existingById.id),
                  isNull(notes.deletedAt),
                ),
              )
              .returning(),
          );
          noteRow = updated[0];
        } catch (error) {
          if (isPgErrorCode(error, "23505")) {
            abortedOutcome = {
              kind: "conflict",
              message: "A Note with this slug already exists",
            };
            return sp.rollback();
          }
          throw error;
        }
      } else {
        const bySlugRows = await sp
          .select()
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceId),
              eq(notes.slug, input.slug),
              isNull(notes.deletedAt),
            ),
          )
          .limit(1)
          .for("update");
        const existingBySlug = bySlugRows[0];
        previousBody = existingBySlug?.bodyMarkdown;
        if (existingBySlug === undefined) {
          try {
            const inserted = await sp.transaction(async (inner) =>
              inner
                .insert(notes)
                .values({
                  spaceId,
                  title: input.title,
                  slug: input.slug,
                  bodyMarkdown: input.bodyMarkdown,
                })
                .returning(),
            );
            noteRow = inserted[0];
          } catch (error) {
            if (!isPgErrorCode(error, "23505")) {
              throw error;
            }
            if (input.createOnly === true) {
              abortedOutcome = {
                kind: "conflict",
                message: "A Note with this slug already exists",
              };
              return sp.rollback();
            }
            const raced = await sp
              .select()
              .from(notes)
              .where(
                and(
                  eq(notes.spaceId, spaceId),
                  eq(notes.slug, input.slug),
                  isNull(notes.deletedAt),
                ),
              )
              .limit(1)
              .for("update");
            if (raced[0] === undefined) {
              throw error;
            }
            previousBody = raced[0].bodyMarkdown;
            const updated = await sp
              .update(notes)
              .set({
                title: input.title,
                bodyMarkdown: input.bodyMarkdown,
              })
              .where(
                and(
                  eq(notes.spaceId, spaceId),
                  eq(notes.id, raced[0].id),
                  isNull(notes.deletedAt),
                ),
              )
              .returning();
            noteRow = updated[0];
          }
        } else if (input.createOnly === true) {
          abortedOutcome = {
            kind: "conflict",
            message: "A Note with this slug already exists",
          };
          return sp.rollback();
        } else {
          const updated = await sp
            .update(notes)
            .set({
              title: input.title,
              bodyMarkdown: input.bodyMarkdown,
            })
            .where(
              and(
                eq(notes.spaceId, spaceId),
                eq(notes.id, existingBySlug.id),
                isNull(notes.deletedAt),
              ),
            )
            .returning();
          noteRow = updated[0];
        }
      }

      if (noteRow === undefined) {
        throw new Error("Failed to upsert note");
      }

      const reconciled = await reconcileNoteLinks(
        sp,
        spaceId,
        noteRow.id,
        noteRow.bodyMarkdown,
        input.links,
        previousBody,
      );
      if (reconciled.kind !== "ok") {
        abortedOutcome = reconciled;
        return sp.rollback();
      }

      await upsertNoteSearchChunk(
        sp,
        spaceId,
        noteRow.id,
        noteRow.title,
        noteRow.bodyMarkdown,
      );

      return {
        note: serializeNoteRecord(noteRow),
        linksCreated: reconciled.value.inserted + reconciled.value.reactivated,
        reconciledLinks: reconciled.value,
      };
    });

    return { kind: "ok", value: written };
  } catch (error) {
    if (error instanceof TransactionRollbackError && abortedOutcome !== null) {
      return abortedOutcome;
    }
    throw error;
  }
}
