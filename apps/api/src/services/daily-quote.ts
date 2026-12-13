import {
  type AlmetiaDb,
  dailyQuotes,
  documents,
  highlights,
  notes,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import {
  type CalendarDate,
  type ClearTodayQuoteInput,
  type ClearTodayQuoteResult,
  ClearTodayQuoteResultSchema,
  HighlightProvenanceSchema,
  type LearningSubject,
  resolveNextSpaceMidnight,
  resolveSpaceCalendarDate,
  type TodayQuote,
  type TodayQuoteResult,
  TodayQuoteResultSchema,
  TodayQuoteSchema,
} from "@almetia/schemas";
import { and, eq, isNull, lt, lte, sql } from "drizzle-orm";
import { sessionClaimsForPrincipal } from "../auth/jwks";
import type { CaptureActor } from "./captures";

export type PinTodayQuoteOutcome =
  | {
      readonly kind: "ok";
      readonly value: TodayQuote | null;
      readonly observedAt: string;
    }
  | { readonly kind: "not_found"; readonly message: string };

const DB_CLOCK_TIMESTAMP_SQL = sql<string>`to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

async function lockSpaceDailyQuote(
  tx: AlmetiaDb,
  spaceId: string,
  mode: "shared" | "exclusive",
): Promise<void> {
  const lockKey = `daily_quotes:${spaceId}`;
  switch (mode) {
    case "exclusive":
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
      );
      return;
    case "shared":
      await tx.execute(
        sql`select pg_advisory_xact_lock_shared(hashtextextended(${lockKey}, 0))`,
      );
      return;
    default: {
      const unhandled: never = mode;
      return unhandled;
    }
  }
}

async function readDbClockTimestamp(tx: AlmetiaDb): Promise<string> {
  const rows = await tx.execute<{ readonly observed_at: string }>(
    sql`select ${DB_CLOCK_TIMESTAMP_SQL} as observed_at`,
  );
  const ts = rows[0]?.observed_at;
  return typeof ts === "string" ? ts : new Date().toISOString();
}

async function loadSpaceDayWindow(
  tx: AlmetiaDb,
  spaceId: string,
  now: Date,
): Promise<{
  readonly todayDate: CalendarDate;
  readonly expiresAt: string;
  readonly observedAt: string;
}> {
  const rows = await tx
    .select({
      settings: spaces.settings,
      observedAt: DB_CLOCK_TIMESTAMP_SQL,
    })
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);
  const row = rows[0];
  const settings = row?.settings;
  const observedAt = row?.observedAt ?? (await readDbClockTimestamp(tx));
  return {
    todayDate: resolveSpaceCalendarDate(settings, now),
    expiresAt: resolveNextSpaceMidnight(settings, now).toISOString(),
    observedAt,
  };
}

async function loadHighlightQuote(
  tx: AlmetiaDb,
  spaceId: string,
  highlightId: string,
  pinnedDate: CalendarDate,
  pinnedAt: Date,
  expiresAt: string,
): Promise<TodayQuote | null> {
  const rows = await tx
    .select({
      id: highlights.id,
      documentId: highlights.documentId,
      documentTitle: documents.title,
      documentAuthor: documents.author,
      text: highlights.text,
      note: highlights.note,
      provenance: highlights.provenance,
      attributedTo: highlights.attributedTo,
      attributedWork: highlights.attributedWork,
    })
    .from(highlights)
    .leftJoin(
      documents,
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, highlights.documentId),
        isNull(documents.deletedAt),
      ),
    )
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.id, highlightId),
        isNull(highlights.deletedAt),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (row === undefined) {
    return null;
  }

  const parsedProvenance = HighlightProvenanceSchema.safeParse(row.provenance);
  const liveDocumentId = row.documentTitle !== null ? row.documentId : null;
  const sourceTitle =
    liveDocumentId !== null ? row.documentTitle : row.attributedWork;
  const author =
    liveDocumentId !== null ? row.documentAuthor : row.attributedTo;

  return TodayQuoteSchema.parse({
    kind: "highlight",
    subject: { kind: "highlight", highlightId: row.id },
    pinnedDate,
    pinnedAt: pinnedAt.toISOString(),
    expiresAt,
    text: row.text,
    note: row.note,
    documentId: liveDocumentId,
    sourceTitle,
    author,
    attributedTo: row.attributedTo,
    attributedWork: row.attributedWork,
    provenance: parsedProvenance.success ? parsedProvenance.data : null,
  });
}

async function loadNoteQuote(
  tx: AlmetiaDb,
  spaceId: string,
  noteId: string,
  pinnedDate: CalendarDate,
  pinnedAt: Date,
  expiresAt: string,
): Promise<TodayQuote | null> {
  const rows = await tx
    .select({
      id: notes.id,
      title: notes.title,
      bodyMarkdown: notes.bodyMarkdown,
    })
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
    return null;
  }

  return TodayQuoteSchema.parse({
    kind: "note",
    subject: { kind: "note", noteId: row.id },
    pinnedDate,
    pinnedAt: pinnedAt.toISOString(),
    expiresAt,
    title: row.title,
    bodyMarkdown: row.bodyMarkdown,
  });
}

export async function loadActiveTodayQuote(
  tx: AlmetiaDb,
  spaceId: string,
  now: Date,
): Promise<{ readonly quote: TodayQuote | null; readonly observedAt: string }> {
  await lockSpaceDailyQuote(tx, spaceId, "shared");
  const { todayDate, expiresAt, observedAt } = await loadSpaceDayWindow(
    tx,
    spaceId,
    now,
  );
  const rows = await tx
    .select({
      pinnedDate: dailyQuotes.pinnedDate,
      highlightId: dailyQuotes.highlightId,
      noteId: dailyQuotes.noteId,
      pinnedAt: dailyQuotes.pinnedAt,
    })
    .from(dailyQuotes)
    .where(
      and(
        eq(dailyQuotes.spaceId, spaceId),
        eq(dailyQuotes.pinnedDate, todayDate),
      ),
    )
    .limit(1);

  const pin = rows[0];
  if (pin === undefined) {
    return { quote: null, observedAt };
  }
  if (pin.highlightId !== null) {
    return {
      quote: await loadHighlightQuote(
        tx,
        spaceId,
        pin.highlightId,
        pin.pinnedDate,
        pin.pinnedAt,
        expiresAt,
      ),
      observedAt,
    };
  }
  if (pin.noteId !== null) {
    return {
      quote: await loadNoteQuote(
        tx,
        spaceId,
        pin.noteId,
        pin.pinnedDate,
        pin.pinnedAt,
        expiresAt,
      ),
      observedAt,
    };
  }
  return { quote: null, observedAt };
}

async function loadCurrentStoredQuote(
  tx: AlmetiaDb,
  spaceId: string,
): Promise<{ readonly quote: TodayQuote | null; readonly observedAt: string }> {
  const rows = await tx
    .select({
      pinnedDate: dailyQuotes.pinnedDate,
      highlightId: dailyQuotes.highlightId,
      noteId: dailyQuotes.noteId,
      pinnedAt: dailyQuotes.pinnedAt,
    })
    .from(dailyQuotes)
    .where(eq(dailyQuotes.spaceId, spaceId))
    .limit(1);

  const pin = rows[0];
  if (pin === undefined) {
    return { quote: null, observedAt: await readDbClockTimestamp(tx) };
  }
  const { todayDate, expiresAt, observedAt } = await loadSpaceDayWindow(
    tx,
    spaceId,
    pin.pinnedAt,
  );
  if (pin.pinnedDate !== todayDate) {
    return { quote: null, observedAt };
  }
  if (pin.highlightId !== null) {
    return {
      quote: await loadHighlightQuote(
        tx,
        spaceId,
        pin.highlightId,
        pin.pinnedDate,
        pin.pinnedAt,
        expiresAt,
      ),
      observedAt,
    };
  }
  if (pin.noteId !== null) {
    return {
      quote: await loadNoteQuote(
        tx,
        spaceId,
        pin.noteId,
        pin.pinnedDate,
        pin.pinnedAt,
        expiresAt,
      ),
      observedAt,
    };
  }
  return { quote: null, observedAt };
}

export async function fetchTodayQuote(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  now: Date,
): Promise<TodayQuoteResult> {
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const { quote, observedAt } = await loadActiveTodayQuote(
        tx,
        actor.spaceId,
        now,
      );
      return TodayQuoteResultSchema.parse({ quote, observedAt });
    },
  );
}

export async function pinTodayQuote(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  subject: LearningSubject,
  now: Date,
): Promise<PinTodayQuoteOutcome> {
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      switch (subject.kind) {
        case "highlight": {
          const locked = await tx
            .select({ id: highlights.id })
            .from(highlights)
            .where(
              and(
                eq(highlights.spaceId, actor.spaceId),
                eq(highlights.id, subject.highlightId),
                isNull(highlights.deletedAt),
              ),
            )
            .limit(1)
            .for("update");
          if (locked[0] === undefined) {
            return { kind: "not_found", message: "Highlight not found" };
          }
          await lockSpaceDailyQuote(tx, actor.spaceId, "exclusive");
          const { todayDate, expiresAt } = await loadSpaceDayWindow(
            tx,
            actor.spaceId,
            now,
          );
          const written = await tx
            .insert(dailyQuotes)
            .values({
              spaceId: actor.spaceId,
              pinnedDate: todayDate,
              highlightId: subject.highlightId,
              noteId: null,
              pinnedAt: now,
            })
            .onConflictDoUpdate({
              target: dailyQuotes.spaceId,
              set: {
                pinnedDate: todayDate,
                highlightId: subject.highlightId,
                noteId: null,
                pinnedAt: now,
              },
              setWhere: sql`(${lt(dailyQuotes.pinnedDate, todayDate)} or ${lte(dailyQuotes.pinnedAt, now)})`,
            })
            .returning({
              spaceId: dailyQuotes.spaceId,
              observedAt: DB_CLOCK_TIMESTAMP_SQL,
            });
          const writtenRow = written[0];
          if (writtenRow === undefined) {
            const current = await loadCurrentStoredQuote(tx, actor.spaceId);
            return {
              kind: "ok",
              value: current.quote,
              observedAt: current.observedAt,
            };
          }
          const resolved = await loadHighlightQuote(
            tx,
            actor.spaceId,
            subject.highlightId,
            todayDate,
            now,
            expiresAt,
          );
          if (resolved === null) {
            return { kind: "not_found", message: "Highlight not found" };
          }
          return {
            kind: "ok",
            value: resolved,
            observedAt: writtenRow.observedAt,
          };
        }
        case "note": {
          const locked = await tx
            .select({ id: notes.id })
            .from(notes)
            .where(
              and(
                eq(notes.spaceId, actor.spaceId),
                eq(notes.id, subject.noteId),
                isNull(notes.deletedAt),
              ),
            )
            .limit(1)
            .for("update");
          if (locked[0] === undefined) {
            return { kind: "not_found", message: "Evergreen Note not found" };
          }
          await lockSpaceDailyQuote(tx, actor.spaceId, "exclusive");
          const { todayDate, expiresAt } = await loadSpaceDayWindow(
            tx,
            actor.spaceId,
            now,
          );
          const written = await tx
            .insert(dailyQuotes)
            .values({
              spaceId: actor.spaceId,
              pinnedDate: todayDate,
              highlightId: null,
              noteId: subject.noteId,
              pinnedAt: now,
            })
            .onConflictDoUpdate({
              target: dailyQuotes.spaceId,
              set: {
                pinnedDate: todayDate,
                highlightId: null,
                noteId: subject.noteId,
                pinnedAt: now,
              },
              setWhere: sql`(${lt(dailyQuotes.pinnedDate, todayDate)} or ${lte(dailyQuotes.pinnedAt, now)})`,
            })
            .returning({
              spaceId: dailyQuotes.spaceId,
              observedAt: DB_CLOCK_TIMESTAMP_SQL,
            });
          const writtenRow = written[0];
          if (writtenRow === undefined) {
            const current = await loadCurrentStoredQuote(tx, actor.spaceId);
            return {
              kind: "ok",
              value: current.quote,
              observedAt: current.observedAt,
            };
          }
          const resolved = await loadNoteQuote(
            tx,
            actor.spaceId,
            subject.noteId,
            todayDate,
            now,
            expiresAt,
          );
          if (resolved === null) {
            return { kind: "not_found", message: "Evergreen Note not found" };
          }
          return {
            kind: "ok",
            value: resolved,
            observedAt: writtenRow.observedAt,
          };
        }
        default: {
          const unhandled: never = subject;
          return unhandled;
        }
      }
    },
  );
}

export async function clearTodayQuote(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  input: ClearTodayQuoteInput = {},
): Promise<ClearTodayQuoteResult> {
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      await lockSpaceDailyQuote(tx, actor.spaceId, "exclusive");
      const predicates = [eq(dailyQuotes.spaceId, actor.spaceId)];
      if (input.expectedPinnedDate !== undefined) {
        predicates.push(eq(dailyQuotes.pinnedDate, input.expectedPinnedDate));
      }
      if (input.expectedSubject !== undefined) {
        switch (input.expectedSubject.kind) {
          case "highlight":
            predicates.push(
              eq(dailyQuotes.highlightId, input.expectedSubject.highlightId),
            );
            break;
          case "note":
            predicates.push(
              eq(dailyQuotes.noteId, input.expectedSubject.noteId),
            );
            break;
          default: {
            const unhandled: never = input.expectedSubject;
            return unhandled;
          }
        }
      }
      const deleted = await tx
        .delete(dailyQuotes)
        .where(and(...predicates))
        .returning({
          spaceId: dailyQuotes.spaceId,
          observedAt: DB_CLOCK_TIMESTAMP_SQL,
        });
      const deletedRow = deleted[0];
      const observedAt =
        deletedRow?.observedAt ?? (await readDbClockTimestamp(tx));
      return ClearTodayQuoteResultSchema.parse({
        cleared: deletedRow !== undefined,
        observedAt,
      });
    },
  );
}

export async function clearDailyQuoteForSubject(
  tx: AlmetiaDb,
  spaceId: string,
  subject: LearningSubject,
): Promise<void> {
  switch (subject.kind) {
    case "highlight":
      await tx
        .delete(dailyQuotes)
        .where(
          and(
            eq(dailyQuotes.spaceId, spaceId),
            eq(dailyQuotes.highlightId, subject.highlightId),
          ),
        );
      return;
    case "note":
      await tx
        .delete(dailyQuotes)
        .where(
          and(
            eq(dailyQuotes.spaceId, spaceId),
            eq(dailyQuotes.noteId, subject.noteId),
          ),
        );
      return;
    default: {
      const unhandled: never = subject;
      return unhandled;
    }
  }
}
