import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { parseReadwiseReaderV3 } from "@almetia/connectors";
import {
  type AlmetiaDb,
  bootSpaceDb,
  chunks,
  documentSnapshots,
  documents,
  highlights,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { chunkMarkdown } from "./chunker";
import {
  buildDocumentTitleEmbeddingText,
  type EmbedTextsFn,
  persistImportBatch,
  replaceDocumentSnapshotChunks,
  titleEmbeddingUpdate,
  validEmbeddingOrNull,
} from "./persist";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

function fakeVector(text: string): number[] {
  let seed = 0;
  for (const char of text) seed = (seed * 31 + char.charCodeAt(0)) % 9973;
  return Array.from({ length: 1536 }, (_, index) =>
    Math.sin(seed + index * 0.01),
  );
}

const workingEmbed: EmbedTextsFn = async (texts) => texts.map(fakeVector);
const failingEmbed: EmbedTextsFn = async (texts) => texts.map(() => []);

function longBody(prefix: string, words: number): string {
  return Array.from(
    { length: words },
    (_, index) => `${prefix}${index.toString(36)}`,
  ).join(" ");
}

describe("buildDocumentTitleEmbeddingText and validEmbeddingOrNull", () => {
  test("joins trimmed title and author, drops a blank author, and caps the text at 2000 chars", () => {
    expect(buildDocumentTitleEmbeddingText("  Meditations ", " Marcus ")).toBe(
      "Meditations\nMarcus",
    );
    expect(buildDocumentTitleEmbeddingText("Meditations", "   ")).toBe(
      "Meditations",
    );
    expect(buildDocumentTitleEmbeddingText("   ", null)).toBe("");
    expect(buildDocumentTitleEmbeddingText("x".repeat(5000)).length).toBe(2000);
  });

  test("accepts only finite 1536-dimension vectors", () => {
    expect(validEmbeddingOrNull(fakeVector("a"))).toHaveLength(1536);
    expect(validEmbeddingOrNull([])).toBeNull();
    expect(validEmbeddingOrNull(undefined)).toBeNull();
    expect(validEmbeddingOrNull(null)).toBeNull();
    const poisoned = fakeVector("b");
    poisoned[7] = Number.NaN;
    expect(validEmbeddingOrNull(poisoned)).toBeNull();
  });

  test("titleEmbeddingUpdate writes a matching vector, clears a renamed title without one, and keeps an unchanged title", () => {
    const previous = { title: "Old", author: "Ann" };
    const renamed = { title: "New", author: "Ann" };
    const vector = fakeVector("New\nAnn");

    expect(
      titleEmbeddingUpdate([{ text: "New\nAnn", vector }], previous, renamed),
    ).toEqual({ titleEmbedding: vector });
    expect(
      titleEmbeddingUpdate(
        [{ text: "New\nAnn", vector: [] }],
        previous,
        renamed,
      ),
    ).toEqual({ titleEmbedding: null });
    expect(
      titleEmbeddingUpdate([{ text: "Old\nAnn", vector }], previous, renamed),
    ).toEqual({ titleEmbedding: null });
    expect(titleEmbeddingUpdate([], previous, previous)).toEqual({});
  });
});

describe("Snapshot chunk replacement [control:snapshot-chunks-replace]", () => {
  let spaceDb: SpaceDb;
  const userId = randomUUID();
  let spaceId = "";

  const asOwner = <T>(work: (tx: AlmetiaDb) => Promise<T>) =>
    withSpaceTransaction(spaceDb, { userId, role: "authenticated" }, (tx) =>
      work(tx),
    );

  const activeBodyChunks = (documentId: string) =>
    asOwner((tx) =>
      tx
        .select({
          id: chunks.id,
          chunkIndex: chunks.chunkIndex,
          content: chunks.content,
          hasEmbedding: isNotNull(chunks.embedding),
        })
        .from(chunks)
        .where(
          and(
            eq(chunks.spaceId, spaceId),
            eq(chunks.documentId, documentId),
            isNull(chunks.highlightId),
            isNull(chunks.noteId),
            isNull(chunks.deletedAt),
          ),
        )
        .orderBy(asc(chunks.chunkIndex)),
    );

  const seedDocument = async (markdownContent: string) =>
    asOwner(async (tx) => {
      const [doc] = await tx
        .insert(documents)
        .values({
          spaceId,
          kind: "web",
          title: `Replace ${randomUUID()}`,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
        })
        .returning({ id: documents.id });
      if (doc === undefined) throw new Error("Expected seeded Document");
      await tx.insert(documentSnapshots).values({
        spaceId,
        documentId: doc.id,
        markdownContent,
        sanitizedHtml: null,
        extractedWith: "test",
        contentHash: randomUUID(),
      });
      const [legacy] = await tx
        .insert(chunks)
        .values({
          spaceId,
          documentId: doc.id,
          chunkIndex: 0,
          content: markdownContent.slice(0, 12_000),
        })
        .returning({ id: chunks.id });
      const [hl] = await tx
        .insert(highlights)
        .values({
          spaceId,
          documentId: doc.id,
          text: "a highlighted passage",
          contentHash: randomUUID(),
        })
        .returning({ id: highlights.id });
      if (legacy === undefined || hl === undefined) {
        throw new Error("Expected seeded chunk and Highlight");
      }
      const [hlChunk] = await tx
        .insert(chunks)
        .values({
          spaceId,
          documentId: doc.id,
          highlightId: hl.id,
          chunkIndex: 0,
          content: "a highlighted passage",
        })
        .returning({ id: chunks.id });
      if (hlChunk === undefined) throw new Error("Expected Highlight chunk");
      return {
        documentId: doc.id,
        legacyChunkId: legacy.id,
        highlightChunkId: hlChunk.id,
      };
    });

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}::uuid, ${`snapshot-chunks-${userId}@almetia.test`})
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userId));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for test user");
    spaceId = row.id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    await spaceDb.close();
  });

  test("replaces every body chunk of a >12,000-char Snapshot in one transaction, retires the old chunks, and never touches Highlight chunks", async () => {
    const markdown = `${longBody("head", 2_000)}\n\n${longBody("tail", 1_500)} closingphrase`;
    expect(markdown.length).toBeGreaterThan(12_000);
    const seeded = await seedDocument(markdown);
    const expected = chunkMarkdown(markdown);

    const inserted = await asOwner((tx) =>
      replaceDocumentSnapshotChunks(tx, {
        spaceId,
        documentId: seeded.documentId,
        markdownContent: markdown,
        embeddings: expected.map((chunk) => fakeVector(chunk.content)),
      }),
    );

    expect(inserted).toBe(expected.length);
    const active = await activeBodyChunks(seeded.documentId);
    expect(active.map((row) => [row.chunkIndex, row.content])).toEqual(
      expected.map((chunk) => [chunk.chunkIndex, chunk.content]),
    );
    expect(active.every((row) => row.hasEmbedding)).toBe(true);
    expect(active.some((row) => row.content.includes("closingphrase"))).toBe(
      true,
    );
    const [legacy] = await asOwner((tx) =>
      tx
        .select({ deletedAt: chunks.deletedAt })
        .from(chunks)
        .where(eq(chunks.id, seeded.legacyChunkId)),
    );
    expect(legacy?.deletedAt).not.toBeNull();
    const [hlChunk] = await asOwner((tx) =>
      tx
        .select({ content: chunks.content, deletedAt: chunks.deletedAt })
        .from(chunks)
        .where(eq(chunks.id, seeded.highlightChunkId)),
    );
    expect(hlChunk).toEqual({
      content: "a highlighted passage",
      deletedAt: null,
    });
  });

  test("a retry on the same Snapshot yields the same active chunk set with zero duplicates", async () => {
    const markdown = longBody("retry", 2_600);
    const seeded = await seedDocument(markdown);

    await asOwner((tx) =>
      replaceDocumentSnapshotChunks(tx, {
        spaceId,
        documentId: seeded.documentId,
        markdownContent: markdown,
      }),
    );
    const first = await activeBodyChunks(seeded.documentId);
    await asOwner((tx) =>
      replaceDocumentSnapshotChunks(tx, {
        spaceId,
        documentId: seeded.documentId,
        markdownContent: markdown,
      }),
    );
    const second = await activeBodyChunks(seeded.documentId);

    const shape = (rows: typeof first) =>
      rows.map((row) => [row.chunkIndex, row.content]);
    expect(shape(second)).toEqual(shape(first));
    expect(new Set(second.map((row) => row.chunkIndex)).size).toBe(
      second.length,
    );
    expect(second.some((row) => first.some((prev) => prev.id === row.id))).toBe(
      false,
    );
  });

  test("a failure after replacement rolls back both the retirement and the inserts", async () => {
    const markdown = longBody("rollback", 2_400);
    const seeded = await seedDocument(markdown);

    await expect(
      asOwner(async (tx) => {
        await replaceDocumentSnapshotChunks(tx, {
          spaceId,
          documentId: seeded.documentId,
          markdownContent: markdown,
        });
        throw new Error("abort after write");
      }),
    ).rejects.toThrow("abort after write");

    const active = await activeBodyChunks(seeded.documentId);
    expect(active.map((row) => row.id)).toEqual([seeded.legacyChunkId]);
  });

  test("re-importing a Document repairs a legacy 12,000-char single chunk into full overlapping chunks past char 12,000", async () => {
    const body = `${longBody("lead", 2_200)} repairsentinel`;
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: `rw-repair-${randomUUID()}`,
          title: "Legacy repair",
          source_url: `https://example.com/repair/${randomUUID()}`,
          category: "article",
          location: "new",
          html_content: `<article><p>${body}</p></article>`,
        },
      ],
    });
    let documentId = "";
    await asOwner((tx) =>
      persistImportBatch(tx, spaceId, batch, {
        embedTexts: workingEmbed,
        onFirstDocumentId: (id) => {
          documentId = id;
        },
      }),
    );
    const [snap] = await asOwner((tx) =>
      tx
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.documentId, documentId)),
    );
    const snapshotMarkdown = snap?.markdownContent ?? "";
    expect(snapshotMarkdown.length).toBeGreaterThan(12_000);
    await asOwner(async (tx) => {
      await tx
        .update(chunks)
        .set({ deletedAt: new Date() })
        .where(
          and(eq(chunks.documentId, documentId), isNull(chunks.deletedAt)),
        );
      await tx.insert(chunks).values({
        spaceId,
        documentId,
        chunkIndex: 0,
        content: snapshotMarkdown.slice(0, 12_000),
      });
    });
    const legacy = await activeBodyChunks(documentId);
    expect(legacy).toHaveLength(1);
    expect(legacy[0]?.content.includes("repairsentinel")).toBe(false);

    const summary = await asOwner((tx) =>
      persistImportBatch(tx, spaceId, batch, { embedTexts: workingEmbed }),
    );

    expect(summary.documentsMatched).toBe(1);
    const repaired = await activeBodyChunks(documentId);
    expect(repaired.map((row) => row.content)).toEqual(
      chunkMarkdown(snapshotMarkdown).map((chunk) => chunk.content),
    );
    expect(repaired.length).toBeGreaterThan(10);
    expect(repaired.at(-1)?.content.includes("repairsentinel")).toBe(true);
    expect(repaired.every((row) => row.hasEmbedding)).toBe(true);
  });

  test("re-import repair backfills null body chunk embeddings after an earlier embed failure without churning when embeds still fail", async () => {
    const body = `${longBody("nullvec", 2_200)} recoverysentinel`;
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: `rw-null-repair-${randomUUID()}`,
          title: "Null embedding repair",
          source_url: `https://example.com/null-repair/${randomUUID()}`,
          category: "article",
          location: "new",
          html_content: `<article><p>${body}</p></article>`,
        },
      ],
    });
    let documentId = "";
    await asOwner((tx) =>
      persistImportBatch(tx, spaceId, batch, {
        embedTexts: workingEmbed,
        onFirstDocumentId: (id) => {
          documentId = id;
        },
      }),
    );
    await asOwner(async (tx) => {
      await tx
        .update(chunks)
        .set({ deletedAt: new Date() })
        .where(
          and(eq(chunks.documentId, documentId), isNull(chunks.deletedAt)),
        );
      await tx.insert(chunks).values({
        spaceId,
        documentId,
        chunkIndex: 0,
        content: body.slice(0, 12_000),
      });
    });

    await asOwner((tx) =>
      persistImportBatch(tx, spaceId, batch, { embedTexts: failingEmbed }),
    );
    const afterFailure = await activeBodyChunks(documentId);
    expect(afterFailure.length).toBeGreaterThan(10);
    expect(afterFailure.every((row) => !row.hasEmbedding)).toBe(true);

    await asOwner((tx) =>
      persistImportBatch(tx, spaceId, batch, { embedTexts: failingEmbed }),
    );
    const afterSecondFailure = await activeBodyChunks(documentId);
    expect(afterSecondFailure.map((row) => row.id)).toEqual(
      afterFailure.map((row) => row.id),
    );

    await asOwner((tx) =>
      persistImportBatch(tx, spaceId, batch, { embedTexts: workingEmbed }),
    );
    const afterRecovery = await activeBodyChunks(documentId);
    expect(afterRecovery.map((row) => row.content)).toEqual(
      afterFailure.map((row) => row.content),
    );
    expect(afterRecovery.every((row) => row.hasEmbedding)).toBe(true);
  });

  test("re-import chunk repair skips stale replacement when a newer Snapshot commits during embedding", async () => {
    const batch = parseReadwiseReaderV3({
      results: [
        {
          id: `rw-race-${randomUUID()}`,
          title: "Concurrent repair race",
          category: "article",
          location: "new",
          html_content: "<article><p>legacy snapshot alpha body</p></article>",
        },
      ],
    });
    let documentId = "";
    await asOwner((tx) =>
      persistImportBatch(tx, spaceId, batch, {
        embedTexts: workingEmbed,
        onFirstDocumentId: (id) => {
          documentId = id;
        },
      }),
    );
    await asOwner(async (tx) => {
      await tx
        .update(chunks)
        .set({ deletedAt: new Date() })
        .where(
          and(eq(chunks.documentId, documentId), isNull(chunks.deletedAt)),
        );
      await tx.insert(chunks).values({
        spaceId,
        documentId,
        chunkIndex: 0,
        content: "stale legacy slice",
      });
    });

    let notifyEmbedStarted: (() => void) | undefined;
    const embedStarted = new Promise<void>((resolve) => {
      notifyEmbedStarted = resolve;
    });
    let releaseEmbed: (() => void) | undefined;
    const embedGate = new Promise<void>((resolve) => {
      releaseEmbed = resolve;
    });

    const repairPromise = asOwner((tx) =>
      persistImportBatch(tx, spaceId, batch, {
        embedTexts: async (texts) => {
          notifyEmbedStarted?.();
          await embedGate;
          return workingEmbed(texts);
        },
      }),
    );

    try {
      await embedStarted;
      const newerMarkdown = "fresh concurrent transcript omega";
      await asOwner(async (tx) => {
        await tx.insert(documentSnapshots).values({
          spaceId,
          documentId,
          markdownContent: newerMarkdown,
          sanitizedHtml: `<p>${newerMarkdown}</p>`,
          extractedWith: "defuddle",
          contentHash: randomUUID(),
          capturedAt: new Date(Date.now() + 60_000),
        });
        await replaceDocumentSnapshotChunks(tx, {
          spaceId,
          documentId,
          markdownContent: newerMarkdown,
          embeddings: [fakeVector(newerMarkdown)],
        });
      });
    } finally {
      releaseEmbed?.();
    }
    await repairPromise;

    const active = await activeBodyChunks(documentId);
    expect(active.map((row) => row.content)).toEqual([
      "fresh concurrent transcript omega",
    ]);
  });

  test("inserting a Document writes a 1536-dim title_embedding and writes null when the embed call fails", async () => {
    const titles = [`Embedded ${randomUUID()}`, `Unembedded ${randomUUID()}`];
    const ids: string[] = [];
    for (const [index, title] of titles.entries()) {
      const batch = parseReadwiseReaderV3({
        results: [
          {
            id: `rw-title-${randomUUID()}`,
            title,
            author: "Seneca",
            source_url: `https://example.com/title/${randomUUID()}`,
            category: "article",
            location: "new",
            html_content: "<p>short body</p>",
          },
        ],
      });
      await asOwner((tx) =>
        persistImportBatch(tx, spaceId, batch, {
          embedTexts: index === 0 ? workingEmbed : failingEmbed,
          onFirstDocumentId: (id) => {
            ids.push(id);
          },
        }),
      );
    }

    const rows = await asOwner((tx) =>
      tx
        .select({
          id: documents.id,
          title: documents.title,
          author: documents.author,
          titleEmbedding: documents.titleEmbedding,
        })
        .from(documents)
        .where(eq(documents.spaceId, spaceId)),
    );
    const embedded = rows.find((row) => row.id === ids[0]);
    const unembedded = rows.find((row) => row.id === ids[1]);
    expect(embedded?.titleEmbedding).toHaveLength(1536);
    expect(embedded?.titleEmbedding?.[0]).toBeCloseTo(
      fakeVector(
        buildDocumentTitleEmbeddingText(
          embedded?.title ?? "",
          embedded?.author ?? null,
        ),
      )[0] ?? Number.NaN,
      5,
    );
    expect(unembedded).toBeDefined();
    expect(unembedded?.titleEmbedding).toBeNull();
  });
});
