import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  queueMobileStandaloneHighlightUpdate,
  readVerifiedMobileHighlightsView,
} from "./mobile-parity";
import {
  markMobileSpaceVerified,
  resetMobileSpaceVerificationState,
  subscribeMobileSpaceView,
} from "./mobile-space-view";
import * as capture from "./share-capture";
import {
  countPendingAppGroupCaptures,
  createInMemoryAppGroupBackend,
  drainPendingImageShares,
} from "./share-queue";
import { getMobileSyncEpoch } from "./sync-lifecycle";

beforeEach(resetMobileSpaceVerificationState);
afterEach(resetMobileSpaceVerificationState);

const spaceId = "11111111-1111-4111-8111-111111111111";
const idempotencyKey = "22222222-2222-4222-8222-222222222222";
const id = "33333333-3333-4333-8333-333333333333";
const documentId = "44444444-4444-4444-8444-444444444444";
const mediaId = "55555555-5555-4555-8555-555555555555";
const timestamp = "2026-12-14T00:00:00.000Z";
const api = {
  apiBaseUrl: "https://api.test",
  authToken: "jwt",
  userId: "owner",
  spaceId,
};
const event = {
  id,
  space_id: spaceId,
  idempotency_key: idempotencyKey,
  state: "failed",
  retry_count: 4,
  resolved_to_inbox: 1,
  result_document_id: null,
  payload_purged_at: null,
};

test("[criterion:CAP-4] [control:held-share] sign-in and Space verification release the draft once and block late writes after a switch", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  const effects: string[] = [];
  const options = {
    ...api,
    store,
    idempotencyKey,
    payload: { kind: "text" as const, rawText: "https://example.org/article" },
    fetchFn: async () => {
      effects.push("push");
      throw new Error("offline");
    },
  };
  expect(
    (
      await capture.saveSharedContent({
        ...options,
        userId: null,
        authToken: "",
      })
    ).mode,
  ).toBe("sign_in_required");
  expect((await capture.saveSharedContent(options)).mode).toBe(
    "space_switch_required",
  );
  expect(store.listOutbox()).toEqual([]);
  expect(effects).toEqual([]);
  store.setActiveSpaceOwner(spaceId, "owner");
  expect((await capture.saveSharedContent(options)).mode).toBe(
    "queued_offline",
  );
  expect(store.listOutbox().map((row) => [row.id, row.space_id])).toEqual([
    [idempotencyKey, spaceId],
  ]);
  expect(effects).toEqual(["push"]);
  expect((await capture.saveSharedContent(options)).mode).toBe(
    "queued_offline",
  );
  expect(store.listOutbox().map((row) => row.id)).toEqual([idempotencyKey]);
  const switched = await capture.saveSharedContent({
    ...options,
    idempotencyKey: id,
    fetchFn: async () => {
      store.wipe();
      store.setActiveSpaceOwner(documentId, "another");
      expect(store.getActiveSpaceId()).toBe(documentId);
      throw new Error("late");
    },
  });
  expect(switched.mode).toBe("space_switch_required");
  expect(store.getOutboxItem(id)).toBeNull();
  store.close();
});

test("[criterion:CAP-2] [prop:reading-s1-replay] [control:android-replay] survives source deletion, finalizes once and retries only the original capture", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, "owner");
  const backend = createInMemoryAppGroupBackend();
  const bytes = Uint8Array.from([
    71, 73, 70, 56, 57, 97, 2, 0, 2, 0, 128, 0, 0, 0, 0, 0, 255, 255, 255, 44,
    0, 0, 0, 0, 2, 0, 2, 0, 0, 2, 2, 132, 81, 0, 59,
  ]);
  const options = {
    ...api,
    store,
    idempotencyKey,
    imageBackend: backend,
    payload: { kind: "image" as const, bytes },
  };
  expect(
    await capture.saveSharedContent({
      ...options,
      payload: { kind: "image", bytes: new Uint8Array(0) },
    }),
  ).toMatchObject({ mode: "failed_terminal", contentKind: "image" });
  expect(await countPendingAppGroupCaptures(backend)).toBe(0);
  const offline = await capture.saveSharedContent({
    ...options,
    fetchFn: async () => {
      throw new Error("offline");
    },
  });
  expect(offline.mode).toBe("queued_offline");
  expect(await countPendingAppGroupCaptures(backend)).toBe(1);
  const replay = bytes.slice();
  bytes.fill(0);
  const effects: string[] = [];
  const requests: unknown[] = [];
  const drain = {
    ...api,
    authorizedSpaceId: spaceId,
    backend,
    fetchFn: async (url: string, init?: RequestInit) => {
      effects.push(url);
      if (url.endsWith("/uploads"))
        return Response.json({
          mediaId: id,
          storageKey: "key",
          uploadUrl: "https://storage.test/put",
          token: "upload",
          expiresAt: timestamp,
        });
      if (url.endsWith("/put")) return new Response(null);
      if (url.endsWith("/finalize"))
        return Response.json({
          media: {
            id: mediaId,
            spaceId,
            storageKey: "key",
            contentHash: null,
            mimeType: "image/gif",
            byteSize: replay.length,
            width: 2,
            height: 2,
            origin: "share",
            sourceUrl: null,
            status: "ready",
            expiresAt: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
          deduplicated: true,
        });
      requests.push(JSON.parse(String(init?.body)));
      if (requests.length === 1) return new Response(null, { status: 503 });
      return Response.json({
        captureEventId: id,
        documentId,
        snapshotId: id,
        mediaId,
        duplicate: false,
        resolvedToInbox: true,
      });
    },
  };
  expect((await drainPendingImageShares(drain)).deferredCount).toBe(1);
  expect((await drainPendingImageShares(drain)).uploadedCount).toBe(1);
  const repeated = await capture.saveSharedContent({
    ...options,
    payload: { kind: "image", bytes: replay },
    fetchFn: drain.fetchFn,
  });
  expect(repeated).toMatchObject({
    mode: "uploaded",
    captureEventId: id,
    entityId: documentId,
    resolvedToInbox: true,
  });
  expect(effects).toEqual([
    "https://api.test/v1/media/uploads",
    "https://storage.test/put",
    "https://api.test/v1/media/finalize",
    "https://api.test/v1/captures/image",
    "https://api.test/v1/captures/image",
  ]);
  const request = {
    provider: "api",
    mediaId,
    idempotencyKey,
    fallbackToInbox: true,
  };
  expect(requests).toEqual([request, request]);
  expect(await countPendingAppGroupCaptures(backend)).toBe(0);
  store.close();
});

