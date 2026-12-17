import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildHighlightCitation,
  type LibrarySearchHit,
  type Result,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  openAutoSqlite,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import {
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  screen,
} from "./native";
import {
  performMobileLocalWipe,
  recoverPendingMobileMediaPurge,
} from "../lib/auth/sign-out";
import type { MobileMediaFileBackend } from "../lib/mobile-media";
import {
  queueMobileDocumentTriage,
  readVerifiedMobileInboxView,
  readVerifiedMobileLibraryView,
  readVerifiedMobileProjectDetailView,
  readVerifiedMobileTodayView,
} from "../lib/mobile-parity";
import { createMobileSearchController } from "../lib/mobile-search";
import {
  type ApplyReadingChange,
  type ApplyReadingError,
  applyReading,
  markMobileSpaceVerified,
  type MobileSpaceView,
  type ReadingChange,
  type ReadingError,
  type ReadingIntent,
  resetMobileSpaceVerificationState,
  resolveReading,
} from "../lib/mobile-space-view";
import {
  buildShareIntentFingerprint,
  createShareIntentGuard,
} from "../lib/share-intent-guard";
import {
  createCoalescedSyncScheduler,
  getMobileSyncEpoch,
} from "../lib/sync-lifecycle";

installMobileAppTestMocks();

mock.module("expo-secure-store", () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
}));

const { DocumentRow } = await import("../components/DocumentRow");
const {
  createTriageUndoEntry,
  executeRevisionBoundUndo,
  findVerifiedOverlayDocumentById,
  UndoToast,
} = await import("../components/UndoToast");

const SPACE_ID = "11111111-1111-4111-8111-111111111170";
const USER_ID = "user-s1-flows";
const DOC_PINNED = "22222222-2222-4222-8222-222222222271";
const DOC_UNPINNED = "22222222-2222-4222-8222-222222222272";
const SNAP_PINNED = "33333333-3333-4333-8333-333333333371";
const SNAP_UNPINNED = "33333333-3333-4333-8333-333333333372";
const HL_ID = "44444444-4444-4444-8444-444444444471";
const PROJECT_ID = "55555555-5555-4555-8555-555555555571";
const MEDIA_ID = "66666666-6666-4666-8666-666666666671";
const NOW_ISO = "2026-12-14T15:00:00.000Z";
const SESSION = { user: { id: USER_ID }, access_token: "token-s1" };

const HIGHLIGHT_ANCHOR = {
  snapshotId: SNAP_PINNED,
  startOffset: 0,
  endOffset: 30,
  exact: "Durable offline reading anchor",
  prefix: "",
  suffix: ".",
} as const;

type FlowError = ReadingError | ApplyReadingError;
type KleisliArrow<A, B> = (input: A) => Promise<Result<B, FlowError>>;

function kleisliIdentity<A>(value: A): Promise<Result<A, FlowError>> {
  return Promise.resolve({ ok: true, value });
}

function kleisliCompose<A, B, C>(
  first: KleisliArrow<A, B>,
  second: KleisliArrow<B, C>,
): KleisliArrow<A, C> {
  return async (input: A): Promise<Result<C, FlowError>> => {
    const stepOne = await first(input);
    if (!stepOne.ok) {
      return stepOne;
    }
    return second(stepOne.value);
  };
}

function makeOnlineHighlightResponse(query: string): Response {
  const hit: LibrarySearchHit = {
    kind: "highlight",
    id: HL_ID,
    title: "Offline Memory Architecture",
    snippet: "<mark>Durable</mark> offline reading anchor",
    snippetMasked: false,
    sources: ["fts"],
    score: 0.95,
    matchedIn: ["highlight"],
    appUrl: `https://app.almetia.com/document/${DOC_PINNED}`,
    citation: buildHighlightCitation(
      {
        highlightId: HL_ID,
        documentId: DOC_PINNED,
        anchor: HIGHLIGHT_ANCHOR,
        projectIds: [PROJECT_ID],
      },
      new Set([PROJECT_ID]),
    ),
  };
  return Response.json({
    hits: [hit],
    nextCursor: null,
    query,
    requestedMode: "hybrid",
    effectiveMode: "hybrid",
  });
}

