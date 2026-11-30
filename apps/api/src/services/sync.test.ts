import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  documents,
  documentSnapshots,
  highlights,
  notes,
  projectItems,
  projects,
  recallCards,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../app";
import { pullSpaceDelta } from "./sync";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const SYNC_USER = "cc333333-3333-4333-8333-333333333333";

describe("pullSpaceDelta transaction-safe paging", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${SYNC_USER}, 'sync-svc@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, SYNC_USER));
    const first = rows[0];
    if (first === undefined) throw new Error("Expected Space for SYNC_USER");
    spaceId = first.id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${SYNC_USER}`;
    await spaceDb.close();
  });

  test("delivers row N once after open tx1 commits behind committed tx2 row N+1", async () => {
    let releaseTx1: (() => void) | undefined;
    const tx1Gate = new Promise<void>((resolve) => {
      releaseTx1 = resolve;
    });
    let markTx1Inserted: (() => void) | undefined;
    const tx1Inserted = new Promise<void>((resolve) => {
      markTx1Inserted = resolve;
    });

    const rowNId = "cc333333-0001-4333-8333-000000000001";
    const rowNPlus1Id = "cc333333-0002-4333-8333-000000000002";

    const tx1Promise = withSpaceTransaction(
      spaceDb,
      { userId: SYNC_USER, role: "authenticated" },
      async (tx) => {
        await tx.insert(documents).values({
          id: rowNId,
          spaceId,
          kind: "web",
          title: "Open Tx Row N",
        });
        markTx1Inserted?.();
        await tx1Gate;
      },
    );

    let tx1Released = false;
    const ensureReleaseTx1 = () => {
      if (!tx1Released) {
        tx1Released = true;
        releaseTx1?.();
      }
    };

    try {
      await tx1Inserted;

      await withSpaceTransaction(
        spaceDb,
        { userId: SYNC_USER, role: "authenticated" },
        async (tx) => {
          await tx.insert(documents).values({
            id: rowNPlus1Id,
            spaceId,
            kind: "web",
            title: "Committed Tx Row N+1",
          });
        },
      );

      const seenIds: string[] = [];

      const pullWhileOpen = await withSpaceTransaction(
        spaceDb,
        { userId: SYNC_USER, role: "authenticated" },
        (tx) =>
          pullSpaceDelta(tx, spaceId, {
            sinceXid: 0,
            sinceSeq: 0,
            limit: 50,
          }),
      );
      for (const d of pullWhileOpen.documents) seenIds.push(d.id);
      expect(pullWhileOpen.documents.map((d) => d.id)).toEqual([]);

      ensureReleaseTx1();
      await tx1Promise;

      const pullAfterCommit = await withSpaceTransaction(
        spaceDb,
        { userId: SYNC_USER, role: "authenticated" },
        (tx) =>
          pullSpaceDelta(tx, spaceId, {
            sinceXid: pullWhileOpen.nextCursor.xid,
            sinceSeq: pullWhileOpen.nextCursor.seq,
            limit: 50,
          }),
      );
      for (const d of pullAfterCommit.documents) seenIds.push(d.id);
      expect(pullAfterCommit.documents.map((d) => d.id)).toEqual([
        rowNId,
        rowNPlus1Id,
      ]);
      expect(pullAfterCommit.hasMore).toBe(false);

      const pullFinal = await withSpaceTransaction(
        spaceDb,
        { userId: SYNC_USER, role: "authenticated" },
        (tx) =>
          pullSpaceDelta(tx, spaceId, {
            sinceXid: pullAfterCommit.nextCursor.xid,
            sinceSeq: pullAfterCommit.nextCursor.seq,
            limit: 50,
          }),
      );
      expect(pullFinal.documents).toEqual([]);
      expect(seenIds.filter((id) => id === rowNId).length).toBe(1);
    } finally {
      ensureReleaseTx1();
      await tx1Promise;
    }
  });

  test("pages deterministically across all 5 synced tables without skips or duplicates", async () => {
    const startPull = await withSpaceTransaction(
      spaceDb,
      { userId: SYNC_USER, role: "authenticated" },
      (tx) =>
        pullSpaceDelta(tx, spaceId, {
          sinceXid: 0,
          sinceSeq: 0,
          limit: 500,
        }),
    );

    await withSpaceTransaction(
      spaceDb,
      { userId: SYNC_USER, role: "authenticated" },
      async (tx) => {
        for (let i = 0; i < 4; i += 1) {
          const docId = `cc333333-100${i}-4333-8333-000000000001`;
          const hlId = `cc333333-200${i}-4333-8333-000000000001`;
          await tx.insert(documents).values({
            id: docId,
            spaceId,
            kind: "web",
            title: `Paged Doc ${i}`,
          });
          await tx.insert(documentSnapshots).values({
            spaceId,
            documentId: docId,
            markdownContent: `# Doc ${i}`,
            extractedWith: "defuddle",
            contentHash: `snap-hash-${i}`,
          });
          await tx.insert(highlights).values({
            id: hlId,
            spaceId,
            documentId: docId,
            text: `Passage ${i}`,
            contentHash: `hl-hash-${i}`,
          });
          await tx.insert(recallCards).values({
            spaceId,
            highlightId: hlId,
            mode: "cloze",
            front: `Front ${i}`,
          });
          await tx.insert(notes).values({
            spaceId,
            title: `Note ${i}`,
            slug: `paged-note-${i}`,
            bodyMarkdown: `Body ${i}`,
          });
        }
      },
    );

    let cursor = startPull.nextCursor;
    const seen = new Set<string>();
    let totalRows = 0;
    let pages = 0;

    while (pages < 20) {
      const page = await withSpaceTransaction(
        spaceDb,
        { userId: SYNC_USER, role: "authenticated" },
        (tx) =>
          pullSpaceDelta(tx, spaceId, {
            sinceXid: cursor.xid,
            sinceSeq: cursor.seq,
            limit: 6,
          }),
      );
      pages += 1;
      const pageIds = [
        ...page.documents.map((r) => `doc:${r.id}`),
        ...page.snapshots.map((r) => `snap:${r.id}`),
        ...page.highlights.map((r) => `hl:${r.id}`),
        ...page.recallCards.map((r) => `card:${r.id}`),
        ...page.notes.map((r) => `note:${r.id}`),
      ];
      for (const key of pageIds) {
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
      totalRows += pageIds.length;
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }

    expect(totalRows).toBe(20);
    expect(seen.size).toBe(20);
    expect(pages).toBe(4);
  });

  test("preserves legacy sequence-only cursor on /v1/sync/pull when sinceXid is omitted", async () => {
    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "sync-legacy-k1",
      alg: "ES256",
      use: "sig",
    };
    const jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "sync-legacy-k1" })
      .setSubject(SYNC_USER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    const app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/sync-legacy",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
      },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 100 },
    });

    const baseline = await withSpaceTransaction(
      spaceDb,
      { userId: SYNC_USER, role: "authenticated" },
      (tx) =>
        pullSpaceDelta(tx, spaceId, {
          sinceXid: 0,
          sinceSeq: 0,
          limit: 500,
        }),
    );
    const startSeq = baseline.cursorSeq;
    expect(startSeq).toBeGreaterThan(0);

    const legacyDocIds = [
      "cc333333-3001-4333-8333-000000000001",
      "cc333333-3002-4333-8333-000000000002",
      "cc333333-3003-4333-8333-000000000003",
    ];
    for (const [idx, id] of legacyDocIds.entries()) {
      await withSpaceTransaction(
        spaceDb,
        { userId: SYNC_USER, role: "authenticated" },
        async (tx) => {
          await tx.insert(documents).values({
            id,
            spaceId,
            kind: "web",
            title: `Legacy Rollout Doc ${String(idx)}`,
          });
        },
      );
    }

    const PullResponseSchema = z.object({
      cursorSeq: z.number().int().nonnegative(),
      hasMore: z.boolean(),
      documents: z.array(
        z.object({
          id: z.string(),
          syncSeq: z.number().int().nonnegative(),
        }),
      ),
      snapshots: z.array(z.unknown()),
      highlights: z.array(z.unknown()),
      recallCards: z.array(z.unknown()),
      notes: z.array(z.unknown()),
    });

    const page1Resp = await app.request(
      `/v1/sync/pull?sinceSeq=${String(startSeq)}&limit=2`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(page1Resp.status).toBe(200);
    const page1 = PullResponseSchema.parse(await page1Resp.json());
    expect(page1.documents.map((d) => d.id)).toEqual([
      "cc333333-3001-4333-8333-000000000001",
      "cc333333-3002-4333-8333-000000000002",
    ]);
    expect(page1.hasMore).toBe(true);
    expect(page1.cursorSeq).toBeGreaterThan(startSeq);

    const page2Resp = await app.request(
      `/v1/sync/pull?sinceSeq=${String(page1.cursorSeq)}&limit=2`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(page2Resp.status).toBe(200);
    const page2 = PullResponseSchema.parse(await page2Resp.json());
    expect(page2.documents.map((d) => d.id)).toEqual([
      "cc333333-3003-4333-8333-000000000003",
    ]);
    expect(page2.hasMore).toBe(false);
    expect(page2.cursorSeq).toBeGreaterThan(page1.cursorSeq);

    const page3Resp = await app.request(
      `/v1/sync/pull?sinceSeq=${String(page2.cursorSeq)}&limit=2`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(page3Resp.status).toBe(200);
    const page3 = PullResponseSchema.parse(await page3Resp.json());
    expect(page3.documents).toEqual([]);
    expect(page3.hasMore).toBe(false);
    expect(page3.cursorSeq).toBe(page2.cursorSeq);

    const directLegacy = await withSpaceTransaction(
      spaceDb,
      { userId: SYNC_USER, role: "authenticated" },
      (tx) =>
        pullSpaceDelta(tx, spaceId, {
          sinceSeq: page1.cursorSeq,
          limit: 5,
        }),
    );
    expect(directLegacy.documents.map((d) => d.id)).toEqual([
      "cc333333-3003-4333-8333-000000000003",
    ]);
    expect(directLegacy.hasMore).toBe(false);
  });

  test("pages Projects, memberships, and soft-delete tombstones below xmin", async () => {
    const startPull = await withSpaceTransaction(
      spaceDb,
      { userId: SYNC_USER, role: "authenticated" },
      (tx) =>
        pullSpaceDelta(tx, spaceId, {
          sinceXid: 0,
          sinceSeq: 0,
          limit: 500,
        }),
    );

    const docId = "cc333333-4001-4333-8333-000000000001";
    const projId = "cc333333-4002-4333-8333-000000000001";
    const itemId = "cc333333-4003-4333-8333-000000000001";

    await withSpaceTransaction(
      spaceDb,
      { userId: SYNC_USER, role: "authenticated" },
      async (tx) => {
        await tx.insert(documents).values({
          id: docId,
          spaceId,
          kind: "web",
          title: "Project Sync Doc",
        });
        await tx.insert(projects).values({
          id: projId,
          spaceId,
          name: "Synced Project",
          descriptionMarkdown: "Offline cache",
        });
        await tx.insert(projectItems).values({
          id: itemId,
          spaceId,
          projectId: projId,
          documentId: docId,
        });
      },
    );

    let cursor = startPull.nextCursor;
    const pulledProjects: { id: string; deletedAt: string | null }[] = [];
    const pulledItems: { id: string; deletedAt: string | null }[] = [];

    for (let i = 0; i < 10; i += 1) {
      const page = await withSpaceTransaction(
        spaceDb,
        { userId: SYNC_USER, role: "authenticated" },
        (tx) =>
          pullSpaceDelta(tx, spaceId, {
            sinceXid: cursor.xid,
            sinceSeq: cursor.seq,
            limit: 1,
          }),
      );
      for (const p of page.projects) {
        pulledProjects.push({ id: p.id, deletedAt: p.deletedAt });
      }
      for (const pi of page.projectItems) {
        pulledItems.push({ id: pi.id, deletedAt: pi.deletedAt });
      }
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }

    expect(pulledProjects).toEqual([{ id: projId, deletedAt: null }]);
    expect(pulledItems).toEqual([{ id: itemId, deletedAt: null }]);

    await withSpaceTransaction(
      spaceDb,
      { userId: SYNC_USER, role: "authenticated" },
      async (tx) => {
        const now = new Date();
        await tx
          .update(projects)
          .set({ deletedAt: now })
          .where(eq(projects.id, projId));
        await tx
          .update(projectItems)
          .set({ deletedAt: now })
          .where(eq(projectItems.id, itemId));
      },
    );

    const tombstonePage = await withSpaceTransaction(
      spaceDb,
      { userId: SYNC_USER, role: "authenticated" },
      (tx) =>
        pullSpaceDelta(tx, spaceId, {
          sinceXid: cursor.xid,
          sinceSeq: cursor.seq,
          limit: 10,
        }),
    );

    expect(tombstonePage.projects).toHaveLength(1);
    expect(tombstonePage.projects[0]?.id).toBe(projId);
    expect(tombstonePage.projects[0]?.deletedAt).not.toBeNull();
    expect(tombstonePage.projectItems).toHaveLength(1);
    expect(tombstonePage.projectItems[0]?.id).toBe(itemId);
    expect(tombstonePage.projectItems[0]?.deletedAt).not.toBeNull();
  });
});