test("[criterion:CAP-5] [control:notice-by-event] acknowledges Inbox fallback once per event across views", () => {
  const storage = new Map<string, string>();
  expect(
    capture.takeInboxNotice({ ...event, resolved_to_inbox: 0 }, storage),
  ).toBeNull();
  expect(capture.takeInboxNotice(event, storage)).toBe(
    "Project was removed; saved to Inbox",
  );
  expect(capture.takeInboxNotice(event, new Map(storage))).toBeNull();
  expect(capture.takeInboxNotice({ ...event, id: documentId }, storage)).toBe(
    "Project was removed; saved to Inbox",
  );
});

test("[criterion:CAP-6] [control:retry-same-event] retries by event ID and never creates another event at the retry limit", async () => {
  const requests: unknown[] = [];
  const options = {
    ...api,
    fetchFn: async (url: string, init?: RequestInit) => {
      requests.push([url, init?.method, JSON.parse(String(init?.body))]);
      return Response.json({
        capture: {
          id,
          idempotencyKey,
          spaceId,
          state: "processing",
          retryCount: 5,
          payloadPurgedAt: null,
          resultDocumentId: null,
          resolvedToInbox: true,
        },
        jobQueued: true,
      });
    },
  };
  expect(capture.canRetryCapture(event)).toBe(true);
  expect(capture.canRetryCapture(event, 4)).toBe(false);
  expect(capture.canRetryCapture({ ...event, state: "processing" })).toBe(
    false,
  );
  expect(await capture.retryCaptureEvent(event, options)).toMatchObject({
    id,
    idempotency_key: idempotencyKey,
    state: "processing",
    retry_count: 5,
  });
  expect(
    await capture.retryCaptureEvent({ ...event, retry_count: 5 }, options),
  ).toBeNull();
  expect(
    await capture.retryCaptureEvent(
      { ...event, space_id: documentId },
      options,
    ),
  ).toBeNull();
  expect(requests).toEqual([
    ["https://api.test/v1/captures/retry", "POST", { id }],
  ]);
});

test("[criterion:CAP-7] [control:read-now] opens before the Snapshot, waits for delayed IDs, cancels and times out without a second save", async () => {
  let reads = 0;
  const controller = new AbortController();
  const poll = async () => (++reads === 2 ? documentId : null);
  const options = {
    poll,
    signal: controller.signal,
    intervalMs: 0,
    maxAttempts: 2,
  };
  expect(await capture.waitForCaptureDocument({ ...options, documentId })).toBe(
    documentId,
  );
  expect(reads).toBe(0);
  expect(await capture.waitForCaptureDocument(options)).toBe(documentId);
  expect(await capture.waitForCaptureDocument(options)).toBeNull();
  expect(reads).toBe(4);
  expect(
    await capture.waitForCaptureDocument({
      ...options,
      poll: async () => {
        controller.abort();
        return documentId;
      },
    }),
  ).toBeNull();
});

test("[criterion:CAP-4] [control:verified-resume] only the intended owner and verified Space may resume a held draft", () => {
  const unowned = { userId: null, spaceId: null };
  expect(capture.canResumeShareDraft(unowned, null, null)).toBe(false);
  expect(capture.canResumeShareDraft(unowned, "owner", null)).toBe(false);
  expect(capture.canResumeShareDraft(unowned, "owner", spaceId)).toBe(true);
  expect(capture.canResumeShareDraft(api, "owner", documentId)).toBe(false);
  expect(capture.canResumeShareDraft(api, "another", spaceId)).toBe(false);
  expect(capture.canResumeShareDraft(api, "owner", spaceId)).toBe(true);
});

test("[criterion:CAP-7] [criterion:CAP-5] [control:sync-receipt] carries the Capture Event ID and Inbox resolution when the Document ID is missing", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, "owner");
  const result = await capture.saveSharedContent({
    ...api,
    store,
    idempotencyKey,
    payload: { kind: "text", rawText: "https://example.org/article" },
    fetchFn: async () =>
      Response.json({
        results: [
          {
            kind: "capture.create",
            clientOpId: idempotencyKey,
            status: "applied",
            replayed: false,
            captureEventId: id,
            resolvedToInbox: true,
            entityId: null,
          },
        ],
        serverTime: timestamp,
      }),
  });
  expect(result).toEqual({
    mode: "uploaded",
    label: "https://example.org/article",
    contentKind: "url",
    captureEventId: id,
    resolvedToInbox: true,
  });
  store.close();
});

