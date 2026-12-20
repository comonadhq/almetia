import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import {
  bootSpaceDb,
  captureEvents,
  captureUploads,
  chunks,
  documentMedia,
  documentMediaLinks,
  documentSnapshots,
  documents,
  highlights,
  knowledgeLinks,
  notes,
  projectItems,
  projects,
  recallCards,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { AiError, AiService, FakeAiLayer } from "@almetia/domain-ai";
import {
  FetchFailed,
  IngestionError,
  WebFetchService,
} from "@almetia/domain-ingestion";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { contentHashMaterial, prepareHighlight } from "@almetia/schemas";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import {
  executeCaptureReplay,
  executePurgeCompletedCapturePayloads,
} from "./captures";
import {
  executeCacheDocumentUrl,
  lockAgentCapture,
  sweepStalled,
} from "./documents";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_ID = "aaaa8101-1111-4111-8111-111111111111";

function makeFakeWebFetchLayer(
  behavior: "ok" | "fail",
): Layer.Layer<WebFetchService> {
  return Layer.succeed(WebFetchService, {
    fetchHtml: async (rawUrl: string) => {
      if (behavior === "fail") {
        throw new IngestionError({
          url: rawUrl,
          stage: "fetch",
          code: "network_error",
          message: "Simulated upstream fetch failure",
        });
      }
      return "<html><head><title>Replayed Essay</title></head><body><article><h1>Replayed Essay</h1><p>This essay cached cleanly during replay and contains enough words for clean extraction.</p></article></body></html>";
    },
  });
}

describe("apps/tasks capture replay, URL status sync, and 30-day purge", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_ID}, 'tasks-cap@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_ID))
      .limit(1);
    if (rows[0] === undefined) {
      throw new Error("Expected Space for tasks capture test user");
    }
    spaceId = rows[0].id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_ID}`;
    if (spaceId.length > 0) {
      await spaceDb.client`delete from private.document_media_purge_queue where space_id = ${spaceId}::uuid`;
    }
    await spaceDb.close();
  });

  test("executeCacheDocumentUrl transitions linked Capture Events to failed on extraction failure and completed on ready", async () => {
    const claimToken = randomUUID();
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "https://example.com/task-sync",
            canonicalUrl: "https://example.com/task-sync",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "pending",
          })
          .returning({ id: documents.id });
        if (doc === undefined) throw new Error("Failed to seed doc");
        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'web_clip', ${`sync-${Date.now()}`}, 'd1', ${JSON.stringify({ kind: "web_clip", url: "https://example.com/task-sync" })}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        await tx.execute(sql`
          select id from public.link_capture_event_result(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, ${doc.id}::uuid, false, false, 300)
        `);
        return { docId: doc.id, eventId };
      },
    );

    const failedFetch = await executeCacheDocumentUrl(
      { spaceId, documentId: seeded.docId },
      { spaceDb, webFetchLayer: makeFakeWebFetchLayer("fail") },
    );
    expect(failedFetch.status).toBe("failed");

    const afterFail = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(eq(captureEvents.id, seeded.eventId))
      .limit(1);
    expect(afterFail[0]?.state).toBe("failed");
    expect(afterFail[0]?.errorCode).toBe("network_error");

    const replayClaimToken = randomUUID();
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx.execute(sql`
          select id from public.claim_capture_retry(${spaceId}::uuid, ${seeded.eventId}::uuid, ${replayClaimToken}::uuid, 5, 300)
        `);
      },
    );

    const replayed = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.eventId,
        claimToken: replayClaimToken,
      },
      { spaceDb, webFetchLayer: makeFakeWebFetchLayer("ok") },
    );
    expect(replayed.outcome).toBe("completed");

    const afterReplay = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(eq(captureEvents.id, seeded.eventId))
      .limit(1);
    expect(afterReplay[0]?.state).toBe("completed");
    expect(afterReplay[0]?.completedAt).not.toBeNull();
    expect(afterReplay[0]?.resultDocumentId).toBe(seeded.docId);
  });

  test("executeCaptureReplay fences out discarded captures and replays note captures", async () => {
    const discardedClaim = randomUUID();
    const noteClaim = randomUUID();
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const dRes = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'note', ${`disc-${Date.now()}`}, 'd2', ${JSON.stringify({ title: "Discarded Note", slug: "discarded-note", bodyMarkdown: "skip" })}::jsonb)
          returning id::text as id
        `);
        const discardedId = String(Array.from(dRes)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${discardedId}::uuid, ${discardedClaim}::uuid, 300)
        `);
        await tx.execute(sql`
          select id from public.discard_capture_event(${spaceId}::uuid, ${discardedId}::uuid)
        `);

        const nRes = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'note', ${`note-${Date.now()}`}, 'd3', ${JSON.stringify({ title: "Replayed Note", slug: "replayed-note", bodyMarkdown: "Recovered body" })}::jsonb)
          returning id::text as id
        `);
        const noteEventId = String(Array.from(nRes)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${noteEventId}::uuid, ${noteClaim}::uuid, 300)
        `);
        return { discardedId, noteEventId };
      },
    );

    const fenced = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.discardedId,
        claimToken: discardedClaim,
      },
      { spaceDb },
    );
    expect(fenced.outcome).toBe("fenced_out");

    const noteReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.noteEventId,
        claimToken: noteClaim,
      },
      { spaceDb },
    );
    expect(noteReplay.outcome).toBe("completed");
    if (noteReplay.outcome === "completed") {
      expect(noteReplay.resultNoteId).toBeTruthy();
    }
    const storedNotes = await spaceDb.db
      .select({ slug: notes.slug })
      .from(notes)
      .where(eq(notes.spaceId, spaceId));
    expect(storedNotes.some((n) => n.slug === "replayed-note")).toBe(true);
    expect(storedNotes.some((n) => n.slug === "discarded-note")).toBe(false);
  });

  test("[control:captures-purge-30d] executePurgeCompletedCapturePayloads clears only completed captures older than 30 days", async () => {
    const oldClaim = randomUUID();
    const recentClaim = randomUUID();
    const failedClaim = randomUUID();

    const ids = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const makeRow = async (
          key: string,
          payload: Record<string, unknown>,
        ) => {
          const res = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
            values (${spaceId}::uuid, 'note', ${key}, 'dp', ${JSON.stringify(payload)}::jsonb)
            returning id::text as id
          `);
          return String(Array.from(res)[0]?.id ?? "");
        };

        const oldCompletedId = await makeRow(`old-${Date.now()}`, {
          kind: "note",
          slug: "old-one",
        });
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${oldCompletedId}::uuid, ${oldClaim}::uuid, 300)
        `);
        await tx.execute(sql`
          select id from public.complete_capture_event(${spaceId}::uuid, ${oldCompletedId}::uuid, ${oldClaim}::uuid, null, null, null, false, false)
        `);

        const recentCompletedId = await makeRow(`recent-${Date.now()}`, {
          kind: "note",
          slug: "recent-one",
        });
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${recentCompletedId}::uuid, ${recentClaim}::uuid, 300)
        `);
        await tx.execute(sql`
          select id from public.complete_capture_event(${spaceId}::uuid, ${recentCompletedId}::uuid, ${recentClaim}::uuid, null, null, null, false, false)
        `);

        const oldFailedId = await makeRow(`failed-${Date.now()}`, {
          kind: "note",
          slug: "failed-one",
        });
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${oldFailedId}::uuid, ${failedClaim}::uuid, 300)
        `);
        await tx.execute(sql`
          select id from public.fail_capture_event(${spaceId}::uuid, ${oldFailedId}::uuid, ${failedClaim}::uuid, 'err', 'still failed', false, false)
        `);
        return { oldCompletedId, recentCompletedId, oldFailedId };
      },
    );

    await spaceDb.client`
      update public.capture_events
         set completed_at = now() - interval '31 days'
       where id = ${ids.oldCompletedId}::uuid
    `;
    await spaceDb.client`
      update public.capture_events
         set updated_at = now() - interval '45 days', created_at = now() - interval '45 days'
       where id = ${ids.oldFailedId}::uuid
    `;

    const purged = await executePurgeCompletedCapturePayloads(spaceDb, 30);
    expect(purged.purgedCount).toBeGreaterThanOrEqual(1);

    const [oldCompleted] = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(eq(captureEvents.id, ids.oldCompletedId));
    const [recentCompleted] = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(eq(captureEvents.id, ids.recentCompletedId));
    const [oldFailed] = await spaceDb.db
      .select()
      .from(captureEvents)
      .where(eq(captureEvents.id, ids.oldFailedId));

    expect(oldCompleted?.payload).toBeNull();
    expect(oldCompleted?.payloadPurgedAt).not.toBeNull();
    expect(recentCompleted?.payload).not.toBeNull();
    expect(recentCompleted?.payloadPurgedAt).toBeNull();
    expect(oldFailed?.payload).not.toBeNull();
    expect(oldFailed?.payloadPurgedAt).toBeNull();
  });

  test("rolls back Note writes when a Capture Event is discarded before replay commits", async () => {
    const claimToken = randomUUID();
    const slug = `fenced-rollback-${Date.now()}`;
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [existingNote] = await tx
          .insert(notes)
          .values({
            spaceId,
            title: "Original Safe Title",
            slug,
            bodyMarkdown: "Original safe body",
          })
          .returning({ id: notes.id });
        if (existingNote === undefined) throw new Error("Failed to seed note");
        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'note', ${`fence-race-${Date.now()}`}, 'dfence', ${JSON.stringify({ title: "Stale Discarded Title", slug, bodyMarkdown: "OVERWRITTEN BY DISCARDED REPLAY" })}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        return { noteId: existingNote.id, eventId };
      },
    );

    const holdStarted = Promise.withResolvers<void>();
    const releaseHold = Promise.withResolvers<void>();
    const lockerPromise = spaceDb.client.begin(async (txSql) => {
      await txSql`select id from public.notes where id = ${seeded.noteId}::uuid for update`;
      holdStarted.resolve();
      await releaseHold.promise;
    });

    await holdStarted.promise;

    const replayPromise = executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken },
      { spaceDb },
    );

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const blocked = await spaceDb.client<{ readonly count: string }[]>`
        select count(*)::text as count
        from pg_locks l
        where l.locktype = 'transactionid' and not l.granted
      `;
      if (Number(blocked[0]?.count ?? "0") > 0) break;
      await Bun.sleep(15);
    }

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx.execute(sql`
          select id from public.discard_capture_event(${spaceId}::uuid, ${seeded.eventId}::uuid)
        `);
      },
    );

    releaseHold.resolve();
    await lockerPromise;
    const replayResult = await replayPromise;

    expect(replayResult.outcome).toBe("fenced_out");

    const [afterNote] = await spaceDb.db
      .select({
        title: notes.title,
        bodyMarkdown: notes.bodyMarkdown,
      })
      .from(notes)
      .where(eq(notes.id, seeded.noteId))
      .limit(1);
    expect(afterNote?.title).toBe("Original Safe Title");
    expect(afterNote?.bodyMarkdown).toBe("Original safe body");
  });

  test("attaches replayed Kindle highlights to an existing book matched by ASIN instead of skipping", async () => {
    const claimToken = randomUUID();
    const asin = "B08MATCH99";
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [existingBook] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "book",
            title: "Existing Kindle Book",
            author: "Seneca",
            canonicalUrl: null,
            asin,
            externalId: `kindle:${asin}`,
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (existingBook === undefined) throw new Error("Failed to seed book");

        const annotationsHtml = `
          <div id="kp-notebook-annotations">
            <div class="a-row a-spacing-base">
              <span id="annotationHighlightHeader">Yellow highlight | Location: 412</span>
              <span id="highlight">Replay must attach to the existing ASIN book instead of skipping.</span>
            </div>
          </div>
        `;
        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'kindle_cloud', ${`kindle-match-${Date.now()}`}, 'dkindle', ${JSON.stringify({ asin, title: "Existing Kindle Book", author: "Seneca", annotationsHtml })}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        return { bookId: existingBook.id, eventId };
      },
    );

    const replayed = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken },
      { spaceDb },
    );
    expect(replayed.outcome).toBe("completed");
    if (replayed.outcome === "completed") {
      expect(replayed.resultDocumentId).toBe(seeded.bookId);
    }

    const attached = await spaceDb.db
      .select({ text: highlights.text })
      .from(highlights)
      .where(eq(highlights.documentId, seeded.bookId));
    expect(
      attached.some((row) =>
        row.text.includes("Replay must attach to the existing ASIN book"),
      ),
    ).toBe(true);
  });

  test("rebuilds the Note search chunks row when replaying created and updated Note captures", async () => {
    const createClaim = randomUUID();
    const updateClaim = randomUUID();
    const slug = `indexed-note-${Date.now()}`;

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const res1 = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'note', ${`note-idx-1-${Date.now()}`}, 'didx1', ${JSON.stringify({ title: "Indexed Title v1", slug, bodyMarkdown: "Searchable body v1" })}::jsonb)
          returning id::text as id
        `);
        const createEventId = String(Array.from(res1)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${createEventId}::uuid, ${createClaim}::uuid, 300)
        `);

        const res2 = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'note', ${`note-idx-2-${Date.now()}`}, 'didx2', ${JSON.stringify({ title: "Indexed Title v2", slug, bodyMarkdown: "Refreshed searchable body v2" })}::jsonb)
          returning id::text as id
        `);
        const updateEventId = String(Array.from(res2)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${updateEventId}::uuid, ${updateClaim}::uuid, 300)
        `);
        return { createEventId, updateEventId };
      },
    );

    const first = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.createEventId,
        claimToken: createClaim,
      },
      { spaceDb },
    );
    expect(first.outcome).toBe("completed");
    if (first.outcome !== "completed" || !first.resultNoteId) {
      throw new Error("Expected note replay to return resultNoteId");
    }

    const chunksAfterCreate = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(eq(chunks.noteId, first.resultNoteId));
    expect(chunksAfterCreate.map((c) => c.content)).toEqual([
      "Indexed Title v1\n\nSearchable body v1",
    ]);

    const second = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.updateEventId,
        claimToken: updateClaim,
      },
      { spaceDb },
    );
    expect(second.outcome).toBe("completed");

    const chunksAfterUpdate = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(eq(chunks.noteId, first.resultNoteId));
    expect(chunksAfterUpdate.map((c) => c.content)).toEqual([
      "Indexed Title v2\n\nRefreshed searchable body v2",
    ]);
  });

  test("rejects Highlight capture replay with invalid_anchor when anchor snapshot belongs to another Document", async () => {
    const claimToken = randomUUID();
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [docA] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Anchor Target Doc A",
            canonicalUrl: `https://example.com/anchor-a-${Date.now()}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        const [docB] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Anchor Owner Doc B",
            canonicalUrl: `https://example.com/anchor-b-${Date.now()}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (docA === undefined || docB === undefined) {
          throw new Error("Failed to seed anchor docs");
        }
        const [snapB] = await tx
          .insert(documentSnapshots)
          .values({
            spaceId,
            documentId: docB.id,
            markdownContent: "Doc B body text",
            sanitizedHtml: "<p>Doc B body text</p>",
            extractedWith: "defuddle",
            contentHash: `snap-b-${Date.now()}`,
          })
          .returning({ id: documentSnapshots.id });
        if (snapB === undefined) throw new Error("Failed to seed snapshot B");

        const payload = {
          documentId: docA.id,
          text: "Cross doc anchor",
          anchor: {
            snapshotId: snapB.id,
            exact: "Cross doc anchor",
            prefix: "",
            suffix: "",
            startOffset: 0,
            endOffset: 16,
          },
        };
        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'highlight', ${`hl-bad-anchor-${Date.now()}`}, 'danchor', ${JSON.stringify(payload)}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        return { docAId: docA.id, eventId };
      },
    );

    const replayed = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken },
      { spaceDb },
    );
    expect(replayed.outcome).toBe("failed");
    if (replayed.outcome === "failed") {
      expect(replayed.errorCode).toBe("invalid_anchor");
    }

    const insertedHighlights = await spaceDb.db
      .select({ id: highlights.id })
      .from(highlights)
      .where(eq(highlights.documentId, seeded.docAId));
    expect(insertedHighlights).toHaveLength(0);

    const [eventAfter] = await spaceDb.db
      .select({
        state: captureEvents.state,
        errorCode: captureEvents.errorCode,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, seeded.eventId))
      .limit(1);
    expect(eventAfter?.state).toBe("failed");
    expect(eventAfter?.errorCode).toBe("invalid_anchor");
  });

  test("preserves target_conflict on conflicting Standalone Highlight replay while deduplicating exact matches", async () => {
    const conflictClaim = randomUUID();
    const dupClaim = randomUUID();
    const sharedText = `Standalone conflict replay passage ${Date.now()}.`;

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const hash = createHash("sha256")
          .update(
            contentHashMaterial({ kind: "standalone" }, sharedText),
            "utf8",
          )
          .digest("hex");
        const [existing] = await tx
          .insert(highlights)
          .values({
            spaceId,
            documentId: null,
            text: sharedText,
            note: "Original reflection",
            color: null,
            provenance: "verified",
            attributedTo: "Seneca",
            attributedWork: "Letters",
            attributedUrl: null,
            attributedLocator: null,
            contentHash: hash,
          })
          .returning({ id: highlights.id });
        if (existing === undefined) {
          throw new Error("Failed to seed standalone highlight");
        }

        const conflictPayload = {
          text: sharedText,
          note: "Different conflicting reflection",
          provenance: "verified",
          attributedTo: "Epictetus",
          attributedWork: "Enchiridion",
        };
        const res1 = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'standalone_highlight', ${`sh-conflict-${Date.now()}`}, 'dsh1', ${JSON.stringify(conflictPayload)}::jsonb)
          returning id::text as id
        `);
        const conflictEventId = String(Array.from(res1)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${conflictEventId}::uuid, ${conflictClaim}::uuid, 300)
        `);

        const dupPayload = {
          text: sharedText,
          note: "Original reflection",
          provenance: "verified",
          attributedTo: "Seneca",
          attributedWork: "Letters",
        };
        const res2 = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'standalone_highlight', ${`sh-dup-${Date.now()}`}, 'dsh2', ${JSON.stringify(dupPayload)}::jsonb)
          returning id::text as id
        `);
        const dupEventId = String(Array.from(res2)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${dupEventId}::uuid, ${dupClaim}::uuid, 300)
        `);
        return { existingId: existing.id, conflictEventId, dupEventId };
      },
    );

    const conflictResult = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.conflictEventId,
        claimToken: conflictClaim,
      },
      { spaceDb },
    );
    expect(conflictResult.outcome).toBe("failed");
    if (conflictResult.outcome === "failed") {
      expect(conflictResult.errorCode).toBe("target_conflict");
    }

    const [conflictRow] = await spaceDb.db
      .select({
        state: captureEvents.state,
        errorCode: captureEvents.errorCode,
        resultHighlightId: captureEvents.resultHighlightId,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, seeded.conflictEventId))
      .limit(1);
    expect(conflictRow?.state).toBe("failed");
    expect(conflictRow?.errorCode).toBe("target_conflict");
    expect(conflictRow?.resultHighlightId).toBeNull();

    const dupResult = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.dupEventId,
        claimToken: dupClaim,
      },
      { spaceDb },
    );
    expect(dupResult.outcome).toBe("completed");
    if (dupResult.outcome === "completed") {
      expect(dupResult.resultHighlightId).toBe(seeded.existingId);
    }
  });

  test("keeps Effect orchestration out of apps/tasks/src/trigger/captures.ts (ADR 0002)", () => {
    const source = readFileSync(
      resolve(import.meta.dir, "captures.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["']effect(?:\/|["'])/);
  });

  test("persists requested knowledgeLinks when replaying a Note capture", async () => {
    const claimToken = randomUUID();
    const slug = `linked-note-${Date.now()}`;

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [targetDoc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Linked Reference Doc",
            canonicalUrl: `https://example.com/linked-note-target-${Date.now()}`,
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (targetDoc === undefined) throw new Error("Failed to seed doc");
        const notePayload = {
          title: "Synthesis Note With Link",
          slug,
          bodyMarkdown: "Connects to the reference document.",
          links: [
            {
              toType: "document",
              toId: targetDoc.id,
              relation: "supports",
            },
          ],
        };
        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'note', ${`note-links-${Date.now()}`}, 'dlinks', ${JSON.stringify(notePayload)}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        return { targetDocId: targetDoc.id, eventId };
      },
    );

    const replayed = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken },
      { spaceDb },
    );
    expect(replayed.outcome).toBe("completed");
    if (replayed.outcome !== "completed" || !replayed.resultNoteId) {
      throw new Error("Expected note replay to complete with resultNoteId");
    }

    const storedLinks = await spaceDb.db
      .select({
        toType: knowledgeLinks.toType,
        toId: knowledgeLinks.toId,
        relation: knowledgeLinks.relation,
      })
      .from(knowledgeLinks)
      .where(eq(knowledgeLinks.fromId, replayed.resultNoteId));
    expect(storedLinks).toEqual([
      {
        toType: "document",
        toId: seeded.targetDocId,
        relation: "supports",
      },
    ]);
  });

  test("preserves literal script and img text via sanitizePlainTextSnapshot during text-only newsletter replay", async () => {
    const claimToken = randomUUID();
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const payload = {
          from: "Plain Author <plain@example.com>",
          to: "abc1234567@inbox.almetia.com",
          subject: "Plain Text Newsletter Replay",
          text: "Use <script>example</script> and <img> literally.",
          html: null,
          messageId: `<plain-replay-${Date.now()}@example.com>`,
        };
        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'newsletter', ${`nl-plain-${Date.now()}`}, 'dnlplain', ${JSON.stringify(payload)}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        return { eventId };
      },
    );

    const replayed = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken },
      { spaceDb },
    );
    expect(replayed.outcome).toBe("completed");
    if (replayed.outcome !== "completed" || !replayed.resultDocumentId) {
      throw new Error("Expected newsletter replay to complete with doc ID");
    }

    const [snap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, replayed.resultDocumentId))
      .limit(1);
    expect(snap?.markdownContent).toContain("\\<script>example\\</script>");
    expect(snap?.markdownContent).toContain("\\<img>");
    expect(snap?.sanitizedHtml).toContain(
      "&lt;script&gt;example&lt;/script&gt;",
    );
    expect(snap?.sanitizedHtml).not.toContain("<img");
  });

  test("creates search chunks for replayed Document Highlights, Standalone Highlights, and import batches", async () => {
    const hlClaim = randomUUID();
    const shClaim = randomUUID();
    const impClaim = randomUUID();
    const uniq = Date.now();

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Indexed Highlight Parent",
            canonicalUrl: `https://example.com/hl-idx-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (doc === undefined) throw new Error("Failed to seed doc");

        const hlRes = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'highlight', ${`hl-chunk-${uniq}`}, 'dhlc', ${JSON.stringify({ documentId: doc.id, text: `Replayed doc highlight ${uniq}`, note: "Doc hl note" })}::jsonb)
          returning id::text as id
        `);
        const hlEventId = String(Array.from(hlRes)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${hlEventId}::uuid, ${hlClaim}::uuid, 300)
        `);

        const shRes = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'standalone_highlight', ${`sh-chunk-${uniq}`}, 'dshc', ${JSON.stringify({ text: `Replayed standalone highlight ${uniq}`, note: "Standalone note", provenance: "verified", attributedTo: "Seneca" })}::jsonb)
          returning id::text as id
        `);
        const shEventId = String(Array.from(shRes)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${shEventId}::uuid, ${shClaim}::uuid, 300)
        `);

        const impPayload = {
          from: "Essayist <essay@example.com>",
          to: "abc1234567@inbox.almetia.com",
          subject: `Indexed Newsletter ${uniq}`,
          text: `Searchable newsletter chunk body ${uniq}.`,
          html: null,
          messageId: `<idx-nl-${uniq}@example.com>`,
        };
        const impRes = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'newsletter', ${`imp-chunk-${uniq}`}, 'dimpc', ${JSON.stringify(impPayload)}::jsonb)
          returning id::text as id
        `);
        const impEventId = String(Array.from(impRes)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${impEventId}::uuid, ${impClaim}::uuid, 300)
        `);

        return { hlEventId, shEventId, impEventId };
      },
    );

    const hlReplay = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.hlEventId, claimToken: hlClaim },
      { spaceDb },
    );
    expect(hlReplay.outcome).toBe("completed");
    if (hlReplay.outcome !== "completed" || !hlReplay.resultHighlightId) {
      throw new Error("Expected highlight replay resultHighlightId");
    }
    const hlChunks = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(eq(chunks.highlightId, hlReplay.resultHighlightId));
    expect(hlChunks.map((c) => c.content)).toEqual([
      `Replayed doc highlight ${uniq}\n\nNote: Doc hl note`,
    ]);

    const shReplay = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.shEventId, claimToken: shClaim },
      { spaceDb },
    );
    expect(shReplay.outcome).toBe("completed");
    if (shReplay.outcome !== "completed" || !shReplay.resultHighlightId) {
      throw new Error("Expected standalone replay resultHighlightId");
    }
    const shChunks = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(eq(chunks.highlightId, shReplay.resultHighlightId));
    expect(shChunks.map((c) => c.content)).toEqual([
      `Replayed standalone highlight ${uniq}\n\nNote: Standalone note`,
    ]);

    const impReplay = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.impEventId, claimToken: impClaim },
      { spaceDb },
    );
    expect(impReplay.outcome).toBe("completed");
    if (impReplay.outcome !== "completed" || !impReplay.resultDocumentId) {
      throw new Error("Expected newsletter replay resultDocumentId");
    }
    const impChunks = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(eq(chunks.documentId, impReplay.resultDocumentId));
    expect(impChunks.length).toBeGreaterThanOrEqual(1);
    expect(impChunks[0]?.content).toContain(
      `Searchable newsletter chunk body ${uniq}.`,
    );
  });

  test("starts replayed Evergreen Document, unread Document, and Kindle Highlights unenrolled with zero auto-created Recall Cards", async () => {
    const egClaim = randomUUID();
    const noneClaim = randomUUID();
    const kindleClaim = randomUUID();
    const uniq = Date.now();
    const asin = `B08RC${String(uniq).slice(-5)}`;

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [egDoc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Evergreen Recall Doc",
            canonicalUrl: `https://example.com/eg-recall-${uniq}`,
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        const [noneDoc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Unread Inbox Doc",
            canonicalUrl: `https://example.com/none-recall-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (egDoc === undefined || noneDoc === undefined) {
          throw new Error("Failed to seed recall docs");
        }

        const egRes = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'highlight', ${`eg-rc-${uniq}`}, 'degrc', ${JSON.stringify({ documentId: egDoc.id, text: `Evergreen replayed passage ${uniq}`, note: "Remember this" })}::jsonb)
          returning id::text as id
        `);
        const egEventId = String(Array.from(egRes)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${egEventId}::uuid, ${egClaim}::uuid, 300)
        `);

        const noneRes = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'highlight', ${`none-rc-${uniq}`}, 'dnonerc', ${JSON.stringify({ documentId: noneDoc.id, text: `Unread replayed passage ${uniq}` })}::jsonb)
          returning id::text as id
        `);
        const noneEventId = String(Array.from(noneRes)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${noneEventId}::uuid, ${noneClaim}::uuid, 300)
        `);

        const annotationsHtml = `
          <div id="kp-notebook-annotations">
            <div class="a-row a-spacing-base">
              <span id="annotationHighlightHeader">Yellow highlight | Location: 108</span>
              <span id="highlight">Kindle evergreen recall highlight ${uniq}.</span>
            </div>
          </div>
        `;
        const kindleRes = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'kindle_cloud', ${`k-rc-${uniq}`}, 'dkrc', ${JSON.stringify({ asin, title: "Kindle Recall Book", author: "Seneca", annotationsHtml })}::jsonb)
          returning id::text as id
        `);
        const kindleEventId = String(Array.from(kindleRes)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${kindleEventId}::uuid, ${kindleClaim}::uuid, 300)
        `);

        return { egEventId, noneEventId, kindleEventId };
      },
    );

    const egReplay = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.egEventId, claimToken: egClaim },
      { spaceDb },
    );
    expect(egReplay.outcome).toBe("completed");
    if (egReplay.outcome !== "completed" || !egReplay.resultHighlightId) {
      throw new Error("Expected evergreen highlight replay id");
    }
    const egCards = await spaceDb.db
      .select({ id: recallCards.id })
      .from(recallCards)
      .where(eq(recallCards.highlightId, egReplay.resultHighlightId));
    expect(egCards).toHaveLength(0);

    const noneReplay = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.noneEventId, claimToken: noneClaim },
      { spaceDb },
    );
    expect(noneReplay.outcome).toBe("completed");
    if (noneReplay.outcome !== "completed" || !noneReplay.resultHighlightId) {
      throw new Error("Expected unread highlight replay id");
    }
    const noneCards = await spaceDb.db
      .select({ id: recallCards.id })
      .from(recallCards)
      .where(eq(recallCards.highlightId, noneReplay.resultHighlightId));
    expect(noneCards).toHaveLength(0);

    const kindleReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.kindleEventId,
        claimToken: kindleClaim,
      },
      { spaceDb },
    );
    expect(kindleReplay.outcome).toBe("completed");
    if (
      kindleReplay.outcome !== "completed" ||
      !kindleReplay.resultDocumentId
    ) {
      throw new Error("Expected kindle replay document id");
    }
    const kindleHighlights = await spaceDb.db
      .select({ id: highlights.id })
      .from(highlights)
      .where(eq(highlights.documentId, kindleReplay.resultDocumentId));
    expect(kindleHighlights).toHaveLength(1);
    const kindleHighlightId = kindleHighlights[0]?.id ?? "";
    const kindleCards = await spaceDb.db
      .select({ id: recallCards.id })
      .from(recallCards)
      .where(eq(recallCards.highlightId, kindleHighlightId));
    expect(kindleCards).toHaveLength(0);
  });

  test("keeps URL Capture Event processing when another fetch worker already holds the Document fetch lease", async () => {
    const claimToken = randomUUID();
    const uniq = Date.now();
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Active Fetch Lease Doc",
            canonicalUrl: `https://example.com/active-lease-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "fetching",
          })
          .returning({ id: documents.id });
        if (doc === undefined) throw new Error("Failed to seed leased doc");

        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'web_clip', ${`lease-clip-${uniq}`}, 'dlease', ${JSON.stringify({ url: `https://example.com/active-lease-${uniq}` })}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        await tx.execute(sql`
          select id from public.link_capture_event_result(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, ${doc.id}::uuid, false, false, 300)
        `);
        return { docId: doc.id, eventId };
      },
    );

    const replayed = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken },
      { spaceDb, webFetchLayer: makeFakeWebFetchLayer("ok") },
    );
    expect(replayed.outcome).toBe("processing");

    const [afterRow] = await spaceDb.db
      .select({
        state: captureEvents.state,
        claimToken: captureEvents.claimToken,
        errorCode: captureEvents.errorCode,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, seeded.eventId))
      .limit(1);
    expect(afterRow?.state).toBe("processing");
    expect(afterRow?.claimToken).toBe(claimToken);
    expect(afterRow?.errorCode).toBeNull();
  });

  test("marks highlight-only import replay Documents as ready instead of pending", async () => {
    const claimToken = randomUUID();
    const uniq = Date.now();
    const asin = `B08RDY${String(uniq).slice(-4)}`;
    const annotationsHtml = `
      <div id="kp-notebook-annotations">
        <div class="a-row a-spacing-base">
          <span id="annotationHighlightHeader">Yellow highlight | Location: 42</span>
          <span id="highlight">Highlight-only book replay stays ready ${uniq}.</span>
        </div>
      </div>
    `;

    const eventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const res = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'kindle_cloud', ${`k-rdy-${uniq}`}, 'dkrdy', ${JSON.stringify({ asin, title: "Highlight-Only Replay Book", author: "Epictetus", annotationsHtml })}::jsonb)
          returning id::text as id
        `);
        const id = String(Array.from(res)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claimToken}::uuid, 300)
        `);
        return id;
      },
    );

    const replayed = await executeCaptureReplay(
      { spaceId, captureEventId: eventId, claimToken },
      { spaceDb },
    );
    expect(replayed.outcome).toBe("completed");
    if (replayed.outcome !== "completed" || !replayed.resultDocumentId) {
      throw new Error("Expected highlight-only import replay Document id");
    }

    const [createdDoc] = await spaceDb.db
      .select({ fetchStatus: documents.fetchStatus })
      .from(documents)
      .where(eq(documents.id, replayed.resultDocumentId))
      .limit(1);
    expect(createdDoc?.fetchStatus).toBe("ready");
  });

  test("locks matched Documents FOR SHARE before replaying imported Highlights so soft-deleted Documents receive no Highlights", async () => {
    const claimToken = randomUUID();
    const uniq = Date.now();
    const asin = `B08DEL${String(uniq).slice(-4)}`;
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [existingBook] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "book",
            title: "Book Deleted Mid-Replay",
            author: "Marcus Aurelius",
            canonicalUrl: null,
            asin,
            externalId: `kindle:${asin}`,
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (existingBook === undefined) {
          throw new Error("Failed to seed book for delete race");
        }

        const annotationsHtml = `
          <div id="kp-notebook-annotations">
            <div class="a-row a-spacing-base">
              <span id="annotationHighlightHeader">Yellow highlight | Location: 99</span>
              <span id="highlight">Highlight must not attach to a soft-deleted book ${uniq}.</span>
            </div>
          </div>
        `;
        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'kindle_cloud', ${`k-del-race-${uniq}`}, 'dkdel', ${JSON.stringify({ asin, title: "Book Deleted Mid-Replay", author: "Marcus Aurelius", annotationsHtml })}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        return { bookId: existingBook.id, eventId };
      },
    );

    const holdStarted = Promise.withResolvers<void>();
    const releaseDelete = Promise.withResolvers<void>();
    const deleterPromise = spaceDb.client.begin(async (txSql) => {
      await txSql`select id from public.documents where id = ${seeded.bookId}::uuid for update`;
      holdStarted.resolve();
      await releaseDelete.promise;
      await txSql`update public.documents set deleted_at = now() where id = ${seeded.bookId}::uuid`;
    });

    await holdStarted.promise;

    const replayPromise = executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken },
      { spaceDb },
    );

    let sawBlockedWaiter = false;
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const blocked = await spaceDb.client<{ readonly count: string }[]>`
          select count(*)::text as count
          from pg_locks l
          where l.locktype = 'transactionid' and not l.granted
        `;
        if (Number(blocked[0]?.count ?? "0") > 0) {
          sawBlockedWaiter = true;
          break;
        }
        await Bun.sleep(15);
      }
    } finally {
      releaseDelete.resolve();
    }

    await deleterPromise;
    await replayPromise;

    expect(sawBlockedWaiter).toBe(true);
    const attached = await spaceDb.db
      .select({ id: highlights.id })
      .from(highlights)
      .where(eq(highlights.documentId, seeded.bookId));
    expect(attached).toHaveLength(0);
  });

  test("transitions linked processing Capture Events to failed when sweepStalled recovers a stalled Document", async () => {
    const claimToken = randomUUID();
    const uniq = Date.now();
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Stalled Worker Crash Doc",
            canonicalUrl: `https://example.com/stalled-capture-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "fetching",
          })
          .returning({ id: documents.id });
        if (doc === undefined) {
          throw new Error("Failed to seed stalled Document");
        }

        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'web_clip', ${`stalled-clip-${uniq}`}, 'dstall', ${JSON.stringify({ url: `https://example.com/stalled-capture-${uniq}` })}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        await tx.execute(sql`
          select id from public.link_capture_event_result(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, ${doc.id}::uuid, false, false, 300)
        `);
        return { docId: doc.id, eventId };
      },
    );

    const swept = await sweepStalled(spaceDb, {
      spaceId,
      now: new Date(Date.now() + 20 * 60 * 1000),
    });
    expect(swept.stalledDocumentIds).toContain(seeded.docId);

    const [captureAfter] = await spaceDb.db
      .select({
        state: captureEvents.state,
        errorCode: captureEvents.errorCode,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, seeded.eventId))
      .limit(1);
    expect(captureAfter?.state).toBe("failed");
    expect(captureAfter?.errorCode).toBe("stalled");
  });

  test("matches legacy non-normalized canonicalUrl Documents in both web_clip and import capture replay", async () => {
    const webClaim = randomUUID();
    const importClaim = randomUUID();
    const uniq = Date.now();
    const legacyUrl = `https://example.com/legacy-replay-${uniq}/?utm_source=digest&utm_medium=email`;
    const cleanUrl = `https://example.com/legacy-replay-${uniq}`;

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [legacyDoc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Legacy Stored URL Doc",
            canonicalUrl: legacyUrl,
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "failed",
            fetchError: "network_error",
          })
          .returning({ id: documents.id });
        if (legacyDoc === undefined) {
          throw new Error("Failed to seed legacy URL Document");
        }

        const webInserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'web_clip', ${`legacy-web-${uniq}`}, 'dlegw', ${JSON.stringify({ url: cleanUrl })}::jsonb)
          returning id::text as id
        `);
        const webEventId = String(Array.from(webInserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${webEventId}::uuid, ${webClaim}::uuid, 300)
        `);

        const readwisePayload = {
          format: "v2_json",
          payload: [
            {
              user_book_id: uniq,
              title: "Legacy Stored URL Doc",
              author: "Ada",
              category: "articles",
              source_url: `${cleanUrl}/`,
              highlights: [
                {
                  id: uniq + 1,
                  text: `Legacy URL import highlight ${uniq}`,
                  note: "",
                  location: 10,
                },
              ],
            },
          ],
        };
        const importInserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'readwise', ${`legacy-rw-${uniq}`}, 'dlegr', ${JSON.stringify(readwisePayload)}::jsonb)
          returning id::text as id
        `);
        const importEventId = String(Array.from(importInserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${importEventId}::uuid, ${importClaim}::uuid, 300)
        `);

        return { docId: legacyDoc.id, webEventId, importEventId };
      },
    );

    const webReplayed = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.webEventId, claimToken: webClaim },
      { spaceDb, webFetchLayer: makeFakeWebFetchLayer("ok") },
    );
    expect(webReplayed.outcome).toBe("completed");
    if (webReplayed.outcome === "completed") {
      expect(webReplayed.resultDocumentId).toBe(seeded.docId);
    }

    const importReplayed = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.importEventId,
        claimToken: importClaim,
      },
      { spaceDb },
    );
    expect(importReplayed.outcome).toBe("completed");
    if (importReplayed.outcome === "completed") {
      expect(importReplayed.resultDocumentId).toBe(seeded.docId);
    }

    const attached = await spaceDb.db
      .select({ text: highlights.text })
      .from(highlights)
      .where(eq(highlights.documentId, seeded.docId));
    expect(
      attached.some((row) =>
        row.text.includes(`Legacy URL import highlight ${uniq}`),
      ),
    ).toBe(true);
  });

  test("strips top-level capture envelope kind before strict Apple Books, Kobo, and Newsletter replay validation", async () => {
    const uniq = Date.now();
    const cases: {
      readonly provider: "apple_books" | "kobo" | "newsletter";
      readonly claimToken: string;
      readonly payload: Record<string, unknown>;
    }[] = [
      {
        provider: "apple_books",
        claimToken: randomUUID(),
        payload: {
          kind: "apple_books",
          annotations: [
            {
              assetId: `ab-${uniq}`,
              title: `Apple Books Replay ${uniq}`,
              author: "Ada",
              selectedText: `Apple Books highlight ${uniq}`,
              note: "Margin thought",
              chapter: "Ch 1",
              location: "loc-1",
            },
          ],
        },
      },
      {
        provider: "kobo",
        claimToken: randomUUID(),
        payload: {
          kind: "kobo",
          bookmarks: [
            {
              volumeId: `kobo-${uniq}`,
              title: `Kobo Replay ${uniq}`,
              author: "Grace",
              text: `Kobo highlight ${uniq}`,
              annotation: "Bookmark note",
              location: "loc-kobo-1",
            },
          ],
        },
      },
      {
        provider: "newsletter",
        claimToken: randomUUID(),
        payload: {
          kind: "newsletter",
          from: "editor@example.com",
          to: "inbox-test@inbox.almetia.com",
          subject: `Newsletter Envelope Replay ${uniq}`,
          text: "Plain body saved through the API door.",
        },
      },
    ];

    for (const item of cases) {
      const eventId = await withSpaceTransaction(
        spaceDb,
        { userId: USER_ID, role: "authenticated" },
        async (tx) => {
          const res = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
            values (${spaceId}::uuid, ${item.provider}, ${`env-${item.provider}-${uniq}`}, ${`d-${item.provider}`}, ${JSON.stringify(item.payload)}::jsonb)
            returning id::text as id
          `);
          const id = String(Array.from(res)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${item.claimToken}::uuid, 300)
          `);
          return id;
        },
      );

      const replayed = await executeCaptureReplay(
        { spaceId, captureEventId: eventId, claimToken: item.claimToken },
        { spaceDb },
      );
      expect(replayed.outcome).toBe("completed");
      if (replayed.outcome === "completed") {
        expect(replayed.resultDocumentId).not.toBeNull();
      }
    }
  });

  test("derives anchored highlight locations and hashes via prepareHighlight during replay", async () => {
    const uniq = Date.now();
    const claimA = randomUUID();
    const claimB = randomUUID();
    const sharedText = `Repeated anchored passage ${uniq}`;

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: `Anchored Replay Doc ${uniq}`,
            canonicalUrl: `https://example.com/anchored-replay-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (doc === undefined) throw new Error("Failed to seed doc");
        const [snap] = await tx
          .insert(documentSnapshots)
          .values({
            spaceId,
            documentId: doc.id,
            markdownContent: `${sharedText} ... ${sharedText}`,
            sanitizedHtml: `<p>${sharedText}</p><p>${sharedText}</p>`,
            extractedWith: "defuddle",
            contentHash: `anchored-snap-${uniq}`,
          })
          .returning({ id: documentSnapshots.id });
        if (snap === undefined) throw new Error("Failed to seed snapshot");

        const payloadA = {
          documentId: doc.id,
          text: `  ${sharedText}  `,
          anchor: {
            snapshotId: snap.id,
            exact: sharedText,
            prefix: "",
            suffix: "",
            startOffset: 10,
            endOffset: 10 + sharedText.length,
          },
        };
        const payloadB = {
          documentId: doc.id,
          text: sharedText,
          anchor: {
            snapshotId: snap.id,
            exact: sharedText,
            prefix: "",
            suffix: "",
            startOffset: 80,
            endOffset: 80 + sharedText.length,
          },
        };

        const resA = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'highlight', ${`hl-anchor-a-${uniq}`}, 'dha', ${JSON.stringify(payloadA)}::jsonb)
          returning id::text as id
        `);
        const eventAId = String(Array.from(resA)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventAId}::uuid, ${claimA}::uuid, 300)
        `);

        const resB = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'highlight', ${`hl-anchor-b-${uniq}`}, 'dhb', ${JSON.stringify(payloadB)}::jsonb)
          returning id::text as id
        `);
        const eventBId = String(Array.from(resB)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventBId}::uuid, ${claimB}::uuid, 300)
        `);

        return { docId: doc.id, snapId: snap.id, eventAId, eventBId };
      },
    );

    const replayA = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventAId, claimToken: claimA },
      { spaceDb },
    );
    const replayB = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventBId, claimToken: claimB },
      { spaceDb },
    );

    expect(replayA.outcome).toBe("completed");
    expect(replayB.outcome).toBe("completed");
    if (replayA.outcome !== "completed" || replayB.outcome !== "completed") {
      throw new Error("Expected both anchored highlight replays to complete");
    }
    expect(replayA.resultHighlightId).not.toBeNull();
    expect(replayB.resultHighlightId).not.toBeNull();
    expect(replayA.resultHighlightId).not.toBe(replayB.resultHighlightId);

    const stored = await spaceDb.db
      .select({
        id: highlights.id,
        text: highlights.text,
        locationStart: highlights.locationStart,
        contentHash: highlights.contentHash,
      })
      .from(highlights)
      .where(eq(highlights.documentId, seeded.docId));

    expect(stored).toHaveLength(2);
    const rowA = stored.find((row) => row.id === replayA.resultHighlightId);
    const rowB = stored.find((row) => row.id === replayB.resultHighlightId);
    expect(rowA?.text).toBe(sharedText);
    expect(rowA?.locationStart).toBe("offset:10");
    expect(rowB?.locationStart).toBe("offset:80");

    const expectedPreparedA = prepareHighlight({
      kind: "document",
      documentId: seeded.docId,
      text: `  ${sharedText}  `,
      anchor: {
        snapshotId: seeded.snapId,
        exact: sharedText,
        prefix: "",
        suffix: "",
        startOffset: 10,
        endOffset: 10 + sharedText.length,
      },
    });
    const expectedHashA = createHash("sha256")
      .update(expectedPreparedA.hashMaterial, "utf8")
      .digest("hex");
    expect(rowA?.contentHash).toBe(expectedHashA);
  });

  test("rejects Resend email replay with email_recipient_mismatch when fetched recipients do not match the Space inboxSlug", async () => {
    const uniq = Date.now();
    const attackerClaim = randomUUID();
    const legitClaim = randomUUID();

    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .limit(1);
    if (spaceRow === undefined) {
      throw new Error("Expected Space inboxSlug");
    }

    const forgedSubject = `Victim Private Newsletter ${uniq}`;
    const legitSubject = `Legitimate Space Newsletter ${uniq}`;

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const forgedPayload = {
          kind: "email",
          emailId: `victim-email-${uniq}`,
          from: "private@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: forgedSubject,
        };
        const resA = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'email', ${`forged-email-${uniq}`}, 'dforged', ${JSON.stringify(forgedPayload)}::jsonb)
          returning id::text as id
        `);
        const forgedEventId = String(Array.from(resA)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${forgedEventId}::uuid, ${attackerClaim}::uuid, 300)
        `);

        const legitPayload = {
          kind: "email",
          emailId: `legit-email-${uniq}`,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: legitSubject,
        };
        const resB = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'email', ${`legit-email-${uniq}`}, 'dlegit', ${JSON.stringify(legitPayload)}::jsonb)
          returning id::text as id
        `);
        const legitEventId = String(Array.from(resB)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${legitEventId}::uuid, ${legitClaim}::uuid, 300)
        `);
        return { forgedEventId, legitEventId };
      },
    );

    const forgedReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.forgedEventId,
        claimToken: attackerClaim,
      },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "private@example.com",
          to: ["zzzzzzzzzz@inbox.almetia.com"],
          subject: forgedSubject,
          html: "<p>Confidential victim body</p>",
        }),
      },
    );
    expect(forgedReplay.outcome).toBe("failed");
    if (forgedReplay.outcome === "failed") {
      expect(forgedReplay.errorCode).toBe("email_recipient_mismatch");
    }

    const leakedDocs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.title, forgedSubject));
    expect(leakedDocs).toHaveLength(0);

    const legitReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.legitEventId,
        claimToken: legitClaim,
      },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: legitSubject,
          html: "<p>Legitimate newsletter body</p>",
        }),
      },
    );
    expect(legitReplay.outcome).toBe("completed");
  });

  test("preserves Resend email replay authorization after space.rotateInboxSlug while still rejecting foreign slugs", async () => {
    const uniq = Date.now();
    const rotatedClaim = randomUUID();

    const [beforeRotate] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .limit(1);
    if (beforeRotate === undefined) {
      throw new Error("Expected Space inboxSlug before rotation");
    }
    const originalSlug = beforeRotate.inboxSlug;

    const eventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const payload = {
          kind: "email",
          emailId: `pre-rotation-email-${uniq}`,
          from: "editor@example.com",
          to: [`${originalSlug}@inbox.almetia.com`],
          subject: `Pre-Rotation Newsletter ${uniq}`,
        };
        const res = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'email', ${`pre-rot-${uniq}`}, 'dprerot', ${JSON.stringify(payload)}::jsonb)
          returning id::text as id
        `);
        const id = String(Array.from(res)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${rotatedClaim}::uuid, 300)
        `);
        const rotatedRaw = await tx.execute(sql`
          select inbox_slug from public.rotate_space_inbox_slug()
        `);
        const newSlug = String(Array.from(rotatedRaw)[0]?.inbox_slug ?? "");
        expect(newSlug).not.toBe("");
        expect(newSlug).not.toBe(originalSlug);
        return id;
      },
    );

    const replayAfterRotate = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: eventId,
        claimToken: rotatedClaim,
      },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "editor@example.com",
          to: [`${originalSlug}@inbox.almetia.com`],
          subject: `Pre-Rotation Newsletter ${uniq}`,
          html: "<p>Accepted before inbox slug rotation.</p>",
        }),
      },
    );
    expect(replayAfterRotate.outcome).toBe("completed");
  });

  test("reconciles Markdown links on Note replay while preserving related_ai and rejecting cross-Space targets", async () => {
    const uniq = Date.now();
    const otherUserId = "bbbb9915-1111-4111-8111-111111111111";
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${otherUserId}, 'b15-replay-other@almetia.test')
      on conflict (id) do nothing
    `;
    try {
      const otherSpaceRows = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, otherUserId))
        .limit(1);
      const otherSpaceId = otherSpaceRows[0]?.id;
      if (otherSpaceId === undefined) throw new Error("Expected other Space");

      const otherDocId = await withSpaceTransaction(
        spaceDb,
        { userId: otherUserId, role: "authenticated" },
        async (tx) => {
          const [doc] = await tx
            .insert(documents)
            .values({
              spaceId: otherSpaceId,
              kind: "web",
              title: "Other Space Doc",
              canonicalUrl: `https://example.com/other-space-replay-${uniq}`,
              readingStatus: "inbox",
              brainStatus: "none",
              fetchStatus: "ready",
            })
            .returning({ id: documents.id });
          if (doc === undefined) throw new Error("Expected otherDoc");
          return doc.id;
        },
      );

      const claim1 = randomUUID();
      const claim2 = randomUUID();
      const claimCross = randomUUID();
      const slug = `b15-replay-reconcile-${uniq}`;

      const seeded = await withSpaceTransaction(
        spaceDb,
        { userId: USER_ID, role: "authenticated" },
        async (tx) => {
          const [doc1] = await tx
            .insert(documents)
            .values({
              spaceId,
              kind: "web",
              title: "Replay Target 1",
              canonicalUrl: `https://example.com/b15-replay-1-${uniq}`,
              readingStatus: "archived",
              brainStatus: "evergreen",
              fetchStatus: "ready",
            })
            .returning({ id: documents.id });
          const [doc2] = await tx
            .insert(documents)
            .values({
              spaceId,
              kind: "web",
              title: "Replay Target 2",
              canonicalUrl: `https://example.com/b15-replay-2-${uniq}`,
              readingStatus: "archived",
              brainStatus: "evergreen",
              fetchStatus: "ready",
            })
            .returning({ id: documents.id });
          if (doc1 === undefined || doc2 === undefined) {
            throw new Error("Expected seeded docs");
          }

          const payload1 = {
            title: "Replay Note v1",
            slug,
            bodyMarkdown: `Cites [Target 1](almetia://document/${doc1.id}?rel=supports).`,
          };
          const ins1 = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
            values (${spaceId}::uuid, 'note', ${`b15-note-1-${uniq}`}, 'd1', ${JSON.stringify(payload1)}::jsonb)
            returning id::text as id
          `);
          const event1 = String(Array.from(ins1)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${event1}::uuid, ${claim1}::uuid, 300)
          `);
          return { doc1Id: doc1.id, doc2Id: doc2.id, event1 };
        },
      );

      const r1 = await executeCaptureReplay(
        { spaceId, captureEventId: seeded.event1, claimToken: claim1 },
        { spaceDb },
      );
      expect(r1.outcome).toBe("completed");
      if (r1.outcome !== "completed" || !r1.resultNoteId) {
        throw new Error("Expected replay 1 noteId");
      }
      const noteId = r1.resultNoteId;

      const { event2, eventCross } = await withSpaceTransaction(
        spaceDb,
        { userId: USER_ID, role: "authenticated" },
        async (tx) => {
          await tx.insert(knowledgeLinks).values({
            spaceId,
            fromType: "note",
            fromId: noteId,
            toType: "document",
            toId: seeded.doc1Id,
            relation: "related_ai",
          });

          const payload2 = {
            title: "Replay Note v2",
            slug,
            bodyMarkdown: `Now cites [Target 2](almetia://document/${seeded.doc2Id}?rel=contradicts).`,
          };
          const ins2 = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
            values (${spaceId}::uuid, 'note', ${`b15-note-2-${uniq}`}, 'd2', ${JSON.stringify(payload2)}::jsonb)
            returning id::text as id
          `);
          const id2 = String(Array.from(ins2)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${id2}::uuid, ${claim2}::uuid, 300)
          `);

          const payloadCross = {
            title: "Replay Cross Space",
            slug: `cross-replay-${uniq}`,
            bodyMarkdown: `Bad [Other](almetia://document/${otherDocId}).`,
          };
          const insCross = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
            values (${spaceId}::uuid, 'note', ${`b15-note-cross-${uniq}`}, 'dcross', ${JSON.stringify(payloadCross)}::jsonb)
            returning id::text as id
          `);
          const idCross = String(Array.from(insCross)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${idCross}::uuid, ${claimCross}::uuid, 300)
          `);

          return { event2: id2, eventCross: idCross };
        },
      );

      const r2 = await executeCaptureReplay(
        { spaceId, captureEventId: event2, claimToken: claim2 },
        { spaceDb },
      );
      expect(r2.outcome).toBe("completed");

      const linksAfter = await spaceDb.db
        .select({
          toId: knowledgeLinks.toId,
          relation: knowledgeLinks.relation,
          deletedAt: knowledgeLinks.deletedAt,
        })
        .from(knowledgeLinks)
        .where(eq(knowledgeLinks.fromId, noteId));

      const active = linksAfter
        .filter((row) => row.deletedAt === null)
        .map((row) => ({ toId: row.toId, relation: row.relation }));
      expect(active).toEqual([
        { toId: seeded.doc1Id, relation: "related_ai" },
        { toId: seeded.doc2Id, relation: "contradicts" },
      ]);
      const softDeleted = linksAfter.filter((row) => row.deletedAt !== null);
      expect(softDeleted).toHaveLength(1);
      expect(softDeleted[0]?.toId).toBe(seeded.doc1Id);
      expect(softDeleted[0]?.relation).toBe("supports");

      const rCross = await executeCaptureReplay(
        { spaceId, captureEventId: eventCross, claimToken: claimCross },
        { spaceDb },
      );
      expect(rCross.outcome).toBe("failed");
      if (rCross.outcome === "failed") {
        expect(rCross.errorCode).toBe("target_not_found");
      }
    } finally {
      await spaceDb.client`delete from auth.users where id = ${otherUserId}`;
    }
  });

  test("replays capture_uploads imports through shared persistImportBatch and fails cleanly with upload_purged when upload is gone", async () => {
    const uniq = randomUUID().slice(0, 8);
    const clippingsText = [
      `Replay Upload Book ${uniq} (Homer)`,
      "- Your Highlight on page 1 | Location 10-12 | Added on Friday, November 1, 2026 9:00:00 AM",
      "",
      "Replay upload highlight text.",
      "==========",
    ].join("\n");
    const byteSize = Buffer.byteLength(clippingsText, "utf8");
    const sha256 = createHash("sha256")
      .update(clippingsText, "utf8")
      .digest("hex");
    const claimOk = randomUUID();
    const claimPurged = randomUUID();

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [upload] = await tx
          .insert(captureUploads)
          .values({
            spaceId,
            provider: "kindle_clippings",
            filename: "clippings.txt",
            contentType: "text/plain",
            byteSize,
            sha256,
            contentText: clippingsText,
          })
          .returning({ id: captureUploads.id });
        if (upload === undefined) throw new Error("Expected capture upload");

        const payload = {
          kind: "kindle_clippings",
          uploadId: upload.id,
          uploadSha256: sha256,
        };
        const insOk = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
          values (${spaceId}::uuid, 'kindle_clippings', ${`b16-upload-ok-${uniq}`}, 'dok', ${JSON.stringify(payload)}::jsonb, ${upload.id}::uuid)
          returning id::text as id
        `);
        const okEventId = String(Array.from(insOk)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${okEventId}::uuid, ${claimOk}::uuid, 300)
        `);

        const purgedPayload = {
          kind: "kindle_clippings",
          uploadId: randomUUID(),
          uploadSha256: sha256,
        };
        const insPurged = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
          values (${spaceId}::uuid, 'kindle_clippings', ${`b16-upload-purged-${uniq}`}, 'dpurged', ${JSON.stringify(purgedPayload)}::jsonb, null)
          returning id::text as id
        `);
        const purgedEventId = String(Array.from(insPurged)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${purgedEventId}::uuid, ${claimPurged}::uuid, 300)
        `);

        return { okEventId, purgedEventId };
      },
    );

    const replayOk = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.okEventId, claimToken: claimOk },
      { spaceDb },
    );
    expect(replayOk.outcome).toBe("completed");

    const [completedEvent] = await spaceDb.db
      .select({ resultSummary: captureEvents.resultSummary })
      .from(captureEvents)
      .where(eq(captureEvents.id, seeded.okEventId));
    expect(completedEvent?.resultSummary).toMatchObject({
      documentsCreated: 1,
      highlightsCreated: 1,
    });

    const replayPurged = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.purgedEventId,
        claimToken: claimPurged,
      },
      { spaceDb },
    );
    expect(replayPurged.outcome).toBe("failed");
    if (replayPurged.outcome === "failed") {
      expect(replayPurged.errorCode).toBe("upload_purged");
    }
  });

  test("attaches note and standalone_highlight replays to destinationProjectId and blocks agent cross-Project hijack [criterion:B20-CAPTURE-1]", async () => {
    const uniq = Date.now();
    const projectA = randomUUID();
    const projectB = randomUUID();
    const privateDocId = randomUUID();
    const privateHighlightId = randomUUID();
    const privateNoteSlug = `private-b-note-${uniq}`;
    const privateUrl = `https://example.com/private-b-${uniq}`;
    const privateShText = `Private B standalone quote ${uniq}`;
    const privateShPrepared = prepareHighlight({
      kind: "standalone",
      text: privateShText,
      provenance: "verified",
      attribution: { attributedTo: "Private Author" },
    });
    const privateShHash = createHash("sha256")
      .update(privateShPrepared.hashMaterial, "utf8")
      .digest("hex");
    const tokenId = randomUUID();
    const grantId = randomUUID();
    const noteClaim = randomUUID();
    const standaloneClaim = randomUUID();
    const slugCollisionClaim = randomUUID();
    const urlHijackClaim = randomUUID();
    const shHijackClaim = randomUUID();

    await spaceDb.client`insert into public.projects (id, space_id, name) values
      (${projectA}, ${spaceId}, ${`B20 Project A ${uniq}`}),
      (${projectB}, ${spaceId}, ${`B20 Project B ${uniq}`})`;
    await spaceDb.client`insert into public.documents (id, space_id, kind, title, canonical_url) values
      (${privateDocId}, ${spaceId}, 'web', 'Private B Doc', ${privateUrl})`;
    await spaceDb.client`insert into public.highlights (id, space_id, document_id, text, color, provenance, attributed_to, content_hash) values
      (${privateHighlightId}, ${spaceId}, null, ${privateShPrepared.text}, ${privateShPrepared.color}, ${privateShPrepared.originColumns.provenance}, ${privateShPrepared.originColumns.attributedTo}, ${privateShHash})`;
    await spaceDb.client`insert into public.notes (space_id, title, slug, body_markdown) values
      (${spaceId}, 'Private B Note', ${privateNoteSlug}, 'Secret B body')`;
    await spaceDb.client`insert into public.project_items (space_id, project_id, document_id) values
      (${spaceId}, ${projectB}, ${privateDocId})`;
    await spaceDb.client`insert into public.project_items (space_id, project_id, highlight_id) values
      (${spaceId}, ${projectB}, ${privateHighlightId})`;
    await spaceDb.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes) values
      (${tokenId}, ${spaceId}, ${`B20 Capture PAT ${uniq}`}, ${createHash("sha256").update(tokenId).digest("hex")}, array['capture:read','capture:write'])`;
    await spaceDb.client`insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at) values
      (${grantId}, ${spaceId}, ${tokenId}, 'B20 Capture Grant', array['capture:read','capture:write'], now() + interval '1 day')`;
    await spaceDb.client`insert into public.agent_grant_projects (space_id, grant_id, project_id) values
      (${spaceId}, ${grantId}, ${projectA})`;

    const inserted = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "almetia_agent", grantId },
      async (tx) => {
        const insNote = await tx.execute(sql`
          insert into public.capture_events (space_id, grant_id, provider, idempotency_key, payload_digest, payload, destination_project_id, fallback_to_inbox)
          values (${spaceId}::uuid, ${grantId}::uuid, 'note', ${`b20-note-${uniq}`}, 'dn1', ${JSON.stringify({ kind: "note", createOnly: true, title: `Agent Note ${uniq}`, bodyMarkdown: "Captured by agent" })}::jsonb, ${projectA}::uuid, false)
          returning id::text as id
        `);
        const noteEventId = String(Array.from(insNote)[0]?.id ?? "");

        const insStandalone = await tx.execute(sql`
          insert into public.capture_events (space_id, grant_id, provider, idempotency_key, payload_digest, payload, destination_project_id, fallback_to_inbox)
          values (${spaceId}::uuid, ${grantId}::uuid, 'standalone_highlight', ${`b20-sh-${uniq}`}, 'dsh1', ${JSON.stringify({ kind: "standalone_highlight", text: `Agent quote ${uniq}`, provenance: "verified", attributedTo: "Agent Tester" })}::jsonb, ${projectA}::uuid, false)
          returning id::text as id
        `);
        const standaloneEventId = String(
          Array.from(insStandalone)[0]?.id ?? "",
        );

        const insSlug = await tx.execute(sql`
          insert into public.capture_events (space_id, grant_id, provider, idempotency_key, payload_digest, payload, destination_project_id, fallback_to_inbox)
          values (${spaceId}::uuid, ${grantId}::uuid, 'note', ${`b20-slug-${uniq}`}, 'ds1', ${JSON.stringify({ kind: "note", createOnly: true, title: "Hijack", slug: privateNoteSlug, bodyMarkdown: "Overwrite attempt" })}::jsonb, ${projectA}::uuid, false)
          returning id::text as id
        `);
        const slugEventId = String(Array.from(insSlug)[0]?.id ?? "");

        const insUrl = await tx.execute(sql`
          insert into public.capture_events (space_id, grant_id, provider, idempotency_key, payload_digest, payload, destination_project_id, fallback_to_inbox)
          values (${spaceId}::uuid, ${grantId}::uuid, 'web_clip', ${`b20-url-${uniq}`}, 'du1', ${JSON.stringify({ kind: "web_clip", url: privateUrl, readingStatus: "inbox", fallbackToInbox: false })}::jsonb, ${projectA}::uuid, false)
          returning id::text as id
        `);
        const urlEventId = String(Array.from(insUrl)[0]?.id ?? "");

        const insShHijack = await tx.execute(sql`
          insert into public.capture_events (space_id, grant_id, provider, idempotency_key, payload_digest, payload, destination_project_id, fallback_to_inbox)
          values (${spaceId}::uuid, ${grantId}::uuid, 'standalone_highlight', ${`b20-sh-hijack-${uniq}`}, 'dsh2', ${JSON.stringify({ kind: "standalone_highlight", text: privateShText, provenance: "verified", attributedTo: "Private Author" })}::jsonb, ${projectA}::uuid, false)
          returning id::text as id
        `);
        const shHijackEventId = String(Array.from(insShHijack)[0]?.id ?? "");
        return {
          noteEventId,
          standaloneEventId,
          slugEventId,
          urlEventId,
          shHijackEventId,
        };
      },
    );

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx.execute(
          sql`select id from public.begin_capture_processing(${spaceId}::uuid, ${inserted.noteEventId}::uuid, ${noteClaim}::uuid, 300)`,
        );
        await tx.execute(
          sql`select id from public.begin_capture_processing(${spaceId}::uuid, ${inserted.standaloneEventId}::uuid, ${standaloneClaim}::uuid, 300)`,
        );
        await tx.execute(
          sql`select id from public.begin_capture_processing(${spaceId}::uuid, ${inserted.slugEventId}::uuid, ${slugCollisionClaim}::uuid, 300)`,
        );
        await tx.execute(
          sql`select id from public.begin_capture_processing(${spaceId}::uuid, ${inserted.urlEventId}::uuid, ${urlHijackClaim}::uuid, 300)`,
        );
        await tx.execute(
          sql`select id from public.begin_capture_processing(${spaceId}::uuid, ${inserted.shHijackEventId}::uuid, ${shHijackClaim}::uuid, 300)`,
        );
        return inserted;
      },
    );

    const noteReplay = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.noteEventId, claimToken: noteClaim },
      { spaceDb },
    );
    expect(noteReplay.outcome).toBe("completed");
    if (noteReplay.outcome !== "completed" || !noteReplay.resultNoteId) {
      throw new Error("Expected note replay resultNoteId");
    }
    const noteMemberships = await spaceDb.client<{ project_id: string }[]>`
      select project_id::text as project_id from public.project_items
      where space_id = ${spaceId} and note_id = ${noteReplay.resultNoteId} and deleted_at is null
    `;
    expect(noteMemberships.map((r) => r.project_id)).toEqual([projectA]);
    const noteChunks = await spaceDb.client<{ id: string }[]>`
      select id from public.chunks where space_id = ${spaceId} and note_id = ${noteReplay.resultNoteId} and deleted_at is null
    `;
    expect(noteChunks).toHaveLength(1);

    const standaloneReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.standaloneEventId,
        claimToken: standaloneClaim,
      },
      { spaceDb },
    );
    expect(standaloneReplay.outcome).toBe("completed");
    if (
      standaloneReplay.outcome !== "completed" ||
      !standaloneReplay.resultHighlightId
    ) {
      throw new Error("Expected standalone highlight replay id");
    }
    const shMemberships = await spaceDb.client<{ project_id: string }[]>`
      select project_id::text as project_id from public.project_items
      where space_id = ${spaceId} and highlight_id = ${standaloneReplay.resultHighlightId} and deleted_at is null
    `;
    expect(shMemberships.map((r) => r.project_id)).toEqual([projectA]);
    const shChunks = await spaceDb.client<{ id: string }[]>`
      select id from public.chunks where space_id = ${spaceId} and highlight_id = ${standaloneReplay.resultHighlightId} and deleted_at is null
    `;
    expect(shChunks).toHaveLength(1);

    const slugReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.slugEventId,
        claimToken: slugCollisionClaim,
      },
      { spaceDb },
    );
    expect(slugReplay.outcome).toBe("failed");
    if (slugReplay.outcome === "failed") {
      expect(slugReplay.errorCode).toBe("slug_conflict");
    }

    const urlReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.urlEventId,
        claimToken: urlHijackClaim,
      },
      { spaceDb, webFetchLayer: makeFakeWebFetchLayer("ok") },
    );
    expect(urlReplay.outcome).toBe("failed");
    if (urlReplay.outcome === "failed") {
      expect(urlReplay.errorCode).toBe("document_outside_grant");
    }

    const shHijackReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.shHijackEventId,
        claimToken: shHijackClaim,
      },
      { spaceDb },
    );
    expect(shHijackReplay.outcome).toBe("failed");
    if (shHijackReplay.outcome === "failed") {
      expect(shHijackReplay.errorCode).toBe("highlight_outside_grant");
    }
    const leakedShMemberships = await spaceDb.client<{ project_id: string }[]>`
      select project_id::text as project_id from public.project_items
      where space_id = ${spaceId} and highlight_id = ${privateHighlightId} and deleted_at is null
    `;
    expect(leakedShMemberships.map((r) => r.project_id)).toEqual([projectB]);
  });

  test.each(["permission", "credential"])(
    "a Project lock outlasts the capture %s [control:capture-lock-expiry]",
    async (expiry) => {
      const token = randomUUID();
      const grant = randomUUID();
      const project = randomUUID();
      const claim = { captureEventId: randomUUID(), claimToken: randomUUID() };
      await spaceDb.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes)
      values (${token},${spaceId},'Reader',${token},array['capture:write'])`;
      await spaceDb.client`insert into public.agent_grants(id,space_id,api_token_id,label,operations,expires_at)
      values (${grant},${spaceId},${token},'Reader',array['capture:write'],now()+interval '1 day')`;
      await spaceDb.client`insert into public.projects(id,space_id,name) values (${project},${spaceId},${project})`;
      await spaceDb.client`insert into public.agent_grant_projects(space_id,grant_id,project_id) values (${spaceId},${grant},${project})`;
      await spaceDb.client`insert into public.capture_events(id,space_id,grant_id,provider,idempotency_key,payload_digest,payload,
      fallback_to_inbox,destination_project_id,state,claim_token,lease_expires_at)
      values (${claim.captureEventId},${spaceId},${grant},'web_clip',${claim.captureEventId},'digest','{}',false,${project},'processing',${claim.claimToken},now()+interval '5 minutes')`;
      const check = () =>
        withSpaceTransaction(
          spaceDb,
          { userId: USER_ID, role: "authenticated" },
          (tx) => lockAgentCapture(tx, claim),
        );
      expect(await check()).toBe("selected_projects");
      const { waiting, blocked } = await spaceDb.client.begin(
        async (holder) => {
          await holder`select id from public.projects where id=${project} for update`;
          if (expiry === "permission") {
            await spaceDb.client`update public.agent_grants set expires_at=clock_timestamp()+interval '1 second' where id=${grant}`;
          } else {
            await spaceDb.client`update private.api_tokens set expires_at=clock_timestamp()+interval '1 second' where id=${token}`;
          }
          const waiting = check();
          await holder`select pg_sleep_until(least(g.expires_at,t.expires_at)) from public.agent_grants g
        join private.api_tokens t on t.id=g.api_token_id where g.id=${grant}`;
          const [state] = await holder`select exists(
        select 1 from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))
      ) as blocked`;
          return { waiting, blocked: state?.blocked };
        },
      );
      expect(blocked).toBe(true);
      expect(await waiting).toBeNull();
    },
  );

  test.each(["revocation", "expiry during a Document lock"])(
    "%s during a link fetch stops the Snapshot and search chunks [control:capture-fetch-revoke]",
    async (withdrawal) => {
      const token = randomUUID();
      const grant = randomUUID();
      const captureEventId = randomUUID();
      const claimToken = randomUUID();
      const url = "https://example.com/" + captureEventId;
      const clip = {
        kind: "web_clip",
        url,
        readingStatus: "inbox",
        fallbackToInbox: false,
      };
      await spaceDb.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes)
      values (${token},${spaceId},'Assistant',${token},array['capture:read','capture:write'])`;
      await spaceDb.client`insert into public.agent_grants(id,space_id,api_token_id,label,operations,expires_at,scope_kind)
      values (${grant},${spaceId},${token},'Assistant',array['capture:read','capture:write'],now()+interval '1 day','entire_library')`;
      await spaceDb.client`insert into public.capture_events(id,space_id,grant_id,provider,idempotency_key,payload_digest,payload,fallback_to_inbox)
      values (${captureEventId},${spaceId},${grant},'web_clip',${captureEventId},'digest',${JSON.stringify(clip)}::jsonb,false)`;
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_ID, role: "authenticated" },
        (tx) =>
          tx.execute(
            sql`select id from public.begin_capture_processing(${spaceId},${captureEventId},${claimToken},300)`,
          ),
      );
      let fetches = 0;
      const locked = Promise.withResolvers<void>();
      let blocker: Promise<void> | undefined;
      const webFetchLayer = Layer.succeed(WebFetchService, {
        fetchHtml: async () => {
          fetches += 1;
          if (withdrawal === "revocation") {
            await spaceDb.client`update public.agent_grants set revoked_at=now() where id=${grant}`;
          } else {
            blocker = spaceDb.client.begin(async (holder) => {
              await holder`select id from public.documents where space_id=${spaceId} and canonical_url=${url} for update`;
              await spaceDb.client`update public.agent_grants set expires_at=clock_timestamp()+interval '1 second' where id=${grant}`;
              locked.resolve();
              await holder`select pg_sleep_until(expires_at) from public.agent_grants where id=${grant}`;
              const [state] = await holder`select exists(
              select 1 from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))
            ) as blocked`;
              expect(state?.blocked).toBe(true);
            });
            await locked.promise;
          }
          return "<article><h1>Later</h1><p>The reader disconnected the assistant before this text arrived. Leave this passage out of search.</p></article>";
        },
      });
      const outcome = await executeCaptureReplay(
        { spaceId, captureEventId, claimToken },
        { spaceDb, webFetchLayer },
      );
      await blocker;
      expect(fetches).toBe(1);
      expect(outcome).toMatchObject({
        outcome: "failed",
        errorCode: "grant_inactive",
      });
      const [stored] =
        await spaceDb.client`select ce.state,ce.error_code,d.fetch_status,
      (select count(*)::int from public.document_snapshots where document_id=d.id) as snapshots,
      (select count(*)::int from public.chunks where document_id=d.id) as chunks
      from public.capture_events ce join public.documents d on d.id=ce.result_document_id where ce.id=${captureEventId}`;
      expect(stored).toEqual({
        state: "failed",
        error_code: "grant_inactive",
        fetch_status: "failed",
        snapshots: 0,
        chunks: 0,
      });
    },
  );

  test("an unfiled capture needs a live library grant at commit [control:capture-consent]", async () => {
    const token = randomUUID();
    const grant = randomUUID();
    await spaceDb.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${token},${spaceId},'Personal',${token},array['capture:read','capture:write'])`;
    await spaceDb.client`insert into public.agent_grants (id,space_id,api_token_id,label,operations,expires_at,scope_kind)
      values (${grant},${spaceId},${token},'Personal',array['capture:read','capture:write'],now()+interval '1 day','entire_library')`;
    async function queue(
      text: string,
      toId?: string,
      toType: "document" | "highlight" = "document",
    ) {
      const captureEventId = randomUUID();
      const claimToken = randomUUID();
      const data =
        toId === undefined
          ? { kind: "standalone_highlight", text, provenance: "unverified" }
          : {
              kind: "note",
              createOnly: true,
              title: text,
              bodyMarkdown: "Source",
              links: [{ toType, toId, relation: "supports" }],
            };
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_ID, role: "almetia_agent", grantId: grant },
        async (tx) => {
          await tx.execute(sql`insert into public.capture_events(space_id,grant_id,provider,idempotency_key,payload_digest,payload,fallback_to_inbox)
        values (${spaceId},${grant},${data.kind},${captureEventId},'digest',${JSON.stringify(data)}::jsonb,false)`);
        },
      );
      const [event] = await spaceDb.client<
        { id: string }[]
      >`select id from public.capture_events where space_id=${spaceId} and idempotency_key=${captureEventId}`;
      if (event === undefined) throw new Error("Missing Capture Event");
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_ID, role: "authenticated" },
        (tx) =>
          tx.execute(
            sql`select id from public.begin_capture_processing(${spaceId},${event.id},${claimToken},300)`,
          ),
      );
      return { spaceId, captureEventId: event.id, claimToken };
    }
    const first = await executeCaptureReplay(await queue("Keep the original"), {
      spaceDb,
    });
    expect(first.outcome).toBe("completed");
    const documentId = randomUUID();
    await spaceDb.client`insert into public.documents(id,space_id,kind,title,reading_status)
      values (${documentId},${spaceId},'web','Linked work','inbox')`;
    const title = "Unfiled note " + documentId;
    const live = await queue(title, documentId);
    expect(await executeCaptureReplay(live, { spaceDb })).toMatchObject({
      outcome: "completed",
    });
    const passageId = randomUUID();
    await spaceDb.client`insert into public.highlights(id,document_id,space_id,text,content_hash)
      values (${passageId},${documentId},${spaceId},'Before discard',${passageId})`;
    const linked = await queue(title + " excerpt", passageId, "highlight");
    expect(await executeCaptureReplay(linked, { spaceDb })).toMatchObject({
      outcome: "completed",
    });
    const stalePassage = await queue(
      title + " old excerpt",
      passageId,
      "highlight",
    );
    const stale = await queue(title + " stale", documentId);
    await spaceDb.client`update public.documents set reading_status='discarded' where id=${documentId}`;
    expect(await executeCaptureReplay(stalePassage, { spaceDb })).toMatchObject(
      {
        outcome: "failed",
        errorCode: "target_not_found",
      },
    );
    expect(await executeCaptureReplay(stale, { spaceDb })).toMatchObject({
      outcome: "failed",
      errorCode: "target_not_found",
    });
    expect(
      await spaceDb.client`select id from public.notes where space_id=${spaceId} and title=${title + " stale"}`,
    ).toHaveLength(0);
    const blocked = await queue("Stop before writing");
    const duplicate = await queue("Keep the original");
    const replayed = await executeCaptureReplay(duplicate, { spaceDb });
    expect(replayed).toMatchObject({
      outcome: "completed",
      resultHighlightId:
        first.outcome === "completed" ? first.resultHighlightId : null,
    });
    await spaceDb.client`update public.agent_grants set revoked_at=now() where id=${grant}`;
    expect(await executeCaptureReplay(blocked, { spaceDb })).toMatchObject({
      outcome: "failed",
      errorCode: "grant_inactive",
    });
    const passages =
      await spaceDb.client`select text from public.highlights where space_id=${spaceId} and text in ('Keep the original','Stop before writing')`;
    expect([...passages]).toEqual([{ text: "Keep the original" }]);
  });

  test("replays +alias emails with attachments into the matching Project and sets resolvedToInbox for unknown aliases", async () => {
    const uniq = Date.now();
    const matchClaim = randomUUID();
    const fallbackClaim = randomUUID();

    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .limit(1);
    if (spaceRow === undefined) {
      throw new Error("Expected Space inboxSlug");
    }

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [proj] = await tx
          .insert(projects)
          .values({
            spaceId,
            name: `B24 Replay Project ${uniq}`,
            emailAlias: `b24-${String(uniq).slice(-6)}`,
          })
          .returning({ id: projects.id, emailAlias: projects.emailAlias });
        if (proj === undefined || proj.emailAlias === null) {
          throw new Error("Expected Project with emailAlias");
        }

        const matchPayload = {
          kind: "email",
          emailId: `b24-replay-match-${uniq}`,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}+${proj.emailAlias}@inbox.almetia.com`],
          subject: `B24 Replay Matched ${uniq}`,
          attachments: [
            {
              id: "att_md",
              filename: "notes.md",
              content_type: "text/markdown",
            },
          ],
        };
        const resA = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'email', ${`b24-replay-match-${uniq}`}, 'db24a', ${JSON.stringify(matchPayload)}::jsonb)
          returning id::text as id
        `);
        const matchEventId = String(Array.from(resA)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${matchEventId}::uuid, ${matchClaim}::uuid, 300)
        `);

        const fallbackPayload = {
          kind: "email",
          emailId: `b24-replay-fallback-${uniq}`,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}+no-such-alias@inbox.almetia.com`],
          subject: `B24 Replay Fallback ${uniq}`,
          attachments: [],
        };
        const resB = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'email', ${`b24-replay-fallback-${uniq}`}, 'db24b', ${JSON.stringify(fallbackPayload)}::jsonb)
          returning id::text as id
        `);
        const fallbackEventId = String(Array.from(resB)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${fallbackEventId}::uuid, ${fallbackClaim}::uuid, 300)
        `);

        return {
          projectId: proj.id,
          emailAlias: proj.emailAlias,
          matchEventId,
          fallbackEventId,
        };
      },
    );

    const matchReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.matchEventId,
        claimToken: matchClaim,
      },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}+${seeded.emailAlias}@inbox.almetia.com`],
          subject: `B24 Replay Matched ${uniq}`,
          html: "<p>Replay body content.</p>",
        }),
        fetchEmailAttachments: async () => [
          {
            id: "att_md",
            filename: "notes.md",
            content_type: "text/markdown",
            download_url: "https://attachments.example.com/notes.md",
          },
        ],
        downloadAttachmentBytes: async () =>
          new Uint8Array(
            Buffer.from("# Replay Memo\n\nAttached markdown body.", "utf8"),
          ),
      },
    );
    expect(matchReplay.outcome).toBe("completed");

    const attachedDocs = await spaceDb.client<{ document_id: string }[]>`
      select document_id::text as document_id from public.project_items
      where space_id = ${spaceId} and project_id = ${seeded.projectId} and deleted_at is null
    `;
    expect(attachedDocs).toHaveLength(2);

    const fallbackReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.fallbackEventId,
        claimToken: fallbackClaim,
      },
      {
        spaceDb,
        resendApiKey: "re_test_b24_unused",
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}+no-such-alias@inbox.almetia.com`],
          subject: `B24 Replay Fallback ${uniq}`,
          html: "<p>Fallback body content.</p>",
        }),
      },
    );
    expect(fallbackReplay.outcome).toBe("completed");

    const fallbackRow = await spaceDb.client<{ resolved_to_inbox: boolean }[]>`
      select resolved_to_inbox from public.capture_events where id = ${seeded.fallbackEventId}::uuid
    `;
    expect(fallbackRow[0]?.resolved_to_inbox).toBe(true);

    const transientClaim = randomUUID();
    const transientEventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const transientPayload = {
          kind: "email",
          emailId: `b24-replay-transient-${uniq}`,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: `B24 Replay Transient ${uniq}`,
          attachments: [
            {
              id: "att_md",
              filename: "retry.md",
              content_type: "text/markdown",
            },
          ],
        };
        const res = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'email', ${`b24-replay-transient-${uniq}`}, 'db24t', ${JSON.stringify(transientPayload)}::jsonb)
          returning id::text as id
        `);
        const id = String(Array.from(res)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${transientClaim}::uuid, 300)
        `);
        return id;
      },
    );

    const transientReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: transientEventId,
        claimToken: transientClaim,
      },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: `B24 Replay Transient ${uniq}`,
          html: "<p>Body waiting on attachment.</p>",
        }),
        fetchEmailAttachments: async () => [
          {
            id: "att_md",
            filename: "retry.md",
            content_type: "text/markdown",
            download_url: "https://attachments.example.com/retry.md",
          },
        ],
        downloadAttachmentBytes: async () => {
          throw new Error("Upstream 503 during replay");
        },
      },
    );
    expect(transientReplay.outcome).toBe("failed");
    if (transientReplay.outcome === "failed") {
      expect(transientReplay.errorCode).toBe("attachment_download_failed");
    }
  });

  test("discards email replays whose sender no longer matches the Space emailAllowlist before fetching body or attachments", async () => {
    const uniq = `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug, settings: spaces.settings })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .limit(1);
    if (spaceRow === undefined) {
      throw new Error("Expected Space row for allowlist replay test");
    }

    const previousSettings = spaceRow.settings;
    await spaceDb.client`
      update public.spaces
         set settings = ${JSON.stringify({ emailAllowlist: ["trusted@allowed.example"] })}::jsonb
       where id = ${spaceId}::uuid
    `;

    try {
      const blockedClaim = randomUUID();
      const spoofedClaim = randomUUID();

      const seeded = await withSpaceTransaction(
        spaceDb,
        { userId: USER_ID, role: "authenticated" },
        async (tx) => {
          const blockedPayload = {
            kind: "email",
            emailId: `b24-replay-blocked-${uniq}`,
            from: "removed@former.example",
            to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
            subject: `B24 Replay Blocked ${uniq}`,
          };
          const spoofedPayload = {
            kind: "email",
            emailId: `b24-replay-spoofed-${uniq}`,
            from: "trusted@allowed.example",
            to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
            subject: `B24 Replay Spoofed ${uniq}`,
          };
          const r1 = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
            values (${spaceId}::uuid, 'email', ${`b24-replay-blocked-${uniq}`}, 'db24blk', ${JSON.stringify(blockedPayload)}::jsonb)
            returning id::text as id
          `);
          const r2 = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
            values (${spaceId}::uuid, 'email', ${`b24-replay-spoofed-${uniq}`}, 'db24spf', ${JSON.stringify(spoofedPayload)}::jsonb)
            returning id::text as id
          `);
          const blockedId = String(Array.from(r1)[0]?.id ?? "");
          const spoofedId = String(Array.from(r2)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${blockedId}::uuid, ${blockedClaim}::uuid, 300)
          `);
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${spoofedId}::uuid, ${spoofedClaim}::uuid, 300)
          `);
          return { blockedId, spoofedId };
        },
      );

      let blockedEmailFetched = false;
      let blockedAttachmentsFetched = false;
      const blockedReplay = await executeCaptureReplay(
        {
          spaceId,
          captureEventId: seeded.blockedId,
          claimToken: blockedClaim,
        },
        {
          spaceDb,
          fetchReceivedEmail: async (emailId) => {
            blockedEmailFetched = true;
            return {
              id: emailId,
              from: "removed@former.example",
              to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
              subject: `B24 Replay Blocked ${uniq}`,
              html: "<p>Should not be fetched.</p>",
            };
          },
          fetchEmailAttachments: async () => {
            blockedAttachmentsFetched = true;
            return [];
          },
        },
      );
      expect(blockedReplay.outcome).toBe("discarded");
      expect(blockedEmailFetched).toBe(false);
      expect(blockedAttachmentsFetched).toBe(false);

      const blockedState = await spaceDb.client<{ state: string }[]>`
        select state from public.capture_events where id = ${seeded.blockedId}::uuid
      `;
      expect(blockedState[0]?.state).toBe("discarded");

      let spoofedAttachmentsFetched = false;
      const spoofedReplay = await executeCaptureReplay(
        {
          spaceId,
          captureEventId: seeded.spoofedId,
          claimToken: spoofedClaim,
        },
        {
          spaceDb,
          fetchReceivedEmail: async (emailId) => ({
            id: emailId,
            from: '"trusted@allowed.example" <attacker@evil.example>',
            to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
            subject: `B24 Replay Spoofed ${uniq}`,
            html: "<p>Fetched sender mismatches allowlist.</p>",
          }),
          fetchEmailAttachments: async () => {
            spoofedAttachmentsFetched = true;
            return [];
          },
        },
      );
      expect(spoofedReplay.outcome).toBe("discarded");
      expect(spoofedAttachmentsFetched).toBe(false);

      const spoofedState = await spaceDb.client<{ state: string }[]>`
        select state from public.capture_events where id = ${seeded.spoofedId}::uuid
      `;
      expect(spoofedState[0]?.state).toBe("discarded");

      const raceOldClaim = randomUUID();
      const raceNewClaim = randomUUID();
      const raceEventId = await withSpaceTransaction(
        spaceDb,
        { userId: USER_ID, role: "authenticated" },
        async (tx) => {
          const racePayload = {
            kind: "email",
            emailId: `b24-replay-race-${uniq}`,
            from: "trusted@allowed.example",
            to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
            subject: `B24 Replay Race ${uniq}`,
          };
          const inserted = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
            values (${spaceId}::uuid, 'email', ${`b24-replay-race-${uniq}`}, 'db24rc', ${JSON.stringify(racePayload)}::jsonb)
            returning id::text as id
          `);
          const id = String(Array.from(inserted)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${raceOldClaim}::uuid, 300)
          `);
          return id;
        },
      );

      let releaseReclaimTx!: () => void;
      const reclaimLockAcquired = new Promise<void>((resolve) => {
        const reclaimPromise = spaceDb.client.begin(async (sqlTx) => {
          await sqlTx`
            update public.capture_events
               set claim_token = ${raceNewClaim}::uuid,
                   lease_expires_at = now() + interval '5 minutes'
             where id = ${raceEventId}::uuid
               and space_id = ${spaceId}::uuid
          `;
          resolve();
          await new Promise<void>((done) => {
            releaseReclaimTx = done;
          });
        });
        void reclaimPromise;
      });

      const raceReplay = await executeCaptureReplay(
        {
          spaceId,
          captureEventId: raceEventId,
          claimToken: raceOldClaim,
        },
        {
          spaceDb,
          fetchReceivedEmail: async (emailId) => {
            await reclaimLockAcquired;
            setTimeout(() => {
              releaseReclaimTx();
            }, 60);
            return {
              id: emailId,
              from: "blocked@other.example",
              to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
              subject: `B24 Replay Race ${uniq}`,
              html: "<p>Blocked sender while another worker reclaims lease.</p>",
            };
          },
        },
      );
      expect(raceReplay.outcome).toBe("fenced_out");

      const raceState = await spaceDb.client<
        { state: string; claim_token: string | null }[]
      >`
        select state, claim_token::text as claim_token
          from public.capture_events
         where id = ${raceEventId}::uuid
      `;
      expect(raceState[0]?.state).toBe("processing");
      expect(raceState[0]?.claim_token).toBe(raceNewClaim);
    } finally {
      await spaceDb.client`
        update public.spaces
           set settings = ${JSON.stringify(previousSettings ?? {})}::jsonb
         where id = ${spaceId}::uuid
      `;
    }
  });

  test("email replay selects the project alias from this Space's recipient address when fetched recipients include another Space first", async () => {
    const uniq = randomUUID().slice(0, 8);
    const spaceRow = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .then((rows) => rows[0]);
    if (!spaceRow) {
      throw new Error("Expected test space row");
    }

    const otherSlug =
      spaceRow.inboxSlug === "2222222222" ? "3333333333" : "2222222222";
    const alphaAlias = `alpha-${uniq}`;
    const betaAlias = `beta-${uniq}`;
    const claimToken = randomUUID();

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const alphaRows = await tx.execute(sql`
          insert into public.projects (space_id, name, email_alias)
          values (${spaceId}::uuid, ${`Alpha ${uniq}`}, ${alphaAlias})
          returning id::text as id
        `);
        const betaRows = await tx.execute(sql`
          insert into public.projects (space_id, name, email_alias)
          values (${spaceId}::uuid, ${`Beta ${uniq}`}, ${betaAlias})
          returning id::text as id
        `);
        const alphaId = String(Array.from(alphaRows)[0]?.id ?? "");
        const betaId = String(Array.from(betaRows)[0]?.id ?? "");
        const eventPayload = {
          kind: "email",
          emailId: `b24-multi-recipient-${uniq}`,
          from: "writer@example.com",
          to: [
            `${otherSlug}+${alphaAlias}@inbox.almetia.com`,
            `${spaceRow.inboxSlug}+${betaAlias}@inbox.almetia.com`,
          ],
          subject: `Multi-Space Recipient Replay ${uniq}`,
          attachments: [],
        };
        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'email', ${`b24-multi-recipient-${uniq}`}, 'db24mr', ${JSON.stringify(eventPayload)}::jsonb)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        return { alphaId, betaId, eventId };
      },
    );

    const replay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.eventId,
        claimToken,
      },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "writer@example.com",
          to: [
            `${otherSlug}+${alphaAlias}@inbox.almetia.com`,
            `${spaceRow.inboxSlug}+${betaAlias}@inbox.almetia.com`,
          ],
          subject: `Multi-Space Recipient Replay ${uniq}`,
          html: "<p>Route this document to beta, not alpha.</p>",
          attachments: [],
        }),
      },
    );
    expect(replay.outcome).toBe("completed");

    const rows = await spaceDb.client<
      { project_id: string | null; resolved_to_inbox: boolean }[]
    >`
      select result_summary->>'projectId' as project_id, resolved_to_inbox
        from public.capture_events
       where id = ${seeded.eventId}::uuid
    `;
    expect(rows[0]?.project_id).toBe(seeded.betaId);
    expect(rows[0]?.resolved_to_inbox).toBe(false);
  });

  test("replays telegram URL and plain-text Capture Events with #project-alias routing and cache_url dispatch [criterion:B25-CAPTURE-1]", async () => {
    const uniq = randomUUID().slice(0, 8);
    const alias = `tg-replay-${uniq}`;
    const urlClaim = randomUUID();
    const textClaim = randomUUID();

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const projRows = await tx.execute(sql`
          insert into public.projects (space_id, name, email_alias)
          values (${spaceId}::uuid, ${`TG Replay ${uniq}`}, ${alias})
          returning id::text as id
        `);
        const projectId = String(Array.from(projRows)[0]?.id ?? "");

        const urlPayload = {
          kind: "telegram_urls",
          updateId: 901001,
          chatId: 880001,
          messageId: 101,
          urls: [`https://example.com/tg-replay-${uniq}`],
          projectAlias: alias,
          attribution: null,
          sentAtIso: new Date().toISOString(),
        };
        const textPayload = {
          kind: "telegram_text",
          updateId: 901002,
          chatId: 880001,
          messageId: 102,
          text: `Telegram replayed passage ${uniq}`,
          projectAlias: alias,
          attribution: "Forwarded from Systems Digest (Telegram)",
          username: "tg_user",
          firstName: "Ada",
          sentAtIso: new Date().toISOString(),
        };

        const urlEvent = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'telegram', ${`telegram:update:901001-${uniq}`}, 'dtgu1', ${JSON.stringify(urlPayload)}::jsonb)
          returning id::text as id
        `);
        const textEvent = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'telegram', ${`telegram:update:901002-${uniq}`}, 'dtgt1', ${JSON.stringify(textPayload)}::jsonb)
          returning id::text as id
        `);
        const urlEventId = String(Array.from(urlEvent)[0]?.id ?? "");
        const textEventId = String(Array.from(textEvent)[0]?.id ?? "");

        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${urlEventId}::uuid, ${urlClaim}::uuid, 300)
        `);
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${textEventId}::uuid, ${textClaim}::uuid, 300)
        `);
        return { projectId, urlEventId, textEventId };
      },
    );

    const jobTransport = createInMemoryJobTransport();
    const urlReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.urlEventId,
        claimToken: urlClaim,
      },
      { spaceDb, jobTransport },
    );
    expect(urlReplay.outcome).toBe("completed");
    expect(
      jobTransport.runs.some((job) => job.taskId === "document.cache_url"),
    ).toBe(true);

    const textReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.textEventId,
        claimToken: textClaim,
      },
      { spaceDb, jobTransport },
    );
    expect(textReplay.outcome).toBe("completed");
    if (textReplay.outcome === "completed") {
      expect(textReplay.resultHighlightId).toBeDefined();
    }

    const attached = await spaceDb.client<{ cnt: number }[]>`
      select count(*)::integer as cnt
        from public.project_items
       where space_id = ${spaceId}::uuid
         and project_id = ${seeded.projectId}::uuid
         and deleted_at is null
    `;
    expect(attached[0]?.cnt).toBe(2);

    const outageClaim = randomUUID();
    const retryClaim = randomUUID();
    const outageEventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const payload = {
          kind: "telegram_urls",
          updateId: 901003,
          chatId: 880001,
          messageId: 103,
          urls: [`https://example.com/tg-replay-outage-${uniq}`],
          projectAlias: null,
          attribution: null,
          sentAtIso: new Date().toISOString(),
        };
        const rows = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'telegram', ${`telegram:update:901003-${uniq}`}, 'dtgu3', ${JSON.stringify(payload)}::jsonb)
          returning id::text as id
        `);
        const id = String(Array.from(rows)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${outageClaim}::uuid, 300)
        `);
        return id;
      },
    );

    const failingTransport = {
      async trigger() {
        throw new Error("Simulated replay dispatch outage");
      },
    };
    const failedReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: outageEventId,
        claimToken: outageClaim,
      },
      { spaceDb, jobTransport: failingTransport },
    );
    expect(failedReplay.outcome).toBe("failed");

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx.execute(sql`
          select id from public.claim_capture_retry(${spaceId}::uuid, ${outageEventId}::uuid, ${retryClaim}::uuid, 3, 300)
        `);
      },
    );
    const recoveredReplayTransport = createInMemoryJobTransport();
    const recoveredReplay = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: outageEventId,
        claimToken: retryClaim,
      },
      { spaceDb, jobTransport: recoveredReplayTransport },
    );
    expect(recoveredReplay.outcome).toBe("completed");
    expect(
      recoveredReplayTransport.runs.some(
        (job) => job.taskId === "document.cache_url",
      ),
    ).toBe(true);

    const priorUrl = `https://example.com/tg-replay-prior-failed-${uniq}`;
    const priorDocId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const rows = await tx.execute(sql`
          insert into public.documents (
            space_id, kind, title, canonical_url, reading_status, brain_status,
            fetch_status, fetch_error, fetch_attempts
          )
          values (
            ${spaceId}::uuid, 'web', 'Prior Failed Replay Doc', ${priorUrl},
            'inbox', 'none', 'failed', 'http_error: HTTP 500', 1
          )
          returning id::text as id
        `);
        return String(Array.from(rows)[0]?.id ?? "");
      },
    );
    const priorClaim1 = randomUUID();
    const priorClaim2 = randomUUID();
    const priorEventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const payload = {
          kind: "telegram_urls",
          updateId: 901004,
          chatId: 880001,
          messageId: 104,
          urls: [priorUrl],
          projectAlias: null,
          attribution: null,
          sentAtIso: new Date().toISOString(),
        };
        const rows = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'telegram', ${`telegram:update:901004-${uniq}`}, 'dtgu4', ${JSON.stringify(payload)}::jsonb)
          returning id::text as id
        `);
        const id = String(Array.from(rows)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${priorClaim1}::uuid, 300)
        `);
        return id;
      },
    );

    const priorFailReplay = await executeCaptureReplay(
      { spaceId, captureEventId: priorEventId, claimToken: priorClaim1 },
      { spaceDb, jobTransport: failingTransport },
    );
    expect(priorFailReplay.outcome).toBe("failed");

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx.execute(sql`
          select id from public.claim_capture_retry(${spaceId}::uuid, ${priorEventId}::uuid, ${priorClaim2}::uuid, 3, 300)
        `);
      },
    );
    const priorRecoverTransport = createInMemoryJobTransport();
    const priorOkReplay = await executeCaptureReplay(
      { spaceId, captureEventId: priorEventId, claimToken: priorClaim2 },
      { spaceDb, jobTransport: priorRecoverTransport },
    );
    expect(priorOkReplay.outcome).toBe("completed");
    const replayRun = priorRecoverTransport.runs.find(
      (job) =>
        job.taskId === "document.cache_url" &&
        job.payload.documentId === priorDocId,
    );
    expect(replayRun).toBeDefined();
    const { computeJobIdempotencyKey } = await import("@almetia/jobs");
    expect(replayRun?.idempotencyKey).not.toBe(
      computeJobIdempotencyKey("document.cache_url", {
        spaceId,
        documentId: priorDocId,
      }),
    );
  });

  test("replays google_play_books, pocket, and instapaper captures idempotently without dispatching bulk cache jobs", async () => {
    const uniq = Date.now();
    const gpbClaim = randomUUID();
    const pocketClaim = randomUUID();
    const instapaperClaim = randomUUID();

    const buildStoredDocxBase64 = (xml: string): string => {
      const nameBuf = Buffer.from("word/document.xml", "utf8");
      const dataBuf = Buffer.from(xml, "utf8");
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt32LE(dataBuf.length, 18);
      local.writeUInt32LE(dataBuf.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(local, 30);

      const central = Buffer.alloc(46 + nameBuf.length);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt32LE(dataBuf.length, 20);
      central.writeUInt32LE(dataBuf.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(0, 42);
      nameBuf.copy(central, 46);

      const offset = local.length + dataBuf.length;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(central.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([local, dataBuf, central, eocd]).toString("base64");
    };

    const gpbDocxBase64 =
      buildStoredDocxBase64(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Notes from "Replay GPB ${uniq}"</w:t></w:r></w:p>
          <w:p><w:r><w:t>Grace Hopper</w:t></w:r></w:p>
          <w:tbl><w:tr>
            <w:tc><w:p><w:r><w:t>A ship in port is safe, but that is not what ships are built for.</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>17</w:t></w:r></w:p></w:tc>
          </w:tr></w:tbl>
        </w:body>
      </w:document>`);
    const pocketCsv = [
      "title,url,time_added,tags,status",
      `"Replay Pocket Unread ${uniq}","https://replay-b30.example/pocket-${uniq}",1730001000,"queue","unread"`,
    ].join("\n");
    const instapaperCsv = [
      "URL,Title,Selection,Folder,Timestamp",
      `"https://replay-b30.example/insta-${uniq}","Replay Instapaper Folder ${uniq}","","Deep Reading",1730001100`,
    ].join("\n");

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [gpbUpload] = await tx
          .insert(captureUploads)
          .values({
            spaceId,
            provider: "google_play_books",
            filename: `replay-gpb-${uniq}.docx`,
            contentType:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            byteSize: Buffer.byteLength(gpbDocxBase64, "utf8"),
            sha256: createHash("sha256")
              .update(gpbDocxBase64, "utf8")
              .digest("hex"),
            contentText: gpbDocxBase64,
          })
          .returning({ id: captureUploads.id });
        const [pocketUpload] = await tx
          .insert(captureUploads)
          .values({
            spaceId,
            provider: "pocket",
            filename: `replay-pocket-${uniq}.csv`,
            contentType: "text/csv",
            byteSize: Buffer.byteLength(pocketCsv, "utf8"),
            sha256: createHash("sha256")
              .update(pocketCsv, "utf8")
              .digest("hex"),
            contentText: pocketCsv,
          })
          .returning({ id: captureUploads.id });
        if (gpbUpload === undefined || pocketUpload === undefined) {
          throw new Error("Failed to seed B30 replay uploads");
        }

        const insertEvent = async (
          provider: string,
          key: string,
          payload: Record<string, unknown>,
          claim: string,
          uploadId: string | null,
        ) => {
          const rows = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
            values (${spaceId}::uuid, ${provider}, ${key}, ${`digest-${key}`}, ${JSON.stringify(payload)}::jsonb, ${uploadId}::uuid)
            returning id::text as id
          `);
          const id = String(Array.from(rows)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claim}::uuid, 300)
          `);
          return id;
        };

        const gpbEventId = await insertEvent(
          "google_play_books",
          `b30-gpb-${uniq}`,
          {
            kind: "google_play_books",
            format: "docx",
            uploadId: gpbUpload.id,
          },
          gpbClaim,
          gpbUpload.id,
        );
        const pocketEventId = await insertEvent(
          "pocket",
          `b30-pocket-${uniq}`,
          { kind: "pocket", format: "csv", uploadId: pocketUpload.id },
          pocketClaim,
          pocketUpload.id,
        );
        const instapaperEventId = await insertEvent(
          "instapaper",
          `b30-insta-${uniq}`,
          { kind: "instapaper", format: "csv", contentText: instapaperCsv },
          instapaperClaim,
          null,
        );
        return { gpbEventId, pocketEventId, instapaperEventId };
      },
    );

    const transport = createInMemoryJobTransport();
    const gpbRes = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.gpbEventId, claimToken: gpbClaim },
      { spaceDb, jobTransport: transport },
    );
    const pocketRes = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.pocketEventId,
        claimToken: pocketClaim,
      },
      { spaceDb, jobTransport: transport },
    );
    const instaRes = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.instapaperEventId,
        claimToken: instapaperClaim,
      },
      { spaceDb, jobTransport: transport },
    );

    expect(gpbRes.outcome).toBe("completed");
    expect(pocketRes.outcome).toBe("completed");
    expect(instaRes.outcome).toBe("completed");
    expect(
      transport.runs.filter((run) => run.taskId === "document.cache_url"),
    ).toHaveLength(0);

    const persisted = await spaceDb.db
      .select({
        canonicalUrl: documents.canonicalUrl,
        readingStatus: documents.readingStatus,
        brainStatus: documents.brainStatus,
      })
      .from(documents)
      .where(eq(documents.spaceId, spaceId));
    const byUrl = new Map(persisted.map((row) => [row.canonicalUrl, row]));
    expect(
      byUrl.get(`https://replay-b30.example/pocket-${uniq}`),
    ).toMatchObject({
      readingStatus: "inbox",
      brainStatus: "none",
    });
    expect(byUrl.get(`https://replay-b30.example/insta-${uniq}`)).toMatchObject(
      {
        readingStatus: "later",
        brainStatus: "none",
      },
    );
  });

  test("clears deleted destinationProjectId on email replay when falling back to Inbox with staged embedded media", async () => {
    const uniq = Date.now();
    const claimToken = randomUUID();
    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .limit(1);
    if (spaceRow === undefined) {
      throw new Error("Expected Space inboxSlug");
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const idat = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0x42));
    const chunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const inlinePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", idat),
      chunk("IEND", Buffer.alloc(0)),
    ]);

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [proj] = await tx
          .insert(projects)
          .values({
            spaceId,
            name: `Deleted Email Dest ${uniq}`,
          })
          .returning({ id: projects.id });
        if (proj === undefined) throw new Error("Expected Project");
        const emailPayload = {
          kind: "email",
          emailId: `b07-deleted-dest-${uniq}`,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: `Deleted Dest Email ${uniq}`,
          html: '<p>See chart <img src="cid:chart@example" alt="Chart" /></p>',
          messageId: `<b07-deleted-dest-${uniq}@example.com>`,
          attachments: [
            {
              id: "att_cid_deleted_dest",
              filename: "chart.png",
              content_id: "<chart@example>",
              content_disposition: "inline",
              content_type: "image/png",
              content: inlinePng.toString("base64"),
            },
          ],
        };
        const inserted = await tx.execute(sql`
          insert into public.capture_events (
            space_id, provider, idempotency_key, payload_digest, payload,
            destination_project_id, fallback_to_inbox
          )
          values (
            ${spaceId}::uuid, 'email', ${`b07-deleted-dest-${uniq}`}, 'ddest1',
            ${JSON.stringify(emailPayload)}::jsonb, ${proj.id}::uuid, true
          )
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx
          .update(projects)
          .set({ deletedAt: new Date() })
          .where(eq(projects.id, proj.id));
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        return { eventId, deletedProjectId: proj.id };
      },
    );

    const out = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken },
      {
        spaceDb,
        mediaStorage: {
          uploadObject: async () => ({ ok: true as const }),
          deleteObject: async () => ({
            ok: true as const,
            alreadyAbsent: false,
          }),
        },
      },
    );
    expect(out.outcome).toBe("completed");

    const rows = await spaceDb.client<
      {
        readonly destination_project_id: string | null;
        readonly resolved_to_inbox: boolean;
      }[]
    >`
      select destination_project_id::text as destination_project_id, resolved_to_inbox
      from public.capture_events
      where id = ${seeded.eventId}::uuid
    `;
    expect(rows[0]?.resolved_to_inbox).toBe(true);
    expect(rows[0]?.destination_project_id).toBeNull();
  });

  test("email Capture Event replay fetches attachment list for entity-encoded cid images when initial metadata omits content and download_url", async () => {
    const uniq = randomUUID().slice(0, 8);
    const claimToken = randomUUID();
    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId));
    if (spaceRow?.inboxSlug == null) {
      throw new Error("Expected Space inboxSlug");
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), 0x24);
    for (let y = 0; y < 4; y += 1) {
      rawScanlines[y * (1 + 4 * 3)] = 0;
    }
    const idat = deflateSync(rawScanlines);
    const chunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", idat),
      chunk("IEND", Buffer.alloc(0)),
    ]);

    const emailPayload = {
      kind: "email",
      emailId: `b07-entity-cid-replay-${uniq}`,
      from: "editor@example.com",
      to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
      subject: `Entity CID Replay ${uniq}`,
      html: '<p>Before <img src="cid&#58;chart@example.test" alt="Chart"> after.</p>',
      messageId: `<b07-entity-cid-replay-${uniq}@example.com>`,
      attachments: [
        {
          id: "att_entity_cid_replay",
          filename: "chart.png",
          content_id: "<chart@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
        },
      ],
    };

    const eventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const inserted = await tx.execute(sql`
          insert into public.capture_events (
            space_id, provider, idempotency_key, payload_digest, payload
          )
          values (
            ${spaceId}::uuid, 'email', ${`b07-entity-cid-replay-${uniq}`}, 'ecid1',
            ${JSON.stringify(emailPayload)}::jsonb
          )
          returning id::text as id
        `);
        const id = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claimToken}::uuid, 300)
        `);
        return id;
      },
    );

    let attachmentListCalls = 0;
    const out = await executeCaptureReplay(
      { spaceId, captureEventId: eventId, claimToken },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: `Entity CID Replay ${uniq}`,
          html: '<p>Before <img src="cid&#58;chart@example.test" alt="Chart"> after.</p>',
          text: null,
          message_id: `<b07-entity-cid-replay-${uniq}@example.com>`,
          attachments: [
            {
              id: "att_entity_cid_replay",
              filename: "chart.png",
              content_id: "<chart@example.test>",
              content_disposition: "inline",
              content_type: "image/png",
            },
          ],
        }),
        fetchEmailAttachments: async () => {
          attachmentListCalls += 1;
          return [
            {
              id: "att_entity_cid_replay",
              filename: "chart.png",
              content_id: "<chart@example.test>",
              content_disposition: "inline",
              content_type: "image/png",
              content: validPng.toString("base64"),
            },
          ];
        },
        mediaStorage: {
          uploadObject: async () => ({ ok: true as const }),
          deleteObject: async () => ({
            ok: true as const,
            alreadyAbsent: false,
          }),
        },
      },
    );
    expect(out.outcome).toBe("completed");
    expect(attachmentListCalls).toBe(1);

    const [capRow] = await spaceDb.db
      .select({ resultDocumentId: captureEvents.resultDocumentId })
      .from(captureEvents)
      .where(eq(captureEvents.id, eventId));
    const [snap] = await spaceDb.db
      .select({
        id: documentSnapshots.id,
        markdownContent: documentSnapshots.markdownContent,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, capRow?.resultDocumentId ?? ""));
    expect(snap?.markdownContent).toMatch(
      /^Before !\[Chart\]\(almetia-media:[0-9a-f-]+\) after\.$/,
    );
  });

  test("email Capture Event replay preserves inline CID bytes when fetching the attachment list for another missing CID", async () => {
    const uniq = randomUUID().slice(0, 8);
    const claimToken = randomUUID();
    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId));
    if (spaceRow?.inboxSlug == null) {
      throw new Error("Expected Space inboxSlug");
    }

    const buildPng = (fill: number): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(4, 0);
      ihdr.writeUInt32BE(4, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), fill);
      for (let y = 0; y < 4; y += 1) {
        rawScanlines[y * (1 + 4 * 3)] = 0;
      }
      const idat = deflateSync(rawScanlines);
      const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
        return Buffer.concat([len, typeAndData, crcBuf]);
      };
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", idat),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    };
    const chartPng = buildPng(0x31);
    const sidePng = buildPng(0x42);

    const initialAttachments = [
      {
        id: "att_chart",
        filename: "chart.png",
        content_id: "<chart@example.test>",
        content_disposition: "inline",
        content_type: "image/png",
        content: chartPng.toString("base64"),
      },
      {
        id: "att_side",
        filename: "side.png",
        content_id: "<side@example.test>",
        content_disposition: "inline",
        content_type: "image/png",
      },
    ];
    const emailPayload = {
      kind: "email",
      emailId: `b07-merge-cid-replay-${uniq}`,
      from: "editor@example.com",
      to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
      subject: `Merge CID Replay ${uniq}`,
      html: '<p>Before <img src="cid&#58;chart@example.test" alt="Chart"> and <img src="cid&#58;side@example.test" alt="Side"> after.</p>',
      messageId: `<b07-merge-cid-replay-${uniq}@example.com>`,
      attachments: initialAttachments,
    };

    const eventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const inserted = await tx.execute(sql`
          insert into public.capture_events (
            space_id, provider, idempotency_key, payload_digest, payload
          )
          values (
            ${spaceId}::uuid, 'email', ${`b07-merge-cid-replay-${uniq}`}, 'mcid1',
            ${JSON.stringify(emailPayload)}::jsonb
          )
          returning id::text as id
        `);
        const id = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claimToken}::uuid, 300)
        `);
        return id;
      },
    );

    const downloadedUrls: string[] = [];
    const out = await executeCaptureReplay(
      { spaceId, captureEventId: eventId, claimToken },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: `Merge CID Replay ${uniq}`,
          html: emailPayload.html,
          text: null,
          message_id: emailPayload.messageId,
          attachments: initialAttachments,
        }),
        fetchEmailAttachments: async () => [
          {
            id: "att_chart",
            filename: "chart.png",
            content_id: "<chart@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            download_url: "https://files.example.test/chart-503.png",
          },
          {
            id: "att_side",
            filename: "side.png",
            content_id: "<side@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            download_url: "https://files.example.test/side.png",
          },
        ],
        downloadAttachmentBytes: async (url) => {
          downloadedUrls.push(url);
          if (url.endsWith("side.png")) {
            return sidePng;
          }
          throw new FetchFailed({
            url,
            code: "http_error",
            reason: "HTTP 503",
            retryable: true,
          });
        },
        mediaStorage: {
          uploadObject: async () => ({ ok: true as const }),
          deleteObject: async () => ({
            ok: true as const,
            alreadyAbsent: false,
          }),
        },
      },
    );
    expect(out.outcome).toBe("completed");
    expect(downloadedUrls).toEqual(["https://files.example.test/side.png"]);

    const [capRow] = await spaceDb.db
      .select({ resultDocumentId: captureEvents.resultDocumentId })
      .from(captureEvents)
      .where(eq(captureEvents.id, eventId));
    const [snap] = await spaceDb.db
      .select({
        id: documentSnapshots.id,
        markdownContent: documentSnapshots.markdownContent,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, capRow?.resultDocumentId ?? ""));
    expect(snap?.markdownContent).toMatch(
      /^Before !\[Chart\]\(almetia-media:[0-9a-f-]+\) and !\[Side\]\(almetia-media:[0-9a-f-]+\) after\.$/,
    );
  });

  test("email Capture Event replay keeps distinct inline and fetched CID bytes separate when repeated image.png filenames arrive out of order", async () => {
    const uniq = randomUUID().slice(0, 8);
    const claimToken = randomUUID();
    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId));
    if (spaceRow?.inboxSlug == null) {
      throw new Error("Expected Space inboxSlug");
    }

    const buildPng = (fill: number): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(4, 0);
      ihdr.writeUInt32BE(4, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), fill);
      for (let y = 0; y < 4; y += 1) {
        rawScanlines[y * (1 + 4 * 3)] = 0;
      }
      const idat = deflateSync(rawScanlines);
      const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
        return Buffer.concat([len, typeAndData, crcBuf]);
      };
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", idat),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    };
    const chartPng = buildPng(0x55);
    const sidePng = buildPng(0xaa);

    const initialAttachments = [
      {
        id: "att_chart",
        filename: "image.png",
        content_id: "<chart@example.test>",
        content_disposition: "inline",
        content_type: "image/png",
        content: chartPng.toString("base64"),
      },
      {
        id: "att_note",
        filename: "note.md",
        content_type: "text/markdown",
      },
    ];
    const emailPayload = {
      kind: "email",
      emailId: `b07-repeat-name-replay-${uniq}`,
      from: "editor@example.com",
      to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
      subject: `Repeated Filename Replay ${uniq}`,
      html: '<p>Before <img src="cid:chart@example.test" alt="Chart"> and <img src="cid:side@example.test" alt="Side"> after.</p>',
      messageId: `<b07-repeat-name-replay-${uniq}@example.com>`,
      attachments: initialAttachments,
    };

    const eventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const inserted = await tx.execute(sql`
          insert into public.capture_events (
            space_id, provider, idempotency_key, payload_digest, payload
          )
          values (
            ${spaceId}::uuid, 'email', ${`b07-repeat-name-replay-${uniq}`}, 'rn1',
            ${JSON.stringify(emailPayload)}::jsonb
          )
          returning id::text as id
        `);
        const id = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claimToken}::uuid, 300)
        `);
        return id;
      },
    );

    const downloadedUrls: string[] = [];
    const out = await executeCaptureReplay(
      { spaceId, captureEventId: eventId, claimToken },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: `Repeated Filename Replay ${uniq}`,
          html: emailPayload.html,
          text: null,
          message_id: emailPayload.messageId,
          attachments: initialAttachments,
        }),
        fetchEmailAttachments: async () => [
          {
            id: "att_side",
            filename: "image.png",
            content_id: "<side@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            download_url: "https://files.example.test/side.png",
          },
          {
            id: "att_chart",
            filename: "image.png",
            content_id: "<chart@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            download_url: "https://files.example.test/chart.png",
          },
          {
            id: "att_note",
            filename: "note.md",
            content_type: "text/markdown",
            download_url: "https://files.example.test/note.md",
          },
        ],
        downloadAttachmentBytes: async (url) => {
          downloadedUrls.push(url);
          if (url.endsWith("side.png")) {
            return sidePng;
          }
          if (url.endsWith("note.md")) {
            return Buffer.from("# Attached note\n\nBody text.", "utf8");
          }
          throw new FetchFailed({
            url,
            code: "http_error",
            reason: "HTTP 503",
            retryable: true,
          });
        },
        mediaStorage: {
          uploadObject: async () => ({ ok: true as const }),
          deleteObject: async () => ({
            ok: true as const,
            alreadyAbsent: false,
          }),
        },
      },
    );
    expect(out.outcome).toBe("completed");
    expect(downloadedUrls).not.toContain(
      "https://files.example.test/chart.png",
    );
    expect(downloadedUrls).toContain("https://files.example.test/side.png");

    const [capRow] = await spaceDb.db
      .select({ resultDocumentId: captureEvents.resultDocumentId })
      .from(captureEvents)
      .where(eq(captureEvents.id, eventId));
    const [snap] = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, capRow?.resultDocumentId ?? ""));
    const match =
      /^Before !\[Chart\]\(almetia-media:([0-9a-f-]+)\) and !\[Side\]\(almetia-media:([0-9a-f-]+)\) after\.$/.exec(
        snap?.markdownContent ?? "",
      );
    expect(match).not.toBeNull();
    expect(match?.[1]).not.toBe(match?.[2]);
  });

  test("email Capture Event replay preserves initial MIME type for extensionless attachments when fetched metadata has blank content_type", async () => {
    const uniq = randomUUID().slice(0, 8);
    const claimToken = randomUUID();
    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId));
    if (spaceRow?.inboxSlug == null) {
      throw new Error("Expected Space inboxSlug");
    }

    const reportName = `report-${uniq}`;
    const noteStem = `note-${uniq}`;
    const noteFile = `${noteStem}.md`;
    const initialAttachments = [
      {
        id: "att_report",
        filename: reportName,
        content_type: "text/plain",
        content: Buffer.from(
          "Extensionless plain text replay report.",
          "utf8",
        ).toString("base64"),
      },
      {
        id: "att_note",
        filename: noteFile,
        content_type: "text/markdown",
      },
    ];
    const emailPayload = {
      kind: "email",
      emailId: `b07-blank-mime-replay-${uniq}`,
      from: "editor@example.com",
      to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
      subject: `Blank MIME Replay ${uniq}`,
      html: "<p>Attached report and note.</p>",
      messageId: `<b07-blank-mime-replay-${uniq}@example.com>`,
      attachments: initialAttachments,
    };

    const eventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const inserted = await tx.execute(sql`
          insert into public.capture_events (
            space_id, provider, idempotency_key, payload_digest, payload
          )
          values (
            ${spaceId}::uuid, 'email', ${`b07-blank-mime-replay-${uniq}`}, 'bm1',
            ${JSON.stringify(emailPayload)}::jsonb
          )
          returning id::text as id
        `);
        const id = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claimToken}::uuid, 300)
        `);
        return id;
      },
    );

    const out = await executeCaptureReplay(
      { spaceId, captureEventId: eventId, claimToken },
      {
        spaceDb,
        fetchReceivedEmail: async (emailId) => ({
          id: emailId,
          from: "editor@example.com",
          to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
          subject: `Blank MIME Replay ${uniq}`,
          html: emailPayload.html,
          text: null,
          message_id: emailPayload.messageId,
          attachments: initialAttachments,
        }),
        fetchEmailAttachments: async () => [
          {
            id: "att_report",
            filename: reportName,
            content_type: "   ",
            download_url: "https://files.example.test/report",
          },
          {
            id: "att_note",
            filename: noteFile,
            content_type: "text/markdown",
            download_url: "https://files.example.test/note.md",
          },
        ],
        downloadAttachmentBytes: async (url) => {
          if (url.endsWith("note.md")) {
            return Buffer.from("Companion note body.", "utf8");
          }
          throw new Error(`Unexpected download: ${url}`);
        },
        mediaStorage: {
          uploadObject: async () => ({ ok: true as const }),
          deleteObject: async () => ({
            ok: true as const,
            alreadyAbsent: false,
          }),
        },
      },
    );
    expect(out.outcome).toBe("completed");

    const extractedDocs = await spaceDb.db
      .select({ title: documents.title })
      .from(documents)
      .where(
        sql`${documents.spaceId} = ${spaceId}::uuid and ${documents.title} in (${reportName}, ${noteStem})`,
      );
    expect(extractedDocs.map((row) => row.title).sort()).toEqual(
      [reportName, noteStem].sort(),
    );
  });

  test("email Capture Event replay requests html_format=cid from Resend Receiving API so live inline CID images are rehosted", async () => {
    const uniq = randomUUID().slice(0, 8);
    const claimToken = randomUUID();
    const [spaceRow] = await spaceDb.db
      .select({ inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.id, spaceId));
    if (spaceRow?.inboxSlug == null) {
      throw new Error("Expected Space inboxSlug");
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), 0x45);
    for (let y = 0; y < 4; y += 1) {
      rawScanlines[y * (1 + 4 * 3)] = 0;
    }
    const chunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const heroPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(rawScanlines)),
      chunk("IEND", Buffer.alloc(0)),
    ]);

    const emailId = `b07-html-format-cid-replay-${uniq}`;
    const emailPayload = {
      kind: "email",
      emailId,
      from: "editor@example.com",
      to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
      subject: `Live CID Replay ${uniq}`,
    };
    const eventId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const inserted = await tx.execute(sql`
          insert into public.capture_events (
            space_id, provider, idempotency_key, payload_digest, payload
          )
          values (
            ${spaceId}::uuid, 'email', ${emailId}, 'cidfmt1',
            ${JSON.stringify(emailPayload)}::jsonb
          )
          returning id::text as id
        `);
        const id = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claimToken}::uuid, 300)
        `);
        return id;
      },
    );

    const requestedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    Reflect.set(
      globalThis,
      "fetch",
      async (input: string | URL | Request): Promise<Response> => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        requestedUrls.push(url);
        const parsedUrl = new URL(url);
        if (parsedUrl.pathname.endsWith("/attachments")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "att_hero",
                  filename: "hero.png",
                  content_id: "<hero@example.test>",
                  content_disposition: "inline",
                  content_type: "image/png",
                  download_url: "https://files.example.test/hero.png",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const wantsCid = parsedUrl.searchParams.get("html_format") === "cid";
        const html = wantsCid
          ? '<p>See figure:</p><img src="cid:hero@example.test" alt="Hero Chart">'
          : `<p>See figure:</p><img src="data:image/png;base64,${heroPng.toString("base64")}" alt="Hero Chart">`;
        return new Response(
          JSON.stringify({
            id: emailId,
            from: "editor@example.com",
            to: [`${spaceRow.inboxSlug}@inbox.almetia.com`],
            subject: `Live CID Replay ${uniq}`,
            html,
            text: null,
            message_id: `<${emailId}@example.com>`,
            attachments: [
              {
                id: "att_hero",
                filename: "hero.png",
                content_id: "<hero@example.test>",
                content_disposition: "inline",
                content_type: "image/png",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    try {
      const out = await executeCaptureReplay(
        { spaceId, captureEventId: eventId, claimToken },
        {
          spaceDb,
          resendApiKey: "re_test_html_format_cid",
          downloadAttachmentBytes: async () => heroPng,
          mediaStorage: {
            uploadObject: async () => ({ ok: true as const }),
            deleteObject: async () => ({
              ok: true as const,
              alreadyAbsent: false,
            }),
          },
        },
      );
      expect(out.outcome).toBe("completed");
      expect(requestedUrls[0]).toBe(
        `https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}?html_format=cid`,
      );

      const [capRow] = await spaceDb.db
        .select({ resultDocumentId: captureEvents.resultDocumentId })
        .from(captureEvents)
        .where(eq(captureEvents.id, eventId));
      const [snap] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(
          eq(documentSnapshots.documentId, capRow?.resultDocumentId ?? ""),
        );
      expect(snap?.markdownContent).toMatch(
        /!\[Hero Chart\]\(almetia-media:[0-9a-f-]+\)/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("B09 page_as_seen creates and appends Snapshots with zero fetches, upgrades blocked_target, preserves Highlights and user titles, strips spoofed media, and dispatches rehost [control:b09-page-replay] [criterion:B09-REPLAY-1] [criterion:B09-REPLAY-2]", async () => {
    const uniq = `${Date.now()}-${randomUUID().slice(0, 6)}`;
    const url = `https://paywall.example.test/b09-article-${uniq}`;
    const uploadedMediaId = randomUUID();
    const victimMediaId = randomUUID();
    let fetchCalls = 0;
    const throwingWebFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => {
        fetchCalls += 1;
        throw new Error("page_as_seen must never fetch remote HTML");
      },
    });
    const transport = createInMemoryJobTransport();

    const [proj] = await spaceDb.db
      .insert(projects)
      .values({ spaceId, name: `B09 Proj ${uniq}` })
      .returning({ id: projects.id });
    if (proj === undefined) throw new Error("Expected Project");

    await spaceDb.client`
      insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
      values (${uploadedMediaId}::uuid, ${spaceId}::uuid, ${`${spaceId}/${uploadedMediaId}`}, ${createHash("sha256").update(`b09-hero-${uniq}`).digest("hex")}, 'image/png', 120, 10, 10, 'clip', 'ready')
    `;

    const html1 = `<!doctype html>
      <html>
        <head><title>Paywalled Deep Dive</title></head>
        <body>
          <article>
            <h1>Paywalled Deep Dive</h1>
            <p>First paragraph of authenticated paywalled research with detailed analysis and enough words for Defuddle extraction.</p>
            <p><img src="https://paywall.example.test/hero.png" srcset="https://paywall.example.test/hero-2x.png 2x" alt="Uploaded Hero"></p>
            <p><img src="almetia-media:${victimMediaId}" data-almetia-media="${victimMediaId}" alt="Spoofed"><script>alert(1)</script></p>
            <figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 90" width="180" height="90"><title>diagram.svg</title><rect width="180" height="90" fill="#ffffff"/><text x="90" y="50" text-anchor="middle">Flow</text></svg></figure>
            <p><img src="https://cdn.example.test/remote-chart.jpg" alt="Remote Chart"></p>
          </article>
        </body>
      </html>`;

    const claim1 = randomUUID();
    const seeded1 = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [upload] = await tx
          .insert(captureUploads)
          .values({
            spaceId,
            provider: "web_clip",
            filename: "page.html",
            contentType: "text/html",
            byteSize: Buffer.byteLength(html1, "utf8"),
            sha256: createHash("sha256").update(html1, "utf8").digest("hex"),
            contentText: html1,
          })
          .returning({ id: captureUploads.id });
        if (upload === undefined) throw new Error("Expected capture upload");
        const payload = {
          kind: "web_clip",
          mode: "page_as_seen",
          url,
          title: "Fallback Title",
          readingStatus: "inbox",
          requestedProjectId: proj.id,
          fallbackToInbox: true,
          uploadedMedia: [
            {
              sourceUrl: "https://paywall.example.test/hero.png",
              mediaId: uploadedMediaId,
            },
          ],
          remoteMediaUrls: [
            "https://cdn.example.test/remote-chart.jpg",
            "https://non-dom.example.test/unused.png",
          ],
        };
        const res = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id, destination_project_id)
          values (${spaceId}::uuid, 'web_clip', ${`b09-page-1-${uniq}`}, ${`d1-${uniq}`}, ${JSON.stringify(payload)}::jsonb, ${upload.id}::uuid, ${proj.id}::uuid)
          returning id::text as id
        `);
        const eventId = String(Array.from(res)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claim1}::uuid, 300)
        `);
        return { eventId };
      },
    );

    const out1 = await executeCaptureReplay(
      { spaceId, captureEventId: seeded1.eventId, claimToken: claim1 },
      {
        spaceDb,
        webFetchLayer: throwingWebFetchLayer,
        jobTransport: transport,
        mediaStorage: {
          uploadObject: async () => ({ ok: true as const }),
          deleteObject: async () => ({
            ok: true as const,
            alreadyAbsent: false,
          }),
        },
      },
    );
    expect(out1.outcome).toBe("completed");
    expect(fetchCalls).toBe(0);
    if (
      out1.outcome !== "completed" ||
      out1.resultDocumentId === undefined ||
      out1.resultDocumentId === null
    ) {
      throw new Error("Expected completed page_as_seen replay");
    }
    const docId = out1.resultDocumentId;

    const [docAfter1] = await spaceDb.db
      .select()
      .from(documents)
      .where(eq(documents.id, docId));
    expect(docAfter1?.fetchStatus).toBe("ready");
    expect(docAfter1?.fetchError).toBeNull();

    const snapsAfter1 = await spaceDb.db
      .select()
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, docId));
    expect(snapsAfter1).toHaveLength(1);
    const snap1 = snapsAfter1[0];
    expect(snap1?.extractedWith).toBe("defuddle_dom");
    expect(snap1?.markdownContent).toContain(
      `almetia-media:${uploadedMediaId}`,
    );
    expect(snap1?.markdownContent).toContain(
      "https://cdn.example.test/remote-chart.jpg",
    );
    expect(snap1?.markdownContent).not.toContain(victimMediaId);
    expect(snap1?.markdownContent).not.toContain("alert(1)");
    expect(snap1?.markdownContent).not.toContain("non-dom.example.test");
    expect(snap1?.markdownContent).not.toContain("hero-2x.png");
    expect(snap1?.sanitizedHtml).toContain(
      `data-almetia-media="${uploadedMediaId}"`,
    );
    expect(snap1?.sanitizedHtml).not.toContain(victimMediaId);
    expect(snap1?.sanitizedHtml).not.toContain("<script");

    const linksAfter1 = await spaceDb.db
      .select({ mediaId: documentMediaLinks.mediaId })
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.documentId, docId));
    expect(linksAfter1.map((l) => l.mediaId)).toContain(uploadedMediaId);
    expect(linksAfter1.length).toBeGreaterThanOrEqual(2);

    const memberships = await spaceDb.db
      .select({ projectId: projectItems.projectId })
      .from(projectItems)
      .where(eq(projectItems.documentId, docId));
    expect(memberships.map((m) => m.projectId)).toContain(proj.id);

    const rehostRuns1 = transport.runs.filter(
      (r) =>
        r.taskId === "document.rehost_media" && r.payload.documentId === docId,
    );
    expect(rehostRuns1).toHaveLength(1);

    await spaceDb.client`
      update public.documents
         set title = 'User Custom Title',
             brain_status = 'evergreen',
             reading_status = 'later',
             reading_progress = 0.72,
             fetch_status = 'failed',
             fetch_error = 'blocked_target',
             metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{titleSource}', '"user"'::jsonb)
       where id = ${docId}::uuid
    `;
    const highlightText = "First paragraph of authenticated paywalled research";
    const [hl] = await spaceDb.db
      .insert(highlights)
      .values({
        spaceId,
        documentId: docId,
        text: highlightText,
        contentHash: createHash("sha256").update(`hl-${uniq}`).digest("hex"),
      })
      .returning({ id: highlights.id });
    if (hl === undefined) throw new Error("Expected highlight");
    await spaceDb.db.insert(chunks).values({
      spaceId,
      documentId: docId,
      highlightId: hl.id,
      chunkIndex: 0,
      content: highlightText,
      anchor: { kind: "highlight" },
    });

    const html2 = `<!doctype html>
      <html>
        <head><title>Updated Page Title</title></head>
        <body>
          <article>
            <h1>Updated Page Title</h1>
            <p>Second clip revision saved with clean prose and zero external images so no rehost job is dispatched.</p>
          </article>
        </body>
      </html>`;
    const claim2 = randomUUID();
    const seeded2 = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [upload] = await tx
          .insert(captureUploads)
          .values({
            spaceId,
            provider: "web_clip",
            filename: "page.html",
            contentType: "text/html",
            byteSize: Buffer.byteLength(html2, "utf8"),
            sha256: createHash("sha256").update(html2, "utf8").digest("hex"),
            contentText: html2,
          })
          .returning({ id: captureUploads.id });
        if (upload === undefined) throw new Error("Expected second upload");
        const payload = {
          kind: "web_clip",
          mode: "page_as_seen",
          url,
          readingStatus: "inbox",
          fallbackToInbox: true,
          uploadedMedia: [],
          remoteMediaUrls: [],
        };
        const res = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
          values (${spaceId}::uuid, 'web_clip', ${`b09-page-2-${uniq}`}, ${`d2-${uniq}`}, ${JSON.stringify(payload)}::jsonb, ${upload.id}::uuid)
          returning id::text as id
        `);
        const eventId = String(Array.from(res)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claim2}::uuid, 300)
        `);
        return { eventId };
      },
    );

    const out2 = await executeCaptureReplay(
      { spaceId, captureEventId: seeded2.eventId, claimToken: claim2 },
      {
        spaceDb,
        webFetchLayer: throwingWebFetchLayer,
        jobTransport: transport,
      },
    );
    expect(out2.outcome).toBe("completed");
    if (out2.outcome === "completed") {
      expect(out2.resultDocumentId).toBe(docId);
    }
    expect(fetchCalls).toBe(0);

    const [docAfter2] = await spaceDb.db
      .select()
      .from(documents)
      .where(eq(documents.id, docId));
    expect(docAfter2?.fetchStatus).toBe("ready");
    expect(docAfter2?.fetchError).toBeNull();
    expect(docAfter2?.title).toBe("User Custom Title");
    expect(docAfter2?.brainStatus).toBe("evergreen");
    expect(docAfter2?.readingStatus).toBe("later");
    expect(docAfter2?.readingProgress).toBeCloseTo(0.72, 2);

    const snapsAfter2 = await spaceDb.db
      .select()
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, docId));
    expect(snapsAfter2).toHaveLength(2);

    const liveHighlightChunks = await spaceDb.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(
        and(
          eq(chunks.documentId, docId),
          isNotNull(chunks.highlightId),
          isNull(chunks.deletedAt),
        ),
      );
    expect(liveHighlightChunks).toHaveLength(1);

    const liveDocChunks = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(
        and(
          eq(chunks.documentId, docId),
          isNull(chunks.highlightId),
          isNull(chunks.noteId),
          isNull(chunks.deletedAt),
        ),
      );
    expect(
      liveDocChunks.some((c) => c.content.includes("Second clip revision")),
    ).toBe(true);

    const rehostRuns2 = transport.runs.filter(
      (r) =>
        r.taskId === "document.rehost_media" && r.payload.documentId === docId,
    );
    expect(rehostRuns2).toHaveLength(1);
  });

  test("B09 page_as_seen enforces 200-media cap under lock and drops foreign, pending, or expired uploadedMedia without failing text save [criterion:B09-REPLAY-3]", async () => {
    const uniq = `${Date.now()}-${randomUUID().slice(0, 6)}`;
    const OTHER_USER = "aaaa8199-1111-4111-8111-111111111111";
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${OTHER_USER}, ${`b09-other-${uniq}@almetia.test`})
      on conflict (id) do nothing
    `;
    try {
      const [otherSpace] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, OTHER_USER));
      if (otherSpace === undefined) throw new Error("Expected other Space");

      const url = `https://cap.example.test/b09-200cap-${uniq}`;
      const [doc] = await spaceDb.db
        .insert(documents)
        .values({
          spaceId,
          kind: "web",
          title: "Cap Doc",
          canonicalUrl: url,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
        })
        .returning({ id: documents.id });
      if (doc === undefined) throw new Error("Expected cap doc");

      const [existingSnap] = await spaceDb.db
        .insert(documentSnapshots)
        .values({
          spaceId,
          documentId: doc.id,
          markdownContent: "Initial body",
          sanitizedHtml: "<p>Initial body</p>",
          extractedWith: "defuddle",
          contentHash: createHash("sha256")
            .update(`init-${uniq}`)
            .digest("hex"),
        })
        .returning({ id: documentSnapshots.id });
      if (existingSnap === undefined) throw new Error("Expected initial snap");

      const existingIds: string[] = [];
      for (let i = 0; i < 199; i += 1) {
        const mediaId = randomUUID();
        existingIds.push(mediaId);
        await spaceDb.client`
          insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
          values (${mediaId}::uuid, ${spaceId}::uuid, ${`${spaceId}/${mediaId}`}, ${createHash("sha256").update(`cap-existing-${uniq}-${i}`).digest("hex")}, 'image/png', 64, 8, 8, 'clip', 'ready')
        `;
        await spaceDb.client`
          insert into public.document_media_links (space_id, media_id, document_id, snapshot_id)
          values (${spaceId}::uuid, ${mediaId}::uuid, ${doc.id}::uuid, ${existingSnap.id}::uuid)
        `;
      }

      const foreignMediaId = randomUUID();
      const pendingMediaId = randomUUID();
      const expiredMediaId = randomUUID();
      const newMediaIds = Array.from({ length: 5 }, () => randomUUID());

      await spaceDb.client`
        insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
        values (${foreignMediaId}::uuid, ${otherSpace.id}::uuid, ${`${otherSpace.id}/${foreignMediaId}`}, ${createHash("sha256").update(`cap-foreign-${uniq}`).digest("hex")}, 'image/png', 64, 8, 8, 'clip', 'ready')
      `;
      await spaceDb.client`
        insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status, expires_at)
        values
          (${pendingMediaId}::uuid, ${spaceId}::uuid, ${`${spaceId}/${pendingMediaId}`}, null, 'image/png', 64, null, null, 'clip', 'pending', now() + interval '1 hour'),
          (${expiredMediaId}::uuid, ${spaceId}::uuid, ${`${spaceId}/${expiredMediaId}`}, ${createHash("sha256").update(`cap-expired-${uniq}`).digest("hex")}, 'image/png', 64, 8, 8, 'clip', 'ready', now() - interval '10 minutes')
      `;
      for (let i = 0; i < newMediaIds.length; i += 1) {
        const id = newMediaIds[i] ?? "";
        await spaceDb.client`
          insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
          values (${id}::uuid, ${spaceId}::uuid, ${`${spaceId}/${id}`}, ${createHash("sha256").update(`cap-new-${uniq}-${i}`).digest("hex")}, 'image/png', 64, 8, 8, 'clip', 'ready')
        `;
      }

      const html = `<!doctype html><html><body><article><h1>Media Cap Article</h1>
        <p>Preserved article text survives even when media items are dropped at replay.</p>
        <p><img src="https://cap.example.test/foreign.png" alt="Foreign"></p>
        <p><img src="https://cap.example.test/pending.png" alt="Pending"></p>
        <p><img src="https://cap.example.test/expired.png" alt="Expired"></p>
        ${newMediaIds.map((_id, idx) => `<p><img src="https://cap.example.test/new-${idx}.png" alt="New ${idx}"></p>`).join("\n")}
      </article></body></html>`;

      const claimToken = randomUUID();
      const eventId = await withSpaceTransaction(
        spaceDb,
        { userId: USER_ID, role: "authenticated" },
        async (tx) => {
          const [upload] = await tx
            .insert(captureUploads)
            .values({
              spaceId,
              provider: "web_clip",
              filename: "page.html",
              contentType: "text/html",
              byteSize: Buffer.byteLength(html, "utf8"),
              sha256: createHash("sha256").update(html, "utf8").digest("hex"),
              contentText: html,
            })
            .returning({ id: captureUploads.id });
          if (upload === undefined) throw new Error("Expected upload");
          const payload = {
            kind: "web_clip",
            mode: "page_as_seen",
            url,
            readingStatus: "inbox",
            fallbackToInbox: true,
            uploadedMedia: [
              {
                sourceUrl: "https://cap.example.test/foreign.png",
                mediaId: foreignMediaId,
              },
              {
                sourceUrl: "https://cap.example.test/pending.png",
                mediaId: pendingMediaId,
              },
              {
                sourceUrl: "https://cap.example.test/expired.png",
                mediaId: expiredMediaId,
              },
              ...newMediaIds.map((mediaId, idx) => ({
                sourceUrl: `https://cap.example.test/new-${idx}.png`,
                mediaId,
              })),
            ],
            remoteMediaUrls: [],
          };
          const res = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
            values (${spaceId}::uuid, 'web_clip', ${`b09-cap-${uniq}`}, ${`dcap-${uniq}`}, ${JSON.stringify(payload)}::jsonb, ${upload.id}::uuid)
            returning id::text as id
          `);
          const id = String(Array.from(res)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claimToken}::uuid, 300)
          `);
          return id;
        },
      );

      const out = await executeCaptureReplay(
        { spaceId, captureEventId: eventId, claimToken },
        { spaceDb },
      );
      expect(out.outcome).toBe("completed");

      const [distinctCount] = await spaceDb.client<
        { readonly count: number }[]
      >`
        select count(distinct media_id)::integer as count
        from public.document_media_links
        where space_id = ${spaceId}::uuid and document_id = ${doc.id}::uuid
      `;
      expect(distinctCount?.count).toBe(200);

      const snaps = await spaceDb.db
        .select()
        .from(documentSnapshots)
        .where(eq(documentSnapshots.documentId, doc.id));
      const latestSnap = snaps.find((s) => s.id !== existingSnap.id);
      expect(latestSnap).toBeDefined();
      expect(latestSnap?.markdownContent).toContain("Preserved article text");
      const admittedNewId = newMediaIds[0] ?? "";
      expect(latestSnap?.markdownContent).toContain(
        `almetia-media:${admittedNewId}`,
      );
      expect(latestSnap?.sanitizedHtml).toContain(
        `data-almetia-media="${admittedNewId}"`,
      );

      for (const droppedId of [
        foreignMediaId,
        pendingMediaId,
        expiredMediaId,
        ...newMediaIds.slice(1),
      ]) {
        expect(latestSnap?.markdownContent).not.toContain(droppedId);
        expect(latestSnap?.sanitizedHtml).not.toContain(droppedId);
      }
    } finally {
      await spaceDb.client`delete from auth.users where id = ${OTHER_USER}`;
    }
  });

  test("B09 page_as_seen handles concurrent first-time clips for the same canonical_url cleanly [criterion:B09-REPLAY-4]", async () => {
    const uniq = `${Date.now()}-${randomUUID().slice(0, 6)}`;
    const url = `https://race.example.test/concurrent-${uniq}`;
    const htmlA = `<html><head><title>Concurrent Clip</title></head><body><article><h1>Concurrent Clip</h1><p>Concurrent writer A captured this full page article cleanly without network fetches.</p></article></body></html>`;
    const htmlB = `<html><head><title>Concurrent Clip</title></head><body><article><h1>Concurrent Clip</h1><p>Concurrent writer B captured a second snapshot of the same canonical URL cleanly.</p></article></body></html>`;
    const claimA = randomUUID();
    const claimB = randomUUID();

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const seedOne = async (suffix: string, html: string, claim: string) => {
          const [upload] = await tx
            .insert(captureUploads)
            .values({
              spaceId,
              provider: "web_clip",
              filename: "page.html",
              contentType: "text/html",
              byteSize: Buffer.byteLength(html, "utf8"),
              sha256: createHash("sha256").update(html, "utf8").digest("hex"),
              contentText: html,
            })
            .returning({ id: captureUploads.id });
          if (upload === undefined) throw new Error("Expected race upload");
          const payload = {
            kind: "web_clip",
            mode: "page_as_seen",
            url,
            readingStatus: "inbox",
            fallbackToInbox: true,
            uploadedMedia: [],
            remoteMediaUrls: [],
          };
          const res = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
            values (${spaceId}::uuid, 'web_clip', ${`b09-race-${suffix}-${uniq}`}, ${`drace-${suffix}-${uniq}`}, ${JSON.stringify(payload)}::jsonb, ${upload.id}::uuid)
            returning id::text as id
          `);
          const eventId = String(Array.from(res)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claim}::uuid, 300)
          `);
          return eventId;
        };
        return {
          eventA: await seedOne("a", htmlA, claimA),
          eventB: await seedOne("b", htmlB, claimB),
        };
      },
    );

    const [resA, resB] = await Promise.all([
      executeCaptureReplay(
        { spaceId, captureEventId: seeded.eventA, claimToken: claimA },
        { spaceDb },
      ),
      executeCaptureReplay(
        { spaceId, captureEventId: seeded.eventB, claimToken: claimB },
        { spaceDb },
      ),
    ]);
    expect(resA.outcome).toBe("completed");
    expect(resB.outcome).toBe("completed");
    if (resA.outcome !== "completed" || resB.outcome !== "completed") {
      throw new Error(
        "Expected both concurrent page_as_seen clips to complete",
      );
    }
    expect(resA.resultDocumentId).toBe(resB.resultDocumentId);

    const docs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(eq(documents.spaceId, spaceId), eq(documents.canonicalUrl, url)),
      );
    expect(docs).toHaveLength(1);

    const snaps = await spaceDb.db
      .select({ id: documentSnapshots.id })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, docs[0]?.id ?? ""));
    expect(snaps).toHaveLength(2);
  });

  test("B09 handles upload_purged with zero fetches, keeps url_only and legacy web_clip on executeCacheDocumentUrl, and fails lapsed Spaces cleanly [criterion:B09-REPLAY-5]", async () => {
    const uniq = `${Date.now()}-${randomUUID().slice(0, 6)}`;
    let fetchCount = 0;
    const countingFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => {
        fetchCount += 1;
        return "<html><head><title>Fetched URL</title></head><body><article><h1>Fetched URL</h1><p>This url_only or legacy web_clip fetched cleanly over the network with sufficient prose.</p></article></body></html>";
      },
    });

    const purgedClaim = randomUUID();
    const urlOnlyClaim = randomUUID();
    const legacyClaim = randomUUID();
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const seedEvent = async (
          key: string,
          payload: Record<string, unknown>,
          claim: string,
        ) => {
          const res = await tx.execute(sql`
            insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
            values (${spaceId}::uuid, 'web_clip', ${key}, ${`d-${key}`}, ${JSON.stringify(payload)}::jsonb)
            returning id::text as id
          `);
          const id = String(Array.from(res)[0]?.id ?? "");
          await tx.execute(sql`
            select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claim}::uuid, 300)
          `);
          return id;
        };
        return {
          purgedEvent: await seedEvent(
            `b09-purged-${uniq}`,
            {
              kind: "web_clip",
              mode: "page_as_seen",
              url: `https://purged.example.test/${uniq}`,
              readingStatus: "inbox",
              fallbackToInbox: true,
            },
            purgedClaim,
          ),
          urlOnlyEvent: await seedEvent(
            `b09-urlonly-${uniq}`,
            {
              kind: "web_clip",
              mode: "url_only",
              url: `https://urlonly.example.test/${uniq}`,
              readingStatus: "inbox",
              fallbackToInbox: true,
            },
            urlOnlyClaim,
          ),
          legacyEvent: await seedEvent(
            `b09-legacy-${uniq}`,
            {
              kind: "web_clip",
              url: `https://legacy.example.test/${uniq}`,
              readingStatus: "inbox",
              fallbackToInbox: true,
            },
            legacyClaim,
          ),
        };
      },
    );

    const purgedOut = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.purgedEvent, claimToken: purgedClaim },
      { spaceDb, webFetchLayer: countingFetchLayer },
    );
    expect(purgedOut.outcome).toBe("failed");
    if (purgedOut.outcome === "failed") {
      expect(purgedOut.errorCode).toBe("upload_purged");
    }
    expect(fetchCount).toBe(0);

    const urlOnlyOut = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.urlOnlyEvent,
        claimToken: urlOnlyClaim,
      },
      { spaceDb, webFetchLayer: countingFetchLayer },
    );
    expect(urlOnlyOut.outcome).toBe("completed");
    expect(fetchCount).toBe(1);

    const legacyOut = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.legacyEvent, claimToken: legacyClaim },
      { spaceDb, webFetchLayer: countingFetchLayer },
    );
    expect(legacyOut.outcome).toBe("completed");
    expect(fetchCount).toBe(2);

    const LAPSED_USER = "aaaa8198-1111-4111-8111-111111111111";
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${LAPSED_USER}, ${`b09-lapsed-${uniq}@almetia.test`})
      on conflict (id) do nothing
    `;
    try {
      const [lapsedSpace] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, LAPSED_USER));
      if (lapsedSpace === undefined) throw new Error("Expected lapsed Space");

      const lapsedHtml = `<html><body><article><h1>Lapsed</h1><p>Must not persist.</p></article></body></html>`;
      const lapsedClaim = randomUUID();
      const [lapsedUpload] = await spaceDb.db
        .insert(captureUploads)
        .values({
          spaceId: lapsedSpace.id,
          provider: "web_clip",
          filename: "page.html",
          contentType: "text/html",
          byteSize: Buffer.byteLength(lapsedHtml, "utf8"),
          sha256: createHash("sha256").update(lapsedHtml, "utf8").digest("hex"),
          contentText: lapsedHtml,
        })
        .returning({ id: captureUploads.id });
      const lapsedPayload = {
        kind: "web_clip",
        mode: "page_as_seen",
        url: `https://lapsed.example.test/${uniq}`,
        readingStatus: "inbox",
        fallbackToInbox: true,
      };
      const [lapsedEvent] = await spaceDb.client<{ readonly id: string }[]>`
        insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id, state, claim_token, lease_expires_at)
        values (${lapsedSpace.id}::uuid, 'web_clip', ${`b09-lapsed-${uniq}`}, ${`dlapsed-${uniq}`}, ${JSON.stringify(lapsedPayload)}::jsonb, ${lapsedUpload?.id ?? null}::uuid, 'processing', ${lapsedClaim}::uuid, now() + interval '5 minutes')
        returning id::text as id
      `;
      await spaceDb.client`
        update public.spaces
           set plan = 'lapsed', trial_ends_at = now() - interval '2 days'
         where id = ${lapsedSpace.id}::uuid
      `;

      let storageUploads = 0;
      const lapsedOut = await executeCaptureReplay(
        {
          spaceId: lapsedSpace.id,
          captureEventId: lapsedEvent?.id ?? "",
          claimToken: lapsedClaim,
        },
        {
          spaceDb,
          mediaStorage: {
            uploadObject: async () => {
              storageUploads += 1;
              return { ok: true as const };
            },
            deleteObject: async () => ({
              ok: true as const,
              alreadyAbsent: false,
            }),
          },
        },
      );
      expect(lapsedOut.outcome).toBe("failed");
      if (lapsedOut.outcome === "failed") {
        expect(lapsedOut.errorCode).toBe("space_lapsed");
      }
      expect(storageUploads).toBe(0);

      const lapsedDocs = await spaceDb.db
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.spaceId, lapsedSpace.id));
      expect(lapsedDocs).toHaveLength(0);
    } finally {
      await spaceDb.client`delete from auth.users where id = ${LAPSED_USER}`;
    }
  });

  test("B09 page_as_seen uses preserved pageUrl for relative images while keeping canonicalUrl for Document identity [criterion:B09-REPLAY-1]", async () => {
    const uniq = `${Date.now()}-${randomUUID().slice(0, 6)}`;
    const canonicalUrl = `https://trailing.example.test/articles-${uniq}`;
    const pageUrl = `${canonicalUrl}/`;
    const uploadedMediaId = randomUUID();
    const transport = createInMemoryJobTransport();

    await spaceDb.client`
      insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
      values (${uploadedMediaId}::uuid, ${spaceId}::uuid, ${`${spaceId}/${uploadedMediaId}`}, ${createHash("sha256").update(`b09-trailing-${uniq}`).digest("hex")}, 'image/png', 120, 10, 10, 'clip', 'ready')
    `;

    const html = `<!doctype html>
      <html>
        <head><title>Trailing Directory Article</title></head>
        <body>
          <article>
            <h1>Trailing Directory Article</h1>
            <p>Directory pages without a base tag must resolve relative images inside their own directory rather than the parent root.</p>
            <p><img src="diagram.png" alt="Uploaded diagram"></p>
            <p><img src="remote.png" alt="Remote diagram"></p>
          </article>
        </body>
      </html>`;

    const claim = randomUUID();
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [upload] = await tx
          .insert(captureUploads)
          .values({
            spaceId,
            provider: "web_clip",
            filename: "page.html",
            contentType: "text/html",
            byteSize: Buffer.byteLength(html, "utf8"),
            sha256: createHash("sha256").update(html, "utf8").digest("hex"),
            contentText: html,
          })
          .returning({ id: captureUploads.id });
        if (upload === undefined) throw new Error("Expected capture upload");
        const payload = {
          kind: "web_clip",
          mode: "page_as_seen",
          url: canonicalUrl,
          pageUrl,
          readingStatus: "inbox",
          fallbackToInbox: true,
          uploadedMedia: [
            {
              sourceUrl: `${pageUrl}diagram.png`,
              mediaId: uploadedMediaId,
            },
          ],
          remoteMediaUrls: [`${pageUrl}remote.png`],
        };
        const res = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
          values (${spaceId}::uuid, 'web_clip', ${`b09-trailing-${uniq}`}, ${`dtrail-${uniq}`}, ${JSON.stringify(payload)}::jsonb, ${upload.id}::uuid)
          returning id::text as id
        `);
        const eventId = String(Array.from(res)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claim}::uuid, 300)
        `);
        return { eventId };
      },
    );

    const out = await executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken: claim },
      { spaceDb, jobTransport: transport },
    );
    expect(out.outcome).toBe("completed");
    if (
      out.outcome !== "completed" ||
      out.resultDocumentId === undefined ||
      out.resultDocumentId === null
    ) {
      throw new Error("Expected completed trailing-slash page_as_seen replay");
    }

    const [docRow] = await spaceDb.db
      .select({ canonicalUrl: documents.canonicalUrl })
      .from(documents)
      .where(eq(documents.id, out.resultDocumentId));
    expect(docRow?.canonicalUrl).toBe(canonicalUrl);

    const [snap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, out.resultDocumentId));
    expect(snap?.markdownContent).toContain(
      `![Uploaded diagram](almetia-media:${uploadedMediaId})`,
    );
    expect(snap?.markdownContent).toContain(
      `![Remote diagram](${pageUrl}remote.png)`,
    );
    expect(snap?.sanitizedHtml).toContain(
      `data-almetia-media="${uploadedMediaId}"`,
    );
    expect(snap?.sanitizedHtml).toContain(
      `data-almetia-retry-url="${pageUrl}remote.png"`,
    );
  });

  test("rolls back image capture replay writes when a Capture Event is discarded before completion commits", async () => {
    const uniq = Date.now();
    const claimToken = randomUUID();
    const mediaId = randomUUID();
    const fencedTitle = `Fenced Image Replay ${uniq}`;

    await spaceDb.db.insert(documentMedia).values({
      id: mediaId,
      spaceId,
      storageKey: `${spaceId}/${mediaId}`,
      contentHash: createHash("sha256")
        .update(`fenced-img-${uniq}`)
        .digest("hex"),
      mimeType: "image/png",
      byteSize: 128,
      width: 4,
      height: 4,
      origin: "share",
      status: "ready",
    });

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [proj] = await tx
          .insert(projects)
          .values({
            spaceId,
            name: `Fenced Image Project ${uniq}`,
          })
          .returning({ id: projects.id });
        if (proj === undefined) throw new Error("Failed to seed project");

        const payload = {
          kind: "image_capture",
          mediaId,
          title: fencedTitle,
          caption: "Must roll back when discarded",
          readingStatus: "inbox",
          requestedProjectId: proj.id,
          fallbackToInbox: true,
        };
        const inserted = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, destination_project_id)
          values (${spaceId}::uuid, 'ios_share', ${`fence-img-${uniq}`}, ${`dfenceimg-${uniq}`}, ${JSON.stringify(payload)}::jsonb, ${proj.id}::uuid)
          returning id::text as id
        `);
        const eventId = String(Array.from(inserted)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${eventId}::uuid, ${claimToken}::uuid, 300)
        `);
        return { projectId: proj.id, eventId };
      },
    );

    const holdStarted = Promise.withResolvers<void>();
    const releaseHold = Promise.withResolvers<void>();
    const lockerPromise = spaceDb.client.begin(async (txSql) => {
      await txSql`select id from public.projects where id = ${seeded.projectId}::uuid for update`;
      holdStarted.resolve();
      await releaseHold.promise;
    });

    await holdStarted.promise;

    const replayPromise = executeCaptureReplay(
      { spaceId, captureEventId: seeded.eventId, claimToken },
      { spaceDb },
    );

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const blocked = await spaceDb.client<{ readonly count: string }[]>`
        select count(*)::text as count
        from pg_locks l
        where l.locktype = 'transactionid' and not l.granted
      `;
      if (Number(blocked[0]?.count ?? "0") > 0) break;
      await Bun.sleep(15);
    }

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx.execute(sql`
          select id from public.discard_capture_event(${spaceId}::uuid, ${seeded.eventId}::uuid)
        `);
      },
    );

    releaseHold.resolve();
    await lockerPromise;
    const replayResult = await replayPromise;

    expect(replayResult.outcome).toBe("fenced_out");

    const leakedDocs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(eq(documents.spaceId, spaceId), eq(documents.title, fencedTitle)),
      );
    expect(leakedDocs).toHaveLength(0);

    const leakedMediaLinks = await spaceDb.db
      .select({ id: documentMediaLinks.id })
      .from(documentMediaLinks)
      .where(
        and(
          eq(documentMediaLinks.spaceId, spaceId),
          eq(documentMediaLinks.mediaId, mediaId),
        ),
      );
    expect(leakedMediaLinks).toHaveLength(0);

    const leakedProjectItems = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.spaceId, spaceId),
          eq(projectItems.projectId, seeded.projectId),
        ),
      );
    expect(leakedProjectItems).toHaveLength(0);
  });
});

