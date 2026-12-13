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
  | { readonly kind: "ok"; readonly value: TodayQuote | null }
  | { readonly kind: "not_found"; readonly message: string };

async function loadSpaceDayWindow(
  tx: AlmetiaDb,
  spaceId: string,
  now: Date,
): Promise<{ readonly todayDate: CalendarDate; readonly expiresAt: string }> {
  const rows = await tx
    .select({ settings: spaces.settings })
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);
  const settings = rows[0]?.settings;
  return {
    todayDate: resolveSpaceCalendarDate(settings, now),
    expiresAt: resolveNextSpaceMidnight(settings, now).toISOString(),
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
): Promise<TodayQuote | null> {
  const { todayDate, expiresAt } = await loadSpaceDayWindow(tx, spaceId, now);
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
    return null;
  }
  if (pin.highlightId !== null) {
    return loadHighlightQuote(
      tx,
      spaceId,
      pin.highlightId,
      pin.pinnedDate,
      pin.pinnedAt,
      expiresAt,
    );
  }
  if (pin.noteId !== null) {
    return loadNoteQuote(
      tx,
      spaceId,
      pin.noteId,
      pin.pinnedDate,
      pin.pinnedAt,
      expiresAt,
    );
  }
  return null;
}

async function loadCurrentStoredQuote(
  tx: AlmetiaDb,
  spaceId: string,
): Promise<TodayQuote | null> {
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
    return null;
  }
  const { todayDate, expiresAt } = await loadSpaceDayWindow(
    tx,
    spaceId,
    pin.pinnedAt,
  );
  if (pin.pinnedDate !== todayDate) {
    return null;
  }
  if (pin.highlightId !== null) {
    return loadHighlightQuote(
      tx,
      spaceId,
      pin.highlightId,
      pin.pinnedDate,
      pin.pinnedAt,
      expiresAt,
    );
  }
  if (pin.noteId !== null) {
    return loadNoteQuote(
      tx,
      spaceId,
      pin.noteId,
      pin.pinnedDate,
      pin.pinnedAt,
      expiresAt,
    );
  }
  return null;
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
      const quote = await loadActiveTodayQuote(tx, actor.spaceId, now);
      return TodayQuoteResultSchema.parse({ quote });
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
            .returning({ spaceId: dailyQuotes.spaceId });
          if (written.length === 0) {
            const current = await loadCurrentStoredQuote(tx, actor.spaceId);
            return { kind: "ok", value: current };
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
          return { kind: "ok", value: resolved };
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
            .returning({ spaceId: dailyQuotes.spaceId });
          if (written.length === 0) {
            const current = await loadCurrentStoredQuote(tx, actor.spaceId);
            return { kind: "ok", value: current };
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
          return { kind: "ok", value: resolved };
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
        .returning({ spaceId: dailyQuotes.spaceId });
      return ClearTodayQuoteResultSchema.parse({ cleared: deleted.length > 0 });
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