function createDualRootMemoryBackend(): {
  readonly backend: MobileMediaFileBackend;
  readonly files: Map<string, Uint8Array>;
  failPurgeOnce: boolean;
} {
  const files = new Map<string, Uint8Array>();
  let pendingPurge = false;
  let failPurgeOnce = false;
  const backend: MobileMediaFileBackend = {
    mediaFilePath: (spaceId, contentHash, extension, root = "cache") =>
      `file:///${root}/almetia-media/${spaceId}/${contentHash}.${extension}`,
    ensureSpaceMediaDir: async () => {},
    fileExists: async (path) => files.has(path),
    getFileSize: async (path) => files.get(path)?.byteLength ?? null,
    downloadToPath: async (_url, targetPath) => {
      files.set(targetPath, new Uint8Array([1, 2, 3, 4]));
    },
    copyFileVerified: async (sourcePath, targetPath) => {
      const data = files.get(sourcePath);
      if (data === undefined) {
        throw new Error("Missing source media file");
      }
      files.set(targetPath, new Uint8Array(data));
      return { byteSize: data.byteLength };
    },
    deleteFileIfExists: async (path) => {
      files.delete(path);
    },
    purgeAllMedia: async () => {
      if (failPurgeOnce) {
        failPurgeOnce = false;
        throw new Error("Simulated sign-out disk failure");
      }
      files.clear();
    },
    markPendingMediaPurge: () => {
      pendingPurge = true;
    },
    clearPendingMediaPurge: () => {
      pendingPurge = false;
    },
    hasPendingMediaPurge: () => pendingPurge,
  };
  return {
    backend,
    files,
    get failPurgeOnce() {
      return failPurgeOnce;
    },
    set failPurgeOnce(value: boolean) {
      failPurgeOnce = value;
    },
  };
}

