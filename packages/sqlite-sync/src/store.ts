import { z } from "zod";
import type { SqliteDriver } from "./driver";
import {
  LOCAL_SQLITE_DDL,
  type SyncDeltaPayload,
  SyncDeltaPayloadSchema,
} from "./schema";

const LocalDocRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  reading_status: z.string(),
  brain_status: z.string(),
  sync_seq: z.number(),
});

const LocalHighlightRowSchema = z.object({
  id: z.string(),
  document_id: z.string(),
  text: z.string(),
  note: z.string().nullable(),
  sync_seq: z.number(),
});

const LocalNoteRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  body_markdown: z.string(),
  sync_seq: z.number(),
});

const MetaRowSchema = z.object({ value: z.string() });
const CountRowSchema = z.object({ count: z.number() });

export interface SyncCursorState {
  readonly cursorSeq: number;
  readonly documentsCount: number;
  readonly highlightsCount: number;
  readonly notesCount: number;
}

export interface LocalSpaceStore {
  readonly initSchema: () => void;
  readonly getCursor: () => number;
  readonly applyDelta: (payload: SyncDeltaPayload) => SyncCursorState;
  readonly listDocuments: () => readonly z.infer<typeof LocalDocRowSchema>[];
  readonly listHighlights: (
    documentId?: string,
  ) => readonly z.infer<typeof LocalHighlightRowSchema>[];
  readonly listNotes: () => readonly z.infer<typeof LocalNoteRowSchema>[];
  readonly getStats: () => SyncCursorState;
  readonly close: () => void;
}

export function createLocalSpaceStore(driver: SqliteDriver): LocalSpaceStore {
  function initSchema(): void {
    driver.exec(LOCAL_SQLITE_DDL);
  }

  function getCursor(): number {
    const rows = driver.all(
      "select value from sync_meta where key = 'cursor_seq' limit 1",
    );
    const first = rows[0];
    if (first === undefined) return 0;
    const parsed = MetaRowSchema.parse(first);
    const n = Number(parsed.value);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  function countTable(table: "documents" | "highlights" | "notes"): number {
    const rows = driver.all(
      `select count(*) as count from ${table} where deleted_at is null`,
    );
    const first = rows[0];
    if (first === undefined) return 0;
    return CountRowSchema.parse(first).count;
  }

  function getStats(): SyncCursorState {
    return {
      cursorSeq: getCursor(),
      documentsCount: countTable("documents"),
      highlightsCount: countTable("highlights"),
      notesCount: countTable("notes"),
    };
  }

  function applyDelta(rawPayload: SyncDeltaPayload): SyncCursorState {
    const payload = SyncDeltaPayloadSchema.parse(rawPayload);
    return driver.transaction(() => {
      for (const doc of payload.documents) {
        driver.run(
          `insert into documents (
            id, space_id, kind, title, author, canonical_url,
            reading_status, brain_status, fetch_status, reading_progress,
            sync_seq, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            title = excluded.title,
            author = excluded.author,
            canonical_url = excluded.canonical_url,
            reading_status = excluded.reading_status,
            brain_status = excluded.brain_status,
            fetch_status = excluded.fetch_status,
            reading_progress = excluded.reading_progress,
            sync_seq = excluded.sync_seq,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_seq >= documents.sync_seq`,
          [
            doc.id,
            doc.spaceId,
            doc.kind,
            doc.title,
            doc.author,
            doc.canonicalUrl,
            doc.readingStatus,
            doc.brainStatus,
            doc.fetchStatus,
            doc.readingProgress,
            doc.syncSeq,
            doc.updatedAt,
            doc.deletedAt,
          ],
        );
      }

      for (const snap of payload.snapshots) {
        driver.run(
          `insert into document_snapshots (
            id, space_id, document_id, markdown_content, extracted_with,
            content_hash, sync_seq, captured_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            markdown_content = excluded.markdown_content,
            sync_seq = excluded.sync_seq,
            deleted_at = excluded.deleted_at
          where excluded.sync_seq >= document_snapshots.sync_seq`,
          [
            snap.id,
            snap.spaceId,
            snap.documentId,
            snap.markdownContent,
            snap.extractedWith,
            snap.contentHash,
            snap.syncSeq,
            snap.capturedAt,
            snap.deletedAt,
          ],
        );
      }

      for (const hl of payload.highlights) {
        driver.run(
          `insert into highlights (
            id, space_id, document_id, text, note, color,
            location_start, content_hash, sync_seq, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            text = excluded.text,
            note = excluded.note,
            color = excluded.color,
            sync_seq = excluded.sync_seq,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_seq >= highlights.sync_seq`,
          [
            hl.id,
            hl.spaceId,
            hl.documentId,
            hl.text,
            hl.note,
            hl.color,
            hl.locationStart,
            hl.contentHash,
            hl.syncSeq,
            hl.updatedAt,
            hl.deletedAt,
          ],
        );
      }

      for (const card of payload.recallCards) {
        driver.run(
          `insert into recall_cards (
            id, space_id, highlight_id, mode, front, back,
            due_at, reps, muted, sync_seq, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            mode = excluded.mode,
            front = excluded.front,
            back = excluded.back,
            due_at = excluded.due_at,
            reps = excluded.reps,
            muted = excluded.muted,
            sync_seq = excluded.sync_seq,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_seq >= recall_cards.sync_seq`,
          [
            card.id,
            card.spaceId,
            card.highlightId,
            card.mode,
            card.front,
            card.back,
            card.dueAt,
            card.reps,
            card.muted ? 1 : 0,
            card.syncSeq,
            card.updatedAt,
            card.deletedAt,
          ],
        );
      }

      for (const note of payload.notes) {
        driver.run(
          `insert into notes (
            id, space_id, title, slug, body_markdown,
            sync_seq, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            title = excluded.title,
            body_markdown = excluded.body_markdown,
            sync_seq = excluded.sync_seq,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_seq >= notes.sync_seq`,
          [
            note.id,
            note.spaceId,
            note.title,
            note.slug,
            note.bodyMarkdown,
            note.syncSeq,
            note.updatedAt,
            note.deletedAt,
          ],
        );
      }

      const nextCursor = Math.max(getCursor(), payload.cursorSeq);
      driver.run(
        `insert into sync_meta (key, value) values ('cursor_seq', ?)
         on conflict(key) do update set value = excluded.value`,
        [String(nextCursor)],
      );

      return getStats();
    });
  }

  return {
    initSchema,
    getCursor,
    applyDelta,
    listDocuments() {
      return driver
        .all(
          `select id, title, author, reading_status, brain_status, sync_seq
           from documents where deleted_at is null order by updated_at desc`,
        )
        .map((row) => LocalDocRowSchema.parse(row));
    },
    listHighlights(documentId) {
      const rows =
        documentId !== undefined
          ? driver.all(
              `select id, document_id, text, note, sync_seq
               from highlights where deleted_at is null and document_id = ?
               order by updated_at desc`,
              [documentId],
            )
          : driver.all(
              `select id, document_id, text, note, sync_seq
               from highlights where deleted_at is null order by updated_at desc`,
            );
      return rows.map((row) => LocalHighlightRowSchema.parse(row));
    },
    listNotes() {
      return driver
        .all(
          `select id, title, slug, body_markdown, sync_seq
           from notes where deleted_at is null order by updated_at desc`,
        )
        .map((row) => LocalNoteRowSchema.parse(row));
    },
    getStats,
    close() {
      driver.close();
    },
  };
}
