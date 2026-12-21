import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildAttachmentOffsetMap,
  projectMarkdownToReaderText,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  type ExpoSqliteLike,
  type LocalSpaceStore,
  openAutoSqlite,
  type SqliteParam,
  type SyncFetch,
  wrapExpoSqlite,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  createChunkedSecureStorage,
  performMobileLocalWipe,
  performMobileSignOut,
  performMobileSpaceSwitch,
  type SecureStoreBackend,
} from "./auth/sign-out";
import {
  acquireActiveMediaWritePath,
  buildNativeReaderMediaProps,
  computeAspectPlaceholderHeight,
  drainPendingMediaDeletes,
  ensureDocumentMediaCached,
  type MobileMediaFileBackend,
  migratePinnedDocumentMedia,
  purgeLocalMediaCache,
  recoverMediaStorageOnStartup,
  resolveVerifiedCachedMediaUri,
} from "./mobile-media";
import { queueMobileDocumentTriage } from "./mobile-parity";
import {
  applyReading,
  markMobileSpaceVerified,
  resetMobileSpaceVerificationState,
  subscribeMobileSpaceView,
} from "./mobile-space-view";
import { syncMobileSpace } from "./mobile-sync";
import { mapNativeSelection } from "./reader-anchors";
import { saveShare, saveSharedContent } from "./share-capture";
import { sha256BytesHex } from "./share-intent-guard";
import {
  getMobileSyncEpoch,
  invalidateMobileSyncForAuth,
  MobileSyncAbortedError,
} from "./sync-lifecycle";

const USER_ID = "user-b13-media";
const SPACE_A = "10000000-0000-4000-8000-000000000010";
const SPACE_B = "10000000-0000-4000-8000-000000000020";
const DOC_OLD = "20000000-0000-4000-8000-000000000011";
const DOC_NEW = "20000000-0000-4000-8000-000000000012";
const MEDIA_1 = "30000000-0000-4000-8000-000000000011";
const MEDIA_2 = "30000000-0000-4000-8000-000000000012";
const HASH_1 = "a".repeat(64);
const HASH_2 = "b".repeat(64);
const NOW_ISO = "2026-12-09T12:00:00.000Z";

function createMemoryMediaFs() {
  const files = new Map<string, string>();
  const deleted: string[] = [];
  let purgeCalls = 0;

  const backend: MobileMediaFileBackend = {
    mediaFilePath(spaceId, contentHash, extension) {
      return `file:///cache/almetia-media/${spaceId}/${contentHash}.${extension}`;
    },
    async ensureSpaceMediaDir() {},
    async fileExists(path) {
      return files.has(path);
    },
    async downloadToPath(url, targetPath) {
      files.set(targetPath, url);
    },
    async deleteFileIfExists(path) {
      files.delete(path);
      deleted.push(path);
    },
    async purgeAllMedia() {
      files.clear();
      purgeCalls += 1;
    },
  };

  return {
    backend,
    files,
    deleted,
    getPurgeCalls: () => purgeCalls,
  };
}

function createMemorySecureStore(): SecureStoreBackend {
  const map = new Map<string, string>();
  return {
    async getItemAsync(key) {
      return map.get(key) ?? null;
    },
    async setItemAsync(key, value) {
      map.set(key, value);
    },
    async deleteItemAsync(key) {
      map.delete(key);
    },
  };
}

describe("B13 offline Reader images, eviction drain, zero-drift offsets, and tenant wipe [control:b13-reader-media]", () => {
  beforeEach(() => {
    resetMobileSpaceVerificationState();
  });

  test("resolves and caches almetia-media images, preserves evicted aspect ratios, drains pending deletes, and keeps Highlight offsets zero-drift [criterion:B13-MEDIA-1] [criterion:B13-MEDIA-2]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 300 });
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);

    const markdown = [
      "Opening paragraph before diagram.",
      "",
      `![Architecture diagram](almetia-media:${MEDIA_1})`,
      "",
      "Closing sentence after diagram.",
    ].join("\n");
    const projection = projectMarkdownToReaderText(markdown);
    expect(projection.media.length).toBe(1);

    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Illustrated Essay",
          author: "Ada",
          canonicalUrl: "https://example.com/illustrated",
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: DOC_NEW,
          spaceId: SPACE_A,
          kind: "web",
          title: "Second Essay",
          author: "Grace",
          canonicalUrl: "https://example.com/second",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000011",
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "snap-hash-1",
        syncSeq: 3,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );

    const fs = createMemoryMediaFs();
    let resolveCalls = 0;
    const fetchFn = async () => {
      resolveCalls += 1;
      return new Response(
        JSON.stringify({
          items: [
            {
              mediaId: MEDIA_1,
              mimeType: "image/png",
              byteSize: 180,
              width: 1200,
              height: 600,
              contentHash: HASH_1,
              url: "https://storage.example/signed-1",
              expiresAt: "2026-12-09T12:10:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const first = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_OLD,
      mediaSlots: projection.media,
      getStore: () => store,
      fileBackend: fs.backend,
      fetchFn,
      nowIso: NOW_ISO,
    });
    expect(first).toEqual({
      kind: "ok",
      cachedCount: 1,
      downloadedCount: 1,
      failedCount: 0,
      deletedPaths: [],
    });
    expect(resolveCalls).toBe(1);

    const cachedProps = buildNativeReaderMediaProps(
      projection.media,
      store.listDocumentMedia(DOC_OLD),
    );
    expect(cachedProps[0]?.state).toBe("cached");
    expect(cachedProps[0]?.width).toBe(1200);
    expect(cachedProps[0]?.height).toBe(600);

    const second = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_OLD,
      mediaSlots: projection.media,
      getStore: () => store,
      fileBackend: fs.backend,
      fetchFn,
      nowIso: NOW_ISO,
    });
    expect(second).toEqual({
      kind: "ok",
      cachedCount: 1,
      downloadedCount: 0,
      failedCount: 0,
      deletedPaths: [],
    });
    expect(resolveCalls).toBe(1);

    const offsetMap = buildAttachmentOffsetMap(
      projection.plainText.length,
      cachedProps.map((slot) => slot.anchorOffset),
    );
    const closingIdx = projection.plainText.indexOf("Closing sentence");
    const nativeStart = offsetMap.plainOffsetToNative(closingIdx);
    const nativeEnd = offsetMap.plainOffsetToNative(
      closingIdx + "Closing sentence".length,
    );
    const plainRange = offsetMap.nativeRangeToPlainRange(
      nativeStart,
      nativeEnd,
    );
    const validated = mapNativeSelection({
      snapshotId: "40000000-0000-4000-8000-000000000011",
      plainText: projection.plainText,
      startOffset: plainRange.startOffset,
      endOffset: plainRange.endOffset,
      exact: projection.plainText.slice(
        plainRange.startOffset,
        plainRange.endOffset,
      ),
    });
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.value.exact).toBe("Closing sentence");
    }

    store.setPinnedDocumentId(DOC_NEW);
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000012",
        spaceId: SPACE_A,
        documentId: DOC_NEW,
        markdownContent: "New article body.",
        extractedWith: "defuddle",
        contentHash: "snap-hash-2",
        syncSeq: 4,
        syncXid: 1,
        capturedAt: "2026-12-09T12:05:00.000Z",
        deletedAt: null,
      },
      { nowIso: "2026-12-09T12:05:00.000Z", pinDocument: true },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_NEW,
        mediaId: MEDIA_2,
        spaceId: SPACE_A,
        localPath: fs.backend.mediaFilePath(SPACE_A, HASH_2, "png"),
        mimeType: "image/png",
        byteSize: 200,
        width: 800,
        height: 400,
      },
      { nowIso: "2026-12-09T12:05:00.000Z", pinDocument: true },
    );

    const drained = await drainPendingMediaDeletes(store, fs.backend);
    expect(drained).toEqual([fs.backend.mediaFilePath(SPACE_A, HASH_1, "png")]);
    expect(store.listPendingMediaDeletes()).toEqual([]);

    const evictedProps = buildNativeReaderMediaProps(
      projection.media,
      store.listDocumentMedia(DOC_OLD),
    );
    expect(evictedProps[0]?.state).toBe("evicted");
    expect(evictedProps[0]?.localPath).toBeNull();
    expect(evictedProps[0]?.width).toBe(1200);
    expect(evictedProps[0]?.height).toBe(600);
    expect(computeAspectPlaceholderHeight(1200, 600, 320)).toBe(160);

    store.close();
  });

  test("purges all cached media files on sign-out wipe and Space switch [criterion:B13-MEDIA-1]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);

    const fs = createMemoryMediaFs();
    const pathA = fs.backend.mediaFilePath(SPACE_A, HASH_1, "jpg");
    await fs.backend.downloadToPath("https://storage.example/a", pathA);
    expect(fs.files.size).toBe(1);

    const storage = createChunkedSecureStorage(createMemorySecureStore());
    await performMobileLocalWipe({
      store,
      storage,
      purgeLocalMedia: () => purgeLocalMediaCache(fs.backend),
      wipeAppGroup: () => true,
    });
    expect(fs.files.size).toBe(0);
    expect(fs.getPurgeCalls()).toBe(1);

    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    await fs.backend.downloadToPath("https://storage.example/b", pathA);
    expect(fs.files.size).toBe(1);

    const switched = await performMobileSpaceSwitch({
      store,
      storage,
      nextSpaceId: SPACE_B,
      purgeLocalMedia: () => purgeLocalMediaCache(fs.backend),
      wipeAppGroup: () => true,
      clearProjectsSnapshot: () => true,
      force: true,
    });
    expect(switched.status).toBe("switched");
    expect(fs.files.size).toBe(0);
    expect(fs.getPurgeCalls()).toBe(2);

    store.close();
  });

  test("resolves cached media only for verified user, retries failed deletes, and aborts on lifecycle invalidation with caller signal [criterion:B13-MEDIA-1]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 350 });
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Doc A",
          author: null,
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: DOC_NEW,
          spaceId: SPACE_A,
          kind: "web",
          title: "Doc B",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });

    const fs = createMemoryMediaFs();
    const path1 = fs.backend.mediaFilePath(SPACE_A, HASH_1, "png");
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000091",
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        markdownContent: `![Diagram](almetia-media:${MEDIA_1})`,
        extractedWith: "defuddle",
        contentHash: "snap-hash-old-91",
        syncSeq: 3,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: path1,
        mimeType: "image/png",
        byteSize: 200,
        width: 400,
        height: 200,
      },
      { nowIso: NOW_ISO, pinDocument: false },
    );

    expect(
      resolveVerifiedCachedMediaUri({
        sessionUserId: USER_ID,
        getStore: () => store,
        mediaId: MEDIA_1,
      }),
    ).toBe(path1);
    expect(
      resolveVerifiedCachedMediaUri({
        sessionUserId: "other-user",
        getStore: () => store,
        mediaId: MEDIA_1,
      }),
    ).toBeNull();

    store.setPinnedDocumentId(DOC_NEW);
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000092",
        spaceId: SPACE_A,
        documentId: DOC_NEW,
        markdownContent: `![Diagram 2](almetia-media:${MEDIA_2})`,
        extractedWith: "defuddle",
        contentHash: "snap-hash-new-92",
        syncSeq: 4,
        syncXid: 1,
        capturedAt: "2026-12-09T12:05:00.000Z",
        deletedAt: null,
      },
      { nowIso: "2026-12-09T12:05:00.000Z", pinDocument: true },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_NEW,
        mediaId: MEDIA_2,
        spaceId: SPACE_A,
        localPath: fs.backend.mediaFilePath(SPACE_A, HASH_2, "png"),
        mimeType: "image/png",
        byteSize: 200,
        width: 400,
        height: 200,
      },
      { nowIso: "2026-12-09T12:05:00.000Z", pinDocument: true },
    );
    expect(store.listPendingMediaDeletes()).toEqual([path1]);

    let failDelete = true;
    const flakyBackend: MobileMediaFileBackend = {
      ...fs.backend,
      async deleteFileIfExists(path) {
        if (failDelete) {
          throw new Error("disk busy");
        }
        await fs.backend.deleteFileIfExists(path);
      },
    };
    expect(await drainPendingMediaDeletes(store, flakyBackend)).toEqual([]);
    expect(store.listPendingMediaDeletes()).toEqual([path1]);

    failDelete = false;
    expect(await drainPendingMediaDeletes(store, flakyBackend)).toEqual([
      path1,
    ]);
    expect(store.listPendingMediaDeletes()).toEqual([]);

    const callerController = new AbortController();
    const pendingOutcome = ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_OLD,
      mediaSlots: [
        {
          id: "slot-1",
          mediaId: MEDIA_1,
          anchorOffset: 0,
          alt: "Diagram",
          placement: "block",
          blockId: "block-0",
          afterBlockIndex: 0,
        },
      ],
      getStore: () => store,
      fileBackend: fs.backend,
      signal: callerController.signal,
      fetchFn: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
          invalidateMobileSyncForAuth();
        }),
      nowIso: NOW_ISO,
    });
    expect(await pendingOutcome).toEqual({ kind: "cancelled" });

    store.close();
  });

  test("preserves a shared cached media file when a cancelled download finishes after another document cached it [criterion:B13-MEDIA-1]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Doc 1",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: DOC_NEW,
          spaceId: SPACE_A,
          kind: "web",
          title: "Doc 2",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    for (const [snapId, docId] of [
      ["40000000-0000-4000-8000-000000000101", DOC_OLD],
      ["40000000-0000-4000-8000-000000000102", DOC_NEW],
    ] as const) {
      store.upsertDocumentSnapshot(
        {
          id: snapId,
          spaceId: SPACE_A,
          documentId: docId,
          markdownContent: `![Shared](almetia-media:${MEDIA_1})`,
          extractedWith: "defuddle",
          contentHash: `snap-${docId}`,
          syncSeq: 3,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
    }

    const fs = createMemoryMediaFs();
    const sharedPath = fs.backend.mediaFilePath(SPACE_A, HASH_1, "png");
    let releaseFirstDownload: (() => void) | null = null;
    let downloadCalls = 0;
    const racingBackend: MobileMediaFileBackend = {
      ...fs.backend,
      async downloadToPath(url, targetPath) {
        downloadCalls += 1;
        if (downloadCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstDownload = resolve;
          });
        }
        await fs.backend.downloadToPath(url, targetPath);
      },
    };
    const fetchFn = async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              mediaId: MEDIA_1,
              url: "https://storage.example/shared.png",
              mimeType: "image/png",
              byteSize: 128,
              width: 400,
              height: 200,
              contentHash: HASH_1,
              expiresAt: "2026-12-09T13:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const slot = {
      id: "slot-shared",
      mediaId: MEDIA_1,
      anchorOffset: 0,
      alt: "Shared",
      placement: "block" as const,
      blockId: "b0",
      afterBlockIndex: 0,
    };

    const ctrl1 = new AbortController();
    const op1Promise = ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_OLD,
      mediaSlots: [slot],
      getStore: () => store,
      fileBackend: racingBackend,
      fetchFn,
      signal: ctrl1.signal,
      nowIso: NOW_ISO,
    });

    while (releaseFirstDownload === null) {
      await Promise.resolve();
    }

    ctrl1.abort();

    const op2Outcome = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_NEW,
      mediaSlots: [slot],
      getStore: () => store,
      fileBackend: fs.backend,
      fetchFn,
      nowIso: NOW_ISO,
    });
    expect(op2Outcome).toEqual({
      kind: "ok",
      cachedCount: 1,
      downloadedCount: 1,
      failedCount: 0,
      deletedPaths: [],
    });
    expect(fs.files.has(sharedPath)).toBe(true);

    const release: () => void = releaseFirstDownload;
    release();
    expect(await op1Promise).toEqual({ kind: "cancelled" });
    expect(fs.files.has(sharedPath)).toBe(true);
    expect(store.getCachedMediaPathById(MEDIA_1)).toBe(sharedPath);

    store.close();
  });

  test("invalidates stale document_media_cache rows when OS removes a cached file before offline open [criterion:B13-MEDIA-1]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    const md = `![Chart](almetia-media:${MEDIA_1})`;
    const projection = projectMarkdownToReaderText(md);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "OS Evicted Cache Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000201",
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        markdownContent: md,
        extractedWith: "defuddle",
        contentHash: "snap-os-purge",
        syncSeq: 2,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );

    const fs = createMemoryMediaFs();
    const cachedPath = fs.backend.mediaFilePath(SPACE_A, HASH_1, "png");
    await fs.backend.downloadToPath(
      "https://storage.example/chart.png",
      cachedPath,
    );
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: cachedPath,
        mimeType: "image/png",
        byteSize: 256,
        width: 1200,
        height: 600,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );

    fs.files.delete(cachedPath);

    const offlineResult = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_OLD,
      mediaSlots: projection.media,
      getStore: () => store,
      fileBackend: fs.backend,
      fetchFn: async () => new Response(null, { status: 503 }),
      nowIso: NOW_ISO,
    });
    expect(offlineResult).toEqual({
      kind: "ok",
      cachedCount: 0,
      downloadedCount: 0,
      failedCount: 1,
      deletedPaths: [],
    });

    const propsAfterOsPurge = buildNativeReaderMediaProps(
      projection.media,
      store.listDocumentMedia(DOC_OLD),
    );
    expect(propsAfterOsPurge[0]?.state).toBe("evicted");
    expect(propsAfterOsPurge[0]?.localPath).toBeNull();
    expect(propsAfterOsPurge[0]?.width).toBe(1200);
    expect(propsAfterOsPurge[0]?.height).toBe(600);
    expect(store.getCachedMediaPathById(MEDIA_1)).toBeNull();

    store.close();
  });

  test("removes partial files after failed downloads and blocks concurrent readers from caching in-flight partial output [criterion:B13-MEDIA-1]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    const md = `![Diagram](almetia-media:${MEDIA_1})`;
    const projection = projectMarkdownToReaderText(md);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Doc Partial A",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: DOC_NEW,
          spaceId: SPACE_A,
          kind: "web",
          title: "Doc Partial B",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000301",
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        markdownContent: md,
        extractedWith: "defuddle",
        contentHash: "snap-partial-a",
        syncSeq: 3,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000302",
        spaceId: SPACE_A,
        documentId: DOC_NEW,
        markdownContent: md,
        extractedWith: "defuddle",
        contentHash: "snap-partial-b",
        syncSeq: 4,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO },
    );

    const files = new Map<string, string>();
    let downloadAttempts = 0;
    let releaseFirstFailure: (() => void) | null = null;
    let partialWritten = false;
    const backend: MobileMediaFileBackend = {
      mediaFilePath(spaceId, contentHash, extension) {
        return `file:///cache/almetia-media/${spaceId}/${contentHash}.${extension}`;
      },
      async ensureSpaceMediaDir() {},
      async fileExists(path) {
        return files.has(path);
      },
      async downloadToPath(url, targetPath) {
        downloadAttempts += 1;
        if (downloadAttempts === 1) {
          files.set(targetPath, "PARTIAL_CORRUPT_BYTES");
          partialWritten = true;
          await new Promise<void>((resolve) => {
            releaseFirstFailure = resolve;
          });
          throw new Error("connection reset mid-stream");
        }
        files.set(targetPath, `COMPLETE:${url}`);
      },
      async deleteFileIfExists(path) {
        files.delete(path);
      },
      async purgeAllMedia() {
        files.clear();
      },
    };
    const fetchFn = async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              mediaId: MEDIA_1,
              mimeType: "image/png",
              byteSize: 256,
              width: 800,
              height: 400,
              contentHash: HASH_1,
              url: "https://storage.example/partial-test.png",
              expiresAt: "2026-12-09T12:10:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const targetPath = backend.mediaFilePath(SPACE_A, HASH_1, "png");

    const firstOpen = ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_OLD,
      mediaSlots: projection.media,
      getStore: () => store,
      fileBackend: backend,
      fetchFn,
      nowIso: NOW_ISO,
    });
    while (!partialWritten) {
      await Promise.resolve();
    }

    const concurrentOpen = ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_NEW,
      mediaSlots: projection.media,
      getStore: () => store,
      fileBackend: backend,
      fetchFn,
      nowIso: NOW_ISO,
    });
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    expect(store.getCachedMediaPathById(MEDIA_1)).toBeNull();

    const failNow: () => void = releaseFirstFailure ?? (() => {});
    failNow();

    expect(await firstOpen).toEqual({
      kind: "ok",
      cachedCount: 0,
      downloadedCount: 0,
      failedCount: 1,
      deletedPaths: [],
    });
    expect(await concurrentOpen).toEqual({
      kind: "ok",
      cachedCount: 0,
      downloadedCount: 0,
      failedCount: 1,
      deletedPaths: [],
    });
    expect(files.has(targetPath)).toBe(false);
    expect(store.getCachedMediaPathById(MEDIA_1)).toBeNull();

    const retryOpen = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_OLD,
      mediaSlots: projection.media,
      getStore: () => store,
      fileBackend: backend,
      fetchFn,
      nowIso: NOW_ISO,
    });
    expect(retryOpen).toEqual({
      kind: "ok",
      cachedCount: 1,
      downloadedCount: 1,
      failedCount: 0,
      deletedPaths: [],
    });
    expect(downloadAttempts).toBe(2);
    expect(files.get(targetPath)).toBe(
      "COMPLETE:https://storage.example/partial-test.png",
    );

    const thirdOpen = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_OLD,
      mediaSlots: projection.media,
      getStore: () => store,
      fileBackend: backend,
      fetchFn,
      nowIso: NOW_ISO,
    });
    expect(thirdOpen).toEqual({
      kind: "ok",
      cachedCount: 1,
      downloadedCount: 0,
      failedCount: 0,
      deletedPaths: [],
    });
    expect(downloadAttempts).toBe(2);

    store.close();
  });

  test("migrates pinned media to Paths.document after byte verification and recovers interrupted or disk-full copies [criterion:CACHE-3] [criterion:CACHE-4] [prop:reading-s1-local] [control:media-migrate-recovery]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);

    const md = `![Chart](almetia-media:${MEDIA_1})`;
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Pinned Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: DOC_NEW,
          spaceId: SPACE_A,
          kind: "web",
          title: "Shared Cache Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    for (const [snapId, docId] of [
      ["40000000-0000-4000-8000-000000000401", DOC_OLD],
      ["40000000-0000-4000-8000-000000000402", DOC_NEW],
    ] as const) {
      store.upsertDocumentSnapshot(
        {
          id: snapId,
          spaceId: SPACE_A,
          documentId: docId,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: `hash-${snapId}`,
          syncSeq: 3,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
    }

    const files = new Map<string, Uint8Array>();
    const payload = new Uint8Array(512).fill(7);
    let failCopyMode: "none" | "disk_full" | "size_mismatch" = "disk_full";
    const backend: MobileMediaFileBackend = {
      mediaFilePath(spaceId, contentHash, extension, root = "cache") {
        return `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`;
      },
      async ensureSpaceMediaDir() {},
      async fileExists(path) {
        return files.has(path);
      },
      async downloadToPath(_url, targetPath) {
        files.set(targetPath, payload);
      },
      async deleteFileIfExists(path) {
        files.delete(path);
      },
      async purgeAllMedia() {
        files.clear();
      },
      async getFileSize(path) {
        return files.get(path)?.byteLength ?? null;
      },
      async copyFileVerified(sourcePath, targetPath) {
        const src = files.get(sourcePath);
        if (src === undefined) {
          throw new Error("ENOENT: source missing");
        }
        const tmpPath = `${targetPath}.tmp-stage`;
        files.set(tmpPath, src.slice(0, 64));
        if (failCopyMode === "disk_full") {
          files.delete(tmpPath);
          throw new Error("ENOSPC: no space left on device");
        }
        if (failCopyMode === "size_mismatch") {
          return { byteSize: 64 };
        }
        files.delete(tmpPath);
        files.set(targetPath, new Uint8Array(src));
        return { byteSize: src.byteLength };
      },
      async sweepLeftoverMedia(livePaths) {
        const swept: string[] = [];
        for (const path of files.keys()) {
          if (!livePaths.has(path)) {
            files.delete(path);
            swept.push(path);
          }
        }
        return swept;
      },
    };

    const cachePath = backend.mediaFilePath(SPACE_A, HASH_1, "png", "cache");
    const docPath = backend.mediaFilePath(SPACE_A, HASH_1, "png", "document");
    files.set(cachePath, payload);
    files.set(`${docPath}.tmp-orphan`, new Uint8Array([1, 2, 3]));
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: payload.byteLength,
        width: 800,
        height: 400,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_NEW,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: payload.byteLength,
        width: 800,
        height: 400,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );

    const diskFull = await applyReading({
      kind: "pin_offline",
      documentId: DOC_OLD,
      sessionUserId: USER_ID,
      getStore: () => store,
      fileBackend: backend,
      nowIso: NOW_ISO,
    });
    expect(diskFull.ok).toBe(false);
    if (!diskFull.ok) {
      expect(diskFull.error.kind).toBe("StorageError");
    }
    expect(store.listDocumentMedia(DOC_OLD)[0]?.local_path).toBe(cachePath);
    expect(store.listDocumentMedia(DOC_OLD)[0]?.storage_root).toBe("cache");
    expect(files.has(cachePath)).toBe(true);
    expect(files.has(docPath)).toBe(false);

    failCopyMode = "size_mismatch";
    const mismatch = await migratePinnedDocumentMedia({
      documentId: DOC_OLD,
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      getStore: () => store,
      fileBackend: backend,
      nowIso: NOW_ISO,
    });
    expect(mismatch.kind).toBe("storage_error");
    expect(store.listDocumentMedia(DOC_OLD)[0]?.local_path).toBe(cachePath);
    expect(store.listDocumentMedia(DOC_OLD)[0]?.storage_root).toBe("cache");

    failCopyMode = "none";
    const migrated = await applyReading({
      kind: "pin_offline",
      documentId: DOC_OLD,
      sessionUserId: USER_ID,
      getStore: () => store,
      fileBackend: backend,
      nowIso: NOW_ISO,
    });
    expect(migrated.ok).toBe(true);
    expect(store.isDocumentPinnedOffline(DOC_OLD)).toBe(true);
    expect(store.listDocumentMedia(DOC_OLD)[0]?.local_path).toBe(docPath);
    expect(store.listDocumentMedia(DOC_OLD)[0]?.storage_root).toBe("document");
    expect(files.has(docPath)).toBe(true);
    expect(files.has(cachePath)).toBe(true);

    const recovered = await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: backend,
    });
    expect(recovered.sweptPaths).toContain(`${docPath}.tmp-orphan`);
    expect(files.has(docPath)).toBe(true);
    expect(files.has(cachePath)).toBe(true);

    store.close();
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] promotes media downloaded during an in-flight pin into document storage instead of recording cache root", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    const md = `![Diagram](almetia-media:${MEDIA_1})`;
    const projection = projectMarkdownToReaderText(md);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Pinned Mid-Download",
          author: null,
          canonicalUrl: null,
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000499",
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        markdownContent: md,
        extractedWith: "defuddle",
        contentHash: "snap-pin-race",
        syncSeq: 2,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );

    const files = new Map<string, Uint8Array>();
    const payload = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const gate: {
      releaseDownload: (() => void) | null;
      downloadStarted: (() => void) | null;
    } = { releaseDownload: null, downloadStarted: null };
    const downloadStartedPromise = new Promise<void>((resolve) => {
      gate.downloadStarted = resolve;
    });
    const backend: MobileMediaFileBackend = {
      mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
        `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
      ensureSpaceMediaDir: async () => {},
      fileExists: async (path) => files.has(path),
      getFileSize: async (path) => files.get(path)?.byteLength ?? null,
      downloadToPath: async (_url, targetPath) => {
        gate.downloadStarted?.();
        await new Promise<void>((resolve) => {
          gate.releaseDownload = resolve;
        });
        files.set(targetPath, new Uint8Array(payload));
      },
      copyFileVerified: async (sourcePath, targetPath) => {
        const bytes = files.get(sourcePath);
        if (bytes === undefined) {
          throw new Error("Missing source file");
        }
        files.set(targetPath, new Uint8Array(bytes));
        return { byteSize: bytes.byteLength };
      },
      deleteFileIfExists: async (path) => {
        files.delete(path);
      },
      purgeAllMedia: async () => {
        files.clear();
      },
    };

    const cachePath = backend.mediaFilePath(SPACE_A, HASH_1, "png", "cache");
    const docPath = backend.mediaFilePath(SPACE_A, HASH_1, "png", "document");

    const downloadPromise = ensureDocumentMediaCached({
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      sessionUserId: USER_ID,
      spaceId: SPACE_A,
      documentId: DOC_OLD,
      mediaSlots: projection.media,
      getStore: () => store,
      fileBackend: backend,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                mediaId: MEDIA_1,
                url: "https://storage.example/mid-pin.png",
                expiresAt: "2026-12-14T16:00:00.000Z",
                mimeType: "image/png",
                byteSize: payload.byteLength,
                width: 600,
                height: 400,
                contentHash: HASH_1,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      nowIso: NOW_ISO,
    });

    await downloadStartedPromise;
    const pinned = await applyReading({
      kind: "pin_offline",
      documentId: DOC_OLD,
      sessionUserId: USER_ID,
      getStore: () => store,
      fileBackend: backend,
      nowIso: NOW_ISO,
    });
    expect(pinned.ok).toBe(true);
    expect(store.isDocumentPinnedOffline(DOC_OLD)).toBe(true);

    gate.releaseDownload?.();
    const downloadResult = await downloadPromise;
    expect(downloadResult.kind).toBe("ok");
    if (downloadResult.kind === "ok") {
      expect(downloadResult.downloadedCount).toBe(1);
      expect(downloadResult.failedCount).toBe(0);
    }

    const mediaRow = store.listDocumentMedia(DOC_OLD)[0];
    expect(mediaRow?.storage_root).toBe("document");
    expect(mediaRow?.local_path).toBe(docPath);
    expect(files.has(docPath)).toBe(true);
    expect(files.has(cachePath)).toBe(false);

    store.close();
  });

  test("[criterion:CACHE-3] fetches missing Snapshot and media before reporting an offline pin as ready and backfills pending pins on reconnect", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    const md = `Evicted offline article.\n\n![Figure](almetia-media:${MEDIA_1})`;
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Evicted Article",
          author: null,
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: DOC_NEW,
          spaceId: SPACE_A,
          kind: "web",
          title: "Pinned While Offline",
          author: null,
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });

    const files = new Map<string, Uint8Array>();
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const backend: MobileMediaFileBackend = {
      mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
        `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
      ensureSpaceMediaDir: async () => {},
      fileExists: async (path) => files.has(path),
      getFileSize: async (path) => files.get(path)?.byteLength ?? null,
      downloadToPath: async (_url, targetPath) => {
        files.set(targetPath, new Uint8Array(payload));
      },
      copyFileVerified: async (sourcePath, targetPath) => {
        const bytes = files.get(sourcePath);
        if (bytes === undefined) throw new Error("Missing source");
        files.set(targetPath, new Uint8Array(bytes));
        return { byteSize: bytes.byteLength };
      },
      deleteFileIfExists: async (path) => {
        files.delete(path);
      },
      purgeAllMedia: async () => {
        files.clear();
      },
    };

    const onlineFetch = async (url: string) => {
      if (url.endsWith("/v1/space/me")) {
        return Response.json({ id: SPACE_A });
      }
      if (url.includes("/v1/sync/pull")) {
        return Response.json({
          cursorXid: 1,
          cursorSeq: 2,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
          reviewEvents: [],
        });
      }
      if (url.includes("/v1/documents/detail")) {
        const docId = new URL(url).searchParams.get("documentId") ?? DOC_OLD;
        return Response.json({
          document: { id: docId, spaceId: SPACE_A },
          snapshot: {
            id:
              docId === DOC_OLD
                ? "40000000-0000-4000-8000-000000000501"
                : "40000000-0000-4000-8000-000000000502",
            markdownContent: md,
            contentHash: `hash-${docId}`,
            extractedWith: "defuddle",
            syncSeq: 3,
            syncXid: 1,
            capturedAt: NOW_ISO,
          },
        });
      }
      if (url.endsWith("/v1/media/resolve")) {
        return Response.json({
          items: [
            {
              mediaId: MEDIA_1,
              url: "https://storage.example/evicted-pin.png",
              expiresAt: "2026-12-14T16:00:00.000Z",
              mimeType: "image/png",
              byteSize: payload.byteLength,
              width: 800,
              height: 400,
              contentHash: HASH_1,
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const onlinePin = await applyReading({
      kind: "pin_offline",
      documentId: DOC_OLD,
      sessionUserId: USER_ID,
      getStore: () => store,
      fileBackend: backend,
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      fetchFn: onlineFetch,
      nowIso: NOW_ISO,
    });
    expect(onlinePin.ok).toBe(true);
    if (onlinePin.ok) {
      expect(onlinePin.value.offlineReady).toBe(true);
    }
    expect(store.getLatestSnapshot(DOC_OLD)).not.toBeNull();
    expect(store.listDocumentMedia(DOC_OLD)[0]?.storage_root).toBe("document");

    const offlinePin = await applyReading({
      kind: "pin_offline",
      documentId: DOC_NEW,
      sessionUserId: USER_ID,
      getStore: () => store,
      fileBackend: backend,
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      fetchFn: async () => {
        throw new TypeError("Offline");
      },
      nowIso: NOW_ISO,
    });
    expect(offlinePin.ok).toBe(true);
    if (offlinePin.ok) {
      expect(offlinePin.value.offlineReady).toBe(false);
    }
    expect(store.isDocumentPinnedOffline(DOC_NEW)).toBe(true);
    expect(store.getLatestSnapshot(DOC_NEW)).toBeNull();

    const synced = await syncMobileSpace({
      store,
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      userId: USER_ID,
      fetchFn: onlineFetch,
      nowIso: NOW_ISO,
      hydratePinnedDocumentMedia: async ({
        documentId,
        spaceId,
        markdownContent,
        signal,
      }) => {
        const slots = projectMarkdownToReaderText(markdownContent).media;
        if (slots.length === 0) return;
        await ensureDocumentMediaCached({
          apiBaseUrl: "https://api.almetia.com",
          authToken: "token-1",
          sessionUserId: USER_ID,
          spaceId,
          documentId,
          mediaSlots: slots,
          getStore: () => store,
          fileBackend: backend,
          fetchFn: onlineFetch,
          signal,
          nowIso: NOW_ISO,
        });
      },
    });
    expect(synced.requiresSignIn).toBe(false);
    expect(store.getLatestSnapshot(DOC_NEW)).not.toBeNull();
    expect(store.listDocumentMedia(DOC_NEW)[0]?.storage_root).toBe("document");

    store.close();
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] never commits pin_offline before late cache media copies finish migrating to document storage", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    const md = `Two figures.\n\n![One](almetia-media:${MEDIA_1})\n\n![Two](almetia-media:${MEDIA_2})`;
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Atomic pin race doc",
          author: null,
          canonicalUrl: "https://example.com/atomic-pin",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000599",
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        markdownContent: md,
        extractedWith: "defuddle",
        contentHash: "snap-atomic-pin",
        syncSeq: 2,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );

    const files = new Map<string, Uint8Array>();
    const cachePath1 = `file:///cache/almetia-media/${SPACE_A}/${HASH_1}.png`;
    const cachePath2 = `file:///cache/almetia-media/${SPACE_A}/${HASH_2}.png`;
    files.set(cachePath1, new Uint8Array([1, 2, 3, 4]));
    files.set(cachePath2, new Uint8Array([5, 6, 7, 8, 9]));
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: cachePath1,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: 4,
      },
      { nowIso: NOW_ISO },
    );

    const gate: {
      secondCopyStarted: (() => void) | null;
      releaseSecondCopy: (() => void) | null;
    } = { secondCopyStarted: null, releaseSecondCopy: null };
    const secondCopyStartedPromise = new Promise<void>((resolve) => {
      gate.secondCopyStarted = resolve;
    });
    let copyCount = 0;

    const backend: MobileMediaFileBackend = {
      mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
        `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
      ensureSpaceMediaDir: async () => {},
      fileExists: async (path) => files.has(path),
      getFileSize: async (path) => files.get(path)?.byteLength ?? null,
      downloadToPath: async () => {},
      copyFileVerified: async (sourcePath, targetPath) => {
        copyCount += 1;
        const currentCopy = copyCount;
        if (currentCopy === 1) {
          store.upsertDocumentMediaCache(
            {
              documentId: DOC_OLD,
              mediaId: MEDIA_2,
              spaceId: SPACE_A,
              localPath: cachePath2,
              storageRoot: "cache",
              mimeType: "image/png",
              byteSize: 5,
            },
            { nowIso: NOW_ISO },
          );
        } else if (currentCopy === 2) {
          gate.secondCopyStarted?.();
          await new Promise<void>((resolve) => {
            gate.releaseSecondCopy = resolve;
          });
        }
        const bytes = files.get(sourcePath);
        if (bytes === undefined) throw new Error("Missing source file");
        files.set(targetPath, new Uint8Array(bytes));
        return { byteSize: bytes.byteLength };
      },
      deleteFileIfExists: async (path) => {
        files.delete(path);
      },
      purgeAllMedia: async () => {
        files.clear();
      },
    };

    const pinPromise = applyReading({
      kind: "pin_offline",
      documentId: DOC_OLD,
      sessionUserId: USER_ID,
      getStore: () => store,
      fileBackend: backend,
      nowIso: NOW_ISO,
    });

    await secondCopyStartedPromise;
    expect(store.isDocumentPinnedOffline(DOC_OLD)).toBe(false);

    gate.releaseSecondCopy?.();
    const pinned = await pinPromise;
    expect(pinned.ok).toBe(true);
    expect(store.isDocumentPinnedOffline(DOC_OLD)).toBe(true);
    expect(
      store
        .listDocumentMedia(DOC_OLD)
        .every((row) => row.storage_root === "document"),
    ).toBe(true);

    store.close();
  });

  test("[criterion:CACHE-4] returns StorageError instead of rejecting when creating the durable media directory fails during pin_offline", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Disk full dir doc",
          author: null,
          canonicalUrl: "https://example.com/disk-full-dir",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000699",
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        markdownContent: `Body\n\n![Figure](almetia-media:${MEDIA_1})`,
        extractedWith: "defuddle",
        contentHash: "snap-disk-full-dir",
        syncSeq: 2,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );

    const cachePath = `file:///cache/almetia-media/${SPACE_A}/${HASH_1}.png`;
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: 4,
      },
      { nowIso: NOW_ISO },
    );

    const backend: MobileMediaFileBackend = {
      mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
        `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
      ensureSpaceMediaDir: async (_spaceId, root) => {
        if (root === "document") {
          throw new Error("ENOSPC: no space left on device");
        }
      },
      fileExists: async (path) => path === cachePath,
      getFileSize: async (path) => (path === cachePath ? 4 : null),
      downloadToPath: async () => {},
      copyFileVerified: async () => ({ byteSize: 4 }),
      deleteFileIfExists: async () => {},
      purgeAllMedia: async () => {},
    };

    const result = await applyReading({
      kind: "pin_offline",
      documentId: DOC_OLD,
      sessionUserId: USER_ID,
      getStore: () => store,
      fileBackend: backend,
      nowIso: NOW_ISO,
    });
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "StorageError",
        reason: "ENOSPC: no space left on device",
      },
    });
    expect(store.isDocumentPinnedOffline(DOC_OLD)).toBe(false);
    store.close();
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] atomically rejects pin commit in SQLite when another connection inserts cache media right before pin write", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    const md = `Two figures.\n\n![One](almetia-media:${MEDIA_1})\n\n![Two](almetia-media:${MEDIA_2})`;
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Cross-connection pin doc",
          author: null,
          canonicalUrl: "https://example.com/cross-conn-pin",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000799",
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        markdownContent: md,
        extractedWith: "defuddle",
        contentHash: "snap-cross-conn-pin",
        syncSeq: 2,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );

    const files = new Map<string, Uint8Array>();
    const cachePath1 = `file:///cache/almetia-media/${SPACE_A}/${HASH_1}.png`;
    const cachePath2 = `file:///cache/almetia-media/${SPACE_A}/${HASH_2}.png`;
    files.set(cachePath1, new Uint8Array([1, 2, 3, 4]));
    files.set(cachePath2, new Uint8Array([5, 6, 7, 8]));
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: cachePath1,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: 4,
      },
      { nowIso: NOW_ISO },
    );

    let injectedCrossRuntimeWrite = false;
    const racingStore: typeof store = {
      ...store,
      pinDocumentOffline(documentId, spaceId, nowIso) {
        if (!injectedCrossRuntimeWrite) {
          injectedCrossRuntimeWrite = true;
          store.upsertDocumentMediaCache(
            {
              documentId: DOC_OLD,
              mediaId: MEDIA_2,
              spaceId: SPACE_A,
              localPath: cachePath2,
              storageRoot: "cache",
              mimeType: "image/png",
              byteSize: 4,
            },
            { nowIso: NOW_ISO },
          );
        }
        return store.pinDocumentOffline(documentId, spaceId, nowIso);
      },
      pinDocumentOfflineIfMediaDurable(documentId, spaceId, nowIso) {
        if (!injectedCrossRuntimeWrite) {
          injectedCrossRuntimeWrite = true;
          store.upsertDocumentMediaCache(
            {
              documentId: DOC_OLD,
              mediaId: MEDIA_2,
              spaceId: SPACE_A,
              localPath: cachePath2,
              storageRoot: "cache",
              mimeType: "image/png",
              byteSize: 4,
            },
            { nowIso: NOW_ISO },
          );
        }
        return store.pinDocumentOfflineIfMediaDurable(
          documentId,
          spaceId,
          nowIso,
        );
      },
    };

    const backend: MobileMediaFileBackend = {
      mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
        `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
      ensureSpaceMediaDir: async () => {},
      fileExists: async (path) => files.has(path),
      getFileSize: async (path) => files.get(path)?.byteLength ?? null,
      downloadToPath: async () => {},
      copyFileVerified: async (sourcePath, targetPath) => {
        const bytes = files.get(sourcePath);
        if (bytes === undefined) throw new Error("Missing source");
        files.set(targetPath, new Uint8Array(bytes));
        return { byteSize: bytes.byteLength };
      },
      deleteFileIfExists: async (path) => {
        files.delete(path);
      },
      purgeAllMedia: async () => {
        files.clear();
      },
    };

    const result = await applyReading({
      kind: "pin_offline",
      documentId: DOC_OLD,
      sessionUserId: USER_ID,
      getStore: () => racingStore,
      fileBackend: backend,
      nowIso: NOW_ISO,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.offlineReady).toBe(true);
    }
    expect(store.isDocumentPinnedOffline(DOC_OLD)).toBe(true);
    expect(
      store.listDocumentMedia(DOC_OLD).map((row) => row.storage_root),
    ).toEqual(["document", "document"]);
    store.close();
  });

  test("[criterion:CACHE-4] replaces a pre-existing corrupt same-size target file with verified source bytes during pin migration", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: DOC_OLD,
          spaceId: SPACE_A,
          kind: "web",
          title: "Corrupt target doc",
          author: null,
          canonicalUrl: "https://example.com/corrupt-target",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    store.upsertDocumentSnapshot(
      {
        id: "40000000-0000-4000-8000-000000000899",
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        markdownContent: `Body\n\n![Figure](almetia-media:${MEDIA_1})`,
        extractedWith: "defuddle",
        contentHash: "snap-corrupt-target",
        syncSeq: 2,
        syncXid: 1,
        capturedAt: NOW_ISO,
        deletedAt: null,
      },
      { nowIso: NOW_ISO, pinDocument: true },
    );

    const files = new Map<string, Uint8Array>();
    const cachePath = `file:///cache/almetia-media/${SPACE_A}/${HASH_1}.png`;
    const docPath = `file:///document/almetia-media/${SPACE_A}/${HASH_1}.png`;
    files.set(cachePath, new Uint8Array([1, 2, 3, 4]));
    files.set(docPath, new Uint8Array([1, 2, 3, 9]));
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: 4,
      },
      { nowIso: NOW_ISO },
    );

    const backend: MobileMediaFileBackend = {
      mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
        `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
      ensureSpaceMediaDir: async () => {},
      fileExists: async (path) => files.has(path),
      getFileSize: async (path) => files.get(path)?.byteLength ?? null,
      downloadToPath: async () => {},
      copyFileVerified: async (sourcePath, targetPath) => {
        const bytes = files.get(sourcePath);
        if (bytes === undefined) throw new Error("Missing source");
        files.set(targetPath, new Uint8Array(bytes));
        return { byteSize: bytes.byteLength };
      },
      deleteFileIfExists: async (path) => {
        files.delete(path);
      },
      purgeAllMedia: async () => {
        files.clear();
      },
    };

    const result = await applyReading({
      kind: "pin_offline",
      documentId: DOC_OLD,
      sessionUserId: USER_ID,
      getStore: () => store,
      fileBackend: backend,
      nowIso: NOW_ISO,
    });
    expect(result.ok).toBe(true);
    expect([...(files.get(docPath) ?? [])]).toEqual([1, 2, 3, 4]);
    store.close();
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] rejects a late cache-root write after another runtime pinned and stored durable media", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r4-late-cache-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const driverC = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    const storeC = createLocalSpaceStore(driverC);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeC.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const md = `Two figures.\n\n![One](almetia-media:${MEDIA_1})\n\n![Two](almetia-media:${MEDIA_2})`;
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Late cache write race doc",
            author: null,
            canonicalUrl: "https://example.com/late-cache-write",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000999",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-late-cache-write",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const cachePath1 = `file:///cache/almetia-media/${SPACE_A}/${HASH_1}.png`;
      const docPath1 = `file:///document/almetia-media/${SPACE_A}/${HASH_1}.png`;
      const docPath2 = `file:///document/almetia-media/${SPACE_A}/${HASH_2}.png`;
      const cachePath2 = `file:///cache/almetia-media/${SPACE_A}/${HASH_2}.png`;
      files.set(cachePath1, new Uint8Array([1, 2, 3, 4]));
      files.set(cachePath2, new Uint8Array([5, 6, 7, 8]));

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath1,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: 4,
        },
        { nowIso: NOW_ISO },
      );

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array([5, 6, 7, 8]));
        },
        copyFileVerified: async (sourcePath, targetPath) => {
          const src = files.get(sourcePath);
          if (src === undefined) {
            throw new Error("missing source");
          }
          files.set(targetPath, new Uint8Array(src));
          return { byteSize: src.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const fetchFn = async (url: string) => {
        if (url.includes("/v1/media/resolve")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_2,
                  url: "https://media.example.com/2.png",
                  mimeType: "image/png",
                  byteSize: 4,
                  width: 100,
                  height: 100,
                  contentHash: HASH_2,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const pinResult = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        apiBaseUrl: "https://api.example.com",
        authToken: "token-b",
        fetchFn,
        getStore: () => storeB,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });
      expect(pinResult.ok).toBe(true);
      if (pinResult.ok) {
        expect(pinResult.value.offlineReady).toBe(true);
      }

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_2,
          spaceId: SPACE_A,
          localPath: cachePath2,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: 4,
        },
        { nowIso: NOW_ISO },
      );

      expect(storeC.isDocumentPinnedOffline(DOC_OLD)).toBe(true);
      expect(
        storeC.listDocumentMedia(DOC_OLD).map((row) => row.storage_root),
      ).toEqual(["document", "document"]);
      expect(
        storeC.listDocumentMedia(DOC_OLD).map((row) => row.local_path),
      ).toEqual([docPath1, docPath2]);
      expect(storeC.listPendingMediaDeletes()).toEqual([]);

      await drainPendingMediaDeletes(storeA, backend);
      expect(files.has(docPath1)).toBe(true);
      expect(files.has(docPath2)).toBe(true);
    } finally {
      storeC.close();
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] verifies content hash before reusing an existing durable file during online pin", async () => {
    const validBytes = new Uint8Array([1, 2, 3, 4]);
    const corruptBytes = new Uint8Array([1, 2, 3, 9]);
    const validHash = sha256BytesHex(validBytes);
    const md = `One figure.\n\n![One](almetia-media:${MEDIA_1})`;

    const runScenario = async (options: {
      readonly includeReadFileBytes: boolean;
      readonly initialDocBytes: Uint8Array;
      readonly downloadBytes: Uint8Array;
    }) => {
      const driver = await openAutoSqlite(":memory:");
      const store = createLocalSpaceStore(driver);
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Corrupt durable target doc",
            author: null,
            canonicalUrl: "https://example.com/corrupt-durable",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      store.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000998",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-corrupt-durable",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      files.set(docPath, new Uint8Array(options.initialDocBytes));
      let downloadCalls = 0;

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        ...(options.includeReadFileBytes
          ? {
              readFileBytes: async (path: string) => {
                const existing = files.get(path);
                return existing === undefined ? null : new Uint8Array(existing);
              },
            }
          : {}),
        downloadToPath: async (_url, targetPath) => {
          downloadCalls += 1;
          files.set(targetPath, new Uint8Array(options.downloadBytes));
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const fetchFn = async (url: string) => {
        if (url.includes("/v1/media/resolve")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/1.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const pinResult = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        apiBaseUrl: "https://api.example.com",
        authToken: "token-pin",
        fetchFn,
        getStore: () => store,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });
      const finalBytes = files.get(docPath);
      const pinned = store.isDocumentPinnedOffline(DOC_OLD);
      const mediaRows = store.listDocumentMedia(DOC_OLD);
      store.close();
      return { pinResult, downloadCalls, finalBytes, pinned, mediaRows };
    };

    const withHashCheck = await runScenario({
      includeReadFileBytes: true,
      initialDocBytes: corruptBytes,
      downloadBytes: validBytes,
    });
    expect(withHashCheck.pinResult.ok).toBe(true);
    if (withHashCheck.pinResult.ok) {
      expect(withHashCheck.pinResult.value.offlineReady).toBe(true);
    }
    expect(withHashCheck.downloadCalls).toBe(1);
    expect([...(withHashCheck.finalBytes ?? [])]).toEqual([1, 2, 3, 4]);
    expect(withHashCheck.pinned).toBe(true);
    expect(withHashCheck.mediaRows).toHaveLength(1);

    const validReuse = await runScenario({
      includeReadFileBytes: true,
      initialDocBytes: validBytes,
      downloadBytes: validBytes,
    });
    expect(validReuse.pinResult.ok).toBe(true);
    if (validReuse.pinResult.ok) {
      expect(validReuse.pinResult.value.offlineReady).toBe(true);
    }
    expect(validReuse.downloadCalls).toBe(0);
    expect([...(validReuse.finalBytes ?? [])]).toEqual([1, 2, 3, 4]);

    const corruptDownload = await runScenario({
      includeReadFileBytes: true,
      initialDocBytes: corruptBytes,
      downloadBytes: corruptBytes,
    });
    expect(corruptDownload.pinResult.ok).toBe(true);
    if (corruptDownload.pinResult.ok) {
      expect(corruptDownload.pinResult.value.offlineReady).toBe(false);
    }
    expect(corruptDownload.downloadCalls).toBe(1);
    expect(corruptDownload.finalBytes).toBeUndefined();
    expect(corruptDownload.mediaRows).toEqual([]);

    const withoutReadFileBytes = await runScenario({
      includeReadFileBytes: false,
      initialDocBytes: corruptBytes,
      downloadBytes: validBytes,
    });
    expect(withoutReadFileBytes.pinResult.ok).toBe(true);
    if (withoutReadFileBytes.pinResult.ok) {
      expect(withoutReadFileBytes.pinResult.value.offlineReady).toBe(true);
    }
    expect(withoutReadFileBytes.downloadCalls).toBe(1);
    expect([...(withoutReadFileBytes.finalBytes ?? [])]).toEqual([1, 2, 3, 4]);
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] preserves migrated durable media when another runtime checks a stale cache path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r5-stale-missing-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([1, 2, 3, 4]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Figure.\n\n![One](almetia-media:${MEDIA_1})`;
      const projection = projectMarkdownToReaderText(md);
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Stale cache check doc",
            author: null,
            canonicalUrl: "https://example.com/stale-cache-check",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000997",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-stale-missing",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO },
      );

      const makeBackend = (
        onBeforeRead?: (path: string) => Promise<void>,
      ): MobileMediaFileBackend => ({
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          if (onBeforeRead !== undefined) {
            await onBeforeRead(path);
          }
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
        },
        copyFileVerified: async (sourcePath, targetPath) => {
          const src = files.get(sourcePath);
          if (src === undefined) throw new Error("missing source");
          files.set(targetPath, new Uint8Array(src));
          return { byteSize: src.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      });

      const gate: {
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { entered: null, release: null };
      const enteredPromise = new Promise<void>((resolve) => {
        gate.entered = resolve;
      });
      const pausePromise = new Promise<void>((resolve) => {
        gate.release = resolve;
      });

      const runA = ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: makeBackend(async (path) => {
          if (path === cachePath) {
            gate.entered?.();
            await pausePromise;
          }
        }),
        nowIso: NOW_ISO,
      });

      await enteredPromise;
      const pinB = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        getStore: () => storeB,
        fileBackend: makeBackend(),
        nowIso: NOW_ISO,
      });
      expect(pinB.ok).toBe(true);
      if (pinB.ok) {
        expect(pinB.value.offlineReady).toBe(true);
      }
      expect(files.has(cachePath)).toBe(false);
      expect(files.has(docPath)).toBe(true);

      gate.release?.();
      await runA;

      const finalRows = storeB.listDocumentMedia(DOC_OLD);
      expect(finalRows).toHaveLength(1);
      expect(finalRows[0]?.local_path).toBe(docPath);
      expect(finalRows[0]?.storage_root).toBe("document");
      expect(finalRows[0]?.evicted_at).toBeNull();
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] failed download never deletes a durable file pinned concurrently by another runtime", async () => {
    const validBytes = new Uint8Array([1, 2, 3, 4]);
    const validHash = sha256BytesHex(validBytes);
    const md = `Figure.\n\n![One](almetia-media:${MEDIA_1})`;

    for (const includeReadFileBytes of [false, true] as const) {
      const dir = mkdtempSync(join(tmpdir(), "almetia-r5-fail-delete-"));
      const dbPath = join(dir, "space.sqlite");
      const driverA = await openAutoSqlite(dbPath);
      const driverB = await openAutoSqlite(dbPath);
      const storeA = createLocalSpaceStore(driverA);
      const storeB = createLocalSpaceStore(driverB);
      try {
        storeA.initSchema();
        storeB.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        storeA.applyDelta({
          cursorXid: 1,
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_OLD,
              spaceId: SPACE_A,
              kind: "web",
              title: "Concurrent failed download doc",
              author: null,
              canonicalUrl: "https://example.com/concurrent-fail-download",
              readingStatus: "inbox",
              brainStatus: "evergreen",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              syncXid: 1,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
          reviewEvents: [],
        });
        storeA.upsertDocumentSnapshot(
          {
            id: "40000000-0000-4000-8000-000000000996",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: "snap-concurrent-fail",
            syncSeq: 2,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );

        const files = new Map<string, Uint8Array>();
        const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
        const gate: {
          entered: (() => void) | null;
          release: (() => void) | null;
        } = { entered: null, release: null };
        const enteredPromise = new Promise<void>((resolve) => {
          gate.entered = resolve;
        });
        const failureGate = new Promise<void>((resolve) => {
          gate.release = resolve;
        });

        const backendA: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          ...(includeReadFileBytes
            ? {
                readFileBytes: async (path: string) => {
                  const existing = files.get(path);
                  return existing === undefined
                    ? null
                    : new Uint8Array(existing);
                },
              }
            : {}),
          downloadToPath: async () => {
            gate.entered?.();
            await failureGate;
            throw new Error("Transient download error before write");
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const backendB: MobileMediaFileBackend = {
          ...backendA,
          downloadToPath: async (_url, targetPath) => {
            files.set(targetPath, new Uint8Array(validBytes));
          },
        };

        const fetchFn = async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/1.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );

        const runA = applyReading({
          kind: "pin_offline",
          documentId: DOC_OLD,
          sessionUserId: USER_ID,
          apiBaseUrl: "https://api.example.com",
          authToken: "token-a",
          fetchFn,
          getStore: () => storeA,
          fileBackend: backendA,
          nowIso: NOW_ISO,
        });

        await enteredPromise;
        const pinB = await applyReading({
          kind: "pin_offline",
          documentId: DOC_OLD,
          sessionUserId: USER_ID,
          apiBaseUrl: "https://api.example.com",
          authToken: "token-b",
          fetchFn,
          getStore: () => storeB,
          fileBackend: backendB,
          nowIso: NOW_ISO,
        });
        expect(pinB.ok).toBe(true);
        if (pinB.ok) {
          expect(pinB.value.offlineReady).toBe(true);
        }
        expect(files.has(docPath)).toBe(true);

        gate.release?.();
        await runA;

        expect(files.has(docPath)).toBe(true);
        expect([...(files.get(docPath) ?? [])]).toEqual([1, 2, 3, 4]);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] removes an unreferenced stale cache file after a rejected late write even without a download lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r5-stale-cache-cleanup-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([1, 2, 3, 4]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Figure.\n\n![One](almetia-media:${MEDIA_1})`;
      const projection = projectMarkdownToReaderText(md);
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Reused cache cleanup doc",
            author: null,
            canonicalUrl: "https://example.com/reused-cache-cleanup",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000995",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-reused-cache-cleanup",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Expected pre-existing valid cache file reuse");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const storeAWithRace: typeof storeA = {
        ...storeA,
        upsertDocumentMediaCache(rawMedia, opts) {
          files.set(docPath, new Uint8Array(validBytes));
          storeB.upsertDocumentMediaCache(
            {
              documentId: DOC_OLD,
              mediaId: MEDIA_1,
              spaceId: SPACE_A,
              localPath: docPath,
              storageRoot: "document",
              mimeType: "image/png",
              byteSize: validBytes.byteLength,
            },
            { nowIso: NOW_ISO },
          );
          storeB.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
          return storeA.upsertDocumentMediaCache(rawMedia, opts);
        },
      };

      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-a",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeAWithRace,
        fileBackend: backend,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/1.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        nowIso: NOW_ISO,
      });

      expect(result.kind).toBe("ok");
      expect(files.has(docPath)).toBe(true);
      expect(files.has(cachePath)).toBe(false);
      expect(storeB.listDocumentMedia(DOC_OLD)[0]?.local_path).toBe(docPath);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] re-checks live SQLite references after awaiting corrupt file read during download failure cleanup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r6-ref-after-read-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([1, 2, 3, 4]);
      const corruptBytes = new Uint8Array([1, 2, 3, 9]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Figure.\n\n![One](almetia-media:${MEDIA_1})`;
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Ref check after read doc",
            author: null,
            canonicalUrl: "https://example.com/ref-after-read",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000994",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-ref-after-read",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(docPath, new Uint8Array(corruptBytes));
      let readCallsA = 0;
      const gate: {
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { entered: null, release: null };
      const enteredPromise = new Promise<void>((resolve) => {
        gate.entered = resolve;
      });
      const releasePromise = new Promise<void>((resolve) => {
        gate.release = resolve;
      });

      const backendA: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          readCallsA += 1;
          const snapshot = files.get(path);
          if (readCallsA === 2 && path === docPath) {
            gate.entered?.();
            await releasePromise;
          }
          return snapshot === undefined ? null : new Uint8Array(snapshot);
        },
        downloadToPath: async () => {
          throw new Error("Transient download error");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const backendB: MobileMediaFileBackend = {
        ...backendA,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
        },
      };

      const fetchFn = async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                mediaId: MEDIA_1,
                url: "https://media.example.com/1.png",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
                width: 100,
                height: 100,
                contentHash: validHash,
                expiresAt: NOW_ISO,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );

      const runA = applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        apiBaseUrl: "https://api.example.com",
        authToken: "token-a",
        fetchFn,
        getStore: () => storeA,
        fileBackend: backendA,
        nowIso: NOW_ISO,
      });

      await enteredPromise;
      const pinB = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        apiBaseUrl: "https://api.example.com",
        authToken: "token-b",
        fetchFn,
        getStore: () => storeB,
        fileBackend: backendB,
        nowIso: NOW_ISO,
      });
      expect(pinB.ok).toBe(true);
      if (pinB.ok) {
        expect(pinB.value.offlineReady).toBe(true);
      }
      expect([...(files.get(docPath) ?? [])]).toEqual([1, 2, 3, 4]);

      gate.release?.();
      await runA;

      expect(files.has(docPath)).toBe(true);
      expect([...(files.get(docPath) ?? [])]).toEqual([1, 2, 3, 4]);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] revision guard prevents a stale corrupt read from clearing a same-path durable repair", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r6-same-path-repair-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([1, 2, 3, 4]);
      const corruptBytes = new Uint8Array([1, 2, 3, 9]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Figure.\n\n![One](almetia-media:${MEDIA_1})`;
      const projection = projectMarkdownToReaderText(md);
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Same-path repair race doc",
            author: null,
            canonicalUrl: "https://example.com/same-path-repair",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000993",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-same-path-repair",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(docPath, new Uint8Array(corruptBytes));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: docPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO },
      );

      const gate: {
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { entered: null, release: null };
      const enteredPromise = new Promise<void>((resolve) => {
        gate.entered = resolve;
      });
      const releasePromise = new Promise<void>((resolve) => {
        gate.release = resolve;
      });

      const backendA: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const snapshot = files.get(path);
          if (path === docPath) {
            gate.entered?.();
            await releasePromise;
          }
          return snapshot === undefined ? null : new Uint8Array(snapshot);
        },
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const backendB: MobileMediaFileBackend = {
        ...backendA,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
        },
      };

      const runA = ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-a",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backendA,
        fetchFn: async () => new Response("unavailable", { status: 503 }),
        nowIso: NOW_ISO,
      });

      await enteredPromise;
      const pinB = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        apiBaseUrl: "https://api.example.com",
        authToken: "token-b",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/1.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        getStore: () => storeB,
        fileBackend: backendB,
        nowIso: NOW_ISO,
      });
      expect(pinB.ok).toBe(true);
      if (pinB.ok) {
        expect(pinB.value.offlineReady).toBe(true);
      }

      gate.release?.();
      const resultA = await runA;
      expect(resultA.kind).toBe("ok");

      const finalRows = storeB.listDocumentMedia(DOC_OLD);
      expect(finalRows).toHaveLength(1);
      expect(finalRows[0]?.local_path).toBe(docPath);
      expect(finalRows[0]?.storage_root).toBe("document");
      expect(finalRows[0]?.evicted_at).toBeNull();
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] concurrent pin migration succeeds without false hash error when another runtime already moved the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r6-concurrent-migrate-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([1, 2, 3, 4]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Figure.\n\n![One](almetia-media:${MEDIA_1})`;
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Concurrent migration doc",
            author: null,
            canonicalUrl: "https://example.com/concurrent-migrate",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000992",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-concurrent-migrate",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO },
      );

      const gate: {
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { entered: null, release: null };
      const enteredPromise = new Promise<void>((resolve) => {
        gate.entered = resolve;
      });
      const releasePromise = new Promise<void>((resolve) => {
        gate.release = resolve;
      });

      const makeBackend = (
        pauseOnCacheRead: boolean,
      ): MobileMediaFileBackend => ({
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          if (pauseOnCacheRead && path === cachePath) {
            gate.entered?.();
            await releasePromise;
          }
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {},
        copyFileVerified: async (sourcePath, targetPath) => {
          const src = files.get(sourcePath);
          if (src === undefined) throw new Error("missing source");
          files.set(targetPath, new Uint8Array(src));
          return { byteSize: src.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      });

      const runA = applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        getStore: () => storeA,
        fileBackend: makeBackend(true),
        nowIso: NOW_ISO,
      });

      await enteredPromise;
      const pinB = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        getStore: () => storeB,
        fileBackend: makeBackend(false),
        nowIso: NOW_ISO,
      });
      expect(pinB.ok).toBe(true);
      if (pinB.ok) {
        expect(pinB.value.offlineReady).toBe(true);
      }
      expect(files.has(cachePath)).toBe(false);
      expect(files.has(docPath)).toBe(true);

      gate.release?.();
      const pinA = await runA;
      expect(pinA.ok).toBe(true);
      if (pinA.ok) {
        expect(pinA.value.offlineReady).toBe(true);
      }
      expect(storeB.listDocumentMedia(DOC_OLD)[0]?.local_path).toBe(docPath);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] preserves pinned Document A offline reference when Document B repairs their shared image path during A's corrupt read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r7-shared-repair-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([10, 20, 30, 40]);
      const corruptBytes = new Uint8Array([10, 20, 30, 99]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Pinned Doc A",
            author: null,
            canonicalUrl: "https://example.com/shared-a",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
          {
            id: DOC_NEW,
            spaceId: SPACE_A,
            kind: "web",
            title: "Pinned Doc B",
            author: null,
            canonicalUrl: "https://example.com/shared-b",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000981",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-shared-a",
          syncSeq: 3,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000982",
          spaceId: SPACE_A,
          documentId: DOC_NEW,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-shared-b",
          syncSeq: 4,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(docPath, new Uint8Array(corruptBytes));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: docPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: docPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      storeA.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
      storeA.pinDocumentOffline(DOC_NEW, SPACE_A, NOW_ISO);

      const gate: {
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { entered: null, release: null };
      const enteredPromise = new Promise<void>((resolve) => {
        gate.entered = resolve;
      });
      const releasePromise = new Promise<void>((resolve) => {
        gate.release = resolve;
      });

      let pausedA = false;
      const backendA: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const snapshot = files.get(path);
          if (!pausedA && path === docPath) {
            pausedA = true;
            gate.entered?.();
            await releasePromise;
          }
          return snapshot === undefined ? null : new Uint8Array(snapshot);
        },
        downloadToPath: async () => {
          throw new Error("A must not download when B already repaired path");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const backendB: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      let fetchCallsA = 0;
      const runA = ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-a",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backendA,
        fetchFn: async () => {
          fetchCallsA += 1;
          return new Response("Unavailable", { status: 503 });
        },
        nowIso: NOW_ISO,
      });

      await enteredPromise;

      const resultB = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-b",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_NEW,
        mediaSlots: projection.media,
        getStore: () => storeB,
        fileBackend: backendB,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/shared.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        nowIso: NOW_ISO,
      });
      expect(resultB.kind).toBe("ok");
      if (resultB.kind === "ok") {
        expect(resultB.failedCount).toBe(0);
      }

      gate.release?.();
      const resultA = await runA;
      expect(resultA.kind).toBe("ok");
      if (resultA.kind === "ok") {
        expect(resultA.failedCount).toBe(0);
        expect(resultA.cachedCount).toBe(1);
      }
      expect(fetchCallsA).toBe(0);
      const rowA = storeB.listDocumentMedia(DOC_OLD)[0];
      expect(rowA?.local_path).toBe(docPath);
      expect(rowA?.storage_root).toBe("document");
      expect(rowA?.evicted_at).toBeNull();
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] stale Reader retry button never clears a newly stored durable media reference under HTTP 503", () => {
    const script = `
import { mock } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import React from "react";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { sha256BytesHex } from "./src/lib/share-intent-guard";

const SPACE_ID = "10000000-0000-4000-8000-000000000010";
globalThis.__DEV__ = false;
const USER_ID = "user-reader-retry";
const DOC_ID = "20000000-0000-4000-8000-000000000011";
const MEDIA_ID = "50000000-0000-4000-8000-000000000001";
const NOW_ISO = "2026-12-14T12:00:00.000Z";

const dir = mkdtempSync(join(tmpdir(), "almetia-r7-stale-retry-"));
const dbPath = join(dir, "space.sqlite");
const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));

try {
  storeA.initSchema();
  storeB.initSchema();
  storeA.setActiveSpaceOwner(SPACE_ID, USER_ID);
  storeA.applyDelta({
    cursorXid: 1, cursorSeq: 1, hasMore: false,
    documents: [{
      id: DOC_ID, spaceId: SPACE_ID, kind: "web", title: "Reader Retry Doc",
      author: null, canonicalUrl: "https://example.com/reader-retry",
      readingStatus: "inbox", brainStatus: "evergreen", fetchStatus: "ready",
      readingProgress: 0, syncSeq: 1, syncXid: 1, updatedAt: NOW_ISO, deletedAt: null,
    }],
    snapshots: [], highlights: [], recallCards: [], notes: [],
    projects: [], projectItems: [], captureEvents: [],
    learningEnrolments: [], reviewEvents: [],
  });
  storeA.upsertDocumentSnapshot({
    id: "40000000-0000-4000-8000-000000000971",
    spaceId: SPACE_ID,
    documentId: DOC_ID,
    markdownContent: "Article body.\\n\\n![Diagram](almetia-media:" + MEDIA_ID + ")",
    extractedWith: "defuddle",
    contentHash: "snap-reader-retry",
    syncSeq: 2,
    syncXid: 1,
    capturedAt: NOW_ISO,
    deletedAt: null,
  }, { nowIso: NOW_ISO, pinDocument: true });

  const validBytes = new Uint8Array([7, 8, 9, 10]);
  const validHash = sha256BytesHex(validBytes);
  const docPath = "file:///document/almetia-media/" + SPACE_ID + "/" + validHash + ".png";
  const files = new Map();

  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response("Unavailable", { status: 503 });
  };

  const authVal = { session: { user: { id: USER_ID }, access_token: "token-1" }, userEmail: null };
  const themeVal = {
    scheme: "light",
    tokens: {
      colors: {
        background: "#fff", surface: "#fff", surfaceRaised: "#eee",
        border: "#ccc", text: "#000", textMuted: "#666", textFaint: "#999",
        accent: "#00f", onAccent: "#fff",
      },
      radii: { small: 4, medium: 8 },
    },
  };

  mock.module("expo", () => ({
    requireNativeView: () => null,
    requireOptionalNativeModule: () => null,
  }));
  const router = { push: () => {}, replace: () => {}, back: () => {} };
  mock.module("expo-router", () => ({
    Stack: { Screen: () => null },
    useFocusEffect: (cb) => {
      React.useEffect(() => cb(), [cb]);
    },
    useLocalSearchParams: () => ({ id: DOC_ID }),
    useRouter: () => router,
  }));
  mock.module("@/lib/auth/auth-context", () => ({ useMobileAuth: () => authVal }));
  mock.module("@/lib/auth/supabase", () => ({ DEFAULT_MOBILE_API_URL: "https://api.example.com" }));
  mock.module("@/lib/sync-active-space", () => ({
    confirmPendingSpaceSwitchChanges: async () => true,
    syncActiveMobileSpace: async () => ({ ok: false, reason: "cancelled" }),
  }));
  mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => storeA, getOpenMobileSpaceStore: () => storeA }));
  mock.module("@/theme/theme-context", () => ({ useMobileTheme: () => themeVal }));
  mock.module("@/components/markdown/MobileMarkdownEditor", () => ({ MobileMarkdownEditor: () => null }));
  mock.module("@/lib/mobile-media-fs", () => ({
    createExpoMediaFileBackend: () => ({
      mediaFilePath: (spaceId, hash, ext, root = "cache") =>
        "file:///" + root + "/almetia-media/" + spaceId + "/" + hash + "." + ext,
      ensureSpaceMediaDir: async () => {},
      fileExists: async (path) => files.has(path),
      getFileSize: async (path) => files.get(path)?.byteLength ?? null,
      readFileBytes: async (path) => {
        const existing = files.get(path);
        return existing === undefined ? null : new Uint8Array(existing);
      },
      downloadToPath: async () => {
        throw new Error("Should not download under HTTP 503");
      },
      deleteFileIfExists: async (path) => {
        files.delete(path);
      },
      purgeAllMedia: async () => {
        files.clear();
      },
    }),
  }));

  const { act, fireEvent, render, screen } = await import("./src/test/native");
  const { setNativeReaderTextViewForTests } = await import("./modules/almetia-reader-text/src");
  setNativeReaderTextViewForTests(null);
  const { default: MobileDocumentReaderScreen } = await import("./app/document/[id]");

  render(React.createElement(MobileDocumentReaderScreen));
  for (let i = 0; i < 6; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  }

  const retryBtn = screen.getByLabelText("Retry image download for Diagram");
  const fetchBeforeRetry = fetchCalls;

  files.set(docPath, new Uint8Array(validBytes));
  storeB.upsertDocumentMediaCache({
    documentId: DOC_ID,
    mediaId: MEDIA_ID,
    spaceId: SPACE_ID,
    localPath: docPath,
    storageRoot: "document",
    mimeType: "image/png",
    byteSize: validBytes.byteLength,
  }, { nowIso: NOW_ISO });
  storeB.pinDocumentOffline(DOC_ID, SPACE_ID, NOW_ISO);

  await act(async () => {
    fireEvent.click(retryBtn);
  });
  for (let i = 0; i < 6; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  }

  const rowAfter = storeB.listDocumentMedia(DOC_ID)[0] ?? null;
  console.log(JSON.stringify({
    localPath: rowAfter?.local_path ?? null,
    storageRoot: rowAfter?.storage_root ?? null,
    evictedAt: rowAfter?.evicted_at ?? null,
    expectedDocPath: docPath,
    fetchAfterRetry: fetchCalls - fetchBeforeRetry,
    stillShowingRetry: screen.queryByLabelText("Retry image download for Diagram") !== null,
  }));
} finally {
  storeB.close();
  storeA.close();
  rmSync(dir, { recursive: true, force: true });
}
`;
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "-e", script],
      cwd: join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(proc.stderr.toString());
    }
    const out = z
      .object({
        localPath: z.string().nullable(),
        storageRoot: z.string().nullable(),
        evictedAt: z.string().nullable(),
        expectedDocPath: z.string(),
        fetchAfterRetry: z.number(),
        stillShowingRetry: z.boolean(),
      })
      .parse(JSON.parse(proc.stdout.toString().trim()));
    expect(out.localPath).toBe(out.expectedDocPath);
    expect(out.storageRoot).toBe("document");
    expect(out.evictedAt).toBeNull();
    expect(out.fetchAfterRetry).toBe(0);
    expect(out.stillShowingRetry).toBe(false);
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] evaluates and downloads media for a newer Snapshot arriving during pin_offline before reporting offlineReady", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const bytes1 = new Uint8Array([1, 3, 5, 7]);
      const hash1 = sha256BytesHex(bytes1);
      const bytes2 = new Uint8Array([2, 4, 6, 8]);
      const hash2 = sha256BytesHex(bytes2);
      const bytes3 = new Uint8Array([9, 11, 13, 15]);
      const hash3 = sha256BytesHex(bytes3);
      const media3 = "50000000-0000-4000-8000-000000000003";
      const md1 = `Version 1.\n\n![Old](almetia-media:${MEDIA_1})`;
      const md1New = `Version 1.\n\n![Old](almetia-media:${media3})`;
      const md2 = `Version 2.\n\n![New](almetia-media:${MEDIA_2})`;
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Snap race unavailable",
            author: null,
            canonicalUrl: "https://example.com/snap-race-1",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
          {
            id: DOC_NEW,
            spaceId: SPACE_A,
            kind: "web",
            title: "Snap race downloadable",
            author: null,
            canonicalUrl: "https://example.com/snap-race-2",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      store.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000961",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md1,
          extractedWith: "defuddle",
          contentHash: "snap-race-v1-a",
          syncSeq: 3,
          syncXid: 1,
          capturedAt: "2026-12-14T10:00:00.000Z",
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      store.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000962",
          spaceId: SPACE_A,
          documentId: DOC_NEW,
          markdownContent: md1New,
          extractedWith: "defuddle",
          contentHash: "snap-race-v1-b",
          syncSeq: 4,
          syncXid: 1,
          capturedAt: "2026-12-14T10:00:00.000Z",
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      let injectedOldV2 = false;
      const backendA: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(bytes1));
          if (!injectedOldV2) {
            injectedOldV2 = true;
            store.upsertDocumentSnapshot(
              {
                id: "40000000-0000-4000-8000-000000000963",
                spaceId: SPACE_A,
                documentId: DOC_OLD,
                markdownContent: md2,
                extractedWith: "defuddle",
                contentHash: "snap-race-v2-a",
                syncSeq: 5,
                syncXid: 1,
                capturedAt: "2026-12-14T10:05:00.000Z",
                deletedAt: null,
              },
              { nowIso: NOW_ISO, pinDocument: true },
            );
          }
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const pinUnavailable = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        getStore: () => store,
        fileBackend: backendA,
        apiBaseUrl: "https://api.example.com",
        authToken: "token-1",
        fetchFn: async (_url, init) => {
          const body = z
            .object({ mediaIds: z.array(z.string()) })
            .parse(JSON.parse(String(init?.body ?? "{}")));
          if (body.mediaIds.includes(MEDIA_2)) {
            return new Response("Unavailable", { status: 503 });
          }
          return new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/1.png",
                  mimeType: "image/png",
                  byteSize: bytes1.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: hash1,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
        nowIso: NOW_ISO,
      });
      expect(pinUnavailable.ok).toBe(true);
      if (pinUnavailable.ok) {
        expect(pinUnavailable.value.pinnedDocumentIds).toContain(DOC_OLD);
        expect(pinUnavailable.value.offlineReady).toBe(false);
      }

      let injectedNewV2 = false;
      const backendB: MobileMediaFileBackend = {
        ...backendA,
        downloadToPath: async (url, targetPath) => {
          if (url.endsWith("/2.png")) {
            files.set(targetPath, new Uint8Array(bytes2));
            return;
          }
          files.set(targetPath, new Uint8Array(bytes3));
          if (!injectedNewV2) {
            injectedNewV2 = true;
            store.upsertDocumentSnapshot(
              {
                id: "40000000-0000-4000-8000-000000000964",
                spaceId: SPACE_A,
                documentId: DOC_NEW,
                markdownContent: md2,
                extractedWith: "defuddle",
                contentHash: "snap-race-v2-b",
                syncSeq: 6,
                syncXid: 1,
                capturedAt: "2026-12-14T10:05:00.000Z",
                deletedAt: null,
              },
              { nowIso: NOW_ISO, pinDocument: true },
            );
          }
        },
      };

      const pinDownloaded = await applyReading({
        kind: "pin_offline",
        documentId: DOC_NEW,
        sessionUserId: USER_ID,
        getStore: () => store,
        fileBackend: backendB,
        apiBaseUrl: "https://api.example.com",
        authToken: "token-1",
        fetchFn: async (_url, init) => {
          const body = z
            .object({ mediaIds: z.array(z.string()) })
            .parse(JSON.parse(String(init?.body ?? "{}")));
          const items = [];
          if (body.mediaIds.includes(media3)) {
            items.push({
              mediaId: media3,
              url: "https://media.example.com/3.png",
              mimeType: "image/png",
              byteSize: bytes3.byteLength,
              width: 100,
              height: 100,
              contentHash: hash3,
              expiresAt: NOW_ISO,
            });
          }
          if (body.mediaIds.includes(MEDIA_2)) {
            items.push({
              mediaId: MEDIA_2,
              url: "https://media.example.com/2.png",
              mimeType: "image/png",
              byteSize: bytes2.byteLength,
              width: 100,
              height: 100,
              contentHash: hash2,
              expiresAt: NOW_ISO,
            });
          }
          return new Response(JSON.stringify({ items }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
        nowIso: NOW_ISO,
      });
      expect(injectedNewV2).toBe(true);
      expect(pinDownloaded.ok).toBe(true);
      if (pinDownloaded.ok) {
        expect(pinDownloaded.value.offlineReady).toBe(true);
      }
      const media2Row = store
        .listDocumentMedia(DOC_NEW)
        .find((row) => row.media_id === MEDIA_2);
      expect(media2Row?.storage_root).toBe("document");
      expect(media2Row?.local_path).toBe(
        `file:///document/almetia-media/${SPACE_A}/${hash2}.png`,
      );
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] preserves and restores pinned Document A durable media when B replaces shared file on disk before B commits SQLite and A gets HTTP 503", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r8-disk-before-sql-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([11, 22, 33, 44]);
      const corruptBytes = new Uint8Array([11, 22, 33, 99]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Pinned Doc A R8",
            author: null,
            canonicalUrl: "https://example.com/r8-shared-a",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
          {
            id: DOC_NEW,
            spaceId: SPACE_A,
            kind: "web",
            title: "Pinned Doc B R8",
            author: null,
            canonicalUrl: "https://example.com/r8-shared-b",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000951",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r8-shared-a",
          syncSeq: 3,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000952",
          spaceId: SPACE_A,
          documentId: DOC_NEW,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r8-shared-b",
          syncSeq: 4,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(docPath, new Uint8Array(corruptBytes));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: docPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: docPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      storeA.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
      storeA.pinDocumentOffline(DOC_NEW, SPACE_A, NOW_ISO);

      const gateA: {
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { entered: null, release: null };
      const enteredA = new Promise<void>((resolve) => {
        gateA.entered = resolve;
      });
      const releaseA = new Promise<void>((resolve) => {
        gateA.release = resolve;
      });
      const gateB: {
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { entered: null, release: null };
      const enteredB = new Promise<void>((resolve) => {
        gateB.entered = resolve;
      });
      const releaseB = new Promise<void>((resolve) => {
        gateB.release = resolve;
      });

      let pausedA = false;
      const backendA: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const snapshot = files.get(path);
          if (!pausedA && path === docPath) {
            pausedA = true;
            gateA.entered?.();
            await releaseA;
          }
          return snapshot === undefined ? null : new Uint8Array(snapshot);
        },
        downloadToPath: async () => {
          throw new Error("Should not download under HTTP 503");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const backendB: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
          gateB.entered?.();
          await releaseB;
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      const runA = ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-a",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backendA,
        fetchFn: async () => new Response("Unavailable", { status: 503 }),
        nowIso: NOW_ISO,
      });

      await enteredA;

      const runB = ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-b",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_NEW,
        mediaSlots: projection.media,
        getStore: () => storeB,
        fileBackend: backendB,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/r8.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        nowIso: NOW_ISO,
      });

      await enteredB;
      gateA.release?.();
      const resultA = await runA;
      gateB.release?.();
      const resultB = await runB;

      expect(resultB.kind).toBe("ok");
      expect(resultA.kind).toBe("ok");
      if (resultA.kind === "ok") {
        expect(resultA.failedCount).toBe(0);
        expect(resultA.cachedCount).toBe(1);
      }
      const rowA = storeB.listDocumentMedia(DOC_OLD)[0];
      expect(rowA?.local_path).toBe(docPath);
      expect(rowA?.storage_root).toBe("document");
      expect(rowA?.evicted_at).toBeNull();

      files.set(docPath, new Uint8Array(corruptBytes));
      let replacedDuringFetch = false;
      const resultLateRepair = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-a",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: {
          ...backendA,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
        },
        fetchFn: async () => {
          if (!replacedDuringFetch) {
            replacedDuringFetch = true;
            files.set(docPath, new Uint8Array(validBytes));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_NEW,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: docPath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
              },
              { nowIso: NOW_ISO },
            );
          }
          return new Response("Unavailable", { status: 503 });
        },
        nowIso: NOW_ISO,
      });
      expect(resultLateRepair.kind).toBe("ok");
      if (resultLateRepair.kind === "ok") {
        expect(resultLateRepair.failedCount).toBe(0);
        expect(resultLateRepair.cachedCount).toBe(1);
      }
      const rowAAfterLate = storeB.listDocumentMedia(DOC_OLD)[0];
      expect(rowAAfterLate?.local_path).toBe(docPath);
      expect(rowAAfterLate?.storage_root).toBe("document");
      expect(rowAAfterLate?.evicted_at).toBeNull();
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] returns offlineReady false when another connection clears an earlier image row while pin_offline verifies a later image", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r8-pin-postverify-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const bytes1 = new Uint8Array([1, 2, 3, 4]);
      const hash1 = sha256BytesHex(bytes1);
      const bytes2 = new Uint8Array([5, 6, 7, 8]);
      const hash2 = sha256BytesHex(bytes2);
      const md = `Two pics.\n\n![One](almetia-media:${MEDIA_1})\n\n![Two](almetia-media:${MEDIA_2})`;
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Two image pin verify",
            author: null,
            canonicalUrl: "https://example.com/r8-two-img",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000941",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r8-two-img",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const docPath1 = `file:///document/almetia-media/${SPACE_A}/${hash1}.png`;
      const docPath2 = `file:///document/almetia-media/${SPACE_A}/${hash2}.png`;
      files.set(docPath1, new Uint8Array(bytes1));
      files.set(docPath2, new Uint8Array(bytes2));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: docPath1,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: bytes1.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_2,
          spaceId: SPACE_A,
          localPath: docPath2,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: bytes2.byteLength,
        },
        { nowIso: NOW_ISO },
      );

      const backendB: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download under HTTP 503");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      let injectedLoss = false;
      const backendA: MobileMediaFileBackend = {
        ...backendB,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          if (!injectedLoss && path === docPath2) {
            injectedLoss = true;
            files.delete(docPath1);
            await ensureDocumentMediaCached({
              apiBaseUrl: "https://api.example.com",
              authToken: "token-b",
              sessionUserId: USER_ID,
              spaceId: SPACE_A,
              documentId: DOC_OLD,
              mediaSlots: projection.media,
              getStore: () => storeB,
              fileBackend: backendB,
              fetchFn: async () => new Response("Unavailable", { status: 503 }),
              nowIso: NOW_ISO,
            });
          }
          return existing === undefined ? null : new Uint8Array(existing);
        },
      };

      const pinResult = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        getStore: () => storeA,
        fileBackend: backendA,
        nowIso: NOW_ISO,
      });

      expect(injectedLoss).toBe(true);
      const row1 = storeB
        .listDocumentMedia(DOC_OLD)
        .find((row) => row.media_id === MEDIA_1);
      expect(row1?.local_path).toBeNull();
      expect(pinResult.ok).toBe(true);
      if (pinResult.ok) {
        expect(pinResult.value.offlineReady).toBe(false);
      }
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] recovers shared durable media across network rejection, broken JSON, and offline retry when sibling Document repaired the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r9-network-recover-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([21, 22, 23, 24]);
      const corruptBytes = new Uint8Array([21, 22, 23, 99]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Pinned A R9",
            author: null,
            canonicalUrl: "https://example.com/r9-net-a",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
          {
            id: DOC_NEW,
            spaceId: SPACE_A,
            kind: "web",
            title: "Pinned B R9",
            author: null,
            canonicalUrl: "https://example.com/r9-net-b",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000931",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r9-net-a",
          syncSeq: 3,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000932",
          spaceId: SPACE_A,
          documentId: DOC_NEW,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r9-net-b",
          syncSeq: 4,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      storeA.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
      storeA.pinDocumentOffline(DOC_NEW, SPACE_A, NOW_ISO);

      const files = new Map<string, Uint8Array>();
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };
      const projection = projectMarkdownToReaderText(md);
      const repairB = () => {
        files.set(docPath, new Uint8Array(validBytes));
        storeB.upsertDocumentMediaCache(
          {
            documentId: DOC_NEW,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: docPath,
            storageRoot: "document",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
          },
          { nowIso: NOW_ISO },
        );
      };

      const seedCorrupt = () => {
        files.set(docPath, new Uint8Array(corruptBytes));
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: docPath,
            storageRoot: "document",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
          },
          { nowIso: NOW_ISO },
        );
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_NEW,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: docPath,
            storageRoot: "document",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
          },
          { nowIso: NOW_ISO },
        );
      };

      seedCorrupt();
      const networkErrResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-a",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backend,
        fetchFn: async () => {
          repairB();
          throw new TypeError("Network request failed");
        },
        nowIso: NOW_ISO,
      });
      expect(networkErrResult.kind).toBe("ok");
      if (networkErrResult.kind === "ok") {
        expect(networkErrResult.failedCount).toBe(0);
        expect(networkErrResult.cachedCount).toBe(1);
      }
      expect(storeB.listDocumentMedia(DOC_OLD)[0]?.local_path).toBe(docPath);

      seedCorrupt();
      const brokenJsonResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-a",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backend,
        fetchFn: async () => {
          repairB();
          return new Response("{broken", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
        nowIso: NOW_ISO,
      });
      expect(brokenJsonResult.kind).toBe("ok");
      if (brokenJsonResult.kind === "ok") {
        expect(brokenJsonResult.failedCount).toBe(0);
        expect(brokenJsonResult.cachedCount).toBe(1);
      }
      expect(storeB.listDocumentMedia(DOC_OLD)[0]?.local_path).toBe(docPath);

      storeA.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
      const offlineRetryResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });
      expect(offlineRetryResult.kind).toBe("ok");
      if (offlineRetryResult.kind === "ok") {
        expect(offlineRetryResult.failedCount).toBe(0);
        expect(offlineRetryResult.cachedCount).toBe(1);
      }
      expect(
        buildNativeReaderMediaProps(
          projection.media,
          storeA.listDocumentMedia(DOC_OLD),
        )[0]?.state,
      ).toBe("cached");
      expect(
        buildNativeReaderMediaProps(
          projection.media,
          storeB.listDocumentMedia(DOC_NEW),
        )[0]?.state,
      ).toBe("cached");
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] returns offlineReady false when image two is cleared while pin_offline re-verifies an updated image one row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r9-pin-quiesce-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const bytes1 = new Uint8Array([31, 32, 33, 34]);
      const hash1 = sha256BytesHex(bytes1);
      const bytes2 = new Uint8Array([41, 42, 43, 44]);
      const hash2 = sha256BytesHex(bytes2);
      const md = `Two pics.\n\n![One](almetia-media:${MEDIA_1})\n\n![Two](almetia-media:${MEDIA_2})`;
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Two stage pin verify",
            author: null,
            canonicalUrl: "https://example.com/r9-two-stage",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000921",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r9-two-stage",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const docPath1 = `file:///document/almetia-media/${SPACE_A}/${hash1}.png`;
      const docPath2 = `file:///document/almetia-media/${SPACE_A}/${hash2}.png`;
      files.set(docPath1, new Uint8Array(bytes1));
      files.set(docPath2, new Uint8Array(bytes2));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: docPath1,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: bytes1.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_2,
          spaceId: SPACE_A,
          localPath: docPath2,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: bytes2.byteLength,
        },
        { nowIso: NOW_ISO },
      );

      const backendB: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download under HTTP 503");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      let readCalls1 = 0;
      let readCalls2 = 0;
      let bumpedImage1 = false;
      let removedImage2 = false;
      const backendA: MobileMediaFileBackend = {
        ...backendB,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          if (path === docPath2) {
            readCalls2 += 1;
            if (readCalls2 === 1 && !bumpedImage1) {
              bumpedImage1 = true;
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_OLD,
                  mediaId: MEDIA_1,
                  spaceId: SPACE_A,
                  localPath: docPath1,
                  storageRoot: "document",
                  mimeType: "image/png",
                  byteSize: bytes1.byteLength,
                },
                { nowIso: NOW_ISO },
              );
            }
          }
          if (path === docPath1) {
            readCalls1 += 1;
            if (readCalls1 === 2 && !removedImage2) {
              removedImage2 = true;
              files.delete(docPath2);
              await ensureDocumentMediaCached({
                apiBaseUrl: "https://api.example.com",
                authToken: "token-b",
                sessionUserId: USER_ID,
                spaceId: SPACE_A,
                documentId: DOC_OLD,
                mediaSlots: projection.media,
                getStore: () => storeB,
                fileBackend: backendB,
                fetchFn: async () =>
                  new Response("Unavailable", { status: 503 }),
                nowIso: NOW_ISO,
              });
            }
          }
          return existing === undefined ? null : new Uint8Array(existing);
        },
      };

      const pinResult = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        getStore: () => storeA,
        fileBackend: backendA,
        nowIso: NOW_ISO,
      });

      expect(bumpedImage1).toBe(true);
      expect(removedImage2).toBe(true);
      const row2 = storeB
        .listDocumentMedia(DOC_OLD)
        .find((row) => row.media_id === MEDIA_2);
      expect(row2?.local_path).toBeNull();
      expect(pinResult.ok).toBe(true);
      if (pinResult.ok) {
        expect(pinResult.value.offlineReady).toBe(false);
      }
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] deletes unreferenced cache file when durable promotion copy fails with ENOSPC after pin during download", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([51, 52, 53, 54]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Body.\n\n![Pic](almetia-media:${MEDIA_1})`;
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "ENOSPC promotion cleanup",
            author: null,
            canonicalUrl: "https://example.com/r9-enospc",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      store.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-000000000911",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r9-enospc",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
          store.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
        },
        copyFileVerified: async () => {
          throw new Error("ENOSPC: no space left on device");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-1",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/enospc.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        nowIso: NOW_ISO,
      });

      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.cachedCount).toBe(0);
        expect(result.failedCount).toBe(1);
      }
      expect(files.has(cachePath)).toBe(false);
      expect(store.listDocumentMedia(DOC_OLD)).toEqual([]);
      expect(store.listPendingMediaDeletes()).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] skips a corrupt durable sibling row and adopts another valid cache sibling offline", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const docC = "10000000-0000-4000-8000-000000000951";
      const validBytes = new Uint8Array([17, 29, 43, 61, 79, 97]);
      const validHash = sha256BytesHex(validBytes);
      const corruptBytes = new Uint8Array([99, 99, 99, 99, 99, 99]);
      const md = `Shared image.\n\n![Map](almetia-media:${MEDIA_1})`;

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW, docC].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r10-f5-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW, docC].entries()) {
        store.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-00000000095${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r10-f5-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const validCachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const corruptDurablePath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(validCachePath, new Uint8Array(validBytes));
      files.set(corruptDurablePath, new Uint8Array(corruptBytes));

      store.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: validCachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      store.upsertDocumentMediaCache(
        {
          documentId: docC,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: corruptDurablePath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download offline");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.cachedCount).toBe(1);
        expect(result.failedCount).toBe(0);
      }
      const rowA = store.listDocumentMedia(DOC_OLD)[0];
      expect(rowA?.local_path).toBe(validCachePath);
      expect(rowA?.storage_root).toBe("cache");
      expect(rowA?.evicted_at).toBeNull();

      files.set(corruptDurablePath, new Uint8Array(validBytes));
      store.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
      const preferDurableResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });
      expect(preferDurableResult.kind).toBe("ok");
      const rowADurable = store.listDocumentMedia(DOC_OLD)[0];
      expect(rowADurable?.local_path).toBe(corruptDurablePath);
      expect(rowADurable?.storage_root).toBe("document");
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] promotes a verified cache sibling into durable storage when pinning offline or when network fails", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([31, 41, 59, 26, 53, 58]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared image.\n\n![Map](almetia-media:${MEDIA_1})`;

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r10-f4-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW].entries()) {
        store.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-00000000096${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r10-f4-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));

      store.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      let failCopy = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, targetPath, opts) => {
          if (failCopy) {
            throw new Error("ENOSPC: no space left on device");
          }
          const bytes = files.get(sourcePath);
          if (bytes === undefined) {
            throw new Error("ENOENT");
          }
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(targetPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const pinResult = await applyReading({
        kind: "pin_offline",
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        getStore: () => store,
        fileBackend: backend,
        apiBaseUrl: "https://api.example.com",
        authToken: "token-1",
        fetchFn: async () => {
          throw new TypeError("network failed");
        },
        nowIso: NOW_ISO,
      });

      expect(pinResult.ok).toBe(true);
      if (pinResult.ok) {
        expect(pinResult.value.offlineReady).toBe(true);
      }
      const rowAfterPin = store.listDocumentMedia(DOC_OLD)[0];
      expect(rowAfterPin?.local_path).toBe(docPath);
      expect(rowAfterPin?.storage_root).toBe("document");
      expect(files.has(docPath)).toBe(true);

      store.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
      files.delete(docPath);
      const projection = projectMarkdownToReaderText(md);
      const offlineRetry = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(offlineRetry.kind).toBe("ok");
      if (offlineRetry.kind === "ok") {
        expect(offlineRetry.cachedCount).toBe(1);
        expect(offlineRetry.failedCount).toBe(0);
      }
      const rowAfterOffline = store.listDocumentMedia(DOC_OLD)[0];
      expect(rowAfterOffline?.local_path).toBe(docPath);
      expect(rowAfterOffline?.storage_root).toBe("document");
      expect(files.has(docPath)).toBe(true);

      store.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
      files.delete(docPath);
      failCopy = true;
      const diskFullRetry = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });
      expect(diskFullRetry.kind).toBe("auth_required");
      expect(store.listDocumentMedia(DOC_OLD)[0]?.local_path).toBeNull();
      expect(files.has(docPath)).toBe(false);
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] never stores a vanished sibling cache path when another connection migrates or clears it during session check or right before commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r10-vanish-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([42, 43, 44, 45, 46, 47]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r10-f1-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW].entries()) {
        storeA.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-00000000097${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r10-f1-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download offline");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, targetPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(targetPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);

      files.set(cachePath, new Uint8Array(validBytes));
      storeB.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      let migratedDuringSessionCheck = false;
      const migratedResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backend,
        getCurrentSessionUserId: async () => {
          if (!migratedDuringSessionCheck) {
            migratedDuringSessionCheck = true;
            const migrated = await migratePinnedDocumentMedia({
              documentId: DOC_NEW,
              sessionUserId: USER_ID,
              spaceId: SPACE_A,
              getStore: () => storeB,
              fileBackend: backend,
              nowIso: NOW_ISO,
            });
            expect(migrated.kind).toBe("ok");
          }
          return USER_ID;
        },
        nowIso: NOW_ISO,
      });

      expect(migratedDuringSessionCheck).toBe(true);
      expect(files.has(cachePath)).toBe(false);
      expect(files.has(docPath)).toBe(true);
      expect(migratedResult.kind).toBe("ok");
      const rowAfterMigrate = storeA.listDocumentMedia(DOC_OLD)[0];
      expect(rowAfterMigrate?.local_path).toBe(docPath);
      expect(rowAfterMigrate?.storage_root).toBe("document");

      storeA.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
      storeB.markDocumentMediaMissingOnDisk(DOC_NEW, [MEDIA_1], NOW_ISO);
      await drainPendingMediaDeletes(storeB, backend);
      files.clear();
      files.set(cachePath, new Uint8Array(validBytes));
      storeB.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      let clearedDuringSessionCheck = false;
      const clearedResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backend,
        getCurrentSessionUserId: async () => {
          if (!clearedDuringSessionCheck) {
            clearedDuringSessionCheck = true;
            storeB.markDocumentMediaMissingOnDisk(DOC_NEW, [MEDIA_1], NOW_ISO);
            await backend.deleteFileIfExists(cachePath);
          }
          return USER_ID;
        },
        nowIso: NOW_ISO,
      });

      expect(clearedDuringSessionCheck).toBe(true);
      expect(files.has(cachePath)).toBe(false);
      expect(clearedResult.kind).toBe("auth_required");
      expect(storeA.listDocumentMedia(DOC_OLD)[0]?.local_path).toBeNull();

      files.set(cachePath, new Uint8Array(validBytes));
      storeB.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      let deletedDuringCommit = false;
      const storeWithCommitRace: LocalSpaceStore = {
        ...storeA,
        upsertDocumentMediaCache(media, opts) {
          if (!deletedDuringCommit && media.documentId === DOC_OLD) {
            deletedDuringCommit = true;
            files.delete(cachePath);
          }
          return storeA.upsertDocumentMediaCache(media, opts);
        },
      };
      const commitRaceResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeWithCommitRace,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(deletedDuringCommit).toBe(true);
      expect(commitRaceResult.kind).toBe("auth_required");
      expect(storeA.listDocumentMedia(DOC_OLD)[0]?.local_path).toBeNull();
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] returns cancelled without writing SQLite when aborted or sync-invalidated during session check, file read, or durable copy", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([51, 52, 53, 54, 55, 56]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r10-f2-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW].entries()) {
        store.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-00000000098${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r10-f2-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      store.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      let onReadFile: (() => void) | null = null;
      let onCopyFile: (() => void) | null = null;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          onReadFile?.();
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, targetPath, opts) => {
          onCopyFile?.();
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(targetPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);

      const abortDuringSession = new AbortController();
      const abortSessionResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        signal: abortDuringSession.signal,
        getCurrentSessionUserId: async () => {
          abortDuringSession.abort();
          return USER_ID;
        },
        nowIso: NOW_ISO,
      });
      expect(abortSessionResult.kind).toBe("cancelled");
      expect(store.listDocumentMedia(DOC_OLD)).toEqual([]);

      const invalidateSessionResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        getCurrentSessionUserId: async () => {
          invalidateMobileSyncForAuth();
          return USER_ID;
        },
        nowIso: NOW_ISO,
      });
      expect(invalidateSessionResult.kind).toBe("cancelled");
      expect(store.listDocumentMedia(DOC_OLD)).toEqual([]);

      const abortDuringRead = new AbortController();
      onReadFile = () => {
        abortDuringRead.abort();
      };
      const abortReadResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        signal: abortDuringRead.signal,
        nowIso: NOW_ISO,
      });
      onReadFile = null;
      expect(abortReadResult.kind).toBe("cancelled");
      expect(store.listDocumentMedia(DOC_OLD)).toEqual([]);

      store.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
      const abortDuringCopy = new AbortController();
      onCopyFile = () => {
        abortDuringCopy.abort();
      };
      const abortCopyResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        signal: abortDuringCopy.signal,
        nowIso: NOW_ISO,
      });
      onCopyFile = null;
      expect(abortCopyResult.kind).toBe("cancelled");
      expect(store.listDocumentMedia(DOC_OLD)).toEqual([]);
      expect(files.has(docPath)).toBe(false);

      store.markDocumentMediaMissingOnDisk(DOC_NEW, [MEDIA_1], NOW_ISO);
      files.delete(cachePath);
      let fetchCalls = 0;
      const abortOnlineCheckValid = new AbortController();
      const abortOnlineResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-1",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        signal: abortOnlineCheckValid.signal,
        getCurrentSessionUserId: async () => {
          abortOnlineCheckValid.abort();
          return USER_ID;
        },
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response("ok", { status: 200 });
        },
        nowIso: NOW_ISO,
      });
      expect(abortOnlineResult.kind).toBe("cancelled");
      expect(fetchCalls).toBe(0);
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] promotes media to durable storage when a second connection pins the Document right before a cache write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r11-pin-before-write-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([61, 62, 63, 64, 65, 66]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r11-pin-race-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW].entries()) {
        storeA.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-00000000099${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r11-pin-race-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      storeB.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, targetPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(targetPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);

      let pinnedBeforeSiblingCacheWrite = false;
      const storeRacingSibling: LocalSpaceStore = {
        ...storeA,
        upsertDocumentMediaCache(media, opts) {
          if (
            !pinnedBeforeSiblingCacheWrite &&
            media.documentId === DOC_OLD &&
            media.storageRoot !== "document"
          ) {
            pinnedBeforeSiblingCacheWrite = true;
            storeB.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
          }
          return storeA.upsertDocumentMediaCache(media, opts);
        },
      };

      const offlineResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeRacingSibling,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(pinnedBeforeSiblingCacheWrite).toBe(true);
      expect(offlineResult.kind).toBe("ok");
      if (offlineResult.kind === "ok") {
        expect(offlineResult.cachedCount).toBe(1);
        expect(offlineResult.failedCount).toBe(0);
      }
      const rowAfterOffline = storeA.listDocumentMedia(DOC_OLD)[0];
      expect(rowAfterOffline?.local_path).toBe(docPath);
      expect(rowAfterOffline?.storage_root).toBe("document");
      expect(files.has(docPath)).toBe(true);

      storeA.unpinDocumentOffline(DOC_OLD, NOW_ISO);
      storeA.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
      storeB.markDocumentMediaMissingOnDisk(DOC_NEW, [MEDIA_1], NOW_ISO);
      files.clear();

      let pinnedBeforeDownloadCacheWrite = false;
      const storeRacingDownload: LocalSpaceStore = {
        ...storeA,
        upsertDocumentMediaCache(media, opts) {
          if (
            !pinnedBeforeDownloadCacheWrite &&
            media.documentId === DOC_OLD &&
            media.storageRoot !== "document"
          ) {
            pinnedBeforeDownloadCacheWrite = true;
            storeB.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
          }
          return storeA.upsertDocumentMediaCache(media, opts);
        },
      };

      const onlineResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-1",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeRacingDownload,
        fileBackend: backend,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/pin-race.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        nowIso: NOW_ISO,
      });

      expect(pinnedBeforeDownloadCacheWrite).toBe(true);
      expect(onlineResult.kind).toBe("ok");
      if (onlineResult.kind === "ok") {
        expect(onlineResult.downloadedCount).toBe(1);
        expect(onlineResult.cachedCount).toBe(1);
        expect(onlineResult.failedCount).toBe(0);
      }
      const rowAfterOnline = storeA.listDocumentMedia(DOC_OLD)[0];
      expect(rowAfterOnline?.local_path).toBe(docPath);
      expect(rowAfterOnline?.storage_root).toBe("document");
      expect(files.has(docPath)).toBe(true);
      expect(files.has(cachePath)).toBe(false);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] deletes unreferenced durable copies when SQLite commit throws or fails across recovery, download promotion, and migration without deleting live shared files", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const docC = "10000000-0000-4000-8000-000000000995";
      const validBytes = new Uint8Array([71, 72, 73, 74, 75, 76]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW, docC].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r11-orphan-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW, docC].entries()) {
        store.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-0000000009a${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r11-orphan-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      let pinOnDownload = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
          if (pinOnDownload) {
            store.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
          }
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, targetPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(targetPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);

      files.set(cachePath, new Uint8Array(validBytes));
      store.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      store.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);

      const throwingUpsertStore: LocalSpaceStore = {
        ...store,
        upsertDocumentMediaCache(media, opts) {
          if (
            media.documentId === DOC_OLD &&
            media.storageRoot === "document"
          ) {
            throw new Error("SQLITE_BUSY");
          }
          return store.upsertDocumentMediaCache(media, opts);
        },
      };

      const recoveryResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => throwingUpsertStore,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });
      expect(recoveryResult.kind).toBe("auth_required");
      expect(files.has(docPath)).toBe(false);

      files.set(docPath, new Uint8Array(validBytes));
      store.upsertDocumentMediaCache(
        {
          documentId: docC,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: docPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => throwingUpsertStore,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });
      expect(files.has(docPath)).toBe(true);

      store.markDocumentMediaMissingOnDisk(docC, [MEDIA_1], NOW_ISO);
      store.markDocumentMediaMissingOnDisk(DOC_NEW, [MEDIA_1], NOW_ISO);
      store.acknowledgeMediaDeletes([cachePath, docPath]);
      store.unpinDocumentOffline(DOC_OLD, NOW_ISO);
      files.clear();
      pinOnDownload = true;

      const downloadResult = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-1",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => throwingUpsertStore,
        fileBackend: backend,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/orphan.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        nowIso: NOW_ISO,
      });
      pinOnDownload = false;
      expect(downloadResult.kind).toBe("ok");
      if (downloadResult.kind === "ok") {
        expect(downloadResult.failedCount).toBe(1);
      }
      expect(files.has(cachePath)).toBe(false);
      expect(files.has(docPath)).toBe(false);

      store.unpinDocumentOffline(DOC_OLD, NOW_ISO);
      files.set(cachePath, new Uint8Array(validBytes));
      store.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      const failingMigrateStore: LocalSpaceStore = {
        ...store,
        updateDocumentMediaPath() {
          return false;
        },
      };
      const migrateResult = await migratePinnedDocumentMedia({
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => failingMigrateStore,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });
      expect(migrateResult.kind).toBe("storage_error");
      expect(files.has(docPath)).toBe(false);
      expect(files.has(cachePath)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] verifies the actual stored media path after commit when another connection inserted a missing durable row before a rejected cache write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r11-f1-missing-durable-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([81, 82, 83, 84, 85, 86]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r11-f1-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW].entries()) {
        storeA.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-0000000009b${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r11-f1-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const missingDocPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      storeB.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download offline");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);

      let injectedMissingDurable = false;
      const storeWithMissingDurableRace: LocalSpaceStore = {
        ...storeA,
        upsertDocumentMediaCache(media, opts) {
          if (
            !injectedMissingDurable &&
            media.documentId === DOC_OLD &&
            media.storageRoot !== "document"
          ) {
            injectedMissingDurable = true;
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: missingDocPath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
              },
              { nowIso: NOW_ISO, pinDocument: true },
            );
            files.delete(missingDocPath);
          }
          return storeA.upsertDocumentMediaCache(media, opts);
        },
      };

      const recovered = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeWithMissingDurableRace,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(injectedMissingDurable).toBe(true);
      expect(recovered.kind).toBe("ok");
      const rowAfterRecover = storeA.listDocumentMedia(DOC_OLD)[0];
      expect(rowAfterRecover?.local_path).toBe(cachePath);
      expect(files.has(rowAfterRecover?.local_path ?? "")).toBe(true);

      storeA.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
      let injectedBothMissing = false;
      const storeWithNoFallbackRace: LocalSpaceStore = {
        ...storeA,
        upsertDocumentMediaCache(media, opts) {
          if (
            !injectedBothMissing &&
            media.documentId === DOC_OLD &&
            media.storageRoot !== "document"
          ) {
            injectedBothMissing = true;
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: missingDocPath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
              },
              { nowIso: NOW_ISO, pinDocument: true },
            );
            files.delete(missingDocPath);
            files.delete(cachePath);
          }
          return storeA.upsertDocumentMediaCache(media, opts);
        },
      };

      const noFallback = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeWithNoFallbackRace,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(injectedBothMissing).toBe(true);
      expect(noFallback.kind).toBe("auth_required");
      expect(storeA.listDocumentMedia(DOC_OLD)[0]?.local_path).toBeNull();
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] refreshes Space candidates when a sibling migrates to durable storage during the initial candidate read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r11-f2-read-migrate-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([91, 92, 93, 94, 95, 96]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r11-f2-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW].entries()) {
        storeA.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-0000000009c${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r11-f2-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      storeB.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const baseBackend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download offline");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, targetPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(targetPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      let migratedDuringRead = false;
      const racingBackendA: MobileMediaFileBackend = {
        ...baseBackend,
        readFileBytes: async (path) => {
          if (!migratedDuringRead && path === cachePath) {
            migratedDuringRead = true;
            const migrated = await migratePinnedDocumentMedia({
              documentId: DOC_NEW,
              sessionUserId: USER_ID,
              spaceId: SPACE_A,
              getStore: () => storeB,
              fileBackend: baseBackend,
              nowIso: NOW_ISO,
            });
            expect(migrated.kind).toBe("ok");
          }
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
      };

      const projection = projectMarkdownToReaderText(md);
      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: racingBackendA,
        nowIso: NOW_ISO,
      });

      expect(migratedDuringRead).toBe(true);
      expect(files.has(cachePath)).toBe(false);
      expect(files.has(docPath)).toBe(true);
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.cachedCount).toBe(1);
      }
      const rowA = storeA.listDocumentMedia(DOC_OLD)[0];
      expect(rowA?.local_path).toBe(docPath);
      expect(rowA?.storage_root).toBe("document");
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] deletes unreferenced durable copy when two concurrent recoveries fail with SQLITE_BUSY and preserves it when one succeeds", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const docC = "10000000-0000-4000-8000-0000000009d1";
      const validBytes = new Uint8Array([101, 102, 103, 104, 105, 106]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW, docC].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r11-f3-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW, docC].entries()) {
        store.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-0000000009d${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r11-f3-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      store.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      store.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
      store.pinDocumentOffline(docC, SPACE_A, NOW_ISO);

      let releaseBarrier: (() => void) | null = null;
      let arrivedCopies = 0;
      const barrier = () => {
        arrivedCopies = 0;
        let done = () => {};
        const gate = new Promise<void>((resolve) => {
          done = resolve;
        });
        releaseBarrier = done;
        return gate;
      };
      let currentGate = barrier();

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download offline");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, targetPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(targetPath, new Uint8Array(bytes));
          arrivedCopies += 1;
          if (arrivedCopies >= 2) {
            releaseBarrier?.();
          }
          await currentGate;
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      const failBothStore: LocalSpaceStore = {
        ...store,
        upsertDocumentMediaCache(media, opts) {
          if (media.storageRoot === "document") {
            throw new Error("SQLITE_BUSY");
          }
          return store.upsertDocumentMediaCache(media, opts);
        },
      };

      const [res1, res2] = await Promise.all([
        ensureDocumentMediaCached({
          apiBaseUrl: "https://api.example.com",
          authToken: "",
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          mediaSlots: projection.media,
          getStore: () => failBothStore,
          fileBackend: backend,
          nowIso: NOW_ISO,
        }),
        ensureDocumentMediaCached({
          apiBaseUrl: "https://api.example.com",
          authToken: "",
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          documentId: docC,
          mediaSlots: projection.media,
          getStore: () => failBothStore,
          fileBackend: backend,
          nowIso: NOW_ISO,
        }),
      ]);

      expect(res1.kind).toBe("auth_required");
      expect(res2.kind).toBe("auth_required");
      expect(store.hasLiveMediaPathReference(docPath)).toBe(false);
      expect(files.has(docPath)).toBe(false);

      currentGate = barrier();
      const failOnlyFirstStore: LocalSpaceStore = {
        ...store,
        upsertDocumentMediaCache(media, opts) {
          if (
            media.documentId === DOC_OLD &&
            media.storageRoot === "document"
          ) {
            throw new Error("SQLITE_BUSY");
          }
          return store.upsertDocumentMediaCache(media, opts);
        },
      };
      const [failOne, passTwo] = await Promise.all([
        ensureDocumentMediaCached({
          apiBaseUrl: "https://api.example.com",
          authToken: "",
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          mediaSlots: projection.media,
          getStore: () => failOnlyFirstStore,
          fileBackend: backend,
          nowIso: NOW_ISO,
        }),
        ensureDocumentMediaCached({
          apiBaseUrl: "https://api.example.com",
          authToken: "",
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          documentId: docC,
          mediaSlots: projection.media,
          getStore: () => failOnlyFirstStore,
          fileBackend: backend,
          nowIso: NOW_ISO,
        }),
      ]);
      expect(failOne.kind).toBe("auth_required");
      expect(passTwo.kind).toBe("ok");
      expect(store.hasLiveMediaPathReference(docPath)).toBe(true);
      expect(files.has(docPath)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] performs zero SQLite writes after abort during post-commit file verification in direct adoption and durable promotion", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([111, 112, 113, 114, 115, 116]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r11-f4-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW].entries()) {
        store.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-0000000009e${index}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r11-f4-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      store.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const readTotalChanges = (): number => {
        const row = driver.all("select total_changes() as c")[0];
        return z.object({ c: z.number() }).parse(row).c;
      };

      const runCase = async (pinned: boolean): Promise<void> => {
        let committed = false;
        let abortedAtPostVerify = false;
        let changesAtAbort = -1;
        const controller = new AbortController();
        const watchedStore: LocalSpaceStore = {
          ...store,
          upsertDocumentMediaCache(media, opts) {
            const report = store.upsertDocumentMediaCache(media, opts);
            if (media.documentId === DOC_OLD) {
              committed = true;
            }
            return report;
          },
        };
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => {
            if (committed && !abortedAtPostVerify) {
              abortedAtPostVerify = true;
              files.delete(path);
              controller.abort();
              changesAtAbort = readTotalChanges();
              return false;
            }
            return files.has(path);
          },
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {
            throw new Error("Should not download offline");
          },
          atomicCopyStaging: true,
          copyFileVerified: async (sourcePath, targetPath, opts) => {
            const bytes = files.get(sourcePath);
            if (bytes === undefined) throw new Error("ENOENT");
            if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
              throw new Error("Hash mismatch");
            }
            files.set(targetPath, new Uint8Array(bytes));
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        if (pinned) {
          store.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
        }
        const projection = projectMarkdownToReaderText(md);
        const result = await ensureDocumentMediaCached({
          apiBaseUrl: "https://api.example.com",
          authToken: "",
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          mediaSlots: projection.media,
          getStore: () => watchedStore,
          fileBackend: backend,
          signal: controller.signal,
          nowIso: NOW_ISO,
        });
        expect(abortedAtPostVerify).toBe(true);
        expect(result.kind).toBe("cancelled");
        expect(readTotalChanges()).toBe(changesAtAbort);
      };

      await runCase(false);
      files.set(cachePath, new Uint8Array(validBytes));
      files.delete(docPath);
      store.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
      await runCase(true);
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] migration preserves a newer durable repair committed during the final file check instead of clearing the new revision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r12-f1-migrate-repair-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([121, 122, 123, 124, 125, 126]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Pic.\n\n![Pic](almetia-media:${MEDIA_1})`;

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc A",
            author: null,
            canonicalUrl: "https://example.com/r12-f1",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-0000000009f1",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r12-f1",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      let injectedRepairDuringFinalCheck = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => {
          if (!injectedRepairDuringFinalCheck && path === docPath) {
            injectedRepairDuringFinalCheck = true;
            files.delete(docPath);
            files.set(docPath, new Uint8Array(validBytes));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: docPath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
              },
              { nowIso: NOW_ISO, pinDocument: true },
            );
            return false;
          }
          return files.has(path);
        },
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, targetPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(targetPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(injectedRepairDuringFinalCheck).toBe(true);
      expect(result.kind).toBe("ok");
      const rowA = storeA.listDocumentMedia(DOC_OLD)[0];
      expect(rowA?.local_path).toBe(docPath);
      expect(rowA?.storage_root).toBe("document");
      expect(rowA?.evicted_at).toBeNull();
      expect(files.has(docPath)).toBe(true);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] retries a sibling path on refresh when another connection repairs it at the same path with a higher revision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r12-f2-samepath-rev-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([131, 132, 133, 134, 135, 136]);
      const corruptBytes = new Uint8Array([1, 1, 1, 1, 1, 1]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r12-f2-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW].entries()) {
        storeA.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-0000000009f${index + 2}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r12-f2-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(docPath, new Uint8Array(corruptBytes));
      storeB.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: docPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      let repairedDuringCorruptRead = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          if (!repairedDuringCorruptRead && path === docPath) {
            repairedDuringCorruptRead = true;
            files.set(docPath, new Uint8Array(validBytes));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_NEW,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: docPath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
              },
              { nowIso: NOW_ISO, pinDocument: true },
            );
            return existing === undefined ? null : new Uint8Array(existing);
          }
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download offline");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(repairedDuringCorruptRead).toBe(true);
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.cachedCount).toBe(1);
      }
      const rowA = storeA.listDocumentMedia(DOC_OLD)[0];
      expect(rowA?.local_path).toBe(docPath);
      expect(rowA?.storage_root).toBe("document");
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] retries copying a valid cache sibling on the next pass if the durable target vanishes during final verification", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([141, 142, 143, 144, 145, 146]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Shared.\n\n![Shared](almetia-media:${MEDIA_1})`;

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_OLD, DOC_NEW].map((id, index) => ({
          id,
          spaceId: SPACE_A,
          kind: "web" as const,
          title: `Doc ${index}`,
          author: null,
          canonicalUrl: `https://example.com/r12-f3-${index}`,
          readingStatus: "inbox" as const,
          brainStatus: "evergreen" as const,
          fetchStatus: "ready" as const,
          readingProgress: 0,
          syncSeq: index + 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      for (const [index, docId] of [DOC_OLD, DOC_NEW].entries()) {
        store.upsertDocumentSnapshot(
          {
            id: `40000000-0000-4000-8000-0000000009f${index + 5}`,
            spaceId: SPACE_A,
            documentId: docId,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: `snap-r12-f3-${index}`,
            syncSeq: index + 10,
            syncXid: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );
      }

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const docPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      files.set(cachePath, new Uint8Array(validBytes));
      store.upsertDocumentMediaCache(
        {
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );
      store.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);

      let removedDurableOnce = false;
      let copyCalls = 0;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => {
          if (!removedDurableOnce && path === docPath && copyCalls === 1) {
            removedDurableOnce = true;
            files.delete(docPath);
            return false;
          }
          return files.has(path);
        },
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download offline");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, targetPath, opts) => {
          copyCalls += 1;
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(targetPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => store,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(removedDurableOnce).toBe(true);
      expect(copyCalls).toBe(2);
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.cachedCount).toBe(1);
      }
      const rowA = store.listDocumentMedia(DOC_OLD)[0];
      expect(rowA?.local_path).toBe(docPath);
      expect(rowA?.storage_root).toBe("document");
      expect(files.has(docPath)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] retries committing the verified downloaded file after clearing a stale blocking durable row from another connection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r12-f4-dl-stale-row-"));
    const dbPath = join(dir, "space.sqlite");
    const driverA = await openAutoSqlite(dbPath);
    const driverB = await openAutoSqlite(dbPath);
    const storeA = createLocalSpaceStore(driverA);
    const storeB = createLocalSpaceStore(driverB);
    try {
      storeA.initSchema();
      storeB.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([151, 152, 153, 154, 155, 156]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Solo.\n\n![Solo](almetia-media:${MEDIA_1})`;

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Solo Doc",
            author: null,
            canonicalUrl: "https://example.com/r12-f4",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-0000000009f8",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r12-f4",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const missingDocPath = `file:///document/almetia-media/${SPACE_A}/${validHash}.png`;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      let injectedStaleDurable = false;
      const storeWithRace: LocalSpaceStore = {
        ...storeA,
        upsertDocumentMediaCache(media, opts) {
          if (
            !injectedStaleDurable &&
            media.documentId === DOC_OLD &&
            media.storageRoot !== "document"
          ) {
            injectedStaleDurable = true;
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: missingDocPath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
              },
              { nowIso: NOW_ISO, pinDocument: true },
            );
            files.delete(missingDocPath);
          }
          return storeA.upsertDocumentMediaCache(media, opts);
        },
      };

      const projection = projectMarkdownToReaderText(md);
      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "token-1",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projection.media,
        getStore: () => storeWithRace,
        fileBackend: backend,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  url: "https://media.example.com/solo.png",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  expiresAt: NOW_ISO,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        nowIso: NOW_ISO,
      });

      expect(injectedStaleDurable).toBe(true);
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.downloadedCount).toBe(1);
        expect(result.cachedCount).toBe(1);
        expect(result.failedCount).toBe(0);
      }
      const rowA = storeA.listDocumentMedia(DOC_OLD)[0];
      expect(rowA?.local_path).toBe(cachePath);
      expect(rowA?.storage_root).toBe("cache");
      expect(files.has(cachePath)).toBe(true);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] returns cancelled with zero post-abort SQLite changes when aborted or sync-invalidated during pending delete drainage", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([161, 162, 163, 164, 165, 166]);
      const validHash = sha256BytesHex(validBytes);
      const md = `Pic.\n\n![Pic](almetia-media:${MEDIA_1})`;

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc A",
            author: null,
            canonicalUrl: "https://example.com/r12-f5",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      store.upsertDocumentSnapshot(
        {
          id: "40000000-0000-4000-8000-0000000009f9",
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          markdownContent: md,
          extractedWith: "defuddle",
          contentHash: "snap-r12-f5",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        },
        { nowIso: NOW_ISO, pinDocument: true },
      );

      const readTotalChanges = (): number => {
        const row = driver.all("select total_changes() as c")[0];
        return z.object({ c: z.number() }).parse(row).c;
      };

      const files = new Map<string, Uint8Array>();
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;

      const runMigrateCancelCase = async (
        mode: "abort" | "invalidate",
      ): Promise<void> => {
        store.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
        files.clear();
        files.set(cachePath, new Uint8Array(validBytes));
        store.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
          },
          { nowIso: NOW_ISO, pinDocument: true },
        );

        const controller = new AbortController();
        let cancelledAtDelete = false;
        let changesAtCancel = -1;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {
            throw new Error("Should not download");
          },
          atomicCopyStaging: true,
          copyFileVerified: async (sourcePath, targetPath, opts) => {
            const bytes = files.get(sourcePath);
            if (bytes === undefined) throw new Error("ENOENT");
            if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
              throw new Error("Hash mismatch");
            }
            files.set(targetPath, new Uint8Array(bytes));
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
            if (!cancelledAtDelete && path === cachePath) {
              cancelledAtDelete = true;
              if (mode === "abort") {
                controller.abort();
              } else {
                invalidateMobileSyncForAuth();
              }
              changesAtCancel = readTotalChanges();
            }
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const result = await migratePinnedDocumentMedia({
          documentId: DOC_OLD,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => store,
          fileBackend: backend,
          signal: controller.signal,
          nowIso: NOW_ISO,
        });

        expect(cancelledAtDelete).toBe(true);
        expect(result.kind).toBe("cancelled");
        expect(readTotalChanges()).toBe(changesAtCancel);
        expect(store.listPendingMediaDeletes()).toContain(cachePath);
        await drainPendingMediaDeletes(store, {
          ...backend,
          deleteFileIfExists: async () => {},
        });
      };

      await runMigrateCancelCase("abort");
      await runMigrateCancelCase("invalidate");
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] migration never overwrites or deletes a concurrent durable repair committed at another path during copy", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r13-f3-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      storeA.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Pinned Article",
            author: null,
            canonicalUrl: "https://example.com/r13-f3",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "80000000-0000-4000-8000-000000000301",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r13-f3",
            extractedWith: "readability",
            syncSeq: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
      });
      const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const hash1 = createHash("sha256").update(bytes1).digest("hex");
      const bytes2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
      const hash2 = createHash("sha256").update(bytes2).digest("hex");
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${hash1}.png`;
      const targetPath = `file:///document/almetia-media/${SPACE_A}/${hash1}.png`;
      const repairedPath = `file:///document/almetia-media/${SPACE_A}/${hash2}.png`;

      const files = new Map<string, Uint8Array>([[cachePath, bytes1]]);
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: bytes1.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      storeA.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);

      let injectedRepair = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => {
          if (injectedRepair && path === targetPath) {
            files.delete(targetPath);
          }
          return files.has(path);
        },
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, destPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(destPath, new Uint8Array(bytes));
          if (!injectedRepair) {
            injectedRepair = true;
            files.set(repairedPath, new Uint8Array(bytes2));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: repairedPath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: bytes2.byteLength,
              },
              { nowIso: NOW_ISO },
            );
          }
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(result.kind).toBe("ok");
      const rowAfter = storeA.listDocumentMedia(DOC_OLD)[0] ?? null;
      expect(rowAfter?.local_path).toBe(repairedPath);
      expect(rowAfter?.storage_root).toBe("document");
      expect(rowAfter?.evicted_at).toBeNull();
      expect(files.has(repairedPath)).toBe(true);
      expect(files.has(targetPath)).toBe(false);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] post-switch migration check rejects equal-length corrupt durable bytes instead of reporting success", async () => {
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      store.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Pinned Article",
            author: null,
            canonicalUrl: "https://example.com/r13-f2",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "80000000-0000-4000-8000-000000000302",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r13-f2",
            extractedWith: "readability",
            syncSeq: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
      });

      const validBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const corruptBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]);
      const hash = createHash("sha256").update(validBytes).digest("hex");
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${hash}.png`;
      const targetPath = `file:///document/almetia-media/${SPACE_A}/${hash}.png`;
      const files = new Map<string, Uint8Array>([[cachePath, validBytes]]);

      store.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      store.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);

      let corruptedTarget = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => {
          if (
            !corruptedTarget &&
            path === targetPath &&
            files.has(targetPath)
          ) {
            corruptedTarget = true;
            files.set(targetPath, new Uint8Array(corruptBytes));
          }
          return files.has(path);
        },
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, destPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(destPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => store,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(corruptedTarget).toBe(true);
      expect(result.kind).toBe("storage_error");
      if (result.kind === "storage_error") {
        expect(result.migratedCount).toBe(0);
        expect(result.failedMediaIds).toEqual([MEDIA_1]);
      }
      const rowAfter = store.listDocumentMedia(DOC_OLD)[0] ?? null;
      expect(rowAfter?.local_path).not.toBe(targetPath);
      expect(files.has(targetPath)).toBe(false);
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] failed post-switch migration restores the valid cache source and never deletes it from pending_media_deletes", async () => {
    for (const mode of ["vanish", "corrupt"] as const) {
      const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
      try {
        store.initSchema();
        store.setActiveSpaceOwner(SPACE_A, USER_ID);
        store.applyDelta({
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_OLD,
              spaceId: SPACE_A,
              title: "Pinned Article",
              author: null,
              canonicalUrl: `https://example.com/r13-f1-${mode}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "80000000-0000-4000-8000-000000000303",
              spaceId: SPACE_A,
              documentId: DOC_OLD,
              markdownContent: `![Img](almetia-media:${MEDIA_1})`,
              contentHash: `snap-r13-f1-${mode}`,
              extractedWith: "readability",
              syncSeq: 1,
              capturedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
        });

        const validBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7, 7, 7, 7]);
        const corruptBytes = new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0,
        ]);
        const hash = createHash("sha256").update(validBytes).digest("hex");
        const cachePath = `file:///cache/almetia-media/${SPACE_A}/${hash}.png`;
        const targetPath = `file:///document/almetia-media/${SPACE_A}/${hash}.png`;
        const files = new Map<string, Uint8Array>([[cachePath, validBytes]]);

        store.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
          },
          { nowIso: NOW_ISO },
        );
        store.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);

        let injectedFailure = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => {
            if (
              !injectedFailure &&
              path === targetPath &&
              files.has(targetPath)
            ) {
              injectedFailure = true;
              if (mode === "vanish") {
                files.delete(targetPath);
              } else {
                files.set(targetPath, new Uint8Array(corruptBytes));
              }
            }
            return files.has(path);
          },
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {
            throw new Error("Should not download");
          },
          atomicCopyStaging: true,
          copyFileVerified: async (sourcePath, destPath, opts) => {
            const bytes = files.get(sourcePath);
            if (bytes === undefined) throw new Error("ENOENT");
            if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
              throw new Error("Hash mismatch");
            }
            files.set(destPath, new Uint8Array(bytes));
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const result = await migratePinnedDocumentMedia({
          documentId: DOC_OLD,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => store,
          fileBackend: backend,
          nowIso: NOW_ISO,
        });

        expect(injectedFailure).toBe(true);
        expect(result.kind).toBe("storage_error");
        expect(files.has(cachePath)).toBe(true);
        expect(files.get(cachePath)).toEqual(validBytes);
        expect(files.has(targetPath)).toBe(false);
        expect(store.listPendingMediaDeletes()).not.toContain(cachePath);
        const rowAfter = store.listDocumentMedia(DOC_OLD)[0] ?? null;
        expect(rowAfter?.local_path).toBe(cachePath);
        expect(rowAfter?.storage_root).toBe("cache");
        expect(rowAfter?.evicted_at).toBeNull();
      } finally {
        store.close();
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] candidate revision tracking isolates rows per Document so repairing sibling C at a lower revision than cleared sibling B still retries", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r13-f4-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      const DOC_A = "70000000-0000-4000-8000-000000000401";
      const DOC_B = "70000000-0000-4000-8000-000000000402";
      const DOC_C = "70000000-0000-4000-8000-000000000403";
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      storeA.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [DOC_A, DOC_B, DOC_C].map((id, idx) => ({
          id,
          spaceId: SPACE_A,
          title: `Doc ${idx}`,
          author: null,
          canonicalUrl: `https://example.com/r13-f4-${idx}`,
          kind: "article",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        })),
        snapshots: [DOC_A, DOC_B, DOC_C].map((documentId, idx) => ({
          id: `80000000-0000-4000-8000-00000000040${idx + 1}`,
          spaceId: SPACE_A,
          documentId,
          markdownContent: `![Img](almetia-media:${MEDIA_1})`,
          contentHash: `snap-r13-f4-${idx}`,
          extractedWith: "readability",
          syncSeq: 1,
          capturedAt: NOW_ISO,
          deletedAt: null,
        })),
        highlights: [],
        recallCards: [],
        notes: [],
      });

      const validBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 2, 4, 2]);
      const corruptBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
      const hash = createHash("sha256").update(validBytes).digest("hex");
      const sharedPath = `file:///document/almetia-media/${SPACE_A}/${hash}.png`;

      for (let i = 0; i < 10; i += 1) {
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_B,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: sharedPath,
            storageRoot: "document",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
          },
          { nowIso: NOW_ISO },
        );
      }
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_C,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: sharedPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: NOW_ISO },
      );

      const rowB = storeA.listDocumentMedia(DOC_B)[0];
      const rowC = storeA.listDocumentMedia(DOC_C)[0];
      expect(rowB).toBeDefined();
      expect(rowC).toBeDefined();
      expect((rowB?.revision ?? 0) > (rowC?.revision ?? 0) + 1).toBe(true);

      const files = new Map<string, Uint8Array>([
        [sharedPath, new Uint8Array(corruptBytes)],
      ]);
      let repairedDuringRead = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (!repairedDuringRead && path === sharedPath) {
            repairedDuringRead = true;
            if (rowB !== undefined) {
              storeB.markDocumentMediaMissingOnDisk(
                DOC_B,
                [
                  {
                    mediaId: MEDIA_1,
                    expectedLocalPath: sharedPath,
                    expectedRevision: rowB.revision,
                  },
                ],
                NOW_ISO,
              );
            }
            files.set(sharedPath, new Uint8Array(validBytes));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_C,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: sharedPath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
              },
              { nowIso: NOW_ISO },
            );
          }
          return snapshot;
        },
        downloadToPath: async () => {
          throw new Error("Should not download offline");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.test",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_A,
        mediaSlots: projectMarkdownToReaderText(
          `![Img](almetia-media:${MEDIA_1})`,
        ).media,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(repairedDuringRead).toBe(true);
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.cachedCount).toBe(1);
        expect(result.failedCount).toBe(0);
      }
      const rowA = storeA.listDocumentMedia(DOC_A)[0] ?? null;
      expect(rowA?.local_path).toBe(sharedPath);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-1] [criterion:CACHE-2] concurrent Snapshot eviction during cached image byte read never reports cachedCount 1 with a null media path", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r13-f6-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath), {
      snapshotCacheCapBytes: 300,
    });
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath), {
      snapshotCacheCapBytes: 300,
    });
    try {
      const DOC_ARCHIVED = "70000000-0000-4000-8000-000000000601";
      const DOC_BIG = "70000000-0000-4000-8000-000000000602";
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      storeA.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_ARCHIVED,
            spaceId: SPACE_A,
            title: "Archived Doc",
            author: null,
            canonicalUrl: "https://example.com/r13-f6-archived",
            kind: "article",
            readingStatus: "archived",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 1,
            syncSeq: 1,
            updatedAt: "2026-12-10T00:00:00.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "80000000-0000-4000-8000-000000000601",
            spaceId: SPACE_A,
            documentId: DOC_ARCHIVED,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r13-f6-archived",
            extractedWith: "readability",
            syncSeq: 1,
            capturedAt: "2026-12-10T00:00:00.000Z",
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
      });

      const validBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 6, 6, 6, 6]);
      const hash = createHash("sha256").update(validBytes).digest("hex");
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${hash}.png`;
      const files = new Map<string, Uint8Array>([[cachePath, validBytes]]);

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_ARCHIVED,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso: "2026-12-10T00:00:00.000Z" },
      );

      let evictedDuringRead = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (!evictedDuringRead && path === cachePath) {
            evictedDuringRead = true;
            storeB.applyDelta({
              cursorSeq: 2,
              hasMore: false,
              documents: [
                {
                  id: DOC_BIG,
                  spaceId: SPACE_A,
                  title: "Big Unread Doc",
                  author: null,
                  canonicalUrl: "https://example.com/r13-f6-big",
                  kind: "article",
                  readingStatus: "later",
                  brainStatus: "none",
                  fetchStatus: "ready",
                  readingProgress: 0,
                  syncSeq: 2,
                  updatedAt: NOW_ISO,
                  deletedAt: null,
                },
              ],
              snapshots: [
                {
                  id: "80000000-0000-4000-8000-000000000602",
                  spaceId: SPACE_A,
                  documentId: DOC_BIG,
                  markdownContent: "x".repeat(260),
                  contentHash: "snap-r13-f6-big",
                  extractedWith: "readability",
                  syncSeq: 2,
                  capturedAt: NOW_ISO,
                  deletedAt: null,
                },
              ],
              highlights: [],
              recallCards: [],
              notes: [],
            });
          }
          return snapshot;
        },
        downloadToPath: async () => {
          throw new Error("Should not download offline");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.test",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_ARCHIVED,
        mediaSlots: projectMarkdownToReaderText(
          `![Img](almetia-media:${MEDIA_1})`,
        ).media,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(evictedDuringRead).toBe(true);
      const rowAfter = storeA.listDocumentMedia(DOC_ARCHIVED)[0] ?? null;
      expect(rowAfter?.local_path ?? null).toBeNull();
      expect(files.has(cachePath)).toBe(false);
      expect(result.kind).toBe("auth_required");
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] deletes unreferenced corrupt blocking durable files cleared during download commit retries", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r13-f7-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      storeA.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Doc",
            author: null,
            canonicalUrl: "https://example.com/r13-f7",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "80000000-0000-4000-8000-000000000701",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r13-f7",
            extractedWith: "readability",
            syncSeq: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
      });

      const validBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const validHash = createHash("sha256").update(validBytes).digest("hex");
      const corruptBytes1 = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 1,
      ]);
      const corruptBytes2 = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 2,
      ]);
      const corruptHash1 = "a".repeat(64);
      const corruptHash2 = "b".repeat(64);
      const downloadPath = `file:///cache/almetia-media/${SPACE_A}/${validHash}.png`;
      const corruptDurablePath1 = `file:///document/almetia-media/${SPACE_A}/${corruptHash1}.png`;
      const corruptDurablePath2 = `file:///document/almetia-media/${SPACE_A}/${corruptHash2}.png`;

      const files = new Map<string, Uint8Array>();
      let upsertCalls = 0;
      const wrappedStore: LocalSpaceStore = {
        ...storeA,
        upsertDocumentMediaCache(rawMedia, opts) {
          upsertCalls += 1;
          if (upsertCalls === 1) {
            files.set(corruptDurablePath1, new Uint8Array(corruptBytes1));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: corruptDurablePath1,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: corruptBytes1.byteLength,
              },
              { nowIso: NOW_ISO },
            );
          } else if (upsertCalls === 2) {
            files.set(corruptDurablePath2, new Uint8Array(corruptBytes2));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: corruptDurablePath2,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: corruptBytes2.byteLength,
              },
              { nowIso: NOW_ISO },
            );
          }
          return storeA.upsertDocumentMediaCache(rawMedia, opts);
        },
      };

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async (_url, targetPath) => {
          files.set(targetPath, new Uint8Array(validBytes));
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.test",
        authToken: "token",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_OLD,
        mediaSlots: projectMarkdownToReaderText(
          `![Img](almetia-media:${MEDIA_1})`,
        ).media,
        getStore: () => wrappedStore,
        fileBackend: backend,
        nowIso: NOW_ISO,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: MEDIA_1,
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 100,
                  height: 100,
                  contentHash: validHash,
                  url: "https://cdn.example.test/img.png",
                  expiresAt: "2026-12-15T00:00:00.000Z",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      });

      expect(upsertCalls).toBe(2);
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.cachedCount).toBe(0);
        expect(result.failedCount).toBe(1);
      }
      const rowAfter = storeA.listDocumentMedia(DOC_OLD)[0] ?? null;
      expect(rowAfter?.local_path ?? null).toBeNull();
      expect(files.has(corruptDurablePath1)).toBe(false);
      expect(files.has(corruptDurablePath2)).toBe(false);
      expect(files.has(downloadPath)).toBe(false);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] migration never deletes both valid copies or reports success on a missing concurrent durable switch", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r14-f1-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      storeA.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Pinned Article",
            author: null,
            canonicalUrl: "https://example.com/r14-f1",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "80000000-0000-4000-8000-000000000801",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r14-f1",
            extractedWith: "readability",
            syncSeq: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
      });

      const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const hash1 = createHash("sha256").update(bytes1).digest("hex");
      const bytes2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]);
      const hash2 = createHash("sha256").update(bytes2).digest("hex");
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${hash1}.png`;
      const targetPath = `file:///document/almetia-media/${SPACE_A}/${hash1}.png`;
      const vanishedDurablePath = `file:///document/almetia-media/${SPACE_A}/${hash2}.png`;

      const files = new Map<string, Uint8Array>([[cachePath, bytes1]]);
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: bytes1.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      storeA.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);

      let injectedSwitch = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (!injectedSwitch && path === targetPath) {
            injectedSwitch = true;
            files.set(vanishedDurablePath, new Uint8Array(bytes2));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: vanishedDurablePath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: bytes2.byteLength,
              },
              { nowIso: NOW_ISO },
            );
            files.delete(vanishedDurablePath);
          }
          return snapshot;
        },
        downloadToPath: async () => {
          throw new Error("Should not download");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, destPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(destPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(injectedSwitch).toBe(true);
      expect(result.kind).toBe("ok");
      const rowAfter = storeA.listDocumentMedia(DOC_OLD)[0] ?? null;
      expect(rowAfter?.local_path).toBe(targetPath);
      expect(rowAfter?.storage_root).toBe("document");
      expect(rowAfter?.evicted_at).toBeNull();
      expect(files.has(targetPath)).toBe(true);
      expect(files.get(targetPath)).toEqual(bytes1);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-1] [criterion:CACHE-2] multi-image cache check recounts live rows so clearing image 1 during image 2 byte read never returns cachedCount 2", async () => {
    for (const mode of ["offline", "online_unavailable"] as const) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r14-f3-${mode}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        const markdown = `![Img 1](almetia-media:${MEDIA_1})\n\n![Img 2](almetia-media:${MEDIA_2})`;
        storeA.applyDelta({
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_OLD,
              spaceId: SPACE_A,
              title: "Two Images",
              author: null,
              canonicalUrl: `https://example.com/r14-f3-${mode}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "80000000-0000-4000-8000-000000000803",
              spaceId: SPACE_A,
              documentId: DOC_OLD,
              markdownContent: markdown,
              contentHash: `snap-r14-f3-${mode}`,
              extractedWith: "readability",
              syncSeq: 1,
              capturedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
        });

        const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1, 1, 1]);
        const hash1 = createHash("sha256").update(bytes1).digest("hex");
        const bytes2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 2, 2, 2]);
        const hash2 = createHash("sha256").update(bytes2).digest("hex");
        const cachePath1 = `file:///cache/almetia-media/${SPACE_A}/${hash1}.png`;
        const cachePath2 = `file:///cache/almetia-media/${SPACE_A}/${hash2}.png`;

        const files = new Map<string, Uint8Array>([
          [cachePath1, new Uint8Array(bytes1)],
          [cachePath2, new Uint8Array(bytes2)],
        ]);
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: cachePath1,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: bytes1.byteLength,
          },
          { nowIso: NOW_ISO },
        );
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_2,
            spaceId: SPACE_A,
            localPath: cachePath2,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: bytes2.byteLength,
          },
          { nowIso: NOW_ISO },
        );

        const row1Before = storeA
          .listDocumentMedia(DOC_OLD)
          .find((entry) => entry.media_id === MEDIA_1);
        expect(row1Before).toBeDefined();

        let clearedFirstDuringSecondRead = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            const snapshot =
              existing === undefined ? null : new Uint8Array(existing);
            if (!clearedFirstDuringSecondRead && path === cachePath2) {
              clearedFirstDuringSecondRead = true;
              if (row1Before !== undefined) {
                storeB.markDocumentMediaMissingOnDisk(
                  DOC_OLD,
                  [
                    {
                      mediaId: MEDIA_1,
                      expectedLocalPath: cachePath1,
                      expectedRevision: row1Before.revision,
                    },
                  ],
                  NOW_ISO,
                );
              }
              files.delete(cachePath1);
            }
            return snapshot;
          },
          downloadToPath: async () => {},
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const result = await ensureDocumentMediaCached({
          apiBaseUrl: "https://api.example.test",
          authToken: mode === "offline" ? "" : "token",
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          documentId: DOC_OLD,
          mediaSlots: projectMarkdownToReaderText(markdown).media,
          getStore: () => storeA,
          fileBackend: backend,
          nowIso: NOW_ISO,
          fetchFn: async () =>
            new Response(JSON.stringify({ items: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        });

        expect(clearedFirstDuringSecondRead).toBe(true);
        if (mode === "offline") {
          expect(result.kind).toBe("auth_required");
        } else {
          expect(result.kind).toBe("ok");
          if (result.kind === "ok") {
            expect(result.cachedCount).toBe(1);
            expect(result.failedCount).toBe(1);
          }
        }
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] migration preserves the last valid cache copy and restores SQLite when both durable targets disappear during the final read", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r15-f1-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      storeA.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Pinned Article",
            author: null,
            canonicalUrl: "https://example.com/r15-f1",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "80000000-0000-4000-8000-000000000901",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r15-f1",
            extractedWith: "readability",
            syncSeq: 1,
            capturedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
      });

      const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const hash1 = createHash("sha256").update(bytes1).digest("hex");
      const bytes2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]);
      const hash2 = createHash("sha256").update(bytes2).digest("hex");
      const cachePath = `file:///cache/almetia-media/${SPACE_A}/${hash1}.png`;
      const targetPath = `file:///document/almetia-media/${SPACE_A}/${hash1}.png`;
      const vanishedDurablePath = `file:///document/almetia-media/${SPACE_A}/${hash2}.png`;

      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(bytes1)],
      ]);
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: bytes1.byteLength,
        },
        { nowIso: NOW_ISO },
      );
      storeA.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);

      let injectedDoubleVanish = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          if (!injectedDoubleVanish && path === targetPath) {
            injectedDoubleVanish = true;
            files.set(vanishedDurablePath, new Uint8Array(bytes2));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: vanishedDurablePath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: bytes2.byteLength,
              },
              { nowIso: NOW_ISO },
            );
            files.delete(targetPath);
            files.delete(vanishedDurablePath);
            return null;
          }
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Should not download");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, destPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(destPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(injectedDoubleVanish).toBe(true);
      expect(result.kind).toBe("storage_error");
      if (result.kind === "storage_error") {
        expect(result.migratedCount).toBe(0);
        expect(result.failedMediaIds).toEqual([MEDIA_1]);
      }
      expect(files.has(cachePath)).toBe(true);
      expect(files.get(cachePath)).toEqual(bytes1);
      expect(storeA.listPendingMediaDeletes()).not.toContain(cachePath);
      const rowAfter = storeA.listDocumentMedia(DOC_OLD)[0] ?? null;
      expect(rowAfter?.local_path).toBe(cachePath);
      expect(rowAfter?.storage_root).toBe("cache");
      expect(rowAfter?.evicted_at).toBeNull();
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] recount rejects a row cleared during the final image check and same-size corrupt bytes written during the second image read", async () => {
    const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const bytes2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]);
    const corruptBytes1 = new Uint8Array(bytes1.map((byte) => byte ^ 0xff));
    const hash1 = createHash("sha256").update(bytes1).digest("hex");
    const hash2 = createHash("sha256").update(bytes2).digest("hex");
    const cachePath1 = `file:///cache/${SPACE_A}/${hash1}.png`;
    const cachePath2 = `file:///cache/${SPACE_A}/${hash2}.png`;
    const markdown = `![One](almetia-media:${MEDIA_1})\n\n![Two](almetia-media:${MEDIA_2})`;

    for (const scenario of [
      "clear_during_post_drain_recount",
      "corrupt_same_size_during_read",
    ] as const) {
      for (const mode of ["offline", "online"] as const) {
        const tmpDir = mkdtempSync(
          join(tmpdir(), `almetia-r15-f3-${scenario}-${mode}-`),
        );
        const dbPath = join(tmpDir, "space.sqlite");
        const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
        const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
        try {
          storeA.initSchema();
          storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
          storeA.applyDelta({
            cursorSeq: 1,
            hasMore: false,
            documents: [
              {
                id: DOC_OLD,
                spaceId: SPACE_A,
                title: "Two Image Article",
                author: null,
                canonicalUrl: "https://example.com/r15-f3",
                kind: "article",
                readingStatus: "later",
                brainStatus: "none",
                fetchStatus: "ready",
                readingProgress: 0,
                syncSeq: 1,
                syncXid: 1,
                updatedAt: NOW_ISO,
                deletedAt: null,
              },
            ],
            snapshots: [
              {
                id: "55555555-5555-4555-8555-555555555551",
                spaceId: SPACE_A,
                documentId: DOC_OLD,
                markdownContent: markdown,
                contentHash: "snap-hash-r15-f3",
                extractedWith: "defuddle",
                capturedAt: NOW_ISO,
                syncSeq: 1,
                syncXid: 1,
                deletedAt: null,
              },
            ],
            highlights: [],
            recallCards: [],
            notes: [],
            projects: [],
            projectItems: [],
            captureEvents: [],
            learningEnrolments: [],
            reviewEvents: [],
          });
          storeA.upsertDocumentMediaCache(
            {
              documentId: DOC_OLD,
              mediaId: MEDIA_1,
              spaceId: SPACE_A,
              localPath: cachePath1,
              storageRoot: "cache",
              mimeType: "image/png",
              byteSize: bytes1.byteLength,
              width: 10,
              height: 10,
            },
            { nowIso: NOW_ISO },
          );
          storeA.upsertDocumentMediaCache(
            {
              documentId: DOC_OLD,
              mediaId: MEDIA_2,
              spaceId: SPACE_A,
              localPath: cachePath2,
              storageRoot: "cache",
              mimeType: "image/png",
              byteSize: bytes2.byteLength,
              width: 10,
              height: 10,
            },
            { nowIso: NOW_ISO },
          );
          const row1Before = storeA
            .listDocumentMedia(DOC_OLD)
            .find((row) => row.media_id === MEDIA_1);

          const files = new Map<string, Uint8Array>([
            [cachePath1, new Uint8Array(bytes1)],
            [cachePath2, new Uint8Array(bytes2)],
          ]);
          let exists2Calls = 0;
          let injected = false;
          const backend: MobileMediaFileBackend = {
            mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
              `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" ? "png" : "bin"}`,
            ensureSpaceMediaDir: async () => {},
            fileExists: async (path) => {
              const exists = files.has(path);
              if (
                scenario === "clear_during_post_drain_recount" &&
                path === cachePath2
              ) {
                exists2Calls += 1;
                if (!injected && exists2Calls === 3) {
                  injected = true;
                  if (row1Before !== undefined) {
                    storeB.markDocumentMediaMissingOnDisk(
                      DOC_OLD,
                      [
                        {
                          mediaId: MEDIA_1,
                          expectedLocalPath: cachePath1,
                          expectedRevision: row1Before.revision,
                        },
                      ],
                      NOW_ISO,
                    );
                  }
                  files.delete(cachePath1);
                }
              }
              return exists;
            },
            getFileSize: async (path) => files.get(path)?.byteLength ?? null,
            readFileBytes: async (path) => {
              const existing = files.get(path);
              const snapshot =
                existing === undefined ? null : new Uint8Array(existing);
              if (
                scenario === "corrupt_same_size_during_read" &&
                !injected &&
                path === cachePath2
              ) {
                injected = true;
                files.set(cachePath1, new Uint8Array(corruptBytes1));
              }
              return snapshot;
            },
            downloadToPath: async () => {},
            deleteFileIfExists: async (path) => {
              files.delete(path);
            },
            purgeAllMedia: async () => {
              files.clear();
            },
          };

          const result = await ensureDocumentMediaCached({
            apiBaseUrl: "https://api.example.test",
            authToken: mode === "offline" ? "" : "token",
            sessionUserId: USER_ID,
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            mediaSlots: projectMarkdownToReaderText(markdown).media,
            getStore: () => storeA,
            fileBackend: backend,
            nowIso: NOW_ISO,
            fetchFn: async () =>
              new Response(JSON.stringify({ items: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
          });

          expect(injected).toBe(true);
          if (mode === "offline") {
            expect(result.kind).toBe("auth_required");
          } else {
            expect(result.kind).toBe("ok");
            if (result.kind === "ok") {
              expect(result.cachedCount).toBe(1);
              expect(result.failedCount).toBe(1);
            }
          }
          const row1After = storeA
            .listDocumentMedia(DOC_OLD)
            .find((row) => row.media_id === MEDIA_1);
          expect(
            row1After === undefined ||
              row1After.evicted_at !== null ||
              row1After.local_path === null,
          ).toBe(true);
          expect(files.has(cachePath1)).toBe(false);
        } finally {
          storeB.close();
          storeA.close();
          rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] migration preserves the cache copy after a second switch vanishes and never deletes a valid concurrent cache replacement", async () => {
    const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7, 7, 7, 7]);
    const bytesAlt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 8, 8, 8, 8]);
    const hash1 = createHash("sha256").update(bytes1).digest("hex");
    const hashAlt = createHash("sha256").update(bytesAlt).digest("hex");
    const cachePath = `file:///cache/${SPACE_A}/${hash1}.png`;
    const durablePath = `file:///document/${SPACE_A}/${hash1}.png`;
    const otherDurablePath = `file:///document/${SPACE_A}/${hashAlt}.png`;
    const otherCachePath = `file:///cache/${SPACE_A}/${hashAlt}.png`;
    const markdown = `![Hero](almetia-media:${MEDIA_1})`;

    for (const scenario of [
      "re_switched_target_vanishes",
      "concurrent_valid_cache_replacement",
    ] as const) {
      const tmpDir = mkdtempSync(
        join(tmpdir(), `almetia-r16-mig-${scenario}-`),
      );
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        storeA.applyDelta({
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_OLD,
              spaceId: SPACE_A,
              title: "Pinned Article",
              author: null,
              canonicalUrl: `https://example.com/r16-${scenario}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              syncXid: 1,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "55555555-5555-4555-8555-555555555552",
              spaceId: SPACE_A,
              documentId: DOC_OLD,
              markdownContent: markdown,
              contentHash: `snap-hash-r16-${scenario}`,
              extractedWith: "defuddle",
              capturedAt: NOW_ISO,
              syncSeq: 1,
              syncXid: 1,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
          reviewEvents: [],
        });
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: bytes1.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: NOW_ISO },
        );

        const files = new Map<string, Uint8Array>([
          [cachePath, new Uint8Array(bytes1)],
        ]);
        let durableReadCount = 0;
        let injected = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            if (path === durablePath) {
              durableReadCount += 1;
              if (
                scenario === "re_switched_target_vanishes" &&
                durableReadCount === 1
              ) {
                const snapshot = files.get(path);
                storeB.updateDocumentMediaPath({
                  documentId: DOC_OLD,
                  mediaId: MEDIA_1,
                  localPath: otherDurablePath,
                  storageRoot: "document",
                  byteSize: bytesAlt.byteLength,
                  nowIso: NOW_ISO,
                });
                return snapshot === undefined ? null : new Uint8Array(snapshot);
              }
              if (
                scenario === "re_switched_target_vanishes" &&
                durableReadCount === 3
              ) {
                injected = true;
                files.delete(durablePath);
                return null;
              }
              if (
                scenario === "concurrent_valid_cache_replacement" &&
                durableReadCount === 1
              ) {
                injected = true;
                files.delete(durablePath);
                files.delete(cachePath);
                files.set(otherCachePath, new Uint8Array(bytesAlt));
                const currentDurable = storeB.listDocumentMedia(DOC_OLD)[0];
                const replaced = storeB.updateDocumentMediaPath({
                  documentId: DOC_OLD,
                  mediaId: MEDIA_1,
                  localPath: otherCachePath,
                  storageRoot: "cache",
                  byteSize: bytesAlt.byteLength,
                  expectedLocalPath: durablePath,
                  expectedRevision: currentDurable?.revision,
                  allowDowngrade: true,
                  nowIso: NOW_ISO,
                });
                if (!replaced) {
                  throw new Error("Expected concurrent cache replacement");
                }
                return null;
              }
            }
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {
            throw new Error("Should not download");
          },
          atomicCopyStaging: true,
          copyFileVerified: async (sourcePath, destPath, opts) => {
            const bytes = files.get(sourcePath);
            if (bytes === undefined) throw new Error("ENOENT");
            if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
              throw new Error("Hash mismatch");
            }
            files.set(destPath, new Uint8Array(bytes));
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const result = await migratePinnedDocumentMedia({
          documentId: DOC_OLD,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeA,
          fileBackend: backend,
          nowIso: NOW_ISO,
        });

        expect(injected).toBe(true);
        expect(result.kind).toBe("storage_error");
        const rowAfter = storeA.listDocumentMedia(DOC_OLD)[0] ?? null;
        if (scenario === "re_switched_target_vanishes") {
          expect(files.has(cachePath)).toBe(true);
          expect(rowAfter?.local_path).toBe(cachePath);
          expect(rowAfter?.storage_root).toBe("cache");
          expect(rowAfter?.evicted_at).toBeNull();
        } else {
          expect(files.has(otherCachePath)).toBe(true);
          expect(files.get(otherCachePath)).toEqual(bytesAlt);
          expect(rowAfter?.local_path).toBe(otherCachePath);
          expect(rowAfter?.storage_root).toBe("cache");
          expect(rowAfter?.evicted_at).toBeNull();
        }
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] retrying a cancelled migration recovers the pending cache source instead of deleting it and startup cleanup protects it", async () => {
    const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
    const bytesAlt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 3, 5, 7]);
    const hash1 = createHash("sha256").update(bytes1).digest("hex");
    const hashAlt = createHash("sha256").update(bytesAlt).digest("hex");
    const cachePath = `file:///cache/${SPACE_A}/${hash1}.png`;
    const durablePath = `file:///document/${SPACE_A}/${hash1}.png`;
    const otherDurablePath = `file:///document/${SPACE_A}/${hashAlt}.png`;
    const markdown = `![Hero](almetia-media:${MEDIA_1})`;

    for (const retryMode of [
      "retry_succeeds",
      "retry_disk_full",
      "startup_before_retry",
      "offline_reader_recovery",
    ] as const) {
      const tmpDir = mkdtempSync(
        join(tmpdir(), `almetia-r16-p2-${retryMode}-`),
      );
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        storeA.applyDelta({
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_OLD,
              spaceId: SPACE_A,
              title: "Pinned Article",
              author: null,
              canonicalUrl: `https://example.com/r16-p2-${retryMode}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              syncXid: 1,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "55555555-5555-4555-8555-555555555553",
              spaceId: SPACE_A,
              documentId: DOC_OLD,
              markdownContent: markdown,
              contentHash: `snap-hash-r16-p2-${retryMode}`,
              extractedWith: "defuddle",
              capturedAt: NOW_ISO,
              syncSeq: 1,
              syncXid: 1,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
          reviewEvents: [],
        });
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: bytes1.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: NOW_ISO },
        );

        const files = new Map<string, Uint8Array>([
          [cachePath, new Uint8Array(bytes1)],
        ]);
        const abort1 = new AbortController();
        let injectedCancel = false;
        let cacheReadCount = 0;
        let failCopyOnRetry = false;

        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            if (!injectedCancel && path === durablePath) {
              storeB.updateDocumentMediaPath({
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                localPath: otherDurablePath,
                storageRoot: "document",
                byteSize: bytesAlt.byteLength,
                nowIso: NOW_ISO,
              });
              files.delete(durablePath);
              files.delete(otherDurablePath);
              return null;
            }
            if (!injectedCancel && path === cachePath) {
              cacheReadCount += 1;
              if (cacheReadCount === 3) {
                injectedCancel = true;
                abort1.abort();
              }
            }
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {
            throw new Error("Should not download");
          },
          atomicCopyStaging: true,
          copyFileVerified: async (sourcePath, destPath, opts) => {
            if (failCopyOnRetry) {
              throw new Error("ENOSPC");
            }
            const bytes = files.get(sourcePath);
            if (bytes === undefined) throw new Error("ENOENT");
            if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
              throw new Error("Hash mismatch");
            }
            files.set(destPath, new Uint8Array(bytes));
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          sweepLeftoverMedia: async (livePaths) => {
            const swept: string[] = [];
            for (const path of Array.from(files.keys())) {
              if (!livePaths.has(path)) {
                files.delete(path);
                swept.push(path);
              }
            }
            return swept;
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const first = await migratePinnedDocumentMedia({
          documentId: DOC_OLD,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeA,
          fileBackend: backend,
          signal: abort1.signal,
          nowIso: NOW_ISO,
        });
        expect(injectedCancel).toBe(true);
        expect(first.kind).toBe("cancelled");
        expect(files.has(cachePath)).toBe(true);
        expect(storeA.listPendingMediaDeletes()).toContain(cachePath);

        if (retryMode === "startup_before_retry") {
          const recovered = await recoverMediaStorageOnStartup({
            getStore: () => storeA,
            fileBackend: backend,
          });
          expect(recovered.deletedPaths).not.toContain(cachePath);
          expect(recovered.sweptPaths).not.toContain(cachePath);
          expect(files.has(cachePath)).toBe(true);
        }

        if (retryMode === "offline_reader_recovery") {
          const offlineResult = await ensureDocumentMediaCached({
            apiBaseUrl: "https://api.example.test",
            authToken: "",
            sessionUserId: USER_ID,
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            mediaSlots: projectMarkdownToReaderText(markdown).media,
            getStore: () => storeA,
            fileBackend: backend,
            nowIso: NOW_ISO,
          });
          expect(offlineResult.kind).toBe("ok");
          if (offlineResult.kind === "ok") {
            expect(offlineResult.cachedCount).toBe(1);
            expect(offlineResult.failedCount).toBe(0);
          }
          const rowAfter = storeA.listDocumentMedia(DOC_OLD)[0] ?? null;
          expect(rowAfter?.local_path).toBe(cachePath);
          expect(files.get(cachePath)).toEqual(bytes1);
          continue;
        }

        failCopyOnRetry = retryMode === "retry_disk_full";
        const second = await migratePinnedDocumentMedia({
          documentId: DOC_OLD,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeA,
          fileBackend: backend,
          nowIso: NOW_ISO,
        });

        const rowAfter = storeA.listDocumentMedia(DOC_OLD)[0] ?? null;
        if (retryMode === "retry_disk_full") {
          expect(second.kind).toBe("storage_error");
          expect(files.has(cachePath)).toBe(true);
          expect(files.get(cachePath)).toEqual(bytes1);
          expect(rowAfter?.local_path).toBe(cachePath);
          expect(rowAfter?.storage_root).toBe("cache");
          expect(rowAfter?.evicted_at).toBeNull();
        } else {
          expect(second.kind).toBe("ok");
          if (second.kind === "ok") {
            expect(second.migratedCount).toBe(1);
          }
          expect(rowAfter?.local_path).toBe(durablePath);
          expect(rowAfter?.storage_root).toBe("document");
          expect(rowAfter?.evicted_at).toBeNull();
          expect(files.get(durablePath)).toEqual(bytes1);
        }
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-4] drainPendingMediaDeletes rechecks SQLite references and live replacement switches before deleting", async () => {
    const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 4, 6, 8]);
    const bytesAlt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 3, 5, 7, 9]);
    const hash1 = createHash("sha256").update(bytes1).digest("hex");
    const hashAlt = createHash("sha256").update(bytesAlt).digest("hex");
    const cachePath = `file:///cache/${SPACE_A}/${hash1}.png`;
    const durablePath = `file:///document/${SPACE_A}/${hash1}.png`;
    const otherDurablePath = `file:///document/${SPACE_A}/${hashAlt}.png`;

    for (const scenario of [
      "doc_b_adopts_pending_path",
      "doc_a_switches_to_missing_durable",
    ] as const) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r17-f1-${scenario}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        storeA.applyDelta({
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_OLD,
              spaceId: SPACE_A,
              title: "Doc A",
              author: null,
              canonicalUrl: `https://example.com/r17-f1-a-${scenario}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              syncXid: 1,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
            {
              id: DOC_NEW,
              spaceId: SPACE_A,
              title: "Doc B",
              author: null,
              canonicalUrl: `https://example.com/r17-f1-b-${scenario}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              syncXid: 1,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "55555555-5555-4555-8555-555555555561",
              spaceId: SPACE_A,
              documentId: DOC_OLD,
              markdownContent: `![A](almetia-media:${MEDIA_1})`,
              contentHash: `snap-r17-f1-a-${scenario}`,
              extractedWith: "defuddle",
              capturedAt: NOW_ISO,
              syncSeq: 1,
              syncXid: 1,
              deletedAt: null,
            },
            {
              id: "55555555-5555-4555-8555-555555555562",
              spaceId: SPACE_A,
              documentId: DOC_NEW,
              markdownContent: `![B](almetia-media:${MEDIA_1})`,
              contentHash: `snap-r17-f1-b-${scenario}`,
              extractedWith: "defuddle",
              capturedAt: NOW_ISO,
              syncSeq: 1,
              syncXid: 1,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
          reviewEvents: [],
        });
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: bytes1.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: NOW_ISO },
        );
        storeA.updateDocumentMediaPath({
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          localPath: durablePath,
          storageRoot: "document",
          byteSize: bytes1.byteLength,
          nowIso: NOW_ISO,
        });

        const files = new Map<string, Uint8Array>([
          [cachePath, new Uint8Array(bytes1)],
          [durablePath, new Uint8Array(bytes1)],
        ]);
        let injected = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            const snapshot =
              existing === undefined ? null : new Uint8Array(existing);
            if (!injected && path === durablePath) {
              injected = true;
              if (scenario === "doc_b_adopts_pending_path") {
                storeB.upsertDocumentMediaCache(
                  {
                    documentId: DOC_NEW,
                    mediaId: MEDIA_1,
                    spaceId: SPACE_A,
                    localPath: cachePath,
                    storageRoot: "cache",
                    mimeType: "image/png",
                    byteSize: bytes1.byteLength,
                    width: 10,
                    height: 10,
                  },
                  { nowIso: NOW_ISO },
                );
              } else {
                storeB.updateDocumentMediaPath({
                  documentId: DOC_OLD,
                  mediaId: MEDIA_1,
                  localPath: otherDurablePath,
                  storageRoot: "document",
                  byteSize: bytesAlt.byteLength,
                  nowIso: NOW_ISO,
                });
                files.delete(durablePath);
              }
            }
            return snapshot;
          },
          downloadToPath: async () => {},
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const removed = await drainPendingMediaDeletes(storeA, backend);
        expect(injected).toBe(true);
        expect(removed).not.toContain(cachePath);
        expect(files.has(cachePath)).toBe(true);
        expect(files.get(cachePath)).toEqual(bytes1);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] Reader and pin recovery preserve the pending cache copy across ENOSPC and concurrent delete drainage", async () => {
    const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 11, 12, 13, 14]);
    const bytesAlt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 21, 22, 23, 24]);
    const hash1 = createHash("sha256").update(bytes1).digest("hex");
    const hashAlt = createHash("sha256").update(bytesAlt).digest("hex");
    const cachePath = `file:///cache/${SPACE_A}/${hash1}.png`;
    const durablePath = `file:///document/${SPACE_A}/${hash1}.png`;
    const otherDurablePath = `file:///document/${SPACE_A}/${hashAlt}.png`;
    const markdown = `![Hero](almetia-media:${MEDIA_1})`;

    for (const scenario of [
      "pin_offline_enospc",
      "pinned_offline_reader_enospc",
      "unpinned_reader_concurrent_drain",
    ] as const) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r17-f2-${scenario}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        storeA.applyDelta({
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_OLD,
              spaceId: SPACE_A,
              title: "Recoverable Article",
              author: null,
              canonicalUrl: `https://example.com/r17-f2-${scenario}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              syncXid: 1,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "55555555-5555-4555-8555-555555555563",
              spaceId: SPACE_A,
              documentId: DOC_OLD,
              markdownContent: markdown,
              contentHash: `snap-r17-f2-${scenario}`,
              extractedWith: "defuddle",
              capturedAt: NOW_ISO,
              syncSeq: 1,
              syncXid: 1,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
          reviewEvents: [],
        });
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_1,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: bytes1.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: NOW_ISO },
        );

        const files = new Map<string, Uint8Array>([
          [cachePath, new Uint8Array(bytes1)],
        ]);
        const abort1 = new AbortController();
        let injectedCancel = false;
        let cacheReads = 0;
        let failCopy = false;
        let triggerConcurrentDrain = false;
        let concurrentDrainRan = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            if (!injectedCancel && path === durablePath) {
              storeB.updateDocumentMediaPath({
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                localPath: otherDurablePath,
                storageRoot: "document",
                byteSize: bytesAlt.byteLength,
                nowIso: NOW_ISO,
              });
              files.delete(durablePath);
              files.delete(otherDurablePath);
              return null;
            }
            if (!injectedCancel && path === cachePath) {
              cacheReads += 1;
              if (cacheReads === 3) {
                injectedCancel = true;
                abort1.abort();
              }
            }
            if (
              triggerConcurrentDrain &&
              !concurrentDrainRan &&
              path === cachePath
            ) {
              concurrentDrainRan = true;
              await drainPendingMediaDeletes(storeB, backend);
            }
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {},
          atomicCopyStaging: true,
          copyFileVerified: async (sourcePath, destPath, opts) => {
            if (failCopy) {
              throw new Error("ENOSPC");
            }
            const bytes = files.get(sourcePath);
            if (bytes === undefined) throw new Error("ENOENT");
            if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
              throw new Error("Hash mismatch");
            }
            files.set(destPath, new Uint8Array(bytes));
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const cancelled = await migratePinnedDocumentMedia({
          documentId: DOC_OLD,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeA,
          fileBackend: backend,
          signal: abort1.signal,
          nowIso: NOW_ISO,
        });
        expect(cancelled.kind).toBe("cancelled");
        expect(files.has(cachePath)).toBe(true);

        if (scenario === "pin_offline_enospc") {
          failCopy = true;
          const pinRes = await applyReading({
            kind: "pin_offline",
            documentId: DOC_OLD,
            sessionUserId: USER_ID,
            getStore: () => storeA,
            fileBackend: backend,
            apiBaseUrl: "https://api.example.test",
            authToken: "token",
            nowIso: NOW_ISO,
            fetchFn: async () =>
              new Response(JSON.stringify({ items: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
          });
          expect(pinRes.ok).toBe(true);
          if (pinRes.ok) {
            expect(pinRes.value.offlineReady).toBe(false);
          }
          expect(files.has(cachePath)).toBe(true);
          expect(files.get(cachePath)).toEqual(bytes1);
        } else if (scenario === "pinned_offline_reader_enospc") {
          storeA.pinDocumentOffline(DOC_OLD, SPACE_A, NOW_ISO);
          failCopy = true;
          const readerRes = await ensureDocumentMediaCached({
            apiBaseUrl: "https://api.example.test",
            authToken: "",
            sessionUserId: USER_ID,
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            mediaSlots: projectMarkdownToReaderText(markdown).media,
            getStore: () => storeA,
            fileBackend: backend,
            nowIso: NOW_ISO,
          });
          expect(readerRes.kind).toBe("auth_required");
          expect(files.has(cachePath)).toBe(true);
          expect(files.get(cachePath)).toEqual(bytes1);
        } else {
          triggerConcurrentDrain = true;
          const readerRes = await ensureDocumentMediaCached({
            apiBaseUrl: "https://api.example.test",
            authToken: "",
            sessionUserId: USER_ID,
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            mediaSlots: projectMarkdownToReaderText(markdown).media,
            getStore: () => storeA,
            fileBackend: backend,
            nowIso: NOW_ISO,
          });
          expect(concurrentDrainRan).toBe(true);
          expect(readerRes.kind).toBe("ok");
          if (readerRes.kind === "ok") {
            expect(readerRes.cachedCount).toBe(1);
            expect(readerRes.failedCount).toBe(0);
          }
          expect(files.has(cachePath)).toBe(true);
          expect(storeA.listDocumentMedia(DOC_OLD)[0]?.local_path).toBe(
            cachePath,
          );
        }
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-5] startup pending purge recovery deletes old Space media while preserving the new Space pending recovery cache copy", async () => {
    const bytesA = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1, 9, 9]);
    const bytesB = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 2, 8, 8]);
    const bytesAlt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 3, 3, 7, 7]);
    const hashA = createHash("sha256").update(bytesA).digest("hex");
    const hashB = createHash("sha256").update(bytesB).digest("hex");
    const hashAlt = createHash("sha256").update(bytesAlt).digest("hex");
    const staleSpaceAPath = `file:///document/${SPACE_A}/${hashA}.png`;
    const cachePathB = `file:///cache/${SPACE_B}/${hashB}.png`;
    const durablePathB = `file:///document/${SPACE_B}/${hashB}.png`;
    const otherDurablePathB = `file:///document/${SPACE_B}/${hashAlt}.png`;

    for (const variant of [
      "broken_durable_row",
      "cleared_row_with_live_snapshot",
    ] as const) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r17-f3-${variant}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        const files = new Map<string, Uint8Array>([
          [staleSpaceAPath, new Uint8Array(bytesA)],
        ]);
        let pendingPurge = false;
        let failPurgeAll = true;
        const abort1 = new AbortController();
        let injectedCancel = false;
        let cacheReads = 0;

        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            if (!injectedCancel && path === durablePathB) {
              storeB.updateDocumentMediaPath({
                documentId: DOC_OLD,
                mediaId: MEDIA_1,
                localPath: otherDurablePathB,
                storageRoot: "document",
                byteSize: bytesAlt.byteLength,
                nowIso: NOW_ISO,
              });
              files.delete(durablePathB);
              files.delete(otherDurablePathB);
              return null;
            }
            if (!injectedCancel && path === cachePathB) {
              cacheReads += 1;
              if (cacheReads === 3) {
                injectedCancel = true;
                abort1.abort();
              }
            }
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {},
          atomicCopyStaging: true,
          copyFileVerified: async (sourcePath, destPath, opts) => {
            const bytes = files.get(sourcePath);
            if (bytes === undefined) throw new Error("ENOENT");
            if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
              throw new Error("Hash mismatch");
            }
            files.set(destPath, new Uint8Array(bytes));
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          markPendingMediaPurge: async () => {
            pendingPurge = true;
          },
          hasPendingMediaPurge: async () => pendingPurge,
          clearPendingMediaPurge: async () => {
            pendingPurge = false;
          },
          purgeUnreferencedMedia: async (livePaths) => {
            const removed: string[] = [];
            for (const path of Array.from(files.keys())) {
              if (!livePaths.has(path)) {
                files.delete(path);
                removed.push(path);
              }
            }
            return removed;
          },
          purgeAllMedia: async () => {
            if (failPurgeAll) {
              throw new Error("EIO");
            }
            files.clear();
          },
        };

        await performMobileSpaceSwitch({
          store: storeA,
          storage: createChunkedSecureStorage({
            async getItemAsync() {
              return null;
            },
            async setItemAsync() {},
            async deleteItemAsync() {},
          }),
          nextSpaceId: SPACE_B,
          purgeLocalMedia: async () => {
            await backend.markPendingMediaPurge?.();
            await backend.purgeAllMedia();
          },
          wipeAppGroup: () => true,
          clearProjectsSnapshot: () => true,
          force: true,
        }).catch(() => undefined);

        expect(pendingPurge).toBe(true);
        expect(files.has(staleSpaceAPath)).toBe(true);

        storeA.setActiveSpaceOwner(SPACE_B, USER_ID);
        storeA.applyDelta({
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_OLD,
              spaceId: SPACE_B,
              title: "Space B Article",
              author: null,
              canonicalUrl: `https://example.com/r17-f3-${variant}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              syncXid: 1,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "55555555-5555-4555-8555-555555555564",
              spaceId: SPACE_B,
              documentId: DOC_OLD,
              markdownContent: `![B](almetia-media:${MEDIA_1})`,
              contentHash: `snap-r17-f3-${variant}`,
              extractedWith: "defuddle",
              capturedAt: NOW_ISO,
              syncSeq: 1,
              syncXid: 1,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
          reviewEvents: [],
        });
        files.set(cachePathB, new Uint8Array(bytesB));
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_OLD,
            mediaId: MEDIA_1,
            spaceId: SPACE_B,
            localPath: cachePathB,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: bytesB.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: NOW_ISO },
        );

        const cancelled = await migratePinnedDocumentMedia({
          documentId: DOC_OLD,
          sessionUserId: USER_ID,
          spaceId: SPACE_B,
          getStore: () => storeA,
          fileBackend: backend,
          signal: abort1.signal,
          nowIso: NOW_ISO,
        });
        expect(cancelled.kind).toBe("cancelled");
        if (variant === "cleared_row_with_live_snapshot") {
          storeA.markDocumentMediaMissingOnDisk(DOC_OLD, [MEDIA_1], NOW_ISO);
          expect(storeA.listAllLiveMediaPaths()).toEqual([]);
        }
        failPurgeAll = false;

        const recovered = await recoverMediaStorageOnStartup({
          getStore: () => storeA,
          fileBackend: backend,
        });

        expect(recovered.recoveredPendingPurge).toBe(true);
        expect(pendingPurge).toBe(false);
        expect(files.has(staleSpaceAPath)).toBe(false);
        expect(files.has(cachePathB)).toBe(true);
        expect(files.get(cachePathB)).toEqual(bytesB);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] migration retry preserves a concurrent durable repair completed during pending cache verification", async () => {
    const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 4, 8, 8]);
    const bytesAlt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 5, 9, 9]);
    const hash1 = createHash("sha256").update(bytes1).digest("hex");
    const hashAlt = createHash("sha256").update(bytesAlt).digest("hex");
    const cachePath = `file:///cache/${SPACE_A}/${hash1}.png`;
    const durablePath = `file:///document/${SPACE_A}/${hash1}.png`;
    const otherDurablePath = `file:///document/${SPACE_A}/${hashAlt}.png`;

    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r17-f4-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      storeA.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Pinned Article",
            author: null,
            canonicalUrl: "https://example.com/r17-f4",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "55555555-5555-4555-8555-555555555565",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![Hero](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r17-f4",
            extractedWith: "defuddle",
            capturedAt: NOW_ISO,
            syncSeq: 1,
            syncXid: 1,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: bytes1.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: NOW_ISO },
      );

      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(bytes1)],
      ]);
      const abort1 = new AbortController();
      let injectedCancel = false;
      let cacheReads = 0;
      let inRetry = false;
      let repairedDuringRetry = false;

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          if (!injectedCancel && path === durablePath) {
            storeB.updateDocumentMediaPath({
              documentId: DOC_OLD,
              mediaId: MEDIA_1,
              localPath: otherDurablePath,
              storageRoot: "document",
              byteSize: bytesAlt.byteLength,
              nowIso: NOW_ISO,
            });
            files.delete(durablePath);
            files.delete(otherDurablePath);
            return null;
          }
          if (!injectedCancel && path === cachePath) {
            cacheReads += 1;
            if (cacheReads === 3) {
              injectedCancel = true;
              abort1.abort();
            }
          }
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (inRetry && !repairedDuringRetry && path === cachePath) {
            repairedDuringRetry = true;
            files.set(durablePath, new Uint8Array(bytes1));
            storeB.updateDocumentMediaPath({
              documentId: DOC_OLD,
              mediaId: MEDIA_1,
              localPath: durablePath,
              storageRoot: "document",
              byteSize: bytes1.byteLength,
              nowIso: NOW_ISO,
            });
          }
          return snapshot;
        },
        downloadToPath: async () => {},
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, destPath, opts) => {
          if (inRetry) {
            throw new Error("ENOSPC");
          }
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(destPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const cancelled = await migratePinnedDocumentMedia({
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: backend,
        signal: abort1.signal,
        nowIso: NOW_ISO,
      });
      expect(cancelled.kind).toBe("cancelled");

      inRetry = true;
      const retried = await migratePinnedDocumentMedia({
        documentId: DOC_OLD,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: NOW_ISO,
      });

      expect(repairedDuringRetry).toBe(true);
      expect(retried.kind).toBe("ok");
      const rowAfter = storeA.listDocumentMedia(DOC_OLD)[0] ?? null;
      expect(rowAfter?.local_path).toBe(durablePath);
      expect(rowAfter?.storage_root).toBe("document");
      expect(rowAfter?.evicted_at).toBeNull();
      expect(files.has(durablePath)).toBe(true);
      expect(files.get(durablePath)).toEqual(bytes1);

      await drainPendingMediaDeletes(storeA, backend);
      expect(files.has(durablePath)).toBe(true);
      expect(files.get(durablePath)).toEqual(bytes1);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-5] startup pending purge protects current Space pending paths without stale async reads before purge", async () => {
    const bytesA = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 1, 2]);
    const bytesB = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 3, 4, 3, 4]);
    const bytesAlt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 5, 6]);
    const hashA = createHash("sha256").update(bytesA).digest("hex");
    const hashB = createHash("sha256").update(bytesB).digest("hex");
    const hashAlt = createHash("sha256").update(bytesAlt).digest("hex");
    const staleSpaceAPath = `file:///document/${SPACE_A}/${hashA}.png`;
    const cachePathB = `file:///cache/${SPACE_B}/${hashB}.png`;
    const durablePathB = `file:///document/${SPACE_B}/${hashB}.png`;
    const missingDurablePathB = `file:///document/${SPACE_B}/${hashAlt}.png`;

    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r18-f1-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const files = new Map<string, Uint8Array>([
        [staleSpaceAPath, new Uint8Array(bytesA)],
      ]);
      let pendingPurge = false;
      let failPurgeAll = true;
      let switchedDuringRead = false;

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (!switchedDuringRead && path === durablePathB) {
            switchedDuringRead = true;
            storeB.updateDocumentMediaPath({
              documentId: DOC_OLD,
              mediaId: MEDIA_1,
              localPath: missingDurablePathB,
              storageRoot: "document",
              byteSize: bytesAlt.byteLength,
              nowIso: NOW_ISO,
            });
          }
          return snapshot;
        },
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        markPendingMediaPurge: async () => {
          pendingPurge = true;
        },
        hasPendingMediaPurge: async () => pendingPurge,
        clearPendingMediaPurge: async () => {
          pendingPurge = false;
        },
        purgeUnreferencedMedia: async (livePaths) => {
          const removed: string[] = [];
          for (const path of Array.from(files.keys())) {
            if (!livePaths.has(path)) {
              files.delete(path);
              removed.push(path);
            }
          }
          return removed;
        },
        purgeAllMedia: async () => {
          if (failPurgeAll) {
            throw new Error("EIO");
          }
          files.clear();
        },
      };

      await performMobileSpaceSwitch({
        store: storeA,
        storage: createChunkedSecureStorage({
          async getItemAsync() {
            return null;
          },
          async setItemAsync() {},
          async deleteItemAsync() {},
        }),
        nextSpaceId: SPACE_B,
        purgeLocalMedia: async () => {
          await backend.markPendingMediaPurge?.();
          await backend.purgeAllMedia();
        },
        wipeAppGroup: () => true,
        clearProjectsSnapshot: () => true,
        force: true,
      }).catch(() => undefined);

      expect(pendingPurge).toBe(true);
      storeA.setActiveSpaceOwner(SPACE_B, USER_ID);
      storeA.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_B,
            title: "Space B Doc",
            author: null,
            canonicalUrl: "https://example.com/r18-f1",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "55555555-5555-4555-8555-555555555571",
            spaceId: SPACE_B,
            documentId: DOC_OLD,
            markdownContent: `![B](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r18-f1",
            extractedWith: "defuddle",
            capturedAt: NOW_ISO,
            syncSeq: 1,
            syncXid: 1,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });
      files.set(cachePathB, new Uint8Array(bytesB));
      files.set(durablePathB, new Uint8Array(bytesB));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_B,
          localPath: cachePathB,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: bytesB.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: NOW_ISO },
      );
      storeA.updateDocumentMediaPath({
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        localPath: durablePathB,
        storageRoot: "document",
        byteSize: bytesB.byteLength,
        nowIso: NOW_ISO,
      });
      failPurgeAll = false;

      const recovered = await recoverMediaStorageOnStartup({
        getStore: () => storeA,
        fileBackend: backend,
      });

      expect(switchedDuringRead).toBe(true);
      expect(recovered.recoveredPendingPurge).toBe(true);
      expect(pendingPurge).toBe(false);
      expect(files.has(staleSpaceAPath)).toBe(false);
      expect(files.has(cachePathB) || files.has(durablePathB)).toBe(true);
      expect(files.has(cachePathB)).toBe(true);
      expect(files.has(durablePathB)).toBe(true);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] drainPendingMediaDeletes never acknowledges a newer pending delete entry for the same path", async () => {
    const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7, 1, 7, 1]);
    const bytes2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 8, 2, 8, 2]);
    const hash1 = createHash("sha256").update(bytes1).digest("hex");
    const hash2 = createHash("sha256").update(bytes2).digest("hex");
    const cachePath1 = `file:///cache/${SPACE_A}/${hash1}.png`;
    const durablePath1 = `file:///document/${SPACE_A}/${hash1}.png`;
    const cachePath2 = `file:///cache/${SPACE_A}/${hash2}.png`;
    const durablePath2 = `file:///document/${SPACE_A}/${hash2}.png`;

    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r18-f2-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      storeA.applyDelta({
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Doc A",
            author: null,
            canonicalUrl: "https://example.com/r18-f2-a",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
          {
            id: DOC_NEW,
            spaceId: SPACE_A,
            title: "Doc B",
            author: null,
            canonicalUrl: "https://example.com/r18-f2-b",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "55555555-5555-4555-8555-555555555572",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![1](almetia-media:${MEDIA_1})\n\n![2](almetia-media:${MEDIA_2})`,
            contentHash: "snap-r18-f2-a",
            extractedWith: "defuddle",
            capturedAt: NOW_ISO,
            syncSeq: 1,
            syncXid: 1,
            deletedAt: null,
          },
          {
            id: "55555555-5555-4555-8555-555555555573",
            spaceId: SPACE_A,
            documentId: DOC_NEW,
            markdownContent: `![1](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r18-f2-b",
            extractedWith: "defuddle",
            capturedAt: NOW_ISO,
            syncSeq: 1,
            syncXid: 1,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
        captureEvents: [],
        learningEnrolments: [],
        reviewEvents: [],
      });

      const files = new Map<string, Uint8Array>([
        [cachePath1, new Uint8Array(bytes1)],
        [durablePath1, new Uint8Array(bytes1)],
        [cachePath2, new Uint8Array(bytes2)],
        [durablePath2, new Uint8Array(bytes2)],
      ]);
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: cachePath1,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: bytes1.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T00:00:01.000Z" },
      );
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_OLD,
          mediaId: MEDIA_2,
          spaceId: SPACE_A,
          localPath: cachePath2,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: bytes2.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T00:00:02.000Z" },
      );
      storeA.updateDocumentMediaPath({
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        localPath: durablePath1,
        storageRoot: "document",
        byteSize: bytes1.byteLength,
        nowIso: "2026-12-15T00:00:03.000Z",
      });
      storeA.updateDocumentMediaPath({
        documentId: DOC_OLD,
        mediaId: MEDIA_2,
        localPath: durablePath2,
        storageRoot: "document",
        byteSize: bytes2.byteLength,
        nowIso: "2026-12-15T00:00:04.000Z",
      });

      let adoptedDuringRead1 = false;
      let switchedDuringRead2 = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (!adoptedDuringRead1 && path === durablePath1) {
            adoptedDuringRead1 = true;
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_NEW,
                mediaId: MEDIA_1,
                spaceId: SPACE_A,
                localPath: cachePath1,
                storageRoot: "cache",
                mimeType: "image/png",
                byteSize: bytes1.byteLength,
                width: 10,
                height: 10,
              },
              { nowIso: "2026-12-15T00:00:05.000Z" },
            );
          } else if (
            adoptedDuringRead1 &&
            !switchedDuringRead2 &&
            path === durablePath2
          ) {
            switchedDuringRead2 = true;
            storeB.updateDocumentMediaPath({
              documentId: DOC_NEW,
              mediaId: MEDIA_1,
              localPath: durablePath1,
              storageRoot: "document",
              byteSize: bytes1.byteLength,
              nowIso: "2026-12-15T00:00:06.000Z",
            });
            files.delete(durablePath1);
          }
          return snapshot;
        },
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        sweepLeftoverMedia: async (livePaths) => {
          const swept: string[] = [];
          for (const path of Array.from(files.keys())) {
            if (!livePaths.has(path)) {
              files.delete(path);
              swept.push(path);
            }
          }
          return swept;
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const removed = await drainPendingMediaDeletes(storeA, backend);
      expect(adoptedDuringRead1).toBe(true);
      expect(switchedDuringRead2).toBe(true);
      expect(removed).toEqual([cachePath2]);
      expect(storeA.listPendingMediaDeletes()).toContain(cachePath1);
      expect(files.has(cachePath1)).toBe(true);

      const startup = await recoverMediaStorageOnStartup({
        getStore: () => storeA,
        fileBackend: backend,
      });
      expect(startup.deletedPaths).not.toContain(cachePath1);
      expect(startup.sweptPaths).not.toContain(cachePath1);
      expect(files.has(cachePath1)).toBe(true);
      expect(files.get(cachePath1)).toEqual(bytes1);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] preserves a pending recovery copy and live media files when verification hits a transient read error", async () => {
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, USER_ID);

    const bytes = new Uint8Array([137, 80, 78, 71, 61, 62, 63, 64]);
    const hash = sha256BytesHex(bytes);
    const cachePath = `file:///cache/${SPACE_A}/${hash}.png`;
    const durablePath = `file:///document/${SPACE_A}/${hash}.png`;
    const files = new Map<string, Uint8Array>([
      [cachePath, new Uint8Array(bytes)],
    ]);
    const DOC_EIO = "11111111-1111-4111-8111-111111119191";
    const MEDIA_EIO = "22222222-2222-4222-8222-222222229191";
    const SNAP_EIO = "33333333-3333-4333-8333-333333339191";
    const nowIso = "2026-12-15T01:05:00.000Z";

    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: DOC_EIO,
          spaceId: SPACE_A,
          kind: "web",
          title: "Read error recovery doc",
          author: null,
          canonicalUrl: "https://example.com/r19-eio",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: SNAP_EIO,
          documentId: DOC_EIO,
          spaceId: SPACE_A,
          markdownContent: `Body\n\n![Pic](almetia-media:${MEDIA_EIO})`,
          extractedWith: "defuddle",
          contentHash: "snap-r19-eio",
          capturedAt: nowIso,
          syncSeq: 2,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });
    store.upsertDocumentMediaCache(
      {
        documentId: DOC_EIO,
        mediaId: MEDIA_EIO,
        spaceId: SPACE_A,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: bytes.byteLength,
        width: 10,
        height: 10,
      },
      { nowIso },
    );
    store.updateDocumentMediaPath({
      documentId: DOC_EIO,
      mediaId: MEDIA_EIO,
      localPath: durablePath,
      storageRoot: "document",
      byteSize: bytes.byteLength,
      nowIso,
    });

    let readMode: "throw" | "null" | "ok" = "throw";
    const backend: MobileMediaFileBackend = {
      mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
        `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
      ensureSpaceMediaDir: async () => {},
      fileExists: async (path) => files.has(path),
      getFileSize: async (path) => files.get(path)?.byteLength ?? null,
      readFileBytes: async (path) => {
        if (path === cachePath && readMode === "throw") {
          throw new Error("EIO: transient I/O error");
        }
        if (path === cachePath && readMode === "null") {
          return null;
        }
        const existing = files.get(path);
        return existing === undefined ? null : new Uint8Array(existing);
      },
      downloadToPath: async () => {},
      deleteFileIfExists: async (path) => {
        files.delete(path);
      },
      purgeAllMedia: async () => {
        files.clear();
      },
    };

    const removedOnThrow = await drainPendingMediaDeletes(store, backend);
    expect(removedOnThrow).toEqual([]);
    expect(files.has(cachePath)).toBe(true);
    expect(store.listPendingMediaDeletes()).toContain(cachePath);

    readMode = "null";
    const removedOnNullWhileExisting = await drainPendingMediaDeletes(
      store,
      backend,
    );
    expect(removedOnNullWhileExisting).toEqual([]);
    expect(files.has(cachePath)).toBe(true);
    expect(store.listPendingMediaDeletes()).toContain(cachePath);

    readMode = "ok";
    const removedWhenHealthy = await drainPendingMediaDeletes(store, backend);
    expect(removedWhenHealthy).toEqual([]);
    expect(files.get(cachePath)).toEqual(bytes);
    expect(store.listPendingMediaDeletes()).toContain(cachePath);

    files.set(durablePath, new Uint8Array(bytes));
    const persistentReadErrorBackend: MobileMediaFileBackend = {
      ...backend,
      readFileBytes: async (path) => {
        if (path === durablePath) {
          throw new Error("EIO: persistent durable read error");
        }
        const existing = files.get(path);
        return existing === undefined ? null : new Uint8Array(existing);
      },
    };
    const pinResult = await migratePinnedDocumentMedia({
      spaceId: SPACE_A,
      sessionUserId: USER_ID,
      documentId: DOC_EIO,
      getStore: () => store,
      fileBackend: persistentReadErrorBackend,
      nowIso,
    });
    expect(pinResult.kind).toBe("storage_error");
    expect(files.get(durablePath)).toEqual(bytes);
    expect(store.listDocumentMedia(DOC_EIO)[0]?.local_path).toBe(durablePath);
    store.close();
  });

  test("[criterion:CACHE-4] older drain never deletes a repaired pending file whose entry_seq advanced while reading corrupt bytes", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r19-stale-drain-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);

      const validBytes = new Uint8Array([137, 80, 78, 71, 71, 72, 73, 74]);
      const corruptBytes = new Uint8Array([137, 80, 78, 71, 99, 98, 97, 96]);
      const validHash = sha256BytesHex(validBytes);
      const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
      const durableA = `file:///document/${SPACE_A}/${validHash}.png`;
      const durableB = `file:///document/${SPACE_A}/${validHash}-b.png`;
      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(corruptBytes)],
      ]);

      const DOC_A = "11111111-1111-4111-8111-111111119201";
      const DOC_B = "11111111-1111-4111-8111-111111119202";
      const MEDIA_SHARED = "22222222-2222-4222-8222-222222229201";
      const nowIso = "2026-12-15T01:10:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 4,
        hasMore: false,
        documents: [
          {
            id: DOC_A,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc A stale drain",
            author: null,
            canonicalUrl: "https://example.com/r19-a",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
          {
            id: DOC_B,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc B repaired cache",
            author: null,
            canonicalUrl: "https://example.com/r19-b",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339201",
            documentId: DOC_A,
            spaceId: SPACE_A,
            markdownContent: `Doc A\n\n![Img](almetia-media:${MEDIA_SHARED})`,
            extractedWith: "defuddle",
            contentHash: "snap-r19-a",
            capturedAt: nowIso,
            syncSeq: 3,
            deletedAt: null,
          },
          {
            id: "33333333-3333-4333-8333-333333339202",
            documentId: DOC_B,
            spaceId: SPACE_A,
            markdownContent: `Doc B\n\n![Img](almetia-media:${MEDIA_SHARED})`,
            extractedWith: "defuddle",
            contentHash: "snap-r19-b",
            capturedAt: nowIso,
            syncSeq: 4,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_A,
          mediaId: MEDIA_SHARED,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T01:10:01.000Z" },
      );
      storeA.updateDocumentMediaPath({
        documentId: DOC_A,
        mediaId: MEDIA_SHARED,
        localPath: durableA,
        storageRoot: "document",
        byteSize: validBytes.byteLength,
        nowIso: "2026-12-15T01:10:02.000Z",
      });

      const initialSeq =
        storeA.listPendingMediaDeleteEntries()[0]?.entry_seq ?? 0;
      expect(initialSeq).toBeGreaterThan(0);

      let interceptedCacheRead = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (!interceptedCacheRead && path === cachePath) {
            interceptedCacheRead = true;
            files.set(cachePath, new Uint8Array(validBytes));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_B,
                mediaId: MEDIA_SHARED,
                spaceId: SPACE_A,
                localPath: cachePath,
                storageRoot: "cache",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
                width: 10,
                height: 10,
              },
              { nowIso: "2026-12-15T01:10:03.000Z" },
            );
            files.set(durableB, new Uint8Array(validBytes));
            storeB.updateDocumentMediaPath({
              documentId: DOC_B,
              mediaId: MEDIA_SHARED,
              localPath: durableB,
              storageRoot: "document",
              byteSize: validBytes.byteLength,
              nowIso: "2026-12-15T01:10:04.000Z",
            });
            files.delete(durableB);
          }
          return snapshot;
        },
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        sweepLeftoverMedia: async (livePaths) => {
          const swept: string[] = [];
          for (const path of Array.from(files.keys())) {
            if (!livePaths.has(path)) {
              files.delete(path);
              swept.push(path);
            }
          }
          return swept;
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const recovered = await recoverMediaStorageOnStartup({
        getStore: () => storeA,
        fileBackend: backend,
      });

      expect(interceptedCacheRead).toBe(true);
      expect(recovered.deletedPaths).not.toContain(cachePath);
      expect(recovered.sweptPaths).not.toContain(cachePath);
      expect(files.has(cachePath)).toBe(true);
      expect(files.get(cachePath)).toEqual(validBytes);
      const survivingEntry = storeA
        .listPendingMediaDeleteEntries()
        .find((entry) => entry.local_path === cachePath);
      expect(survivingEntry).toBeDefined();
      expect(survivingEntry?.entry_seq ?? 0).toBeGreaterThan(initialSeq);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] Reader recount cleanup never deletes a repaired cache file queued for recovery by another connection", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r20-reader-cleanup-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);

      const validBytes = new Uint8Array([137, 80, 78, 71, 81, 82, 83, 84]);
      const corruptBytes = new Uint8Array([137, 80, 78, 71, 11, 12, 13, 14]);
      const validHash = sha256BytesHex(validBytes);
      const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
      const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(validBytes)],
      ]);

      const DOC_REC = "11111111-1111-4111-8111-111111119301";
      const MEDIA_REC = "22222222-2222-4222-8222-222222229301";
      const nowIso = "2026-12-15T02:10:00.000Z";
      const md = `Body\n\n![Img](almetia-media:${MEDIA_REC})`;

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_REC,
            spaceId: SPACE_A,
            kind: "web",
            title: "Reader cleanup race doc",
            author: null,
            canonicalUrl: "https://example.com/r20-reader-cleanup",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339301",
            documentId: DOC_REC,
            spaceId: SPACE_A,
            markdownContent: md,
            extractedWith: "defuddle",
            contentHash: "snap-r20-reader-cleanup",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_REC,
          mediaId: MEDIA_REC,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T02:10:01.000Z" },
      );

      let cacheReadCount = 0;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          if (path === cachePath) {
            cacheReadCount += 1;
            if (cacheReadCount === 1) {
              const first = new Uint8Array(files.get(path) ?? []);
              files.set(cachePath, new Uint8Array(corruptBytes));
              return first;
            }
            if (cacheReadCount === 2) {
              const corruptSnapshot = new Uint8Array(files.get(path) ?? []);
              files.set(cachePath, new Uint8Array(validBytes));
              files.set(durablePath, new Uint8Array(validBytes));
              storeB.updateDocumentMediaPath({
                documentId: DOC_REC,
                mediaId: MEDIA_REC,
                localPath: durablePath,
                storageRoot: "document",
                byteSize: validBytes.byteLength,
                nowIso: "2026-12-15T02:10:02.000Z",
              });
              files.delete(durablePath);
              return corruptSnapshot;
            }
          }
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Offline");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const projection = projectMarkdownToReaderText(md);
      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_REC,
        mediaSlots: projection.media,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: "2026-12-15T02:10:03.000Z",
      });

      expect(cacheReadCount).toBeGreaterThanOrEqual(2);
      expect(files.has(cachePath)).toBe(true);
      expect(files.get(cachePath)).toEqual(validBytes);
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.cachedCount).toBe(1);
        expect(result.failedCount).toBe(0);
      }
      expect(storeA.listDocumentMedia(DOC_REC)[0]?.local_path).toBe(cachePath);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] migration revert cleanup uses atomic entry_seq so concurrent durable repair and requeue survive", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r21-atomic-revert-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);

      const validBytes = new Uint8Array([137, 80, 78, 71, 91, 92, 93, 94]);
      const corruptBytes = new Uint8Array([137, 80, 78, 71, 21, 22, 23, 24]);
      const validHash = sha256BytesHex(validBytes);
      const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
      const targetPath = `file:///document/${SPACE_A}/${validHash}.png`;
      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(validBytes)],
      ]);

      const DOC_REV = "11111111-1111-4111-8111-111111119401";
      const MEDIA_REV = "22222222-2222-4222-8222-222222229401";
      const nowIso = "2026-12-15T02:20:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_REV,
            spaceId: SPACE_A,
            kind: "web",
            title: "Atomic revert seq doc",
            author: null,
            canonicalUrl: "https://example.com/r21-atomic-revert",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339401",
            documentId: DOC_REV,
            spaceId: SPACE_A,
            markdownContent: `Body\n\n![Img](almetia-media:${MEDIA_REV})`,
            extractedWith: "defuddle",
            contentHash: "snap-r21-atomic-revert",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_REV,
          mediaId: MEDIA_REV,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T02:20:01.000Z" },
      );

      let corruptedTargetAfterSwitch = false;
      let interleavedAfterRevert = false;
      let seqAfterA = 0;
      let seqAfterB = 0;
      const storeAProxy: LocalSpaceStore = {
        ...storeA,
        updateDocumentMediaPath(input, options) {
          const result = storeA.updateDocumentMediaPath(input, options);
          if (
            result &&
            input.storageRoot === "document" &&
            !corruptedTargetAfterSwitch
          ) {
            corruptedTargetAfterSwitch = true;
            files.set(targetPath, new Uint8Array(corruptBytes));
          } else if (
            result &&
            input.storageRoot === "cache" &&
            corruptedTargetAfterSwitch &&
            !interleavedAfterRevert
          ) {
            interleavedAfterRevert = true;
            seqAfterA = storeB.getPendingMediaDeleteEntrySeq(targetPath) ?? 0;
            files.set(targetPath, new Uint8Array(validBytes));
            const currentRow = storeB.listDocumentMedia(DOC_REV)[0];
            expect(currentRow?.local_path).toBe(cachePath);
            expect(
              storeB.updateDocumentMediaPath({
                documentId: DOC_REV,
                mediaId: MEDIA_REV,
                localPath: targetPath,
                storageRoot: "document",
                byteSize: validBytes.byteLength,
                expectedLocalPath: cachePath,
                expectedRevision: currentRow?.revision,
                nowIso: "2026-12-15T02:20:02.000Z",
              }),
            ).toBe(true);
            const durableRow = storeB.listDocumentMedia(DOC_REV)[0];
            expect(
              storeB.updateDocumentMediaPath({
                documentId: DOC_REV,
                mediaId: MEDIA_REV,
                localPath: cachePath,
                storageRoot: "cache",
                byteSize: validBytes.byteLength,
                expectedLocalPath: targetPath,
                expectedRevision: durableRow?.revision,
                allowDowngrade: true,
                nowIso: "2026-12-15T02:20:03.000Z",
              }),
            ).toBe(true);
            seqAfterB = storeB.getPendingMediaDeleteEntrySeq(targetPath) ?? 0;
            files.delete(cachePath);
          }
          return result;
        },
      };

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Offline");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, destPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(destPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_REV,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeAProxy,
        fileBackend: backend,
        nowIso,
      });

      expect(corruptedTargetAfterSwitch).toBe(true);
      expect(interleavedAfterRevert).toBe(true);
      expect(seqAfterB).toBeGreaterThan(seqAfterA);
      expect(result.kind).toBe("storage_error");
      expect(files.has(targetPath)).toBe(true);
      expect(files.get(targetPath)).toEqual(validBytes);
      expect(storeA.getPendingMediaDeleteEntrySeq(targetPath)).toBe(seqAfterB);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] cleanup never deletes a repaired file after another SQLite connection adopts it or removes its pending delete entry", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r22-atomic-guard-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);

      const validBytes = new Uint8Array([137, 80, 78, 71, 45, 46, 47, 48]);
      const corruptBytes = new Uint8Array([137, 80, 78, 71, 15, 16, 17, 18]);
      const validHash = sha256BytesHex(validBytes);
      const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
      const targetPath = `file:///document/${SPACE_A}/${validHash}.png`;
      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(validBytes)],
      ]);

      const DOC_A = "11111111-1111-4111-8111-111111119501";
      const DOC_B = "11111111-1111-4111-8111-111111119502";
      const MEDIA_GUARD = "22222222-2222-4222-8222-222222229501";
      const nowIso = "2026-12-15T02:40:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 4,
        hasMore: false,
        documents: [
          {
            id: DOC_A,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc A guard",
            author: null,
            canonicalUrl: "https://example.com/r22-a",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
          {
            id: DOC_B,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc B adopt",
            author: null,
            canonicalUrl: "https://example.com/r22-b",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339501",
            documentId: DOC_A,
            spaceId: SPACE_A,
            markdownContent: `Doc A\n\n![Img](almetia-media:${MEDIA_GUARD})`,
            extractedWith: "defuddle",
            contentHash: "snap-r22-a",
            capturedAt: nowIso,
            syncSeq: 3,
            deletedAt: null,
          },
          {
            id: "33333333-3333-4333-8333-333333339502",
            documentId: DOC_B,
            spaceId: SPACE_A,
            markdownContent: `Doc B\n\n![Img](almetia-media:${MEDIA_GUARD})`,
            extractedWith: "defuddle",
            contentHash: "snap-r22-b",
            capturedAt: nowIso,
            syncSeq: 4,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_A,
          mediaId: MEDIA_GUARD,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T02:40:01.000Z" },
      );

      let corruptedTargetAfterSwitch = false;
      let adoptedDuringCleanup = false;
      const storeAProxy: LocalSpaceStore = {
        ...storeA,
        updateDocumentMediaPath(input, options) {
          const result = storeA.updateDocumentMediaPath(input, options);
          if (
            result &&
            input.storageRoot === "document" &&
            !corruptedTargetAfterSwitch
          ) {
            corruptedTargetAfterSwitch = true;
            files.set(targetPath, new Uint8Array(corruptBytes));
          } else if (
            result &&
            input.storageRoot === "cache" &&
            corruptedTargetAfterSwitch &&
            !adoptedDuringCleanup
          ) {
            adoptedDuringCleanup = true;
            const seq = storeB.getPendingMediaDeleteEntrySeq(targetPath);
            if (seq !== null) {
              storeB.acknowledgeMediaDeletes([
                { localPath: targetPath, expectedEntrySeq: seq },
              ]);
            }
            files.set(targetPath, new Uint8Array(validBytes));
          }
          return result;
        },
      };

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Offline");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (sourcePath, destPath, opts) => {
          const bytes = files.get(sourcePath);
          if (bytes === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(bytes)) {
            throw new Error("Hash mismatch");
          }
          files.set(destPath, new Uint8Array(bytes));
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_A,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeAProxy,
        fileBackend: backend,
        nowIso,
      });

      expect(corruptedTargetAfterSwitch).toBe(true);
      expect(adoptedDuringCleanup).toBe(true);
      expect(result.kind).toBe("storage_error");
      expect(files.has(targetPath)).toBe(true);
      expect(files.get(targetPath)).toEqual(validBytes);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] cleanup, failed non-atomic download, and drain hold SQLite write locks across file unlink against concurrent connections and subprocesses", async () => {
    const validBytes = new Uint8Array([137, 80, 78, 71, 51, 52, 53, 54]);
    const corruptBytes = new Uint8Array([137, 80, 78, 71, 91, 92, 93, 94]);
    const validHash = sha256BytesHex(validBytes);
    const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
    const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
    const DOC_A = "11111111-1111-4111-8111-111111119601";
    const DOC_B = "11111111-1111-4111-8111-111111119602";
    const MEDIA_LOCK = "22222222-2222-4222-8222-222222229601";
    const nowIso = "2026-12-15T05:00:00.000Z";

    const seedSpace = (store: LocalSpaceStore) => {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 4,
        hasMore: false,
        documents: [
          {
            id: DOC_A,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc A lock",
            author: null,
            canonicalUrl: "https://example.com/r23-f1-a",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
          {
            id: DOC_B,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc B lock",
            author: null,
            canonicalUrl: "https://example.com/r23-f1-b",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339601",
            documentId: DOC_A,
            spaceId: SPACE_A,
            markdownContent: `Doc A\n\n![Img](almetia-media:${MEDIA_LOCK})`,
            extractedWith: "defuddle",
            contentHash: "snap-r23-f1-a",
            capturedAt: nowIso,
            syncSeq: 3,
            deletedAt: null,
          },
          {
            id: "33333333-3333-4333-8333-333333339602",
            documentId: DOC_B,
            spaceId: SPACE_A,
            markdownContent: `Doc B\n\n![Img](almetia-media:${MEDIA_LOCK})`,
            extractedWith: "defuddle",
            contentHash: "snap-r23-f1-b",
            capturedAt: nowIso,
            syncSeq: 4,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
    };

    {
      const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r23-f1-drain-"));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        seedSpace(storeA);
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_A,
            mediaId: MEDIA_LOCK,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T05:00:01.000Z" },
        );
        storeA.updateDocumentMediaPath({
          documentId: DOC_A,
          mediaId: MEDIA_LOCK,
          localPath: durablePath,
          storageRoot: "document",
          byteSize: validBytes.byteLength,
          nowIso: "2026-12-15T05:00:02.000Z",
        });

        const files = new Map<string, Uint8Array>([
          [cachePath, new Uint8Array(validBytes)],
          [durablePath, new Uint8Array(validBytes)],
        ]);
        let sameProcessAdoptBlocked = false;
        let childProcessAdoptBlocked = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {},
          deleteFileIfExists: async (path) => {
            if (path === cachePath) {
              try {
                storeB.upsertDocumentMediaCache(
                  {
                    documentId: DOC_B,
                    mediaId: MEDIA_LOCK,
                    spaceId: SPACE_A,
                    localPath: cachePath,
                    storageRoot: "cache",
                    mimeType: "image/png",
                    byteSize: validBytes.byteLength,
                    width: 10,
                    height: 10,
                  },
                  { nowIso: "2026-12-15T05:00:03.000Z" },
                );
              } catch {
                sameProcessAdoptBlocked = true;
              }
              const child = Bun.spawnSync(
                [
                  process.execPath,
                  "-e",
                  `
                    import { Database } from "bun:sqlite";
                    const db = new Database(process.argv[1]);
                    db.exec("BEGIN IMMEDIATE");
                    db.query("insert into document_media_cache (document_id, media_id, space_id, local_path, storage_root, mime_type, byte_size, width, height, evicted_at, last_accessed_at, revision) values (?, ?, ?, ?, 'cache', 'image/png', 8, 10, 10, null, '2026-12-15T05:00:03.000Z', 1)").run(process.argv[2], process.argv[3], process.argv[4], process.argv[5]);
                    db.exec("COMMIT");
                  `,
                  dbPath,
                  DOC_B,
                  MEDIA_LOCK,
                  SPACE_A,
                  cachePath,
                ],
                { stdout: "pipe", stderr: "pipe" },
              );
              childProcessAdoptBlocked = child.exitCode !== 0;
            }
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const removed = await drainPendingMediaDeletes(storeA, backend);
        expect(sameProcessAdoptBlocked).toBe(true);
        expect(childProcessAdoptBlocked).toBe(true);
        expect(removed).toEqual([cachePath]);
        expect(storeA.hasLiveMediaPathReference(cachePath)).toBe(false);
        expect(storeA.listPendingMediaDeletes()).not.toContain(cachePath);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    {
      const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r23-f1-cleanup-"));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        seedSpace(storeA);
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_A,
            mediaId: MEDIA_LOCK,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T05:00:01.000Z" },
        );
        const files = new Map<string, Uint8Array>([
          [cachePath, new Uint8Array(validBytes)],
        ]);
        let corruptedAfterSwitch = false;
        let adoptBlocked = false;
        const storeAProxy: LocalSpaceStore = {
          ...storeA,
          updateDocumentMediaPath(input, options) {
            const res = storeA.updateDocumentMediaPath(input, options);
            if (
              res &&
              input.storageRoot === "document" &&
              !corruptedAfterSwitch
            ) {
              corruptedAfterSwitch = true;
              files.set(durablePath, new Uint8Array(corruptBytes));
            }
            return res;
          },
        };
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {
            throw new Error("Offline");
          },
          atomicCopyStaging: true,
          copyFileVerified: async (src, dest) => {
            const b = files.get(src);
            if (b === undefined) throw new Error("ENOENT");
            files.set(dest, new Uint8Array(b));
            return { byteSize: b.byteLength };
          },
          deleteFileIfExists: async (path) => {
            if (path === durablePath) {
              try {
                storeB.upsertDocumentMediaCache(
                  {
                    documentId: DOC_B,
                    mediaId: MEDIA_LOCK,
                    spaceId: SPACE_A,
                    localPath: durablePath,
                    storageRoot: "document",
                    mimeType: "image/png",
                    byteSize: validBytes.byteLength,
                    width: 10,
                    height: 10,
                  },
                  { nowIso: "2026-12-15T05:00:04.000Z" },
                );
              } catch {
                adoptBlocked = true;
              }
            }
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const result = await migratePinnedDocumentMedia({
          documentId: DOC_A,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeAProxy,
          fileBackend: backend,
          nowIso,
        });
        expect(corruptedAfterSwitch).toBe(true);
        expect(adoptBlocked).toBe(true);
        expect(result.kind).toBe("storage_error");
        expect(storeA.hasLiveMediaPathReference(durablePath)).toBe(false);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    {
      const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r23-f1-download-"));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        seedSpace(storeA);
        const files = new Map<string, Uint8Array>();
        let adoptBlocked = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          atomicDownloadStaging: false,
          downloadToPath: async (_url, targetPath) => {
            files.set(targetPath, new Uint8Array(corruptBytes));
            throw new Error("network reset");
          },
          deleteFileIfExists: async (path) => {
            if (path === cachePath) {
              try {
                storeB.upsertDocumentMediaCache(
                  {
                    documentId: DOC_B,
                    mediaId: MEDIA_LOCK,
                    spaceId: SPACE_A,
                    localPath: cachePath,
                    storageRoot: "cache",
                    mimeType: "image/png",
                    byteSize: validBytes.byteLength,
                    width: 10,
                    height: 10,
                  },
                  { nowIso: "2026-12-15T05:00:05.000Z" },
                );
              } catch {
                adoptBlocked = true;
              }
            }
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        await ensureDocumentMediaCached({
          apiBaseUrl: "https://api.example.com",
          authToken: "token-1",
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          documentId: DOC_A,
          mediaSlots: [
            {
              id: "slot-1",
              mediaId: MEDIA_LOCK,
              anchorOffset: 0,
              alt: "Img",
              placement: "block",
              blockId: "b-0",
              afterBlockIndex: 0,
            },
          ],
          getStore: () => storeA,
          fileBackend: backend,
          nowIso,
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                items: [
                  {
                    mediaId: MEDIA_LOCK,
                    url: "https://cdn.example.com/img.png",
                    mimeType: "image/png",
                    byteSize: validBytes.byteLength,
                    contentHash: validHash,
                    width: 10,
                    height: 10,
                    expiresAt: "2026-12-16T00:00:00.000Z",
                  },
                ],
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
        });
        expect(adoptBlocked).toBe(true);
        expect(storeA.hasLiveMediaPathReference(cachePath)).toBe(false);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-4] [criterion:CACHE-5] startup recovery reads live and pending paths under one SQLite write lock across sweep and pending purge", async () => {
    const validBytes = new Uint8Array([137, 80, 78, 71, 61, 62, 63, 64]);
    const validHash = sha256BytesHex(validBytes);
    const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
    const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
    const DOC_A = "11111111-1111-4111-8111-111111119603";
    const DOC_B = "11111111-1111-4111-8111-111111119604";
    const MEDIA_STARTUP = "22222222-2222-4222-8222-222222229602";
    const nowIso = "2026-12-15T05:10:00.000Z";

    const seedSpace = (store: LocalSpaceStore) => {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 4,
        hasMore: false,
        documents: [
          {
            id: DOC_A,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc A startup",
            author: null,
            canonicalUrl: "https://example.com/r23-f2-a",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
          {
            id: DOC_B,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc B startup",
            author: null,
            canonicalUrl: "https://example.com/r23-f2-b",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339603",
            documentId: DOC_A,
            spaceId: SPACE_A,
            markdownContent: `Doc A\n\n![Img](almetia-media:${MEDIA_STARTUP})`,
            extractedWith: "defuddle",
            contentHash: "snap-r23-f2-a",
            capturedAt: nowIso,
            syncSeq: 3,
            deletedAt: null,
          },
          {
            id: "33333333-3333-4333-8333-333333339604",
            documentId: DOC_B,
            spaceId: SPACE_A,
            markdownContent: `Doc B\n\n![Img](almetia-media:${MEDIA_STARTUP})`,
            extractedWith: "defuddle",
            contentHash: "snap-r23-f2-b",
            capturedAt: nowIso,
            syncSeq: 4,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
    };

    {
      const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r23-f2-sweep-"));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        seedSpace(storeA);
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_A,
            mediaId: MEDIA_STARTUP,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T05:10:01.000Z" },
        );
        storeA.markDocumentMediaMissingOnDisk(
          DOC_A,
          [MEDIA_STARTUP],
          "2026-12-15T05:10:02.000Z",
        );

        const files = new Map<string, Uint8Array>([
          [cachePath, new Uint8Array(validBytes)],
        ]);
        let sweepAdoptBlocked = false;
        const storeAProxy: LocalSpaceStore = {
          ...storeA,
          listAllLiveMediaPaths() {
            const paths = storeA.listAllLiveMediaPaths();
            try {
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_B,
                  mediaId: MEDIA_STARTUP,
                  spaceId: SPACE_A,
                  localPath: cachePath,
                  storageRoot: "cache",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 10,
                  height: 10,
                },
                { nowIso: "2026-12-15T05:10:03.000Z" },
              );
            } catch {}
            return paths;
          },
        };
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {},
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          sweepLeftoverMedia: async (livePaths) => {
            try {
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_B,
                  mediaId: MEDIA_STARTUP,
                  spaceId: SPACE_A,
                  localPath: cachePath,
                  storageRoot: "cache",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 10,
                  height: 10,
                },
                { nowIso: "2026-12-15T05:10:04.000Z" },
              );
            } catch {
              sweepAdoptBlocked = true;
            }
            const swept: string[] = [];
            for (const path of Array.from(files.keys())) {
              if (!livePaths.has(path)) {
                files.delete(path);
                swept.push(path);
              }
            }
            return swept;
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const recovered = await recoverMediaStorageOnStartup({
          getStore: () => storeAProxy,
          fileBackend: backend,
        });
        expect(sweepAdoptBlocked).toBe(true);
        expect(recovered.sweptPaths).not.toContain(cachePath);
        expect(files.has(cachePath)).toBe(true);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    {
      const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r23-f2-purge-"));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        seedSpace(storeA);
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_A,
            mediaId: MEDIA_STARTUP,
            spaceId: SPACE_A,
            localPath: durablePath,
            storageRoot: "document",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T05:10:01.000Z" },
        );

        const files = new Map<string, Uint8Array>([
          [durablePath, new Uint8Array(validBytes)],
        ]);
        let purgeMarker = true;
        let purgeQueueBlocked = false;
        const storeAProxy: LocalSpaceStore = {
          ...storeA,
          listPendingMediaDeleteEntries() {
            const entries = storeA.listPendingMediaDeleteEntries();
            try {
              storeB.markDocumentMediaMissingOnDisk(
                DOC_A,
                [MEDIA_STARTUP],
                "2026-12-15T05:10:02.000Z",
              );
            } catch {}
            return entries;
          },
        };
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {},
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          hasPendingMediaPurge: async () => purgeMarker,
          clearPendingMediaPurge: async () => {
            purgeMarker = false;
          },
          purgeUnreferencedMedia: async (livePaths) => {
            try {
              storeB.markDocumentMediaMissingOnDisk(
                DOC_A,
                [MEDIA_STARTUP],
                "2026-12-15T05:10:03.000Z",
              );
            } catch {
              purgeQueueBlocked = true;
            }
            const swept: string[] = [];
            for (const path of Array.from(files.keys())) {
              if (!livePaths.has(path)) {
                files.delete(path);
                swept.push(path);
              }
            }
            return swept;
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const recovered = await recoverMediaStorageOnStartup({
          getStore: () => storeAProxy,
          fileBackend: backend,
        });
        expect(purgeQueueBlocked).toBe(true);
        expect(recovered.recoveredPendingPurge).toBe(true);
        expect(files.has(durablePath)).toBe(true);
        expect(files.get(durablePath)).toEqual(validBytes);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-4] migration never retries cleanup of a previously committed alternate path as uncommitted_write", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r23-f3-alt-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);

      const validBytes = new Uint8Array([137, 80, 78, 71, 71, 72, 73, 74]);
      const altValidBytes = new Uint8Array([137, 80, 78, 71, 75, 76, 77, 78]);
      const altCorruptBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
      const validHash = sha256BytesHex(validBytes);
      const altHash = sha256BytesHex(altValidBytes);
      const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
      const targetPath = `file:///document/${SPACE_A}/${validHash}.png`;
      const altPath = `file:///document/${SPACE_A}/${altHash}.png`;
      const DOC_ALT = "11111111-1111-4111-8111-111111119605";
      const MEDIA_ALT = "22222222-2222-4222-8222-222222229603";
      const nowIso = "2026-12-15T05:20:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_ALT,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Alt",
            author: null,
            canonicalUrl: "https://example.com/r23-f3",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339605",
            documentId: DOC_ALT,
            spaceId: SPACE_A,
            markdownContent: `Doc Alt\n\n![Img](almetia-media:${MEDIA_ALT})`,
            extractedWith: "defuddle",
            contentHash: "snap-r23-f3",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_ALT,
          mediaId: MEDIA_ALT,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T05:20:01.000Z" },
      );

      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(validBytes)],
        [altPath, new Uint8Array(altCorruptBytes)],
      ]);

      let switchedToAlt = false;
      let bumpedAltRev = false;
      let repairedAltAfterRevert = false;
      const storeAProxy: LocalSpaceStore = {
        ...storeA,
        updateDocumentMediaPath(input, options) {
          if (
            switchedToAlt &&
            !bumpedAltRev &&
            input.localPath === targetPath &&
            input.expectedLocalPath === altPath
          ) {
            bumpedAltRev = true;
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_ALT,
                mediaId: MEDIA_ALT,
                spaceId: SPACE_A,
                localPath: altPath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: altValidBytes.byteLength,
                width: 10,
                height: 10,
              },
              { nowIso: "2026-12-15T05:20:03.000Z" },
            );
          }
          const result = storeA.updateDocumentMediaPath(input, options);
          if (
            result &&
            !switchedToAlt &&
            input.localPath === targetPath &&
            input.storageRoot === "document"
          ) {
            switchedToAlt = true;
            storeB.updateDocumentMediaPath({
              documentId: DOC_ALT,
              mediaId: MEDIA_ALT,
              localPath: altPath,
              storageRoot: "document",
              byteSize: altValidBytes.byteLength,
              nowIso: "2026-12-15T05:20:02.000Z",
            });
          } else if (
            result &&
            bumpedAltRev &&
            !repairedAltAfterRevert &&
            input.localPath === cachePath &&
            input.expectedLocalPath === altPath
          ) {
            repairedAltAfterRevert = true;
            const seq = storeB.getPendingMediaDeleteEntrySeq(altPath);
            if (seq !== null) {
              storeB.acknowledgeMediaDeletes([
                { localPath: altPath, expectedEntrySeq: seq },
              ]);
            }
            files.set(altPath, new Uint8Array(altValidBytes));
          }
          return result;
        },
      };

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {
          throw new Error("Offline");
        },
        atomicCopyStaging: true,
        copyFileVerified: async (src, dest, opts) => {
          const b = files.get(src);
          if (b === undefined) throw new Error("ENOENT");
          if (opts?.verifyBytes !== undefined && !opts.verifyBytes(b)) {
            throw new Error("Hash mismatch");
          }
          files.set(dest, new Uint8Array(b));
          return { byteSize: b.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_ALT,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeAProxy,
        fileBackend: backend,
        nowIso,
      });

      expect(switchedToAlt).toBe(true);
      expect(bumpedAltRev).toBe(true);
      expect(repairedAltAfterRevert).toBe(true);
      expect(result.kind).toBe("storage_error");
      expect(files.has(altPath)).toBe(true);
      expect(files.get(altPath)).toEqual(altValidBytes);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] Reader recount and durable verification never stamp verified bytes onto a newer SQLite revision", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r23-f4-rev-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);

      const validBytes = new Uint8Array([137, 80, 78, 71, 81, 82, 83, 84]);
      const corruptBytes = new Uint8Array([137, 80, 78, 71, 11, 12, 13, 14]);
      const validHash = sha256BytesHex(validBytes);
      const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
      const DOC_REV = "11111111-1111-4111-8111-111111119606";
      const MEDIA_REV = "22222222-2222-4222-8222-222222229604";
      const nowIso = "2026-12-15T05:30:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_REV,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Rev",
            author: null,
            canonicalUrl: "https://example.com/r23-f4",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339606",
            documentId: DOC_REV,
            spaceId: SPACE_A,
            markdownContent: `Doc Rev\n\n![Img](almetia-media:${MEDIA_REV})`,
            extractedWith: "defuddle",
            contentHash: "snap-r23-f4",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_REV,
          mediaId: MEDIA_REV,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T05:30:01.000Z" },
      );

      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(validBytes)],
      ]);
      let readCount = 0;
      let mutatedDuringRecount = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (path === cachePath) {
            readCount += 1;
            if (readCount === 3 && !mutatedDuringRecount) {
              mutatedDuringRecount = true;
              files.set(cachePath, new Uint8Array(corruptBytes));
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_REV,
                  mediaId: MEDIA_REV,
                  spaceId: SPACE_A,
                  localPath: cachePath,
                  storageRoot: "cache",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 10,
                  height: 10,
                },
                { nowIso: "2026-12-15T05:30:02.000Z" },
              );
            }
          }
          return snapshot;
        },
        downloadToPath: async () => {
          throw new Error("Offline");
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await ensureDocumentMediaCached({
        apiBaseUrl: "https://api.example.com",
        authToken: "",
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        documentId: DOC_REV,
        mediaSlots: [
          {
            id: "slot-1",
            mediaId: MEDIA_REV,
            anchorOffset: 0,
            alt: "Img",
            placement: "block",
            blockId: "b-0",
            afterBlockIndex: 0,
          },
        ],
        getStore: () => storeA,
        fileBackend: backend,
        nowIso,
      });

      expect(mutatedDuringRecount).toBe(true);
      if (result.kind === "ok") {
        expect(result.cachedCount).toBe(0);
      } else {
        expect(result.kind).toBe("auth_required");
      }
      expect(storeA.listDocumentMedia(DOC_REV)[0]?.local_path).toBeNull();

      const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
      files.set(durablePath, new Uint8Array(validBytes));
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_REV,
          mediaId: MEDIA_REV,
          spaceId: SPACE_A,
          localPath: durablePath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T05:30:03.000Z" },
      );
      let mutatedDurableDuringRead = false;
      const durableBackend: MobileMediaFileBackend = {
        ...backend,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (path === durablePath && !mutatedDurableDuringRead) {
            mutatedDurableDuringRead = true;
            files.set(durablePath, new Uint8Array(corruptBytes));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_REV,
                mediaId: MEDIA_REV,
                spaceId: SPACE_A,
                localPath: durablePath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
                width: 10,
                height: 10,
              },
              { nowIso: "2026-12-15T05:30:04.000Z" },
            );
          }
          return snapshot;
        },
      };
      const durableResult = await migratePinnedDocumentMedia({
        documentId: DOC_REV,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: durableBackend,
        nowIso,
      });
      expect(mutatedDurableDuringRead).toBe(true);
      expect(durableResult.kind).toBe("storage_error");
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] evicted recovery never overwrites a concurrent durable repair or returns ok after the queued copy vanishes", async () => {
    const oldBytes = new Uint8Array([137, 80, 78, 71, 21, 22, 23, 24]);
    const newBytes = new Uint8Array([137, 80, 78, 71, 31, 32, 33, 34]);
    const oldHash = sha256BytesHex(oldBytes);
    const newHash = sha256BytesHex(newBytes);
    const oldDocPath = `file:///document/${SPACE_A}/${oldHash}.png`;
    const newDocPath = `file:///document/${SPACE_A}/${newHash}.png`;
    const DOC_EV = "11111111-1111-4111-8111-111111119607";
    const MEDIA_EV = "22222222-2222-4222-8222-222222229605";
    const nowIso = "2026-12-15T05:40:00.000Z";

    const seedEvicted = (store: LocalSpaceStore) => {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_EV,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Evicted",
            author: null,
            canonicalUrl: "https://example.com/r23-f5",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339607",
            documentId: DOC_EV,
            spaceId: SPACE_A,
            markdownContent: `Doc Evicted\n\n![Img](almetia-media:${MEDIA_EV})`,
            extractedWith: "defuddle",
            contentHash: "snap-r23-f5",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      store.upsertDocumentMediaCache(
        {
          documentId: DOC_EV,
          mediaId: MEDIA_EV,
          spaceId: SPACE_A,
          localPath: oldDocPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: oldBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T05:40:01.000Z" },
      );
      store.markDocumentMediaMissingOnDisk(
        DOC_EV,
        [MEDIA_EV],
        "2026-12-15T05:40:02.000Z",
      );
    };

    {
      const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r23-f5-repair-"));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        seedEvicted(storeA);
        const files = new Map<string, Uint8Array>([
          [oldDocPath, new Uint8Array(oldBytes)],
          [newDocPath, new Uint8Array(newBytes)],
        ]);
        let repairedDuringRead = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            const snapshot =
              existing === undefined ? null : new Uint8Array(existing);
            if (path === oldDocPath && !repairedDuringRead) {
              repairedDuringRead = true;
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_EV,
                  mediaId: MEDIA_EV,
                  spaceId: SPACE_A,
                  localPath: newDocPath,
                  storageRoot: "document",
                  mimeType: "image/png",
                  byteSize: newBytes.byteLength,
                  width: 10,
                  height: 10,
                },
                { nowIso: "2026-12-15T05:40:03.000Z" },
              );
              files.delete(oldDocPath);
            }
            return snapshot;
          },
          downloadToPath: async () => {},
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const result = await migratePinnedDocumentMedia({
          documentId: DOC_EV,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeA,
          fileBackend: backend,
          nowIso,
        });

        expect(repairedDuringRead).toBe(true);
        expect(result.kind).toBe("ok");
        const finalRow = storeA.listDocumentMedia(DOC_EV)[0];
        expect(finalRow?.local_path).toBe(newDocPath);
        expect(finalRow?.storage_root).toBe("document");
        expect(finalRow?.evicted_at).toBeNull();
        expect(files.has(newDocPath)).toBe(true);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    {
      const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r23-f5-vanish-"));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        seedEvicted(storeA);
        const files = new Map<string, Uint8Array>([
          [oldDocPath, new Uint8Array(oldBytes)],
        ]);
        let vanishedDuringRead = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            const snapshot =
              existing === undefined ? null : new Uint8Array(existing);
            if (path === oldDocPath && !vanishedDuringRead) {
              vanishedDuringRead = true;
              files.delete(oldDocPath);
            }
            return snapshot;
          },
          downloadToPath: async () => {},
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const result = await migratePinnedDocumentMedia({
          documentId: DOC_EV,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeA,
          fileBackend: backend,
          nowIso,
        });

        expect(vanishedDuringRead).toBe(true);
        expect(result.kind).toBe("storage_error");
        expect(storeA.listDocumentMedia(DOC_EV)[0]?.local_path).toBeNull();
      } finally {
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] Reader adoption, promotion, and pinned download preserve a concurrent alternate durable repair instead of overwriting or deleting it", async () => {
    const oldBytes = new Uint8Array([137, 80, 78, 71, 41, 42, 43, 44]);
    const repairBytes = new Uint8Array([137, 80, 78, 71, 55, 56, 57, 58]);
    const oldHash = sha256BytesHex(oldBytes);
    const repairHash = sha256BytesHex(repairBytes);
    const cachePath = `file:///cache/${SPACE_A}/${oldHash}.png`;
    const durablePath = `file:///document/${SPACE_A}/${oldHash}.png`;
    const repairPath = `file:///document/${SPACE_A}/${repairHash}.png`;
    const DOC_A = "11111111-1111-4111-8111-111111119701";
    const DOC_B = "11111111-1111-4111-8111-111111119702";
    const MEDIA_R24 = "22222222-2222-4222-8222-222222229701";
    const nowIso = "2026-12-15T06:00:00.000Z";

    for (const scenario of [
      "adopt",
      "adopt_durable",
      "promote",
      "pinned_download",
    ] as const) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r24-f1-${scenario}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        storeA.applyDelta({
          cursorXid: 1,
          cursorSeq: 4,
          hasMore: false,
          documents: [
            {
              id: DOC_A,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc A",
              author: null,
              canonicalUrl: `https://example.com/r24-f1-${scenario}-a`,
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              updatedAt: nowIso,
              deletedAt: null,
            },
            {
              id: DOC_B,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc B",
              author: null,
              canonicalUrl: `https://example.com/r24-f1-${scenario}-b`,
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 2,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "33333333-3333-4333-8333-333333339701",
              documentId: DOC_A,
              spaceId: SPACE_A,
              markdownContent: `Doc A\n\n![Img](almetia-media:${MEDIA_R24})`,
              extractedWith: "defuddle",
              contentHash: "snap-r24-f1-a",
              capturedAt: nowIso,
              syncSeq: 3,
              deletedAt: null,
            },
            {
              id: "33333333-3333-4333-8333-333333339702",
              documentId: DOC_B,
              spaceId: SPACE_A,
              markdownContent: `Doc B\n\n![Img](almetia-media:${MEDIA_R24})`,
              extractedWith: "defuddle",
              contentHash: "snap-r24-f1-b",
              capturedAt: nowIso,
              syncSeq: 4,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });

        const files = new Map<string, Uint8Array>([
          [repairPath, new Uint8Array(repairBytes)],
        ]);
        if (
          scenario === "adopt" ||
          scenario === "adopt_durable" ||
          scenario === "promote"
        ) {
          const seedPath =
            scenario === "adopt_durable" ? durablePath : cachePath;
          const seedRoot = scenario === "adopt_durable" ? "document" : "cache";
          files.set(seedPath, new Uint8Array(oldBytes));
          storeA.upsertDocumentMediaCache(
            {
              documentId: DOC_B,
              mediaId: MEDIA_R24,
              spaceId: SPACE_A,
              localPath: seedPath,
              storageRoot: seedRoot,
              mimeType: "image/png",
              byteSize: oldBytes.byteLength,
              width: 10,
              height: 10,
            },
            { nowIso: "2026-12-15T06:00:01.000Z" },
          );
          storeA.markDocumentMediaMissingOnDisk(
            DOC_B,
            [MEDIA_R24],
            "2026-12-15T06:00:02.000Z",
          );
        }
        if (scenario === "promote" || scenario === "pinned_download") {
          storeA.pinDocumentOffline(DOC_A, SPACE_A, "2026-12-15T06:00:02.500Z");
        }

        let injectedRepair = false;
        const storeAProxy: LocalSpaceStore = {
          ...storeA,
          upsertDocumentMediaCache(media, opts) {
            if (!injectedRepair && media.documentId === DOC_A) {
              injectedRepair = true;
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_A,
                  mediaId: MEDIA_R24,
                  spaceId: SPACE_A,
                  localPath: repairPath,
                  storageRoot: "document",
                  mimeType: "image/png",
                  byteSize: repairBytes.byteLength,
                  width: 10,
                  height: 10,
                },
                { nowIso: "2026-12-15T06:00:03.000Z", pinDocument: true },
              );
            }
            return storeA.upsertDocumentMediaCache(media, opts);
          },
        };

        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          atomicDownloadStaging: true,
          downloadToPath: async (_url, targetPath) => {
            files.set(targetPath, new Uint8Array(oldBytes));
          },
          atomicCopyStaging: true,
          copyFileVerified: async (src, dest) => {
            const b = files.get(src);
            if (b === undefined) throw new Error("ENOENT");
            files.set(dest, new Uint8Array(b));
            return { byteSize: b.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const result = await ensureDocumentMediaCached({
          apiBaseUrl: "https://api.example.com",
          authToken: scenario === "pinned_download" ? "token-r24" : "",
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          documentId: DOC_A,
          mediaSlots: [
            {
              id: "slot-1",
              mediaId: MEDIA_R24,
              anchorOffset: 0,
              alt: "Img",
              placement: "block",
              blockId: "b-0",
              afterBlockIndex: 0,
            },
          ],
          getStore: () => storeAProxy,
          fileBackend: backend,
          nowIso,
          ...(scenario === "pinned_download"
            ? {
                fetchFn: async () =>
                  new Response(
                    JSON.stringify({
                      items: [
                        {
                          mediaId: MEDIA_R24,
                          url: "https://cdn.example.com/r24.png",
                          mimeType: "image/png",
                          byteSize: oldBytes.byteLength,
                          contentHash: oldHash,
                          width: 10,
                          height: 10,
                          expiresAt: "2026-12-16T00:00:00.000Z",
                        },
                      ],
                    }),
                    {
                      status: 200,
                      headers: { "content-type": "application/json" },
                    },
                  ),
              }
            : {}),
        });

        expect(injectedRepair).toBe(true);
        expect(result.kind).toBe("ok");
        const finalRow = storeA.listDocumentMedia(DOC_A)[0];
        expect(finalRow?.local_path).toBe(repairPath);
        expect(finalRow?.storage_root).toBe("document");
        expect(finalRow?.evicted_at).toBeNull();
        expect(files.has(repairPath)).toBe(true);
        expect(files.get(repairPath)).toEqual(repairBytes);
        expect(storeA.listPendingMediaDeletes()).not.toContain(repairPath);
        if (scenario !== "adopt" && scenario !== "adopt_durable") {
          expect(files.has(durablePath)).toBe(false);
        }
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-4] active write handle remembers a concurrent commit and suppresses uncommitted_write cleanup", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r24-f2-handle-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([137, 80, 78, 71, 61, 62, 63, 64]);
      const altBytes = new Uint8Array([137, 80, 78, 71, 65, 66, 67, 68]);
      const validHash = sha256BytesHex(validBytes);
      const altHash = sha256BytesHex(altBytes);
      const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
      const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
      const altPath = `file:///document/${SPACE_A}/${altHash}.png`;
      const DOC_1 = "11111111-1111-4111-8111-111111119703";
      const DOC_2 = "11111111-1111-4111-8111-111111119704";
      const MEDIA_H = "22222222-2222-4222-8222-222222229702";
      const nowIso = "2026-12-15T06:10:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 4,
        hasMore: false,
        documents: [
          {
            id: DOC_1,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc 1",
            author: null,
            canonicalUrl: "https://example.com/r24-f2-1",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
          {
            id: DOC_2,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc 2",
            author: null,
            canonicalUrl: "https://example.com/r24-f2-2",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339703",
            documentId: DOC_1,
            spaceId: SPACE_A,
            markdownContent: `Doc 1\n\n![Img](almetia-media:${MEDIA_H})`,
            extractedWith: "defuddle",
            contentHash: "snap-r24-f2-1",
            capturedAt: nowIso,
            syncSeq: 3,
            deletedAt: null,
          },
          {
            id: "33333333-3333-4333-8333-333333339704",
            documentId: DOC_2,
            spaceId: SPACE_A,
            markdownContent: `Doc 2\n\n![Img](almetia-media:${MEDIA_H})`,
            extractedWith: "defuddle",
            contentHash: "snap-r24-f2-2",
            capturedAt: nowIso,
            syncSeq: 4,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      for (const docId of [DOC_1, DOC_2]) {
        storeA.upsertDocumentMediaCache(
          {
            documentId: docId,
            mediaId: MEDIA_H,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T06:10:01.000Z" },
        );
      }

      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(validBytes)],
        [altPath, new Uint8Array(altBytes)],
      ]);

      let enteredFirstCopy = (): void => {};
      const firstCopyPaused = new Promise<void>((resolve) => {
        enteredFirstCopy = resolve;
      });
      let resumeFirstCopy = (): void => {};
      const firstCopyGate = new Promise<void>((resolve) => {
        resumeFirstCopy = resolve;
      });
      let copyCount = 0;

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {},
        atomicCopyStaging: true,
        copyFileVerified: async (src, dest) => {
          const b = files.get(src);
          if (b === undefined) throw new Error("ENOENT");
          files.set(dest, new Uint8Array(b));
          copyCount += 1;
          if (copyCount === 1) {
            enteredFirstCopy();
            await firstCopyGate;
          }
          return { byteSize: b.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const migration1 = migratePinnedDocumentMedia({
        documentId: DOC_1,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso,
      });

      await firstCopyPaused;

      const migration2 = await migratePinnedDocumentMedia({
        documentId: DOC_2,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeB,
        fileBackend: backend,
        nowIso,
      });
      expect(migration2.kind).toBe("ok");

      storeB.updateDocumentMediaPath({
        documentId: DOC_2,
        mediaId: MEDIA_H,
        localPath: altPath,
        storageRoot: "document",
        byteSize: altBytes.byteLength,
        nowIso: "2026-12-15T06:10:02.000Z",
      });
      storeB.updateDocumentMediaPath({
        documentId: DOC_1,
        mediaId: MEDIA_H,
        localPath: altPath,
        storageRoot: "document",
        byteSize: altBytes.byteLength,
        nowIso: "2026-12-15T06:10:02.500Z",
      });
      const seq = storeB.getPendingMediaDeleteEntrySeq(durablePath);
      if (seq !== null) {
        storeB.acknowledgeMediaDeletes([
          { localPath: durablePath, expectedEntrySeq: seq },
        ]);
      }
      files.set(durablePath, new Uint8Array(validBytes));

      resumeFirstCopy();
      const res1 = await migration1;
      expect(res1.kind).toBe("ok");
      expect(files.has(durablePath)).toBe(true);
      expect(files.get(durablePath)).toEqual(validBytes);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] recoverVanishedMigrationRow requires matching SQLite revision after durable byte verification", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r24-f3-recover-rev-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([137, 80, 78, 71, 71, 72, 73, 74]);
      const corruptBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
      const validHash = sha256BytesHex(validBytes);
      const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
      const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
      const DOC_REC = "11111111-1111-4111-8111-111111119705";
      const MEDIA_REC = "22222222-2222-4222-8222-222222229703";
      const nowIso = "2026-12-15T06:20:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_REC,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Recover Rev",
            author: null,
            canonicalUrl: "https://example.com/r24-f3",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339705",
            documentId: DOC_REC,
            spaceId: SPACE_A,
            markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_REC})`,
            extractedWith: "defuddle",
            contentHash: "snap-r24-f3",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_REC,
          mediaId: MEDIA_REC,
          spaceId: SPACE_A,
          localPath: cachePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T06:20:01.000Z" },
      );

      const files = new Map<string, Uint8Array>([
        [cachePath, new Uint8Array(validBytes)],
      ]);

      let falseDurableExistsRemaining = 0;
      let bumpedBeforeRevert = false;
      let mutatedDuringRecoveryRead = false;
      const storeAProxy: LocalSpaceStore = {
        ...storeA,
        updateDocumentMediaPath(input, options) {
          if (
            input.storageRoot === "cache" &&
            input.expectedLocalPath === durablePath &&
            !bumpedBeforeRevert
          ) {
            bumpedBeforeRevert = true;
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_REC,
                mediaId: MEDIA_REC,
                spaceId: SPACE_A,
                localPath: durablePath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
                width: 10,
                height: 10,
              },
              { nowIso: "2026-12-15T06:20:02.000Z" },
            );
          }
          const res = storeA.updateDocumentMediaPath(input, options);
          if (res && input.storageRoot === "document") {
            falseDurableExistsRemaining = 2;
          }
          return res;
        },
      };

      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => {
          if (path === durablePath && falseDurableExistsRemaining > 0) {
            falseDurableExistsRemaining -= 1;
            return false;
          }
          return files.has(path);
        },
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (
            path === durablePath &&
            bumpedBeforeRevert &&
            !mutatedDuringRecoveryRead
          ) {
            mutatedDuringRecoveryRead = true;
            files.set(durablePath, new Uint8Array(corruptBytes));
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_REC,
                mediaId: MEDIA_REC,
                spaceId: SPACE_A,
                localPath: durablePath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
                width: 10,
                height: 10,
              },
              { nowIso: "2026-12-15T06:20:03.000Z" },
            );
          }
          return snapshot;
        },
        downloadToPath: async () => {},
        atomicCopyStaging: true,
        copyFileVerified: async (src, dest) => {
          const b = files.get(src);
          if (b === undefined) throw new Error("ENOENT");
          files.set(dest, new Uint8Array(b));
          return { byteSize: b.byteLength };
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_REC,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeAProxy,
        fileBackend: backend,
        nowIso,
      });

      expect(bumpedBeforeRevert).toBe(true);
      expect(mutatedDuringRecoveryRead).toBe(true);
      expect(result.kind).toBe("storage_error");
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] evicted recovery returns storage_error when queued source vanishes before read or hits a transient first-read error", async () => {
    const validBytes = new Uint8Array([137, 80, 78, 71, 81, 82, 83, 84]);
    const validHash = sha256BytesHex(validBytes);
    const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
    const DOC_EV4 = "11111111-1111-4111-8111-111111119706";
    const MEDIA_EV4 = "22222222-2222-4222-8222-222222229704";
    const nowIso = "2026-12-15T06:30:00.000Z";

    for (const mode of ["vanish_before_read", "first_read_eio"] as const) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r24-f4-${mode}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const store = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store.initSchema();
        store.setActiveSpaceOwner(SPACE_A, USER_ID);
        store.applyDelta({
          cursorXid: 1,
          cursorSeq: 2,
          hasMore: false,
          documents: [
            {
              id: DOC_EV4,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc Ev4",
              author: null,
              canonicalUrl: `https://example.com/r24-f4-${mode}`,
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "33333333-3333-4333-8333-333333339706",
              documentId: DOC_EV4,
              spaceId: SPACE_A,
              markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_EV4})`,
              extractedWith: "defuddle",
              contentHash: "snap-r24-f4",
              capturedAt: nowIso,
              syncSeq: 2,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });
        store.upsertDocumentMediaCache(
          {
            documentId: DOC_EV4,
            mediaId: MEDIA_EV4,
            spaceId: SPACE_A,
            localPath: durablePath,
            storageRoot: "document",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T06:30:01.000Z" },
        );
        store.markDocumentMediaMissingOnDisk(
          DOC_EV4,
          [MEDIA_EV4],
          "2026-12-15T06:30:02.000Z",
        );

        const files = new Map<string, Uint8Array>([
          [durablePath, new Uint8Array(validBytes)],
        ]);
        let triggered = false;
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => {
            const exists = files.has(path);
            if (
              mode === "vanish_before_read" &&
              path === durablePath &&
              !triggered
            ) {
              triggered = true;
              files.delete(durablePath);
            }
            return exists;
          },
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            if (
              mode === "first_read_eio" &&
              path === durablePath &&
              !triggered
            ) {
              triggered = true;
              throw new Error("EIO: transient read error");
            }
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {},
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const result = await migratePinnedDocumentMedia({
          documentId: DOC_EV4,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => store,
          fileBackend: backend,
          nowIso,
        });

        expect(triggered).toBe(true);
        expect(result.kind).toBe("storage_error");
        expect(store.listDocumentMedia(DOC_EV4)[0]?.local_path).toBeNull();
        if (mode === "first_read_eio") {
          expect(files.has(durablePath)).toBe(true);
        }
      } finally {
        store.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] evicted recovery cleanup uses the restored revision so a same-path repair during post-restore read survives", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r24-f5-samepath-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([137, 80, 78, 71, 91, 92, 93, 94]);
      const validHash = sha256BytesHex(validBytes);
      const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
      const DOC_EV5 = "11111111-1111-4111-8111-111111119707";
      const MEDIA_EV5 = "22222222-2222-4222-8222-222222229705";
      const nowIso = "2026-12-15T06:40:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_EV5,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Ev5",
            author: null,
            canonicalUrl: "https://example.com/r24-f5",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339707",
            documentId: DOC_EV5,
            spaceId: SPACE_A,
            markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_EV5})`,
            extractedWith: "defuddle",
            contentHash: "snap-r24-f5",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_EV5,
          mediaId: MEDIA_EV5,
          spaceId: SPACE_A,
          localPath: durablePath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T06:40:01.000Z" },
      );
      storeA.markDocumentMediaMissingOnDisk(
        DOC_EV5,
        [MEDIA_EV5],
        "2026-12-15T06:40:02.000Z",
      );

      const files = new Map<string, Uint8Array>([
        [durablePath, new Uint8Array(validBytes)],
      ]);
      let readCount = 0;
      let repairedDuringPostRead = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          const existing = files.get(path);
          const snapshot =
            existing === undefined ? null : new Uint8Array(existing);
          if (path === durablePath) {
            readCount += 1;
            if (readCount === 2 && !repairedDuringPostRead) {
              repairedDuringPostRead = true;
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_EV5,
                  mediaId: MEDIA_EV5,
                  spaceId: SPACE_A,
                  localPath: durablePath,
                  storageRoot: "document",
                  mimeType: "image/png",
                  byteSize: validBytes.byteLength,
                  width: 10,
                  height: 10,
                },
                { nowIso: "2026-12-15T06:40:03.000Z", pinDocument: true },
              );
            }
          }
          return snapshot;
        },
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_EV5,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso,
      });

      expect(repairedDuringPostRead).toBe(true);
      expect(result.kind).toBe("ok");
      const finalRow = storeA.listDocumentMedia(DOC_EV5)[0];
      expect(finalRow?.local_path).toBe(durablePath);
      expect(finalRow?.storage_root).toBe("document");
      expect(finalRow?.evicted_at).toBeNull();
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] evicted recovery preserves the restored durable row when post-restore verification hits a transient I/O error", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r24-f6-eio-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const store = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([137, 80, 78, 71, 31, 33, 35, 37]);
      const validHash = sha256BytesHex(validBytes);
      const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
      const DOC_EV6 = "11111111-1111-4111-8111-111111119708";
      const MEDIA_EV6 = "22222222-2222-4222-8222-222222229706";
      const nowIso = "2026-12-15T06:50:00.000Z";

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_EV6,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Ev6",
            author: null,
            canonicalUrl: "https://example.com/r24-f6",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339708",
            documentId: DOC_EV6,
            spaceId: SPACE_A,
            markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_EV6})`,
            extractedWith: "defuddle",
            contentHash: "snap-r24-f6",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      store.upsertDocumentMediaCache(
        {
          documentId: DOC_EV6,
          mediaId: MEDIA_EV6,
          spaceId: SPACE_A,
          localPath: durablePath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T06:50:01.000Z" },
      );
      store.markDocumentMediaMissingOnDisk(
        DOC_EV6,
        [MEDIA_EV6],
        "2026-12-15T06:50:02.000Z",
      );

      const files = new Map<string, Uint8Array>([
        [durablePath, new Uint8Array(validBytes)],
      ]);
      let readCount = 0;
      let injectedPostRestoreIoError = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, mimeType, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${mimeType === "image/png" || mimeType === "png" ? "png" : "bin"}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          if (path === durablePath) {
            readCount += 1;
            if (readCount === 2 && !injectedPostRestoreIoError) {
              injectedPostRestoreIoError = true;
              throw new Error("EIO: transient post-restore read error");
            }
          }
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const result = await migratePinnedDocumentMedia({
        documentId: DOC_EV6,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => store,
        fileBackend: backend,
        nowIso,
      });

      expect(injectedPostRestoreIoError).toBe(true);
      expect(result.kind).toBe("storage_error");
      const finalRow = store.listDocumentMedia(DOC_EV6)[0];
      expect(finalRow?.local_path).toBe(durablePath);
      expect(finalRow?.storage_root).toBe("document");
      expect(finalRow?.evicted_at).toBeNull();
      expect(files.has(durablePath)).toBe(true);
      expect(files.get(durablePath)).toEqual(validBytes);
    } finally {
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] late migration preserves a repaired file after another process commits and replaces the same path", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r25-f1-xproc-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const validBytes = new Uint8Array([137, 80, 78, 71, 41, 42, 43, 44]);
      const altBytes = new Uint8Array([137, 80, 78, 71, 45, 46, 47, 48]);
      const validHash = sha256BytesHex(validBytes);
      const altHash = sha256BytesHex(altBytes);
      const cacheDir = join(tmpDir, "cache", SPACE_A);
      const docDir = join(tmpDir, "document", SPACE_A);
      mkdirSync(cacheDir, { recursive: true });
      mkdirSync(docDir, { recursive: true });
      const cachePath = join(cacheDir, `${validHash}.png`);
      const durablePath = join(docDir, `${validHash}.png`);
      const altPath = join(docDir, `${altHash}.png`);
      writeFileSync(cachePath, validBytes);
      writeFileSync(altPath, altBytes);

      const DOC_1 = "11111111-1111-4111-8111-111111119801";
      const DOC_2 = "11111111-1111-4111-8111-111111119802";
      const MEDIA_X = "22222222-2222-4222-8222-222222229801";
      const nowIso = "2026-12-15T07:00:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 4,
        hasMore: false,
        documents: [
          {
            id: DOC_1,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc X1",
            author: null,
            canonicalUrl: "https://example.com/r25-f1-1",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
          {
            id: DOC_2,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc X2",
            author: null,
            canonicalUrl: "https://example.com/r25-f1-2",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339801",
            documentId: DOC_1,
            spaceId: SPACE_A,
            markdownContent: `Doc X1\n\n![Img](almetia-media:${MEDIA_X})`,
            extractedWith: "defuddle",
            contentHash: "snap-r25-f1-1",
            capturedAt: nowIso,
            syncSeq: 3,
            deletedAt: null,
          },
          {
            id: "33333333-3333-4333-8333-333333339802",
            documentId: DOC_2,
            spaceId: SPACE_A,
            markdownContent: `Doc X2\n\n![Img](almetia-media:${MEDIA_X})`,
            extractedWith: "defuddle",
            contentHash: "snap-r25-f1-2",
            capturedAt: nowIso,
            syncSeq: 4,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      for (const docId of [DOC_1, DOC_2]) {
        storeA.upsertDocumentMediaCache(
          {
            documentId: docId,
            mediaId: MEDIA_X,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T07:00:01.000Z" },
        );
      }

      let signalCopyPaused = (): void => {};
      const copyPaused = new Promise<void>((resolve) => {
        signalCopyPaused = resolve;
      });
      let resumeCopy = (): void => {};
      const copyGate = new Promise<void>((resolve) => {
        resumeCopy = resolve;
      });

      const backendA: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          join(
            tmpDir,
            root === "document" ? "document" : "cache",
            spaceId,
            `${contentHash}.${extension}`,
          ),
        ensureSpaceMediaDir: async (spaceId, root = "cache") => {
          mkdirSync(
            join(tmpDir, root === "document" ? "document" : "cache", spaceId),
            { recursive: true },
          );
        },
        fileExists: async (path) => existsSync(path),
        getFileSize: async (path) =>
          existsSync(path) ? statSync(path).size : null,
        readFileBytes: async (path) =>
          existsSync(path) ? new Uint8Array(readFileSync(path)) : null,
        downloadToPath: async () => {},
        atomicCopyStaging: true,
        copyFileVerified: async (src, dest) => {
          const bytes = new Uint8Array(readFileSync(src));
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, bytes);
          signalCopyPaused();
          await copyGate;
          return { byteSize: bytes.byteLength };
        },
        deleteFileIfExists: async (path) => {
          if (existsSync(path)) unlinkSync(path);
        },
        purgeAllMedia: async () => {},
      };

      const migrationA = migratePinnedDocumentMedia({
        documentId: DOC_1,
        sessionUserId: USER_ID,
        spaceId: SPACE_A,
        getStore: () => storeA,
        fileBackend: backendA,
        nowIso,
      });

      await copyPaused;

      const sqliteSyncModulePath = join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "..",
        "packages",
        "sqlite-sync",
        "src",
        "index.ts",
      );
      const mobileMediaModulePath = join(import.meta.dir, "mobile-media.ts");
      const childScript = join(tmpDir, "migrate-b.ts");
      writeFileSync(
        childScript,
        `import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite } from ${JSON.stringify(sqliteSyncModulePath)};
import { migratePinnedDocumentMedia } from ${JSON.stringify(mobileMediaModulePath)};

const tmpDir = ${JSON.stringify(tmpDir)};
const dbPath = ${JSON.stringify(dbPath)};
const store = createLocalSpaceStore(await openAutoSqlite(dbPath));
try {
  const backend = {
    mediaFilePath: (spaceId: string, contentHash: string, extension: string, root = "cache") =>
      join(tmpDir, root === "document" ? "document" : "cache", spaceId, \`\${contentHash}.\${extension}\`),
    ensureSpaceMediaDir: async (spaceId: string, root = "cache") => {
      mkdirSync(join(tmpDir, root === "document" ? "document" : "cache", spaceId), { recursive: true });
    },
    fileExists: async (path: string) => existsSync(path),
    getFileSize: async (path: string) => (existsSync(path) ? statSync(path).size : null),
    readFileBytes: async (path: string) => (existsSync(path) ? new Uint8Array(readFileSync(path)) : null),
    downloadToPath: async () => {},
    atomicCopyStaging: true,
    copyFileVerified: async (src: string, dest: string) => {
      const bytes = new Uint8Array(readFileSync(src));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
      return { byteSize: bytes.byteLength };
    },
    deleteFileIfExists: async (path: string) => {
      if (existsSync(path)) unlinkSync(path);
    },
    purgeAllMedia: async () => {},
  };
  const result = await migratePinnedDocumentMedia({
    documentId: ${JSON.stringify(DOC_2)},
    sessionUserId: ${JSON.stringify(USER_ID)},
    spaceId: ${JSON.stringify(SPACE_A)},
    getStore: () => store,
    fileBackend: backend,
    nowIso: ${JSON.stringify(nowIso)},
  });
  if (result.kind !== "ok") {
    throw new Error(\`Expected ok from process B, got \${result.kind}\`);
  }
} finally {
  store.close();
}
`,
      );

      const childProc = Bun.spawnSync(["bun", childScript], {
        cwd: join(import.meta.dir, "..", ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (childProc.exitCode !== 0) {
        throw new Error(
          `Process B failed: ${new TextDecoder().decode(childProc.stderr)}`,
        );
      }

      storeB.updateDocumentMediaPath({
        documentId: DOC_2,
        mediaId: MEDIA_X,
        localPath: altPath,
        storageRoot: "document",
        byteSize: altBytes.byteLength,
        nowIso: "2026-12-15T07:00:02.000Z",
      });
      storeB.updateDocumentMediaPath({
        documentId: DOC_1,
        mediaId: MEDIA_X,
        localPath: altPath,
        storageRoot: "document",
        byteSize: altBytes.byteLength,
        nowIso: "2026-12-15T07:00:02.500Z",
      });
      const seq = storeB.getPendingMediaDeleteEntrySeq(durablePath);
      if (seq !== null) {
        storeB.acknowledgeMediaDeletes([
          { localPath: durablePath, expectedEntrySeq: seq },
        ]);
      }
      writeFileSync(durablePath, validBytes);

      resumeCopy();
      const resultA = await migrationA;
      expect(resultA.kind).toBe("ok");
      expect(existsSync(durablePath)).toBe(true);
      expect(new Uint8Array(readFileSync(durablePath))).toEqual(validBytes);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] late migration preserves a repaired file after Reader adoption or evicted recovery commits the same path in one process", async () => {
    for (const variant of ["reader_adopt", "evicted_recovery"] as const) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r25-f2-${variant}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        const validBytes = new Uint8Array([137, 80, 78, 71, 51, 52, 53, 54]);
        const altBytes = new Uint8Array([137, 80, 78, 71, 55, 56, 57, 58]);
        const validHash = sha256BytesHex(validBytes);
        const altHash = sha256BytesHex(altBytes);
        const cachePath = `file:///cache/${SPACE_A}/${validHash}.png`;
        const durablePath = `file:///document/${SPACE_A}/${validHash}.png`;
        const altPath = `file:///document/${SPACE_A}/${altHash}.png`;
        const DOC_1 = "11111111-1111-4111-8111-111111119803";
        const DOC_2 = "11111111-1111-4111-8111-111111119804";
        const MEDIA_V = "22222222-2222-4222-8222-222222229802";
        const nowIso = "2026-12-15T07:10:00.000Z";

        storeA.applyDelta({
          cursorXid: 1,
          cursorSeq: 4,
          hasMore: false,
          documents: [
            {
              id: DOC_1,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc V1",
              author: null,
              canonicalUrl: "https://example.com/r25-f2-1",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              updatedAt: nowIso,
              deletedAt: null,
            },
            {
              id: DOC_2,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc V2",
              author: null,
              canonicalUrl: "https://example.com/r25-f2-2",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 2,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "33333333-3333-4333-8333-333333339803",
              documentId: DOC_1,
              spaceId: SPACE_A,
              markdownContent: `Doc V1\n\n![Img](almetia-media:${MEDIA_V})`,
              extractedWith: "defuddle",
              contentHash: "snap-r25-f2-1",
              capturedAt: nowIso,
              syncSeq: 3,
              deletedAt: null,
            },
            {
              id: "33333333-3333-4333-8333-333333339804",
              documentId: DOC_2,
              spaceId: SPACE_A,
              markdownContent: `Doc V2\n\n![Img](almetia-media:${MEDIA_V})`,
              extractedWith: "defuddle",
              contentHash: "snap-r25-f2-2",
              capturedAt: nowIso,
              syncSeq: 4,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });

        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_1,
            mediaId: MEDIA_V,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T07:10:01.000Z" },
        );
        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_2,
            mediaId: MEDIA_V,
            spaceId: SPACE_A,
            localPath: durablePath,
            storageRoot: "document",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T07:10:01.500Z" },
        );
        storeA.markDocumentMediaMissingOnDisk(
          DOC_2,
          [MEDIA_V],
          "2026-12-15T07:10:02.000Z",
        );

        const files = new Map<string, Uint8Array>([
          [cachePath, new Uint8Array(validBytes)],
          [altPath, new Uint8Array(altBytes)],
        ]);

        let signalCopyPaused = (): void => {};
        const copyPaused = new Promise<void>((resolve) => {
          signalCopyPaused = resolve;
        });
        let resumeCopy = (): void => {};
        const copyGate = new Promise<void>((resolve) => {
          resumeCopy = resolve;
        });

        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${extension}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {},
          atomicCopyStaging: true,
          copyFileVerified: async (src, dest) => {
            const bytes = files.get(src);
            if (bytes === undefined) throw new Error("ENOENT");
            files.set(dest, new Uint8Array(bytes));
            signalCopyPaused();
            await copyGate;
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const migrationA = migratePinnedDocumentMedia({
          documentId: DOC_1,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeA,
          fileBackend: backend,
          nowIso,
        });

        await copyPaused;

        if (variant === "reader_adopt") {
          const adopted = await ensureDocumentMediaCached({
            apiBaseUrl: "https://api.example.com",
            authToken: "",
            documentId: DOC_2,
            mediaSlots: [
              {
                id: "slot-1",
                mediaId: MEDIA_V,
                anchorOffset: 0,
                alt: "Img",
                placement: "block",
                blockId: "b-0",
                afterBlockIndex: 0,
              },
            ],
            sessionUserId: USER_ID,
            spaceId: SPACE_A,
            getStore: () => storeB,
            fileBackend: backend,
            nowIso,
          });
          expect(adopted.kind).toBe("ok");
        } else {
          const restored = await migratePinnedDocumentMedia({
            documentId: DOC_2,
            sessionUserId: USER_ID,
            spaceId: SPACE_A,
            getStore: () => storeB,
            fileBackend: backend,
            nowIso,
          });
          expect(restored.kind).toBe("ok");
        }

        storeB.updateDocumentMediaPath({
          documentId: DOC_2,
          mediaId: MEDIA_V,
          localPath: altPath,
          storageRoot: "document",
          byteSize: altBytes.byteLength,
          nowIso: "2026-12-15T07:10:03.000Z",
        });
        storeB.updateDocumentMediaPath({
          documentId: DOC_1,
          mediaId: MEDIA_V,
          localPath: altPath,
          storageRoot: "document",
          byteSize: altBytes.byteLength,
          nowIso: "2026-12-15T07:10:03.500Z",
        });
        const seq = storeB.getPendingMediaDeleteEntrySeq(durablePath);
        if (seq !== null) {
          storeB.acknowledgeMediaDeletes([
            { localPath: durablePath, expectedEntrySeq: seq },
          ]);
        }
        files.set(durablePath, new Uint8Array(validBytes));

        resumeCopy();
        const resultA = await migrationA;
        expect(resultA.kind).toBe("ok");
        expect(files.has(durablePath)).toBe(true);
        expect(files.get(durablePath)).toEqual(validBytes);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-4] [criterion:CACHE-5] startup recovery in another process preserves an active migration copy across normal sweep and pending purge", async () => {
    for (const mode of ["normal_sweep", "pending_purge"] as const) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r25-f3-${mode}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        const validBytes = new Uint8Array([137, 80, 78, 71, 81, 82, 83, 84]);
        const validHash = sha256BytesHex(validBytes);
        const cacheDir = join(tmpDir, "cache", SPACE_A);
        const docDir = join(tmpDir, "document", SPACE_A);
        mkdirSync(cacheDir, { recursive: true });
        mkdirSync(docDir, { recursive: true });
        const cachePath = join(cacheDir, `${validHash}.png`);
        const durablePath = join(docDir, `${validHash}.png`);
        const orphanPath = join(docDir, "stale-leftover.png");
        writeFileSync(cachePath, validBytes);
        writeFileSync(orphanPath, new Uint8Array([9, 9, 9, 9]));

        const DOC_LEASE = "11111111-1111-4111-8111-111111119805";
        const MEDIA_LEASE = "22222222-2222-4222-8222-222222229803";
        const nowIso = "2026-12-15T07:20:00.000Z";

        storeA.applyDelta({
          cursorXid: 1,
          cursorSeq: 2,
          hasMore: false,
          documents: [
            {
              id: DOC_LEASE,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc Lease",
              author: null,
              canonicalUrl: "https://example.com/r25-f3",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "33333333-3333-4333-8333-333333339805",
              documentId: DOC_LEASE,
              spaceId: SPACE_A,
              markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_LEASE})`,
              extractedWith: "defuddle",
              contentHash: "snap-r25-f3",
              capturedAt: nowIso,
              syncSeq: 2,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });

        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_LEASE,
            mediaId: MEDIA_LEASE,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T07:20:01.000Z" },
        );

        let signalCopyPaused = (): void => {};
        const copyPaused = new Promise<void>((resolve) => {
          signalCopyPaused = resolve;
        });
        let resumeCopy = (): void => {};
        const copyGate = new Promise<void>((resolve) => {
          resumeCopy = resolve;
        });

        const backendA: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            join(
              tmpDir,
              root === "document" ? "document" : "cache",
              spaceId,
              `${contentHash}.${extension}`,
            ),
          ensureSpaceMediaDir: async (spaceId, root = "cache") => {
            mkdirSync(
              join(tmpDir, root === "document" ? "document" : "cache", spaceId),
              { recursive: true },
            );
          },
          fileExists: async (path) => existsSync(path),
          getFileSize: async (path) =>
            existsSync(path) ? statSync(path).size : null,
          readFileBytes: async (path) =>
            existsSync(path) ? new Uint8Array(readFileSync(path)) : null,
          downloadToPath: async () => {},
          atomicCopyStaging: true,
          copyFileVerified: async (src, dest) => {
            const bytes = new Uint8Array(readFileSync(src));
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, bytes);
            signalCopyPaused();
            await copyGate;
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            if (existsSync(path)) unlinkSync(path);
          },
          purgeAllMedia: async () => {},
        };

        const migrationA = migratePinnedDocumentMedia({
          documentId: DOC_LEASE,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeA,
          fileBackend: backendA,
          nowIso,
        });

        await copyPaused;

        const sqliteSyncModulePath = join(
          import.meta.dir,
          "..",
          "..",
          "..",
          "..",
          "packages",
          "sqlite-sync",
          "src",
          "index.ts",
        );
        const mobileMediaModulePath = join(import.meta.dir, "mobile-media.ts");
        const childScript = join(tmpDir, "startup-recover.ts");
        writeFileSync(
          childScript,
          `import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite } from ${JSON.stringify(sqliteSyncModulePath)};
import { recoverMediaStorageOnStartup } from ${JSON.stringify(mobileMediaModulePath)};

const tmpDir = ${JSON.stringify(tmpDir)};
const dbPath = ${JSON.stringify(dbPath)};
const pendingPurge = ${JSON.stringify(mode === "pending_purge")};
const store = createLocalSpaceStore(await openAutoSqlite(dbPath));

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

try {
  let marker = pendingPurge;
  const sweep = async (livePaths: ReadonlySet<string>): Promise<readonly string[]> => {
    const swept: string[] = [];
    for (const root of ["cache", "document"]) {
      for (const file of listFiles(join(tmpDir, root))) {
        if (!livePaths.has(file)) {
          unlinkSync(file);
          swept.push(file);
        }
      }
    }
    return swept;
  };
  const backend = {
    mediaFilePath: (spaceId: string, contentHash: string, extension: string, root = "cache") =>
      join(tmpDir, root === "document" ? "document" : "cache", spaceId, \`\${contentHash}.\${extension}\`),
    ensureSpaceMediaDir: async () => {},
    fileExists: async (path: string) => existsSync(path),
    getFileSize: async (path: string) => (existsSync(path) ? statSync(path).size : null),
    readFileBytes: async (path: string) => (existsSync(path) ? new Uint8Array(readFileSync(path)) : null),
    downloadToPath: async () => {},
    deleteFileIfExists: async (path: string) => {
      if (existsSync(path)) unlinkSync(path);
    },
    purgeAllMedia: async () => {},
    hasPendingMediaPurge: async () => marker,
    clearPendingMediaPurge: async () => {
      marker = false;
    },
    purgeUnreferencedMedia: sweep,
    sweepLeftoverMedia: sweep,
  };
  await recoverMediaStorageOnStartup({
    getStore: () => store,
    fileBackend: backend,
  });
} finally {
  store.close();
}
`,
        );

        const childProc = Bun.spawnSync(["bun", childScript], {
          cwd: join(import.meta.dir, "..", ".."),
          stdout: "pipe",
          stderr: "pipe",
        });
        if (childProc.exitCode !== 0) {
          throw new Error(
            `Startup recovery process failed: ${new TextDecoder().decode(childProc.stderr)}`,
          );
        }

        expect(existsSync(orphanPath)).toBe(false);
        expect(existsSync(durablePath)).toBe(true);

        resumeCopy();
        const resultA = await migrationA;
        expect(resultA.kind).toBe("ok");
        expect(existsSync(durablePath)).toBe(true);
        expect(new Uint8Array(readFileSync(durablePath))).toEqual(validBytes);
        expect(existsSync(cachePath)).toBe(false);
        const finalRow = storeA.listDocumentMedia(DOC_LEASE)[0];
        expect(finalRow?.local_path).toBe(durablePath);
        expect(finalRow?.storage_root).toBe("document");
      } finally {
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] pin_offline succeeds when another connection commits a valid durable or cache repair during evicted source read", async () => {
    for (const repairRoot of ["document", "cache"] as const) {
      const tmpDir = mkdtempSync(
        join(tmpdir(), `almetia-r25-f4-${repairRoot}-`),
      );
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        const oldBytes = new Uint8Array([137, 80, 78, 71, 21, 22, 23, 24]);
        const altBytes = new Uint8Array([137, 80, 78, 71, 25, 26, 27, 28]);
        const oldHash = sha256BytesHex(oldBytes);
        const altHash = sha256BytesHex(altBytes);
        const oldDurablePath = `file:///document/${SPACE_A}/${oldHash}.png`;
        const altPath = `file:///${repairRoot}/${SPACE_A}/${altHash}.png`;
        const expectedFinalPath = `file:///document/${SPACE_A}/${altHash}.png`;
        const DOC_PIN = "11111111-1111-4111-8111-111111119806";
        const MEDIA_PIN = "22222222-2222-4222-8222-222222229804";
        const nowIso = "2026-12-15T07:30:00.000Z";

        storeA.applyDelta({
          cursorXid: 1,
          cursorSeq: 2,
          hasMore: false,
          documents: [
            {
              id: DOC_PIN,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc Pin Repair",
              author: null,
              canonicalUrl: "https://example.com/r25-f4",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "33333333-3333-4333-8333-333333339806",
              documentId: DOC_PIN,
              spaceId: SPACE_A,
              markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_PIN})`,
              extractedWith: "defuddle",
              contentHash: "snap-r25-f4",
              capturedAt: nowIso,
              syncSeq: 2,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });

        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_PIN,
            mediaId: MEDIA_PIN,
            spaceId: SPACE_A,
            localPath: oldDurablePath,
            storageRoot: "document",
            mimeType: "image/png",
            byteSize: oldBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T07:30:01.000Z" },
        );
        storeA.markDocumentMediaMissingOnDisk(
          DOC_PIN,
          [MEDIA_PIN],
          "2026-12-15T07:30:02.000Z",
        );

        const files = new Map<string, Uint8Array>([
          [oldDurablePath, new Uint8Array(oldBytes)],
        ]);
        let injectedConcurrentRepair = false;

        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${extension}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            if (path === oldDurablePath && !injectedConcurrentRepair) {
              injectedConcurrentRepair = true;
              files.set(altPath, new Uint8Array(altBytes));
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_PIN,
                  mediaId: MEDIA_PIN,
                  spaceId: SPACE_A,
                  localPath: altPath,
                  storageRoot: repairRoot,
                  mimeType: "image/png",
                  byteSize: altBytes.byteLength,
                  width: 10,
                  height: 10,
                },
                { nowIso: "2026-12-15T07:30:03.000Z", pinDocument: true },
              );
              files.delete(oldDurablePath);
              return null;
            }
            const existing = files.get(path);
            return existing === undefined ? null : new Uint8Array(existing);
          },
          downloadToPath: async () => {},
          atomicCopyStaging: true,
          copyFileVerified: async (src, dest) => {
            const bytes = files.get(src);
            if (bytes === undefined) throw new Error("ENOENT");
            files.set(dest, new Uint8Array(bytes));
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const pinRes = await applyReading({
          kind: "pin_offline",
          documentId: DOC_PIN,
          sessionUserId: USER_ID,
          getStore: () => storeA,
          fileBackend: backend,
          nowIso,
        });

        expect(injectedConcurrentRepair).toBe(true);
        expect(pinRes.ok).toBe(true);
        if (pinRes.ok) {
          expect(pinRes.value.offlineReady).toBe(true);
        }
        expect(storeA.isDocumentPinnedOffline(DOC_PIN)).toBe(true);
        const finalRow = storeA.listDocumentMedia(DOC_PIN)[0];
        expect(finalRow?.local_path).toBe(expectedFinalPath);
        expect(finalRow?.storage_root).toBe("document");
        expect(finalRow?.evicted_at).toBeNull();
        expect(files.get(expectedFinalPath)).toEqual(altBytes);
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-4] [criterion:CACHE-5] startup recovery preserves a live migration copy even when its lease has a null PID and aged timestamp", async () => {
    for (const mode of ["normal_sweep", "pending_purge"] as const) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r26-f2-${mode}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const rawDb = new Database(dbPath);
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        const validBytes = new Uint8Array([137, 80, 78, 71, 61, 63, 65, 67]);
        const validHash = sha256BytesHex(validBytes);
        const cacheDir = join(tmpDir, "cache", SPACE_A);
        const docDir = join(tmpDir, "document", SPACE_A);
        mkdirSync(cacheDir, { recursive: true });
        mkdirSync(docDir, { recursive: true });
        const cachePath = join(cacheDir, `${validHash}.png`);
        const durablePath = join(docDir, `${validHash}.png`);
        writeFileSync(cachePath, validBytes);

        const DOC_AGING = "11111111-1111-4111-8111-111111119901";
        const MEDIA_AGING = "22222222-2222-4222-8222-222222229901";
        const nowIso = "2026-12-15T08:00:00.000Z";

        storeA.applyDelta({
          cursorXid: 1,
          cursorSeq: 2,
          hasMore: false,
          documents: [
            {
              id: DOC_AGING,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc Aging Lease",
              author: null,
              canonicalUrl: "https://example.com/r26-f2",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "33333333-3333-4333-8333-333333339901",
              documentId: DOC_AGING,
              spaceId: SPACE_A,
              markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_AGING})`,
              extractedWith: "defuddle",
              contentHash: "snap-r26-f2",
              capturedAt: nowIso,
              syncSeq: 2,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });

        storeA.upsertDocumentMediaCache(
          {
            documentId: DOC_AGING,
            mediaId: MEDIA_AGING,
            spaceId: SPACE_A,
            localPath: cachePath,
            storageRoot: "cache",
            mimeType: "image/png",
            byteSize: validBytes.byteLength,
            width: 10,
            height: 10,
          },
          { nowIso: "2026-12-15T08:00:01.000Z" },
        );

        let signalCopyPaused = (): void => {};
        const copyPaused = new Promise<void>((resolve) => {
          signalCopyPaused = resolve;
        });
        let resumeCopy = (): void => {};
        const copyGate = new Promise<void>((resolve) => {
          resumeCopy = resolve;
        });

        const backendA: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            join(
              tmpDir,
              root === "document" ? "document" : "cache",
              spaceId,
              `${contentHash}.${extension}`,
            ),
          ensureSpaceMediaDir: async (spaceId, root = "cache") => {
            mkdirSync(
              join(tmpDir, root === "document" ? "document" : "cache", spaceId),
              { recursive: true },
            );
          },
          fileExists: async (path) => existsSync(path),
          getFileSize: async (path) =>
            existsSync(path) ? statSync(path).size : null,
          readFileBytes: async (path) =>
            existsSync(path) ? new Uint8Array(readFileSync(path)) : null,
          downloadToPath: async () => {},
          atomicCopyStaging: true,
          copyFileVerified: async (src, dest) => {
            const bytes = new Uint8Array(readFileSync(src));
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, bytes);
            signalCopyPaused();
            await copyGate;
            return { byteSize: bytes.byteLength };
          },
          deleteFileIfExists: async (path) => {
            if (existsSync(path)) unlinkSync(path);
          },
          purgeAllMedia: async () => {},
        };

        const migrationA = migratePinnedDocumentMedia({
          documentId: DOC_AGING,
          sessionUserId: USER_ID,
          spaceId: SPACE_A,
          getStore: () => storeA,
          fileBackend: backendA,
          nowIso,
        });

        await copyPaused;

        const agedIso = new Date(Date.now() - 301_000).toISOString();
        rawDb
          .query(
            "update media_write_leases set owner_pid = null, acquired_at = ? where local_path = ?",
          )
          .run(agedIso, durablePath);

        const sqliteSyncModulePath = join(
          import.meta.dir,
          "..",
          "..",
          "..",
          "..",
          "packages",
          "sqlite-sync",
          "src",
          "index.ts",
        );
        const mobileMediaModulePath = join(import.meta.dir, "mobile-media.ts");
        const childScript = join(tmpDir, "startup-recover-r26-f2.ts");
        writeFileSync(
          childScript,
          `import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite } from ${JSON.stringify(sqliteSyncModulePath)};
import { recoverMediaStorageOnStartup } from ${JSON.stringify(mobileMediaModulePath)};

const tmpDir = ${JSON.stringify(tmpDir)};
const dbPath = ${JSON.stringify(dbPath)};
const pendingPurge = ${JSON.stringify(mode === "pending_purge")};
const store = createLocalSpaceStore(await openAutoSqlite(dbPath));

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

try {
  let marker = pendingPurge;
  const sweep = async (livePaths: ReadonlySet<string>): Promise<readonly string[]> => {
    const swept: string[] = [];
    for (const root of ["cache", "document"]) {
      for (const file of listFiles(join(tmpDir, root))) {
        if (!livePaths.has(file)) {
          unlinkSync(file);
          swept.push(file);
        }
      }
    }
    return swept;
  };
  await recoverMediaStorageOnStartup({
    getStore: () => store,
    fileBackend: {
      mediaFilePath: (spaceId: string, contentHash: string, extension: string, root = "cache") =>
        join(tmpDir, root === "document" ? "document" : "cache", spaceId, \`\${contentHash}.\${extension}\`),
      ensureSpaceMediaDir: async () => {},
      fileExists: async (path: string) => existsSync(path),
      getFileSize: async (path: string) => (existsSync(path) ? statSync(path).size : null),
      readFileBytes: async (path: string) => (existsSync(path) ? new Uint8Array(readFileSync(path)) : null),
      downloadToPath: async () => {},
      deleteFileIfExists: async (path: string) => {
        if (existsSync(path)) unlinkSync(path);
      },
      purgeAllMedia: async () => {},
      hasPendingMediaPurge: async () => marker,
      clearPendingMediaPurge: async () => {
        marker = false;
      },
      purgeUnreferencedMedia: sweep,
      sweepLeftoverMedia: sweep,
    },
  });
} finally {
  store.close();
}
`,
        );

        const childProc = Bun.spawnSync(["bun", childScript], {
          cwd: join(import.meta.dir, "..", ".."),
          stdout: "pipe",
          stderr: "pipe",
        });
        if (childProc.exitCode !== 0) {
          throw new Error(
            `Startup recovery process failed: ${new TextDecoder().decode(childProc.stderr)}`,
          );
        }

        expect(existsSync(durablePath)).toBe(true);
        resumeCopy();
        const resultA = await migrationA;
        expect(resultA.kind).toBe("ok");
        expect(existsSync(durablePath)).toBe(true);
        expect(new Uint8Array(readFileSync(durablePath))).toEqual(validBytes);
      } finally {
        rawDb.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-4] startup recovery in another process sweeps an orphaned staging file whose lease release hit SQLITE_BUSY", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r26-f6-busy-release-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const lockerDb = new Database(dbPath);
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const docDir = join(tmpDir, "document", SPACE_A);
      mkdirSync(docDir, { recursive: true });
      const stagingPath = join(docDir, "staging-orphan.png.tmp-1");
      writeFileSync(stagingPath, new Uint8Array([7, 8, 9]));

      const releaseStaging = acquireActiveMediaWritePath(stagingPath, storeA);
      lockerDb.exec("BEGIN IMMEDIATE");
      try {
        releaseStaging();
      } finally {
        lockerDb.exec("COMMIT");
      }

      const sqliteSyncModulePath = join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "..",
        "packages",
        "sqlite-sync",
        "src",
        "index.ts",
      );
      const mobileMediaModulePath = join(import.meta.dir, "mobile-media.ts");
      const childScript = join(tmpDir, "startup-recover-r26-f6.ts");
      writeFileSync(
        childScript,
        `import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite } from ${JSON.stringify(sqliteSyncModulePath)};
import { recoverMediaStorageOnStartup } from ${JSON.stringify(mobileMediaModulePath)};

const tmpDir = ${JSON.stringify(tmpDir)};
const dbPath = ${JSON.stringify(dbPath)};
const store = createLocalSpaceStore(await openAutoSqlite(dbPath));

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

try {
  await recoverMediaStorageOnStartup({
    getStore: () => store,
    fileBackend: {
      mediaFilePath: (spaceId: string, contentHash: string, extension: string, root = "cache") =>
        join(tmpDir, root === "document" ? "document" : "cache", spaceId, \`\${contentHash}.\${extension}\`),
      ensureSpaceMediaDir: async () => {},
      fileExists: async (path: string) => existsSync(path),
      getFileSize: async (path: string) => (existsSync(path) ? statSync(path).size : null),
      readFileBytes: async (path: string) => (existsSync(path) ? new Uint8Array(readFileSync(path)) : null),
      downloadToPath: async () => {},
      deleteFileIfExists: async (path: string) => {
        if (existsSync(path)) unlinkSync(path);
      },
      purgeAllMedia: async () => {},
      sweepLeftoverMedia: async (livePaths: ReadonlySet<string>) => {
        const swept: string[] = [];
        for (const root of ["cache", "document"]) {
          for (const file of listFiles(join(tmpDir, root))) {
            if (!livePaths.has(file)) {
              unlinkSync(file);
              swept.push(file);
            }
          }
        }
        return swept;
      },
    },
  });
} finally {
  store.close();
}
`,
      );

      const childProc = Bun.spawnSync(["bun", childScript], {
        cwd: join(import.meta.dir, "..", ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (childProc.exitCode !== 0) {
        throw new Error(
          `Startup recovery process failed: ${new TextDecoder().decode(childProc.stderr)}`,
        );
      }

      expect(existsSync(stagingPath)).toBe(false);
    } finally {
      lockerDb.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] offline pin succeeds when another connection commits a valid durable repair before EIO on the old restored read", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r26-f3-eio-repair-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const oldBytes = new Uint8Array([137, 80, 78, 71, 71, 73, 75, 77]);
      const altBytes = new Uint8Array([137, 80, 78, 71, 81, 83, 85, 87]);
      const oldHash = sha256BytesHex(oldBytes);
      const altHash = sha256BytesHex(altBytes);
      const oldDurablePath = `file:///document/${SPACE_A}/${oldHash}.png`;
      const altDurablePath = `file:///document/${SPACE_A}/${altHash}.png`;
      const DOC_EIO = "11111111-1111-4111-8111-111111119903";
      const MEDIA_EIO = "22222222-2222-4222-8222-222222229903";
      const nowIso = "2026-12-15T08:10:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_EIO,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc EIO Repair",
            author: null,
            canonicalUrl: "https://example.com/r26-f3",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339903",
            documentId: DOC_EIO,
            spaceId: SPACE_A,
            markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_EIO})`,
            extractedWith: "defuddle",
            contentHash: "snap-r26-f3",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_EIO,
          mediaId: MEDIA_EIO,
          spaceId: SPACE_A,
          localPath: oldDurablePath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: oldBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T08:10:01.000Z" },
      );
      storeA.markDocumentMediaMissingOnDisk(
        DOC_EIO,
        [MEDIA_EIO],
        "2026-12-15T08:10:02.000Z",
      );

      const files = new Map<string, Uint8Array>([
        [oldDurablePath, new Uint8Array(oldBytes)],
      ]);
      let oldReads = 0;
      let injectedRepairAndEio = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          if (path === oldDurablePath) {
            oldReads += 1;
            if (oldReads === 2 && !injectedRepairAndEio) {
              injectedRepairAndEio = true;
              files.set(altDurablePath, new Uint8Array(altBytes));
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_EIO,
                  mediaId: MEDIA_EIO,
                  spaceId: SPACE_A,
                  localPath: altDurablePath,
                  storageRoot: "document",
                  mimeType: "image/png",
                  byteSize: altBytes.byteLength,
                  width: 10,
                  height: 10,
                },
                { nowIso: "2026-12-15T08:10:03.000Z", pinDocument: true },
              );
              throw new Error("EIO: old restored path unreadable");
            }
          }
          const existing = files.get(path);
          return existing === undefined ? null : new Uint8Array(existing);
        },
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const pinRes = await applyReading({
        kind: "pin_offline",
        documentId: DOC_EIO,
        sessionUserId: USER_ID,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso,
      });

      expect(injectedRepairAndEio).toBe(true);
      expect(pinRes.ok).toBe(true);
      if (pinRes.ok) {
        expect(pinRes.value.offlineReady).toBe(true);
      }
      expect(storeA.isDocumentPinnedOffline(DOC_EIO)).toBe(true);
      const finalRow = storeA.listDocumentMedia(DOC_EIO)[0];
      expect(finalRow?.local_path).toBe(altDurablePath);
      expect(finalRow?.storage_root).toBe("document");
      expect(files.get(altDurablePath)).toEqual(altBytes);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] pin_offline returns Conflict instead of ok when another connection tombstones the Document before pin commit", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r26-f4-tombstone-pin-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const DOC_DEL = "11111111-1111-4111-8111-111111119904";
      const nowIso = "2026-12-15T08:20:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_DEL,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Tombstoned Before Pin",
            author: null,
            canonicalUrl: "https://example.com/r26-f4",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339904",
            documentId: DOC_DEL,
            spaceId: SPACE_A,
            markdownContent: "Text only body",
            extractedWith: "defuddle",
            contentHash: "snap-r26-f4",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      let tombstonedBeforePinCommit = false;
      const storeAProxy: LocalSpaceStore = {
        ...storeA,
        pinDocumentOfflineIfMediaDurable(documentId, spaceId, pinNowIso) {
          if (!tombstonedBeforePinCommit) {
            tombstonedBeforePinCommit = true;
            storeB.applyDelta({
              cursorXid: 1,
              cursorSeq: 3,
              hasMore: false,
              documents: [
                {
                  id: DOC_DEL,
                  spaceId: SPACE_A,
                  kind: "web",
                  title: "Doc Tombstoned Before Pin",
                  author: null,
                  canonicalUrl: "https://example.com/r26-f4",
                  readingStatus: "later",
                  brainStatus: "none",
                  fetchStatus: "ready",
                  readingProgress: 0,
                  syncSeq: 3,
                  updatedAt: "2026-12-15T08:20:01.000Z",
                  deletedAt: "2026-12-15T08:20:01.000Z",
                },
              ],
              snapshots: [],
              highlights: [],
              recallCards: [],
              notes: [],
              projects: [],
              projectItems: [],
            });
          }
          return storeA.pinDocumentOfflineIfMediaDurable(
            documentId,
            spaceId,
            pinNowIso,
          );
        },
      };

      const { backend } = createMemoryMediaFs();
      const pinRes = await applyReading({
        kind: "pin_offline",
        documentId: DOC_DEL,
        sessionUserId: USER_ID,
        getStore: () => storeAProxy,
        fileBackend: backend,
        nowIso,
      });

      expect(tombstonedBeforePinCommit).toBe(true);
      expect(pinRes.ok).toBe(false);
      if (!pinRes.ok) {
        expect(pinRes.error.kind).toBe("Conflict");
      }
      expect(storeA.listPinnedOfflineDocumentIds(SPACE_A)).toEqual([]);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] rapid alternating startup recovery, read-only TMPDIR, and cross-process wrapExpoSqlite leases survive aged null-PID sweeps", async () => {
    const sqliteSyncModulePath = join(
      import.meta.dir,
      "..",
      "..",
      "..",
      "..",
      "packages",
      "sqlite-sync",
      "src",
      "index.ts",
    );
    const mobileMediaModulePath = join(import.meta.dir, "mobile-media.ts");

    for (const driverMode of ["expo", "bun_ro_tmpdir"] as const) {
      const tmpDir = mkdtempSync(
        join(tmpdir(), `almetia-r27-f1-f2-${driverMode}-`),
      );
      const dbPath = join(tmpDir, "space.sqlite");
      const roTmpDir = join(tmpDir, "ro-tmp");
      mkdirSync(roTmpDir, { recursive: true });
      const prevTmpDir = process.env.TMPDIR;
      if (driverMode === "bun_ro_tmpdir") {
        chmodSync(roTmpDir, 0o555);
        process.env.TMPDIR = roTmpDir;
      }

      const rawOwnerDb = driverMode === "expo" ? new Database(dbPath) : null;
      const expoAdapter: ExpoSqliteLike | null =
        rawOwnerDb === null
          ? null
          : {
              execSync(sqlText: string) {
                rawOwnerDb.exec(sqlText);
              },
              runSync(sqlText: string, ...params: readonly SqliteParam[]) {
                return rawOwnerDb.query(sqlText).run(...params);
              },
              getAllSync(sqlText: string, ...params: readonly SqliteParam[]) {
                return rawOwnerDb
                  .query(sqlText)
                  .all(...params)
                  .filter(
                    (row): row is Record<string, unknown> =>
                      typeof row === "object" && row !== null,
                  );
              },
              withTransactionSync(fn: () => void) {
                rawOwnerDb.exec("BEGIN");
                try {
                  fn();
                  rawOwnerDb.exec("COMMIT");
                } catch (error) {
                  try {
                    rawOwnerDb.exec("ROLLBACK");
                  } catch {}
                  throw error;
                }
              },
              closeSync() {
                rawOwnerDb.close();
              },
            };

      const storeA = createLocalSpaceStore(
        expoAdapter !== null
          ? wrapExpoSqlite(expoAdapter)
          : await openAutoSqlite(dbPath),
      );
      const rawDb = new Database(dbPath);
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        const docDir = join(tmpDir, "document", SPACE_A);
        mkdirSync(docDir, { recursive: true });
        const livePath = join(docDir, "r27-live-staging.png.tmp-1");
        writeFileSync(livePath, new Uint8Array([137, 80, 78, 71, 4, 5, 6, 7]));

        const releaseLive = acquireActiveMediaWritePath(livePath, storeA);
        const agedIso = new Date(Date.now() - 301_000).toISOString();
        rawDb
          .query(
            "update media_write_leases set owner_pid = null, acquired_at = ? where local_path = ?",
          )
          .run(agedIso, livePath);

        const childScript = join(tmpDir, "startup-recover-r27.ts");
        writeFileSync(
          childScript,
          `import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite, type SqliteParam, wrapExpoSqlite } from ${JSON.stringify(sqliteSyncModulePath)};
import { recoverMediaStorageOnStartup } from ${JSON.stringify(mobileMediaModulePath)};

const tmpDir = ${JSON.stringify(tmpDir)};
const dbPath = ${JSON.stringify(dbPath)};
const useExpo = ${JSON.stringify(driverMode === "expo")};

const raw = useExpo ? new Database(dbPath) : null;
const store = createLocalSpaceStore(
  raw !== null
    ? wrapExpoSqlite({
        execSync(sqlText: string) { raw.exec(sqlText); },
        runSync(sqlText: string, ...params: readonly SqliteParam[]) { return raw.query(sqlText).run(...params); },
        getAllSync(sqlText: string, ...params: readonly SqliteParam[]) {
          return raw.query(sqlText).all(...params).filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
        },
        withTransactionSync(fn: () => void) {
          raw.exec("BEGIN");
          try { fn(); raw.exec("COMMIT"); } catch (e) { try { raw.exec("ROLLBACK"); } catch {} throw e; }
        },
        closeSync() { raw.close(); },
      })
    : await openAutoSqlite(dbPath),
);

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

try {
  for (let i = 0; i < 40; i += 1) {
    let marker = i % 2 === 1;
    const sweep = async (livePaths: ReadonlySet<string>): Promise<readonly string[]> => {
      const swept: string[] = [];
      for (const root of ["cache", "document"]) {
        for (const file of listFiles(join(tmpDir, root))) {
          if (!livePaths.has(file)) {
            unlinkSync(file);
            swept.push(file);
          }
        }
      }
      return swept;
    };
    await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: {
        mediaFilePath: (spaceId: string, contentHash: string, extension: string, root = "cache") =>
          join(tmpDir, root === "document" ? "document" : "cache", spaceId, \`\${contentHash}.\${extension}\`),
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path: string) => existsSync(path),
        getFileSize: async (path: string) => (existsSync(path) ? statSync(path).size : null),
        readFileBytes: async (path: string) => (existsSync(path) ? new Uint8Array(readFileSync(path)) : null),
        downloadToPath: async () => {},
        deleteFileIfExists: async (path: string) => { if (existsSync(path)) unlinkSync(path); },
        purgeAllMedia: async () => {},
        hasPendingMediaPurge: async () => marker,
        clearPendingMediaPurge: async () => { marker = false; },
        purgeUnreferencedMedia: sweep,
        sweepLeftoverMedia: sweep,
      },
    });
  }
} finally {
  store.close();
}
`,
        );

        const childProc = Bun.spawnSync(["bun", childScript], {
          cwd: join(import.meta.dir, "..", ".."),
          stdout: "pipe",
          stderr: "pipe",
        });
        if (childProc.exitCode !== 0) {
          throw new Error(
            `Child recovery failed (${driverMode}): ${new TextDecoder().decode(childProc.stderr)}`,
          );
        }

        expect(existsSync(livePath)).toBe(true);
        releaseLive();
      } finally {
        if (driverMode === "bun_ro_tmpdir") {
          if (prevTmpDir === undefined) {
            delete process.env.TMPDIR;
          } else {
            process.env.TMPDIR = prevTmpDir;
          }
          try {
            chmodSync(roTmpDir, 0o755);
          } catch {}
        }
        rawDb.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] offline pin succeeds when another connection repairs a corrupt durable image before EIO on the final broken-file read", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r27-f3-final-broken-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const oldExpectedBytes = new Uint8Array([
        137, 80, 78, 71, 11, 22, 33, 44,
      ]);
      const corruptBytes = new Uint8Array([137, 80, 78, 71, 99, 99, 99, 99]);
      const altBytes = new Uint8Array([137, 80, 78, 71, 55, 66, 77, 88]);
      const oldHash = sha256BytesHex(oldExpectedBytes);
      const altHash = sha256BytesHex(altBytes);
      const oldDurablePath = `file:///document/${SPACE_A}/${oldHash}.png`;
      const altDurablePath = `file:///document/${SPACE_A}/${altHash}.png`;
      const DOC_BROKEN = "11111111-1111-4111-8111-111111119927";
      const MEDIA_BROKEN = "22222222-2222-4222-8222-222222229927";
      const nowIso = "2026-12-15T09:00:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_BROKEN,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Final Broken EIO",
            author: null,
            canonicalUrl: "https://example.com/r27-f3",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339927",
            documentId: DOC_BROKEN,
            spaceId: SPACE_A,
            markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_BROKEN})`,
            extractedWith: "defuddle",
            contentHash: "snap-r27-f3",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_BROKEN,
          mediaId: MEDIA_BROKEN,
          spaceId: SPACE_A,
          localPath: oldDurablePath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: oldExpectedBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T09:00:01.000Z" },
      );

      const files = new Map<string, Uint8Array>([
        [oldDurablePath, corruptBytes],
        [altDurablePath, altBytes],
      ]);
      let oldReads = 0;
      let repaired = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          if (path === oldDurablePath) {
            oldReads += 1;
            if (oldReads === 3) {
              repaired = true;
              storeB.upsertDocumentMediaCache(
                {
                  documentId: DOC_BROKEN,
                  mediaId: MEDIA_BROKEN,
                  spaceId: SPACE_A,
                  localPath: altDurablePath,
                  storageRoot: "document",
                  mimeType: "image/png",
                  byteSize: altBytes.byteLength,
                  width: 10,
                  height: 10,
                },
                { nowIso: "2026-12-15T09:00:02.000Z" },
              );
              throw new Error("EIO: old broken file read error");
            }
          }
          return files.get(path) ?? null;
        },
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const pinRes = await applyReading({
        kind: "pin_offline",
        documentId: DOC_BROKEN,
        sessionUserId: USER_ID,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: "2026-12-15T09:00:03.000Z",
      });

      expect(repaired).toBe(true);
      expect(oldReads).toBe(3);
      expect(pinRes.ok).toBe(true);
      if (pinRes.ok) {
        expect(pinRes.value.offlineReady).toBe(true);
        expect(pinRes.value.pinnedDocumentIds).toEqual([DOC_BROKEN]);
      }
      const mediaRow = storeA.listDocumentMedia(DOC_BROKEN)[0];
      expect(mediaRow?.local_path).toBe(altDurablePath);
      expect(mediaRow?.storage_root).toBe("document");
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] Expo and deferred-transaction pin APIs never throw SQLITE_BUSY_SNAPSHOT when another connection tombstones the Document before pin insert", async () => {
    for (const mode of ["expo", "deferred_driver"] as const) {
      const tmpDir = mkdtempSync(
        join(tmpdir(), `almetia-r27-f4-pin-tombstone-${mode}-`),
      );
      const dbPath = join(tmpDir, "space.sqlite");
      const rawA = new Database(dbPath);
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const DOC_R27_4 = "11111111-1111-4111-8111-111111119928";
      const nowIso = "2026-12-15T09:10:00.000Z";
      let armed = false;
      let tombstonedMidTx = false;
      let tombstoneVersion = 2;
      const tombstoneDocFromB = () => {
        if (!armed || tombstonedMidTx) return;
        tombstonedMidTx = true;
        const version = tombstoneVersion;
        try {
          storeB.applyDelta({
            cursorXid: version,
            cursorSeq: version + 1,
            hasMore: false,
            documents: [
              {
                id: DOC_R27_4,
                spaceId: SPACE_A,
                kind: "web",
                title: "Doc Tombstoned Mid Tx",
                author: null,
                canonicalUrl: "https://example.com/r27-f4",
                readingStatus: "later",
                brainStatus: "none",
                fetchStatus: "ready",
                readingProgress: 0,
                syncSeq: version,
                updatedAt: "2026-12-15T09:10:01.000Z",
                deletedAt: "2026-12-15T09:10:01.000Z",
              },
            ],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
            projects: [],
            projectItems: [],
          });
        } catch {}
      };

      const expoDriver = wrapExpoSqlite({
        execSync(sqlText: string) {
          rawA.exec(sqlText);
        },
        runSync(sqlText: string, ...params: readonly SqliteParam[]) {
          if (sqlText.includes("insert into pinned_offline_documents")) {
            tombstoneDocFromB();
          }
          return rawA.query(sqlText).run(...params);
        },
        getAllSync(sqlText: string, ...params: readonly SqliteParam[]) {
          const rows = rawA
            .query(sqlText)
            .all(...params)
            .filter(
              (row): row is Record<string, unknown> =>
                typeof row === "object" && row !== null,
            );
          if (
            sqlText.includes("from documents") &&
            sqlText.includes("deleted_at is null")
          ) {
            tombstoneDocFromB();
          }
          return rows;
        },
        withTransactionSync(fn: () => void) {
          rawA.exec("BEGIN");
          try {
            fn();
            rawA.exec("COMMIT");
          } catch (error) {
            try {
              rawA.exec("ROLLBACK");
            } catch {}
            throw error;
          }
        },
        closeSync() {
          rawA.close();
        },
      });

      const storeA = createLocalSpaceStore(
        mode === "expo"
          ? expoDriver
          : {
              ...expoDriver,
              transaction<T>(fn: () => T): T {
                rawA.exec("BEGIN");
                try {
                  const value = fn();
                  rawA.exec("COMMIT");
                  return value;
                } catch (error) {
                  try {
                    rawA.exec("ROLLBACK");
                  } catch {}
                  throw error;
                }
              },
            },
      );

      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
        storeA.applyDelta({
          cursorXid: 1,
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_R27_4,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc Tombstoned Mid Tx",
              author: null,
              canonicalUrl: "https://example.com/r27-f4",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });

        armed = true;
        const pinned = storeA.pinDocumentOfflineIfMediaDurable(
          DOC_R27_4,
          SPACE_A,
          nowIso,
        );
        armed = false;
        expect(tombstonedMidTx).toBe(true);
        if (mode === "expo") {
          expect(pinned).toBe(true);
          expect(storeA.listPinnedOfflineDocumentIds(SPACE_A)).toEqual([
            DOC_R27_4,
          ]);
        } else {
          expect(pinned).toBe(false);
          expect(storeA.listPinnedOfflineDocumentIds(SPACE_A)).toEqual([]);
        }

        tombstonedMidTx = false;
        storeB.applyDelta({
          cursorXid: 3,
          cursorSeq: 4,
          hasMore: false,
          documents: [
            {
              id: DOC_R27_4,
              spaceId: SPACE_A,
              kind: "web",
              title: "Doc Tombstoned Mid Tx",
              author: null,
              canonicalUrl: "https://example.com/r27-f4",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 3,
              updatedAt: "2026-12-15T09:10:02.000Z",
              deletedAt: null,
            },
          ],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });
        storeA.unpinDocumentOffline(DOC_R27_4, "2026-12-15T09:10:02.500Z");

        const { backend } = createMemoryMediaFs();
        tombstoneVersion = 4;
        armed = true;
        const res = await applyReading({
          kind: "pin_offline",
          documentId: DOC_R27_4,
          sessionUserId: USER_ID,
          getStore: () => storeA,
          fileBackend: backend,
          nowIso: "2026-12-15T09:10:03.000Z",
        });
        armed = false;
        expect(tombstonedMidTx).toBe(true);
        if (mode === "expo") {
          expect(res.ok).toBe(true);
        } else {
          expect(res.ok).toBe(false);
          if (!res.ok) {
            expect(res.error.kind).toBe("Conflict");
          }
          expect(storeA.listPinnedOfflineDocumentIds(SPACE_A)).toEqual([]);
        }
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] pin_offline derives offlineReady inside the same SQLite snapshot as the returned cache summary", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r27-f5-offline-ready-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const DOC_SNAP = "11111111-1111-4111-8111-111111119929";
    const SNAP_ID = "33333333-3333-4333-8333-333333339929";
    const nowIso = "2026-12-15T09:20:00.000Z";
    let unpinnedOnNotify = false;
    const unsubscribe = subscribeMobileSpaceView(() => {
      if (unpinnedOnNotify || !storeB.isDocumentPinnedOffline(DOC_SNAP)) {
        return;
      }
      unpinnedOnNotify = true;
      storeB.unpinDocumentOffline(DOC_SNAP, "2026-12-15T09:20:01.000Z");
      storeB.applyDelta({
        cursorXid: 2,
        cursorSeq: 3,
        hasMore: false,
        documents: [],
        snapshots: [
          {
            id: SNAP_ID,
            documentId: DOC_SNAP,
            spaceId: SPACE_A,
            markdownContent: "Text-only snapshot",
            extractedWith: "defuddle",
            contentHash: "snap-r27-f5",
            capturedAt: nowIso,
            syncSeq: 3,
            deletedAt: "2026-12-15T09:20:01.000Z",
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
    });

    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_SNAP,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Snapshot Tombstoned On Notify",
            author: null,
            canonicalUrl: "https://example.com/r27-f5",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: SNAP_ID,
            documentId: DOC_SNAP,
            spaceId: SPACE_A,
            markdownContent: "Text-only snapshot",
            extractedWith: "defuddle",
            contentHash: "snap-r27-f5",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      const { backend } = createMemoryMediaFs();
      const res = await applyReading({
        kind: "pin_offline",
        documentId: DOC_SNAP,
        sessionUserId: USER_ID,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso,
      });

      expect(unpinnedOnNotify).toBe(true);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.pinnedDocumentIds).toEqual([]);
        expect(res.value.cacheBreakdown?.totalBytes).toBe(0);
        expect(res.value.offlineReady).toBe(false);
      }
      expect(storeA.getLatestSnapshot(DOC_SNAP)).toBeNull();
    } finally {
      unsubscribe();
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] pending media lease release retries cancel immediately when the owner store closes", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r27-f6-close-cancel-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const lockerDb = new Database(dbPath);
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const docDir = join(tmpDir, "document", SPACE_A);
      mkdirSync(docDir, { recursive: true });
      const stagingPath = join(docDir, "staging-r27-f6.png.tmp-1");
      writeFileSync(stagingPath, new Uint8Array([1, 2, 3, 4]));

      let releaseCalls = 0;
      const storeASpy: LocalSpaceStore = {
        ...storeA,
        releaseMediaWriteLease(leaseId) {
          releaseCalls += 1;
          return storeA.releaseMediaWriteLease(leaseId);
        },
      };

      const releaseStaging = acquireActiveMediaWritePath(
        stagingPath,
        storeASpy,
      );
      lockerDb.exec("BEGIN IMMEDIATE");
      try {
        releaseStaging();
      } finally {
        lockerDb.exec("COMMIT");
      }
      expect(releaseCalls).toBe(1);

      storeA.wipe();
      storeA.close();

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(releaseCalls).toBe(1);
    } finally {
      lockerDb.close();
      try {
        storeA.close();
      } catch {}
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] pin_offline rechecks the current durable media row when a valid alternate path replaces and removes the old file during post-pin verification", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r28-f5-postpin-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const oldBytes = new Uint8Array([137, 80, 78, 71, 1, 3, 5, 7]);
      const altBytes = new Uint8Array([137, 80, 78, 71, 2, 4, 6, 8]);
      const oldHash = sha256BytesHex(oldBytes);
      const altHash = sha256BytesHex(altBytes);
      const oldDurablePath = `file:///document/${SPACE_A}/${oldHash}.png`;
      const altDurablePath = `file:///document/${SPACE_A}/${altHash}.png`;
      const DOC_R28_5 = "11111111-1111-4111-8111-111111119930";
      const MEDIA_R28_5 = "22222222-2222-4222-8222-222222229930";
      const nowIso = "2026-12-15T09:30:00.000Z";

      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_R28_5,
            spaceId: SPACE_A,
            kind: "web",
            title: "Doc Post-Pin Repair",
            author: null,
            canonicalUrl: "https://example.com/r28-f5",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339930",
            documentId: DOC_R28_5,
            spaceId: SPACE_A,
            markdownContent: `Doc\n\n![Img](almetia-media:${MEDIA_R28_5})`,
            extractedWith: "defuddle",
            contentHash: "snap-r28-f5",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      storeA.upsertDocumentMediaCache(
        {
          documentId: DOC_R28_5,
          mediaId: MEDIA_R28_5,
          spaceId: SPACE_A,
          localPath: oldDurablePath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: oldBytes.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T09:30:01.000Z" },
      );

      const files = new Map<string, Uint8Array>([
        [oldDurablePath, oldBytes],
        [altDurablePath, altBytes],
      ]);
      let swappedDuringPostPinRead = false;
      const backend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => {
          if (
            path === oldDurablePath &&
            !swappedDuringPostPinRead &&
            storeA.isDocumentPinnedOffline(DOC_R28_5)
          ) {
            swappedDuringPostPinRead = true;
            storeB.upsertDocumentMediaCache(
              {
                documentId: DOC_R28_5,
                mediaId: MEDIA_R28_5,
                spaceId: SPACE_A,
                localPath: altDurablePath,
                storageRoot: "document",
                mimeType: "image/png",
                byteSize: altBytes.byteLength,
                width: 10,
                height: 10,
              },
              { nowIso: "2026-12-15T09:30:02.000Z" },
            );
            files.delete(oldDurablePath);
            return null;
          }
          return files.get(path) ?? null;
        },
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const res = await applyReading({
        kind: "pin_offline",
        documentId: DOC_R28_5,
        sessionUserId: USER_ID,
        getStore: () => storeA,
        fileBackend: backend,
        nowIso: "2026-12-15T09:30:03.000Z",
      });

      expect(swappedDuringPostPinRead).toBe(true);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.offlineReady).toBe(true);
        expect(res.value.pinnedDocumentIds).toEqual([DOC_R28_5]);
      }
      expect(storeA.listDocumentMedia(DOC_R28_5)[0]?.local_path).toBe(
        altDurablePath,
      );
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-3] pin_offline returns offlineReady true when five or more durable images each swap once during post-pin verification, and false when one replacement is invalid", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r29-f2-postpin-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_A, USER_ID);
      const nowIso = "2026-12-15T10:00:00.000Z";

      const runMultiImageSwapCase = async (params: {
        readonly docId: string;
        readonly snapId: string;
        readonly count: number;
        readonly corruptLastReplacement: boolean;
        readonly sequentialSwaps?: boolean;
      }) => {
        const mediaEntries = Array.from({ length: params.count }, (_, idx) => {
          const id = `22222222-2222-4222-8222-22222222${String(9100 + params.count * 10 + idx + (params.sequentialSwaps ? 500 : 0)).padStart(4, "0")}`;
          const oldBytes = new Uint8Array([137, 80, 78, 71, 1, idx + 1, 5, 7]);
          const altBytes = new Uint8Array([137, 80, 78, 71, 2, idx + 1, 6, 8]);
          const altDiskBytes =
            params.corruptLastReplacement && idx === params.count - 1
              ? new Uint8Array([0, 0, 0, 0, 9, idx + 1, 5, 7])
              : altBytes;
          const oldPath = `file:///document/${SPACE_A}/${sha256BytesHex(oldBytes)}.png`;
          const altPath = `file:///document/${SPACE_A}/${sha256BytesHex(altBytes)}.png`;
          return { id, oldBytes, altBytes, altDiskBytes, oldPath, altPath };
        });

        storeA.applyDelta({
          cursorXid: 1,
          cursorSeq: 10 + params.count + (params.sequentialSwaps ? 100 : 0),
          hasMore: false,
          documents: [
            {
              id: params.docId,
              spaceId: SPACE_A,
              kind: "web",
              title: `Doc Multi Swap ${String(params.count)}`,
              author: null,
              canonicalUrl: `https://example.com/r29-f2-${params.docId}`,
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 10 + params.count + (params.sequentialSwaps ? 100 : 0),
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: params.snapId,
              documentId: params.docId,
              spaceId: SPACE_A,
              markdownContent: mediaEntries
                .map((m, idx) => `![Img ${String(idx)}](almetia-media:${m.id})`)
                .join("\n\n"),
              extractedWith: "defuddle",
              contentHash: `snap-${params.snapId}`,
              capturedAt: nowIso,
              syncSeq: 10 + params.count + (params.sequentialSwaps ? 100 : 0),
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });

        const files = new Map<string, Uint8Array>();
        const entryByOldPath = new Map<
          string,
          {
            readonly index: number;
            readonly entry: (typeof mediaEntries)[number];
          }
        >();
        for (let idx = 0; idx < mediaEntries.length; idx += 1) {
          const entry = mediaEntries[idx];
          if (entry === undefined) continue;
          storeA.upsertDocumentMediaCache(
            {
              documentId: params.docId,
              mediaId: entry.id,
              spaceId: SPACE_A,
              localPath: entry.oldPath,
              storageRoot: "document",
              mimeType: "image/png",
              byteSize: entry.oldBytes.byteLength,
              width: 10,
              height: 10,
            },
            { nowIso: "2026-12-15T10:00:01.000Z" },
          );
          files.set(entry.oldPath, entry.oldBytes);
          files.set(entry.altPath, entry.altDiskBytes);
          entryByOldPath.set(entry.oldPath, { index: idx, entry });
        }

        const swappedIds = new Set<string>();
        const entryByAltPath = new Map<
          string,
          {
            readonly index: number;
            readonly entry: (typeof mediaEntries)[number];
          }
        >();
        for (let idx = 0; idx < mediaEntries.length; idx += 1) {
          const entry = mediaEntries[idx];
          if (entry !== undefined) {
            entryByAltPath.set(entry.altPath, { index: idx, entry });
          }
        }
        const commitSwap = (target: (typeof mediaEntries)[number]) => {
          swappedIds.add(target.id);
          storeB.upsertDocumentMediaCache(
            {
              documentId: params.docId,
              mediaId: target.id,
              spaceId: SPACE_A,
              localPath: target.altPath,
              storageRoot: "document",
              mimeType: "image/png",
              byteSize: target.altBytes.byteLength,
              width: 10,
              height: 10,
            },
            { nowIso: "2026-12-15T10:00:02.000Z" },
          );
          files.delete(target.oldPath);
        };
        const backend: MobileMediaFileBackend = {
          mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
            `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${extension}`,
          ensureSpaceMediaDir: async () => {},
          fileExists: async (path) => files.has(path),
          getFileSize: async (path) => files.get(path)?.byteLength ?? null,
          readFileBytes: async (path) => {
            const match = entryByOldPath.get(path);
            if (
              match !== undefined &&
              !swappedIds.has(match.entry.id) &&
              storeA.isDocumentPinnedOffline(params.docId)
            ) {
              if (params.sequentialSwaps !== true || match.index === 0) {
                commitSwap(match.entry);
                return null;
              }
            }
            const altMatch = entryByAltPath.get(path);
            if (
              params.sequentialSwaps === true &&
              altMatch !== undefined &&
              storeA.isDocumentPinnedOffline(params.docId)
            ) {
              const nextEntry = mediaEntries[altMatch.index + 1];
              if (nextEntry !== undefined && !swappedIds.has(nextEntry.id)) {
                commitSwap(nextEntry);
              }
            }
            return files.get(path) ?? null;
          },
          downloadToPath: async () => {},
          deleteFileIfExists: async (path) => {
            files.delete(path);
          },
          purgeAllMedia: async () => {
            files.clear();
          },
        };

        const res = await applyReading({
          kind: "pin_offline",
          documentId: params.docId,
          sessionUserId: USER_ID,
          getStore: () => storeA,
          fileBackend: backend,
          nowIso: "2026-12-15T10:00:03.000Z",
        });

        return { res, swappedCount: swappedIds.size };
      };

      const fiveValid = await runMultiImageSwapCase({
        docId: "11111111-1111-4111-8111-111111119941",
        snapId: "33333333-3333-4333-8333-333333339941",
        count: 5,
        corruptLastReplacement: false,
      });
      expect(fiveValid.swappedCount).toBe(5);
      expect(fiveValid.res.ok).toBe(true);
      if (fiveValid.res.ok) {
        expect(fiveValid.res.value.offlineReady).toBe(true);
      }

      const fiveSequential = await runMultiImageSwapCase({
        docId: "11111111-1111-4111-8111-111111119944",
        snapId: "33333333-3333-4333-8333-333333339944",
        count: 5,
        corruptLastReplacement: false,
        sequentialSwaps: true,
      });
      expect(fiveSequential.swappedCount).toBe(5);
      expect(fiveSequential.res.ok).toBe(true);
      if (fiveSequential.res.ok) {
        expect(fiveSequential.res.value.offlineReady).toBe(true);
      }

      const sevenValid = await runMultiImageSwapCase({
        docId: "11111111-1111-4111-8111-111111119942",
        snapId: "33333333-3333-4333-8333-333333339942",
        count: 7,
        corruptLastReplacement: false,
      });
      expect(sevenValid.swappedCount).toBe(7);
      expect(sevenValid.res.ok).toBe(true);
      if (sevenValid.res.ok) {
        expect(sevenValid.res.value.offlineReady).toBe(true);
      }

      const fiveOneCorrupt = await runMultiImageSwapCase({
        docId: "11111111-1111-4111-8111-111111119943",
        snapId: "33333333-3333-4333-8333-333333339943",
        count: 5,
        corruptLastReplacement: true,
      });
      expect(fiveOneCorrupt.swappedCount).toBe(5);
      expect(fiveOneCorrupt.res.ok).toBe(true);
      if (fiveOneCorrupt.res.ok) {
        expect(fiveOneCorrupt.res.value.offlineReady).toBe(false);
      }
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-5] cleans up a late non-atomic Space A download after sign-out and Space B activation even with prior path commits", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r31-f3-nonatomic-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const store = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      const nowIso = "2026-12-15T12:00:00.000Z";
      const docA = "11111111-1111-4111-8111-111111119951";
      const mediaA = "22222222-2222-4222-8222-222222229951";
      const bytesA = new Uint8Array([137, 80, 78, 71, 7, 8, 9, 10]);
      const hashA = sha256BytesHex(bytesA);
      const pathA = `file:///document/${SPACE_A}/${hashA}.png`;
      const pathB = `file:///document/${SPACE_B}/${hashA}.png`;

      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: docA,
            spaceId: SPACE_A,
            kind: "web",
            title: "Pinned Space A Non-Atomic",
            author: null,
            canonicalUrl: "https://example.com/r31-f3",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "33333333-3333-4333-8333-333333339951",
            documentId: docA,
            spaceId: SPACE_A,
            markdownContent: `![Img](almetia-media:${mediaA})`,
            extractedWith: "defuddle",
            contentHash: "snap-r31-f3",
            capturedAt: nowIso,
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      store.upsertDocumentMediaCache(
        {
          documentId: docA,
          mediaId: mediaA,
          spaceId: SPACE_A,
          localPath: pathA,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: bytesA.byteLength,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T12:00:01.000Z" },
      );
      const revBeforeMissing = store.listDocumentMedia(docA)[0]?.revision ?? 1;
      store.markDocumentMediaMissingOnDisk(
        docA,
        [
          {
            mediaId: mediaA,
            expectedLocalPath: pathA,
            expectedRevision: revBeforeMissing,
          },
        ],
        "2026-12-15T12:00:02.000Z",
      );
      store.pinDocumentOffline(docA, SPACE_A, "2026-12-15T12:00:03.000Z");
      expect(store.getMediaPathCommitSeq(pathA)).toBeGreaterThan(0);

      const files = new Map<string, Uint8Array>();
      let markDownloadEntered: (() => void) | null = null;
      const downloadEntered = new Promise<void>((resolve) => {
        markDownloadEntered = resolve;
      });
      const gate: { release: (() => void) | null } = { release: null };

      const nonAtomicBackend: MobileMediaFileBackend = {
        mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
          `file:///${root === "document" ? "document" : "cache"}/${spaceId}/${contentHash}.${extension}`,
        ensureSpaceMediaDir: async () => {},
        fileExists: async (path) => files.has(path),
        getFileSize: async (path) => files.get(path)?.byteLength ?? null,
        readFileBytes: async (path) => files.get(path) ?? null,
        downloadToPath: async (_url, targetPath) => {
          markDownloadEntered?.();
          await new Promise<void>((resolve) => {
            gate.release = resolve;
          });
          files.set(targetPath, new Uint8Array(bytesA));
        },
        deleteFileIfExists: async (path) => {
          files.delete(path);
        },
        purgeAllMedia: async () => {
          files.clear();
        },
      };

      const fetchFn: SyncFetch = async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: SPACE_A }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/v1/sync/pull")) {
          return new Response(
            JSON.stringify({
              cursorXid: 1,
              cursorSeq: 2,
              hasMore: false,
              documents: [],
              snapshots: [],
              highlights: [],
              recallCards: [],
              notes: [],
              projects: [],
              projectItems: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v1/media/resolve")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  mediaId: mediaA,
                  url: "https://media.example.com/r31-f3.png",
                  expiresAt: "2026-12-15T16:00:00.000Z",
                  mimeType: "image/png",
                  byteSize: bytesA.byteLength,
                  contentHash: hashA,
                  width: 10,
                  height: 10,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const syncPromise = syncMobileSpace({
        store,
        apiBaseUrl: "https://api.example.com",
        authToken: "token-a",
        userId: USER_ID,
        fetchFn,
        nowIso,
        hydratePinnedDocumentMedia: async ({
          documentId,
          spaceId,
          markdownContent,
          authToken,
          userId,
          signal,
        }) => {
          if (userId === undefined || userId.length === 0) return;
          await ensureDocumentMediaCached({
            apiBaseUrl: "https://api.example.com",
            authToken,
            sessionUserId: userId,
            spaceId,
            documentId,
            mediaSlots: projectMarkdownToReaderText(markdownContent).media,
            getStore: () => store,
            fileBackend: nonAtomicBackend,
            fetchFn,
            signal,
          });
        },
      });

      await downloadEntered;

      const signOutOutcome = await performMobileSignOut({
        store,
        storage: {
          getItem: async () => null,
          setItem: async () => {},
          removeItem: async () => {},
          clearAll: async () => {},
        },
        purgeLocalMedia: () => nonAtomicBackend.purgeAllMedia(),
        wipeAppGroup: async () => true,
        force: true,
      });
      expect(signOutOutcome.status).toBe("signed_out");

      const syncOutcome = await syncPromise;
      expect(syncOutcome.cancelled).toBe(true);

      store.setActiveSpaceOwner(SPACE_B, "user-space-b");
      files.set(pathB, new Uint8Array(bytesA));

      gate.release?.();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(files.has(pathA)).toBe(false);
      expect(files.has(pathB)).toBe(true);
    } finally {
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-5] sign-out and Space switch wait for startup media sweep and purge recovery without SQLITE_BUSY", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r32-signout-sweep-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const mediaRoot = join(tmpDir, "media");
    const markerPath = join(tmpDir, "pending-purge.marker");
    mkdirSync(mediaRoot, { recursive: true });

    const store = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const observer = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      store.initSchema();
      const nowIso = "2026-12-15T12:00:00.000Z";
      const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const imageHash = sha256BytesHex(imageBytes);

      const seedSpace = (spaceId: string, docId: string): string => {
        store.setActiveSpaceOwner(spaceId, USER_ID);
        store.applyDelta({
          cursorXid: 1,
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: docId,
              spaceId,
              title: "Cached Document",
              author: null,
              canonicalUrl: `https://example.com/${docId}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              syncXid: 1,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "55555555-5555-4555-8555-555555555599",
              spaceId,
              documentId: docId,
              markdownContent: `![Img](almetia-media:${MEDIA_1})`,
              contentHash: `snap-${docId}`,
              extractedWith: "defuddle",
              capturedAt: nowIso,
              syncSeq: 1,
              syncXid: 1,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });
        const spaceDir = join(mediaRoot, spaceId);
        mkdirSync(spaceDir, { recursive: true });
        const filePath = join(spaceDir, `${imageHash}.png`);
        writeFileSync(filePath, imageBytes);
        store.upsertDocumentMediaCache({
          documentId: docId,
          mediaId: MEDIA_1,
          spaceId,
          localPath: filePath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: imageBytes.byteLength,
        });
        return filePath;
      };

      const makeDiskBackend = (overrides: {
        readonly onSweep?: (
          livePaths: ReadonlySet<string>,
        ) => Promise<readonly string[]>;
        readonly onPurgeUnreferenced?: (
          livePaths: ReadonlySet<string>,
        ) => Promise<readonly string[]>;
        readonly failPurgeAll?: boolean;
      }): MobileMediaFileBackend => ({
        ensureSpaceMediaDir: async (spaceId) => {
          const dir = join(mediaRoot, spaceId);
          mkdirSync(dir, { recursive: true });
        },
        mediaFilePath: (spaceId, contentHash, extension) =>
          join(mediaRoot, spaceId, `${contentHash}.${extension}`),
        fileExists: async (path) => existsSync(path),
        readFileBytes: async (path) =>
          existsSync(path) ? new Uint8Array(readFileSync(path)) : null,
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          if (existsSync(path)) {
            unlinkSync(path);
          }
        },
        sweepLeftoverMedia: async (livePaths) =>
          overrides.onSweep !== undefined
            ? await overrides.onSweep(livePaths)
            : [],
        purgeUnreferencedMedia: async (livePaths) =>
          overrides.onPurgeUnreferenced !== undefined
            ? await overrides.onPurgeUnreferenced(livePaths)
            : [],
        markPendingMediaPurge: async () => {
          writeFileSync(markerPath, nowIso);
        },
        hasPendingMediaPurge: async () => existsSync(markerPath),
        clearPendingMediaPurge: async () => {
          if (existsSync(markerPath)) {
            unlinkSync(markerPath);
          }
        },
        purgeAllMedia: async () => {
          if (overrides.failPurgeAll === true) {
            throw new Error("Simulated purgeAllMedia failure");
          }
          rmSync(mediaRoot, { recursive: true, force: true });
          mkdirSync(mediaRoot, { recursive: true });
        },
      });

      const emptyStorage = {
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
        clearAll: async () => {},
      };

      const mediaPathA = seedSpace(SPACE_A, DOC_OLD);
      const sweepState: {
        livePaths: ReadonlySet<string> | null;
        markEntered?: () => void;
        release?: () => void;
      } = { livePaths: null };
      const sweepEntered = new Promise<void>((resolve) => {
        sweepState.markEntered = resolve;
      });
      const sweepGate = new Promise<void>((resolve) => {
        sweepState.release = resolve;
      });
      const signOutBackend = makeDiskBackend({
        onSweep: async (livePaths) => {
          sweepState.livePaths = livePaths;
          sweepState.markEntered?.();
          await sweepGate;
          return [];
        },
      });

      const recovery1 = recoverMediaStorageOnStartup({
        getStore: () => store,
        fileBackend: signOutBackend,
      });
      await sweepEntered;
      expect(sweepState.livePaths?.has(mediaPathA)).toBe(true);

      const signOutPromise = performMobileSignOut({
        store,
        storage: emptyStorage,
        purgeLocalMedia: () => signOutBackend.purgeAllMedia(),
        markPendingMediaPurge: () => signOutBackend.markPendingMediaPurge?.(),
        clearPendingMediaPurge: () => signOutBackend.clearPendingMediaPurge?.(),
        wipeAppGroup: async () => true,
        force: true,
      });

      let signOutSettledEarly = false;
      void signOutPromise.then(
        () => {
          signOutSettledEarly = true;
        },
        () => {
          signOutSettledEarly = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(signOutSettledEarly).toBe(false);

      sweepState.release?.();
      const [signOutOutcome] = await Promise.all([signOutPromise, recovery1]);
      expect(signOutOutcome.status).toBe("signed_out");
      expect(observer.listDocuments()).toEqual([]);
      expect(observer.getActiveSpaceId()).toBeNull();
      expect(observer.getVerifiedUserId()).toBeNull();
      expect(existsSync(mediaPathA)).toBe(false);
      expect(existsSync(markerPath)).toBe(false);

      const mediaPathSwitch = seedSpace(SPACE_A, DOC_OLD);
      const switchState: { markEntered?: () => void; release?: () => void } =
        {};
      const switchSweepEntered = new Promise<void>((resolve) => {
        switchState.markEntered = resolve;
      });
      const switchSweepGate = new Promise<void>((resolve) => {
        switchState.release = resolve;
      });
      const switchBackend = makeDiskBackend({
        onSweep: async () => {
          switchState.markEntered?.();
          await switchSweepGate;
          return [];
        },
      });

      const recovery2 = recoverMediaStorageOnStartup({
        getStore: () => store,
        fileBackend: switchBackend,
      });
      await switchSweepEntered;

      const switchPromise = performMobileSpaceSwitch({
        store,
        nextSpaceId: SPACE_B,
        clearSessionKeys: false,
        purgeLocalMedia: () => switchBackend.purgeAllMedia(),
        markPendingMediaPurge: () => switchBackend.markPendingMediaPurge?.(),
        clearPendingMediaPurge: () => switchBackend.clearPendingMediaPurge?.(),
        clearProjectsSnapshot: async () => true,
        wipeAppGroup: async () => true,
        force: true,
      });

      await new Promise((resolve) => setTimeout(resolve, 25));
      switchState.release?.();
      const [switchOutcome] = await Promise.all([switchPromise, recovery2]);
      expect(switchOutcome.status).toBe("switched");
      expect(observer.listDocuments()).toEqual([]);
      expect(observer.getActiveSpaceId()).toBe(SPACE_B);
      expect(observer.getVerifiedUserId()).toBeNull();
      expect(existsSync(mediaPathSwitch)).toBe(false);
      expect(existsSync(markerPath)).toBe(false);

      const mediaPathPurge = seedSpace(SPACE_A, DOC_OLD);
      writeFileSync(markerPath, nowIso);
      const purgeState: { markEntered?: () => void; release?: () => void } = {};
      const purgeEntered = new Promise<void>((resolve) => {
        purgeState.markEntered = resolve;
      });
      const purgeGate = new Promise<void>((resolve) => {
        purgeState.release = resolve;
      });
      let sweepCalledAfterInvalidatedPurge = false;
      const pendingPurgeBackend = makeDiskBackend({
        onPurgeUnreferenced: async () => {
          purgeState.markEntered?.();
          await purgeGate;
          return [];
        },
        onSweep: async () => {
          sweepCalledAfterInvalidatedPurge = true;
          return [];
        },
        failPurgeAll: true,
      });

      const recovery3 = recoverMediaStorageOnStartup({
        getStore: () => store,
        fileBackend: pendingPurgeBackend,
      });
      await purgeEntered;

      const signOutDuringPurgePromise = performMobileSignOut({
        store,
        storage: emptyStorage,
        purgeLocalMedia: () => pendingPurgeBackend.purgeAllMedia(),
        markPendingMediaPurge: () =>
          pendingPurgeBackend.markPendingMediaPurge?.(),
        clearPendingMediaPurge: () =>
          pendingPurgeBackend.clearPendingMediaPurge?.(),
        wipeAppGroup: async () => true,
        force: true,
      });

      await new Promise((resolve) => setTimeout(resolve, 25));
      purgeState.release?.();
      const [signOutDuringPurgeOutcome, recovery3Outcome] = await Promise.all([
        signOutDuringPurgePromise,
        recovery3,
      ]);
      expect(signOutDuringPurgeOutcome.status).toBe("signed_out");
      expect(recovery3Outcome.recoveredPendingPurge).toBe(false);
      expect(sweepCalledAfterInvalidatedPurge).toBe(false);
      expect(observer.listDocuments()).toEqual([]);
      expect(observer.getActiveSpaceId()).toBeNull();
      expect(existsSync(mediaPathPurge)).toBe(true);
      expect(existsSync(markerPath)).toBe(true);
    } finally {
      observer.close();
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-5] aborting performMobileSpaceSwitch during markPendingMediaPurge releases lock and preserves Space A SQLite and media", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r33-f1-abort-switch-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const mediaPath = join(tmpDir, "space-a.png");
    const store = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const observer = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      store.initSchema();
      const nowIso = "2026-12-15T12:10:00.000Z";
      const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
      writeFileSync(mediaPath, imageBytes);
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Space A Cached Doc",
            author: null,
            canonicalUrl: "https://example.com/r33-f1",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "55555555-5555-4555-8555-555555555601",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r33-f1",
            extractedWith: "defuddle",
            capturedAt: nowIso,
            syncSeq: 1,
            syncXid: 1,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      store.upsertDocumentMediaCache({
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: mediaPath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: imageBytes.byteLength,
      });

      const controller = new AbortController();
      const markerGate: { entered?: () => void; release?: () => void } = {};
      const markerEntered = new Promise<void>((resolve) => {
        markerGate.entered = resolve;
      });
      const markerPending = new Promise<void>((resolve) => {
        markerGate.release = resolve;
      });
      let clearedShareKeys = false;
      let wipedAppGroup = false;

      const switchPromise = performMobileSpaceSwitch({
        store,
        nextSpaceId: SPACE_B,
        clearSessionKeys: false,
        signal: controller.signal,
        force: true,
        clearProjectsSnapshot: async () => true,
        markPendingMediaPurge: async () => {
          markerGate.entered?.();
          await markerPending;
        },
        purgeLocalMedia: async () => {
          if (existsSync(mediaPath)) {
            unlinkSync(mediaPath);
          }
        },
        clearShareKeys: async () => {
          clearedShareKeys = true;
        },
        wipeAppGroup: async () => {
          wipedAppGroup = true;
          return true;
        },
      });

      await markerEntered;
      controller.abort();
      await expect(switchPromise).rejects.toBeInstanceOf(
        MobileSyncAbortedError,
      );

      const lockAfterAbort = await Promise.race([
        store.withMediaWriteLock((tx) => tx.getActiveSpaceId()),
        new Promise<"timed_out">((resolve) => {
          setTimeout(() => resolve("timed_out"), 200);
        }),
      ]);
      expect(lockAfterAbort).toBe(SPACE_A);

      markerGate.release?.();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(observer.listDocuments().map((doc) => doc.id)).toEqual([DOC_OLD]);
      expect(observer.getActiveSpaceId()).toBe(SPACE_A);
      expect(existsSync(mediaPath)).toBe(true);
      expect(clearedShareKeys).toBe(false);
      expect(wipedAppGroup).toBe(false);
    } finally {
      observer.close();
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-5] startup media sweep allows offline Capture and Browse triage writes while blocking concurrent media writes across connections", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r33-f2-sweep-outbox-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const mediaPath = join(tmpDir, "cached-a.png");
    const store = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const observer = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      store.initSchema();
      const nowIso = "2026-12-15T12:20:00.000Z";
      const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 3, 5, 7]);
      writeFileSync(mediaPath, imageBytes);
      store.setActiveSpaceOwner(SPACE_A, USER_ID);
      markMobileSpaceVerified({
        userId: USER_ID,
        spaceId: SPACE_A,
        syncEpoch: getMobileSyncEpoch(),
        store,
      });
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Browse Archive Target",
            author: null,
            canonicalUrl: "https://example.com/r33-f2-doc",
            kind: "article",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "55555555-5555-4555-8555-555555555602",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r33-f2",
            extractedWith: "defuddle",
            capturedAt: nowIso,
            syncSeq: 1,
            syncXid: 1,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      store.upsertDocumentMediaCache({
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: mediaPath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: imageBytes.byteLength,
      });

      const sweepGate: {
        entered?: () => void;
        release?: () => void;
        fail?: boolean;
      } = { fail: false };
      const sweepEntered = new Promise<void>((resolve) => {
        sweepGate.entered = resolve;
      });
      const sweepPending = new Promise<void>((resolve) => {
        sweepGate.release = resolve;
      });
      const backend: MobileMediaFileBackend = {
        ensureSpaceMediaDir: async () => {},
        mediaFilePath: (spaceId, contentHash, extension) =>
          join(tmpDir, `${spaceId}-${contentHash}.${extension}`),
        fileExists: async (path) => existsSync(path),
        readFileBytes: async (path) =>
          existsSync(path) ? new Uint8Array(readFileSync(path)) : null,
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          if (existsSync(path)) unlinkSync(path);
        },
        purgeAllMedia: async () => {},
        sweepLeftoverMedia: async (livePaths) => {
          expect(livePaths.has(mediaPath)).toBe(true);
          sweepGate.entered?.();
          await sweepPending;
          if (sweepGate.fail) {
            throw new Error("Simulated EIO during sweep");
          }
          return [];
        },
      };

      const recovery = recoverMediaStorageOnStartup({
        getStore: () => store,
        fileBackend: backend,
      });
      await sweepEntered;

      const offlineFetch = async (): Promise<Response> => {
        throw new TypeError("Offline");
      };
      const shareResult = await saveShare({
        rawText: "https://example.com/offline-save-during-sweep",
        store,
        apiBaseUrl: "https://api.example.test",
        authToken: "token-r33",
        userId: USER_ID,
        spaceId: SPACE_A,
        nowIso,
        fetchFn: offlineFetch,
      });
      expect(shareResult.mode).toBe("queued_offline");

      const contentResult = await saveSharedContent({
        payload: {
          kind: "text",
          rawText: "https://example.com/offline-capture-during-sweep",
        },
        store,
        apiBaseUrl: "https://api.example.test",
        authToken: "token-r33",
        userId: USER_ID,
        spaceId: SPACE_A,
        nowIso,
        fetchFn: offlineFetch,
      });
      expect(contentResult.mode).toBe("queued_offline");

      const triageResult = queueMobileDocumentTriage({
        sessionUserId: USER_ID,
        getStore: () => store,
        documentId: DOC_OLD,
        readingStatus: "archived",
        nowIso,
      });
      expect(triageResult.kind).toBe("ok");

      const observedKinds = observer
        .listOutbox({ spaceId: SPACE_A })
        .map((item) => item.kind)
        .sort();
      expect(observedKinds).toEqual([
        "capture.create",
        "document.triage",
        "save_url",
      ]);

      expect(() =>
        store.acquireMediaWriteLease({
          leaseId: "same-store-blocked-lease",
          localPath: join(tmpDir, "blocked-a.png"),
        }),
      ).toThrow(/SQLITE_BUSY/);
      expect(() =>
        store.upsertDocumentMediaCache({
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: join(tmpDir, "blocked-a2.png"),
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: 8,
        }),
      ).toThrow(/SQLITE_BUSY/);
      expect(() =>
        observer.acquireMediaWriteLease({
          leaseId: "other-conn-blocked-lease",
          localPath: join(tmpDir, "blocked-b.png"),
        }),
      ).toThrow(/SQLITE_BUSY|database is locked/i);
      expect(() =>
        observer.upsertDocumentMediaCache({
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: join(tmpDir, "blocked-b2.png"),
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: 8,
        }),
      ).toThrow(/SQLITE_BUSY|database is locked/i);

      sweepGate.fail = true;
      sweepGate.release?.();
      await expect(recovery).rejects.toThrow("Simulated EIO during sweep");

      expect(
        observer
          .listOutbox({ spaceId: SPACE_A })
          .map((item) => item.kind)
          .sort(),
      ).toEqual(["capture.create", "document.triage", "save_url"]);

      observer.acquireMediaWriteLease({
        leaseId: "after-sweep-lease",
        localPath: join(tmpDir, "after-sweep.png"),
      });
      observer.releaseMediaWriteLease("after-sweep-lease");
    } finally {
      observer.close();
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] [criterion:CACHE-5] Expo runtimes without process.getBuiltinModule block concurrent media writes and pins on a second connection during startup sweep", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r34-f1-expo-sweep-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const openExpoWithoutBuiltin = (): {
      readonly store: LocalSpaceStore;
      readonly closeRaw: () => void;
    } => {
      const raw = new Database(dbPath);
      const expoLike: ExpoSqliteLike = {
        execSync(sqlText) {
          raw.exec(sqlText);
        },
        runSync(sqlText, ...params) {
          return raw.query(sqlText).run(...params);
        },
        getAllSync(sqlText, ...params) {
          return raw
            .query(sqlText)
            .all(...params)
            .filter(
              (row): row is Record<string, unknown> =>
                typeof row === "object" && row !== null,
            );
        },
        withTransactionSync(fn) {
          raw.transaction(fn).immediate();
        },
        closeSync() {
          raw.close();
        },
      };
      const originalGetBuiltin = Reflect.get(process, "getBuiltinModule");
      Reflect.set(process, "getBuiltinModule", undefined);
      try {
        const driver = wrapExpoSqlite(expoLike);
        expect(driver.mediaSweepLock).toBeUndefined();
        return {
          store: createLocalSpaceStore(driver),
          closeRaw: () => raw.close(),
        };
      } finally {
        Reflect.set(process, "getBuiltinModule", originalGetBuiltin);
      }
    };

    const { store: store1 } = openExpoWithoutBuiltin();
    const { store: store2 } = openExpoWithoutBuiltin();
    try {
      store1.initSchema();
      const nowIso = "2026-12-15T12:40:00.000Z";
      const existingPath = join(tmpDir, "existing.png");
      const newPinPath = join(tmpDir, "newly-pinned.png");
      const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]);
      writeFileSync(existingPath, imageBytes);
      store1.setActiveSpaceOwner(SPACE_A, USER_ID);
      store1.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_OLD,
            spaceId: SPACE_A,
            title: "Doc One",
            author: null,
            canonicalUrl: "https://example.com/r34-f1-a",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
          {
            id: DOC_NEW,
            spaceId: SPACE_A,
            title: "Doc Two",
            author: null,
            canonicalUrl: "https://example.com/r34-f1-b",
            kind: "article",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: nowIso,
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "55555555-5555-4555-8555-555555555610",
            spaceId: SPACE_A,
            documentId: DOC_OLD,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r34-f1-a",
            extractedWith: "defuddle",
            capturedAt: nowIso,
            syncSeq: 1,
            syncXid: 1,
            deletedAt: null,
          },
          {
            id: "55555555-5555-4555-8555-555555555611",
            spaceId: SPACE_A,
            documentId: DOC_NEW,
            markdownContent: `![Img](almetia-media:${MEDIA_1})`,
            contentHash: "snap-r34-f1-b",
            extractedWith: "defuddle",
            capturedAt: nowIso,
            syncSeq: 1,
            syncXid: 1,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      store1.upsertDocumentMediaCache({
        documentId: DOC_OLD,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: existingPath,
        storageRoot: "document",
        mimeType: "image/png",
        byteSize: imageBytes.byteLength,
      });

      const sweepGate: { entered?: () => void; release?: () => void } = {};
      const sweepEntered = new Promise<void>((resolve) => {
        sweepGate.entered = resolve;
      });
      const sweepPending = new Promise<void>((resolve) => {
        sweepGate.release = resolve;
      });
      const backend: MobileMediaFileBackend = {
        ensureSpaceMediaDir: async () => {},
        mediaFilePath: () => newPinPath,
        fileExists: async (path) => existsSync(path),
        readFileBytes: async (path) =>
          existsSync(path) ? new Uint8Array(readFileSync(path)) : null,
        downloadToPath: async () => {},
        deleteFileIfExists: async (path) => {
          if (existsSync(path)) unlinkSync(path);
        },
        purgeAllMedia: async () => {},
        sweepLeftoverMedia: async (livePaths) => {
          sweepGate.entered?.();
          await sweepPending;
          const removed: string[] = [];
          for (const candidate of [existingPath, newPinPath]) {
            if (existsSync(candidate) && !livePaths.has(candidate)) {
              unlinkSync(candidate);
              removed.push(candidate);
            }
          }
          return removed;
        },
      };

      const recovery = recoverMediaStorageOnStartup({
        getStore: () => store1,
        fileBackend: backend,
      });
      await sweepEntered;

      expect(() =>
        store2.acquireMediaWriteLease({
          leaseId: "expo-second-conn-lease",
          localPath: newPinPath,
        }),
      ).toThrow(/SQLITE_BUSY/);
      expect(() =>
        store2.upsertDocumentMediaCache({
          documentId: DOC_NEW,
          mediaId: MEDIA_1,
          spaceId: SPACE_A,
          localPath: newPinPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: imageBytes.byteLength,
        }),
      ).toThrow(/SQLITE_BUSY/);
      expect(() =>
        store2.pinDocumentOfflineIfMediaDurable(DOC_NEW, SPACE_A, nowIso),
      ).toThrow(/SQLITE_BUSY/);

      store2.enqueueOutbox(
        "r34-f1-outbox-during-expo-sweep",
        "save_url",
        { url: "https://example.com/r34-f1-outbox" },
        { spaceId: SPACE_A, createdAtIso: nowIso },
      );
      expect(
        store1.listOutbox({ spaceId: SPACE_A }).map((item) => item.id),
      ).toContain("r34-f1-outbox-during-expo-sweep");

      sweepGate.release?.();
      await recovery;

      writeFileSync(newPinPath, imageBytes);
      store2.upsertDocumentMediaCache({
        documentId: DOC_NEW,
        mediaId: MEDIA_1,
        spaceId: SPACE_A,
        localPath: newPinPath,
        storageRoot: "document",
        mimeType: "image/png",
        byteSize: imageBytes.byteLength,
      });
      expect(
        store2.pinDocumentOfflineIfMediaDurable(DOC_NEW, SPACE_A, nowIso),
      ).toBe(true);
      expect(existsSync(newPinPath)).toBe(true);
    } finally {
      store2.close();
      store1.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-5] sign-out and Space switch on a second Bun connection wait cleanly for another connection's startup sweep and support abort", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r34-f2-cross-conn-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const mediaPath = join(tmpDir, "space-a.png");
    const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      store1.initSchema();
      const nowIso = "2026-12-15T12:45:00.000Z";
      const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 4, 6, 8]);

      const seedSpace = (spaceId: string): void => {
        writeFileSync(mediaPath, imageBytes);
        store1.setActiveSpaceOwner(spaceId, USER_ID);
        store1.applyDelta({
          cursorXid: 1,
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: DOC_OLD,
              spaceId,
              title: "Cross-conn Doc",
              author: null,
              canonicalUrl: `https://example.com/r34-f2-${spaceId}`,
              kind: "article",
              readingStatus: "later",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 1,
              syncXid: 1,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "55555555-5555-4555-8555-555555555620",
              spaceId,
              documentId: DOC_OLD,
              markdownContent: `![Img](almetia-media:${MEDIA_1})`,
              contentHash: `snap-r34-f2-${spaceId}`,
              extractedWith: "defuddle",
              capturedAt: nowIso,
              syncSeq: 1,
              syncXid: 1,
              deletedAt: null,
            },
          ],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });
        store1.upsertDocumentMediaCache({
          documentId: DOC_OLD,
          mediaId: MEDIA_1,
          spaceId,
          localPath: mediaPath,
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: imageBytes.byteLength,
        });
      };

      const makeSweep = (): {
        readonly entered: Promise<void>;
        readonly release: () => void;
        readonly backend: MobileMediaFileBackend;
      } => {
        const gate: { entered?: () => void; release?: () => void } = {};
        const entered = new Promise<void>((resolve) => {
          gate.entered = resolve;
        });
        const pending = new Promise<void>((resolve) => {
          gate.release = resolve;
        });
        return {
          entered,
          release: () => {
            gate.release?.();
          },
          backend: {
            ensureSpaceMediaDir: async () => {},
            mediaFilePath: () => mediaPath,
            fileExists: async (path) => existsSync(path),
            readFileBytes: async (path) =>
              existsSync(path) ? new Uint8Array(readFileSync(path)) : null,
            downloadToPath: async () => {},
            deleteFileIfExists: async (path) => {
              if (existsSync(path)) unlinkSync(path);
            },
            purgeAllMedia: async () => {
              if (existsSync(mediaPath)) unlinkSync(mediaPath);
            },
            sweepLeftoverMedia: async () => {
              gate.entered?.();
              await pending;
              return [];
            },
          },
        };
      };

      const emptyStorage = {
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
        clearAll: async () => {},
      };

      seedSpace(SPACE_A);
      const sweep1 = makeSweep();
      const recovery1 = recoverMediaStorageOnStartup({
        getStore: () => store1,
        fileBackend: sweep1.backend,
      });
      await sweep1.entered;

      const signOutPromise = performMobileSignOut({
        store: store2,
        storage: emptyStorage,
        purgeLocalMedia: () => sweep1.backend.purgeAllMedia(),
        wipeAppGroup: async () => true,
        force: true,
      });
      let settledBeforeRelease = false;
      void signOutPromise.then(
        () => {
          settledBeforeRelease = true;
        },
        () => {
          settledBeforeRelease = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(settledBeforeRelease).toBe(false);

      sweep1.release();
      const [signOutResult] = await Promise.all([signOutPromise, recovery1]);
      expect(signOutResult.status).toBe("signed_out");
      expect(store1.listDocuments()).toEqual([]);
      expect(store1.getActiveSpaceId()).toBeNull();
      expect(existsSync(mediaPath)).toBe(false);

      seedSpace(SPACE_A);
      const sweep2 = makeSweep();
      const recovery2 = recoverMediaStorageOnStartup({
        getStore: () => store1,
        fileBackend: sweep2.backend,
      });
      await sweep2.entered;

      const switchPromise = performMobileSpaceSwitch({
        store: store2,
        nextSpaceId: SPACE_B,
        clearSessionKeys: false,
        purgeLocalMedia: () => sweep2.backend.purgeAllMedia(),
        clearProjectsSnapshot: async () => true,
        wipeAppGroup: async () => true,
        force: true,
      });
      let switchSettledEarly = false;
      void switchPromise.then(
        () => {
          switchSettledEarly = true;
        },
        () => {
          switchSettledEarly = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(switchSettledEarly).toBe(false);

      sweep2.release();
      const [switchResult] = await Promise.all([switchPromise, recovery2]);
      expect(switchResult.status).toBe("switched");
      expect(store1.listDocuments()).toEqual([]);
      expect(store1.getActiveSpaceId()).toBe(SPACE_B);
      expect(existsSync(mediaPath)).toBe(false);

      seedSpace(SPACE_B);
      const sweep3 = makeSweep();
      const recovery3 = recoverMediaStorageOnStartup({
        getStore: () => store1,
        fileBackend: sweep3.backend,
      });
      await sweep3.entered;

      const abortController = new AbortController();
      const abortedSwitch = performMobileSpaceSwitch({
        store: store2,
        nextSpaceId: SPACE_A,
        clearSessionKeys: false,
        signal: abortController.signal,
        purgeLocalMedia: () => sweep3.backend.purgeAllMedia(),
        clearProjectsSnapshot: async () => true,
        wipeAppGroup: async () => true,
        force: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      abortController.abort();
      await expect(abortedSwitch).rejects.toBeInstanceOf(
        MobileSyncAbortedError,
      );

      sweep3.release();
      await recovery3;
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(store1.listDocuments().map((doc) => doc.id)).toEqual([DOC_OLD]);
      expect(store1.getActiveSpaceId()).toBe(SPACE_B);
      expect(existsSync(mediaPath)).toBe(true);
    } finally {
      store2.close();
      store1.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:CACHE-4] [criterion:CACHE-5] Expo startup recovery waits past a crashed null-PID sweep lock and removes unused media on the first restart", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r35-f1-expo-restart-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const unusedPath = join(tmpDir, "unused-orphan.png");
    const raw1 = new Database(dbPath);
    raw1.exec("pragma journal_mode = WAL; pragma busy_timeout = 0;");
    const raw2 = new Database(dbPath);
    raw2.exec("pragma journal_mode = WAL; pragma busy_timeout = 0;");

    const makeExpoNoBuiltin = (raw: Database) => {
      const originalGetBuiltinModule = Reflect.get(process, "getBuiltinModule");
      Reflect.set(process, "getBuiltinModule", undefined);
      try {
        return wrapExpoSqlite({
          execSync(sqlText: string) {
            raw.exec(sqlText);
          },
          runSync(sqlText: string, ...params: readonly SqliteParam[]) {
            return raw.query(sqlText).run(...params);
          },
          getAllSync(sqlText: string, ...params: readonly SqliteParam[]) {
            return raw
              .query(sqlText)
              .all(...params)
              .filter(
                (row): row is Record<string, unknown> =>
                  typeof row === "object" && row !== null,
              );
          },
          withTransactionSync(fn: () => void) {
            raw.exec("BEGIN IMMEDIATE");
            try {
              fn();
              raw.exec("COMMIT");
            } catch (error) {
              try {
                raw.exec("ROLLBACK");
              } catch {}
              throw error;
            }
          },
          closeSync() {
            raw.close();
          },
        });
      } finally {
        Reflect.set(process, "getBuiltinModule", originalGetBuiltinModule);
      }
    };

    const driver1 = makeExpoNoBuiltin(raw1);
    const driver2 = makeExpoNoBuiltin(raw2);
    expect(driver1.mediaSweepLock).toBeUndefined();
    expect(driver2.mediaSweepLock).toBeUndefined();

    const store1 = createLocalSpaceStore(driver1);
    const store2 = createLocalSpaceStore(driver2);
    try {
      store1.initSchema();
      store1.setActiveSpaceOwner(SPACE_A, USER_ID);
      writeFileSync(unusedPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]));

      const crashedNearExpiryIso = new Date(Date.now() - 29_750).toISOString();
      raw1.run(
        "insert or replace into sync_meta (key, value) values ('active_media_sweep_lock', ?)",
        [
          JSON.stringify({
            sweepId: "crashed-expo-sweep-1",
            ownerInstanceId: "crashed-expo-instance",
            ownerPid: null,
            hasNativeSweepLock: false,
            updatedAt: crashedNearExpiryIso,
          }),
        ],
      );

      const backend: MobileMediaFileBackend = {
        ensureSpaceMediaDir: async () => {},
        mediaFilePath: (_s, mediaId, ext) => join(tmpDir, `${mediaId}.${ext}`),
        fileExists: async (filePath) => existsSync(filePath),
        readFileBytes: async (filePath) =>
          existsSync(filePath) ? new Uint8Array(readFileSync(filePath)) : null,
        downloadToPath: async () => {},
        deleteFileIfExists: async (filePath) => {
          if (existsSync(filePath)) unlinkSync(filePath);
        },
        purgeAllMedia: async () => {
          if (existsSync(unusedPath)) unlinkSync(unusedPath);
        },
        sweepLeftoverMedia: async (livePaths) => {
          if (existsSync(unusedPath) && !livePaths.has(unusedPath)) {
            unlinkSync(unusedPath);
            return [unusedPath];
          }
          return [];
        },
      };

      const recovered = await recoverMediaStorageOnStartup({
        getStore: () => store2,
        fileBackend: backend,
      });
      expect(recovered.sweptPaths).toEqual([unusedPath]);
      expect(existsSync(unusedPath)).toBe(false);

      raw1.run(
        "insert or replace into sync_meta (key, value) values ('active_media_sweep_lock', ?)",
        [
          JSON.stringify({
            sweepId: "crashed-expo-sweep-2",
            ownerInstanceId: "crashed-expo-instance-2",
            ownerPid: null,
            hasNativeSweepLock: false,
            updatedAt: new Date().toISOString(),
          }),
        ],
      );
      let settledEarly = false;
      const waitingRecovery = recoverMediaStorageOnStartup({
        getStore: () => store2,
        fileBackend: backend,
      }).finally(() => {
        settledEarly = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(settledEarly).toBe(false);
      store2.close();
      const closedResult = await waitingRecovery;
      expect(closedResult.sweptPaths).toEqual([]);
    } finally {
      store2.close();
      store1.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
