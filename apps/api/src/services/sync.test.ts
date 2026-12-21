import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  bootSpaceDb,
  captureEvents,
  documents,
  highlights,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  recallCards,
  type SpaceDb,
  spaces,
  syncOps,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport, type JobTransport } from "@almetia/jobs";
import {
  API_SCOPES,
  canonicalSyncPushOpMaterial,
  SyncPushInputSchema,
  type SyncPushOpInput,
} from "@almetia/schemas";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type SpacePrincipal, sha256Hex } from "../auth/jwks";
import { waitForSyncVisibility } from "../../../../tooling/e2e/sync-visibility";
import { pullSpaceDelta, pushSpaceOps, validatePushOpScope } from "./sync";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_ID = "bbbb1101-1111-4111-8111-111111111111";

describe("apps/api sync.push and 8-table sync.pull service (B11/S1)", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let fullPrincipal: SpacePrincipal;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_ID}, 'sync-svc@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_ID))
      .limit(1);
    if (rows[0] === undefined) {
      throw new Error("Expected Space for sync service test user");
    }
    spaceId = rows[0].id;
    fullPrincipal = {
      kind: "jwt",
      userId: USER_ID,
      spaceId,
      scopes: [...API_SCOPES],
      plan: "beta",
      trialEndsAt: null,
    };
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_ID}`;
    await spaceDb.close();
  });

  test("keeps Effect orchestration out of apps/api/src/services/sync.ts (ADR 0002)", () => {
    const source = readFileSync(resolve(import.meta.dir, "sync.ts"), "utf8");
    expect(source).not.toMatch(/from\s+["']effect(?:\/|["'])/);
  });

  test("validatePushOpScope checks exact required scopes per operation", () => {
    const parsed = SyncPushInputSchema.parse({
      ops: [
        {
          clientOpId: "scope-cap-proj",
          kind: "capture.create",
          url: "https://example.com/with-project",
          projectId: randomUUID(),
        },
        {
          clientOpId: "scope-cap-inbox",
          kind: "capture.create",
          url: "https://example.com/inbox",
        },
      ],
    });
    const docsOnly = { scopes: ["documents:write"] as const };
    const withProjectOp = parsed.ops[0];
    const inboxOnlyOp = parsed.ops[1];
    if (!withProjectOp || !inboxOnlyOp) throw new Error("Expected ops");

    expect(validatePushOpScope(docsOnly, withProjectOp)).toEqual({
      ok: false,
      missingScopes: ["projects:write"],
    });
    expect(validatePushOpScope(docsOnly, inboxOnlyOp)).toEqual({ ok: true });
  });

  test("replays identical clientOpIds intra-batch and cross-batch, rejects mismatched payload hashes, and deduplicates concurrent pushes", async () => {
    const transport = createInMemoryJobTransport();
    const uniq = Date.now();
    const opId = `idem-proj-${uniq}`;
    const createOp = {
      clientOpId: opId,
      kind: "project.create" as const,
      name: `Idem Project ${uniq}`,
      descriptionMarkdown: "Original description",
    };

    const batch1 = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          createOp,
          createOp,
          {
            ...createOp,
            name: `Mutated Name ${uniq}`,
          },
        ],
      }),
    );

    expect(batch1.results).toHaveLength(3);
    expect(batch1.results[0]?.status).toBe("applied");
    expect(batch1.results[0]?.replayed).toBe(false);
    expect(batch1.results[1]?.status).toBe("applied");
    expect(batch1.results[1]?.replayed).toBe(true);
    expect(batch1.results[2]?.status).toBe("rejected");
    if (batch1.results[2]?.status === "rejected") {
      expect(batch1.results[2].reason).toBe("op_id_conflict");
    }

    const batch2 = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({ ops: [createOp] }),
    );
    expect(batch2.results[0]?.status).toBe("applied");
    expect(batch2.results[0]?.replayed).toBe(true);
    if (
      batch1.results[0]?.status === "applied" &&
      batch2.results[0]?.status === "applied"
    ) {
      expect(batch2.results[0].entityId).toBe(batch1.results[0].entityId);
    }

    const raceOpId = `race-proj-${uniq}`;
    const raceInput = SyncPushInputSchema.parse({
      ops: [
        {
          clientOpId: raceOpId,
          kind: "project.create",
          name: `Concurrent Project ${uniq}`,
        },
      ],
    });
    const [raceA, raceB] = await Promise.all([
      pushSpaceOps(spaceDb, fullPrincipal, transport, raceInput),
      pushSpaceOps(spaceDb, fullPrincipal, transport, raceInput),
    ]);
    expect(raceA.results[0]?.status).toBe("applied");
    expect(raceB.results[0]?.status).toBe("applied");
    const replayFlags = [raceA.results[0]?.replayed, raceB.results[0]?.replayed]
      .sort()
      .map(String);
    expect(replayFlags).toEqual(["false", "true"]);
  });

  test("rejects missing scopes without poisoning sync_ops so retries apply after scope upgrade", async () => {
    const transport = createInMemoryJobTransport();
    const uniq = Date.now();

    const created = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `scope-seed-proj-${uniq}`,
            kind: "project.create",
            name: `Scope Target ${uniq}`,
          },
        ],
      }),
    );
    const createdFirst = created.results[0];
    if (createdFirst?.status !== "applied" || !createdFirst.entityId) {
      throw new Error("Expected project creation");
    }
    const projectId = createdFirst.entityId;

    const narrowPrincipal: SpacePrincipal = {
      kind: "pat",
      userId: USER_ID,
      spaceId,
      scopes: ["highlights:write"],
      plan: "beta",
      trialEndsAt: null,
    };

    const deleteOpId = `scope-del-${uniq}`;
    const blocked = await pushSpaceOps(
      spaceDb,
      narrowPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `scope-hl-${uniq}`,
            kind: "highlight.standalone.create",
            text: `Narrow PAT quote ${uniq}`,
            provenance: "verified",
          },
          {
            clientOpId: deleteOpId,
            kind: "project.delete",
            id: projectId,
          },
        ],
      }),
    );

    expect(blocked.results[0]?.status).toBe("applied");
    expect(blocked.results[1]?.status).toBe("rejected");
    if (blocked.results[1]?.status === "rejected") {
      expect(blocked.results[1].reason).toBe("forbidden_scope");
      expect(blocked.results[1].missingScopes).toEqual(["projects:write"]);
    }

    const poisonedRows = await spaceDb.db
      .select({ id: syncOps.id })
      .from(syncOps)
      .where(
        and(eq(syncOps.spaceId, spaceId), eq(syncOps.clientOpId, deleteOpId)),
      );
    expect(poisonedRows).toHaveLength(0);

    const upgradedPrincipal: SpacePrincipal = {
      kind: "pat",
      userId: USER_ID,
      spaceId,
      scopes: ["highlights:write", "projects:write"],
      plan: "beta",
      trialEndsAt: null,
    };
    const retried = await pushSpaceOps(
      spaceDb,
      upgradedPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: deleteOpId,
            kind: "project.delete",
            id: projectId,
          },
        ],
      }),
    );
    expect(retried.results[0]?.status).toBe("applied");
    expect(retried.results[0]?.replayed).toBe(false);
  });

  test("detects stale_base conflicts on triage, progress, Project, and Note while sibling ops succeed", async () => {
    const transport = createInMemoryJobTransport();
    const uniq = Date.now();
    const staleTimestamp = new Date(Date.now() - 60_000).toISOString();

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: `LWW Doc ${uniq}`,
            canonicalUrl: `https://example.com/lww-${uniq}`,
            readingStatus: "archived",
            brainStatus: "reference",
            fetchStatus: "ready",
            readingProgress: 0.6,
          })
          .returning();
        const [proj] = await tx
          .insert(projects)
          .values({
            spaceId,
            name: `LWW Project ${uniq}`,
            descriptionMarkdown: "Server authoritative",
          })
          .returning();
        const [note] = await tx
          .insert(notes)
          .values({
            spaceId,
            title: "Server Note Title",
            slug: `lww-note-${uniq}`,
            bodyMarkdown: "Server note body",
          })
          .returning();
        if (!doc || !proj || !note) throw new Error("Failed to seed LWW rows");
        return { doc, proj, note };
      },
    );

    const pushRes = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `stale-triage-${uniq}`,
            kind: "document.triage",
            documentId: seeded.doc.id,
            readingStatus: "later",
            baseUpdatedAt: staleTimestamp,
          },
          {
            clientOpId: `stale-progress-${uniq}`,
            kind: "document.update_progress",
            documentId: seeded.doc.id,
            readingProgress: 0.2,
            baseSyncSeq: Math.max(0, seeded.doc.syncSeq - 1),
          },
          {
            clientOpId: `stale-proj-${uniq}`,
            kind: "project.update",
            id: seeded.proj.id,
            name: "Stale Overwrite",
            baseUpdatedAt: staleTimestamp,
          },
          {
            clientOpId: `stale-note-${uniq}`,
            kind: "note.upsert",
            slug: seeded.note.slug,
            title: "Stale Note",
            bodyMarkdown: "Should not overwrite",
            baseUpdatedAt: staleTimestamp,
          },
          {
            clientOpId: `sibling-ok-${uniq}`,
            kind: "highlight.create",
            documentId: seeded.doc.id,
            text: `Sibling highlight survives conflicts ${uniq}`,
          },
        ],
      }),
    );

    expect(pushRes.results).toHaveLength(5);
    for (const idx of [0, 1, 2, 3]) {
      const r = pushRes.results[idx];
      expect(r?.status).toBe("conflict");
      if (r?.status === "conflict") {
        expect(r.reason).toBe("stale_base");
        expect(r.serverRecord).toBeDefined();
      }
    }
    expect(pushRes.results[4]?.status).toBe("applied");

    const [docAfter] = await spaceDb.db
      .select({
        readingStatus: documents.readingStatus,
        readingProgress: documents.readingProgress,
      })
      .from(documents)
      .where(eq(documents.id, seeded.doc.id));
    expect(docAfter?.readingStatus).toBe("archived");
    expect(docAfter?.readingProgress).toBe(0.6);
  });

  test("returns target_conflict on standalone collision and card sync cursor on recall.review", async () => {
    const transport = createInMemoryJobTransport();
    const uniq = Date.now();
    const sharedText = `Standalone collision text ${uniq}`;

    const first = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `sh-1-${uniq}`,
            kind: "highlight.standalone.create",
            text: sharedText,
            provenance: "verified",
            attributedTo: "Seneca",
          },
        ],
      }),
    );
    const firstRes = first.results[0];
    if (firstRes?.status !== "applied" || !firstRes.entityId) {
      throw new Error("Expected standalone highlight");
    }
    const firstEntityId = firstRes.entityId;

    const collision = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `sh-2-${uniq}`,
            kind: "highlight.standalone.create",
            text: sharedText,
            provenance: "verified",
            attributedTo: "Epictetus",
          },
        ],
      }),
    );
    expect(collision.results[0]?.status).toBe("conflict");
    if (collision.results[0]?.status === "conflict") {
      expect(collision.results[0].reason).toBe("target_conflict");
      expect(collision.results[0].existingHighlightId).toBe(firstRes.entityId);
      expect(collision.results[0].serverRecord).toBeDefined();
    }

    const cardId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        const [hl] = await tx
          .select({ id: highlights.id })
          .from(highlights)
          .where(eq(highlights.id, firstEntityId))
          .limit(1);
        const [card] = await tx
          .insert(recallCards)
          .values({
            spaceId,
            highlightId: hl?.id ?? null,
            mode: "cloze",
            front: sharedText,
            dueAt: new Date(Date.now() - 60_000),
          })
          .returning({ id: recallCards.id });
        if (!card) throw new Error("Failed to seed recall card");
        if (hl !== undefined) {
          await tx.insert(learningEnrolments).values({
            spaceId,
            highlightId: hl.id,
            status: "active",
          });
        }
        return card.id;
      },
    );

    const reviewEventId = randomUUID();
    const reviewed = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `rev-1-${uniq}`,
            kind: "recall.review",
            cardId,
            rating: 3,
            eventId: reviewEventId,
          },
          {
            clientOpId: `rev-conflict-${uniq}`,
            kind: "recall.review",
            cardId,
            rating: 1,
            eventId: reviewEventId,
          },
        ],
      }),
    );
    expect(reviewed.results[0]?.status).toBe("applied");
    if (reviewed.results[0]?.status === "applied") {
      expect(reviewed.results[0].card?.id).toBe(cardId);
      expect(reviewed.results[0].card?.reps).toBe(1);
      expect(reviewed.results[0].card?.syncSeq).toBeGreaterThan(0);
      expect(reviewed.results[0].card?.syncXid).toBeGreaterThan(0);
    }
    expect(reviewed.results[1]?.status).toBe("conflict");
    if (reviewed.results[1]?.status === "conflict") {
      expect(reviewed.results[1].reason).toBe("review_conflict");
    }
  });

  test("handles capture.create deleted-Project fallback, dispatch failure revert, and payload-free 8-table pullSpaceDelta", async () => {
    const transport = createInMemoryJobTransport();
    const uniq = Date.now();
    const missingProjectId = randomUUID();

    const captureRes = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `cap-fallback-${uniq}`,
            kind: "capture.create",
            provider: "ios_share",
            url: `https://example.com/fallback-${uniq}`,
            title: "Fallback Share",
            projectId: missingProjectId,
            fallbackToInbox: true,
          },
          {
            clientOpId: `cap-strict-${uniq}`,
            kind: "capture.create",
            provider: "web_clip",
            url: `https://example.com/strict-${uniq}`,
            projectId: missingProjectId,
            fallbackToInbox: false,
          },
        ],
      }),
    );

    const fallbackOp = captureRes.results[0];
    expect(fallbackOp?.status).toBe("applied");
    if (fallbackOp?.status === "applied") {
      expect(fallbackOp.resolvedToInbox).toBe(true);
      expect(fallbackOp.captureEventId).toBeTruthy();
      expect(fallbackOp.entityId).toBeTruthy();
    }
    expect(captureRes.results[1]?.status).toBe("rejected");
    if (captureRes.results[1]?.status === "rejected") {
      expect(captureRes.results[1].reason).toBe("project_not_found");
    }
    expect(
      transport.runs.some(
        (job) =>
          job.taskId === "document.cache_url" &&
          fallbackOp?.status === "applied" &&
          job.payload.documentId === fallbackOp.entityId,
      ),
    ).toBe(true);

    const failingTransport: JobTransport = {
      trigger: async () => {
        throw new Error("Trigger unreachable 503");
      },
    };
    const failedDispatchRes = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      failingTransport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `cap-dispatch-fail-${uniq}`,
            kind: "capture.create",
            provider: "web_clip",
            url: `https://example.com/dispatch-fail-${uniq}`,
          },
        ],
      }),
    );
    const failedDispatchOp = failedDispatchRes.results[0];
    expect(failedDispatchOp?.status).toBe("applied");
    if (
      failedDispatchOp?.status === "applied" &&
      failedDispatchOp.captureEventId
    ) {
      const [capRow] = await spaceDb.db
        .select({
          state: captureEvents.state,
          errorCode: captureEvents.errorCode,
        })
        .from(captureEvents)
        .where(eq(captureEvents.id, failedDispatchOp.captureEventId));
      expect(capRow?.state).toBe("failed");
      expect(capRow?.errorCode).toBe("dispatch_failed");
    }

    await waitForSyncVisibility(spaceDb);
    const delta = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        pullSpaceDelta(tx, spaceId, { sinceXid: 0, sinceSeq: 0, limit: 500 }),
    );
    expect(delta.captureEvents.length).toBeGreaterThanOrEqual(3);
    const pulledFallback = delta.captureEvents.find(
      (ev) => ev.idempotencyKey === `cap-fallback-${uniq}`,
    );
    expect(pulledFallback).toBeDefined();
    expect(pulledFallback?.resolvedToInbox).toBe(true);
    expect(pulledFallback?.provider).toBe("ios_share");
    for (const ev of delta.captureEvents) {
      expect("payload" in ev).toBe(false);
    }
  });

  test("locks and reconciles deduplicated fetching Documents before linking capture.create events", async () => {
    const uniq = randomUUID().slice(0, 8);
    const url = `https://example.com/race-dedup-${uniq}`;
    const [doc] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "In-flight Fetch Doc",
            canonicalUrl: url,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "fetching",
          })
          .returning({ id: documents.id }),
    );
    if (doc === undefined) throw new Error("Expected test Document");

    let markWorkerLocked: () => void = () => undefined;
    const workerLocked = new Promise<void>((resolve) => {
      markWorkerLocked = resolve;
    });
    let releaseWorker: () => void = () => undefined;
    const workerCanCommit = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });

    const workerPromise = spaceDb.client.begin(async (tx) => {
      await tx`
        update public.documents
        set fetch_status = 'ready', fetch_error = null
        where space_id = ${spaceId}::uuid and id = ${doc.id}::uuid
      `;
      await tx`
        update public.capture_events
        set state = 'completed', completed_at = now()
        where space_id = ${spaceId}::uuid
          and result_document_id = ${doc.id}::uuid
          and state = 'processing'
      `;
      markWorkerLocked();
      await workerCanCommit;
    });

    await workerLocked;

    const transport = createInMemoryJobTransport();
    let pushSettledBeforeCommit = false;
    const pushPromise = pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `cap-race-${uniq}`,
            kind: "capture.create",
            provider: "ios_share",
            url,
          },
        ],
      }),
    ).then((res) => {
      pushSettledBeforeCommit = true;
      return res;
    });

    const deadline = Date.now() + 2_000;
    while (!pushSettledBeforeCommit && Date.now() < deadline) {
      const waiters = await spaceDb.client<{ waiting: boolean }[]>`
        select exists (
          select 1
          from pg_locks l
          where not l.granted
            and l.locktype in ('transactionid', 'tuple')
        ) as waiting
      `;
      if (waiters[0]?.waiting === true) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    const settledEarly = pushSettledBeforeCommit;
    releaseWorker();
    await workerPromise;
    const pushRes = await pushPromise;

    const opRes = pushRes.results[0];
    expect(opRes?.status).toBe("applied");
    if (opRes?.status !== "applied" || !opRes.captureEventId) {
      throw new Error("Expected applied capture.create result");
    }
    expect(opRes.deduplicated).toBe(true);
    expect(settledEarly).toBe(false);

    const [capRow] = await spaceDb.db
      .select({
        state: captureEvents.state,
        resultDocumentId: captureEvents.resultDocumentId,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, opRes.captureEventId));
    expect(capRow?.resultDocumentId).toBe(doc.id);
    expect(capRow?.state).toBe("completed");
  });

  test("preserves successive offline edits to the same Document in one batch while still rejecting concurrent server edits", async () => {
    const uniq = randomUUID().slice(0, 8);
    const [doc] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: `Successive Offline Edits ${uniq}`,
            canonicalUrl: `https://example.com/successive-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({
            id: documents.id,
            syncSeq: documents.syncSeq,
            updatedAt: documents.updatedAt,
          }),
    );
    if (doc === undefined) throw new Error("Expected test Document");

    const transport = createInMemoryJobTransport();
    const res = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `seq-prog-1-${uniq}`,
            kind: "document.update_progress",
            documentId: doc.id,
            readingProgress: 0.3,
            baseSyncSeq: doc.syncSeq,
          },
          {
            clientOpId: `seq-prog-2-${uniq}`,
            kind: "document.update_progress",
            documentId: doc.id,
            readingProgress: 0.65,
            readingProgressUnit: "utf16",
            baseSyncSeq: doc.syncSeq,
          },
          {
            clientOpId: `seq-triage-${uniq}`,
            kind: "document.triage",
            documentId: doc.id,
            readingStatus: "later",
            brainStatus: "evergreen",
            baseSyncSeq: doc.syncSeq,
          },
        ],
      }),
    );

    expect(res.results.map((r) => r.status)).toEqual([
      "applied",
      "applied",
      "applied",
    ]);
    if (res.results[0]?.status === "applied") {
      expect(res.results[0].serverRecord?.readingProgressUnit).toBe("scroll");
    }
    if (res.results[1]?.status === "applied") {
      expect(res.results[1].serverRecord?.readingProgressUnit).toBe("utf16");
    }

    const [updatedDoc] = await spaceDb.db
      .select({
        readingProgress: documents.readingProgress,
        metadata: documents.metadata,
        readingStatus: documents.readingStatus,
        brainStatus: documents.brainStatus,
        syncSeq: documents.syncSeq,
      })
      .from(documents)
      .where(eq(documents.id, doc.id));
    expect(updatedDoc?.readingProgress).toBeCloseTo(0.65, 5);
    expect(updatedDoc?.metadata).toMatchObject({
      readingProgressUnit: "utf16",
    });
    expect(updatedDoc?.readingStatus).toBe("later");
    expect(updatedDoc?.brainStatus).toBe("evergreen");

    const staleBatch = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `seq-stale-prog-${uniq}`,
            kind: "document.update_progress",
            documentId: doc.id,
            readingProgress: 0.1,
            baseSyncSeq: doc.syncSeq,
          },
          {
            clientOpId: `seq-stale-triage-${uniq}`,
            kind: "document.triage",
            documentId: doc.id,
            readingStatus: "archived",
            baseSyncSeq: doc.syncSeq,
          },
        ],
      }),
    );
    expect(staleBatch.results.map((r) => r.status)).toEqual([
      "conflict",
      "conflict",
    ]);

    const [doc2] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: `Replay Causal Chain ${uniq}`,
            canonicalUrl: `https://example.com/replay-chain-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id, syncSeq: documents.syncSeq }),
    );
    if (doc2 === undefined) throw new Error("Expected second test Document");

    const firstOp = {
      clientOpId: `chain-prog-1-${uniq}`,
      kind: "document.update_progress" as const,
      documentId: doc2.id,
      readingProgress: 0.4,
      baseSyncSeq: doc2.syncSeq,
    };
    const batch1 = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({ ops: [firstOp] }),
    );
    expect(batch1.results[0]?.status).toBe("applied");

    const batch2 = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          firstOp,
          {
            clientOpId: `chain-triage-2-${uniq}`,
            kind: "document.triage",
            documentId: doc2.id,
            readingStatus: "later",
            baseSyncSeq: doc2.syncSeq,
          },
        ],
      }),
    );
    expect(batch2.results[0]?.status).toBe("applied");
    expect(batch2.results[0]?.replayed).toBe(true);
    expect(batch2.results[1]?.status).toBe("applied");

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .update(documents)
          .set({ title: "Edited Remotely" })
          .where(eq(documents.id, doc2.id)),
    );

    const batch3 = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          firstOp,
          {
            clientOpId: `chain-triage-3-${uniq}`,
            kind: "document.triage",
            documentId: doc2.id,
            readingStatus: "archived",
            baseSyncSeq: doc2.syncSeq,
          },
        ],
      }),
    );
    expect(batch3.results[0]?.replayed).toBe(true);
    expect(batch3.results[1]?.status).toBe("conflict");

    const [doc3] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: `Intra-Batch Duplicate Replay ${uniq}`,
            canonicalUrl: `https://example.com/dup-replay-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id, syncSeq: documents.syncSeq }),
    );
    if (doc3 === undefined) throw new Error("Expected third test Document");

    const dupOpA = {
      clientOpId: `dup-a-${uniq}`,
      kind: "document.update_progress" as const,
      documentId: doc3.id,
      readingProgress: 0.25,
      baseSyncSeq: doc3.syncSeq,
    };
    const dupBatch = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          dupOpA,
          {
            clientOpId: `dup-b-${uniq}`,
            kind: "document.update_progress",
            documentId: doc3.id,
            readingProgress: 0.55,
            baseSyncSeq: doc3.syncSeq,
          },
          dupOpA,
          {
            clientOpId: `dup-c-${uniq}`,
            kind: "document.triage",
            documentId: doc3.id,
            readingStatus: "later",
            baseSyncSeq: doc3.syncSeq,
          },
        ],
      }),
    );
    expect(dupBatch.results.map((r) => r.status)).toEqual([
      "applied",
      "applied",
      "applied",
      "applied",
    ]);
    expect(dupBatch.results[2]?.replayed).toBe(true);
    const [finalDoc3] = await spaceDb.db
      .select({
        readingProgress: documents.readingProgress,
        readingStatus: documents.readingStatus,
      })
      .from(documents)
      .where(eq(documents.id, doc3.id));
    expect(finalDoc3?.readingProgress).toBeCloseTo(0.55, 5);
    expect(finalDoc3?.readingStatus).toBe("later");
  });

  test("[control:b29-sync-passage-project] highlight.standalone.create enforces projects:write, links active Projects on fresh and dedup creates, prevents orphans on missing Projects, keeps target_conflict clean, and resolves deleted Projects when fallbackToInbox is true", async () => {
    const uniq = randomUUID().slice(0, 8);
    const highlightsOnlyPrincipal: SpacePrincipal = {
      kind: "pat",
      userId: USER_ID,
      spaceId,
      scopes: ["highlights:write"],
      plan: "beta",
      trialEndsAt: null,
    };
    const transport = createInMemoryJobTransport();

    const [project] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .insert(projects)
          .values({
            spaceId,
            name: `B29 Project ${uniq}`,
            descriptionMarkdown: "",
          })
          .returning({ id: projects.id }),
    );
    if (project === undefined) throw new Error("Expected Project");

    const missingProjectId = randomUUID();

    const scopeDenied = await pushSpaceOps(
      spaceDb,
      highlightsOnlyPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `b29-scope-${uniq}`,
            kind: "highlight.standalone.create",
            text: `Scope gated passage ${uniq}`,
            provenance: "unverified",
            projectId: project.id,
          },
        ],
      }),
    );
    expect(scopeDenied.results[0]).toMatchObject({
      status: "rejected",
      reason: "forbidden_scope",
      missingScopes: ["projects:write"],
    });

    const missingStrict = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `b29-missing-strict-${uniq}`,
            kind: "highlight.standalone.create",
            text: `No orphan passage ${uniq}`,
            provenance: "unverified",
            projectId: missingProjectId,
          },
        ],
      }),
    );
    expect(missingStrict.results[0]).toMatchObject({
      status: "rejected",
      reason: "project_not_found",
    });
    const orphanRows = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .select({ id: highlights.id })
          .from(highlights)
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              eq(highlights.text, `No orphan passage ${uniq}`),
            ),
          ),
    );
    expect(orphanRows).toHaveLength(0);

    const passageText = `Routed standalone passage ${uniq}`;
    const created = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `b29-active-${uniq}`,
            kind: "highlight.standalone.create",
            text: passageText,
            provenance: "unverified",
            attributedWork: "Essays",
            projectId: project.id,
            fallbackToInbox: true,
          },
        ],
      }),
    );
    const createdResult = created.results[0];
    expect(createdResult).toMatchObject({
      status: "applied",
      replayed: false,
      deduplicated: false,
      resolvedToInbox: false,
    });
    const createdHighlightId =
      createdResult?.status === "applied" ? createdResult.entityId : null;
    if (!createdHighlightId) throw new Error("Expected highlight ID");

    const [project2] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .insert(projects)
          .values({
            spaceId,
            name: `B29 Project Two ${uniq}`,
            descriptionMarkdown: "",
          })
          .returning({ id: projects.id }),
    );
    if (project2 === undefined) throw new Error("Expected second Project");

    const dedupAttach = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `b29-dedup-${uniq}`,
            kind: "highlight.standalone.create",
            text: passageText,
            provenance: "unverified",
            attributedWork: "Essays",
            projectId: project2.id,
            fallbackToInbox: true,
          },
        ],
      }),
    );
    expect(dedupAttach.results[0]).toMatchObject({
      status: "applied",
      entityId: createdHighlightId,
      deduplicated: true,
      resolvedToInbox: false,
    });

    const [project3] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .insert(projects)
          .values({
            spaceId,
            name: `B29 Project Conflict ${uniq}`,
            descriptionMarkdown: "",
          })
          .returning({ id: projects.id }),
    );
    if (project3 === undefined) throw new Error("Expected third Project");

    const conflictRes = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `b29-conflict-${uniq}`,
            kind: "highlight.standalone.create",
            text: passageText,
            provenance: "verified",
            attributedTo: "Different Author",
            projectId: project3.id,
            fallbackToInbox: true,
          },
        ],
      }),
    );
    expect(conflictRes.results[0]).toMatchObject({
      status: "conflict",
      reason: "target_conflict",
      existingHighlightId: createdHighlightId,
    });

    const linkedProjects = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .select({ projectId: projectItems.projectId })
          .from(projectItems)
          .where(
            and(
              eq(projectItems.spaceId, spaceId),
              eq(projectItems.highlightId, createdHighlightId),
            ),
          ),
    );
    expect(linkedProjects.map((r) => r.projectId).sort()).toEqual(
      [project.id, project2.id].sort(),
    );

    const fallbackRes = await pushSpaceOps(
      spaceDb,
      fullPrincipal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `b29-fallback-${uniq}`,
            kind: "highlight.standalone.create",
            text: `Fallback standalone passage ${uniq}`,
            provenance: "unverified",
            projectId: missingProjectId,
            fallbackToInbox: true,
          },
        ],
      }),
    );
    expect(fallbackRes.results[0]).toMatchObject({
      status: "applied",
      resolvedToInbox: true,
    });
  });
});

describe("sync.push capture.create title_embedding", () => {
  let spaceDb: SpaceDb;
  const userId = randomUUID();
  let spaceId = "";
  let principal: SpacePrincipal;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}::uuid, ${`sync-title-embed-${userId}@almetia.test`})
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userId))
      .limit(1);
    if (rows[0] === undefined) throw new Error("Expected Space for test user");
    spaceId = rows[0].id;
    principal = {
      kind: "jwt",
      userId,
      spaceId,
      scopes: [...API_SCOPES],
      plan: "beta",
      trialEndsAt: null,
    };
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    await spaceDb.close();
  });

  test("writes a 1536-dim title_embedding on a created Document and null when the embed call fails", async () => {
    const embeddedUrl = `https://sync-embed.example.test/${randomUUID()}`;
    const failedUrl = `https://sync-embed.example.test/${randomUUID()}`;
    const embeddedTexts: string[] = [];

    const embedded = await pushSpaceOps(
      spaceDb,
      principal,
      createInMemoryJobTransport(),
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `cap-embed-${randomUUID()}`,
            kind: "capture.create",
            url: embeddedUrl,
            title: "Synced Essay",
          },
        ],
      }),
      {
        embedTexts: async (texts) => {
          embeddedTexts.push(...texts);
          return texts.map(() => Array.from({ length: 1536 }, () => 0.125));
        },
      },
    );
    const failed = await pushSpaceOps(
      spaceDb,
      principal,
      createInMemoryJobTransport(),
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `cap-fail-${randomUUID()}`,
            kind: "capture.create",
            url: failedUrl,
            title: "Unembedded Essay",
          },
        ],
      }),
      { embedTexts: async (texts) => texts.map(() => []) },
    );

    expect(embedded.results[0]?.status).toBe("applied");
    expect(failed.results[0]?.status).toBe("applied");
    expect(embeddedTexts).toEqual(["Synced Essay"]);
    const rows = await spaceDb.db
      .select({
        canonicalUrl: documents.canonicalUrl,
        titleEmbedding: documents.titleEmbedding,
      })
      .from(documents)
      .where(eq(documents.spaceId, spaceId));
    const embeddedRow = rows.find((row) => row.canonicalUrl === embeddedUrl);
    const failedRow = rows.find((row) => row.canonicalUrl === failedUrl);
    expect(embeddedRow?.titleEmbedding).toEqual(
      Array.from({ length: 1536 }, () => 0.125),
    );
    expect(failedRow).toBeDefined();
    expect(failedRow?.titleEmbedding).toBeNull();
  });

  test("[criterion:OPS-2] [criterion:OPS-3] [criterion:OPS-4] [criterion:OPS-5] [criterion:OPS-6] [criterion:OPS-7] [criterion:OPS-8] [control:reading-s3-sync-ops] executes Document Highlight create ack revisions, highlight.update, and highlight.delete with scope, RLS, converted-target, stale_base, op_id_conflict, target_conflict, 100-op replay, and deduplicated delete guarantees", async () => {
    const fullPrincipal = principal;
    const transport: JobTransport = createInMemoryJobTransport();
    const otherUserId = randomUUID();
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${otherUserId}, ${`sync-hl-other-${otherUserId}@almetia.test`})
    `;
    try {
      const otherSpaces = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, otherUserId))
        .limit(1);
      const otherSpaceId = otherSpaces[0]?.id ?? "";
      expect(otherSpaceId.length).toBeGreaterThan(0);
      const otherPrincipal: SpacePrincipal = {
        kind: "jwt",
        userId: otherUserId,
        spaceId: otherSpaceId,
        scopes: [...API_SCOPES],
        plan: "beta",
        trialEndsAt: null,
      };

      const [docRow] = await spaceDb.db
        .insert(documents)
        .values({
          spaceId,
          kind: "web",
          title: "S3 Highlight Ops Essay",
          canonicalUrl: `https://s3-hl-ops.example.test/${randomUUID()}`,
        })
        .returning({ id: documents.id });
      const docId = docRow?.id ?? "";
      expect(docId.length).toBeGreaterThan(0);

      const createOpId = `hl-create-${randomUUID()}`;
      const createRes = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: createOpId,
              kind: "highlight.create",
              documentId: docId,
              text: "Passage alpha",
              note: "Initial note",
              color: "amber",
              locationStart: "10",
            },
          ],
        }),
      );
      const created = createRes.results[0];
      expect(created?.status).toBe("applied");
      if (created?.status !== "applied") throw new Error("expected applied");
      const hlId = created.entityId ?? "";
      expect(hlId.length).toBeGreaterThan(0);
      expect(created.deduplicated).toBe(false);
      const createSeq = Number(created.serverRecord?.["syncSeq"]);
      const createXid = Number(created.serverRecord?.["syncXid"]);
      const createUpdatedAt = String(created.serverRecord?.["updatedAt"] ?? "");
      expect(Number.isInteger(createSeq) && createSeq > 0).toBe(true);
      expect(Number.isInteger(createXid) && createXid > 0).toBe(true);
      expect(Number.isFinite(Date.parse(createUpdatedAt))).toBe(true);

      const dedupCreateRes = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: `hl-create-dedup-${randomUUID()}`,
              kind: "highlight.create",
              documentId: docId,
              text: "Passage alpha",
              locationStart: "10",
            },
          ],
        }),
      );
      const deduped = dedupCreateRes.results[0];
      expect(deduped?.status).toBe("applied");
      if (deduped?.status !== "applied") throw new Error("expected applied");
      expect(deduped.entityId).toBe(hlId);
      expect(deduped.deduplicated).toBe(true);
      expect(deduped.serverRecord?.["syncSeq"]).toBe(createSeq);
      expect(deduped.serverRecord?.["syncXid"]).toBe(createXid);
      expect(deduped.serverRecord?.["updatedAt"]).toBe(createUpdatedAt);

      const secondCreateRes = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: `hl-create-2-${randomUUID()}`,
              kind: "highlight.create",
              documentId: docId,
              text: "Passage beta",
              locationStart: "10",
            },
          ],
        }),
      );
      const secondCreated = secondCreateRes.results[0];
      expect(secondCreated?.status).toBe("applied");
      const secondHlId =
        secondCreated?.status === "applied"
          ? (secondCreated.entityId ?? "")
          : "";
      const secondSeq =
        secondCreated?.status === "applied"
          ? Number(secondCreated.serverRecord?.["syncSeq"])
          : -1;

      const noScopePrincipal: SpacePrincipal = {
        ...fullPrincipal,
        kind: "pat",
        tokenId: randomUUID(),
        scopes: ["documents:write"],
      };
      const scopedOpId = `hl-upd-scope-${randomUUID()}`;
      const scopedRes = await pushSpaceOps(
        spaceDb,
        noScopePrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: scopedOpId,
              kind: "highlight.update",
              id: hlId,
              note: "Blocked by scope",
              baseSyncSeq: createSeq,
            },
            {
              clientOpId: `hl-del-scope-${randomUUID()}`,
              kind: "highlight.delete",
              id: hlId,
            },
          ],
        }),
      );
      expect(scopedRes.results[0]?.status).toBe("rejected");
      expect(
        scopedRes.results[0]?.status === "rejected"
          ? scopedRes.results[0].reason
          : null,
      ).toBe("forbidden_scope");
      expect(scopedRes.results[1]?.status).toBe("rejected");
      expect(
        scopedRes.results[1]?.status === "rejected"
          ? scopedRes.results[1].reason
          : null,
      ).toBe("forbidden_scope");

      const recordedForbidden = await spaceDb.db
        .select({ id: syncOps.id })
        .from(syncOps)
        .where(
          and(eq(syncOps.spaceId, spaceId), eq(syncOps.clientOpId, scopedOpId)),
        );
      expect(recordedForbidden).toHaveLength(0);

      const rlsRes = await pushSpaceOps(
        spaceDb,
        otherPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: `hl-rls-upd-${randomUUID()}`,
              kind: "highlight.update",
              id: hlId,
              note: "Cross-space attempt",
              baseSyncSeq: createSeq,
            },
            {
              clientOpId: `hl-rls-del-${randomUUID()}`,
              kind: "highlight.delete",
              id: hlId,
            },
          ],
        }),
      );
      expect(rlsRes.results[0]?.status).toBe("rejected");
      expect(
        rlsRes.results[0]?.status === "rejected"
          ? rlsRes.results[0].reason
          : null,
      ).toBe("not_found");
      expect(rlsRes.results[1]?.status).toBe("rejected");
      expect(
        rlsRes.results[1]?.status === "rejected"
          ? rlsRes.results[1].reason
          : null,
      ).toBe("not_found");

      const upd1Res = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: scopedOpId,
              kind: "highlight.update",
              id: hlId,
              note: "Updated after scope grant",
              color: "blue",
              baseSyncSeq: createSeq,
              baseUpdatedAt: createUpdatedAt,
            },
          ],
        }),
      );
      const upd1 = upd1Res.results[0];
      expect(upd1?.status).toBe("applied");
      if (upd1?.status !== "applied") throw new Error("expected applied");
      const upd1Seq = Number(upd1.serverRecord?.["syncSeq"]);
      expect(upd1Seq).toBeGreaterThan(createSeq);
      expect(upd1.serverRecord?.["note"]).toBe("Updated after scope grant");
      expect(upd1.serverRecord?.["color"]).toBe("blue");

      const staleRes = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: `hl-stale-${randomUUID()}`,
              kind: "highlight.update",
              id: hlId,
              note: "Stale write",
              baseSyncSeq: createSeq,
            },
          ],
        }),
      );
      const stale = staleRes.results[0];
      expect(stale?.status).toBe("conflict");
      if (stale?.status !== "conflict") throw new Error("expected conflict");
      expect(stale.reason).toBe("stale_base");
      expect(stale.serverRecord?.["syncSeq"]).toBe(upd1Seq);

      const collisionRes = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: `hl-collision-${randomUUID()}`,
              kind: "highlight.update",
              id: secondHlId,
              text: "Passage alpha",
              baseSyncSeq: secondSeq,
            },
          ],
        }),
      );
      const collision = collisionRes.results[0];
      expect(collision?.status).toBe("conflict");
      if (collision?.status !== "conflict")
        throw new Error("expected conflict");
      expect(collision.reason).toBe("target_conflict");
      expect(collision.existingHighlightId).toBe(hlId);
      expect(collision.serverRecord?.["id"]).toBe(hlId);

      const batchOp1Id = `hl-batch-1-${randomUUID()}`;
      const batchOp2Id = `hl-batch-2-${randomUUID()}`;
      const paddingOps = Array.from({ length: 99 }, (_, index) => ({
        clientOpId: `hl-pad-${index}-${randomUUID()}`,
        kind: "project.delete" as const,
        id: randomUUID(),
      }));
      const batch1Ops = [
        ...paddingOps,
        {
          clientOpId: batchOp1Id,
          kind: "highlight.update" as const,
          id: hlId,
          note: "Batch 1 tail edit",
          baseSyncSeq: upd1Seq,
        },
      ];
      expect(batch1Ops).toHaveLength(100);
      const batch1Res = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({ ops: batch1Ops }),
      );
      const batch1Tail = batch1Res.results[99];
      expect(batch1Tail?.status).toBe("applied");
      if (batch1Tail?.status !== "applied") throw new Error("expected applied");
      const batch1Seq = Number(batch1Tail.serverRecord?.["syncSeq"]);
      expect(batch1Seq).toBeGreaterThan(upd1Seq);

      const batch2Res = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: batchOp1Id,
              kind: "highlight.update",
              id: hlId,
              note: "Batch 1 tail edit",
              baseSyncSeq: upd1Seq,
            },
            {
              clientOpId: batchOp2Id,
              kind: "highlight.update",
              id: hlId,
              note: "Batch 2 chained edit",
              baseSyncSeq: upd1Seq,
            },
          ],
        }),
      );
      expect(batch2Res.results[0]?.status).toBe("applied");
      expect(batch2Res.results[0]?.replayed).toBe(true);
      expect(batch2Res.results[1]?.status).toBe("applied");
      expect(batch2Res.results[1]?.replayed).toBe(false);
      const batch2Seq =
        batch2Res.results[1]?.status === "applied"
          ? Number(batch2Res.results[1].serverRecord?.["syncSeq"])
          : -1;
      expect(batch2Seq).toBeGreaterThan(batch1Seq);

      const [projectRow] = await spaceDb.db
        .insert(projects)
        .values({ spaceId, name: `HL Del Project ${randomUUID()}` })
        .returning({ id: projects.id });
      const projectId = projectRow?.id ?? "";
      await spaceDb.db.insert(projectItems).values({
        spaceId,
        projectId,
        highlightId: hlId,
      });
      await spaceDb.db.insert(learningEnrolments).values({
        spaceId,
        highlightId: hlId,
        status: "active",
      });
      await spaceDb.db.insert(recallCards).values({
        spaceId,
        highlightId: hlId,
        mode: "cloze",
        front: "Passage [...]",
        back: "alpha",
      });

      const updateOpIdConflictRes = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: batchOp1Id,
              kind: "highlight.update",
              id: hlId,
              note: "Mismatched payload for existing update op ID",
              baseSyncSeq: upd1Seq,
            },
          ],
        }),
      );
      expect(updateOpIdConflictRes.results[0]).toMatchObject({
        clientOpId: batchOp1Id,
        kind: "highlight.update",
        status: "rejected",
        reason: "op_id_conflict",
      });

      const del1OpId = `hl-del-1-${randomUUID()}`;
      const del1Res = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: del1OpId,
              kind: "highlight.delete",
              id: hlId,
            },
          ],
        }),
      );
      expect(del1Res.results[0]?.status).toBe("applied");
      if (del1Res.results[0]?.status !== "applied") {
        throw new Error("expected applied");
      }
      expect(del1Res.results[0].deduplicated).toBeUndefined();

      const deleteOpIdConflictRes = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: del1OpId,
              kind: "highlight.delete",
              id: secondHlId,
            },
          ],
        }),
      );
      expect(deleteOpIdConflictRes.results[0]).toMatchObject({
        clientOpId: del1OpId,
        kind: "highlight.delete",
        status: "rejected",
        reason: "op_id_conflict",
      });

      const [tombstoneBefore] = await spaceDb.db
        .select({
          deletedAt: highlights.deletedAt,
          syncSeq: highlights.syncSeq,
        })
        .from(highlights)
        .where(eq(highlights.id, hlId));
      const [enrolBefore] = await spaceDb.db
        .select({ deletedAt: learningEnrolments.deletedAt })
        .from(learningEnrolments)
        .where(eq(learningEnrolments.highlightId, hlId));
      expect(tombstoneBefore?.deletedAt).not.toBeNull();
      expect(enrolBefore?.deletedAt).not.toBeNull();

      const del2Res = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: `hl-del-repeat-${randomUUID()}`,
              kind: "highlight.delete",
              id: hlId,
            },
            {
              clientOpId: `hl-upd-after-del-${randomUUID()}`,
              kind: "highlight.update",
              id: hlId,
              note: "Edit after delete",
              baseSyncSeq: batch2Seq,
            },
          ],
        }),
      );
      expect(del2Res.results[0]?.status).toBe("applied");
      if (del2Res.results[0]?.status !== "applied") {
        throw new Error("expected applied");
      }
      expect(del2Res.results[0].deduplicated).toBe(true);
      expect(del2Res.results[1]?.status).toBe("rejected");
      expect(
        del2Res.results[1]?.status === "rejected"
          ? del2Res.results[1].reason
          : null,
      ).toBe("not_found");

      const [tombstoneAfter] = await spaceDb.db
        .select({
          deletedAt: highlights.deletedAt,
          syncSeq: highlights.syncSeq,
        })
        .from(highlights)
        .where(eq(highlights.id, hlId));
      expect(tombstoneAfter?.deletedAt?.getTime()).toBe(
        tombstoneBefore?.deletedAt?.getTime(),
      );
      expect(tombstoneAfter?.syncSeq).toBe(tombstoneBefore?.syncSeq);

      const docDelRes = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: `doc-del-convert-${randomUUID()}`,
              kind: "document.delete",
              documentId: docId,
            },
          ],
        }),
      );
      expect(docDelRes.results[0]?.status).toBe("applied");

      const convertedRes = await pushSpaceOps(
        spaceDb,
        fullPrincipal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: `hl-converted-upd-${randomUUID()}`,
              kind: "highlight.update",
              id: secondHlId,
              note: "Update converted target",
              baseSyncSeq: secondSeq,
            },
            {
              clientOpId: `hl-converted-del-${randomUUID()}`,
              kind: "highlight.delete",
              id: secondHlId,
            },
          ],
        }),
      );
      expect(convertedRes.results[0]?.status).toBe("rejected");
      expect(
        convertedRes.results[0]?.status === "rejected"
          ? convertedRes.results[0].reason
          : null,
      ).toBe("not_found");
      expect(convertedRes.results[1]?.status).toBe("rejected");
      expect(
        convertedRes.results[1]?.status === "rejected"
          ? convertedRes.results[1].reason
          : null,
      ).toBe("not_found");
    } finally {
      await spaceDb.client`delete from auth.users where id = ${otherUserId}`;
    }
  });

  test("returns and replays authoritative projectItems records for project.items.add and project.items.remove", async () => {
    const transport: JobTransport = createInMemoryJobTransport();
    const [projectRow] = await spaceDb.db
      .insert(projects)
      .values({
        spaceId,
        name: `Canonical Project Items ${randomUUID().slice(0, 8)}`,
        descriptionMarkdown: "",
      })
      .returning({ id: projects.id });
    const projectId = projectRow?.id ?? "";
    expect(projectId.length).toBeGreaterThan(0);

    const hlCreateRes = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `pi-hl-${randomUUID()}`,
            kind: "highlight.standalone.create",
            text: "Highlight for canonical project item ack",
            provenance: "unverified",
          },
        ],
      }),
    );
    const hlRes = hlCreateRes.results[0];
    expect(hlRes?.status).toBe("applied");
    if (hlRes?.status !== "applied") throw new Error("expected applied");
    const highlightId = hlRes.entityId ?? "";

    const addOpId = `pi-add-${randomUUID()}`;
    const addInput = SyncPushInputSchema.parse({
      ops: [
        {
          clientOpId: addOpId,
          kind: "project.items.add",
          projectId,
          items: [{ kind: "highlight", highlightId }],
        },
      ],
    });
    const addRes1 = await pushSpaceOps(spaceDb, principal, transport, addInput);
    const addItem1 = addRes1.results[0];
    expect(addItem1?.status).toBe("applied");
    if (addItem1?.status !== "applied") throw new Error("expected applied");
    expect(addItem1.replayed).toBe(false);
    const addRows1 = addItem1.serverRecord?.["projectItems"];
    expect(Array.isArray(addRows1) && addRows1.length === 1).toBe(true);

    const addRes2 = await pushSpaceOps(spaceDb, principal, transport, addInput);
    const addItem2 = addRes2.results[0];
    expect(addItem2?.status).toBe("applied");
    if (addItem2?.status !== "applied") throw new Error("expected applied");
    expect(addItem2.replayed).toBe(true);
    expect(addItem2.serverRecord?.["projectItems"]).toEqual(addRows1);

    const removeOpId = `pi-remove-${randomUUID()}`;
    const removeInput = SyncPushInputSchema.parse({
      ops: [
        {
          clientOpId: removeOpId,
          kind: "project.items.remove",
          projectId,
          items: [{ kind: "highlight", highlightId }],
        },
      ],
    });
    const removeRes1 = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      removeInput,
    );
    const removeItem1 = removeRes1.results[0];
    expect(removeItem1?.status).toBe("applied");
    if (removeItem1?.status !== "applied") throw new Error("expected applied");
    expect(removeItem1.replayed).toBe(false);
    const removeRows1 = removeItem1.serverRecord?.["projectItems"];
    expect(Array.isArray(removeRows1) && removeRows1.length === 1).toBe(true);

    const removeRes2 = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      removeInput,
    );
    const removeItem2 = removeRes2.results[0];
    expect(removeItem2?.status).toBe("applied");
    if (removeItem2?.status !== "applied") throw new Error("expected applied");
    expect(removeItem2.replayed).toBe(true);
    expect(removeItem2.serverRecord?.["projectItems"]).toEqual(removeRows1);

    const standaloneProjectInput = SyncPushInputSchema.parse({
      ops: [
        {
          clientOpId: `pi-standalone-proj-${randomUUID()}`,
          kind: "highlight.standalone.create",
          text: `Standalone canonical project attachment ${randomUUID()}`,
          provenance: "unverified",
          projectId,
        },
      ],
    });
    const standaloneRes1 = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      standaloneProjectInput,
    );
    const standaloneItem1 = standaloneRes1.results[0];
    expect(standaloneItem1?.status).toBe("applied");
    if (standaloneItem1?.status !== "applied") {
      throw new Error("expected applied");
    }
    expect(standaloneItem1.replayed).toBe(false);
    const standaloneRows1 = standaloneItem1.serverRecord?.["projectItems"];
    expect(Array.isArray(standaloneRows1) && standaloneRows1.length === 1).toBe(
      true,
    );

    const standaloneRes2 = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      standaloneProjectInput,
    );
    const standaloneItem2 = standaloneRes2.results[0];
    expect(standaloneItem2?.status).toBe("applied");
    if (standaloneItem2?.status !== "applied") {
      throw new Error("expected applied");
    }
    expect(standaloneItem2.replayed).toBe(true);
    expect(standaloneItem2.serverRecord?.["projectItems"]).toEqual(
      standaloneRows1,
    );

    const legacyAddOpId = `pi-legacy-add-${randomUUID()}`;
    const legacyAddInput = SyncPushInputSchema.parse({
      ops: [
        {
          clientOpId: legacyAddOpId,
          kind: "project.items.add",
          projectId,
          items: [{ kind: "highlight", highlightId }],
        },
      ],
    });
    const freshLegacyAdd = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      legacyAddInput,
    );
    expect(freshLegacyAdd.results[0]?.status).toBe("applied");
    await spaceDb.db.execute(sql`
      update public.sync_ops
      set result_json = jsonb_set(
        result_json,
        '{serverRecord}',
        (result_json->'serverRecord') - 'projectItems'
      )
      where space_id = ${spaceId}::uuid
        and client_op_id = ${legacyAddOpId}
    `);
    const replayedLegacyAdd = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      legacyAddInput,
    );
    const replayedLegacyAddItem = replayedLegacyAdd.results[0];
    expect(replayedLegacyAddItem?.status).toBe("applied");
    if (replayedLegacyAddItem?.status !== "applied") {
      throw new Error("expected applied");
    }
    expect(replayedLegacyAddItem.replayed).toBe(true);
    const hydratedAddRows =
      replayedLegacyAddItem.serverRecord?.["projectItems"];
    expect(Array.isArray(hydratedAddRows) && hydratedAddRows.length === 1).toBe(
      true,
    );
  });

  test("hydrates the live Project Membership row on legacy replay even when a dead sibling has a higher sync_xid", async () => {
    const transport: JobTransport = createInMemoryJobTransport();
    const [projectRow] = await spaceDb.db
      .insert(projects)
      .values({
        spaceId,
        name: `Xid Order Hydration ${randomUUID().slice(0, 8)}`,
        descriptionMarkdown: "",
      })
      .returning({ id: projects.id });
    const projectId = projectRow?.id ?? "";
    expect(projectId.length).toBeGreaterThan(0);

    const hlRes = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `xid-hyd-hl-${randomUUID()}`,
            kind: "highlight.standalone.create",
            text: `Xid order hydration highlight ${randomUUID()}`,
            provenance: "unverified",
          },
        ],
      }),
    );
    const hlItem = hlRes.results[0];
    expect(hlItem?.status).toBe("applied");
    if (hlItem?.status !== "applied") throw new Error("expected applied");
    const highlightId = hlItem.entityId ?? "";

    const legacyAddOpId = `xid-hyd-legacy-${randomUUID()}`;
    const legacyAddInput = SyncPushInputSchema.parse({
      ops: [
        {
          clientOpId: legacyAddOpId,
          kind: "project.items.add",
          projectId,
          items: [{ kind: "highlight", highlightId }],
        },
      ],
    });
    const initialAdd = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      legacyAddInput,
    );
    expect(initialAdd.results[0]?.status).toBe("applied");
    await spaceDb.db.execute(sql`
      update public.sync_ops
      set result_json = jsonb_set(
        result_json,
        '{serverRecord}',
        (result_json->'serverRecord') - 'projectItems'
      )
      where space_id = ${spaceId}::uuid
        and client_op_id = ${legacyAddOpId}
    `);

    let releaseLock = () => {};
    const lockReleased = new Promise<void>((resolveLock) => {
      releaseLock = resolveLock;
    });
    let markLocked = () => {};
    const locked = new Promise<void>((resolveLock) => {
      markLocked = resolveLock;
    });
    const holder = spaceDb.client.begin(async (tx) => {
      await tx`select id from public.highlights where id = ${highlightId}::uuid for update`;
      markLocked();
      await lockReleased;
    });
    await locked;

    const readdBatch = pushSpaceOps(
      spaceDb,
      principal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `xid-hyd-side-proj-${randomUUID()}`,
            kind: "project.create",
            name: `Xid Side Project ${randomUUID().slice(0, 8)}`,
            descriptionMarkdown: "",
          },
          {
            clientOpId: `xid-hyd-readd-${randomUUID()}`,
            kind: "project.items.add",
            projectId,
            items: [{ kind: "highlight", highlightId }],
          },
        ],
      }),
    );
    try {
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i += 1) {
        await new Promise((done) => setTimeout(done, 25));
        const [waitRow] = await spaceDb.client`
          select count(*)::int as n from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database()
        `;
        waiting = z.number().parse(waitRow?.["n"] ?? 0) > 0;
      }
      expect(waiting).toBe(true);

      const removeRes = await pushSpaceOps(
        spaceDb,
        principal,
        transport,
        SyncPushInputSchema.parse({
          ops: [
            {
              clientOpId: `xid-hyd-remove-${randomUUID()}`,
              kind: "project.items.remove",
              projectId,
              items: [{ kind: "highlight", highlightId }],
            },
          ],
        }),
      );
      expect(removeRes.results[0]?.status).toBe("applied");
    } finally {
      releaseLock();
      await holder;
    }

    const readdRes = await readdBatch;
    expect(readdRes.results.map((r) => r.status)).toEqual([
      "applied",
      "applied",
    ]);

    const dbRows = (
      await spaceDb.client`
        select id::text as id, sync_xid::text as sync_xid, sync_seq::text as sync_seq, (deleted_at is null) as live
        from public.project_items
        where space_id = ${spaceId}::uuid
          and project_id = ${projectId}::uuid
          and highlight_id = ${highlightId}::uuid
      `
    ).map((row) =>
      z
        .object({
          id: z.string(),
          sync_xid: z.string(),
          sync_seq: z.string(),
          live: z.boolean(),
        })
        .parse(row),
    );
    const liveRow = dbRows.find((row) => row.live);
    const deadRow = dbRows.find((row) => !row.live);
    expect(liveRow).toBeDefined();
    expect(deadRow).toBeDefined();
    expect(Number(liveRow?.sync_xid)).toBeLessThan(Number(deadRow?.sync_xid));
    expect(Number(liveRow?.sync_seq)).toBeGreaterThan(
      Number(deadRow?.sync_seq),
    );

    const replayed = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      legacyAddInput,
    );
    const replayedItem = replayed.results[0];
    expect(replayedItem?.status).toBe("applied");
    if (replayedItem?.status !== "applied") {
      throw new Error("expected applied");
    }
    expect(replayedItem.replayed).toBe(true);
    const hydrated = z
      .array(
        z.object({
          id: z.string(),
          deletedAt: z.string().nullable(),
        }),
      )
      .parse(replayedItem.serverRecord?.["projectItems"]);
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0]?.id).toBe(liveRow?.id);
    expect(hydrated[0]?.deletedAt).toBeNull();
  });

  test("preserves stored receipt in seenInBatch when an earlier op in the same batch has a conflicting payload", async () => {
    const transport: JobTransport = createInMemoryJobTransport();

    const storedOpId = `batch-conflict-stored-${randomUUID()}`;
    const storedName = `Stored Project ${randomUUID().slice(0, 8)}`;
    const originalCreate: SyncPushOpInput = {
      clientOpId: storedOpId,
      kind: "project.create",
      name: storedName,
    };
    const firstRes = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      SyncPushInputSchema.parse({ ops: [originalCreate] }),
    );
    const firstItem = firstRes.results[0];
    expect(firstItem?.status).toBe("applied");
    if (firstItem?.status !== "applied") throw new Error("expected applied");
    const createdId = firstItem.entityId;

    const storedBatchRes = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          { ...originalCreate, name: `${storedName} mutated` },
          originalCreate,
        ],
      }),
    );
    expect(storedBatchRes.results[0]?.status).toBe("rejected");
    expect(storedBatchRes.results[1]?.status).toBe("applied");
    expect(storedBatchRes.results[1]?.replayed).toBe(true);
    expect(
      storedBatchRes.results[1]?.status === "applied"
        ? storedBatchRes.results[1].entityId
        : null,
    ).toBe(createdId);

    const racedOpId = `batch-conflict-raced-${randomUUID()}`;
    const racedName = `Raced Project ${randomUUID().slice(0, 8)}`;
    const racedParsed = SyncPushInputSchema.parse({
      ops: [
        {
          clientOpId: racedOpId,
          kind: "project.create",
          name: `${racedName} mutated`,
        },
        { clientOpId: racedOpId, kind: "project.create", name: racedName },
      ],
    });
    const racedOriginal = racedParsed.ops[1];
    if (racedOriginal === undefined) throw new Error("expected original op");
    const racedReceipt = {
      clientOpId: racedOpId,
      kind: "project.create",
      status: "applied",
      replayed: false,
      entityId: randomUUID(),
    };
    const reserved = await spaceDb.client.reserve();
    let racedPushPromise: ReturnType<typeof pushSpaceOps> | undefined;
    try {
      await reserved`begin`;
      await reserved`
        insert into public.sync_ops (space_id, client_op_id, op_kind, payload_hash, status, result_json)
        values (
          ${spaceId}::uuid,
          ${racedOpId},
          'project.create',
          ${sha256Hex(canonicalSyncPushOpMaterial(racedOriginal))},
          'applied',
          ${JSON.stringify(racedReceipt)}::jsonb
        )
      `;
      racedPushPromise = pushSpaceOps(
        spaceDb,
        principal,
        transport,
        racedParsed,
      );
      let waited = false;
      for (let i = 0; i < 200 && !waited; i += 1) {
        const [waitRow] = await spaceDb.client`
          select count(*)::int as n from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database()
            and query ilike '%sync_ops%'
        `;
        waited = z.number().parse(waitRow?.["n"] ?? 0) > 0;
        if (!waited) await new Promise((done) => setTimeout(done, 25));
      }
      expect(waited).toBe(true);
      await reserved`commit`;
    } finally {
      reserved.release();
    }
    if (racedPushPromise === undefined) throw new Error("expected push");
    const racedRes = await racedPushPromise;
    expect(racedRes.results[0]?.status).toBe("rejected");
    expect(racedRes.results[1]?.status).toBe("applied");
    expect(racedRes.results[1]?.replayed).toBe(true);
    expect(
      racedRes.results[1]?.status === "applied"
        ? racedRes.results[1].entityId
        : null,
    ).toBe(racedReceipt.entityId);

    const hlRes = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: `batch-conflict-hl-${randomUUID()}`,
            kind: "highlight.standalone.create",
            text: `Legacy batch conflict highlight ${randomUUID()}`,
            provenance: "unverified",
          },
        ],
      }),
    );
    const hlItem = hlRes.results[0];
    if (hlItem?.status !== "applied") throw new Error("expected highlight");
    const hlId = hlItem.entityId ?? "";
    const legacyOpId = `batch-conflict-pi-${randomUUID()}`;
    const legacyAdd: SyncPushOpInput = {
      clientOpId: legacyOpId,
      kind: "project.items.add",
      projectId: createdId ?? "",
      items: [{ kind: "highlight", highlightId: hlId }],
    };
    const legacyInitial = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      SyncPushInputSchema.parse({ ops: [legacyAdd] }),
    );
    expect(legacyInitial.results[0]?.status).toBe("applied");
    await spaceDb.db.execute(sql`
      update public.sync_ops
      set result_json = jsonb_set(
        result_json,
        '{serverRecord}',
        (result_json->'serverRecord') - 'projectItems'
      )
      where space_id = ${spaceId}::uuid
        and client_op_id = ${legacyOpId}
    `);
    const legacyBatchRes = await pushSpaceOps(
      spaceDb,
      principal,
      transport,
      SyncPushInputSchema.parse({
        ops: [
          {
            clientOpId: legacyOpId,
            kind: "project.items.add",
            projectId: randomUUID(),
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          legacyAdd,
        ],
      }),
    );
    expect(legacyBatchRes.results[0]?.status).toBe("rejected");
    expect(legacyBatchRes.results[1]?.status).toBe("applied");
    expect(legacyBatchRes.results[1]?.replayed).toBe(true);
    const hydratedLegacy =
      legacyBatchRes.results[1]?.status === "applied"
        ? legacyBatchRes.results[1].serverRecord?.["projectItems"]
        : undefined;
    expect(Array.isArray(hydratedLegacy) && hydratedLegacy.length === 1).toBe(
      true,
    );
  });
});
