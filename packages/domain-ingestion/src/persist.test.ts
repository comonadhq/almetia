import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  parseInboundNewsletter,
  parseKindleClippings,
  parseKindleNotebookHighlightsHtml,
  parseKoboBookmarks,
  parseReadwiseReaderV3,
  parseReadwiseV2Export,
} from "@almetia/connectors";
import {
  bootSpaceDb,
  chunks,
  documentSnapshots,
  documents,
  highlights,
  type SpaceDb,
  sources,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { and, eq, isNull } from "drizzle-orm";
import {
  type PersistedSnapshotMediaTarget,
  persistImportBatch,
} from "./persist";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_PERSIST = "b1611111-1111-4111-8111-111111111111";

describe("persistImportBatch [control:b16-repeat-import-identity]", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_PERSIST}, 'persist-b16@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_PERSIST));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for USER_PERSIST");
    spaceId = row.id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_PERSIST}`;
    await spaceDb.close();
  });

  test("preserves IDs, protects user edits, fills only empty local notes, and never resurrects deleted rows", async () => {
    const firstBatch = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 501,
          title: "Meditations",
          author: "Marcus Aurelius",
          category: "books",
          asin: "B000MEDIT1",
          highlights: [
            {
              id: 8001,
              text: "The impediment to action advances action.",
              note: "Original upstream note",
              location: 10,
            },
            {
              id: 8002,
              text: "Waste no more time arguing what a good person should be.",
              note: null,
              location: 20,
            },
            {
              id: 8003,
              text: "You have power over your mind.",
              note: null,
              location: 30,
            },
          ],
        },
      ],
    });

    const first = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, firstBatch),
    );
    expect(first.documentsCreated).toBe(1);
    expect(first.highlightsCreated).toBe(3);

    const beforeRows = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select()
          .from(highlights)
          .where(
            and(eq(highlights.spaceId, spaceId), isNull(highlights.deletedAt)),
          ),
    );
    const hl1 = beforeRows.find(
      (r) => r.importExternalId === "readwise:v2:8001",
    );
    const hl2 = beforeRows.find(
      (r) => r.importExternalId === "readwise:v2:8002",
    );
    const hl3 = beforeRows.find(
      (r) => r.importExternalId === "readwise:v2:8003",
    );
    expect(hl1).toBeDefined();
    expect(hl2).toBeDefined();
    expect(hl3).toBeDefined();
    if (hl1 === undefined || hl2 === undefined || hl3 === undefined) return;

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        await tx
          .update(highlights)
          .set({
            text: "User-edited impediment quote.",
            note: "User personal reflection",
            contentHash: "edited-hash-8001",
          })
          .where(eq(highlights.id, hl1.id));
        await tx
          .update(highlights)
          .set({ deletedAt: new Date() })
          .where(eq(highlights.id, hl3.id));
      },
    );

    const secondBatch = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 501,
          title: "Meditations",
          author: "Marcus Aurelius",
          category: "books",
          asin: "B000MEDIT1",
          highlights: [
            {
              id: 8001,
              text: "The impediment to action advances action.",
              note: "Changed upstream note must NOT overwrite",
              location: 10,
            },
            {
              id: 8002,
              text: "Waste no more time arguing what a good person should be.",
              note: "Filled from upstream because local note was empty",
              location: 20,
            },
            {
              id: 8003,
              text: "You have power over your mind.",
              note: "Must not resurrect deleted highlight",
              location: 30,
            },
          ],
        },
      ],
    });

    const second = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, secondBatch),
    );
    expect(second.documentsCreated).toBe(0);
    expect(second.documentsMatched).toBe(1);
    expect(second.highlightsCreated).toBe(0);
    expect(second.highlightsSkipped).toBe(3);

    const afterRows = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx.select().from(highlights).where(eq(highlights.spaceId, spaceId)),
    );
    expect(afterRows).toHaveLength(3);
    const after1 = afterRows.find((r) => r.id === hl1.id);
    const after2 = afterRows.find((r) => r.id === hl2.id);
    const after3 = afterRows.find((r) => r.id === hl3.id);
    expect(after1?.text).toBe("User-edited impediment quote.");
    expect(after1?.note).toBe("User personal reflection");
    expect(after2?.note).toBe(
      "Filled from upstream because local note was empty",
    );
    expect(after3?.deletedAt).not.toBeNull();

    const hl2Chunks = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ content: chunks.content })
          .from(chunks)
          .where(
            and(
              eq(chunks.spaceId, spaceId),
              eq(chunks.highlightId, hl2.id),
              isNull(chunks.deletedAt),
            ),
          ),
    );
    expect(hl2Chunks[0]?.content).toContain(
      "Filled from upstream because local note was empty",
    );
  });

  test("matches Kindle Clippings and Kindle Cloud by normalized (title, author), safely backfills asin, and deduplicates concurrent Sources", async () => {
    const clippings = parseKindleClippings(
      [
        "The Odyssey (Homer)",
        "- Your Highlight on page 1 | Location 10-15 | Added on Friday, November 1, 2026 9:00:00 AM",
        "",
        "Tell me, Muse, of the man of many turns.",
        "==========",
      ].join("\n"),
    );

    const [r1, r2] = await Promise.all([
      withSpaceTransaction(
        spaceDb,
        { userId: USER_PERSIST, role: "authenticated" },
        (tx) => persistImportBatch(tx, spaceId, clippings),
      ),
      withSpaceTransaction(
        spaceDb,
        { userId: USER_PERSIST, role: "authenticated" },
        (tx) => persistImportBatch(tx, spaceId, clippings),
      ),
    ]);
    expect(r1.sourceId).toBe(r2.sourceId);

    const usbSources = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ id: sources.id })
          .from(sources)
          .where(
            and(
              eq(sources.spaceId, spaceId),
              eq(sources.kind, "kindle_usb"),
              isNull(sources.deletedAt),
            ),
          ),
    );
    expect(usbSources).toHaveLength(1);

    const cloudHtml = `
      <div id="kp-notebook-annotations">
        <div class="a-row a-spacing-base">
          <span id="annotationHighlightHeader">Yellow highlight | Location: 40</span>
          <span id="highlight">Endure, my heart; you have endured worse.</span>
        </div>
      </div>
    `;
    const cloudSummary = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, {
          sourceKind: "kindle_cloud",
          sourceName: "Kindle Cloud Notebook",
          documents: [
            {
              kind: "book",
              title: "  the odyssey! ",
              author: "By: Homer",
              canonicalUrl: null,
              asin: "B000ODYSSEY9",
              externalId: "kindle:B000ODYSSEY9",
              readingStatus: "archived",
              brainStatus: "evergreen",
              tags: [],
              htmlContent: null,
              highlights: parseKindleNotebookHighlightsHtml(
                cloudHtml,
                "B000ODYSSEY9",
              ),
            },
          ],
        }),
    );
    expect(cloudSummary.documentsCreated).toBe(0);
    expect(cloudSummary.documentsMatched).toBe(1);
    expect(cloudSummary.highlightsCreated).toBe(1);

    const odysseyDocs = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ id: documents.id, asin: documents.asin })
          .from(documents)
          .where(
            and(
              eq(documents.spaceId, spaceId),
              eq(documents.title, "The Odyssey"),
              isNull(documents.deletedAt),
            ),
          ),
    );
    expect(odysseyDocs).toHaveLength(1);
    expect(odysseyDocs[0]?.asin).toBe("B000ODYSSEY9");
  });

  test("never resurrects soft-deleted Documents and guards asin backfill collisions", async () => {
    const batch = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 777,
          title: "Enchiridion",
          author: "Epictetus",
          category: "books",
          asin: "B000EPICT1",
          highlights: [
            {
              id: 9101,
              text: "Some things are in our control and others not.",
              location: 5,
            },
          ],
        },
      ],
    });
    const first = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, batch),
    );
    expect(first.documentsCreated).toBe(1);
    expect(first.highlightsCreated).toBe(1);

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        await tx
          .update(documents)
          .set({ deletedAt: new Date() })
          .where(
            and(
              eq(documents.spaceId, spaceId),
              eq(documents.asin, "B000EPICT1"),
            ),
          );
      },
    );

    const repeat = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, batch),
    );
    expect(repeat.documentsCreated).toBe(0);
    expect(repeat.documentsMatched).toBe(1);
    expect(repeat.highlightsCreated).toBe(0);
    expect(repeat.highlightsSkipped).toBe(1);

    const activeEnchiridion = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ id: documents.id })
          .from(documents)
          .where(
            and(
              eq(documents.spaceId, spaceId),
              eq(documents.asin, "B000EPICT1"),
              isNull(documents.deletedAt),
            ),
          ),
    );
    expect(activeEnchiridion).toHaveLength(0);
  });

  test("locks matched Highlights before merging upstream notes so overlapping edits and chunk refreshes are never overwritten", async () => {
    const seedBatch = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 950,
          title: "Concurrency Manual",
          author: "Lock Author",
          category: "books",
          asin: "B000LOCK01",
          highlights: [
            {
              id: 9501,
              text: "Original lock race quote.",
              note: null,
              location: 11,
            },
            {
              id: 9502,
              text: "Original text before concurrent edit.",
              note: null,
              location: 22,
            },
          ],
        },
      ],
    });
    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, seedBatch),
    );
    expect(seeded.highlightsCreated).toBe(2);

    const seededRows = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({
            id: highlights.id,
            importExternalId: highlights.importExternalId,
          })
          .from(highlights)
          .where(
            and(eq(highlights.spaceId, spaceId), isNull(highlights.deletedAt)),
          ),
    );
    const hlNoteRace = seededRows.find(
      (r) => r.importExternalId === "readwise:v2:9501",
    );
    const hlTextRace = seededRows.find(
      (r) => r.importExternalId === "readwise:v2:9502",
    );
    expect(hlNoteRace).toBeDefined();
    expect(hlTextRace).toBeDefined();
    if (hlNoteRace === undefined || hlTextRace === undefined) return;

    let markLocked!: () => void;
    const lockedReady = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let releaseEdit!: () => void;
    const editBarrier = new Promise<void>((resolve) => {
      releaseEdit = resolve;
    });

    const editTxPromise = withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        await tx
          .select({ id: highlights.id })
          .from(highlights)
          .where(eq(highlights.id, hlNoteRace.id))
          .for("update");
        await tx
          .select({ id: highlights.id })
          .from(highlights)
          .where(eq(highlights.id, hlTextRace.id))
          .for("update");

        await tx
          .update(highlights)
          .set({
            text: "User edited text while locked.",
            note: "User saved note while locked.",
          })
          .where(eq(highlights.id, hlNoteRace.id));
        await tx
          .update(chunks)
          .set({
            content:
              "User edited text while locked.\n\nNote: User saved note while locked.",
          })
          .where(
            and(
              eq(chunks.highlightId, hlNoteRace.id),
              isNull(chunks.deletedAt),
            ),
          );

        await tx
          .update(highlights)
          .set({
            text: "User edited text keeping note empty.",
          })
          .where(eq(highlights.id, hlTextRace.id));
        await tx
          .update(chunks)
          .set({
            content: "User edited text keeping note empty.",
          })
          .where(
            and(
              eq(chunks.highlightId, hlTextRace.id),
              isNull(chunks.deletedAt),
            ),
          );

        markLocked();
        await editBarrier;
      },
    );

    await lockedReady;

    const repeatBatch = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 950,
          title: "Concurrency Manual",
          author: "Lock Author",
          category: "books",
          asin: "B000LOCK01",
          highlights: [
            {
              id: 9501,
              text: "Original lock race quote.",
              note: "Upstream racing note",
              location: 11,
            },
            {
              id: 9502,
              text: "Original text before concurrent edit.",
              note: "Upstream note after text edit",
              location: 22,
            },
          ],
        },
      ],
    });

    const importTxPromise = withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, repeatBatch),
    );

    // Wait until importTxPromise blocks on editTxPromise's row lock in Postgres
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const blocked = await spaceDb.client<{ count: string }[]>`
        select count(*)::text as count
        from pg_locks
        where granted = false
      `;
      if (Number(blocked[0]?.count ?? "0") > 0) {
        break;
      }
      await Bun.sleep(10);
    }

    releaseEdit();
    await Promise.all([editTxPromise, importTxPromise]);

    const afterNoteRace = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        const [hl] = await tx
          .select({ text: highlights.text, note: highlights.note })
          .from(highlights)
          .where(eq(highlights.id, hlNoteRace.id))
          .limit(1);
        const [ch] = await tx
          .select({ content: chunks.content })
          .from(chunks)
          .where(
            and(
              eq(chunks.highlightId, hlNoteRace.id),
              isNull(chunks.deletedAt),
            ),
          )
          .limit(1);
        return { hl, ch };
      },
    );
    expect(afterNoteRace.hl?.text).toBe("User edited text while locked.");
    expect(afterNoteRace.hl?.note).toBe("User saved note while locked.");
    expect(afterNoteRace.ch?.content).toBe(
      "User edited text while locked.\n\nNote: User saved note while locked.",
    );

    const afterTextRace = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        const [hl] = await tx
          .select({ text: highlights.text, note: highlights.note })
          .from(highlights)
          .where(eq(highlights.id, hlTextRace.id))
          .limit(1);
        const [ch] = await tx
          .select({ content: chunks.content })
          .from(chunks)
          .where(
            and(
              eq(chunks.highlightId, hlTextRace.id),
              isNull(chunks.deletedAt),
            ),
          )
          .limit(1);
        return { hl, ch };
      },
    );
    expect(afterTextRace.hl?.text).toBe("User edited text keeping note empty.");
    expect(afterTextRace.hl?.note).toBe("Upstream note after text edit");
    expect(afterTextRace.ch?.content).toBe(
      "User edited text keeping note empty.\n\nNote: Upstream note after text edit",
    );
  });

  test("retains incoming Source external identity when merging ASIN-less books across Sources so later title edits match the same Document", async () => {
    const clippings = parseKindleClippings(
      [
        "The Republic (Plato)",
        "- Your Highlight on Location 10-14 | Added on Friday, November 2, 2026 9:00:00 AM",
        "",
        "The beginning is the most important part of the work.",
        "==========",
      ].join("\n"),
    );
    const kc = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, clippings),
    );
    expect(kc.documentsCreated).toBe(1);
    expect(kc.highlightsCreated).toBe(1);

    const [initialDoc] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ id: documents.id })
          .from(documents)
          .where(
            and(
              eq(documents.spaceId, spaceId),
              eq(documents.title, "The Republic"),
              isNull(documents.deletedAt),
            ),
          )
          .limit(1),
    );
    expect(initialDoc).toBeDefined();
    if (initialDoc === undefined) return;

    const rwMerge = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 9601,
          title: "The Republic",
          author: "Plato",
          category: "books",
          asin: null,
          highlights: [
            {
              id: 96001,
              text: "Courage is knowing what not to fear.",
              note: null,
              location: 50,
            },
          ],
        },
      ],
    });
    const merged = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, rwMerge),
    );
    expect(merged.documentsCreated).toBe(0);
    expect(merged.documentsMatched).toBe(1);
    expect(merged.highlightsCreated).toBe(1);

    const rwRenamed = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 9601,
          title: "The Republic: Complete Edition",
          author: "Plato and Allan Bloom",
          category: "books",
          asin: null,
          highlights: [
            {
              id: 96001,
              text: "Courage is knowing what not to fear.",
              note: null,
              location: 50,
            },
            {
              id: 96002,
              text: "Necessity is the mother of invention.",
              note: null,
              location: 90,
            },
          ],
        },
      ],
    });
    const afterRename = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, rwRenamed),
    );
    expect(afterRename.documentsCreated).toBe(0);
    expect(afterRename.documentsMatched).toBe(1);
    expect(afterRename.highlightsCreated).toBe(1);
    expect(afterRename.highlightsSkipped).toBe(1);

    const docHighlights = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ id: highlights.id })
          .from(highlights)
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              eq(highlights.documentId, initialDoc.id),
              isNull(highlights.deletedAt),
            ),
          ),
    );
    expect(docHighlights).toHaveLength(3);

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        await tx
          .update(documents)
          .set({ deletedAt: new Date() })
          .where(eq(documents.id, initialDoc.id));
      },
    );

    const rwAfterDelete = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 9601,
          title: "Republic (Third Title Revision)",
          author: "Plato",
          category: "books",
          asin: null,
          highlights: [
            {
              id: 96003,
              text: "Should never resurrect soft-deleted Document.",
              note: null,
              location: 120,
            },
          ],
        },
      ],
    });
    const skippedDeleted = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, rwAfterDelete),
    );
    expect(skippedDeleted.documentsCreated).toBe(0);
    expect(skippedDeleted.documentsMatched).toBe(1);
    expect(skippedDeleted.highlightsCreated).toBe(0);
  });

  test("retains additional provider external identities on matched Highlights so later upstream text or location edits match and deleted rows never resurrect", async () => {
    const koboBatch = parseKoboBookmarks({
      bookmarks: [
        {
          bookmarkId: "kobo-dw-1",
          volumeId: "kobo-vol-dw",
          title: "Deep Work",
          author: "Cal Newport",
          text: "Clarity about what matters provides clarity about what does not.",
          annotation: null,
          location: "100",
        },
      ],
    });
    const first = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, koboBatch),
    );
    expect(first.documentsCreated).toBe(1);
    expect(first.highlightsCreated).toBe(1);

    const [initialHl] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ id: highlights.id, documentId: highlights.documentId })
          .from(highlights)
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              eq(highlights.importExternalId, "kobo:kobo-dw-1"),
            ),
          )
          .limit(1),
    );
    expect(initialHl).toBeDefined();
    if (initialHl === undefined || initialHl.documentId === null) return;

    // Second provider (Readwise) merges the same passage+location by hash and carries its own Highlight ID
    const rwMerge = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 9701,
          title: "Deep Work",
          author: "Cal Newport",
          category: "books",
          asin: null,
          highlights: [
            {
              id: 97001,
              text: "Clarity about what matters provides clarity about what does not.",
              note: null,
              location: 100,
            },
          ],
        },
      ],
    });
    const merged = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, rwMerge),
    );
    expect(merged.documentsCreated).toBe(0);
    expect(merged.highlightsCreated).toBe(0);
    expect(merged.highlightsSkipped).toBe(1);

    // Later Readwise export edits passage punctuation and location while keeping highlight id 97001
    const rwEditedUpstream = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 9701,
          title: "Deep Work",
          author: "Cal Newport",
          category: "books",
          asin: null,
          highlights: [
            {
              id: 97001,
              text: "Clarity about what matters provides clarity about what does not!",
              note: null,
              location: 105,
            },
          ],
        },
      ],
    });
    const afterUpstreamEdit = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, rwEditedUpstream),
    );
    expect(afterUpstreamEdit.highlightsCreated).toBe(0);
    expect(afterUpstreamEdit.highlightsSkipped).toBe(1);

    const allDocHighlights = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ id: highlights.id })
          .from(highlights)
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              eq(highlights.documentId, initialHl.documentId ?? ""),
            ),
          ),
    );
    expect(allDocHighlights).toHaveLength(1);
    expect(allDocHighlights[0]?.id).toBe(initialHl.id);

    // Soft-delete the merged Highlight and re-import Readwise with a third text/location revision
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        await tx
          .update(highlights)
          .set({ deletedAt: new Date() })
          .where(eq(highlights.id, initialHl.id));
      },
    );

    const rwAfterDelete = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 9701,
          title: "Deep Work",
          author: "Cal Newport",
          category: "books",
          asin: null,
          highlights: [
            {
              id: 97001,
              text: "Clarity about what matters — revised edition.",
              note: null,
              location: 110,
            },
          ],
        },
      ],
    });
    const skippedDeletedHl = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, rwAfterDelete),
    );
    expect(skippedDeletedHl.highlightsCreated).toBe(0);
    expect(skippedDeletedHl.highlightsSkipped).toBe(1);
  });

  test("converts Readwise Reader v3 HTML into clean Markdown with preserved image URLs and emits onSnapshotCreated [criterion:B07-SOURCES-1]", async () => {
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-img-1",
          title: "Mitochondria Reader Import",
          source_url: "https://example.com/posts/mitochondria",
          category: "article",
          location: "new",
          html_content:
            '<article><p>Intro paragraph.</p><figure><img src="/img/heat.png" alt="Heat Map" /></figure></article>',
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    expect(createdSnapshots[0]?.hasExternalMedia).toBe(true);
    const snapId = createdSnapshots[0]?.snapshotId ?? "";
    const [snap] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, snapId)),
    );
    expect(snap?.markdownContent).toContain("Intro paragraph.");
    expect(snap?.markdownContent).toContain(
      "![Heat Map](https://example.com/img/heat.png)",
    );
  });

  test("preserves div and loose text outside recognized block tags during Readwise HTML imports", async () => {
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-div-body-1",
          title: "Div Body Essay",
          source_url: "https://example.com/posts/div-body",
          category: "article",
          location: "new",
          html_content:
            "<h1>Title</h1><div>Full article body</div><div><p>Lead paragraph.</p><div>Secondary div body</div>Trailing loose text</div>",
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    const target = createdSnapshots[0];
    if (target === undefined) throw new Error("Expected snapshot target");
    const { snap, docChunks } = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        const [snapRow] = await tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, target.snapshotId));
        const chunkRows = await tx
          .select({ content: chunks.content })
          .from(chunks)
          .where(
            and(
              eq(chunks.documentId, target.documentId),
              isNull(chunks.deletedAt),
            ),
          );
        return { snap: snapRow, docChunks: chunkRows };
      },
    );
    expect(snap?.markdownContent).toContain("# Title");
    expect(snap?.markdownContent).toContain("Full article body");
    expect(snap?.markdownContent).toContain("Lead paragraph.");
    expect(snap?.markdownContent).toContain("Secondary div body");
    expect(snap?.markdownContent).toContain("Trailing loose text");
    const combinedChunks = docChunks.map((c) => c.content).join("\n");
    expect(combinedChunks).toContain("Full article body");
    expect(combinedChunks).toContain("Secondary div body");
    expect(combinedChunks).toContain("Trailing loose text");
  });

  test("preserves escaped literal markup in converted Readwise HTML Markdown and search chunks", async () => {
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-escaped-markup-1",
          title: "Escaped Markup Essay",
          source_url: "https://example.com/posts/escaped-markup",
          category: "article",
          location: "new",
          html_content:
            "<p>Use <code>&lt;Widget&gt;</code> here and compare &lt;section&gt; tags.</p>",
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    const target = createdSnapshots[0];
    if (target === undefined) throw new Error("Expected snapshot target");
    const { snap, docChunks } = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        const [snapRow] = await tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, target.snapshotId));
        const chunkRows = await tx
          .select({ content: chunks.content })
          .from(chunks)
          .where(
            and(
              eq(chunks.documentId, target.documentId),
              isNull(chunks.deletedAt),
            ),
          );
        return { snap: snapRow, docChunks: chunkRows };
      },
    );
    expect(snap?.markdownContent).toContain("Widget");
    expect(snap?.markdownContent).toContain("section");
    const combinedChunks = docChunks.map((c) => c.content).join("\n");
    expect(combinedChunks).toContain("Widget");
    expect(combinedChunks).toContain("section");
  });

  test("preserves autolinks, inline code tags, and paragraph breaks in plain Markdown Readwise imports", async () => {
    const plainMarkdown = [
      "Project link: <https://example.com/details>",
      "",
      "Here is `<p>hi</p>` and <Widget> in prose.",
      "",
      "Next paragraph.",
    ].join("\n");
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-plain-md-autolink-1",
          title: "Plain Markdown Notes",
          source_url: "https://example.com/posts/plain-md",
          category: "article",
          location: "new",
          html_content: plainMarkdown,
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    const target = createdSnapshots[0];
    if (target === undefined) throw new Error("Expected snapshot target");
    const { snap, docChunks } = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        const [snapRow] = await tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, target.snapshotId));
        const chunkRows = await tx
          .select({ content: chunks.content })
          .from(chunks)
          .where(
            and(
              eq(chunks.documentId, target.documentId),
              isNull(chunks.deletedAt),
            ),
          );
        return { snap: snapRow, docChunks: chunkRows };
      },
    );
    expect(snap?.markdownContent).toContain(
      "Project link: <https://example.com/details>\n\n",
    );
    expect(snap?.markdownContent).toContain("`<p>hi</p>`");
    expect(snap?.markdownContent).toContain("\n\nNext paragraph.");
    const combinedChunks = docChunks.map((c) => c.content).join("\n");
    expect(combinedChunks).toContain("https://example.com/details");
    expect(combinedChunks).toContain("Next paragraph.");
  });

  test("preserves literal HTML inside Markdown indented code blocks while still converting indented standalone HTML in Readwise imports", async () => {
    const markdownWithIndentedCode = [
      "- Main text",
      "",
      "      <div>Literal example</div>",
      "",
      "- More narrative.",
    ].join("\n");
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-md-indented-code-1",
          title: "Markdown Indented Code Notes",
          source_url: "https://example.com/posts/md-indented-code",
          category: "article",
          location: "new",
          html_content: markdownWithIndentedCode,
        },
        {
          id: "rw-v3-indented-html-1",
          title: "Indented Standalone HTML",
          source_url: "https://example.com/posts/indented-html",
          category: "article",
          location: "new",
          html_content: "    <div>Actual HTML fragment</div>",
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(2);
    const mdTarget = createdSnapshots[0];
    const htmlTarget = createdSnapshots[1];
    if (mdTarget === undefined || htmlTarget === undefined) {
      throw new Error("Expected two snapshot targets");
    }
    const { mdSnap, htmlSnap } = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        const [mdRow] = await tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, mdTarget.snapshotId));
        const [htmlRow] = await tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, htmlTarget.snapshotId));
        return { mdSnap: mdRow, htmlSnap: htmlRow };
      },
    );
    expect(mdSnap?.markdownContent).toBe(markdownWithIndentedCode);
    expect(htmlSnap?.markdownContent).toBe("Actual HTML fragment");
  });

  test("preserves Markdown structure and indented iframe code examples when inline HTML appears in Readwise imports", async () => {
    const markdownWithInlineEmAndCode = [
      "Heading",
      "=======",
      "",
      "- Main text with <em>emphasis</em>",
      "",
      '      <iframe src="https://example.test/sample">Literal tutorial example</iframe>',
      "",
      "- More narrative.",
    ].join("\n");
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-md-inline-em-1",
          title: "Markdown With Inline EM",
          source_url: "https://example.com/posts/md-inline-em",
          category: "article",
          location: "new",
          html_content: markdownWithInlineEmAndCode,
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    const target = createdSnapshots[0];
    if (target === undefined) throw new Error("Expected snapshot target");
    const { snap, docChunks } = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        const [snapRow] = await tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, target.snapshotId));
        const chunkRows = await tx
          .select({ content: chunks.content })
          .from(chunks)
          .where(
            and(
              eq(chunks.documentId, target.documentId),
              isNull(chunks.deletedAt),
            ),
          );
        return { snap: snapRow, docChunks: chunkRows };
      },
    );
    expect(snap?.markdownContent).toBe(markdownWithInlineEmAndCode);
    const combinedChunks = docChunks.map((c) => c.content).join("\n");
    expect(combinedChunks).toContain("Literal tutorial example");
  });

  test("preserves Markdown with indented code and inline img while still converting blank-line HTML figure containers in Readwise imports", async () => {
    const markdownWithCodeAndImg = [
      "Before <em>text</em>.",
      "",
      '    echo "hello"',
      "",
      'After <img src="https://cdn.example/feed.png" alt="Chart">',
    ].join("\n");
    const htmlWithBlankLineInsideFigure = [
      "<div>",
      "",
      "#1 Product Launch",
      "",
      "<p>Intro</p>",
      "",
      "<figure>",
      "",
      "# Overview",
      "",
      '<img src="https://cdn.example/hero.png" alt="Chart">',
      "</figure>",
      "</div>",
    ].join("\n");
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-md-code-img-1",
          title: "Markdown Code And Img",
          source_url: "https://example.com/posts/md-code-img",
          category: "article",
          location: "new",
          html_content: markdownWithCodeAndImg,
        },
        {
          id: "rw-v3-html-figure-hash-1",
          title: "HTML Figure Container",
          source_url: "https://example.com/posts/html-figure-hash",
          category: "article",
          location: "new",
          html_content: htmlWithBlankLineInsideFigure,
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(2);
    const mdTarget = createdSnapshots[0];
    const htmlTarget = createdSnapshots[1];
    if (mdTarget === undefined || htmlTarget === undefined) {
      throw new Error("Expected two snapshot targets");
    }
    expect(htmlTarget.hasExternalMedia).toBe(true);
    const { mdSnap, htmlSnap } = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        const [mdRow] = await tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, mdTarget.snapshotId));
        const [htmlRow] = await tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, htmlTarget.snapshotId));
        return { mdSnap: mdRow, htmlSnap: htmlRow };
      },
    );
    expect(mdSnap?.markdownContent).toBe(
      [
        "Before <em>text</em>.",
        "",
        '    echo "hello"',
        "",
        "After ![Chart](https://cdn.example/feed.png)",
      ].join("\n"),
    );
    expect(htmlSnap?.markdownContent).toContain("# Overview");
    expect(htmlSnap?.markdownContent).toContain(
      "![Chart](https://cdn.example/hero.png)",
    );
  });

  test("preserves Markdown headings and code fences after a closed div with a quoted tag attribute in Readwise imports", async () => {
    const markdownWithQuotedAttrDiv = [
      '<div data-example="<div>">Old layout</div>',
      "",
      "# Heading",
      "",
      "```txt",
      "fenced line",
      "```",
    ].join("\n");
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-quoted-attr-div-1",
          title: "Quoted Attr Div Markdown",
          source_url: "https://example.com/posts/quoted-attr-div",
          category: "article",
          location: "new",
          html_content: markdownWithQuotedAttrDiv,
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    const target = createdSnapshots[0];
    if (target === undefined) throw new Error("Expected snapshot target");
    const [snap] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, target.snapshotId)),
    );
    expect(snap?.markdownContent).toContain("# Heading");
    expect(snap?.markdownContent).toContain("```txt\nfenced line\n```");
  });

  test("preserves Markdown headings and code fences after multiline raw-text title blocks in Readwise imports", async () => {
    const markdownWithMultilineTitle = [
      "<title>",
      "",
      "<div>",
      "</title>",
      "",
      "# Heading",
      "",
      "```txt",
      "fenced line",
      "```",
    ].join("\n");
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-multiline-title-1",
          title: "Multiline Title Markdown",
          source_url: "https://example.com/posts/multiline-title",
          category: "article",
          location: "new",
          html_content: markdownWithMultilineTitle,
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    const target = createdSnapshots[0];
    if (target === undefined) throw new Error("Expected snapshot target");
    const [snap] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, target.snapshotId)),
    );
    expect(snap?.markdownContent).toContain("# Heading");
    expect(snap?.markdownContent).toContain("```txt\nfenced line\n```");
  });

  test("reports hasExternalMedia true when Readwise Markdown-classified content preserves an img only in sanitizedHtml", async () => {
    const markdownWithRawHtmlImg = [
      "# Heading",
      "",
      '<img src="https://example.com/a.png" alt="caption">',
    ].join("\n");
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-html-only-img-1",
          title: "Markdown Heading With Raw Img",
          source_url: "https://example.com/posts/html-only-img",
          category: "article",
          location: "new",
          html_content: markdownWithRawHtmlImg,
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    expect(createdSnapshots[0]?.hasExternalMedia).toBe(true);
  });

  test("resolves relative newsletter images against canonicalUrl and reports hasExternalMedia true during persistImportBatch", async () => {
    const parsed = parseInboundNewsletter({
      from: "Weekly Digest <weekly@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Relative Image Persist Test",
      canonicalUrl: "https://example.com/issues/weekly",
      html: '<p>Intro <img src="fig.png" alt="Figure"></p>',
      messageId: "<msg-relative-persist@example.com>",
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, parsed.batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    const target = createdSnapshots[0];
    if (target === undefined) throw new Error("Expected snapshot target");
    expect(target.hasExternalMedia).toBe(true);

    const [snap] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, target.snapshotId)),
    );
    expect(snap?.markdownContent).toBe(
      "Intro ![Figure](https://example.com/issues/fig.png)",
    );
  });

  test("resolves relative Readwise Markdown and HTML images against source_url before canonicalization strips trailing slashes", async () => {
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-trailing-slash-md-1",
          title: "Relative Directory Markdown",
          source_url: "https://example.test/posts/relative/",
          category: "article",
          location: "new",
          html_content: "![Figure](p.png)",
        },
        {
          id: "rw-v3-trailing-slash-html-1",
          title: "Relative Directory HTML",
          source_url: "https://example.test/posts/relative-html/",
          category: "article",
          location: "new",
          html_content: '<p><img src="p.png" alt="Figure"></p>',
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(2);
    const mdTarget = createdSnapshots[0];
    const htmlTarget = createdSnapshots[1];
    if (mdTarget === undefined || htmlTarget === undefined) {
      throw new Error("Expected two snapshot targets");
    }
    expect(mdTarget.hasExternalMedia).toBe(true);
    expect(htmlTarget.hasExternalMedia).toBe(true);

    const { mdSnap, htmlSnap } = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      async (tx) => {
        const [mdRow] = await tx
          .select({
            markdownContent: documentSnapshots.markdownContent,
            sanitizedHtml: documentSnapshots.sanitizedHtml,
          })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, mdTarget.snapshotId));
        const [htmlRow] = await tx
          .select({
            markdownContent: documentSnapshots.markdownContent,
            sanitizedHtml: documentSnapshots.sanitizedHtml,
          })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, htmlTarget.snapshotId));
        return { mdSnap: mdRow, htmlSnap: htmlRow };
      },
    );
    expect(mdSnap?.markdownContent).toBe(
      "![Figure](https://example.test/posts/relative/p.png)",
    );
    expect(htmlSnap?.markdownContent).toBe(
      "![Figure](https://example.test/posts/relative-html/p.png)",
    );
    expect(htmlSnap?.sanitizedHtml).toContain(
      'src="https://example.test/posts/relative-html/p.png"',
    );
  });

  test("does not emit external media or live img tags in sanitizedHtml for literal HTML inside Readwise Markdown code blocks or code spans", async () => {
    const fencedSample = [
      "```html",
      '<img src="https://example.test/sample.png">',
      "```",
    ].join("\n");
    const indentedSample = [
      "# Guide",
      "",
      '    <img src="https://example.test/indented.png">',
    ].join("\n");
    const inlineSample =
      'Use `<img src="https://example.test/inline.png">` in HTML.';
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-fenced-code-img-1",
          title: "Fenced HTML Image Sample",
          source_url: "https://example.test/posts/fenced-img",
          category: "article",
          location: "new",
          html_content: fencedSample,
        },
        {
          id: "rw-v3-indented-code-img-1",
          title: "Indented HTML Image Sample",
          source_url: "https://example.test/posts/indented-img",
          category: "article",
          location: "new",
          html_content: indentedSample,
        },
        {
          id: "rw-v3-inline-code-img-1",
          title: "Inline HTML Image Sample",
          source_url: "https://example.test/posts/inline-img",
          category: "article",
          location: "new",
          html_content: inlineSample,
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(3);
    for (const [idx, expectedMd] of [
      fencedSample,
      indentedSample,
      inlineSample,
    ].entries()) {
      const target = createdSnapshots[idx];
      if (target === undefined) throw new Error("Expected snapshot target");
      expect(target.hasExternalMedia).toBe(false);
      const [snap] = await withSpaceTransaction(
        spaceDb,
        { userId: USER_PERSIST, role: "authenticated" },
        (tx) =>
          tx
            .select({
              markdownContent: documentSnapshots.markdownContent,
              sanitizedHtml: documentSnapshots.sanitizedHtml,
            })
            .from(documentSnapshots)
            .where(eq(documentSnapshots.id, target.snapshotId)),
      );
      expect(snap?.markdownContent).toBe(expectedMd);
      expect(snap?.sanitizedHtml).not.toContain("<img");
    }
  });

  test("preserves blockquotes, headings, and normalized images when Readwise imports blockquoted mixed HTML and Markdown", async () => {
    const quotedMixed = [
      "> <div>",
      '> <img src="p.png" alt="Figure">',
      ">",
      "> # Keep Heading",
      ">",
      "> </div>",
    ].join("\n");
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-quoted-mixed-1",
          title: "Quoted Mixed HTML Readwise",
          source_url: "https://example.test/posts/quoted/",
          category: "article",
          location: "new",
          html_content: quotedMixed,
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(1);
    const target = createdSnapshots[0];
    if (target === undefined) throw new Error("Expected snapshot target");
    expect(target.hasExternalMedia).toBe(true);
    const [snap] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        tx
          .select({ markdownContent: documentSnapshots.markdownContent })
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, target.snapshotId)),
    );
    expect(snap?.markdownContent).not.toContain("&gt;");
    expect(snap?.markdownContent).toContain(
      "> ![Figure](https://example.test/posts/quoted/p.png)",
    );
    expect(snap?.markdownContent).toContain("> # Keep Heading");
  });

  test("preserves standalone 4-space and tab indented inline HTML as literal code with no external media in Readwise imports", async () => {
    const fourSpaceImg = '    <img src="p.png" alt="Figure">';
    const tabImg = '\t<img src="p.png" alt="Figure">';
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: "rw-v3-standalone-indented-img-1",
          title: "Standalone Four-Space Indented Img",
          source_url: "https://example.test/docs/page/",
          category: "article",
          location: "new",
          html_content: fourSpaceImg,
        },
        {
          id: "rw-v3-standalone-tab-img-1",
          title: "Standalone Tab Indented Img",
          source_url: "https://example.test/docs/page-tab/",
          category: "article",
          location: "new",
          html_content: tabImg,
        },
      ],
    });
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_PERSIST, role: "authenticated" },
      (tx) =>
        persistImportBatch(tx, spaceId, batch, {
          onSnapshotCreated: (target) => createdSnapshots.push(target),
        }),
    );

    expect(createdSnapshots).toHaveLength(2);
    for (const [idx, expectedMd] of [fourSpaceImg, tabImg].entries()) {
      const target = createdSnapshots[idx];
      if (target === undefined) throw new Error("Expected snapshot target");
      expect(target.hasExternalMedia).toBe(false);
      const [snap] = await withSpaceTransaction(
        spaceDb,
        { userId: USER_PERSIST, role: "authenticated" },
        (tx) =>
          tx
            .select({
              markdownContent: documentSnapshots.markdownContent,
              sanitizedHtml: documentSnapshots.sanitizedHtml,
            })
            .from(documentSnapshots)
            .where(eq(documentSnapshots.id, target.snapshotId)),
      );
      expect(snap?.markdownContent).toBe(expectedMd);
      expect(snap?.sanitizedHtml).not.toContain("<img");
      expect(snap?.sanitizedHtml).toContain("&lt;img");
    }
  });
});
