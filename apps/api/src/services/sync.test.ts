import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  documents,
  documentSnapshots,
  highlights,
  notes,
  recallCards,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { eq } from "drizzle-orm";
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
});
