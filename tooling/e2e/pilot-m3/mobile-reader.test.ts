import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  documents,
  documentSnapshots,
  highlights,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  createSelectionSpikeDocument,
  evaluateSelectionSubstrates,
} from "@almetia/mobile/reader-anchors";
import {
  markMobileSpaceVerified,
  readVerifiedDocumentReaderView,
  readVerifiedLibraryView,
  resetMobileSpaceVerificationState,
  resolveAuthorizedMobileSpaceId,
} from "@almetia/mobile/space-view";
import {
  ensureDocumentSnapshot,
  flushOutbox,
  getMobileSyncEpoch,
  invalidateMobileSync,
  pullMobileDelta,
  queueAnchoredHighlight,
  queueReadingProgress,
} from "@almetia/mobile/sync";
import {
  HighlightAnchorSchema,
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
} from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aa10b100-1111-4111-8111-111111111111";
const USER_B = "bb10b100-2222-4222-8222-222222222222";

const DocumentDetailSchema = z.object({
  document: z.object({
    id: z.string(),
    spaceId: z.string(),
    readingProgress: z.number(),
  }),
  snapshot: z
    .object({
      id: z.string(),
      markdownContent: z.string(),
      contentHash: z.string(),
      extractedWith: z.string(),
      syncSeq: z.number().int().nonnegative(),
      syncXid: z.number().int().nonnegative(),
      capturedAt: z.string(),
    })
    .nullable(),
  highlights: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      note: z.string().nullable(),
      color: z.string().nullable(),
      anchor: HighlightAnchorSchema.nullable(),
    }),
  ),
});