test("[criterion:CACHE-5] [criterion:CAP-1] late share responses after local wipe, sign-out, or Space switch never restore share keys or expose passage text", async () => {
  const {
    performMobileLocalWipe,
    performMobileSignOut,
    performMobileSpaceSwitch,
  } = await import("./auth/sign-out");
  const {
    buildShareIntentFingerprint,
    clearShareKeyNamespace,
    createPrefixedShareKeyStore,
    createShareIntentGuard,
  } = await import("./share-intent-guard");

  const secretPassage = "Confidential passage text never left on disk";
  const secretNote = "Private annotation text";
  const fp = buildShareIntentFingerprint({ text: secretPassage });
  const digest = "digest-fp-1";
  const spaceB = "22222222-2222-4222-8222-222222222222";
  const userId = "owner-share-1";
  const captureEventId = "55555555-5555-4555-8555-555555555555";
  const entityId = "66666666-6666-4666-8666-666666666666";

  for (const mode of ["wipe", "signout", "switch"] as const) {
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);

    const kv = new Map<string, string>();
    const kvBackend = {
      getAllKeysSync: () => [...kv.keys()],
      getItemSync: (key: string) => kv.get(key) ?? null,
      setItemSync: (key: string, value: string) => {
        kv.set(key, value);
      },
      removeItemSync: (key: string) => kv.delete(key),
    };
    const shareStore = createPrefixedShareKeyStore(kvBackend);
    const guard =
      createShareIntentGuard<capture.SharedContentPayload>(shareStore);
    const opId = `op-${mode}-1`;
    const draft: capture.SharedContentPayload = {
      kind: "text",
      rawText: secretPassage,
      title: "Private Title",
      note: secretNote,
      sourceUrl: null,
      projectId: null,
    };

    const started = guard.beginSubmit(fp, () => opId, draft, spaceId, digest);
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error("Expected ok");

    const gate: { release: (() => void) | null; entered: (() => void) | null } =
      { release: null, entered: null };
    const enteredPromise = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });

    const savePromise = capture.saveSharedContent({
      payload: started.payload,
      idempotencyKey: started.idempotencyKey,
      store,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId,
      spaceId,
      verifyAuthorizedSpace: () =>
        store.getVerifiedUserId() === userId ? store.getActiveSpaceId() : null,
      fetchFn: async () => {
        gate.entered?.();
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
        return Response.json({
          results: [
            {
              clientOpId: opId,
              kind: "highlight.standalone.create",
              status: "applied",
              replayed: false,
              captureEventId,
              resolvedToInbox: false,
              entityId,
            },
          ],
          serverTime: timestamp,
        });
      },
    });

    await enteredPromise;
    const authStorage = {
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
      clearAll: async () => {},
    };
    const clearShareKeys = () => {
      clearShareKeyNamespace(kvBackend);
    };
    if (mode === "wipe") {
      await performMobileLocalWipe({
        store,
        storage: authStorage,
        clearShareKeys,
        wipeAppGroup: async () => true,
      });
    } else if (mode === "signout") {
      await performMobileSignOut({
        store,
        storage: authStorage,
        force: true,
        clearShareKeys,
        wipeAppGroup: async () => true,
      });
    } else {
      await performMobileSpaceSwitch({
        store,
        nextSpaceId: spaceB,
        force: true,
        clearSessionKeys: false,
        clearProjectsSnapshot: async () => true,
        clearShareKeys,
        wipeAppGroup: async () => true,
      });
    }
    expect([...kv.keys()]).toEqual([]);

    gate.release?.();
    const saveResult = await savePromise;
    expect(saveResult.mode).toBe("space_switch_required");

    guard.finishSubmit("succeeded", fp);
    expect([...kv.keys()]).toEqual([]);
    store.close();
  }

  const kvCompleted = new Map<string, string>();
  const kvCompletedBackend = {
    getAllKeysSync: () => [...kvCompleted.keys()],
    getItemSync: (key: string) => kvCompleted.get(key) ?? null,
    setItemSync: (key: string, value: string) => {
      kvCompleted.set(key, value);
    },
    removeItemSync: (key: string) => kvCompleted.delete(key),
  };
  const guardNormal = createShareIntentGuard(
    createPrefixedShareKeyStore(kvCompletedBackend),
  );
  guardNormal.beginSubmit(
    fp,
    () => "op-normal-1",
    {
      kind: "text" as const,
      rawText: secretPassage,
      title: "Private Title",
      note: secretNote,
      sourceUrl: null,
      projectId: null,
    },
    spaceId,
    digest,
  );
  guardNormal.finishSubmit("succeeded", fp);
  for (const [k, v] of kvCompleted.entries()) {
    expect(k).not.toContain(secretPassage);
    expect(k).not.toContain(secretNote);
    expect(v).not.toContain(secretPassage);
    expect(v).not.toContain(secretNote);
  }
});