async function seedS1Store() {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  markMobileSpaceVerified({
    userId: USER_ID,
    spaceId: SPACE_ID,
    syncEpoch: getMobileSyncEpoch(),
    store,
  });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 6,
    nextCursor: { xid: 1, seq: 6 },
    hasMore: false,
    documents: [
      {
        id: DOC_PINNED,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Offline Memory Architecture",
        author: "Ada Lovelace",
        canonicalUrl: "https://example.com/memory",
        readingStatus: "inbox",
        brainStatus: "reference",
        fetchStatus: "ready",
        readingProgress: 0.25,
        syncSeq: 1,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
      {
        id: DOC_UNPINNED,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Evictable Archive Essay",
        author: "Grace Hopper",
        canonicalUrl: "https://example.com/archive",
        readingStatus: "archived",
        brainStatus: "none",
        fetchStatus: "ready",
        readingProgress: 1,
        syncSeq: 2,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    snapshots: [
      {
        id: SNAP_PINNED,
        spaceId: SPACE_ID,
        documentId: DOC_PINNED,
        markdownContent: `Durable offline reading anchor.\n\n![Diagram](almetia-media:${MEDIA_ID})\n\nExact phrase across reading flow.`,
        extractedWith: "readability",
        contentHash: "hash-pinned",
        capturedAt: NOW_ISO,
        syncSeq: 3,
        syncXid: 1,
        deletedAt: null,
      },
      {
        id: SNAP_UNPINNED,
        spaceId: SPACE_ID,
        documentId: DOC_UNPINNED,
        markdownContent:
          "Archived essay body that disappears when evicted while title stays searchable.",
        extractedWith: "readability",
        contentHash: "hash-unpinned",
        capturedAt: NOW_ISO,
        syncSeq: 4,
        syncXid: 1,
        deletedAt: null,
      },
    ],
    highlights: [
      {
        id: HL_ID,
        spaceId: SPACE_ID,
        documentId: DOC_PINNED,
        text: "Durable offline reading anchor",
        note: "Key S1 passage",
        color: "yellow",
        locationStart: "0",
        provenance: "verified",
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: HIGHLIGHT_ANCHOR,
        contentHash: "hash-hl-1",
        syncSeq: 5,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    recallCards: [],
    notes: [],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Systems Reading",
        descriptionMarkdown: "",
        status: "active",
        syncSeq: 6,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    projectItems: [
      {
        id: "77777777-7777-4777-8777-777777777771",
        spaceId: SPACE_ID,
        projectId: PROJECT_ID,
        documentId: DOC_PINNED,
        highlightId: null,
        noteId: null,
        syncSeq: 6,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    captureEvents: [],
    learningEnrolments: [],
    reviewEvents: [],
  });
  return store;
}

beforeEach(() => {
  resetMobileSpaceVerificationState();
});

afterEach(() => {
  cleanup();
});

describe("Mobile Reading Patterns S1 integrated flows and laws [control:reading-s1-flow-laws] [prop:reading-s1-replay] [prop:reading-s1-state] [prop:reading-s1-local] [prop:reading-s1-index] [prop:reading-s1-route]", () => {
  test("verifies Kleisli identity, associativity, first error, and ordered effects for resolveReading >=> applyReading [prop:reading-s1-replay]", async () => {
    const store = await seedS1Store();
    const trace: string[] = [];

    const fetchOk: SyncFetch = async () => {
      trace.push("remote.search");
      return makeOnlineHighlightResponse("Durable");
    };

    const makeIntent = (): ReadingIntent => ({
      kind: "search",
      controller: createMobileSearchController({
        getStore: () => store,
        apiBaseUrl: "https://api.example",
        fetchFn: fetchOk,
      }),
      request: { session: SESSION, query: "Durable", offline: false },
    });

    const resolveArrow: KleisliArrow<ReadingIntent, ReadingChange> = async (
      value,
    ) => {
      trace.push("resolve");
      return resolveReading(value);
    };
    const applyArrow: KleisliArrow<ReadingChange, MobileSpaceView> = async (
      change: ApplyReadingChange,
    ) => {
      trace.push("apply");
      return applyReading(change);
    };
    const countArrow: KleisliArrow<MobileSpaceView, number> = async (view) => {
      trace.push("project");
      return { ok: true, value: view.searchPage?.hits.length ?? 0 };
    };

    const leftId = await kleisliCompose<
      ReadingIntent,
      ReadingIntent,
      ReadingChange
    >(
      kleisliIdentity,
      resolveArrow,
    )(makeIntent());
    const direct = await resolveArrow(makeIntent());
    const rightId = await kleisliCompose(
      resolveArrow,
      kleisliIdentity,
    )(makeIntent());
    expect(leftId.ok).toBe(true);
    expect(leftId).toEqual(direct);
    expect(rightId).toEqual(direct);

    trace.length = 0;
    const assocLeft = await kleisliCompose(
      kleisliCompose(resolveArrow, applyArrow),
      countArrow,
    )(makeIntent());
    const traceLeft = [...trace];

    trace.length = 0;
    const assocRight = await kleisliCompose(
      resolveArrow,
      kleisliCompose(applyArrow, countArrow),
    )(makeIntent());
    const traceRight = [...trace];

    expect(assocLeft).toEqual({ ok: true, value: 1 });
    expect(assocRight).toEqual(assocLeft);
    expect(traceLeft).toEqual(["resolve", "remote.search", "apply", "project"]);
    expect(traceRight).toEqual(traceLeft);

    const makeUnauthorizedIntent = (): ReadingIntent => ({
      kind: "search",
      controller: createMobileSearchController({
        getStore: () => store,
        apiBaseUrl: "https://api.example",
        fetchFn: fetchOk,
      }),
      request: { session: null, query: "Durable", offline: false },
    });

    trace.length = 0;
    const errLeft = await kleisliCompose(
      kleisliCompose(resolveArrow, applyArrow),
      countArrow,
    )(makeUnauthorizedIntent());
    const errTraceLeft = [...trace];

    trace.length = 0;
    const errRight = await kleisliCompose(
      resolveArrow,
      kleisliCompose(applyArrow, countArrow),
    )(makeUnauthorizedIntent());
    const errTraceRight = [...trace];

    expect(errLeft).toEqual({
      ok: false,
      error: { kind: "Unauthorized", reason: "unauthorized" },
    });
    expect(errRight).toEqual(errLeft);
    expect(errTraceLeft).toEqual(["resolve"]);
    expect(errTraceRight).toEqual(errTraceLeft);

    store.close();
  });

  test("unifies Capture dedup, Search fallback, FTS rebuild equivalence, UTF-16 route parity, and DocumentRow Undo across views [prop:reading-s1-state] [prop:reading-s1-index] [prop:reading-s1-route]", async () => {
    const store = await seedS1Store();

    const keyStore = new Map<string, string>();
    const fp = buildShareIntentFingerprint({
      text: "https://example.com/memory",
    });
    const guard1 = createShareIntentGuard(keyStore);
    const firstSubmit = guard1.beginSubmit(
      fp,
      () => "cap-key-1",
      { projectId: PROJECT_ID },
      SPACE_ID,
    );
    guard1.finishSubmit("succeeded");
    const guard2 = createShareIntentGuard(keyStore);
    const restartSubmit = guard2.beginSubmit(
      fp,
      () => "cap-key-2",
      { projectId: PROJECT_ID },
      SPACE_ID,
    );
    guard2.finishSubmit("succeeded");
    expect(firstSubmit.ok).toBe(true);
    expect(restartSubmit.ok).toBe(true);
    if (!firstSubmit.ok || !restartSubmit.ok) {
      throw new Error("Expected durable intent keys");
    }
    expect(restartSubmit.idempotencyKey).toBe(firstSubmit.idempotencyKey);

    let onlineCalls = 0;
    const controller = createMobileSearchController({
      getStore: () => store,
      apiBaseUrl: "https://api.example",
      fetchFn: async () => {
        onlineCalls += 1;
        if (onlineCalls === 1) {
          return makeOnlineHighlightResponse("Durable");
        }
        throw new TypeError("Network request failed");
      },
    });

    const onlineResult = await resolveReading({
      kind: "search",
      controller,
      request: {
        session: SESSION,
        query: "Durable",
        types: ["highlight"],
        offline: false,
      },
    });
    expect(onlineResult.ok).toBe(true);
    const offlineResult = await resolveReading({
      kind: "search",
      controller,
      request: {
        session: SESSION,
        query: "Durable",
        types: ["highlight"],
        offline: false,
      },
    });
    expect(offlineResult.ok).toBe(true);
    if (!onlineResult.ok || !offlineResult.ok) {
      throw new Error("Expected online and offline search pages");
    }
    expect(onlineResult.value.page.source).toBe("library.search");
    expect(offlineResult.value.page.source).toBe("fts5");
    expect(offlineResult.value.page.hits[0]?.route).toEqual(
      onlineResult.value.page.hits[0]?.route,
    );
    expect(offlineResult.value.page.hits[0]?.route).toEqual({
      pathname: "/document/[id]",
      params: {
        id: DOC_PINNED,
        highlightId: HL_ID,
        snapshotId: SNAP_PINNED,
        startOffset: "0",
        endOffset: "30",
      },
    });

    store.evictSnapshotsToCap({ maxBytes: 1 });
    store.evictSnapshotsToCap();
    const incrementalHits = store
      .searchLocalLibrary({ spaceId: SPACE_ID, query: "Evictable", limit: 10 })
      .map((item) => ({ kind: item.kind, id: item.id }));
    store.rebuildSearchIndex();
    const rebuiltHits = store
      .searchLocalLibrary({ spaceId: SPACE_ID, query: "Evictable", limit: 10 })
      .map((item) => ({ kind: item.kind, id: item.id }));
    expect(incrementalHits).toEqual([{ kind: "document", id: DOC_UNPINNED }]);
    expect(incrementalHits).toEqual(rebuiltHits);

    const docBefore = store.getDocumentById(DOC_PINNED);
    if (docBefore === null) throw new Error("Expected pinned doc");

    let undoEntry = createTriageUndoEntry({
      document: docBefore,
      label: "Archived",
      appliedReadingStatus: "archived",
      nowMs: 1000,
      ttlMs: 5000,
    });
    if (undoEntry === null) throw new Error("Expected undo entry");

    const { rerender } = render(
      <DocumentRow
        document={docBefore}
        isPinnedOffline={false}
        onOpen={() => {}}
        onTriage={(id, update) => {
          queueMobileDocumentTriage({
            sessionUserId: USER_ID,
            getStore: () => store,
            documentId: id,
            ...update,
          });
        }}
      />,
    );
    fireEvent.click(
      screen.getByLabelText("Actions for Offline Memory Architecture"),
    );
    fireEvent.click(screen.getByLabelText("Archive"));

    expect(
      readVerifiedMobileInboxView({
        sessionUserId: USER_ID,
        getStore: () => store,
      }).items,
    ).toHaveLength(0);
    expect(
      readVerifiedMobileTodayView({
        sessionUserId: USER_ID,
        getStore: () => store,
      }).inboxCount,
    ).toBe(0);
    expect(
      readVerifiedMobileProjectDetailView({
        sessionUserId: USER_ID,
        getStore: () => store,
        projectId: PROJECT_ID,
      }).documents[0]?.reading_status,
    ).toBe("archived");

    rerender(
      <UndoToast
        entry={undoEntry}
        nowMs={2000}
        onUndo={(entry) => {
          const current = findVerifiedOverlayDocumentById({
            sessionUserId: USER_ID,
            getStore: () => store,
            documentId: entry.documentId,
          });
          const outcome = executeRevisionBoundUndo({
            entry,
            currentDoc: current,
            nowMs: 2000,
            sessionUserId: USER_ID,
            getStore: () => store,
          });
          expect(outcome.ok).toBe(true);
          undoEntry = null;
        }}
        onDismiss={() => {
          undoEntry = null;
        }}
      />,
    );
    fireEvent.click(screen.getByLabelText("Undo triage action"));

    expect(
      readVerifiedMobileLibraryView({
        sessionUserId: USER_ID,
        getStore: () => store,
        readingFilter: "inbox",
      }).items.map((item) => item.id),
    ).toEqual([DOC_PINNED]);

    store.close();
  });

  test("preserves pinned media across cache clear, recovers failed sign-out across both roots, and coalesces reconnect bursts [prop:reading-s1-local]", async () => {
    const store = await seedS1Store();
    const memory = createDualRootMemoryBackend();
    const mediaBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const cacheUri = memory.backend.mediaFilePath(
      SPACE_ID,
      MEDIA_ID,
      "png",
      "cache",
    );
    memory.files.set(cacheUri, mediaBytes);

    store.upsertDocumentMediaCache({
      documentId: DOC_PINNED,
      mediaId: MEDIA_ID,
      spaceId: SPACE_ID,
      localPath: cacheUri,
      storageRoot: "cache",
      mimeType: "image/png",
      byteSize: mediaBytes.byteLength,
      width: 100,
      height: 100,
    });

    const pinResult = await applyReading({
      kind: "pin_offline",
      documentId: DOC_PINNED,
      sessionUserId: USER_ID,
      getStore: () => store,
      fileBackend: memory.backend,
      nowIso: NOW_ISO,
    });
    expect(pinResult.ok).toBe(true);
    if (!pinResult.ok) throw new Error("Expected pin_offline ok");
    expect(pinResult.value.pinnedDocumentIds).toEqual([DOC_PINNED]);

    const docRootUri = memory.backend.mediaFilePath(
      SPACE_ID,
      MEDIA_ID,
      "png",
      "document",
    );
    expect(memory.files.has(docRootUri)).toBe(true);
    for (const key of memory.files.keys()) {
      if (key.startsWith("file:///cache/")) {
        memory.files.delete(key);
      }
    }
    expect(memory.files.has(docRootUri)).toBe(true);

    memory.failPurgeOnce = true;
    await performMobileLocalWipe({
      getStore: () => store,
      storage: {
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
        clearAll: async () => {},
      },
      purgeLocalMedia: () => memory.backend.purgeAllMedia(),
      markPendingMediaPurge: () => memory.backend.markPendingMediaPurge?.(),
      clearPendingMediaPurge: () => memory.backend.clearPendingMediaPurge?.(),
      wipeAppGroup: async () => true,
    });
    expect(memory.files.has(docRootUri)).toBe(true);
    expect(await memory.backend.hasPendingMediaPurge?.()).toBe(true);

    const recovered = await recoverPendingMobileMediaPurge({
      hasPendingMediaPurge: () =>
        memory.backend.hasPendingMediaPurge?.() ?? false,
      purgeLocalMedia: () => memory.backend.purgeAllMedia(),
      clearPendingMediaPurge: () => memory.backend.clearPendingMediaPurge?.(),
    });
    expect(recovered).toBe(true);
    expect(await memory.backend.hasPendingMediaPurge?.()).toBe(false);
    expect(memory.files.size).toBe(0);

    let drainRuns = 0;
    const gate: { release: (() => void) | null } = { release: null };
    const scheduler = createCoalescedSyncScheduler(async () => {
      drainRuns += 1;
      if (drainRuns === 1) {
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      }
    });
    const first = scheduler.trigger();
    const second = scheduler.trigger();
    const third = scheduler.trigger();
    expect(drainRuns).toBe(1);
    gate.release?.();
    await Promise.all([first, second, third]);
    expect(drainRuns).toBe(2);

    store.close();
  });

  test("prevents Expo Router 58 Slot style-array crashes on all Link asChild children across apps/mobile", () => {
    const rootDir = join(import.meta.dir, "..", "..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          walk(join(dir, entry.name));
        } else if (entry.name.endsWith(".tsx")) {
          files.push(join(dir, entry.name));
        }
      }
    };
    walk(join(rootDir, "app"));
    walk(join(rootDir, "src"));

    const offenders: string[] = [];
    const pattern =
      /<Link\b[^>]*\basChild\b[^>]*>\s*<[A-Z][A-Za-z0-9]*\b[^>]*\bstyle=\{\s*\[/;
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      if (pattern.test(source)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("[criterion:CACHE-1] blocks unauthorized users from reading cache stats or evicting another user's Snapshots in Settings", async () => {
    const store = await seedS1Store();
    const memory = createDualRootMemoryBackend();
    store.pinDocumentOffline(DOC_PINNED, SPACE_ID, NOW_ISO);
    try {
      const settingsSource = readFileSync(
        join(import.meta.dir, "..", "..", "app", "settings.tsx"),
        "utf8",
      );
      expect(settingsSource).not.toContain(".evictSnapshotsToCap(");

      const spaceViewModule = await import("../lib/mobile-space-view");
      expect(typeof spaceViewModule.readVerifiedOfflineCacheSnapshot).toBe(
        "function",
      );

      const unauthorizedSnapshot =
        spaceViewModule.readVerifiedOfflineCacheSnapshot({
          sessionUserId: "other-user-id",
          getStore: () => store,
        });
      expect(unauthorizedSnapshot.authorized).toBe(false);
      expect(unauthorizedSnapshot.snapshotCount).toBe(0);
      expect(unauthorizedSnapshot.breakdown.totalBytes).toBe(0);
      expect(unauthorizedSnapshot.pinnedDocs).toEqual([]);

      const beforeCount = store.getSnapshotCacheStats().snapshotCount;
      expect(beforeCount).toBe(2);

      const denied = await applyReading({
        kind: "clear_unpinned_cache",
        sessionUserId: "other-user-id",
        getStore: () => store,
        fileBackend: memory.backend,
      });
      expect(denied).toEqual({
        ok: false,
        error: { kind: "Conflict", reason: "Active Space is not verified." },
      });
      expect(store.getSnapshotCacheStats().snapshotCount).toBe(beforeCount);

      const authorizedSnapshot =
        spaceViewModule.readVerifiedOfflineCacheSnapshot({
          sessionUserId: USER_ID,
          getStore: () => store,
        });
      expect(authorizedSnapshot.authorized).toBe(true);
      expect(authorizedSnapshot.snapshotCount).toBe(2);

      const cleared = await applyReading({
        kind: "clear_unpinned_cache",
        sessionUserId: USER_ID,
        getStore: () => store,
        fileBackend: memory.backend,
      });
      expect(cleared.ok).toBe(true);
      if (cleared.ok) {
        expect(cleared.value.evictedCount).toBe(1);
      }
      expect(store.getSnapshotCacheStats().snapshotCount).toBe(1);
    } finally {
      store.close();
    }
  });
});