describe("pilot-m3 B10 Expo Reader anchor parity, 500 MB LRU eviction, and on-demand refetch", () => {
  let spaceDb: SpaceDb;
  let app: ReturnType<typeof createApiApp>;
  let jwtA = "";
  let jwtB = "";
  let spaceAId = "";
  let spaceBId = "";
  const uniq = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  async function apiFetch(
    input: string,
    init?: RequestInit,
  ): Promise<Response> {
    const parsed = input.startsWith("http")
      ? new URL(input)
      : new URL(input, "http://api.local");
    return app.request(`${parsed.pathname}${parsed.search}`, init);
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 8 });

    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_A}, 'b10-a@almetia.test'),
        (${USER_B}, 'b10-b@almetia.test')
    `;

    const [spaceA] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_A))
      .limit(1);
    const [spaceB] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_B))
      .limit(1);
    if (spaceA === undefined || spaceB === undefined) {
      throw new Error("Expected auto-provisioned spaces for B10 E2E users");
    }
    spaceAId = spaceA.id;
    spaceBId = spaceB.id;

    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const jwkPublic = {
      ...(await exportJWK(publicKey)),
      kid: "pilot-m3-b10-key",
      alg: "ES256",
      use: "sig",
    };

    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/b10-e2e",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwkPublic] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 1_000 },
    });

    jwtA = await new SignJWT({
      role: "authenticated",
      email: "b10-a@almetia.test",
    })
      .setProtectedHeader({ alg: "ES256", kid: jwkPublic.kid })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);

    jwtB = await new SignJWT({
      role: "authenticated",
      email: "b10-b@almetia.test",
    })
      .setProtectedHeader({ alg: "ES256", kid: jwkPublic.kid })
      .setSubject(USER_B)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
  });

  afterAll(async () => {
    resetMobileSpaceVerificationState();
    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.close();
  });

  test("[criterion:B10-SPIKE-1] [control:mobile-selection-spike] proves exact UTF-16 parity on a 50 KB+ emoji Document and picks the UITextView native module", () => {
    const markdown = createSelectionSpikeDocument();
    const report = evaluateSelectionSubstrates(
      markdown,
      "11111111-1111-4111-8111-111111111111",
    );

    expect(report.documentUtf8Bytes).toBeGreaterThanOrEqual(50 * 1024);
    expect(report.probeCount).toBe(6);
    expect(report.uitextview.exactMatches).toBe(6);
    expect(report.uitextview.driftCount).toBe(0);
    expect(report.webview.exactMatches).toBe(6);
    expect(report.webview.driftCount).toBe(0);
    expect(report.winner).toBe("uitextview_native_module");
  });

  test("[criterion:B10-ANCHOR-1] [control:mobile-web-anchor-parity] pushes an offline mobile emoji selection via sync.push and resolves it as exact on the Web Reader projection", async () => {
    const markdown = [
      "# Mobile to Web Parity 🚀",
      "",
      "Offline highlights with family emoji 👨‍👩‍👧‍👦 and café accents survive every sync boundary.",
      "",
      "> Second block prose in 東京 keeps exact UTF-16 offsets across clients.",
    ].join("\n");

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: `Mobile Parity Doc ${uniq}`,
            canonicalUrl: `https://example.com/b10-parity-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0.1,
          })
          .returning();
        if (doc === undefined) throw new Error("Failed to seed parity doc");
        const [snap] = await tx
          .insert(documentSnapshots)
          .values({
            spaceId: spaceAId,
            documentId: doc.id,
            markdownContent: markdown,
            extractedWith: "defuddle",
            contentHash: `hash-parity-${uniq}`,
          })
          .returning();
        if (snap === undefined) {
          throw new Error("Failed to seed parity snapshot");
        }
        return { doc, snap };
      },
    );

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    resetMobileSpaceVerificationState();

    const pulled = await pullMobileDelta({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      userId: USER_A,
      fetchFn: apiFetch,
    });
    expect(pulled.requiresSignIn).toBe(false);
    expect(
      markMobileSpaceVerified({
        userId: USER_A,
        spaceId: spaceAId,
        syncEpoch: getMobileSyncEpoch(),
        store,
      }),
    ).toBe(true);

    const localSnap = store.getLatestSnapshot(seeded.doc.id);
    expect(localSnap?.id).toBe(seeded.snap.id);
    if (localSnap === null) throw new Error("Expected cached Snapshot");

    const mobileProjection = projectMarkdownToReaderText(
      localSnap.markdown_content,
    );
    const targetPhrase =
      "family emoji 👨‍👩‍👧‍👦 and café accents survive every sync boundary.\n\nSecond block prose in 東京";
    const startOffset = mobileProjection.plainText.indexOf(targetPhrase);
    expect(startOffset).toBeGreaterThan(0);
    const endOffset = startOffset + targetPhrase.length;

    const queued = queueAnchoredHighlight(store, {
      documentId: seeded.doc.id,
      selection: {
        snapshotId: localSnap.id,
        plainText: mobileProjection.plainText,
        startOffset,
        endOffset,
        exact: targetPhrase,
      },
      note: "Captured offline on iPhone",
      color: "amber",
      sessionUserId: USER_A,
      authorizeSpace: () =>
        resolveAuthorizedMobileSpaceId({
          sessionUserId: USER_A,
          getStore: () => store,
        }),
    });
    expect(queued.ok).toBe(true);

    const progressQueued = queueReadingProgress(store, {
      documentId: seeded.doc.id,
      readingProgress: 0.68,
      sessionUserId: USER_A,
      authorizeSpace: () =>
        resolveAuthorizedMobileSpaceId({
          sessionUserId: USER_A,
          getStore: () => store,
        }),
    });
    expect(progressQueued.ok).toBe(true);

    const pushed = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      userId: USER_A,
      fetchFn: apiFetch,
    });
    expect(pushed).toEqual({
      flushedCount: 2,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });

    const webDetailRes = await apiFetch(
      `/v1/documents/detail?documentId=${seeded.doc.id}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(webDetailRes.status).toBe(200);
    const webDetail = DocumentDetailSchema.parse(await webDetailRes.json());
    expect(webDetail.document.readingProgress).toBeCloseTo(0.68, 2);
    expect(webDetail.snapshot?.id).toBe(seeded.snap.id);
    const webHighlight = webDetail.highlights.find(
      (hl) => hl.text === targetPhrase,
    );
    expect(webHighlight?.anchor).not.toBeNull();
    if (
      webHighlight === undefined ||
      webHighlight.anchor === null ||
      webDetail.snapshot === null
    ) {
      throw new Error("Expected anchored Highlight and Snapshot on Web detail");
    }

    const webProjection = projectMarkdownToReaderText(
      webDetail.snapshot.markdownContent,
    );
    const resolvedOnWeb = resolveHighlightAnchor(
      webProjection.plainText,
      webHighlight.anchor,
      webDetail.snapshot.id,
    );
    expect(resolvedOnWeb).toEqual({
      status: "exact",
      startOffset,
      endOffset,
      exact: targetPhrase,
    });

    store.close();
  });

  test("[criterion:B10-EVICT-1] [control:sqlite-lru-500mb] evicts oldest read Snapshots past cap while pinning the open Document, preserving Highlights, and pausing unread overflow", async () => {
    const emojiBody = "📚".repeat(30);
    expect(new TextEncoder().encode(emojiBody).byteLength).toBe(120);

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 260 });
    store.initSchema();
    store.setActiveSpaceOwner(spaceAId, USER_A);

    const docOldRead = "33333333-3333-4333-8333-333333333301";
    const docPinnedRead = "33333333-3333-4333-8333-333333333302";
    const docUnread = "33333333-3333-4333-8333-333333333303";
    const docOverflow = "33333333-3333-4333-8333-333333333304";
    store.setPinnedDocumentId(docPinnedRead);

    store.applyDelta({
      cursorXid: 100,
      cursorSeq: 10,
      nextCursor: { xid: 100, seq: 10 },
      hasMore: false,
      documents: [
        {
          id: docOldRead,
          spaceId: spaceAId,
          kind: "web",
          title: "Old Archived Article",
          author: null,
          canonicalUrl: "https://example.com/old-archived",
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 1,
          syncXid: 100,
          updatedAt: "2026-11-30T09:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docPinnedRead,
          spaceId: spaceAId,
          kind: "web",
          title: "Pinned Open Article",
          author: null,
          canonicalUrl: "https://example.com/pinned-open",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.95,
          syncSeq: 2,
          syncXid: 100,
          updatedAt: "2026-11-30T08:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docUnread,
          spaceId: spaceAId,
          kind: "web",
          title: "Unread Active Article",
          author: null,
          canonicalUrl: "https://example.com/unread-active",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.2,
          syncSeq: 3,
          syncXid: 100,
          updatedAt: "2026-11-30T07:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-old-read",
          spaceId: spaceAId,
          documentId: docOldRead,
          markdownContent: emojiBody,
          extractedWith: "defuddle",
          contentHash: "hash-1",
          syncSeq: 4,
          syncXid: 100,
          capturedAt: "2026-11-30T09:00:00.000Z",
          deletedAt: null,
        },
        {
          id: "snap-pinned-read",
          spaceId: spaceAId,
          documentId: docPinnedRead,
          markdownContent: emojiBody,
          extractedWith: "defuddle",
          contentHash: "hash-2",
          syncSeq: 5,
          syncXid: 100,
          capturedAt: "2026-11-30T08:00:00.000Z",
          deletedAt: null,
        },
        {
          id: "snap-unread",
          spaceId: spaceAId,
          documentId: docUnread,
          markdownContent: emojiBody,
          extractedWith: "defuddle",
          contentHash: "hash-3",
          syncSeq: 6,
          syncXid: 100,
          capturedAt: "2026-11-30T07:00:00.000Z",
          deletedAt: null,
        },
      ],
      highlights: [
        {
          id: "hl-old-read",
          spaceId: spaceAId,
          documentId: docOldRead,
          text: "Important quote on evicted article",
          note: "Must stay local",
          color: "amber",
          locationStart: "0",
          contentHash: "hl-hash-1",
          syncSeq: 7,
          syncXid: 100,
          updatedAt: "2026-11-30T09:05:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    expect(store.getDocumentDownloadState(docOldRead)).toBe("evicted");
    expect(store.getDocumentDownloadState(docPinnedRead)).toBe("downloaded");
    expect(store.getDocumentDownloadState(docUnread)).toBe("downloaded");
    expect(store.getDocumentById(docOldRead)?.title).toBe(
      "Old Archived Article",
    );
    expect(store.listHighlights(docOldRead).map((h) => h.id)).toEqual([
      "hl-old-read",
    ]);

    store.setPinnedDocumentId(null);
    store.applyDelta({
      cursorXid: 105,
      cursorSeq: 20,
      nextCursor: { xid: 105, seq: 20 },
      hasMore: false,
      documents: [
        {
          id: docOverflow,
          spaceId: spaceAId,
          kind: "web",
          title: "Overflow Unread Doc",
          author: null,
          canonicalUrl: "https://example.com/overflow-unread",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 18,
          syncXid: 105,
          updatedAt: "2026-11-30T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-unread-giant",
          spaceId: spaceAId,
          documentId: docUnread,
          markdownContent: "z".repeat(300),
          extractedWith: "defuddle",
          contentHash: "hash-giant",
          syncSeq: 19,
          syncXid: 105,
          capturedAt: "2026-11-30T09:59:00.000Z",
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(true);
    expect(store.getDocumentDownloadState(docPinnedRead)).toBe("evicted");

    store.applyDelta({
      cursorXid: 106,
      cursorSeq: 21,
      nextCursor: { xid: 106, seq: 21 },
      hasMore: false,
      documents: [],
      snapshots: [
        {
          id: "snap-overflow-skipped",
          spaceId: spaceAId,
          documentId: docOverflow,
          markdownContent: "Skipped while auto-cache paused",
          extractedWith: "defuddle",
          contentHash: "hash-skip",
          syncSeq: 21,
          syncXid: 106,
          capturedAt: "2026-11-30T10:01:00.000Z",
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });
    expect(store.getDocumentDownloadState(docOverflow)).toBe("not_downloaded");

    store.wipe();
    expect(store.getSnapshotCacheStats().evictedCount).toBe(0);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(false);
    store.close();
  });

  test("[criterion:B10-DOWNLOAD-1] [control:mobile-refetch-evicted] separates evicted from not_downloaded, keeps offline Highlights, and re-fetches full Snapshot columns under Space and AbortSignal guards", async () => {
    const refetchedMarkdown = `# Re-fetched Article 📖\n\nFull content restored on demand ${uniq}.`;

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [evictedDoc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: `Evicted Refetch Doc ${uniq}`,
            canonicalUrl: `https://example.com/b10-evicted-${uniq}`,
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 1,
          })
          .returning();
        const [neverDoc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: `Never Cached Doc ${uniq}`,
            canonicalUrl: `https://example.com/b10-never-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "pending",
            readingProgress: 0,
          })
          .returning();
        if (evictedDoc === undefined || neverDoc === undefined) {
          throw new Error("Failed to seed download state docs");
        }
        const [snap] = await tx
          .insert(documentSnapshots)
          .values({
            spaceId: spaceAId,
            documentId: evictedDoc.id,
            markdownContent: refetchedMarkdown,
            extractedWith: "defuddle",
            contentHash: `hash-refetch-${uniq}`,
          })
          .returning();
        const [hl] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: evictedDoc.id,
            text: "Offline Highlight kept while evicted",
            contentHash: `hl-evict-${uniq}`,
          })
          .returning();
        if (snap === undefined || hl === undefined) {
          throw new Error("Failed to seed evicted snapshot/highlight");
        }
        return { evictedDoc, neverDoc, snap, hl };
      },
    );

    const foreignSeeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => {
        const [docB] = await tx
          .insert(documents)
          .values({
            spaceId: spaceBId,
            kind: "web",
            title: `Space B Secret ${uniq}`,
            canonicalUrl: `https://example.com/b10-space-b-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning();
        if (docB === undefined) throw new Error("Failed to seed Space B doc");
        return docB;
      },
    );

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    resetMobileSpaceVerificationState();

    await pullMobileDelta({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      userId: USER_A,
      fetchFn: apiFetch,
    });
    store.evictSnapshotsToCap({ maxBytes: 1, pinnedDocumentId: null });
    expect(
      markMobileSpaceVerified({
        userId: USER_A,
        spaceId: spaceAId,
        syncEpoch: getMobileSyncEpoch(),
        store,
      }),
    ).toBe(true);

    const library = readVerifiedLibraryView({
      sessionUserId: USER_A,
      getStore: () => store,
    });
    const evictedRow = library.docs.find((d) => d.id === seeded.evictedDoc.id);
    const neverRow = library.docs.find((d) => d.id === seeded.neverDoc.id);
    expect(evictedRow?.download_state).toBe("evicted");
    expect(neverRow?.download_state).toBe("not_downloaded");

    const offlineReaderView = readVerifiedDocumentReaderView({
      documentId: seeded.evictedDoc.id,
      sessionUserId: USER_A,
      getStore: () => store,
    });
    expect(offlineReaderView.authorized).toBe(true);
    expect(offlineReaderView.downloadState).toBe("evicted");
    expect(offlineReaderView.snapshot).toBeNull();
    expect(offlineReaderView.highlights.map((h) => h.id)).toContain(
      seeded.hl.id,
    );

    const unauthReaderView = readVerifiedDocumentReaderView({
      documentId: seeded.evictedDoc.id,
      sessionUserId: USER_B,
      getStore: () => store,
    });
    expect(unauthReaderView.authorized).toBe(false);
    expect(unauthReaderView.highlights).toEqual([]);

    const foreignFetch = await ensureDocumentSnapshot({
      store,
      documentId: foreignSeeded.id,
      apiBaseUrl: "http://api.local",
      authToken: jwtB,
      sessionUserId: USER_A,
      authorizeSpace: () =>
        resolveAuthorizedMobileSpaceId({
          sessionUserId: USER_A,
          getStore: () => store,
        }),
      fetchFn: apiFetch,
    });
    expect(foreignFetch).toEqual({ kind: "unauthorized" });
    expect(store.getLatestSnapshot(foreignSeeded.id)).toBeNull();

    const fetched = await ensureDocumentSnapshot({
      store,
      documentId: seeded.evictedDoc.id,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      sessionUserId: USER_A,
      authorizeSpace: () =>
        resolveAuthorizedMobileSpaceId({
          sessionUserId: USER_A,
          getStore: () => store,
        }),
      fetchFn: apiFetch,
    });
    expect(fetched.kind).toBe("fetched");
    if (fetched.kind === "fetched") {
      expect(fetched.snapshot.id).toBe(seeded.snap.id);
      expect(fetched.snapshot.content_hash).toBe(`hash-refetch-${uniq}`);
      expect(fetched.snapshot.sync_seq).toBeGreaterThan(0);
      expect(fetched.snapshot.sync_xid).toBeGreaterThan(0);
      expect(fetched.snapshot.byte_size).toBe(
        new TextEncoder().encode(refetchedMarkdown).byteLength,
      );
    }
    expect(store.getDocumentDownloadState(seeded.evictedDoc.id)).toBe(
      "downloaded",
    );

    store.evictSnapshotsToCap({ maxBytes: 1, pinnedDocumentId: null });
    expect(store.getDocumentDownloadState(seeded.evictedDoc.id)).toBe(
      "evicted",
    );

    const abortController = new AbortController();
    let releaseFetch: () => void = () => {};
    const waitFetch = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const abortedPromise = ensureDocumentSnapshot({
      store,
      documentId: seeded.evictedDoc.id,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      sessionUserId: USER_A,
      signal: abortController.signal,
      authorizeSpace: () =>
        resolveAuthorizedMobileSpaceId({
          sessionUserId: USER_A,
          getStore: () => store,
        }),
      fetchFn: async (url, init) => {
        const resp = await apiFetch(url, init);
        markStarted();
        await waitFetch;
        return resp;
      },
    });
    await started;
    abortController.abort();
    invalidateMobileSync();
    store.wipe();
    releaseFetch();

    const aborted = await abortedPromise;
    expect(aborted).toEqual({ kind: "cancelled" });
    expect(store.getTableRowCounts().documentSnapshots).toBe(0);

    store.close();
  });
});