test("[criterion:CAP-4] returns space_switch_required instead of throwing when SQLite closes before a late share push completes", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, "owner-closed-db");
  const gate: { release: (() => void) | null; entered: (() => void) | null } = {
    release: null,
    entered: null,
  };
  const entered = new Promise<void>((resolve) => {
    gate.entered = resolve;
  });

  const savePromise = capture.saveSharedContent({
    payload: {
      kind: "text",
      rawText: "Late push after closed DB",
      title: "Closed DB title",
      note: "Closed DB note",
      sourceUrl: null,
      projectId: null,
    },
    idempotencyKey: "op-closed-db-1",
    store,
    apiBaseUrl: "https://api.example",
    authToken: "token",
    userId: "owner-closed-db",
    spaceId,
    verifyAuthorizedSpace: () => store.getActiveSpaceId(),
    fetchFn: async () => {
      gate.entered?.();
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      return new Response(
        JSON.stringify({
          results: [
            {
              clientOpId: "op-closed-db-1",
              kind: "highlight.standalone.create",
              status: "applied",
              entityId: "77777777-7777-4777-8777-777777777777",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  await entered;
  store.close();
  gate.release?.();

  const result = await savePromise;
  expect(result.mode).toBe("space_switch_required");
});

test("[criterion:CAP-5] hydrates applied online passage saves into local Highlights and FTS5 without advancing the sync cursor", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, "owner-online-passage");
  markMobileSpaceVerified({
    userId: "owner-online-passage",
    spaceId,
    syncEpoch: getMobileSyncEpoch(),
    store,
  });

  const savedHighlightId = "88888888-8888-4888-8888-888888888881";
  const minimalHighlightId = "88888888-8888-4888-8888-888888888882";
  const deletedHighlightId = "88888888-8888-4888-8888-888888888883";
  let viewNotifications = 0;
  const unsubscribe = subscribeMobileSpaceView(() => {
    viewNotifications += 1;
  });

  try {
    const withRecord = await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Kestrel ridge field note about seasonal navigation.",
        title: "Navigation Ledger",
        note: "Check tide table",
        sourceUrl: "https://example.org/ledger",
        projectId: null,
      },
      idempotencyKey: "op-online-passage-1",
      store,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-online-passage",
      spaceId,
      nowIso: "2026-12-15T10:00:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-online-passage-1",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: savedHighlightId,
                deduplicated: false,
                serverRecord: {
                  id: savedHighlightId,
                  documentId: null,
                  text: "Kestrel ridge field note about seasonal navigation.",
                  note: "Check tide table",
                  color: "amber",
                  locationStart: null,
                  provenance: "unverified",
                  attributedTo: null,
                  attributedWork: "Navigation Ledger",
                  attributedUrl: "https://example.org/ledger",
                  attributedLocator: null,
                  convertedFromDocumentId: null,
                  anchor: null,
                  createdAt: "2026-12-15T10:00:00.000Z",
                },
              },
            ],
            serverTime: "2026-12-15T10:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    expect(withRecord.mode).toBe("uploaded");
    expect(viewNotifications).toBeGreaterThanOrEqual(1);
    expect(store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });

    const view = readVerifiedMobileHighlightsView({
      sessionUserId: "owner-online-passage",
      getStore: () => store,
      filter: "standalone",
    });
    expect(view.authorized).toBe(true);
    const hydrated = view.items.find((item) => item.id === savedHighlightId);
    expect(hydrated).toMatchObject({
      id: savedHighlightId,
      documentId: null,
      text: "Kestrel ridge field note about seasonal navigation.",
      note: "Check tide table",
      color: "amber",
      provenance: "unverified",
      attributedWork: "Navigation Ledger",
      attributedUrl: "https://example.org/ledger",
      sourceTitle: "Navigation Ledger",
      isStandalone: true,
      isLocalDraft: false,
      pendingSync: false,
    });

    const ftsMatches = store.searchLocalLibrary({
      spaceId,
      query: "Kestrel",
      types: ["highlight"],
      limit: 10,
    });
    expect(ftsMatches.map((hit) => hit.id)).toContain(savedHighlightId);

    const queuedEditBeforeSync = queueMobileStandaloneHighlightUpdate({
      sessionUserId: "owner-online-passage",
      getStore: () => store,
      highlightId: savedHighlightId,
      note: "Edited before pull",
      clientOpId: "op-edit-before-pull",
      nowIso: "2026-12-15T10:01:00.000Z",
    });
    expect(queuedEditBeforeSync).toEqual({
      kind: "ok",
      clientOpId: "op-edit-before-pull",
    });
    const outboxBeforePull = store.getOutboxItem("op-edit-before-pull");
    expect(outboxBeforePull).not.toBeNull();
    const parsedBeforePull: unknown = JSON.parse(
      outboxBeforePull?.payload_json ?? "{}",
    );
    expect(parsedBeforePull).not.toHaveProperty("baseSyncSeq");
    store.deleteOutboxItem("op-edit-before-pull");

    const withoutRecord = await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Harbor lantern bearings in winter fog.",
        title: "Harbor Guide",
        note: null,
        sourceUrl: null,
        projectId: null,
      },
      idempotencyKey: "op-online-passage-2",
      store,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-online-passage",
      spaceId,
      nowIso: "2026-12-15T10:02:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-online-passage-2",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: minimalHighlightId,
              },
            ],
            serverTime: "2026-12-15T10:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(withoutRecord.mode).toBe("uploaded");
    expect(
      readVerifiedMobileHighlightsView({
        sessionUserId: "owner-online-passage",
        getStore: () => store,
        filter: "standalone",
      }).items.map((item) => item.id),
    ).toContain(minimalHighlightId);
    expect(
      store
        .searchLocalLibrary({
          spaceId,
          query: "Harbor",
          types: ["highlight"],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toContain(minimalHighlightId);

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 8,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: savedHighlightId,
          spaceId,
          documentId: null,
          text: "Kestrel ridge field note about seasonal navigation.",
          note: "Canonical server note",
          color: "blue",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Navigation Ledger",
          attributedUrl: "https://example.org/ledger",
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "hash-canonical-1",
          syncSeq: 7,
          syncXid: 10,
          updatedAt: "2026-12-15T10:03:00.000Z",
          deletedAt: null,
        },
        {
          id: deletedHighlightId,
          spaceId,
          documentId: null,
          text: "Retired compass note.",
          note: null,
          color: null,
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "hash-deleted-1",
          syncSeq: 8,
          syncXid: 10,
          updatedAt: "2026-12-15T10:03:00.000Z",
          deletedAt: "2026-12-15T10:03:00.000Z",
        },
      ],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
    });

    const afterDelta = readVerifiedMobileHighlightsView({
      sessionUserId: "owner-online-passage",
      getStore: () => store,
      filter: "standalone",
    });
    expect(
      afterDelta.items.filter((item) => item.id === savedHighlightId),
    ).toHaveLength(1);
    expect(
      afterDelta.items.find((item) => item.id === savedHighlightId)?.note,
    ).toBe("Canonical server note");

    const queuedEditAfterSync = queueMobileStandaloneHighlightUpdate({
      sessionUserId: "owner-online-passage",
      getStore: () => store,
      highlightId: savedHighlightId,
      note: "Edited after pull",
      clientOpId: "op-edit-after-pull",
      nowIso: "2026-12-15T10:04:00.000Z",
    });
    expect(queuedEditAfterSync).toEqual({
      kind: "ok",
      clientOpId: "op-edit-after-pull",
    });
    const parsedAfterPull: unknown = JSON.parse(
      store.getOutboxItem("op-edit-after-pull")?.payload_json ?? "{}",
    );
    expect(parsedAfterPull).toMatchObject({ baseSyncSeq: 7 });

    await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Retired compass note.",
      },
      idempotencyKey: "op-online-passage-stale-deleted",
      store,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-online-passage",
      spaceId,
      nowIso: "2026-12-15T10:05:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-online-passage-stale-deleted",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: deletedHighlightId,
              },
            ],
            serverTime: "2026-12-15T10:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(
      store.listHighlights().find((row) => row.id === deletedHighlightId),
    ).toBeUndefined();

    const wrongSpaceRes = store.upsertStandaloneHighlight({
      id: "88888888-8888-4888-8888-888888888884",
      spaceId: "99999999-9999-4999-8999-999999999999",
      text: "Must never write into another Space",
      note: null,
      color: null,
      provenance: "unverified",
      attributedTo: null,
      attributedWork: null,
      attributedUrl: null,
      attributedLocator: null,
      convertedFromDocumentId: null,
      contentHash: "ack:wrong-space",
      syncSeq: 0,
      syncXid: 0,
      updatedAt: "2026-12-15T10:06:00.000Z",
      requireActiveSpaceMatch: true,
    });
    expect(wrongSpaceRes).toBe(false);
    expect(
      store
        .listHighlights()
        .find((row) => row.id === "88888888-8888-4888-8888-888888888884"),
    ).toBeUndefined();

    store.wipe();
    const afterWipeRes = store.upsertStandaloneHighlight({
      id: "88888888-8888-4888-8888-888888888885",
      spaceId,
      text: "Must never write into a wiped store",
      note: null,
      color: null,
      provenance: "unverified",
      attributedTo: null,
      attributedWork: null,
      attributedUrl: null,
      attributedLocator: null,
      convertedFromDocumentId: null,
      contentHash: "ack:after-wipe",
      syncSeq: 0,
      syncXid: 0,
      updatedAt: "2026-12-15T10:07:00.000Z",
      requireActiveSpaceMatch: true,
    });
    expect(afterWipeRes).toBe(false);
    expect(store.listHighlights()).toEqual([]);
  } finally {
    unsubscribe();
    store.close();
  }
});

