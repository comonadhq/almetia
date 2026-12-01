import { describe, expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  createInMemoryAppGroupBackend,
  drainAppGroupShareQueue,
  drainShareItem,
  PENDING_CAPTURES_DIR,
  PROJECTS_SNAPSHOT_FILE,
  ProjectsSnapshotSchema,
  parseAppGroupCapture,
  QUARANTINE_DIR,
  syncProjectsSnapshot,
  wipeAppGroupQueue,
  writePendingCaptureAtomic,
} from "./share-queue";

const SPACE_A = "11111111-1111-4111-8111-111111111111";
const SPACE_B = "22222222-2222-4222-8222-222222222222";
const PROJECT_ACTIVE_1 = "33333333-3333-4333-8333-333333333331";
const PROJECT_ACTIVE_2 = "33333333-3333-4333-8333-333333333332";
const PROJECT_ARCHIVED = "33333333-3333-4333-8333-333333333333";
const PROJECT_DELETED = "33333333-3333-4333-8333-333333333334";

describe("@almetia/mobile App Group Share Queue codec and drainer", () => {
  test("[control:b12-projects-snapshot] writes atomic projects-snapshot.json with active non-archived Projects only and clears on signed-out state", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_A);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 4,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: PROJECT_ACTIVE_2,
          spaceId: SPACE_A,
          name: "Zeta Research",
          descriptionMarkdown: "",
          status: "active",
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-01T00:00:00.000Z",
          deletedAt: null,
        },
        {
          id: PROJECT_ACTIVE_1,
          spaceId: SPACE_A,
          name: "Alpha Reading",
          descriptionMarkdown: "",
          status: "active",
          syncSeq: 2,
          syncXid: 1,
          updatedAt: "2026-12-01T00:01:00.000Z",
          deletedAt: null,
        },
        {
          id: PROJECT_ARCHIVED,
          spaceId: SPACE_A,
          name: "Old Archive",
          descriptionMarkdown: "",
          status: "archived",
          syncSeq: 3,
          syncXid: 1,
          updatedAt: "2026-12-01T00:02:00.000Z",
          deletedAt: null,
        },
        {
          id: PROJECT_DELETED,
          spaceId: SPACE_A,
          name: "Deleted Project",
          descriptionMarkdown: "",
          status: "active",
          syncSeq: 4,
          syncXid: 1,
          updatedAt: "2026-12-01T00:03:00.000Z",
          deletedAt: "2026-12-01T00:04:00.000Z",
        },
      ],
      projectItems: [],
    });

    const backend = createInMemoryAppGroupBackend();
    const written = await syncProjectsSnapshot({
      store,
      spaceId: SPACE_A,
      backend,
      nowIso: "2026-12-01T08:00:00.000Z",
    });
    expect(written).toEqual({
      status: "written",
      spaceId: SPACE_A,
      projectCount: 2,
    });

    const raw = await backend.readFile(PROJECTS_SNAPSHOT_FILE);
    expect(raw).not.toBeNull();
    const parsed = ProjectsSnapshotSchema.parse(JSON.parse(raw ?? "{}"));
    expect(parsed.spaceId).toBe(SPACE_A);
    expect(parsed.projects).toEqual([
      { id: PROJECT_ACTIVE_1, name: "Alpha Reading" },
      { id: PROJECT_ACTIVE_2, name: "Zeta Research" },
    ]);

    const cleared = await syncProjectsSnapshot({
      store,
      spaceId: null,
      backend,
    });
    expect(cleared).toEqual({ status: "cleared" });
    expect(await backend.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();
  });

  test("[control:b12-queue-idempotent] drains URL and unverified passage files, ignores .tmp, quarantines corrupt and foreign Space files, commits before ack, and handles ENOENT idempotently", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_A);

    const backend = createInMemoryAppGroupBackend();
    const urlCaptureId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const passageCaptureId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const foreignCaptureId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";

    await backend.writeFileAtomic(
      `${PENDING_CAPTURES_DIR}/in-flight.json.tmp`,
      '{"partial":true',
    );
    await backend.writeFileAtomic(
      `${PENDING_CAPTURES_DIR}/corrupt-poison.json`,
      "{not-valid-json",
    );
    await backend.writeFileAtomic(
      `${PENDING_CAPTURES_DIR}/bad-scheme.json`,
      JSON.stringify({
        version: 1,
        captureId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9",
        spaceId: SPACE_A,
        kind: "url",
        url: "javascript:alert(1)",
        createdAt: "2026-12-01T08:00:00.000Z",
      }),
    );

    await writePendingCaptureAtomic(backend, {
      version: 1,
      captureId: urlCaptureId,
      spaceId: SPACE_A,
      kind: "url",
      url: "https://example.com/native-share-extension",
      title: "Native Share Guide",
      projectId: PROJECT_ACTIVE_1,
      createdAt: "2026-12-01T08:01:00.000Z",
    });

    await writePendingCaptureAtomic(backend, {
      version: 1,
      captureId: passageCaptureId,
      spaceId: SPACE_A,
      kind: "passage",
      text: "Offline passages from Books save as unverified Standalone Highlights.",
      note: "Chapter 4",
      sourceTitle: "Reading Notes",
      createdAt: "2026-12-01T08:02:00.000Z",
    });

    await writePendingCaptureAtomic(backend, {
      version: 1,
      captureId: foreignCaptureId,
      spaceId: SPACE_B,
      kind: "url",
      url: "https://example.com/foreign-space",
      createdAt: "2026-12-01T08:03:00.000Z",
    });

    const events: string[] = [];
    const trackedBackend = {
      ...backend,
      async deleteFile(relativePath: string) {
        if (relativePath === `${PENDING_CAPTURES_DIR}/${urlCaptureId}.json`) {
          expect(store.getOutboxItem(urlCaptureId)).not.toBeNull();
          events.push("ack_after_sqlite_commit");
        }
        return backend.deleteFile(relativePath);
      },
    };

    const first = await drainAppGroupShareQueue({
      store,
      authorizedSpaceId: SPACE_A,
      backend: trackedBackend,
    });

    expect(events).toEqual(["ack_after_sqlite_commit"]);
    expect(first.enqueuedCount).toBe(2);
    expect(first.duplicateCount).toBe(0);
    expect(first.quarantinedCount).toBe(2);
    expect(first.rejectedForeignCount).toBe(1);
    expect(first.aborted).toBe(false);

    expect(
      await backend.readFile(`${PENDING_CAPTURES_DIR}/in-flight.json.tmp`),
    ).toBe('{"partial":true');
    expect(
      await backend.readFile(`${QUARANTINE_DIR}/corrupt-poison.json`),
    ).toBe("{not-valid-json");
    expect(
      await backend.readFile(`${QUARANTINE_DIR}/bad-scheme.json`),
    ).not.toBe(null);
    expect(
      await backend.readFile(
        `${QUARANTINE_DIR}/foreign-${foreignCaptureId}.json`,
      ),
    ).not.toBeNull();

    const outbox = store.listOutbox({ spaceId: SPACE_A });
    expect(outbox).toHaveLength(2);
    const urlOutbox = store.getOutboxItem(urlCaptureId);
    const passageOutbox = store.getOutboxItem(passageCaptureId);
    expect(urlOutbox?.kind).toBe("capture.create");
    expect(JSON.parse(urlOutbox?.payload_json ?? "{}")).toMatchObject({
      clientOpId: urlCaptureId,
      kind: "capture.create",
      provider: "ios_share",
      url: "https://example.com/native-share-extension",
      title: "Native Share Guide",
      projectId: PROJECT_ACTIVE_1,
      fallbackToInbox: true,
    });
    expect(passageOutbox?.kind).toBe("highlight.standalone.create");
    expect(JSON.parse(passageOutbox?.payload_json ?? "{}")).toMatchObject({
      clientOpId: passageCaptureId,
      kind: "highlight.standalone.create",
      text: "Offline passages from Books save as unverified Standalone Highlights.",
      note: "Chapter 4",
      provenance: "unverified",
      attributedWork: "Reading Notes",
    });

    const missingAck = await drainShareItem({
      fileName: `${urlCaptureId}.json`,
      store,
      authorizedSpaceId: SPACE_A,
      backend,
    });
    expect(missingAck).toEqual({
      status: "already_acked",
      fileName: `${urlCaptureId}.json`,
    });

    await writePendingCaptureAtomic(backend, {
      version: 1,
      captureId: urlCaptureId,
      spaceId: SPACE_A,
      kind: "url",
      url: "https://example.com/native-share-extension",
      title: "Native Share Guide",
      projectId: PROJECT_ACTIVE_1,
      createdAt: "2026-12-01T08:01:00.000Z",
    });
    const replay = await drainAppGroupShareQueue({
      store,
      authorizedSpaceId: SPACE_A,
      backend,
    });
    expect(replay.enqueuedCount).toBe(0);
    expect(replay.duplicateCount).toBe(1);
    expect(store.listOutbox({ spaceId: SPACE_A })).toHaveLength(2);
    expect(
      await backend.readFile(`${PENDING_CAPTURES_DIR}/${urlCaptureId}.json`),
    ).toBeNull();
  });

  test("aborts cleanly mid-drain on AbortSignal or Space mismatch and wipes snapshot, pending-captures, and quarantine", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_A);

    const backend = createInMemoryAppGroupBackend();
    await syncProjectsSnapshot({ store, spaceId: SPACE_A, backend });
    await writePendingCaptureAtomic(backend, {
      version: 1,
      captureId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
      spaceId: SPACE_A,
      kind: "url",
      url: "https://example.com/aborted",
      createdAt: "2026-12-01T08:05:00.000Z",
    });
    await backend.writeFileAtomic(`${QUARANTINE_DIR}/old.json`, "bad");

    const controller = new AbortController();
    controller.abort();
    const aborted = await drainAppGroupShareQueue({
      store,
      authorizedSpaceId: SPACE_A,
      backend,
      signal: controller.signal,
    });
    expect(aborted.aborted).toBe(true);
    expect(aborted.enqueuedCount).toBe(0);
    expect(store.listOutbox()).toHaveLength(0);

    const mismatch = await drainAppGroupShareQueue({
      store,
      authorizedSpaceId: SPACE_A,
      backend,
      verifyAuthorizedSpace: () => null,
    });
    expect(mismatch.aborted).toBe(true);
    expect(store.listOutbox()).toHaveLength(0);

    expect(parseAppGroupCapture("not-json").ok).toBe(false);

    const wiped = await wipeAppGroupQueue(backend);
    expect(wiped).toBe(true);
    expect(await backend.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();
    expect(await backend.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);
    expect(await backend.listFiles(QUARANTINE_DIR)).toEqual([]);
  });
});
