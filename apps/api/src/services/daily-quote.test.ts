import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  bootSpaceDb,
  documents,
  highlights,
  learningEnrolments,
  notes,
  recallCards,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { API_SCOPES, compareQuoteObservedAt } from "@almetia/schemas";
import { eq } from "drizzle-orm";
import { sessionClaimsForPrincipal, type SpacePrincipal } from "../auth/jwks";
import {
  deleteDocumentConvertingHighlights,
  deleteHighlightById,
} from "./brain";
import { clearTodayQuote, fetchTodayQuote, pinTodayQuote } from "./daily-quote";
import { deleteNoteById } from "./notes";
import { fetchTodaySummary } from "./today";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

describe("apps/api Quote of the Day service [criterion:QOTD-1] [criterion:QOTD-3] [criterion:QOTD-4] [criterion:QOTD-5] [criterion:QOTD-TZ-1] [criterion:QOTD-CONC-1] [criterion:QOTD-CONC-2]", () => {
  let spaceDb: SpaceDb;
  const userA = randomUUID();
  const userB = randomUUID();
  let spaceA = "";
  let spaceB = "";
  let principalA: SpacePrincipal;
  let principalB: SpacePrincipal;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 8 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${userA}, ${`qotd-svc-a-${userA}@almetia.test`}),
        (${userB}, ${`qotd-svc-b-${userB}@almetia.test`})
    `;
    const rows = await spaceDb.client<{ id: string; owner_id: string }[]>`
      select id, owner_id from public.spaces where owner_id in (${userA}, ${userB})
    `;
    const rowA = rows.find((row) => row.owner_id === userA);
    const rowB = rows.find((row) => row.owner_id === userB);
    if (rowA === undefined || rowB === undefined) {
      throw new Error(
        "Expected Spaces to be created for Quote of the Day tests",
      );
    }
    spaceA = rowA.id;
    spaceB = rowB.id;
    principalA = {
      kind: "jwt",
      userId: userA,
      spaceId: spaceA,
      scopes: [...API_SCOPES],
      plan: "pro",
      trialEndsAt: null,
    };
    principalB = {
      kind: "jwt",
      userId: userB,
      spaceId: spaceB,
      scopes: [...API_SCOPES],
      plan: "pro",
      trialEndsAt: null,
    };
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${userA}, ${userB})`;
    await spaceDb.close();
  });

  test("pins Highlight and Evergreen Note, replaces same-day pin, clears idempotently, and leaves FSRS unchanged [control:daily-quote-fsrs-neutral] [control:daily-quote-idempotent]", async () => {
    const now = new Date("2026-12-13T12:00:00.000Z");
    const docId = randomUUID();
    const hlId = randomUUID();
    const noteId = randomUUID();
    const cardId = randomUUID();

    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      async (tx) => {
        await tx.insert(documents).values({
          id: docId,
          spaceId: spaceA,
          kind: "web",
          title: "Designing Data-Intensive Applications",
          author: "Martin Kleppmann",
          readingStatus: "later",
          brainStatus: "evergreen",
        });
        await tx.insert(highlights).values({
          id: hlId,
          spaceId: spaceA,
          documentId: docId,
          text: "Reliability means continuing to work correctly even when things go wrong.",
          note: "Apply this to daily pin writes.",
          contentHash: `qotd-doc-${hlId}`,
        });
        await tx.insert(notes).values({
          id: noteId,
          spaceId: spaceA,
          title: "Daily Intention Note",
          slug: `daily-intention-${noteId}`,
          bodyMarkdown: "",
        });
        await tx.insert(learningEnrolments).values({
          spaceId: spaceA,
          highlightId: hlId,
          status: "active",
        });
        await tx.insert(recallCards).values({
          id: cardId,
          spaceId: spaceA,
          highlightId: hlId,
          mode: "qa",
          front: "What does reliability mean?",
          back: "Continuing to work correctly even when things go wrong.",
        });
      },
    );

    const cardBefore = await spaceDb.client`
      select state, reps, lapses, stability, difficulty, due_at, last_review_at
      from public.recall_cards where id = ${cardId}
    `;
    const enrolmentsBefore = await spaceDb.client`
      select id, status, updated_at from public.learning_enrolments where space_id = ${spaceA}
    `;
    const eventsBefore = await spaceDb.client`
      select count(*)::int as c from public.review_events where space_id = ${spaceA}
    `;

    const pinnedHl = await pinTodayQuote(
      spaceDb,
      principalA,
      { kind: "highlight", highlightId: hlId },
      now,
    );
    expect(pinnedHl.kind).toBe("ok");
    if (pinnedHl.kind === "ok") {
      expect(pinnedHl.value).toEqual({
        kind: "highlight",
        subject: { kind: "highlight", highlightId: hlId },
        pinnedDate: "2026-12-13",
        pinnedAt: now.toISOString(),
        expiresAt: "2026-12-14T00:00:00.000Z",
        text: "Reliability means continuing to work correctly even when things go wrong.",
        note: "Apply this to daily pin writes.",
        documentId: docId,
        sourceTitle: "Designing Data-Intensive Applications",
        author: "Martin Kleppmann",
        attributedTo: null,
        attributedWork: null,
        provenance: null,
      });
    }

    const repeatedHl = await pinTodayQuote(
      spaceDb,
      principalA,
      { kind: "highlight", highlightId: hlId },
      now,
    );
    expect(repeatedHl.kind).toBe("ok");

    const summaryAfterHl = await fetchTodaySummary(spaceDb, principalA, now);
    expect(summaryAfterHl.quoteOfTheDay?.kind).toBe("highlight");
    expect(summaryAfterHl.quoteOfTheDay?.subject).toEqual({
      kind: "highlight",
      highlightId: hlId,
    });

    const pinnedNote = await pinTodayQuote(
      spaceDb,
      principalA,
      { kind: "note", noteId },
      now,
    );
    expect(pinnedNote.kind).toBe("ok");
    if (pinnedNote.kind === "ok") {
      expect(pinnedNote.value).toEqual({
        kind: "note",
        subject: { kind: "note", noteId },
        pinnedDate: "2026-12-13",
        pinnedAt: now.toISOString(),
        expiresAt: "2026-12-14T00:00:00.000Z",
        title: "Daily Intention Note",
        bodyMarkdown: "",
      });
    }

    const [parallelA, parallelB] = await Promise.all([
      pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "highlight", highlightId: hlId },
        now,
      ),
      pinTodayQuote(spaceDb, principalA, { kind: "note", noteId }, now),
    ]);
    expect(parallelA.kind).toBe("ok");
    expect(parallelB.kind).toBe("ok");

    const rowCount = await spaceDb.client<{ c: number }[]>`
      select count(*)::int as c from public.daily_quotes where space_id = ${spaceA}
    `;
    expect(rowCount[0]?.c).toBe(1);

    const otherSpaceRead = await fetchTodayQuote(spaceDb, principalB, now);
    expect(otherSpaceRead.quote).toBeNull();
    expect(typeof otherSpaceRead.observedAt).toBe("string");
    const crossSpacePin = await pinTodayQuote(
      spaceDb,
      principalB,
      { kind: "highlight", highlightId: hlId },
      now,
    );
    expect(crossSpacePin.kind).toBe("not_found");

    const repinnedNote = await pinTodayQuote(
      spaceDb,
      principalA,
      { kind: "note", noteId },
      now,
    );
    expect(repinnedNote.kind).toBe("ok");

    expect(
      (
        await clearTodayQuote(spaceDb, principalA, {
          expectedSubject: { kind: "highlight", highlightId: hlId },
          expectedPinnedDate: "2026-12-13",
        })
      ).cleared,
    ).toBe(false);
    expect(
      (
        await clearTodayQuote(spaceDb, principalA, {
          expectedSubject: { kind: "note", noteId },
          expectedPinnedDate: "2026-12-12",
        })
      ).cleared,
    ).toBe(false);
    expect((await fetchTodayQuote(spaceDb, principalA, now)).quote?.kind).toBe(
      "note",
    );

    const cleared1 = await clearTodayQuote(spaceDb, principalA, {
      expectedSubject: { kind: "note", noteId },
      expectedPinnedDate: "2026-12-13",
    });
    expect(cleared1.cleared).toBe(true);
    if (repinnedNote.kind === "ok") {
      expect(
        compareQuoteObservedAt(cleared1.observedAt, repinnedNote.observedAt),
      ).toBe(1);
    }
    const [cleared2, cleared3] = await Promise.all([
      clearTodayQuote(spaceDb, principalA),
      clearTodayQuote(spaceDb, principalA),
    ]);
    expect(cleared2.cleared).toBe(false);
    expect(cleared3.cleared).toBe(false);

    const afterClear = await fetchTodayQuote(spaceDb, principalA, now);
    expect(afterClear.quote).toBeNull();
    expect(
      compareQuoteObservedAt(afterClear.observedAt, cleared1.observedAt),
    ).toBe(1);
    const summaryAfterClear = await fetchTodaySummary(spaceDb, principalA, now);
    expect(summaryAfterClear.quoteOfTheDay).toBeNull();
    expect(
      compareQuoteObservedAt(
        summaryAfterClear.quoteObservedAt,
        afterClear.observedAt,
      ),
    ).toBe(1);

    const cardAfter = await spaceDb.client`
      select state, reps, lapses, stability, difficulty, due_at, last_review_at
      from public.recall_cards where id = ${cardId}
    `;
    const enrolmentsAfter = await spaceDb.client`
      select id, status, updated_at from public.learning_enrolments where space_id = ${spaceA}
    `;
    const eventsAfter = await spaceDb.client`
      select count(*)::int as c from public.review_events where space_id = ${spaceA}
    `;
    expect(cardAfter).toEqual(cardBefore);
    expect(enrolmentsAfter).toEqual(enrolmentsBefore);
    expect(eventsAfter).toEqual(eventsBefore);
  });

  test("expires pins on next Space local calendar day and mid-day timezone shifts without deleting targets [control:daily-quote-isolation-expiry]", async () => {
    const hlId = randomUUID();
    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      async (tx) => {
        await tx
          .update(spaces)
          .set({ settings: { digest: { timezone: "America/Los_Angeles" } } })
          .where(eq(spaces.id, spaceA));
        await tx.insert(highlights).values({
          id: hlId,
          spaceId: spaceA,
          documentId: null,
          text: "Local calendar day boundary test passage.",
          provenance: "verified",
          contentHash: `qotd-tz-${hlId}`,
        });
      },
    );

    const lateEveningPt = new Date("2026-12-13T06:00:00.000Z");
    const pinned = await pinTodayQuote(
      spaceDb,
      principalA,
      { kind: "highlight", highlightId: hlId },
      lateEveningPt,
    );
    expect(pinned.kind).toBe("ok");
    if (pinned.kind === "ok") {
      expect(pinned.value?.pinnedDate).toBe("2026-12-12");
      expect(pinned.value?.expiresAt).toBe("2026-12-13T08:00:00.000Z");
    }

    const beforeMidnightPt = await fetchTodayQuote(
      spaceDb,
      principalA,
      new Date("2026-12-13T07:59:59.000Z"),
    );
    expect(beforeMidnightPt.quote?.subject).toEqual({
      kind: "highlight",
      highlightId: hlId,
    });
    expect(beforeMidnightPt.quote?.expiresAt).toBe("2026-12-13T08:00:00.000Z");

    const afterMidnightPt = await fetchTodayQuote(
      spaceDb,
      principalA,
      new Date("2026-12-13T08:00:00.000Z"),
    );
    expect(afterMidnightPt.quote).toBeNull();

    const stillLive = await spaceDb.client<{ c: number }[]>`
      select count(*)::int as c from public.highlights where id = ${hlId} and deleted_at is null
    `;
    expect(stillLive[0]?.c).toBe(1);

    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      async (tx) => {
        await tx
          .update(spaces)
          .set({ settings: { digest: { timezone: "UTC" } } })
          .where(eq(spaces.id, spaceA));
      },
    );
    const utcMorning = new Date("2026-12-13T01:00:00.000Z");
    const utcPin = await pinTodayQuote(
      spaceDb,
      principalA,
      { kind: "highlight", highlightId: hlId },
      utcMorning,
    );
    expect(utcPin.kind).toBe("ok");
    if (utcPin.kind === "ok") {
      expect(utcPin.value?.pinnedDate).toBe("2026-12-13");
      expect(utcPin.value?.expiresAt).toBe("2026-12-14T00:00:00.000Z");
    }

    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      async (tx) => {
        await tx
          .update(spaces)
          .set({ settings: { digest: { timezone: "America/Los_Angeles" } } })
          .where(eq(spaces.id, spaceA));
      },
    );
    expect(
      (await fetchTodayQuote(spaceDb, principalA, utcMorning)).quote,
    ).toBeNull();

    const rePinned = await pinTodayQuote(
      spaceDb,
      principalA,
      { kind: "highlight", highlightId: hlId },
      utcMorning,
    );
    expect(rePinned.kind).toBe("ok");
    if (rePinned.kind === "ok") {
      expect(rePinned.value?.pinnedDate).toBe("2026-12-12");
    }
  });

  test("handles Highlight and Note soft delete, Document deletion conversion, and concurrent pin vs delete cleanly [control:daily-quote-concurrency-delete]", async () => {
    const now = new Date("2026-12-13T14:00:00.000Z");
    const docId = randomUUID();
    const docHlId = randomUUID();
    const raceHlId = randomUUID();
    const raceNoteId = randomUUID();

    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      async (tx) => {
        await tx
          .update(spaces)
          .set({ settings: { digest: { timezone: "UTC" } } })
          .where(eq(spaces.id, spaceA));
        await tx.insert(documents).values({
          id: docId,
          spaceId: spaceA,
          kind: "web",
          title: "Convertible Source",
          author: "Ada Lovelace",
          readingStatus: "later",
          brainStatus: "evergreen",
        });
        await tx.insert(highlights).values([
          {
            id: docHlId,
            spaceId: spaceA,
            documentId: docId,
            text: "Converted highlight survives document delete.",
            contentHash: `qotd-conv-${docHlId}`,
          },
          {
            id: raceHlId,
            spaceId: spaceA,
            documentId: null,
            text: "Race highlight passage.",
            provenance: "verified",
            contentHash: `qotd-race-${raceHlId}`,
          },
        ]);
        await tx.insert(notes).values({
          id: raceNoteId,
          spaceId: spaceA,
          title: "Race Note",
          slug: `race-note-${raceNoteId}`,
          bodyMarkdown: "Race note body.",
        });
      },
    );

    await pinTodayQuote(
      spaceDb,
      principalA,
      { kind: "highlight", highlightId: docHlId },
      now,
    );
    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      (tx) => deleteDocumentConvertingHighlights(tx, spaceA, docId),
    );
    const afterDocDelete = await fetchTodayQuote(spaceDb, principalA, now);
    expect(afterDocDelete.quote?.kind).toBe("highlight");
    if (afterDocDelete.quote?.kind === "highlight") {
      expect(afterDocDelete.quote.documentId).toBeNull();
      expect(afterDocDelete.quote.sourceTitle).toBe("Convertible Source");
      expect(afterDocDelete.quote.author).toBe("Ada Lovelace");
    }

    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      (tx) => deleteHighlightById(tx, spaceA, docHlId),
    );
    expect((await fetchTodayQuote(spaceDb, principalA, now)).quote).toBeNull();
    expect(
      await pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "highlight", highlightId: docHlId },
        now,
      ),
    ).toEqual({ kind: "not_found", message: "Highlight not found" });

    const [pinHlRace, delHlRace] = await Promise.all([
      pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "highlight", highlightId: raceHlId },
        now,
      ),
      withSpaceTransaction(
        spaceDb,
        sessionClaimsForPrincipal(principalA),
        (tx) => deleteHighlightById(tx, spaceA, raceHlId),
      ),
    ]);
    expect(delHlRace).not.toBeNull();
    expect(["ok", "not_found"]).toContain(pinHlRace.kind);
    const rowsAfterHlRace = await spaceDb.client<{ c: number }[]>`
      select count(*)::int as c from public.daily_quotes where space_id = ${spaceA}
    `;
    expect(rowsAfterHlRace[0]?.c).toBe(0);

    const [pinNoteRace, delNoteRace] = await Promise.all([
      pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "note", noteId: raceNoteId },
        now,
      ),
      withSpaceTransaction(
        spaceDb,
        sessionClaimsForPrincipal(principalA),
        (tx) => deleteNoteById(tx, spaceA, raceNoteId),
      ),
    ]);
    expect(delNoteRace.kind).toBe("ok");
    expect(["ok", "not_found"]).toContain(pinNoteRace.kind);
    const rowsAfterNoteRace = await spaceDb.client<{ c: number }[]>`
      select count(*)::int as c from public.daily_quotes where space_id = ${spaceA}
    `;
    expect(rowsAfterNoteRace[0]?.c).toBe(0);
    expect(
      await pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "note", noteId: raceNoteId },
        now,
      ),
    ).toEqual({ kind: "not_found", message: "Evergreen Note not found" });
  });

  test("protects newer cross-midnight and same-day pins from delayed lock-waiting Highlight and Note writes [criterion:QOTD-CONC-2] [criterion:QOTD-4] [control:daily-quote-delayed-pin-race]", async () => {
    const hlId = randomUUID();
    const noteId = randomUUID();
    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      async (tx) => {
        await tx
          .update(spaces)
          .set({
            settings: {
              digest: { enabled: false, timezone: "Asia/Dubai" },
            },
          })
          .where(eq(spaces.id, spaceA));
        await tx.insert(highlights).values({
          id: hlId,
          spaceId: spaceA,
          documentId: null,
          text: "Delayed Highlight pin across midnight.",
          provenance: "verified",
          contentHash: `qotd-delay-hl-${hlId}`,
        });
        await tx.insert(notes).values({
          id: noteId,
          spaceId: spaceA,
          title: "Next-Day Note Pin",
          slug: `delay-note-${noteId}`,
          bodyMarkdown: "Must survive delayed previous-day write.",
        });
      },
    );

    const hlLock = await spaceDb.client.reserve();
    let delayedHlPromise: Promise<
      Awaited<ReturnType<typeof pinTodayQuote>>
    > | null = null;
    try {
      await hlLock`begin`;
      await hlLock`select id from public.highlights where id = ${hlId} for update`;

      delayedHlPromise = pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "highlight", highlightId: hlId },
        new Date("2026-12-13T19:59:59.900Z"),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));

      const nextDayNote = await pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "note", noteId },
        new Date("2026-12-13T20:00:00.100Z"),
      );
      expect(nextDayNote.kind).toBe("ok");
      if (nextDayNote.kind === "ok") {
        expect(nextDayNote.value?.pinnedDate).toBe("2026-12-14");
        expect(nextDayNote.value?.subject).toEqual({ kind: "note", noteId });
      }
    } finally {
      await hlLock`rollback`.catch(() => undefined);
      hlLock.release();
    }

    const delayedHlResult = await delayedHlPromise;
    expect(delayedHlResult?.kind).toBe("ok");
    if (delayedHlResult?.kind === "ok") {
      expect(delayedHlResult.value?.pinnedDate).toBe("2026-12-14");
      expect(delayedHlResult.value?.subject).toEqual({ kind: "note", noteId });
    }

    const dec14Read = new Date("2026-12-13T20:00:00.200Z");
    const quoteAfterHlUnlock = await fetchTodayQuote(
      spaceDb,
      principalA,
      dec14Read,
    );
    expect(quoteAfterHlUnlock.quote?.pinnedDate).toBe("2026-12-14");
    expect(quoteAfterHlUnlock.quote?.subject).toEqual({ kind: "note", noteId });
    const summaryAfterHlUnlock = await fetchTodaySummary(
      spaceDb,
      principalA,
      dec14Read,
    );
    expect(summaryAfterHlUnlock.quoteOfTheDay?.pinnedDate).toBe("2026-12-14");
    expect(summaryAfterHlUnlock.quoteOfTheDay?.subject).toEqual({
      kind: "note",
      noteId,
    });

    const noteLock = await spaceDb.client.reserve();
    let delayedNotePromise: Promise<
      Awaited<ReturnType<typeof pinTodayQuote>>
    > | null = null;
    try {
      await noteLock`begin`;
      await noteLock`select id from public.notes where id = ${noteId} for update`;

      delayedNotePromise = pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "note", noteId },
        new Date("2026-12-14T19:59:59.900Z"),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));

      const dec15Hl = await pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "highlight", highlightId: hlId },
        new Date("2026-12-14T20:00:00.100Z"),
      );
      expect(dec15Hl.kind).toBe("ok");
      if (dec15Hl.kind === "ok") {
        expect(dec15Hl.value?.pinnedDate).toBe("2026-12-15");
      }
    } finally {
      await noteLock`rollback`.catch(() => undefined);
      noteLock.release();
    }

    const delayedNoteResult = await delayedNotePromise;
    expect(delayedNoteResult?.kind).toBe("ok");
    if (delayedNoteResult?.kind === "ok") {
      expect(delayedNoteResult.value?.pinnedDate).toBe("2026-12-15");
      expect(delayedNoteResult.value?.subject).toEqual({
        kind: "highlight",
        highlightId: hlId,
      });
    }

    const dec15Read = new Date("2026-12-14T20:00:00.200Z");
    const quoteAfterNoteUnlock = await fetchTodayQuote(
      spaceDb,
      principalA,
      dec15Read,
    );
    expect(quoteAfterNoteUnlock.quote?.pinnedDate).toBe("2026-12-15");
    expect(quoteAfterNoteUnlock.quote?.subject).toEqual({
      kind: "highlight",
      highlightId: hlId,
    });

    const sameDayLock = await spaceDb.client.reserve();
    let delayedSameDayPromise: Promise<
      Awaited<ReturnType<typeof pinTodayQuote>>
    > | null = null;
    try {
      await sameDayLock`begin`;
      await sameDayLock`select id from public.highlights where id = ${hlId} for update`;

      delayedSameDayPromise = pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "highlight", highlightId: hlId },
        new Date("2026-12-15T05:00:00.000Z"),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));

      const newerSameDayNote = await pinTodayQuote(
        spaceDb,
        principalA,
        { kind: "note", noteId },
        new Date("2026-12-15T05:00:01.000Z"),
      );
      expect(newerSameDayNote.kind).toBe("ok");
      if (newerSameDayNote.kind === "ok") {
        expect(newerSameDayNote.value?.subject).toEqual({
          kind: "note",
          noteId,
        });
      }
    } finally {
      await sameDayLock`rollback`.catch(() => undefined);
      sameDayLock.release();
    }

    const delayedSameDayResult = await delayedSameDayPromise;
    expect(delayedSameDayResult?.kind).toBe("ok");
    if (delayedSameDayResult?.kind === "ok") {
      expect(delayedSameDayResult.value?.subject).toEqual({
        kind: "note",
        noteId,
      });
    }
    const sameDayRead = await fetchTodayQuote(
      spaceDb,
      principalA,
      new Date("2026-12-15T05:00:02.000Z"),
    );
    expect(sameDayRead.quote?.subject).toEqual({ kind: "note", noteId });

    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      async (tx) => {
        await tx
          .update(spaces)
          .set({
            settings: {
              digest: { enabled: false, timezone: "America/Los_Angeles" },
            },
          })
          .where(eq(spaces.id, spaceA));
      },
    );
    const westwardPin = await pinTodayQuote(
      spaceDb,
      principalA,
      { kind: "note", noteId },
      new Date("2026-12-15T05:00:05.000Z"),
    );
    expect(westwardPin.kind).toBe("ok");
    if (westwardPin.kind === "ok") {
      expect(westwardPin.value?.pinnedDate).toBe("2026-12-14");
      expect(westwardPin.value?.subject).toEqual({ kind: "note", noteId });
    }
  });

  test("linearizes observedAt across concurrent Pin, Clear, quote reads, and Today summaries [criterion:QOTD-CONC-2] [control:daily-quote-observed-at-order]", async () => {
    const hlId = randomUUID();
    await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principalA),
      async (tx) => {
        await tx
          .update(spaces)
          .set({
            settings: {
              digest: { enabled: false, timezone: "UTC" },
            },
          })
          .where(eq(spaces.id, spaceA));
        await tx.insert(highlights).values({
          id: hlId,
          spaceId: spaceA,
          documentId: null,
          text: "Highlight for concurrent observedAt linearizability.",
          provenance: "verified",
          contentHash: `qotd-obs-hl-${hlId}`,
        });
      },
    );

    const now = new Date("2026-12-16T12:00:00.000Z");
    for (let round = 0; round < 15; round += 1) {
      await clearTodayQuote(spaceDb, principalA);
      const [pinRes, quoteRes, summaryRes] = await Promise.all([
        pinTodayQuote(
          spaceDb,
          principalA,
          { kind: "highlight", highlightId: hlId },
          now,
        ),
        fetchTodayQuote(spaceDb, principalA, now),
        fetchTodaySummary(spaceDb, principalA, now),
      ]);
      expect(pinRes.kind).toBe("ok");
      if (pinRes.kind !== "ok") {
        throw new Error("Expected pinTodayQuote to succeed");
      }
      expect(
        compareQuoteObservedAt(quoteRes.observedAt, pinRes.observedAt),
      ).toBe(quoteRes.quote === null ? -1 : 1);
      expect(
        compareQuoteObservedAt(summaryRes.quoteObservedAt, pinRes.observedAt),
      ).toBe(summaryRes.quoteOfTheDay === null ? -1 : 1);

      const [clearRes, quoteAfterClear, summaryAfterClear] = await Promise.all([
        clearTodayQuote(spaceDb, principalA),
        fetchTodayQuote(spaceDb, principalA, now),
        fetchTodaySummary(spaceDb, principalA, now),
      ]);
      expect(clearRes.cleared).toBe(true);
      expect(
        compareQuoteObservedAt(quoteAfterClear.observedAt, clearRes.observedAt),
      ).toBe(quoteAfterClear.quote === null ? 1 : -1);
      expect(
        compareQuoteObservedAt(
          summaryAfterClear.quoteObservedAt,
          clearRes.observedAt,
        ),
      ).toBe(summaryAfterClear.quoteOfTheDay === null ? 1 : -1);
    }
  });
});