test("[criterion:CAP-5] persists applied online passage saves across SQLite write contention without deadlocking or leaking across wipes", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r35-f2-passage-busy-"));
  const dbPath = join(tmpDir, "space.sqlite");
  const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
  const rawWriter = new Database(dbPath);
  rawWriter.exec("pragma journal_mode = WAL; pragma busy_timeout = 0;");
  const writerStore = createLocalSpaceStore(await openAutoSqlite(dbPath));
  try {
    store1.initSchema();
    store1.setActiveSpaceOwner(spaceId, "owner-contended-passage");
    markMobileSpaceVerified({
      userId: "owner-contended-passage",
      spaceId,
      syncEpoch: getMobileSyncEpoch(),
      store: store1,
    });
    store1.applyDelta({
      cursorXid: 4,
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
    });

    const contendedId = "88888888-8888-4888-8888-888888888891";
    const tombstonedId = "88888888-8888-4888-8888-888888888892";
    const wipedId = "88888888-8888-4888-8888-888888888893";

    rawWriter.exec("BEGIN IMMEDIATE");
    const saved = await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Astrolabe calibration ledger for northern crossings.",
        title: "Crossing Notes",
        note: "Verify declination",
        sourceUrl: "https://example.org/astrolabe",
        projectId: null,
      },
      idempotencyKey: "op-contended-passage-1",
      store: store1,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-contended-passage",
      spaceId,
      nowIso: "2026-12-15T10:15:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-contended-passage-1",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: contendedId,
                deduplicated: false,
                serverRecord: {
                  id: contendedId,
                  documentId: null,
                  text: "Astrolabe calibration ledger for northern crossings.",
                  note: "Verify declination",
                  color: "amber",
                  locationStart: null,
                  provenance: "unverified",
                  attributedTo: null,
                  attributedWork: "Crossing Notes",
                  attributedUrl: "https://example.org/astrolabe",
                  attributedLocator: null,
                  convertedFromDocumentId: null,
                  anchor: null,
                  createdAt: "2026-12-15T10:15:00.000Z",
                },
              },
            ],
            serverTime: "2026-12-15T10:15:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    expect(saved.mode).toBe("uploaded");

    const viewWhileLocked = readVerifiedMobileHighlightsView({
      sessionUserId: "owner-contended-passage",
      getStore: () => store1,
      filter: "standalone",
    });
    expect(viewWhileLocked.items.map((item) => item.id)).toContain(contendedId);
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "Astrolabe",
          types: ["highlight"],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toContain(contendedId);

    rawWriter.exec("ROLLBACK");

    const viewAfterRelease = readVerifiedMobileHighlightsView({
      sessionUserId: "owner-contended-passage",
      getStore: () => store1,
      filter: "standalone",
    });
    expect(viewAfterRelease.items.map((item) => item.id)).toContain(
      contendedId,
    );
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "Astrolabe",
          types: ["highlight"],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toContain(contendedId);
    expect(writerStore.listHighlights().map((row) => row.id)).toContain(
      contendedId,
    );
    expect(
      writerStore
        .searchLocalLibrary({
          spaceId,
          query: "Astrolabe",
          types: ["highlight"],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toContain(contendedId);
    expect(store1.getSyncCursor()).toEqual({ xid: 4, seq: 2 });

    rawWriter.exec("BEGIN IMMEDIATE");
    const tombstonedSave = await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Chronometer entry that server deleted concurrently.",
      },
      idempotencyKey: "op-contended-tombstone",
      store: store1,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-contended-passage",
      spaceId,
      nowIso: "2026-12-15T10:16:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-contended-tombstone",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: tombstonedId,
              },
            ],
            serverTime: "2026-12-15T10:16:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(tombstonedSave.mode).toBe("uploaded");
    rawWriter.run(
      `insert into highlights (
         id, space_id, document_id, text, note, color,
         location_start, provenance, attributed_to, attributed_work,
         attributed_url, attributed_locator, converted_from_document_id,
         anchor_json, content_hash, sync_seq, sync_xid, updated_at, deleted_at
       ) values (?, ?, null, 'Chronometer entry', null, null, null, 'unverified', null, null, null, null, null, null, 'hash-tombstone', 5, 10, '2026-12-15T10:16:01.000Z', '2026-12-15T10:16:01.000Z')`,
      [tombstonedId, spaceId],
    );
    rawWriter.exec("COMMIT");
    expect(
      store1.listHighlights().find((row) => row.id === tombstonedId),
    ).toBeUndefined();
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "Chronometer",
          types: ["highlight"],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).not.toContain(tombstonedId);

    rawWriter.exec("BEGIN IMMEDIATE");
    const wipedSave = await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Sextant log buffered right before another connection wipes.",
      },
      idempotencyKey: "op-contended-wipe",
      store: store1,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-contended-passage",
      spaceId,
      nowIso: "2026-12-15T10:17:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-contended-wipe",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: wipedId,
              },
            ],
            serverTime: "2026-12-15T10:17:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(wipedSave.mode).toBe("uploaded");
    rawWriter.exec(
      "delete from highlights; delete from library_search_fts; delete from sync_meta;",
    );
    rawWriter.exec("COMMIT");

    expect(store1.listHighlights()).toEqual([]);
    expect(writerStore.listHighlights()).toEqual([]);
  } finally {
    try {
      rawWriter.exec("ROLLBACK");
    } catch {}
    rawWriter.close();
    writerStore.close();
    store1.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[criterion:CAP-5] buffered standalone highlight updates override stale persisted notes in Highlights and FTS5 while writer holds lock", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r36-f1-override-"));
  const dbPath = join(tmpDir, "space.sqlite");
  const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
  const rawWriter = new Database(dbPath);
  rawWriter.exec("pragma journal_mode = WAL; pragma busy_timeout = 0;");
  try {
    store1.initSchema();
    store1.setActiveSpaceOwner(spaceId, "owner-r36-f1");
    markMobileSpaceVerified({
      userId: "owner-r36-f1",
      spaceId,
      syncEpoch: getMobileSyncEpoch(),
      store: store1,
    });
    store1.applyDelta({
      cursorXid: 4,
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
    });

    const highlightId = "88888888-8888-4888-8888-8888888888a1";
    const passageText = "Orion < 7 & 9 > 5";

    const first = await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: passageText,
        title: "Star Atlas",
        note: "oldcompass",
        sourceUrl: null,
        projectId: null,
      },
      idempotencyKey: "op-r36-f1-1",
      store: store1,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-r36-f1",
      spaceId,
      nowIso: "2026-12-15T10:35:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-r36-f1-1",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: highlightId,
                deduplicated: false,
                serverRecord: {
                  id: highlightId,
                  documentId: null,
                  text: passageText,
                  note: "oldcompass",
                  color: "amber",
                  locationStart: null,
                  provenance: "unverified",
                  attributedTo: null,
                  attributedWork: "Star Atlas",
                  attributedUrl: null,
                  attributedLocator: null,
                  convertedFromDocumentId: null,
                  anchor: null,
                  createdAt: "2026-12-15T10:35:00.000Z",
                },
              },
            ],
            serverTime: "2026-12-15T10:35:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(first.mode).toBe("uploaded");

    rawWriter.exec("BEGIN IMMEDIATE");
    const second = await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: passageText,
        title: "Star Atlas",
        note: "newcompass",
        sourceUrl: null,
        projectId: null,
      },
      idempotencyKey: "op-r36-f1-2",
      store: store1,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-r36-f1",
      spaceId,
      nowIso: "2026-12-15T10:36:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-r36-f1-2",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: highlightId,
                deduplicated: true,
                serverRecord: {
                  id: highlightId,
                  documentId: null,
                  text: passageText,
                  note: "newcompass",
                  color: "amber",
                  locationStart: null,
                  provenance: "unverified",
                  attributedTo: null,
                  attributedWork: "Star Atlas",
                  attributedUrl: null,
                  attributedLocator: null,
                  convertedFromDocumentId: null,
                  anchor: null,
                  createdAt: "2026-12-15T10:36:00.000Z",
                },
              },
            ],
            serverTime: "2026-12-15T10:36:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(second.mode).toBe("uploaded");

    const viewLocked = readVerifiedMobileHighlightsView({
      sessionUserId: "owner-r36-f1",
      getStore: () => store1,
      filter: "standalone",
    });
    expect(viewLocked.items.find((item) => item.id === highlightId)?.note).toBe(
      "newcompass",
    );
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "oldcompass",
        types: ["highlight"],
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "newcompass",
          types: ["highlight"],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlightId]);
    const orionLocked = store1.searchLocalLibrary({
      spaceId,
      query: "Orion",
      types: ["highlight"],
      limit: 10,
    });
    expect(orionLocked.map((hit) => hit.id)).toEqual([highlightId]);
    expect(orionLocked[0]?.snippet).toContain("newcompass");
    expect(orionLocked[0]?.snippet).not.toContain("oldcompass");
    expect(orionLocked[0]?.snippet).toContain("&lt;");
    expect(orionLocked[0]?.snippet).toContain("&gt;");

    rawWriter.exec("ROLLBACK");

    const viewReleased = readVerifiedMobileHighlightsView({
      sessionUserId: "owner-r36-f1",
      getStore: () => store1,
      filter: "standalone",
    });
    expect(
      viewReleased.items.find((item) => item.id === highlightId)?.note,
    ).toBe("newcompass");
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "oldcompass",
        types: ["highlight"],
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "newcompass",
          types: ["highlight"],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlightId]);
    expect(store1.getSyncCursor()).toEqual({ xid: 4, seq: 2 });
  } finally {
    try {
      rawWriter.exec("ROLLBACK");
    } catch {}
    rawWriter.close();
    store1.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[criterion:CAP-5] [criterion:SEARCH-4] hydrates provisional Project membership for online passage saves across contention, flush, canonical delta, and Inbox fallback", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r36-f2-project-member-"));
  const dbPath = join(tmpDir, "space.sqlite");
  const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
  const rawWriter = new Database(dbPath);
  rawWriter.exec("pragma journal_mode = WAL; pragma busy_timeout = 0;");
  const writerStore = createLocalSpaceStore(await openAutoSqlite(dbPath));
  try {
    const projectP = "77777777-7777-4777-8777-777777777701";
    const projectQ = "77777777-7777-4777-8777-777777777702";
    const highlightH = "88888888-8888-4888-8888-8888888888b1";
    const highlightFallback = "88888888-8888-4888-8888-8888888888b2";
    const canonicalItemId = "99999999-9999-4999-8999-9999999999b1";

    store1.initSchema();
    store1.setActiveSpaceOwner(spaceId, "owner-r36-f2");
    markMobileSpaceVerified({
      userId: "owner-r36-f2",
      spaceId,
      syncEpoch: getMobileSyncEpoch(),
      store: store1,
    });
    store1.applyDelta({
      cursorXid: 4,
      cursorSeq: 2,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: projectP,
          spaceId,
          name: "Navigation Project",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 1,
          syncXid: 4,
          updatedAt: "2026-12-15T10:30:00.000Z",
          deletedAt: null,
        },
        {
          id: projectQ,
          spaceId,
          name: "Other Project",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 2,
          syncXid: 4,
          updatedAt: "2026-12-15T10:30:00.000Z",
          deletedAt: null,
        },
      ],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
    });

    rawWriter.exec("BEGIN IMMEDIATE");
    const saved = await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Orion meridian sighting note.",
        title: "Sighting Log",
        note: "Assigned to project",
        sourceUrl: null,
        projectId: projectP,
      },
      idempotencyKey: "op-r36-f2-1",
      store: store1,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-r36-f2",
      spaceId,
      nowIso: "2026-12-15T10:35:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-r36-f2-1",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: highlightH,
                deduplicated: false,
                resolvedToInbox: false,
                serverRecord: {
                  id: highlightH,
                  documentId: null,
                  text: "Orion meridian sighting note.",
                  note: "Assigned to project",
                  color: "amber",
                  locationStart: null,
                  provenance: "unverified",
                  attributedTo: null,
                  attributedWork: "Sighting Log",
                  attributedUrl: null,
                  attributedLocator: null,
                  convertedFromDocumentId: null,
                  anchor: null,
                  createdAt: "2026-12-15T10:35:00.000Z",
                },
              },
            ],
            serverTime: "2026-12-15T10:35:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(saved.mode).toBe("uploaded");

    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "Orion",
          types: ["highlight"],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlightH]);
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "Orion",
          types: ["highlight"],
          projectIds: [projectP],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlightH]);
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "Orion",
        types: ["highlight"],
        projectIds: [projectQ],
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      store1.listProjectItems(projectP).map((item) => item.highlight_id),
    ).toContain(highlightH);

    rawWriter.exec("ROLLBACK");

    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "Orion",
          types: ["highlight"],
          projectIds: [projectP],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlightH]);
    expect(
      writerStore
        .searchLocalLibrary({
          spaceId,
          query: "Orion",
          types: ["highlight"],
          projectIds: [projectP],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlightH]);
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "Orion",
        types: ["highlight"],
        projectIds: [projectQ],
        limit: 10,
      }),
    ).toEqual([]);

    store1.applyDelta({
      cursorXid: 9,
      cursorSeq: 11,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: highlightH,
          spaceId,
          documentId: null,
          text: "Orion meridian sighting note.",
          note: "Assigned to project",
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Sighting Log",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "hash-orion-1",
          syncSeq: 10,
          syncXid: 9,
          updatedAt: "2026-12-15T10:36:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: canonicalItemId,
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlightH,
          noteId: null,
          syncSeq: 11,
          syncXid: 9,
          updatedAt: "2026-12-15T10:36:00.000Z",
          deletedAt: null,
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    expect(store1.listProjectItems(projectP)).toHaveLength(1);
    expect(store1.listProjectItems(projectP)[0]?.id).toBe(canonicalItemId);

    const fallbackSaved = await capture.saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Vega fallback sighting note.",
        projectId: projectP,
      },
      idempotencyKey: "op-r36-f2-fallback",
      store: store1,
      apiBaseUrl: "https://api.example",
      authToken: "token",
      userId: "owner-r36-f2",
      spaceId,
      nowIso: "2026-12-15T10:37:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-r36-f2-fallback",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: highlightFallback,
                resolvedToInbox: true,
              },
            ],
            serverTime: "2026-12-15T10:37:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(fallbackSaved.mode).toBe("uploaded");
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "Vega",
          types: ["highlight"],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlightFallback]);
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "Vega",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);

    store1.applyDelta({
      cursorXid: 10,
      cursorSeq: 12,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: canonicalItemId,
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlightH,
          noteId: null,
          syncSeq: 12,
          syncXid: 10,
          updatedAt: "2026-12-15T10:38:00.000Z",
          deletedAt: "2026-12-15T10:38:00.000Z",
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "Orion",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);
  } finally {
    try {
      rawWriter.exec("ROLLBACK");
    } catch {}
    rawWriter.close();
    writerStore.close();
    store1.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[criterion:CAP-5] [criterion:SEARCH-4] enforces per-Project attachment timestamps across replays, sibling Project saves, and out-of-order tombstones", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r37-project-order-"));
  const dbPath = join(tmpDir, "space.sqlite");
  const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
  const rawWriter = new Database(dbPath);
  rawWriter.exec("pragma journal_mode = WAL; pragma busy_timeout = 0;");
  const writerStore = createLocalSpaceStore(await openAutoSqlite(dbPath));
  try {
    const projectP = "77777777-7777-4777-8777-777777777711";
    const projectQ = "77777777-7777-4777-8777-777777777712";
    const highlight1 = "88888888-8888-4888-8888-8888888888c1";
    const highlight2 = "88888888-8888-4888-8888-8888888888c2";
    const highlight3 = "88888888-8888-4888-8888-8888888888c3";
    const canonItem1 = "99999999-9999-4999-8999-9999999999c1";
    const canonItem2 = "99999999-9999-4999-8999-9999999999c2";
    const canonItem3Old = "99999999-9999-4999-8999-9999999999c3";
    const canonItem3New = "99999999-9999-4999-8999-9999999999c4";

    store1.initSchema();
    store1.setActiveSpaceOwner(spaceId, "owner-r37");
    markMobileSpaceVerified({
      userId: "owner-r37",
      spaceId,
      syncEpoch: getMobileSyncEpoch(),
      store: store1,
    });
    store1.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: projectP,
          spaceId,
          name: "Project P",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-15T10:00:00.000Z",
          deletedAt: null,
        },
        {
          id: projectQ,
          spaceId,
          name: "Project Q",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: "2026-12-15T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
    });

    const savePassage = async (params: {
      readonly opId: string;
      readonly highlightId: string;
      readonly text: string;
      readonly projectId: string;
      readonly nowIso: string;
      readonly createdAt: string;
      readonly replayed?: boolean;
      readonly deduplicated?: boolean;
    }) =>
      capture.saveSharedContent({
        payload: {
          kind: "text",
          rawText: params.text,
          projectId: params.projectId,
        },
        idempotencyKey: params.opId,
        store: store1,
        apiBaseUrl: "https://api.example",
        authToken: "token",
        userId: "owner-r37",
        spaceId,
        nowIso: params.nowIso,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              results: [
                {
                  clientOpId: params.opId,
                  kind: "highlight.standalone.create",
                  status: "applied",
                  replayed: params.replayed ?? false,
                  entityId: params.highlightId,
                  deduplicated: params.deduplicated ?? false,
                  resolvedToInbox: false,
                  serverRecord: {
                    id: params.highlightId,
                    documentId: null,
                    text: params.text,
                    note: null,
                    color: "amber",
                    locationStart: null,
                    provenance: "unverified",
                    attributedTo: null,
                    attributedWork: null,
                    attributedUrl: null,
                    attributedLocator: null,
                    convertedFromDocumentId: null,
                    anchor: null,
                    createdAt: params.createdAt,
                  },
                },
              ],
              serverTime: params.nowIso,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      });

    expect(
      (
        await savePassage({
          opId: "op-r37-1",
          highlightId: highlight1,
          text: "OrionReplayCase",
          projectId: projectP,
          nowIso: "2026-12-15T10:05:00.000Z",
          createdAt: "2026-12-15T10:05:00.000Z",
        })
      ).mode,
    ).toBe("uploaded");
    store1.applyDelta({
      cursorXid: 2,
      cursorSeq: 4,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: highlight1,
          spaceId,
          documentId: null,
          text: "OrionReplayCase",
          note: null,
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "hash-r37-1",
          syncSeq: 3,
          syncXid: 2,
          updatedAt: "2026-12-15T10:07:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: canonItem1,
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlight1,
          noteId: null,
          syncSeq: 4,
          syncXid: 2,
          updatedAt: "2026-12-15T10:07:00.000Z",
          deletedAt: null,
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    store1.applyDelta({
      cursorXid: 3,
      cursorSeq: 5,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: canonItem1,
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlight1,
          noteId: null,
          syncSeq: 5,
          syncXid: 3,
          updatedAt: "2026-12-15T10:09:00.000Z",
          deletedAt: "2026-12-15T10:09:00.000Z",
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    rawWriter.exec("BEGIN IMMEDIATE");
    expect(
      (
        await savePassage({
          opId: "op-r37-1",
          highlightId: highlight1,
          text: "OrionReplayCase",
          projectId: projectP,
          nowIso: "2026-12-15T10:11:00.000Z",
          createdAt: "2026-12-15T10:05:00.000Z",
          replayed: true,
        })
      ).mode,
    ).toBe("uploaded");
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "OrionReplayCase",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      store1
        .listProjectItems(projectP)
        .filter((item) => item.highlight_id === highlight1),
    ).toEqual([]);
    rawWriter.exec("ROLLBACK");
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "OrionReplayCase",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      writerStore
        .listProjectItems(projectP)
        .filter((item) => item.highlight_id === highlight1),
    ).toEqual([]);

    expect(
      (
        await savePassage({
          opId: "op-r37-2a",
          highlightId: highlight2,
          text: "OrionSiblingCase",
          projectId: projectP,
          nowIso: "2026-12-15T10:05:00.000Z",
          createdAt: "2026-12-15T10:05:00.000Z",
        })
      ).mode,
    ).toBe("uploaded");
    store1.applyDelta({
      cursorXid: 4,
      cursorSeq: 6,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: canonItem2,
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlight2,
          noteId: null,
          syncSeq: 6,
          syncXid: 4,
          updatedAt: "2026-12-15T10:07:00.000Z",
          deletedAt: null,
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    store1.applyDelta({
      cursorXid: 5,
      cursorSeq: 7,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: canonItem2,
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlight2,
          noteId: null,
          syncSeq: 7,
          syncXid: 5,
          updatedAt: "2026-12-15T10:09:00.000Z",
          deletedAt: "2026-12-15T10:09:00.000Z",
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    rawWriter.exec("BEGIN IMMEDIATE");
    await savePassage({
      opId: "op-r37-2b",
      highlightId: highlight2,
      text: "OrionSiblingCase",
      projectId: projectP,
      nowIso: "2026-12-15T10:08:00.000Z",
      createdAt: "2026-12-15T10:05:00.000Z",
      deduplicated: true,
    });
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "OrionSiblingCase",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);
    await savePassage({
      opId: "op-r37-2c",
      highlightId: highlight2,
      text: "OrionSiblingCase",
      projectId: projectQ,
      nowIso: "2026-12-15T10:10:00.000Z",
      createdAt: "2026-12-15T10:05:00.000Z",
      deduplicated: true,
    });
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "OrionSiblingCase",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "OrionSiblingCase",
          types: ["highlight"],
          projectIds: [projectQ],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlight2]);
    rawWriter.exec("ROLLBACK");
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "OrionSiblingCase",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      writerStore.searchLocalLibrary({
        spaceId,
        query: "OrionSiblingCase",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      writerStore
        .searchLocalLibrary({
          spaceId,
          query: "OrionSiblingCase",
          types: ["highlight"],
          projectIds: [projectQ],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlight2]);

    store1.applyDelta({
      cursorXid: 6,
      cursorSeq: 8,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: highlight3,
          spaceId,
          documentId: null,
          text: "OrionDelayedTombstone",
          note: null,
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "hash-r37-3",
          syncSeq: 8,
          syncXid: 6,
          updatedAt: "2026-12-15T10:07:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
    });
    await savePassage({
      opId: "op-r37-3",
      highlightId: highlight3,
      text: "OrionDelayedTombstone",
      projectId: projectP,
      nowIso: "2026-12-15T10:11:00.000Z",
      createdAt: "2026-12-15T10:07:00.000Z",
      deduplicated: true,
    });
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "OrionDelayedTombstone",
          types: ["highlight"],
          projectIds: [projectP],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlight3]);
    store1.applyDelta({
      cursorXid: 7,
      cursorSeq: 9,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: canonItem3Old,
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlight3,
          noteId: null,
          syncSeq: 9,
          syncXid: 7,
          updatedAt: "2026-12-15T10:09:00.000Z",
          deletedAt: "2026-12-15T10:09:00.000Z",
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "OrionDelayedTombstone",
          types: ["highlight"],
          projectIds: [projectP],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlight3]);
    expect(
      writerStore
        .searchLocalLibrary({
          spaceId,
          query: "OrionDelayedTombstone",
          types: ["highlight"],
          projectIds: [projectP],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlight3]);
    store1.applyDelta({
      cursorXid: 8,
      cursorSeq: 10,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: canonItem3New,
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlight3,
          noteId: null,
          syncSeq: 10,
          syncXid: 8,
          updatedAt: "2026-12-15T10:11:00.000Z",
          deletedAt: null,
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    expect(
      store1
        .listProjectItems(projectP)
        .filter((item) => item.highlight_id === highlight3)
        .map((item) => item.id),
    ).toEqual([canonItem3New]);

    await savePassage({
      opId: "op-r37-3-reattach",
      highlightId: highlight3,
      text: "OrionDelayedTombstone",
      projectId: projectP,
      nowIso: "2026-12-15T10:14:00.000Z",
      createdAt: "2026-12-15T10:07:00.000Z",
      deduplicated: true,
    });
    expect(
      store1
        .listProjectItems(projectP)
        .filter((item) => item.highlight_id === highlight3)
        .map((item) => item.id),
    ).toEqual([canonItem3New]);
    store1.applyDelta({
      cursorXid: 9,
      cursorSeq: 11,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: canonItem3New,
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlight3,
          noteId: null,
          syncSeq: 11,
          syncXid: 9,
          updatedAt: "2026-12-15T10:13:00.000Z",
          deletedAt: "2026-12-15T10:13:00.000Z",
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    expect(
      store1
        .searchLocalLibrary({
          spaceId,
          query: "OrionDelayedTombstone",
          types: ["highlight"],
          projectIds: [projectP],
          limit: 10,
        })
        .map((hit) => hit.id),
    ).toEqual([highlight3]);
    store1.applyDelta({
      cursorXid: 10,
      cursorSeq: 12,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: "019a0000-0000-7000-8000-0000000037c4",
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlight3,
          noteId: null,
          syncSeq: 12,
          syncXid: 10,
          updatedAt: "2026-12-15T10:15:00.000Z",
          deletedAt: "2026-12-15T10:15:00.000Z",
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "OrionDelayedTombstone",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);

    const highlight4 = "019a0000-0000-7000-8000-000000003704";
    await savePassage({
      opId: "op-r37-4-replay-before-tombstone",
      highlightId: highlight4,
      text: "OrionReplayBeforeTombstone",
      projectId: projectP,
      nowIso: "2026-12-15T10:16:00.000Z",
      createdAt: "2026-12-15T10:05:00.000Z",
      replayed: true,
    });
    store1.applyDelta({
      cursorXid: 11,
      cursorSeq: 13,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [
        {
          id: "019a0000-0000-7000-8000-0000000037c5",
          spaceId,
          projectId: projectP,
          documentId: null,
          highlightId: highlight4,
          noteId: null,
          syncSeq: 13,
          syncXid: 11,
          updatedAt: "2026-12-15T10:09:00.000Z",
          deletedAt: "2026-12-15T10:09:00.000Z",
        },
      ],
      captureEvents: [],
      learningEnrolments: [],
    });
    expect(
      store1.searchLocalLibrary({
        spaceId,
        query: "OrionReplayBeforeTombstone",
        types: ["highlight"],
        projectIds: [projectP],
        limit: 10,
      }),
    ).toEqual([]);
  } finally {
    try {
      rawWriter.exec("ROLLBACK");
    } catch {}
    rawWriter.close();
    writerStore.close();
    store1.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