describe("capture replay title_embedding and Snapshot chunk replacement [control:snapshot-chunks-replace]", () => {
  let spaceDb: SpaceDb;
  const userId = randomUUID();
  let spaceId = "";
  const neverFetchLayer = Layer.succeed(WebFetchService, {
    fetchHtml: async () => {
      throw new Error("replay must not fetch remote HTML");
    },
  });
  const failingEmbedAiLayer = Layer.effect(
    AiService,
    Effect.map(AiService, (base) => ({
      ...base,
      embedTexts: () =>
        Effect.fail(
          new AiError({ operation: "embed", message: "gateway down" }),
        ),
    })),
  ).pipe(Layer.provide(FakeAiLayer));
  const staleVector = Array.from({ length: 1536 }, () => 0.5);
  const ARTICLE_TITLE = "Replayed Page Title";
  const ARTICLE_BODY =
    "Captured page body text with plenty of distinct words for chunk indexing during replay.";
  const pageHtml = `<!doctype html><html><head><title>${ARTICLE_TITLE}</title></head><body><article><h1>${ARTICLE_TITLE}</h1><p>${ARTICLE_BODY}</p></article></body></html>`;

  async function seedPageReplay(url: string) {
    const claimToken = randomUUID();
    const eventId = await withSpaceTransaction(
      spaceDb,
      { userId, role: "authenticated" },
      async (tx) => {
        const [upload] = await tx
          .insert(captureUploads)
          .values({
            spaceId,
            provider: "web_clip",
            filename: "page.html",
            contentType: "text/html",
            byteSize: Buffer.byteLength(pageHtml, "utf8"),
            sha256: createHash("sha256").update(pageHtml, "utf8").digest("hex"),
            contentText: pageHtml,
          })
          .returning({ id: captureUploads.id });
        if (upload === undefined) throw new Error("Expected capture upload");
        const payload = {
          kind: "web_clip",
          mode: "page_as_seen",
          url,
          readingStatus: "inbox",
          fallbackToInbox: true,
          uploadedMedia: [],
          remoteMediaUrls: [],
        };
        const res = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
          values (${spaceId}::uuid, 'web_clip', ${`title-embed-${randomUUID()}`}, ${randomUUID()}, ${JSON.stringify(payload)}::jsonb, ${upload.id}::uuid)
          returning id::text as id
        `);
        const id = String(Array.from(res)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claimToken}::uuid, 300)
        `);
        return id;
      },
    );
    return { eventId, claimToken };
  }

  async function readDocument(documentId: string) {
    const [row] = await spaceDb.db
      .select({
        title: documents.title,
        titleEmbedding: documents.titleEmbedding,
      })
      .from(documents)
      .where(eq(documents.id, documentId));
    return row;
  }

  function completedDocumentId(
    result: Awaited<ReturnType<typeof executeCaptureReplay>>,
  ): string {
    if (result.outcome !== "completed" || !result.resultDocumentId) {
      throw new Error(`Expected completed replay, got ${result.outcome}`);
    }
    return result.resultDocumentId;
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}::uuid, ${`tasks-cap-embed-${userId}@almetia.test`})
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userId))
      .limit(1);
    if (rows[0] === undefined) throw new Error("Expected Space for test user");
    spaceId = rows[0].id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    await spaceDb.close();
  });

  test("page_as_seen replay writes a 1536-dim title_embedding and body chunks on a new Document", async () => {
    const url = `https://embed.example.test/new-${randomUUID()}`;
    const seeded = await seedPageReplay(url);

    const result = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.eventId,
        claimToken: seeded.claimToken,
      },
      { spaceDb, webFetchLayer: neverFetchLayer, aiLayer: FakeAiLayer },
    );

    const documentId = completedDocumentId(result);
    const doc = await readDocument(documentId);
    expect(doc?.title).toBe(ARTICLE_TITLE);
    expect(doc?.titleEmbedding).toHaveLength(1536);
    const body = await spaceDb.db
      .select({ content: chunks.content, embedding: chunks.embedding })
      .from(chunks)
      .where(
        and(
          eq(chunks.documentId, documentId),
          isNull(chunks.highlightId),
          isNull(chunks.deletedAt),
        ),
      );
    expect(body.some((row) => row.content.includes(ARTICLE_BODY))).toBe(true);
    expect(body.every((row) => row.embedding?.length === 1536)).toBe(true);
  });

  test("page_as_seen replay clears a stale title_embedding to null on rename during AI failure and retires old body chunks without touching Highlight chunks", async () => {
    const url = `https://embed.example.test/existing-${randomUUID()}`;
    const [doc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: url,
        canonicalUrl: url,
        fetchStatus: "failed",
        metadata: { titleSource: "url_fallback" },
        titleEmbedding: staleVector,
      })
      .returning({ id: documents.id });
    if (doc === undefined) throw new Error("Expected seeded Document");
    const [legacy] = await spaceDb.db
      .insert(chunks)
      .values({ spaceId, documentId: doc.id, chunkIndex: 0, content: "stale" })
      .returning({ id: chunks.id });
    const [hl] = await spaceDb.db
      .insert(highlights)
      .values({
        spaceId,
        documentId: doc.id,
        text: "keep me",
        contentHash: randomUUID(),
      })
      .returning({ id: highlights.id });
    if (legacy === undefined || hl === undefined) {
      throw new Error("Expected seeded chunk and Highlight");
    }
    const [hlChunk] = await spaceDb.db
      .insert(chunks)
      .values({
        spaceId,
        documentId: doc.id,
        highlightId: hl.id,
        chunkIndex: 0,
        content: "keep me",
      })
      .returning({ id: chunks.id });
    const seeded = await seedPageReplay(url);

    const result = await executeCaptureReplay(
      {
        spaceId,
        captureEventId: seeded.eventId,
        claimToken: seeded.claimToken,
      },
      {
        spaceDb,
        webFetchLayer: neverFetchLayer,
        aiLayer: failingEmbedAiLayer,
      },
    );

    expect(completedDocumentId(result)).toBe(doc.id);
    const after = await readDocument(doc.id);
    expect(after?.title).toBe(ARTICLE_TITLE);
    expect(after?.titleEmbedding).toBeNull();
    const rows = await spaceDb.db
      .select({
        id: chunks.id,
        highlightId: chunks.highlightId,
        content: chunks.content,
        deletedAt: chunks.deletedAt,
      })
      .from(chunks)
      .where(eq(chunks.documentId, doc.id));
    expect(rows.find((row) => row.id === legacy.id)?.deletedAt).not.toBeNull();
    expect(rows.find((row) => row.id === hlChunk?.id)).toMatchObject({
      content: "keep me",
      deletedAt: null,
    });
    const activeBody = rows.filter(
      (row) => row.highlightId === null && row.deletedAt === null,
    );
    expect(activeBody.some((row) => row.content.includes(ARTICLE_BODY))).toBe(
      true,
    );
  });

  test("image replay writes title_embedding and indexes the caption-only Snapshot in body chunks", async () => {
    const mediaId = randomUUID();
    await spaceDb.client`
      insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
      values (${mediaId}::uuid, ${spaceId}::uuid, ${`${spaceId}/${mediaId}`}, ${createHash("sha256").update(mediaId).digest("hex")}, 'image/png', 120, 10, 10, 'clip', 'ready')
    `;
    const caption = "whiteboard sketch of the retrieval pipeline";
    const claimToken = randomUUID();
    const eventId = await withSpaceTransaction(
      spaceDb,
      { userId, role: "authenticated" },
      async (tx) => {
        const payload = {
          kind: "image_capture",
          mediaId,
          title: null,
          caption,
          readingStatus: "inbox",
          requestedProjectId: null,
          fallbackToInbox: true,
        };
        const res = await tx.execute(sql`
          insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
          values (${spaceId}::uuid, 'api', ${`image-embed-${randomUUID()}`}, ${randomUUID()}, ${JSON.stringify(payload)}::jsonb)
          returning id::text as id
        `);
        const id = String(Array.from(res)[0]?.id ?? "");
        await tx.execute(sql`
          select id from public.begin_capture_processing(${spaceId}::uuid, ${id}::uuid, ${claimToken}::uuid, 300)
        `);
        return id;
      },
    );

    const result = await executeCaptureReplay(
      { spaceId, captureEventId: eventId, claimToken },
      { spaceDb, webFetchLayer: neverFetchLayer, aiLayer: FakeAiLayer },
    );

    const documentId = completedDocumentId(result);
    const doc = await readDocument(documentId);
    expect(doc?.titleEmbedding).toHaveLength(1536);
    const body = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(
        and(
          eq(chunks.documentId, documentId),
          isNull(chunks.highlightId),
          isNull(chunks.deletedAt),
        ),
      );
    expect(body.some((row) => row.content.includes(caption))).toBe(true);
  });
});
