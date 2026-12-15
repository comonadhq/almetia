import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { crc32 } from "node:zlib";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { saveSharedContent } from "./share-capture";
import {
  buildShareIntentFingerprint,
  createShareIntentGuard,
  extractSharedIntentDraft,
} from "./share-intent-guard";

const SPACE_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_A = "33333333-3333-4333-8333-333333333331";

function makeValidPng(width: number, height: number): Uint8Array {
  const u32BE = (n: number): number[] => [
    (n >>> 24) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 8) & 0xff,
    n & 0xff,
  ];
  const pngChunk = (type: string, data: readonly number[]): number[] => {
    const typeAndData = [
      ...Array.from(type, (ch) => ch.charCodeAt(0)),
      ...data,
    ];
    return [
      ...u32BE(data.length),
      ...typeAndData,
      ...u32BE(crc32(Uint8Array.from(typeAndData)) >>> 0),
    ];
  };
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...pngChunk("IHDR", [...u32BE(width), ...u32BE(height), 8, 2, 0, 0, 0]),
    ...pngChunk("IDAT", [0x78, 0x9c, 0x63, 0x01, 0x00, 0x00, 0x02, 0x00, 0x01]),
    ...pngChunk("IEND", []),
  ]);
}

describe("B14 Android share intent deduplication, save lock, and parity [control:b14-android-share]", () => {
  test("[criterion:B14-ANDROID-1] extracts URL, passage with inline URL, and image drafts and fingerprints intents deterministically", () => {
    const passageIntent = {
      type: "text" as const,
      text: "Great point about memory systems in https://example.com/essay — worth revisiting.",
      meta: { title: "Essay Notes" },
    };
    const passageDraft = extractSharedIntentDraft(passageIntent);
    expect(passageDraft).toEqual({
      kind: "passage",
      text: "Great point about memory systems in https://example.com/essay — worth revisiting.",
      sourceTitle: "Essay Notes",
      sourceUrl: "https://example.com/essay",
    });

    const androidExtractedWebUrlPassage = {
      type: "weburl" as const,
      text: "Full first passage: see https://example.com/article.\nSecond paragraph.",
      webUrl: "https://example.com/article",
      meta: { title: "Article Excerpt" },
    };
    expect(extractSharedIntentDraft(androidExtractedWebUrlPassage)).toEqual({
      kind: "passage",
      text: "Full first passage: see https://example.com/article.\nSecond paragraph.",
      sourceTitle: "Article Excerpt",
      sourceUrl: "https://example.com/article",
    });
    const androidDifferentPassageSameUrl = {
      type: "weburl" as const,
      text: "Different quote referencing https://example.com/article.\nAnother note.",
      webUrl: "https://example.com/article",
      meta: { title: "Article Excerpt" },
    };
    expect(buildShareIntentFingerprint(androidExtractedWebUrlPassage)).not.toBe(
      buildShareIntentFingerprint(androidDifferentPassageSameUrl),
    );

    const urlIntent = {
      type: "text" as const,
      text: "Local-First Software\nhttps://inkandswitch.com/local-first/",
    };
    expect(extractSharedIntentDraft(urlIntent)).toEqual({
      kind: "url",
      url: "https://inkandswitch.com/local-first/",
      title: "Local-First Software",
    });

    const imageIntent = {
      type: "media" as const,
      text: "Book page photo",
      files: [
        {
          fileName: "IMG_1024.png",
          mimeType: "image/png",
          path: "/data/user/0/com.almetia.app/cache/IMG_1024.png",
          size: 2048,
          width: 800,
          height: 1200,
        },
      ],
    };
    expect(extractSharedIntentDraft(imageIntent)).toEqual({
      kind: "image",
      file: {
        fileName: "IMG_1024.png",
        mimeType: "image/png",
        path: "/data/user/0/com.almetia.app/cache/IMG_1024.png",
        size: 2048,
        width: 800,
        height: 1200,
      },
      title: "IMG_1024",
      caption: "Book page photo",
    });

    const fp1 = buildShareIntentFingerprint(passageIntent);
    const fp1Repeat = buildShareIntentFingerprint({ ...passageIntent });
    const fp2 = buildShareIntentFingerprint(urlIntent);
    const fpEmpty = buildShareIntentFingerprint({ text: "   " });

    expect(fp1).not.toBeNull();
    expect(fp1).toBe(fp1Repeat);
    expect(fp1).not.toBe(fp2);
    expect(fpEmpty).toBeNull();
  });

  test("[criterion:B14-ANDROID-1] deduplicates hydration and navigation across AppState refreshes, locks double-tap saves, and preserves intent + key + submitted payload and bytes across transient retries", () => {
    const guard = createShareIntentGuard<{
      readonly title: string;
      readonly caption: string;
      readonly projectId: string | null;
      readonly bytes: Uint8Array | null;
    }>();
    const fp = buildShareIntentFingerprint({
      type: "media",
      text: "Book page photo",
      files: [
        {
          fileName: "IMG_2048.png",
          mimeType: "image/png",
          path: "/data/user/0/com.almetia.app/cache/IMG_2048.png",
        },
      ],
    });

    expect(guard.shouldNavigateToShare(fp, "/")).toBe(true);
    expect(guard.shouldNavigateToShare(fp, "/")).toBe(false);
    expect(guard.shouldNavigateToShare(fp, "/share")).toBe(false);

    expect(guard.shouldHydrateDraft(fp)).toBe(true);
    expect(guard.shouldHydrateDraft(fp)).toBe(false);

    let minted = 0;
    const mintKey = () => {
      minted += 1;
      return `op-key-${minted}`;
    };

    const originalBytes = makeValidPng(8, 8);
    const overwrittenBytes = makeValidPng(16, 16);
    const initialPayload = {
      title: "Original Title",
      caption: "Original Caption",
      projectId: null,
      bytes: null,
    };
    const editedPayload = {
      title: "Edited Title",
      caption: "Edited Caption",
      projectId: PROJECT_A,
      bytes: overwrittenBytes,
    };

    const first = guard.beginSubmit(fp, mintKey, initialPayload);
    expect(first).toEqual({
      ok: true,
      idempotencyKey: "op-key-1",
      payload: initialPayload,
    });
    if (first.ok) {
      guard.cacheActivePayload({ ...first.payload, bytes: originalBytes });
    }

    const doubleTap = guard.beginSubmit(fp, mintKey, editedPayload);
    expect(doubleTap).toEqual({ ok: false, reason: "in_flight" });
    expect(minted).toBe(1);

    const retryFinish = guard.finishSubmit("failed_retryable");
    expect(retryFinish).toEqual({
      shouldResetIntent: false,
      appliesToCurrentIntent: true,
    });
    expect(guard.hasPendingRetry()).toBe(true);

    const retryAttempt = guard.beginSubmit(fp, mintKey, editedPayload);
    expect(retryAttempt).toEqual({
      ok: true,
      idempotencyKey: "op-key-1",
      payload: { ...initialPayload, bytes: originalBytes },
    });
    expect(minted).toBe(1);

    const successFinish = guard.finishSubmit("succeeded");
    expect(successFinish).toEqual({
      shouldResetIntent: true,
      appliesToCurrentIntent: true,
    });
    expect(guard.hasPendingRetry()).toBe(false);

    guard.clearNavigation();
    expect(guard.shouldNavigateToShare(fp, "/")).toBe(true);

    const nextSubmit = guard.beginSubmit(fp, mintKey, editedPayload);
    expect(nextSubmit).toEqual({
      ok: true,
      idempotencyKey: "op-key-2",
      payload: editedPayload,
    });
    expect(guard.cancelDraft()).toEqual({ shouldResetIntent: true });
    expect(guard.hasPendingRetry()).toBe(false);

    const shareSource = readFileSync(
      path.resolve(import.meta.dir, "../../app/share.tsx"),
      "utf8",
    );
    expect(shareSource).toContain("guard.cacheActivePayload(");
    expect(shareSource).toContain("submitted.bytes ??");
    expect(shareSource).toContain("pendingResetFingerprint");
    expect(shareSource).toContain(
      "intentFingerprint === pendingResetFingerprint",
    );
    expect(shareSource).toContain("visibleStatus");
    expect(shareSource).toContain("setSelectedProjectId(null)");
  });

  test("[criterion:B14-ANDROID-1] keeps in-flight and retry-pending submissions bound to their originating intent when a second Android share arrives", () => {
    const guard = createShareIntentGuard<{
      readonly label: string;
      readonly bytes: Uint8Array | null;
    }>();
    const fpA = buildShareIntentFingerprint({
      type: "weburl",
      webUrl: "https://example.com/share-a",
    });
    const fpB = buildShareIntentFingerprint({
      type: "weburl",
      webUrl: "https://example.com/share-b",
    });
    const fpC = buildShareIntentFingerprint({
      type: "weburl",
      webUrl: "https://example.com/share-c",
    });

    let seq = 0;
    const mintKey = () => `key-${++seq}`;
    const bytesA = makeValidPng(4, 4);
    const bytesB = makeValidPng(6, 6);

    expect(guard.shouldHydrateDraft(fpA)).toBe(true);
    const startA = guard.beginSubmit(fpA, mintKey, {
      label: "A",
      bytes: null,
    });
    expect(startA.ok).toBe(true);
    guard.cacheActivePayload({ label: "A", bytes: bytesA });

    expect(guard.shouldHydrateDraft(fpB)).toBe(false);

    const doneA = guard.finishSubmit("succeeded", fpB);
    expect(doneA).toEqual({
      shouldResetIntent: false,
      appliesToCurrentIntent: false,
    });
    expect(guard.shouldHydrateDraft(fpA)).toBe(false);
    expect(guard.shouldHydrateDraft(fpB)).toBe(true);

    const startB = guard.beginSubmit(fpB, mintKey, {
      label: "B",
      bytes: null,
    });
    expect(startB).toEqual({
      ok: true,
      idempotencyKey: "key-2",
      payload: { label: "B", bytes: null },
    });
    guard.cacheActivePayload({ label: "B", bytes: bytesB });

    expect(guard.shouldHydrateDraft(fpC)).toBe(false);
    const failB = guard.finishSubmit("failed_retryable", fpC);
    expect(failB).toEqual({
      shouldResetIntent: false,
      appliesToCurrentIntent: false,
    });
    expect(guard.hasPendingRetry()).toBe(true);
    expect(guard.shouldHydrateDraft(fpC)).toBe(false);

    const retryB = guard.beginSubmit(fpB, mintKey, {
      label: "Mutated",
      bytes: null,
    });
    expect(retryB).toEqual({
      ok: true,
      idempotencyKey: "key-2",
      payload: { label: "B", bytes: bytesB },
    });
    expect(guard.finishSubmit("failed_retryable", fpC)).toEqual({
      shouldResetIntent: false,
      appliesToCurrentIntent: false,
    });

    expect(guard.cancelDraft(fpC)).toEqual({ shouldResetIntent: false });
    expect(guard.hasPendingRetry()).toBe(false);
    expect(guard.shouldHydrateDraft(fpC)).toBe(true);
    expect(guard.cancelDraft(fpC)).toEqual({ shouldResetIntent: true });
    expect(guard.shouldHydrateDraft(null)).toBe(false);
    expect(guard.shouldHydrateDraft(fpC)).toBe(true);
  });

  test("[criterion:B14-ANDROID-1] saves passages with URLs via sync.push, queues offline on 503, and uploads images via media doors plus captures.image", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, "user-android");

    const pushedOps: unknown[] = [];
    const passageRes = await saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Keep this passage with https://example.com/ref intact.",
        title: "Reference Book",
        note: "Chapter 2",
        projectId: PROJECT_A,
      },
      idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01",
      store,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "jwt-ok",
      userId: "user-android",
      spaceId: SPACE_A,
      fetchFn: async (input, init) => {
        expect(String(input)).toBe("https://api.almetia.test/v1/sync/push");
        const body = JSON.parse(String(init?.body ?? "{}"));
        pushedOps.push(...body.ops);
        return new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: "99999999-9999-4999-8999-999999999901",
              },
            ],
            serverTime: "2026-12-09T12:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(passageRes.mode).toBe("uploaded");
    expect(pushedOps).toEqual([
      {
        clientOpId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01",
        kind: "highlight.standalone.create",
        text: "Keep this passage with https://example.com/ref intact.",
        provenance: "unverified",
        note: "Chapter 2",
        attributedWork: "Reference Book",
        attributedUrl: "https://example.com/ref",
        projectId: PROJECT_A,
        fallbackToInbox: true,
      },
    ]);

    const separateUrlOps: unknown[] = [];
    const separateUrlRes = await saveSharedContent({
      payload: {
        kind: "text",
        rawText: "Knowledge compounds when you revisit highlights.",
        title: "Spaced Repetition",
        sourceUrl: "https://example.com/spaced-repetition",
      },
      idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa09",
      store,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "jwt-ok",
      userId: "user-android",
      spaceId: SPACE_A,
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        separateUrlOps.push(...body.ops);
        return new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa09",
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: "99999999-9999-4999-8999-999999999909",
              },
            ],
            serverTime: "2026-12-09T12:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(separateUrlRes.mode).toBe("uploaded");
    expect(separateUrlOps).toEqual([
      {
        clientOpId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa09",
        kind: "highlight.standalone.create",
        text: "Knowledge compounds when you revisit highlights.",
        provenance: "unverified",
        attributedWork: "Spaced Repetition",
        attributedUrl: "https://example.com/spaced-repetition",
      },
    ]);

    const invalidSourceOps: unknown[] = [];
    for (const [idx, rawText] of [
      "Note mentioning https://exam\uFF0Fple.com/article in prose.",
      "Note mentioning https://a\u200Db.com/article in prose.",
      "Note mentioning https://xn--a.example.com/a in prose.",
    ].entries()) {
      const opId = `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa1${idx}`;
      const res = await saveSharedContent({
        payload: {
          kind: "text",
          rawText,
        },
        idempotencyKey: opId,
        store,
        apiBaseUrl: "https://api.almetia.test",
        authToken: "jwt-ok",
        userId: "user-android",
        spaceId: SPACE_A,
        fetchFn: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          invalidSourceOps.push(...body.ops);
          return new Response(
            JSON.stringify({
              results: [
                {
                  clientOpId: opId,
                  kind: "highlight.standalone.create",
                  status: "applied",
                  replayed: false,
                  entityId: `99999999-9999-4999-8999-99999999991${idx}`,
                },
              ],
              serverTime: "2026-12-09T12:00:00.000Z",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      expect(res.mode).toBe("uploaded");
    }
    expect(invalidSourceOps).toEqual([
      {
        clientOpId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa10",
        kind: "highlight.standalone.create",
        text: "Note mentioning https://exam\uFF0Fple.com/article in prose.",
        provenance: "unverified",
      },
      {
        clientOpId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11",
        kind: "highlight.standalone.create",
        text: "Note mentioning https://a\u200Db.com/article in prose.",
        provenance: "unverified",
      },
      {
        clientOpId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12",
        kind: "highlight.standalone.create",
        text: "Note mentioning https://xn--a.example.com/a in prose.",
        provenance: "unverified",
      },
    ]);

    const shareScreenSource = readFileSync(
      path.resolve(import.meta.dir, "../../app/share.tsx"),
      "utf8",
    );
    expect(shareScreenSource).toContain("setSourceUrl(draft.sourceUrl)");

    const offlineUrlRes = await saveSharedContent({
      payload: {
        kind: "text",
        rawText: "https://example.com/offline-url",
        title: "Offline Link",
      },
      idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02",
      store,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "jwt-ok",
      userId: "user-android",
      spaceId: SPACE_A,
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Unavailable" }), {
          status: 503,
        }),
    });
    expect(offlineUrlRes.mode).toBe("queued_offline");
    expect(
      store.getOutboxItem("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02")?.kind,
    ).toBe("capture.create");

    const pngBytes = makeValidPng(8, 8);
    const mediaId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01";
    const imageSteps: string[] = [];
    const imageRes = await saveSharedContent({
      payload: {
        kind: "image",
        bytes: pngBytes,
        title: "Android Diagram",
        caption: "Scanned diagram",
        projectId: PROJECT_A,
      },
      idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03",
      store,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "jwt-ok",
      userId: "user-android",
      spaceId: SPACE_A,
      fetchFn: async (input, init) => {
        const url = String(input);
        imageSteps.push(`${init?.method ?? "GET"} ${url}`);
        if (url.endsWith("/v1/media/uploads")) {
          return new Response(
            JSON.stringify({
              mediaId,
              storageKey: `${SPACE_A}/${mediaId}`,
              uploadUrl: "https://storage.almetia.test/put/android-1",
              token: "tok",
              expiresAt: "2026-12-09T13:00:00.000Z",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://storage.almetia.test/put/android-1") {
          return new Response(null, { status: 200 });
        }
        if (url.endsWith("/v1/media/finalize")) {
          return new Response(
            JSON.stringify({
              media: {
                id: mediaId,
                spaceId: SPACE_A,
                storageKey: `${SPACE_A}/${mediaId}`,
                contentHash: "c".repeat(64),
                mimeType: "image/png",
                byteSize: pngBytes.byteLength,
                width: 8,
                height: 8,
                origin: "share",
                sourceUrl: null,
                status: "ready",
                expiresAt: null,
                createdAt: "2026-12-09T12:00:00.000Z",
                updatedAt: "2026-12-09T12:00:00.000Z",
              },
              deduplicated: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v1/captures/image")) {
          return new Response(
            JSON.stringify({
              captureEventId: "cccccccc-cccc-4ccc-8ccc-cccccccccc01",
              documentId: "cccccccc-cccc-4ccc-8ccc-cccccccccc02",
              snapshotId: "cccccccc-cccc-4ccc-8ccc-cccccccccc03",
              mediaId,
              duplicate: false,
              resolvedToInbox: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });
    expect(imageRes.mode).toBe("uploaded");
    expect(imageSteps).toEqual([
      "POST https://api.almetia.test/v1/media/uploads",
      "PUT https://storage.almetia.test/put/android-1",
      "POST https://api.almetia.test/v1/media/finalize",
      "POST https://api.almetia.test/v1/captures/image",
    ]);

    store.close();
  });

  test("[criterion:B14-ANDROID-1] app.json removes duplicate manual Android ACTION_SEND filter and _layout.tsx routes Android share intents once per fingerprint", () => {
    const appJson = JSON.parse(
      readFileSync(path.resolve(import.meta.dir, "../../app.json"), "utf8"),
    ) as {
      expo: {
        android: { intentFilters: Array<{ action?: string }> };
        plugins: unknown[];
      };
    };

    const manualSendFilters = appJson.expo.android.intentFilters.filter(
      (entry) => entry.action === "SEND",
    );
    expect(manualSendFilters).toHaveLength(0);

    const sharePlugin = appJson.expo.plugins.find(
      (entry): entry is [string, Record<string, unknown>] =>
        Array.isArray(entry) && entry[0] === "expo-share-intent",
    );
    expect(sharePlugin?.[1]).toEqual({
      disableIOS: true,
      androidIntentFilters: ["text/plain", "image/*"],
    });

    const layoutSource = readFileSync(
      path.resolve(import.meta.dir, "../../app/_layout.tsx"),
      "utf8",
    );
    expect(layoutSource).toContain("AndroidShareIntentRouter");
    expect(layoutSource).toContain("resetOnBackground: false");
  });
});

test("[criterion:CAP-1] [prop:reading-s1-replay] [control:restart-project-key] replay retains one key per Space and Project across restart and explicit saves stay distinct", () => {
  const storage = new Map<string, string>();
  let next = 0;
  const save = (
    fingerprint: string | null,
    projectId: string | null,
    spaceId = SPACE_A,
  ) => {
    const guard = createShareIntentGuard(storage);
    const result = guard.beginSubmit(
      fingerprint,
      () => String(++next),
      { projectId },
      spaceId,
    );
    guard.finishSubmit("succeeded");
    return result.ok ? result.idempotencyKey : result.reason;
  };
  for (const text of ["https://example.org", "Read this passage"]) {
    const fp = buildShareIntentFingerprint({ text });
    const start = next;
    expect([
      save(fp, null),
      save(fp, null),
      save(fp, PROJECT_A),
      save(fp, PROJECT_A),
      save(null, null),
      save(null, null),
      save(fp, null, "other"),
    ]).toEqual([1, 1, 2, 2, 3, 4, 5].map((n) => String(start + n)));
  }
});

test("[criterion:CAP-4] [control:retry-space-lock] blocks a retry in another Space before reading the original draft", () => {
  const guard = createShareIntentGuard();
  const start = guard.beginSubmit("intent", () => "key", "original", SPACE_A);
  guard.finishSubmit("failed_retryable");
  expect(guard.beginSubmit("intent", () => "other", "new", "other")).toEqual({
    ok: false,
    reason: "different_space",
  });
  expect(guard.beginSubmit("intent", () => "other", "new", SPACE_A)).toEqual(
    start,
  );
});

test("[criterion:CAP-1] persists edited payload with durable key across crash before ack and mints a fresh key when re-sharing with different edits", async () => {
  const storage = new Map<string, string>();
  let next = 0;
  const mint = () => `op-${String(++next)}`;
  const fp = buildShareIntentFingerprint({
    text: "Spaced repetition builds durable memory",
  });

  interface TextShareDraft {
    readonly kind: "text";
    readonly rawText: string;
    readonly title: string;
    readonly note: string;
    readonly sourceUrl: string | null;
    readonly projectId: string | null;
  }

  const beforeCrash = createShareIntentGuard<TextShareDraft>(storage);

  const editedDraft: TextShareDraft = {
    kind: "text",
    rawText: "Spaced repetition builds durable memory",
    title: "Custom Edited Title",
    note: "My edited annotation",
    sourceUrl: null,
    projectId: PROJECT_A,
  };
  const firstStart = beforeCrash.beginSubmit(fp, mint, editedDraft, SPACE_A);
  expect(firstStart).toEqual({
    ok: true,
    idempotencyKey: "op-1",
    payload: editedDraft,
  });

  const afterRestart = createShareIntentGuard<TextShareDraft>(storage);
  const uneditedHydrated: TextShareDraft = {
    kind: "text",
    rawText: "Spaced repetition builds durable memory",
    title: "",
    note: "",
    sourceUrl: null,
    projectId: null,
  };
  const recovered = afterRestart.beginSubmit(
    fp,
    mint,
    uneditedHydrated,
    SPACE_A,
  );
  expect(recovered).toEqual({
    ok: true,
    idempotencyKey: "op-1",
    payload: editedDraft,
  });
  afterRestart.finishSubmit("succeeded");

  const reSharedDifferent = createShareIntentGuard<TextShareDraft>(storage);
  const secondEditedDraft: TextShareDraft = {
    ...editedDraft,
    title: "Second Title",
    note: "Different annotation in same Project",
  };
  const secondStart = reSharedDifferent.beginSubmit(
    fp,
    mint,
    secondEditedDraft,
    SPACE_A,
  );
  expect(secondStart).toEqual({
    ok: true,
    idempotencyKey: "op-2",
    payload: secondEditedDraft,
  });
  reSharedDifferent.finishSubmit("succeeded");

  const exactReplay = createShareIntentGuard<TextShareDraft>(storage);
  const replayed = exactReplay.beginSubmit(fp, mint, editedDraft, SPACE_A);
  expect(replayed).toEqual({
    ok: true,
    idempotencyKey: "op-1",
    payload: editedDraft,
  });

  const { createHash } = await import("node:crypto");
  const { sha256BytesHex } = await import("./share-intent-guard");
  for (const sample of [
    new Uint8Array([]),
    new TextEncoder().encode("abc"),
    new Uint8Array([1, 2, 3, 4]),
    new Uint8Array([1, 2, 3, 9]),
    new TextEncoder().encode("a".repeat(200)),
  ]) {
    expect(sha256BytesHex(sample)).toBe(
      createHash("sha256").update(sample).digest("hex"),
    );
  }
});

test("[criterion:CAP-1] clears persisted pending share with matching digest on cancel after restart so re-sharing uses the new edits", () => {
  const storage = new Map<string, string>();
  const fp = buildShareIntentFingerprint({
    text: "Cancel after restart passage",
  });
  const digest = "sha256-digest-from-share-screen";
  const PROJECT_B = "44444444-4444-4444-8444-444444444444";

  interface TextShareDraft {
    readonly kind: "text";
    readonly rawText: string;
    readonly title: string;
    readonly note: string;
    readonly sourceUrl: string | null;
    readonly projectId: string | null;
  }

  const firstDraft: TextShareDraft = {
    kind: "text",
    rawText: "Cancel after restart passage",
    title: "Cancelled Title",
    note: "Cancelled Note",
    sourceUrl: null,
    projectId: PROJECT_A,
  };
  const beforeRestart = createShareIntentGuard<TextShareDraft>(storage);
  const started = beforeRestart.beginSubmit(
    fp,
    () => "op-cancelled-1",
    firstDraft,
    SPACE_A,
    digest,
  );
  expect(started.ok).toBe(true);
  expect(storage.size).toBe(1);

  const afterRestart = createShareIntentGuard<TextShareDraft>(storage);
  afterRestart.cancelDraft(fp);
  afterRestart.clearPendingRecord(SPACE_A, digest);
  expect(storage.size).toBe(0);

  const secondDraft: TextShareDraft = {
    kind: "text",
    rawText: "Cancel after restart passage",
    title: "Fresh Title",
    note: "Fresh Note",
    sourceUrl: null,
    projectId: PROJECT_B,
  };
  const nextStart = afterRestart.beginSubmit(
    fp,
    () => "op-fresh-2",
    secondDraft,
    SPACE_A,
    digest,
  );
  expect(nextStart).toEqual({
    ok: true,
    idempotencyKey: "op-fresh-2",
    payload: secondDraft,
  });
});

test("[criterion:CAP-1] writes completed share key before deleting pending key so crashes mid-finishSubmit never duplicate offline outbox ops or resurrect stale drafts", async () => {
  const { createLocalSpaceStore, openAutoSqlite } =
    await import("@almetia/sqlite-sync");
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_A, "user-cap1-crash");

  try {
    interface TextShareDraft {
      readonly kind: "text";
      readonly rawText: string;
      readonly title: string;
      readonly note: string;
      readonly sourceUrl: string | null;
      readonly projectId: string | null;
    }

    const fp = buildShareIntentFingerprint({
      text: "Crash-safe passage replay check",
    });
    const draftA: TextShareDraft = {
      kind: "text",
      rawText: "Crash-safe passage replay check",
      title: "Passage Title",
      note: "Offline note",
      sourceUrl: null,
      projectId: PROJECT_A,
    };
    const draftB: TextShareDraft = {
      ...draftA,
      title: "Edited After Crash",
      projectId: "44444444-4444-4444-8444-444444444444",
    };

    const backing = new Map<string, string>();
    const opsDuringFinish: string[] = [];
    let crashAfterFirstFinishMutation = false;
    let recordingFinish = false;

    const crashStore = {
      get: (key: string) => backing.get(key),
      set: (key: string, value: string) => {
        backing.set(key, value);
        if (recordingFinish) {
          opsDuringFinish.push(
            `set:${key.startsWith('["pending"') ? "pending" : "completed"}`,
          );
          if (crashAfterFirstFinishMutation) {
            throw new Error("SIMULATED_SIGKILL_AFTER_SET");
          }
        }
      },
      delete: (key: string) => {
        backing.delete(key);
        if (recordingFinish) {
          opsDuringFinish.push(
            `delete:${key.startsWith('["pending"') ? "pending" : "completed"}`,
          );
          if (crashAfterFirstFinishMutation) {
            throw new Error("SIMULATED_SIGKILL_AFTER_DELETE");
          }
        }
      },
    };

    let seq = 0;
    const mint = () => {
      seq += 1;
      return `op-crash-${String(seq)}`;
    };

    const guardBeforeCrash = createShareIntentGuard<TextShareDraft>(crashStore);
    const first = guardBeforeCrash.beginSubmit(fp, mint, draftA, SPACE_A);
    expect(first).toEqual({
      ok: true,
      idempotencyKey: "op-crash-1",
      payload: draftA,
    });
    if (!first.ok) throw new Error("expected ok");
    store.enqueueOutbox(
      first.idempotencyKey,
      "highlight.standalone.create",
      { text: draftA.rawText },
      { spaceId: SPACE_A },
    );

    recordingFinish = true;
    crashAfterFirstFinishMutation = true;
    expect(() => guardBeforeCrash.finishSubmit("succeeded")).toThrow(
      /SIMULATED_SIGKILL_/,
    );
    recordingFinish = false;
    crashAfterFirstFinishMutation = false;

    expect(opsDuringFinish).toEqual(["set:completed"]);

    const guardReplayAfterCrash =
      createShareIntentGuard<TextShareDraft>(crashStore);
    const replayed = guardReplayAfterCrash.beginSubmit(
      fp,
      mint,
      draftA,
      SPACE_A,
    );
    expect(replayed).toEqual({
      ok: true,
      idempotencyKey: "op-crash-1",
      payload: draftA,
    });
    if (!replayed.ok) throw new Error("expected ok");
    store.enqueueOutbox(
      replayed.idempotencyKey,
      "highlight.standalone.create",
      { text: draftA.rawText },
      { spaceId: SPACE_A },
    );
    expect(store.listOutbox().map((op) => op.id)).toEqual(["op-crash-1"]);

    recordingFinish = true;
    crashAfterFirstFinishMutation = true;
    expect(() => guardReplayAfterCrash.finishSubmit("succeeded")).toThrow(
      /SIMULATED_SIGKILL_AFTER_SET/,
    );
    recordingFinish = false;
    crashAfterFirstFinishMutation = false;

    const guardEditedAfterCrash =
      createShareIntentGuard<TextShareDraft>(crashStore);
    const editedNext = guardEditedAfterCrash.beginSubmit(
      fp,
      mint,
      draftB,
      SPACE_A,
    );
    expect(editedNext).toEqual({
      ok: true,
      idempotencyKey: "op-crash-2",
      payload: draftB,
    });

    opsDuringFinish.length = 0;
    recordingFinish = true;
    guardEditedAfterCrash.finishSubmit("succeeded");
    recordingFinish = false;
    expect(opsDuringFinish).toEqual(["set:completed", "delete:pending"]);
  } finally {
    store.close();
  }
});
