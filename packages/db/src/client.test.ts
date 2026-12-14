import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { bootSpaceDb, type SpaceDb, withSpaceTransaction } from "./client";
import {
  captureUploads,
  documents,
  highlights,
  projectItems,
  projects,
  recallCards,
  reviewEvents,
  spaces,
} from "./schema/index.generated";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aaaa1111-1111-4111-8111-111111111111";
const USER_B = "bbbb2222-2222-4222-8222-222222222222";

describe("withSpaceTransaction", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 2 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_A}, 'db-a@almetia.test'), (${USER_B}, 'db-b@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_A));
    const first = rows[0];
    if (first === undefined) throw new Error("Expected Space for USER_A");
    spaceAId = first.id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.close();
  });

  test("enforces Space RLS inside transaction and resets session state on next checkout", async () => {
    const inserted = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const rows = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "Metis Essay",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({
            id: documents.id,
            fetchError: documents.fetchError,
            fetchAttempts: documents.fetchAttempts,
          });
        return rows[0];
      },
    );
    expect(inserted?.id).toBeDefined();
    expect(inserted?.fetchError).toBeNull();
    expect(inserted?.fetchAttempts).toBe(0);

    const bobRows = await withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => tx.select({ id: documents.id }).from(documents),
    );
    expect(bobRows).toEqual([]);

    const [roleCheck] = await spaceDb.client<
      { role: string; claims: string }[]
    >`
      select current_user as role, coalesce(current_setting('request.jwt.claims', true), '') as claims
    `;
    expect(roleCheck?.role).toBe("postgres");
    expect(roleCheck?.claims).toBe("");
  });

  test("binds the agent role and grant claim only inside the transaction", async () => {
    const grantId = "6e3d8de8-479c-4830-afdc-1cfeeebc4a31";
    const [row] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "almetia_agent", grantId },
      (tx) =>
        tx.execute(
          sql`select current_user as role, current_setting('request.jwt.claims')::jsonb as claims`,
        ),
    );
    expect(row).toMatchObject({
      role: "almetia_agent",
      claims: { sub: USER_A, role: "almetia_agent", grant_id: grantId },
    });
    const [reset] = await spaceDb.client`select current_user as role`;
    expect(reset?.role).toBe("postgres");
  });

  test("rolls back partial writes when callback throws", async () => {
    const beforeCount = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) =>
        (await tx.select({ id: documents.id }).from(documents)).length,
    );

    await expect(
      withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        async (tx) => {
          await tx.insert(documents).values({
            spaceId: spaceAId,
            kind: "web",
            title: "Should Roll Back",
          });
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");

    const afterCount = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) =>
        (await tx.select({ id: documents.id }).from(documents)).length,
    );
    expect(afterCount).toBe(beforeCount);

    const [claimCheck] = await spaceDb.client<{ sub: string }[]>`
      select coalesce(current_setting('request.jwt.claim.sub', true), '') as sub
    `;
    expect(claimCheck?.sub).toBe("");
    await spaceDb.db.execute(sql`select 1`);
  });

  test("stores writer transaction id on insert and advances syncXid on update in a new transaction", async () => {
    const inserted = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const rows = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "Sync Xid Probe",
          })
          .returning({
            id: documents.id,
            syncSeq: documents.syncSeq,
            syncXid: documents.syncXid,
          });
        return rows[0];
      },
    );
    expect(inserted).toBeDefined();
    if (inserted === undefined) return;
    expect(inserted.syncXid).toBeGreaterThan(0);

    const updated = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const rows = await tx
          .update(documents)
          .set({ title: "Sync Xid Probe Updated" })
          .where(eq(documents.id, inserted.id))
          .returning({
            syncSeq: documents.syncSeq,
            syncXid: documents.syncXid,
          });
        return rows[0];
      },
    );
    expect(updated).toBeDefined();
    if (updated === undefined) return;
    expect(updated.syncXid).toBeGreaterThan(inserted.syncXid);
    expect(updated.syncSeq).toBeGreaterThan(inserted.syncSeq);
  });

  test("enforces unique (space_id, client_event_id) on reviewEvents via derived schema", async () => {
    const eventId = "cccc1111-1111-4111-8111-111111111111";
    const clientReviewedAt = new Date("2026-11-29T12:00:00.000Z");

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "Review Event Id Doc",
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (doc === undefined) throw new Error("Expected document row");

        const [hl] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: doc.id,
            text: "Review Event Id Highlight",
            contentHash: "hash-review-event-id-1",
          })
          .returning({ id: highlights.id });
        if (hl === undefined) throw new Error("Expected highlight row");

        const [card] = await tx
          .insert(recallCards)
          .values({
            spaceId: spaceAId,
            highlightId: hl.id,
            mode: "cloze",
            front: "Review Event Id Highlight",
          })
          .returning({ id: recallCards.id });
        if (card === undefined) throw new Error("Expected recall card row");

        const [event] = await tx
          .insert(reviewEvents)
          .values({
            spaceId: spaceAId,
            highlightId: hl.id,
            cardId: card.id,
            mode: "recall",
            clientEventId: eventId,
            rating: 3,
            reviewedAt: clientReviewedAt,
            clientReviewedAt,
          })
          .returning({
            clientEventId: reviewEvents.clientEventId,
            clientReviewedAt: reviewEvents.clientReviewedAt,
          });
        expect(event?.clientEventId).toBe(eventId);
        expect(event?.clientReviewedAt?.toISOString()).toBe(
          clientReviewedAt.toISOString(),
        );
        return { cardId: card.id, highlightId: hl.id };
      },
    );

    await expect(
      withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        async (tx) => {
          await tx.insert(reviewEvents).values({
            spaceId: spaceAId,
            highlightId: seeded.highlightId,
            cardId: seeded.cardId,
            mode: "recall",
            clientEventId: eventId,
            rating: 4,
            reviewedAt: clientReviewedAt,
            clientReviewedAt,
          });
        },
      ),
    ).rejects.toThrow();
  });

  test("enforces Projects active name uniqueness and syncXid via derived schema", async () => {
    const created = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "Project Schema Doc",
          })
          .returning({ id: documents.id });
        if (doc === undefined) throw new Error("Expected document row");

        const [project] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: "Derived Schema Project",
          })
          .returning({
            id: projects.id,
            syncSeq: projects.syncSeq,
            syncXid: projects.syncXid,
          });
        if (project === undefined) throw new Error("Expected project row");

        const [membership] = await tx
          .insert(projectItems)
          .values({
            spaceId: spaceAId,
            projectId: project.id,
            documentId: doc.id,
          })
          .returning({
            id: projectItems.id,
            syncXid: projectItems.syncXid,
          });
        if (membership === undefined) {
          throw new Error("Expected project item row");
        }
        return { project, membership };
      },
    );

    expect(created.project.syncXid).toBeGreaterThan(0);
    expect(created.membership.syncXid).toBeGreaterThan(0);

    await expect(
      withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        async (tx) => {
          await tx.insert(projects).values({
            spaceId: spaceAId,
            name: "  derived schema project ",
          });
        },
      ),
    ).rejects.toThrow();
  });

  test("inserts Standalone Highlight with null documentId and enforces origin check via derived schema", async () => {
    const inserted = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [hl] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: null,
            text: "Standalone derived schema highlight",
            provenance: "unverified",
            attributedTo: "Marcus Aurelius",
            contentHash: "db-standalone-hash-1",
          })
          .returning({
            id: highlights.id,
            documentId: highlights.documentId,
            provenance: highlights.provenance,
            attributedTo: highlights.attributedTo,
          });
        return hl;
      },
    );

    expect(inserted?.documentId).toBeNull();
    expect(inserted?.provenance).toBe("unverified");
    expect(inserted?.attributedTo).toBe("Marcus Aurelius");

    await expect(
      withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        async (tx) => {
          await tx.insert(highlights).values({
            spaceId: spaceAId,
            documentId: null,
            text: "Missing provenance",
            provenance: null,
            contentHash: "db-standalone-hash-bad",
          });
        },
      ),
    ).rejects.toThrow();
  });

  test("inserts captureUploads with RLS isolation and highlight import identity columns", async () => {
    const body =
      "The Odyssey (Homer)\n- Your Highlight on Location 1-2\n\nTell me, Muse.\n==========";
    const byteSize = Buffer.byteLength(body, "utf8");
    const sha256 = createHash("sha256").update(body, "utf8").digest("hex");

    const upload = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [created] = await tx
          .insert(captureUploads)
          .values({
            spaceId: spaceAId,
            provider: "kindle_clippings",
            filename: "My Clippings.txt",
            contentType: "text/plain",
            byteSize,
            sha256,
            contentText: body,
          })
          .returning({
            id: captureUploads.id,
            byteSize: captureUploads.byteSize,
            sha256: captureUploads.sha256,
          });
        return created;
      },
    );

    expect(upload?.id).toBeDefined();
    expect(upload?.byteSize).toBe(byteSize);
    expect(upload?.sha256).toBe(sha256);

    const bobUploads = await withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => tx.select({ id: captureUploads.id }).from(captureUploads),
    );
    expect(bobUploads).toEqual([]);
  });

  test("cascades Space deletion through authenticated public.delete_space_account()", async () => {
    const deleteUserId = "d17db001-1111-4111-8111-111111111111";
    await spaceDb.client`delete from auth.users where id = ${deleteUserId}`;
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${deleteUserId}, 'db-delete-b17@almetia.test')
    `;
    try {
      const [owned] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, deleteUserId));
      expect(owned).toBeDefined();
      if (owned === undefined) return;

      const deleted = await withSpaceTransaction(
        spaceDb,
        { userId: deleteUserId, role: "authenticated" },
        async (tx) => {
          const rows = await tx.execute(
            sql`select deleted_user_id, deleted_space_id from public.delete_space_account()`,
          );
          return Array.from(rows);
        },
      );
      expect(deleted).toHaveLength(1);

      const remaining = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.id, owned.id));
      expect(remaining).toHaveLength(0);
    } finally {
      await spaceDb.client`delete from auth.users where id = ${deleteUserId}`;
    }
  });

  test("supports repeatable read and read only Space transaction options", async () => {
    const settings = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const rows = await tx.execute(
          sql`select current_setting('transaction_isolation') as isolation, current_setting('transaction_read_only') as read_only`,
        );
        return Array.from(rows);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    expect(settings).toEqual([
      { isolation: "repeatable read", read_only: "on" },
    ]);
  });

  test("defaults newly signed-up Spaces to 14-day trial and exposes derived billing and lastReadAt columns", async () => {
    const trialUserId = "b18db001-1111-4111-8111-111111111111";
    await spaceDb.client`delete from auth.users where id = ${trialUserId}`;
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${trialUserId}, 'db-trial-b18@almetia.test')
    `;
    try {
      const [spaceRow] = await spaceDb.db
        .select({
          id: spaces.id,
          plan: spaces.plan,
          trialEndsAt: spaces.trialEndsAt,
          stripeCustomerId: spaces.stripeCustomerId,
          stripeSubscriptionId: spaces.stripeSubscriptionId,
          stripeSubscriptionStatus: spaces.stripeSubscriptionStatus,
          currentPeriodEnd: spaces.currentPeriodEnd,
        })
        .from(spaces)
        .where(eq(spaces.ownerId, trialUserId));
      expect(spaceRow?.plan).toBe("trial");
      expect(spaceRow?.trialEndsAt).toBeInstanceOf(Date);
      expect(spaceRow?.stripeCustomerId).toBeNull();
      expect(spaceRow?.stripeSubscriptionId).toBeNull();
      expect(spaceRow?.stripeSubscriptionStatus).toBeNull();
      expect(spaceRow?.currentPeriodEnd).toBeNull();
      if (spaceRow === undefined) return;

      const stamped = new Date("2026-12-01T12:00:00.000Z");
      const [docRow] = await withSpaceTransaction(
        spaceDb,
        { userId: trialUserId, role: "authenticated" },
        async (tx) =>
          tx
            .insert(documents)
            .values({
              spaceId: spaceRow.id,
              kind: "web",
              title: "Trial Reader Doc",
              readingProgress: 0.4,
              lastReadAt: stamped,
            })
            .returning({
              id: documents.id,
              lastReadAt: documents.lastReadAt,
            }),
      );
      expect(docRow?.lastReadAt?.toISOString()).toBe(stamped.toISOString());
    } finally {
      await spaceDb.client`delete from auth.users where id = ${trialUserId}`;
    }
  });

  test("round-trips documents.titleEmbedding and populates generated titleTsv through Drizzle", async () => {
    const searchUserId = "a0194000-0000-4000-8000-000000000001";
    const vector = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
    await spaceDb.client`delete from auth.users where id = ${searchUserId}`;
    try {
      await spaceDb.client`
        insert into auth.users (id, email)
        values (${searchUserId}, 'db-title-vec@almetia.test')
      `;
      const [spaceRow] = await spaceDb.client<{ id: string }[]>`
        select id from public.spaces where owner_id = ${searchUserId}
      `;
      expect(spaceRow).toBeDefined();
      if (spaceRow === undefined) return;

      const [inserted] = await withSpaceTransaction(
        spaceDb,
        { userId: searchUserId, role: "authenticated" },
        async (tx) =>
          tx
            .insert(documents)
            .values({
              spaceId: spaceRow.id,
              kind: "web",
              title: "Sextant Calibration Manual",
              author: "Mary Somerville",
              titleEmbedding: vector,
            })
            .returning({
              id: documents.id,
              titleTsv: documents.titleTsv,
              titleEmbedding: documents.titleEmbedding,
            }),
      );
      expect(inserted?.titleEmbedding?.length).toBe(1536);
      expect(inserted?.titleEmbedding?.[0]).toBe(1);
      expect(inserted?.titleTsv).toContain("sextant");
      expect(inserted?.titleTsv).toContain("somervil");
    } finally {
      await spaceDb.client`delete from auth.users where id = ${searchUserId}`;
    }
  });
});
