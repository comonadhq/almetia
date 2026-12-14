import { expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import * as capture from "./share-capture";
import {
  createInMemoryAppGroupBackend,
  drainPendingImageShares,
  countPendingAppGroupCaptures,
} from "./share-queue";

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
