import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  buildSyncOpFromShareItem,
  clearProjectsSnapshot,
  countPendingAppGroupCaptures,
  createInMemoryAppGroupBackend,
  drainAppGroupShareQueue,
  drainPendingImageShares,
  drainShareItem,
  MAX_RECENT_PROJECTS,
  mergeRecentProjectIds,
  PENDING_CAPTURES_DIR,
  PENDING_MEDIA_DIR,
  PROJECTS_SNAPSHOT_FILE,
  ProjectsSnapshotSchema,
  parseAppGroupCapture,
  parseRecentProjects,
  QUARANTINE_DIR,
  RECENT_PROJECTS_FILE,
  RecentProjectsSchema,
  readRecentProjects,
  recordRecentProject,
  syncProjectsSnapshot,
  wipeAppGroupQueue,
  writePendingCaptureAtomic,
} from "./share-queue";

import * as queue from "./share-queue";
import { withMobileSyncSuspended } from "./sync-lifecycle";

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

  test("[control:b29-recent-projects-bounds] caps recent-projects.json at 4 unique MRU IDs, prunes inactive Projects on snapshot sync, ignores corrupt or foreign Spaces, and deletes on clear or wipe", async () => {
    const p1 = "33333333-3333-4333-8333-333333333301";
    const p2 = "33333333-3333-4333-8333-333333333302";
    const p3 = "33333333-3333-4333-8333-333333333303";
    const p4 = "33333333-3333-4333-8333-333333333304";
    const p5 = "33333333-3333-4333-8333-333333333305";

    expect(MAX_RECENT_PROJECTS).toBe(4);
    expect(mergeRecentProjectIds([p1, p2, p3, p4], p5)).toEqual([
      p5,
      p1,
      p2,
      p3,
    ]);
    expect(mergeRecentProjectIds([p5, p1, p2, p3], p2)).toEqual([
      p2,
      p5,
      p1,
      p3,
    ]);

    const backend = createInMemoryAppGroupBackend();
    for (const pid of [p1, p2, p3, p4, p5, p2]) {
      await recordRecentProject({
        spaceId: SPACE_A,
        projectId: pid,
        backend,
        nowIso: "2026-12-03T08:00:00.000Z",
      });
    }
    const raw = await backend.readFile(RECENT_PROJECTS_FILE);
    expect(raw).not.toBeNull();
    const parsed = RecentProjectsSchema.parse(JSON.parse(raw ?? "{}"));
    expect(parsed.spaceId).toBe(SPACE_A);
    expect(parsed.projectIds).toEqual([p2, p5, p4, p3]);
    expect(await readRecentProjects(SPACE_A, backend)).toEqual([
      p2,
      p5,
      p4,
      p3,
    ]);
    expect(await readRecentProjects(SPACE_B, backend)).toEqual([]);
    expect(parseRecentProjects("{broken-json", SPACE_A)).toBeNull();

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_A);
    store.applyDelta({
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
          id: p2,
          spaceId: SPACE_A,
          name: "Active Two",
          descriptionMarkdown: "",
          status: "active",
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-03T00:00:00.000Z",
          deletedAt: null,
        },
        {
          id: p5,
          spaceId: SPACE_A,
          name: "Archived Five",
          descriptionMarkdown: "",
          status: "archived",
          syncSeq: 2,
          syncXid: 1,
          updatedAt: "2026-12-03T00:01:00.000Z",
          deletedAt: null,
        },
      ],
      projectItems: [],
    });

    await syncProjectsSnapshot({
      store,
      spaceId: SPACE_A,
      backend,
      nowIso: "2026-12-03T08:05:00.000Z",
    });
    expect(await readRecentProjects(SPACE_A, backend)).toEqual([p2]);

    await clearProjectsSnapshot(backend);
    expect(await backend.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();
    expect(await backend.readFile(RECENT_PROJECTS_FILE)).toBeNull();

    await recordRecentProject({ spaceId: SPACE_A, projectId: p2, backend });
    await syncProjectsSnapshot({ store, spaceId: null, backend });
    expect(await backend.readFile(RECENT_PROJECTS_FILE)).toBeNull();

    await recordRecentProject({ spaceId: SPACE_A, projectId: p2, backend });
    await wipeAppGroupQueue(backend);
    expect(await backend.readFile(RECENT_PROJECTS_FILE)).toBeNull();
  });

  test("[control:b29-passage-project-drain] forwards passage projectId with fallbackToInbox true and records recent Project non-fatally", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_A);

    const passageCaptureId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
    const rawPassage = JSON.stringify({
      version: 1,
      captureId: passageCaptureId,
      spaceId: SPACE_A,
      kind: "passage",
      text: "The obstacle is the way.",
      note: "From Meditations",
      sourceTitle: "Meditations",
      projectId: PROJECT_ACTIVE_1,
      createdAt: "2026-12-03T08:10:00.000Z",
    });
    const parsed = parseAppGroupCapture(rawPassage);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const built = buildSyncOpFromShareItem(parsed.item);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.op).toEqual({
      clientOpId: passageCaptureId,
      kind: "highlight.standalone.create",
      text: "The obstacle is the way.",
      provenance: "unverified",
      note: "From Meditations",
      attributedWork: "Meditations",
      projectId: PROJECT_ACTIVE_1,
      fallbackToInbox: true,
    });

    const backend = createInMemoryAppGroupBackend();
    await writePendingCaptureAtomic(backend, parsed.item);
    const drained = await drainAppGroupShareQueue({
      store,
      authorizedSpaceId: SPACE_A,
      backend,
    });
    expect(drained.enqueuedCount).toBe(1);
    expect(await readRecentProjects(SPACE_A, backend)).toEqual([
      PROJECT_ACTIVE_1,
    ]);

    const passageNoProjectId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd2";
    const inboxPassage = parseAppGroupCapture(
      JSON.stringify({
        version: 1,
        captureId: passageNoProjectId,
        spaceId: SPACE_A,
        kind: "passage",
        text: "Unrouted passage.",
        createdAt: "2026-12-03T08:11:00.000Z",
      }),
    );
    expect(inboxPassage.ok).toBe(true);
    if (!inboxPassage.ok) return;
    const inboxOp = buildSyncOpFromShareItem(inboxPassage.item);
    expect(inboxOp.ok).toBe(true);
    if (inboxOp.ok) {
      expect("projectId" in inboxOp.op).toBe(false);
      expect("fallbackToInbox" in inboxOp.op).toBe(false);
    }
  });

  test("preserves chronological selection recency when draining multiple queued shares with out-of-order UUID filenames and newer extension recents", async () => {
    const p1 = "33333333-3333-4333-8333-333333333311";
    const p2 = "33333333-3333-4333-8333-333333333312";
    const p3 = "33333333-3333-4333-8333-333333333313";
    const p4 = "33333333-3333-4333-8333-333333333314";
    const p5 = "33333333-3333-4333-8333-333333333315";

    const driver1 = await openAutoSqlite(":memory:");
    const store1 = createLocalSpaceStore(driver1);
    store1.initSchema();
    store1.setActiveSpaceId(SPACE_A);
    const backend1 = createInMemoryAppGroupBackend();

    const reversedUuids = [
      {
        captureId: "ffffffff-ffff-4fff-8fff-fffffffffff1",
        projectId: p1,
        createdAt: "2026-12-03T08:01:00.000Z",
      },
      {
        captureId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2",
        projectId: p2,
        createdAt: "2026-12-03T08:02:00.000Z",
      },
      {
        captureId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd3",
        projectId: p3,
        createdAt: "2026-12-03T08:03:00.000Z",
      },
      {
        captureId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4",
        projectId: p4,
        createdAt: "2026-12-03T08:04:00.000Z",
      },
      {
        captureId: "00000000-0000-4000-8000-000000000005",
        projectId: p5,
        createdAt: "2026-12-03T08:05:00.000Z",
      },
    ];
    for (const entry of reversedUuids) {
      await writePendingCaptureAtomic(backend1, {
        version: 1,
        captureId: entry.captureId,
        spaceId: SPACE_A,
        kind: "url",
        url: `https://example.com/${entry.captureId}`,
        projectId: entry.projectId,
        createdAt: entry.createdAt,
      });
    }

    const drained1 = await drainAppGroupShareQueue({
      store: store1,
      authorizedSpaceId: SPACE_A,
      backend: backend1,
    });
    expect(drained1.enqueuedCount).toBe(5);
    expect(await readRecentProjects(SPACE_A, backend1)).toEqual([
      p5,
      p4,
      p3,
      p2,
    ]);

    const driver2 = await openAutoSqlite(":memory:");
    const store2 = createLocalSpaceStore(driver2);
    store2.initSchema();
    store2.setActiveSpaceId(SPACE_A);
    const backend2 = createInMemoryAppGroupBackend();

    await backend2.writeFileAtomic(
      RECENT_PROJECTS_FILE,
      JSON.stringify({
        version: 1,
        spaceId: SPACE_A,
        updatedAt: "2026-12-03T08:05:00.000Z",
        projectIds: [p5, p4, p3, p2],
      }),
    );
    await writePendingCaptureAtomic(backend2, {
      version: 1,
      captureId: "ffffffff-ffff-4fff-8fff-fffffffffff9",
      spaceId: SPACE_A,
      kind: "passage",
      text: "Older queued passage",
      projectId: p1,
      createdAt: "2026-12-03T08:01:00.000Z",
    });

    const drained2 = await drainAppGroupShareQueue({
      store: store2,
      authorizedSpaceId: SPACE_A,
      backend: backend2,
    });
    expect(drained2.enqueuedCount).toBe(1);
    expect(await readRecentProjects(SPACE_A, backend2)).toEqual([
      p5,
      p4,
      p3,
      p2,
    ]);
  });

  test("[control:b29-app-group-atomic-io] Swift Share Extension and App Group module enforce quick picks, passage projectId, recent-projects wipe, 4-arg init, and zero INSendMessageIntent", () => {
    const shareViewPath = path.resolve(
      import.meta.dir,
      "../../ios-extensions/ShareExtension/ShareExtensionView.swift",
    );
    const shareControllerPath = path.resolve(
      import.meta.dir,
      "../../ios-extensions/ShareExtension/ShareViewController.swift",
    );
    const appGroupModulePath = path.resolve(
      import.meta.dir,
      "../../modules/almetia-app-group/ios/AlmetiaAppGroupModule.swift",
    );

    const shareView = readFileSync(shareViewPath, "utf8");
    const shareController = readFileSync(shareControllerPath, "utf8");
    const appGroupModule = readFileSync(appGroupModulePath, "utf8");

    expect(shareView).not.toMatch(/INSendMessageIntent|INInteraction/);
    expect(shareController).not.toMatch(/INSendMessageIntent|INInteraction/);
    expect(shareView).toContain(
      'static let recentProjectsFile = "recent-projects.json"',
    );
    expect(shareView).toContain("static let maxRecentProjects = 4");
    expect(shareView).toMatch(
      /struct PendingPassageCaptureRecord: Encodable[\s\S]*?let projectId: String\?/,
    );
    expect(shareView).toContain("func recordRecentProject(");
    expect(shareView).toContain("loadRecentProjectIds(");
    expect(shareView).toContain('Section("Destination")');
    expect(shareView).toMatch(
      /init\(\s*payload: SharedDraftPayload,\s*snapshot: ShareProjectsSnapshot\?,\s*onSaved: @escaping \(\) -> Void,\s*onCancel: @escaping \(\) -> Void/,
    );
    expect(appGroupModule).toContain(
      'private static let recentProjectsFile = "recent-projects.json"',
    );
    expect(appGroupModule).toContain("Self.recentProjectsFile");
  });

  test("[control:b14-share-queue] [criterion:B14-SHARE-1] validates version 1 image items, preserves staged images offline, uploads online with dedup mediaId, cleans up on ack or quarantine, and wipes pending-media", async () => {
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
    const validPngWithCleanCrc = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...pngChunk("IHDR", [...u32BE(2), ...u32BE(2), 8, 2, 0, 0, 0]),
      ...pngChunk(
        "IDAT",
        [0x78, 0x9c, 0x63, 0x01, 0x00, 0x00, 0x02, 0x00, 0x01],
      ),
      ...pngChunk("IEND", []),
    ]);

    const badTraversal = parseAppGroupCapture(
      JSON.stringify({
        version: 1,
        captureId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01",
        spaceId: SPACE_A,
        kind: "image",
        mediaFileName: "../escape.jpg",
        mimeType: "image/jpeg",
        byteSize: 120,
        createdAt: "2026-12-09T10:00:00.000Z",
      }),
    );
    expect(badTraversal.ok).toBe(false);

    const badHeic = parseAppGroupCapture(
      JSON.stringify({
        version: 1,
        captureId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02",
        spaceId: SPACE_A,
        kind: "image",
        mediaFileName: "photo.heic",
        mimeType: "image/heic",
        byteSize: 120,
        createdAt: "2026-12-09T10:00:00.000Z",
      }),
    );
    expect(badHeic.ok).toBe(false);

    const imageCaptureId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee10";
    const foreignImageId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee11";
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_A);

    const backend = createInMemoryAppGroupBackend();
    backend.writeBinaryFile(
      `${PENDING_MEDIA_DIR}/${imageCaptureId}.png`,
      validPngWithCleanCrc,
    );
    await writePendingCaptureAtomic(backend, {
      version: 1,
      captureId: imageCaptureId,
      spaceId: SPACE_A,
      kind: "image",
      mediaFileName: `${imageCaptureId}.png`,
      mimeType: "image/png",
      byteSize: validPngWithCleanCrc.byteLength,
      width: 2,
      height: 2,
      title: "Whiteboard Notes",
      caption: "Key diagram from chapter 3",
      projectId: PROJECT_ACTIVE_1,
      createdAt: "2026-12-09T10:05:00.000Z",
    });

    backend.writeBinaryFile(
      `${PENDING_MEDIA_DIR}/${foreignImageId}.png`,
      validPngWithCleanCrc,
    );
    await writePendingCaptureAtomic(backend, {
      version: 1,
      captureId: foreignImageId,
      spaceId: SPACE_B,
      kind: "image",
      mediaFileName: `${foreignImageId}.png`,
      mimeType: "image/png",
      byteSize: validPngWithCleanCrc.byteLength,
      createdAt: "2026-12-09T10:06:00.000Z",
    });

    expect(await countPendingAppGroupCaptures(backend)).toBe(2);

    const offlineDrain = await drainAppGroupShareQueue({
      store,
      authorizedSpaceId: SPACE_A,
      backend,
    });
    expect(offlineDrain.enqueuedCount).toBe(0);
    expect(offlineDrain.deferredImageCount).toBe(1);
    expect(offlineDrain.rejectedForeignCount).toBe(1);
    expect(
      await backend.readFile(`${PENDING_CAPTURES_DIR}/${imageCaptureId}.json`),
    ).not.toBeNull();
    expect(
      await backend.readFileBase64(
        `${PENDING_MEDIA_DIR}/${imageCaptureId}.png`,
      ),
    ).not.toBeNull();
    expect(
      await backend.readFileBase64(
        `${PENDING_MEDIA_DIR}/${foreignImageId}.png`,
      ),
    ).toBeNull();

    const transientFail = await drainPendingImageShares({
      authorizedSpaceId: SPACE_A,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "token-valid",
      backend,
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(transientFail.uploadedCount).toBe(0);
    expect(transientFail.deferredCount).toBe(1);
    expect(transientFail.requiresSignIn).toBe(false);
    expect(
      await backend.readFile(`${PENDING_CAPTURES_DIR}/${imageCaptureId}.json`),
    ).not.toBeNull();
    expect(
      await backend.readFileBase64(
        `${PENDING_MEDIA_DIR}/${imageCaptureId}.png`,
      ),
    ).not.toBeNull();

    const unauthFail = await drainPendingImageShares({
      authorizedSpaceId: SPACE_A,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "token-expired",
      backend,
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(unauthFail.requiresSignIn).toBe(true);
    expect(
      await backend.readFile(`${PENDING_CAPTURES_DIR}/${imageCaptureId}.json`),
    ).not.toBeNull();

    const reservedMediaId = "99999999-9999-4999-8999-999999999991";
    const deduplicatedMediaId = "99999999-9999-4999-8999-999999999992";
    const calls: string[] = [];
    let putCredentials: RequestCredentials | undefined;
    const capturePayloads: Record<string, unknown>[] = [];

    const onlineDrain = await drainPendingImageShares({
      authorizedSpaceId: SPACE_A,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "token-valid",
      backend,
      fetchFn: async (input, init) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (url === "https://api.almetia.test/v1/media/uploads") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          expect(body).toEqual({
            mimeType: "image/png",
            byteSize: validPngWithCleanCrc.byteLength,
            origin: "share",
          });
          return new Response(
            JSON.stringify({
              mediaId: reservedMediaId,
              storageKey: `${SPACE_A}/${reservedMediaId}`,
              uploadUrl: "https://storage.almetia.test/upload/1",
              token: "signed-token",
              expiresAt: "2026-12-09T11:00:00.000Z",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://storage.almetia.test/upload/1") {
          putCredentials = init?.credentials;
          return new Response(null, { status: 200 });
        }
        if (url === "https://api.almetia.test/v1/media/finalize") {
          return new Response(
            JSON.stringify({
              media: {
                id: deduplicatedMediaId,
                spaceId: SPACE_A,
                storageKey: `${SPACE_A}/${deduplicatedMediaId}`,
                contentHash: "a".repeat(64),
                mimeType: "image/png",
                byteSize: validPngWithCleanCrc.byteLength,
                width: 2,
                height: 2,
                origin: "share",
                sourceUrl: null,
                status: "ready",
                expiresAt: null,
                createdAt: "2026-12-09T10:05:00.000Z",
                updatedAt: "2026-12-09T10:05:00.000Z",
              },
              deduplicated: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://api.almetia.test/v1/captures/image") {
          capturePayloads.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(
            JSON.stringify({
              captureEventId: "88888888-8888-4888-8888-888888888881",
              documentId: "88888888-8888-4888-8888-888888888882",
              snapshotId: "88888888-8888-4888-8888-888888888883",
              mediaId: deduplicatedMediaId,
              duplicate: false,
              resolvedToInbox: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    expect(onlineDrain.uploadedCount).toBe(1);
    expect(onlineDrain.deferredCount).toBe(0);
    expect(onlineDrain.requiresSignIn).toBe(false);
    expect(putCredentials).toBe("omit");
    expect(calls).toEqual([
      "POST https://api.almetia.test/v1/media/uploads",
      "PUT https://storage.almetia.test/upload/1",
      "POST https://api.almetia.test/v1/media/finalize",
      "POST https://api.almetia.test/v1/captures/image",
    ]);
    expect(capturePayloads).toEqual([
      {
        provider: "ios_share",
        mediaId: deduplicatedMediaId,
        title: "Whiteboard Notes",
        caption: "Key diagram from chapter 3",
        projectId: PROJECT_ACTIVE_1,
        fallbackToInbox: true,
        idempotencyKey: imageCaptureId,
      },
    ]);
    expect(
      await backend.readFile(`${PENDING_CAPTURES_DIR}/${imageCaptureId}.json`),
    ).toBeNull();
    expect(
      await backend.readFileBase64(
        `${PENDING_MEDIA_DIR}/${imageCaptureId}.png`,
      ),
    ).toBeNull();
    expect(await readRecentProjects(SPACE_A, backend)).toEqual([
      PROJECT_ACTIVE_1,
    ]);

    backend.writeBinaryFile(
      `${PENDING_MEDIA_DIR}/orphan.jpg`,
      validPngWithCleanCrc,
    );
    expect(await backend.listFiles(PENDING_MEDIA_DIR)).toEqual(["orphan.jpg"]);
    await wipeAppGroupQueue(backend);
    expect(await backend.listFiles(PENDING_MEDIA_DIR)).toEqual([]);

    const corruptCaptureId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee20";
    backend.writeBinaryFile(
      `${PENDING_MEDIA_DIR}/${corruptCaptureId}.png`,
      new TextEncoder().encode("<svg><script>alert(1)</script></svg>"),
    );
    await writePendingCaptureAtomic(backend, {
      version: 1,
      captureId: corruptCaptureId,
      spaceId: SPACE_A,
      kind: "image",
      mediaFileName: `${corruptCaptureId}.png`,
      mimeType: "image/png",
      byteSize: 36,
      createdAt: "2026-12-09T10:15:00.000Z",
    });
    const quarantinedSvg = await drainPendingImageShares({
      authorizedSpaceId: SPACE_A,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "token-valid",
      backend,
      fetchFn: async () => {
        throw new Error("Should not call network for invalid SVG bytes");
      },
    });
    expect(quarantinedSvg.quarantinedCount).toBe(1);
    expect(
      await backend.readFile(`${QUARANTINE_DIR}/${corruptCaptureId}.json`),
    ).not.toBeNull();
    expect(
      await backend.readFileBase64(
        `${PENDING_MEDIA_DIR}/${corruptCaptureId}.png`,
      ),
    ).toBeNull();
  });

  test("[criterion:CAP-2] [control:finalized-ack-restart] keeps staged media intact and defers cleanup when deleting the pending capture record returns false after server ack", async () => {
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
    const validPng = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...pngChunk("IHDR", [...u32BE(4), ...u32BE(4), 8, 2, 0, 0, 0]),
      ...pngChunk(
        "IDAT",
        [0x78, 0x9c, 0x63, 0x05, 0x00, 0x00, 0x02, 0x00, 0x01],
      ),
      ...pngChunk("IEND", []),
    ]);

    const captureId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee30";
    const mediaId = "99999999-9999-4999-8999-999999999930";
    const baseBackend = createInMemoryAppGroupBackend();
    baseBackend.writeBinaryFile(
      `${PENDING_MEDIA_DIR}/${captureId}.png`,
      validPng,
    );
    await writePendingCaptureAtomic(baseBackend, {
      version: 1,
      captureId,
      spaceId: SPACE_A,
      kind: "image",
      mediaFileName: `${captureId}.png`,
      mimeType: "image/png",
      byteSize: validPng.byteLength,
      createdAt: "2026-12-09T12:00:00.000Z",
    });

    let failJsonDelete = true;
    const flakyBackend = {
      ...baseBackend,
      async deleteFile(relativePath: string) {
        if (
          failJsonDelete &&
          relativePath === `${PENDING_CAPTURES_DIR}/${captureId}.json`
        ) {
          return false;
        }
        return baseBackend.deleteFile(relativePath);
      },
    };

    const effects: string[] = [];
    const okFetch = async (input: string | URL | Request) => {
      effects.push(String(input));
      const url = String(input);
      if (url.endsWith("/v1/media/uploads")) {
        return new Response(
          JSON.stringify({
            mediaId,
            storageKey: `${SPACE_A}/${mediaId}`,
            uploadUrl: "https://storage.almetia.test/put/flaky-1",
            token: "tok",
            expiresAt: "2026-12-09T13:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://storage.almetia.test/put/flaky-1") {
        return new Response(null, { status: 200 });
      }
      if (url.endsWith("/v1/media/finalize")) {
        return new Response(
          JSON.stringify({
            media: {
              id: mediaId,
              spaceId: SPACE_A,
              storageKey: `${SPACE_A}/${mediaId}`,
              contentHash: "d".repeat(64),
              mimeType: "image/png",
              byteSize: validPng.byteLength,
              width: 4,
              height: 4,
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
            captureEventId: "88888888-8888-4888-8888-888888888830",
            documentId: "88888888-8888-4888-8888-888888888831",
            snapshotId: "88888888-8888-4888-8888-888888888832",
            mediaId,
            duplicate: false,
            resolvedToInbox: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const firstDrain = await drainPendingImageShares({
      authorizedSpaceId: SPACE_A,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "token-valid",
      backend: flakyBackend,
      fetchFn: okFetch,
    });
    expect(firstDrain.uploadedCount).toBe(0);
    expect(firstDrain.deferredCount).toBe(1);
    expect(firstDrain.quarantinedCount).toBe(0);
    expect(
      await baseBackend.readFile(`${PENDING_CAPTURES_DIR}/${captureId}.json`),
    ).not.toBeNull();
    expect(
      await baseBackend.readFileBase64(`${PENDING_MEDIA_DIR}/${captureId}.png`),
    ).not.toBeNull();

    failJsonDelete = false;
    const retryDrain = await drainPendingImageShares({
      authorizedSpaceId: SPACE_A,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "token-valid",
      backend: flakyBackend,
      fetchFn: okFetch,
    });
    expect(effects).toEqual([
      "https://api.almetia.test/v1/media/uploads",
      "https://storage.almetia.test/put/flaky-1",
      "https://api.almetia.test/v1/media/finalize",
      "https://api.almetia.test/v1/captures/image",
      "https://api.almetia.test/v1/captures/image",
    ]);
    expect(retryDrain.uploadedCount).toBe(1);
    expect(retryDrain.quarantinedCount).toBe(0);
    expect(
      await baseBackend.readFile(`${PENDING_CAPTURES_DIR}/${captureId}.json`),
    ).toBeNull();
    expect(
      await baseBackend.readFileBase64(`${PENDING_MEDIA_DIR}/${captureId}.png`),
    ).toBeNull();
  });

  test("[criterion:B14-SHARE-1] iOS Share Extension, App Group module, and Reader text view enforce image activation, ImageIO HEIC transcoding, shared text classifier, pending-media wipe, and portrait Reader layout", () => {
    const infoPlist = readFileSync(
      path.resolve(
        import.meta.dir,
        "../../ios-extensions/ShareExtension/Info.plist",
      ),
      "utf8",
    );
    const shareController = readFileSync(
      path.resolve(
        import.meta.dir,
        "../../ios-extensions/ShareExtension/ShareViewController.swift",
      ),
      "utf8",
    );
    const shareView = readFileSync(
      path.resolve(
        import.meta.dir,
        "../../ios-extensions/ShareExtension/ShareExtensionView.swift",
      ),
      "utf8",
    );
    const appGroupModule = readFileSync(
      path.resolve(
        import.meta.dir,
        "../../modules/almetia-app-group/ios/AlmetiaAppGroupModule.swift",
      ),
      "utf8",
    );
    const readerTextView = readFileSync(
      path.resolve(
        import.meta.dir,
        "../../modules/almetia-reader-text/ios/AlmetiaReaderTextView.swift",
      ),
      "utf8",
    );

    const readerModule = readFileSync(
      path.resolve(
        import.meta.dir,
        "../../modules/almetia-reader-text/ios/AlmetiaReaderTextModule.swift",
      ),
      "utf8",
    );
    const readerScreen = readFileSync(
      path.resolve(import.meta.dir, "../../app/document/[id].tsx"),
      "utf8",
    );

    expect(infoPlist).toContain(
      "NSExtensionActivationSupportsImageWithMaxCount",
    );
    expect(shareController).toContain("import ImageIO");
    expect(shareController).toContain("CGImageSourceCreateThumbnailAtIndex");
    expect(shareController).toContain(
      "kCGImageSourceCreateThumbnailWithTransform",
    );
    expect(shareController).toContain("classifySharedText(");
    expect(shareController).not.toContain("UIImage(contentsOfFile:");
    expect(shareView).toContain('static let pendingMediaDir = "pending-media"');
    expect(shareView).toContain("struct PendingImageCaptureRecord: Encodable");
    expect(shareView).toMatch(
      /struct PendingPassageCaptureRecord: Encodable[\s\S]*?let sourceUrl: String\?/,
    );
    expect(appGroupModule).toContain(
      'private static let pendingMediaDir = "pending-media"',
    );
    expect(appGroupModule).toContain('AsyncFunction("readFileBase64")');
    expect(appGroupModule).toContain("Self.pendingMediaDir");
    expect(readerTextView).toContain("textView.attributedText.length > 0");
    expect(readerTextView).toContain("fitImageAttachmentSize(");
    expect(readerTextView).toContain("ReaderScrollRestoreState()");
    expect(readerTextView).toContain("setDocumentKey(");
    expect(readerModule).toContain('Prop("documentKey")');
    expect(readerScreen).toContain("key={readerDocumentKey}");
    expect(readerScreen).toContain("documentKey={readerDocumentKey}");
    expect(readerScreen).toContain("scrollRequest={activeScrollRequest}");
  });

  test("iOS Reader scroll restore state handles shared deduplicated image switches and image-to-text prop reordering on macOS", () => {
    if (process.platform !== "darwin") {
      return;
    }
    const restoreStatePath = path.resolve(
      import.meta.dir,
      "../../modules/almetia-reader-text/ios/ReaderScrollRestoreState.swift",
    );
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "almetia-b14-reader-scroll-"),
    );
    try {
      const harnessPath = path.join(tmpDir, "main.swift");
      const binPath = path.join(tmpDir, "reader-scroll-test");
      fs.writeFileSync(
        harnessPath,
        `
import Foundation

func assertEqual(_ actual: Double?, _ expected: Double?, _ message: String) {
  switch (actual, expected) {
  case (nil, nil):
    return
  case let (a?, e?) where abs(a - e) < 0.001:
    return
  default:
    fputs("FAIL: \\(message) — got \\(String(describing: actual)), expected \\(String(describing: expected))\\n", stderr)
    exit(1)
  }
}

// 1. Fresh image-only mount with initialProgress set before media renders
var s1 = ReaderScrollRestoreState()
_ = s1.setDocumentKey("doc-img-a")
_ = s1.setInitialProgress(0.6)
assertEqual(s1.computePendingTargetY(boundsHeight: 400, attributedLength: 0, contentHeight: 0), nil, "waits for content")
s1.onMediaChanged(switchedEmptyTextDocument: true)
assertEqual(s1.computePendingTargetY(boundsHeight: 400, attributedLength: 1, contentHeight: 1400), 600.0, "restores 0.6 on image-only mount")

// 2. User scrolls in Doc A, then switches to Doc B sharing the exact same deduplicated image and same saved progress
_ = s1.recordUserScroll(contentOffsetY: 950, contentHeight: 1400, boundsHeight: 400, attributedLength: 1)
assertEqual(s1.computePendingTargetY(boundsHeight: 400, attributedLength: 1, contentHeight: 1400), nil, "does not snap back after user scroll")
_ = s1.setInitialProgress(0.6)
_ = s1.setDocumentKey("doc-img-b")
assertEqual(s1.computePendingTargetY(boundsHeight: 400, attributedLength: 1, contentHeight: 1400), 600.0, "restores B saved progress even with identical media and progress")

// 3. Switch from image-only Doc B -> text Doc C when setPlainText runs BEFORE setMedia([]) removes old attachment
_ = s1.recordUserScroll(contentOffsetY: 800, contentHeight: 1400, boundsHeight: 400, attributedLength: 1)
_ = s1.setInitialProgress(0.5)
s1.onPlainTextChanged()
assertEqual(s1.computePendingTargetY(boundsHeight: 400, attributedLength: 500, contentHeight: 3400), 1500.0, "temporary offset with stale attachment")
s1.onMediaChanged(switchedEmptyTextDocument: false)
assertEqual(s1.computePendingTargetY(boundsHeight: 400, attributedLength: 499, contentHeight: 2400), 1000.0, "recomputes exact 0.5 offset once stale attachment is removed")

// 4. After user scrolls in Doc C, late media download resize must NOT snap back
_ = s1.recordUserScroll(contentOffsetY: 1800, contentHeight: 2400, boundsHeight: 400, attributedLength: 499)
s1.onMediaChanged(switchedEmptyTextDocument: false)
assertEqual(s1.computePendingTargetY(boundsHeight: 400, attributedLength: 500, contentHeight: 2800), nil, "late media resize does not snap back after user scroll")

// 5. Close saved progress (0.5000 -> 0.5004) restores exact B value in both prop orders
for progressFirst in [true, false] {
  var s2 = ReaderScrollRestoreState()
  _ = s2.setDocumentKey("doc-close-a")
  _ = s2.setInitialProgress(0.5000)
  _ = s2.computePendingTargetY(boundsHeight: 400, attributedLength: 1, contentHeight: 1400)
  _ = s2.recordUserScroll(contentOffsetY: 900, contentHeight: 1400, boundsHeight: 400, attributedLength: 1)
  if progressFirst {
    _ = s2.setInitialProgress(0.5004)
    _ = s2.setDocumentKey("doc-close-b")
    assertEqual(s2.computePendingTargetY(boundsHeight: 400, attributedLength: 1, contentHeight: 1400), 500.4, "restores exact 0.5004 when progress arrives before key")
  } else {
    _ = s2.setDocumentKey("doc-close-b")
    _ = s2.computePendingTargetY(boundsHeight: 400, attributedLength: 1, contentHeight: 1400)
    _ = s2.setInitialProgress(0.5004)
    assertEqual(s2.computePendingTargetY(boundsHeight: 400, attributedLength: 1, contentHeight: 1400), 500.4, "restores exact 0.5004 when key arrives before progress")
  }
}

print("reader-scroll-restore: 5 scenarios passed")
`,
        "utf8",
      );
      const compile = spawnSync(
        "xcrun",
        ["swiftc", restoreStatePath, harnessPath, "-o", binPath],
        {
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(compile.status).toBe(0);
      const run = spawnSync(binPath, [], {
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("reader-scroll-restore: 5 scenarios passed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:READ-6] [criterion:READ-7] [control:reading-s2-ios-swift] iOS Reader module enforces UIFontMetrics Dynamic Type, configurable margins, reflow UTF-16 anchor lock with zero writes, and exclusive tap routing", () => {
    const readerTextView = readFileSync(
      path.resolve(
        import.meta.dir,
        "../../modules/almetia-reader-text/ios/AlmetiaReaderTextView.swift",
      ),
      "utf8",
    );
    const readerModule = readFileSync(
      path.resolve(
        import.meta.dir,
        "../../modules/almetia-reader-text/ios/AlmetiaReaderTextModule.swift",
      ),
      "utf8",
    );

    expect(readerTextView).toContain("UIFontMetrics(");
    expect(readerTextView).toContain("traitCollectionDidChange");
    expect(readerTextView).toContain("setHorizontalMargin(");
    expect(readerTextView).toContain("setMaxContentWidth(");
    expect(readerTextView).toContain("beginReflow(");
    expect(readerTextView).toContain("finishReflow()");
    expect(readerTextView).toContain("resolveTapAction(");
    expect(readerTextView).toContain("hadActiveSelectionAtTapStart");
    expect(readerTextView).toContain("heightChanged");
    expect(readerTextView).toContain("ensureFullTextLayoutHeight()");
    expect(readerTextView).toContain("allowsNonContiguousLayout = false");
    expect(readerTextView).not.toContain("if !media.isEmpty && bounds.width");
    expect(readerModule).toContain('"onHighlightTap"');
    expect(readerModule).toContain('"onBackgroundTap"');
    expect(readerModule).toContain('Prop("horizontalMargin")');
    expect(readerModule).toContain('Prop("maxContentWidth")');

    if (process.platform !== "darwin") {
      return;
    }
    const restoreStatePath = path.resolve(
      import.meta.dir,
      "../../modules/almetia-reader-text/ios/ReaderScrollRestoreState.swift",
    );
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "almetia-s2-reader-swift-"),
    );
    try {
      const harnessPath = path.join(tmpDir, "main.swift");
      const binPath = path.join(tmpDir, "reader-s2-swift-test");
      fs.writeFileSync(
        harnessPath,
        `
import Foundation

func assertEq<T: Equatable>(_ actual: T, _ expected: T, _ label: String) {
  if actual != expected {
    fputs("FAIL: \\(label) — got \\(actual), expected \\(expected)\\n", stderr)
    exit(1)
  }
}

var state = ReaderScrollRestoreState()
_ = state.setDocumentKey("doc-reflow")
_ = state.setInitialProgress(0.3)
_ = state.computePendingTargetY(boundsHeight: 400, attributedLength: 1000, contentHeight: 2400)
_ = state.recordUserScroll(contentOffsetY: 800, contentHeight: 2400, boundsHeight: 400, attributedLength: 1000)

state.beginReflow(anchorPlainOffset: 420)
assertEq(state.isReflowInProgress, true, "reflow active")
assertEq(state.recordUserScroll(contentOffsetY: 950, contentHeight: 2800, boundsHeight: 400, attributedLength: 1000), nil, "zero progress writes during reflow")
assertEq(state.finishReflow(), 420, "returns locked UTF-16 offset after reflow")
assertEq(state.isReflowInProgress, false, "reflow finished")

var initialState = ReaderScrollRestoreState()
_ = initialState.setDocumentKey("doc-initial")
_ = initialState.setInitialProgress(0.4)
initialState.beginReflow(anchorPlainOffset: 10)
assertEq(initialState.finishReflow(), nil, "keeps initial progress restore before first restore completes")

var jumpedState = ReaderScrollRestoreState()
_ = jumpedState.setDocumentKey("doc-jumped")
_ = jumpedState.setInitialProgress(0.4)
_ = jumpedState.markScrollRequestHandled(requestId: 1, hasContent: true)
jumpedState.beginReflow(anchorPlainOffset: 780)
assertEq(jumpedState.finishReflow(), 780, "preserves TOC or Highlight jump anchor across reflow without reverting to initial progress")

assertEq(
  ReaderScrollRestoreState.resolveTapAction(
    hasActiveSelection: true,
    isDraggingOrDecelerating: false,
    retryMediaId: "m1",
    tappedHighlight: (id: "h1", startOffset: 5, endOffset: 15)
  ),
  .none,
  "active selection suppresses taps"
)
assertEq(
  ReaderScrollRestoreState.resolveTapAction(
    hasActiveSelection: false,
    isDraggingOrDecelerating: true,
    retryMediaId: nil,
    tappedHighlight: nil
  ),
  .none,
  "scrolling suppresses background tap"
)
assertEq(
  ReaderScrollRestoreState.resolveTapAction(
    hasActiveSelection: false,
    isDraggingOrDecelerating: false,
    retryMediaId: "m1",
    tappedHighlight: (id: "h1", startOffset: 5, endOffset: 15)
  ),
  .retryMedia(mediaId: "m1"),
  "media retry takes precedence over highlight and background"
)
assertEq(
  ReaderScrollRestoreState.resolveTapAction(
    hasActiveSelection: false,
    isDraggingOrDecelerating: false,
    retryMediaId: nil,
    tappedHighlight: (id: "h1", startOffset: 5, endOffset: 15)
  ),
  .highlightTap(id: "h1", startOffset: 5, endOffset: 15),
  "highlight tap takes precedence over background"
)
assertEq(
  ReaderScrollRestoreState.resolveTapAction(
    hasActiveSelection: false,
    isDraggingOrDecelerating: false,
    retryMediaId: nil,
    tappedHighlight: nil
  ),
  .backgroundTap,
  "plain tap toggles background chrome"
)

var deferredJump = ReaderScrollRestoreState()
_ = deferredJump.setDocumentKey("doc-deferred-jump")
_ = deferredJump.setInitialProgress(0.2)
assertEq(deferredJump.enqueueScrollRequest(requestId: 7, offset: 320, progress: nil), true, "enqueues pending jump before layout")
assertEq(deferredJump.consumePendingScrollRequest(boundsHeight: 0, attributedLength: 500), nil, "waits for non-zero boundsHeight")
assertEq(deferredJump.consumePendingScrollRequest(boundsHeight: 600, attributedLength: 0), nil, "waits for non-empty content")
assertEq(
  deferredJump.consumePendingScrollRequest(boundsHeight: 600, attributedLength: 500),
  PendingScrollRequest(requestId: 7, offset: 320, progress: nil),
  "consumes pending jump once layout and content are ready"
)
assertEq(deferredJump.consumePendingScrollRequest(boundsHeight: 600, attributedLength: 500), nil, "consumes pending jump only once")
let settledJump = deferredJump.recordProgrammaticJumpSettled(
  contentOffsetY: 770,
  contentHeight: 1600,
  boundsHeight: 600
)
assertEq(settledJump, SettledScrollProgress(progress: 0.77, scrollable: true), "reports settled rendered scroll fraction")

var proseCrossDevice = ReaderScrollRestoreState()
_ = proseCrossDevice.setDocumentKey("doc-d12-swift")
_ = proseCrossDevice.setInitialProgress(0.1479)
assertEq(
  proseCrossDevice.computePendingTargetPlainOffset(
    boundsHeight: 1366,
    attributedLength: 21300,
    plainTextLength: 21300
  ),
  3150,
  "restores exact UTF-16 passage offset across devices"
)
assertEq(
  proseCrossDevice.recordUserScroll(
    contentOffsetY: 3200,
    contentHeight: 9000,
    boundsHeight: 667,
    attributedLength: 21300,
    topVisiblePlainOffset: 4260,
    plainTextLength: 21300
  ),
  0.2,
  "reports canonical UTF-16 passage progress on scrollable prose"
)

var bookPrecision = ReaderScrollRestoreState()
_ = bookPrecision.setDocumentKey("doc-book-581k")
_ = bookPrecision.computePendingTargetY(boundsHeight: 667, attributedLength: 581266, contentHeight: 40000)
let reported277 = bookPrecision.recordUserScroll(
  contentOffsetY: 19000,
  contentHeight: 40000,
  boundsHeight: 667,
  attributedLength: 581266,
  topVisiblePlainOffset: 290310,
  plainTextLength: 581266
)
assertEq(reported277, 0.499444, "preserves 6-decimal precision on 581 KB Documents")
var restoreBook = ReaderScrollRestoreState()
_ = restoreBook.setDocumentKey("doc-book-581k-tablet")
_ = restoreBook.setInitialProgress(reported277)
assertEq(
  restoreBook.computePendingTargetPlainOffset(
    boundsHeight: 1366,
    attributedLength: 581266,
    plainTextLength: 581266
  ),
  290310,
  "restores exact block 277 UTF-16 offset on tablet without rounding drift"
)
let settledSmallDelta = bookPrecision.recordUserScroll(
  contentOffsetY: 19010,
  contentHeight: 40000,
  boundsHeight: 667,
  attributedLength: 581266,
  topVisiblePlainOffset: 290360,
  plainTextLength: 581266,
  forceEmit: true
)
assertEq(settledSmallDelta, 0.49953, "emits exact resting progress when scroll settles within 0.002")

var trailingMedia = ReaderScrollRestoreState()
_ = trailingMedia.setDocumentKey("doc-trailing-media")
_ = trailingMedia.computePendingTargetY(boundsHeight: 800, attributedLength: 60, contentHeight: 3200)
let midTrailing = trailingMedia.recordUserScroll(
  contentOffsetY: 500,
  contentHeight: 3200,
  boundsHeight: 800,
  attributedLength: 60,
  topVisiblePlainOffset: 60,
  plainTextLength: 60
)
assertEq(midTrailing, 0.999998, "reserves 1.0 until trailing media reaches bottom")
let endTrailing = trailingMedia.recordUserScroll(
  contentOffsetY: 2400,
  contentHeight: 3200,
  boundsHeight: 800,
  attributedLength: 60,
  topVisiblePlainOffset: 60,
  plainTextLength: 60
)
assertEq(endTrailing, 1.0, "reports 1.0 once bottom of trailing media is reached")

var shortDoc = ReaderScrollRestoreState()
_ = shortDoc.setDocumentKey("doc-short-bounce")
_ = shortDoc.setInitialProgress(0.3)
_ = shortDoc.computePendingTargetY(boundsHeight: 667, attributedLength: 5, contentHeight: 140)
assertEq(
  shortDoc.recordUserScroll(
    contentOffsetY: 3,
    contentHeight: 140,
    boundsHeight: 667,
    attributedLength: 5,
    topVisiblePlainOffset: 0,
    plainTextLength: 5
  ),
  nil,
  "bounce drag on short non-scrollable Document never reports 100% completion"
)

var reflowState = ReaderScrollRestoreState()
_ = reflowState.setDocumentKey("doc-reflow-state:snap-1")
_ = reflowState.setInitialProgressUnit("scroll")
_ = reflowState.setInitialProgress(0.5)
_ = reflowState.enqueueScrollRequest(requestId: 1, offset: 2352, progress: nil)
let offsetReq = reflowState.consumePendingScrollRequest(boundsHeight: 1366, attributedLength: 2843)!
let initialOffsetSettled = reflowState.recordSettledScrollRequest(
  request: offsetReq,
  contentOffsetY: 3807,
  contentHeight: 5173,
  boundsHeight: 1366,
  topVisiblePlainOffset: 2100,
  plainTextLength: 2843
)
assertEq(initialOffsetSettled.progress, 1.0, "clamped TOC jump settles at 1.0")
assertEq(
  reflowState.resolveReflowAnchorMode(
    currentOffsetY: 3807,
    currentMaxOffsetY: 3807,
    plainTextIsEmpty: false
  ),
  .pinnedOffset(2352),
  "settled offset jump keeps target offset anchor across resize"
)
reflowState.beginReflow(anchorPlainOffset: 2352)
_ = reflowState.finishReflow()
let shrinkReconciled = reflowState.reconcileAfterReflow(
  contentOffsetY: 4280,
  contentHeight: 5173,
  boundsHeight: 380,
  topVisiblePlainOffset: 2352,
  plainTextLength: 2843
)
assertEq(shrinkReconciled.jumpSettled?.requestId, 1, "shrink reconciles active offset jump")
assertEq(
  abs((shrinkReconciled.jumpSettled?.progress ?? -1.0) - 0.827295) < 0.0001,
  true,
  "shrink reports exact chapter UTF-16 progress"
)
assertEq(
  abs((shrinkReconciled.viewportChanged?.progress ?? -1.0) - 0.827295) < 0.0001,
  true,
  "shrink also emits viewport progress update"
)
assertEq(
  reflowState.resolveReflowAnchorMode(
    currentOffsetY: 3807,
    currentMaxOffsetY: 3807,
    plainTextIsEmpty: false
  ),
  .pinnedOffset(2352),
  "system clamp during height growth keeps settled offset jump active"
)
reflowState.clearTransientAnchorsForUserDrag()
_ = reflowState.recordUserScroll(
  contentOffsetY: 4280,
  contentHeight: 5173,
  boundsHeight: 380,
  attributedLength: 2843,
  topVisiblePlainOffset: 2352,
  plainTextLength: 2843,
  forceEmit: true
)
assertEq(
  reflowState.resolveReflowAnchorMode(
    currentOffsetY: 4280,
    currentMaxOffsetY: 4793,
    plainTextIsEmpty: false
  ),
  .live,
  "user drag clears settled offset jump"
)
let postDragReconciled = reflowState.reconcileAfterReflow(
  contentOffsetY: 3807,
  contentHeight: 5173,
  boundsHeight: 1366,
  topVisiblePlainOffset: 2100,
  plainTextLength: 2843,
  restoredPlainOffset: 2352,
  usedMediaAnchor: false
)
assertEq(postDragReconciled.jumpSettled, nil, "resize after user drag does not re-emit old jump")
assertEq(postDragReconciled.viewportChanged?.progress, 1.0, "resize after user drag emits viewport progress 1.0")
assertEq(
  reflowState.resolveReflowAnchorMode(
    currentOffsetY: 3807,
    currentMaxOffsetY: 3807,
    plainTextIsEmpty: false
  ),
  .pinnedOffset(2352),
  "clamped live reflow caches pre-clamp offset for round-trip resize"
)

var shortUnclamped = ReaderScrollRestoreState()
_ = shortUnclamped.setDocumentKey("doc-short-unclamped-41:snap-1")
_ = shortUnclamped.setInitialProgressUnit("utf16")
_ = shortUnclamped.setInitialProgress(0.41)
let target41 = shortUnclamped.computePendingTargetPlainOffset(
  boundsHeight: 380,
  attributedLength: 574,
  plainTextLength: 574
)
assertEq(target41, 235, "computes UTF-16 offset 235 for 41% bookmark")
let initial41 = shortUnclamped.recordInitialProgressSettled(
  contentOffsetY: 160,
  contentHeight: 590,
  boundsHeight: 380,
  topVisiblePlainOffset: 192,
  plainTextLength: 574,
  isBottomTarget: false,
  targetPlainOffset: target41
)
assertEq(initial41.progress, 0.41, "initial unclamped UTF-16 restore preserves 0.41 despite line start 192/574")
_ = shortUnclamped.enqueueScrollRequest(requestId: 1, offset: 0, progress: nil)
let findTopReq = shortUnclamped.consumePendingScrollRequest(boundsHeight: 380, attributedLength: 574)!
_ = shortUnclamped.recordSettledScrollRequest(
  request: findTopReq,
  contentOffsetY: 0,
  contentHeight: 590,
  boundsHeight: 380,
  topVisiblePlainOffset: 0,
  plainTextLength: 574
)
_ = shortUnclamped.enqueueScrollRequest(requestId: 2, offset: 0, progress: 0.41, progressUnit: "utf16")
let return41Req = shortUnclamped.consumePendingScrollRequest(boundsHeight: 380, attributedLength: 574)!
let settledReturn41 = shortUnclamped.recordSettledScrollRequest(
  request: return41Req,
  contentOffsetY: 160,
  contentHeight: 590,
  boundsHeight: 380,
  topVisiblePlainOffset: 192,
  plainTextLength: 574
)
assertEq(settledReturn41.progress, 0.41, "unclamped UTF-16 Return preserves 0.41 instead of 0.334495")
let reflowUnclamped41 = shortUnclamped.reconcileAfterReflow(
  contentOffsetY: 160,
  contentHeight: 590,
  boundsHeight: 400,
  topVisiblePlainOffset: 192,
  plainTextLength: 574
)
assertEq(reflowUnclamped41.viewportChanged, nil, "unclamped resize keeps 0.41 without dropping to 0.334495")
let reflowClamped41 = shortUnclamped.reconcileAfterReflow(
  contentOffsetY: 130,
  contentHeight: 590,
  boundsHeight: 460,
  topVisiblePlainOffset: 192,
  plainTextLength: 574
)
assertEq(reflowClamped41.viewportChanged?.progress, 1.0, "clamped resize still updates progress to 1.0")

print("reader-s2-swift: passed")
`,
        "utf8",
      );
      const compile = spawnSync(
        "xcrun",
        ["swiftc", restoreStatePath, harnessPath, "-o", binPath],
        {
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(compile.status).toBe(0);
      const run = spawnSync(binPath, [], { encoding: "utf8", timeout: 15_000 });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("reader-s2-swift: passed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:READ-7] iOS UIKit AlmetiaReaderTextView lays out full container before deep offset jumps", () => {
    if (process.platform !== "darwin") {
      return;
    }
    const sdkProbe = spawnSync(
      "xcrun",
      ["--sdk", "macosx", "--show-sdk-path"],
      {
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    const sdkPath = sdkProbe.stdout.trim();
    if (sdkProbe.status !== 0 || sdkPath.length === 0) {
      return;
    }
    const iosSupportFrameworks = path.join(
      sdkPath,
      "System/iOSSupport/System/Library/Frameworks",
    );
    if (!fs.existsSync(iosSupportFrameworks)) {
      return;
    }
    const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-ios17.0-macabi`;
    const iosDir = path.resolve(
      import.meta.dir,
      "../../modules/almetia-reader-text/ios",
    );
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "almetia-uikit-jump-"),
    );
    try {
      const stubPath = path.join(tmpDir, "ExpoModulesCore.swift");
      const mainPath = path.join(tmpDir, "main.swift");
      const dylibPath = path.join(tmpDir, "libExpoModulesCore.dylib");
      const binPath = path.join(tmpDir, "uikit-jump-test");
      fs.writeFileSync(
        stubPath,
        `
import UIKit
public class AppContext {}
open class ExpoView: UIView {
  public required init(appContext: AppContext? = nil) {
    super.init(frame: .zero)
  }
  @available(*, unavailable)
  public required init?(coder: NSCoder) { fatalError() }
}
public final class EventDispatcher {
  public var events: [[String: Any]] = []
  public init() {}
  public func callAsFunction(_ payload: [String: Any]) {
    events.append(payload)
  }
}
`,
        "utf8",
      );
      fs.writeFileSync(
        mainPath,
        `
import ExpoModulesCore
import UIKit

@main
struct ProbeMain {
  static func main() {
    let view = AlmetiaReaderTextView(appContext: nil)
    let text = String(repeating: "paragraph 🚀 hello world words. ", count: 1600)
    view.setScrollRequest(["requestId": 1, "offset": 12400])
    view.setPlainText(text)
    view.frame = CGRect(x: 0, y: 0, width: 375, height: 667)
    view.layoutSubviews()
    guard let last = view.onScrollJumpSettled.events.last else {
      fputs("FAIL: missing jump_settled event\\n", stderr)
      exit(1)
    }
    let progress = (last["progress"] as? Double) ?? -1.0
    let scrollable = (last["scrollable"] as? Bool) ?? false
    let expected = 12400.0 / Double((text as NSString).length)
    if !scrollable || abs(progress - expected) > 0.03 {
      fputs("FAIL: settled progress \\(progress) expected \\(expected)\\n", stderr)
      exit(1)
    }

    let paragraphs = (0..<160).map { "Paragraph \\($0) short body text for UIKit reflow stability check." }
    let mediaText = paragraphs.joined(separator: "\\n\\n")
    let nsMediaText = mediaText as NSString
    var starts: [Int] = []
    for i in 0..<paragraphs.count {
      let r = nsMediaText.range(of: "Paragraph \\(i) ")
      starts.append(r.location)
    }
    let pngPath = NSTemporaryDirectory() + "almetia-uikit-media-reflow-96x128.png"
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 96, height: 128))
    let pngData = renderer.image { ctx in
      UIColor.systemBlue.setFill()
      ctx.fill(CGRect(x: 0, y: 0, width: 96, height: 128))
    }.pngData()!
    try! pngData.write(to: URL(fileURLWithPath: pngPath))
    defer { try? FileManager.default.removeItem(atPath: pngPath) }

    let mediaView = AlmetiaReaderTextView(appContext: nil)
    mediaView.frame = CGRect(x: 0, y: 0, width: 375, height: 667)
    let missingMedia: [[String: Any]] = (0..<8).map { i in
      [
        "id": "slot-\\(i)",
        "mediaId": "00000000-0000-4000-8000-00000000000\\(i)",
        "anchorOffset": starts[i],
        "alt": "Image \\(i)",
        "placement": "block",
        "width": 96.0,
        "height": 128.0,
        "state": "missing",
      ]
    }
    mediaView.setDocumentKey("doc-uikit-media-reflow:snap-1")
    mediaView.setPlainText(mediaText)
    mediaView.setMedia(missingMedia)
    mediaView.layoutSubviews()
    mediaView.setScrollRequest(["offset": starts[60], "requestId": 1])
    mediaView.layoutSubviews()
    let mapper = ReaderAttachmentOffsetMapper(
      plainTextLength: nsMediaText.length,
      attachmentPlainOffsets: (0..<8).map { starts[$0] }
    )
    guard let tv = mediaView.subviews.first as? UITextView else {
      fputs("FAIL: missing UITextView subview\\n", stderr)
      exit(1)
    }
    func paraAtTop() -> Int {
      let vy = max(0.0, tv.contentOffset.y - tv.textContainerInset.top)
      let nIdx = tv.layoutManager.characterIndex(
        for: CGPoint(x: 0.0, y: vy),
        in: tv.textContainer,
        fractionOfDistanceBetweenInsertionPoints: nil
      )
      let pOff = mapper.nativeOffsetToPlain(min(nIdx, tv.attributedText.length))
      var found = 0
      for i in 0..<starts.count {
        if starts[i] <= pOff { found = i } else { break }
      }
      return found
    }
    let beforePara = paraAtTop()
    let cachedMedia: [[String: Any]] = (0..<8).map { i in
      [
        "id": "slot-\\(i)",
        "mediaId": "00000000-0000-4000-8000-00000000000\\(i)",
        "anchorOffset": starts[i],
        "alt": "Image \\(i)",
        "placement": "block",
        "localPath": "file://\\(pngPath)",
        "width": 96.0,
        "height": 128.0,
        "state": "cached",
      ]
    }
    mediaView.setMedia(cachedMedia)
    mediaView.layoutSubviews()
    let afterPara = paraAtTop()
    if abs(afterPara - beforePara) > 1 || !mediaView.onScrollProgress.events.isEmpty {
      fputs("FAIL: media reflow drift before=\\(beforePara) after=\\(afterPara) events=\\(mediaView.onScrollProgress.events.count)\\n", stderr)
      exit(1)
    }

    let galleryParas = ["Opening note before the gallery.", "Closing note after the gallery."]
    let galleryText = galleryParas.joined(separator: "\\n\\n")
    let galleryAnchorOffset = (galleryParas[0] as NSString).length
    let galleryView = AlmetiaReaderTextView(appContext: nil)
    galleryView.frame = CGRect(x: 0, y: 0, width: 375, height: 667)
    func makeGalleryMedia(firstCached: Bool) -> [[String: Any]] {
      return (0..<11).map { i in
        let isCached = i > 0 || firstCached
        var entry: [String: Any] = [
          "id": "gslot-\\(i)",
          "mediaId": "66666666-6666-4666-8666-\\(String(format: "%012d", i + 1))",
          "anchorOffset": galleryAnchorOffset,
          "alt": "",
          "placement": "block",
          "width": i == 0 ? 6000.0 : 96.0,
          "height": i == 0 ? 4000.0 : 128.0,
          "state": isCached ? "cached" : "missing",
        ]
        if isCached {
          entry["localPath"] = "file://\\(pngPath)"
        }
        return entry
      }
    }
    galleryView.setDocumentKey("doc-uikit-mixed-media-slot:snap-1")
    galleryView.setPlainText(galleryText)
    galleryView.setMedia(makeGalleryMedia(firstCached: false))
    galleryView.layoutSubviews()
    galleryView.setScrollRequest(["offset": 0, "requestId": 1])
    galleryView.layoutSubviews()
    guard let galleryTv = galleryView.subviews.first as? UITextView else {
      fputs("FAIL: missing gallery UITextView\\n", stderr)
      exit(1)
    }
    func gallerySlot5Rect() -> CGRect {
      galleryTv.layoutManager.ensureLayout(for: galleryTv.textContainer)
      let gr = galleryTv.layoutManager.glyphRange(
        forCharacterRange: NSRange(location: galleryAnchorOffset + 5, length: 1),
        actualCharacterRange: nil
      )
      return galleryTv.layoutManager.boundingRect(forGlyphRange: gr, in: galleryTv.textContainer)
    }
    let beforeSlot5 = gallerySlot5Rect()
    let targetBeforeSlot5Y = beforeSlot5.minY + beforeSlot5.height * 0.5 + galleryTv.textContainerInset.top
    galleryTv.setContentOffset(CGPoint(x: 0, y: targetBeforeSlot5Y), animated: false)
    galleryView.setFontSize(19.0)
    galleryView.layoutSubviews()
    let afterMissingFontSlot5 = gallerySlot5Rect()
    let expectedMissingFontSlot5Y = min(
      max(0.0, galleryTv.contentSize.height - galleryTv.bounds.height),
      afterMissingFontSlot5.minY + afterMissingFontSlot5.height * 0.5 + galleryTv.textContainerInset.top
    )
    if abs(galleryTv.contentOffset.y - expectedMissingFontSlot5Y) > 6.0 || !galleryView.onScrollProgress.events.isEmpty {
      fputs("FAIL: missing placeholder font reflow actual=\\(galleryTv.contentOffset.y) expected=\\(expectedMissingFontSlot5Y)\\n", stderr)
      exit(1)
    }
    galleryView.setFontSize(17.0)
    galleryView.layoutSubviews()
    galleryView.setMedia(makeGalleryMedia(firstCached: true))
    galleryView.layoutSubviews()
    let afterSlot5 = gallerySlot5Rect()
    let expectedSlot5Y = min(
      max(0.0, galleryTv.contentSize.height - galleryTv.bounds.height),
      afterSlot5.minY + afterSlot5.height * 0.5 + galleryTv.textContainerInset.top
    )
    if abs(galleryTv.contentOffset.y - expectedSlot5Y) > 6.0 {
      fputs("FAIL: mixed media slot reflow actual=\\(galleryTv.contentOffset.y) expected=\\(expectedSlot5Y)\\n", stderr)
      exit(1)
    }
    galleryView.setFontSize(19.0)
    galleryView.layoutSubviews()
    let afterFontSlot5 = gallerySlot5Rect()
    let expectedFontSlot5Y = min(
      max(0.0, galleryTv.contentSize.height - galleryTv.bounds.height),
      afterFontSlot5.minY + afterFontSlot5.height * 0.5 + galleryTv.textContainerInset.top
    )
    if abs(galleryTv.contentOffset.y - expectedFontSlot5Y) > 6.0 || !galleryView.onScrollProgress.events.isEmpty {
      fputs("FAIL: mixed media font reflow actual=\\(galleryTv.contentOffset.y) expected=\\(expectedFontSlot5Y) events=\\(galleryView.onScrollProgress.events.count)\\n", stderr)
      exit(1)
    }

    let trailingText = "Opening note before trailing figures."
    let trailingAnchor = (trailingText as NSString).length
    let trailingMedia: [[String: Any]] = (0..<11).map { i in
      [
        "id": "tslot-\\(i)",
        "mediaId": "77777777-7777-4777-8777-\\(String(format: "%012d", i + 1))",
        "anchorOffset": trailingAnchor,
        "alt": "",
        "placement": "block",
        "localPath": "file://\\(pngPath)",
        "width": 96.0,
        "height": 128.0,
        "state": "cached",
      ]
    }
    let trailingReopen = AlmetiaReaderTextView(appContext: nil)
    trailingReopen.frame = CGRect(x: 0, y: 0, width: 375, height: 667)
    trailingReopen.setDocumentKey("doc-uikit-trailing-media:snap-1")
    trailingReopen.setInitialProgressUnit("utf16")
    trailingReopen.setInitialProgress(0.999998)
    trailingReopen.setPlainText(trailingText)
    trailingReopen.setMedia(trailingMedia)
    trailingReopen.layoutSubviews()
    guard let trailingTv = trailingReopen.subviews.first as? UITextView else {
      fputs("FAIL: missing trailing UITextView\\n", stderr)
      exit(1)
    }
    let trailingMaxY = max(0.0, trailingTv.contentSize.height - trailingTv.bounds.height)
    if trailingMaxY <= 200.0 || trailingTv.contentOffset.y > 100.0 {
      fputs("FAIL: trailing media reopen jumped to y=\\(trailingTv.contentOffset.y) maxY=\\(trailingMaxY)\\n", stderr)
      exit(1)
    }

    let resizeParas = (0..<60).map { idx -> String in
      if idx == 49 {
        return "Chapter Ten"
      }
      return String(format: "Paragraph %02d body text with fifty total chars.", idx + 1)
    }
    let resizeText = resizeParas.joined(separator: "\\n\\n")
    let nsResizeText = resizeText as NSString
    let chapterRange = nsResizeText.range(of: "Chapter Ten")
    let chapterOffset = chapterRange.location
    let expectedChapterProgress =
      (Double(chapterOffset) / Double(nsResizeText.length) * 1000000.0).rounded() / 1000000.0

    let shrinkView = AlmetiaReaderTextView(appContext: nil)
    shrinkView.frame = CGRect(x: 0, y: 0, width: 1024, height: 1366)
    shrinkView.setDocumentKey("doc-uikit-resize-shrink:snap-1")
    shrinkView.setInitialProgressUnit("scroll")
    shrinkView.setInitialProgress(0.5)
    shrinkView.setPlainText(resizeText)
    shrinkView.setBlocks([[
      "kind": "heading",
      "level": 1,
      "startOffset": chapterOffset,
      "endOffset": chapterOffset + chapterRange.length,
    ]])
    shrinkView.layoutSubviews()
    shrinkView.onScrollJumpSettled.events.removeAll()
    shrinkView.onViewportProgressChange.events.removeAll()
    shrinkView.setScrollRequest(["requestId": 1, "offset": chapterOffset])
    shrinkView.layoutSubviews()
    guard let shrinkPre = shrinkView.onScrollJumpSettled.events.last else {
      fputs("FAIL: shrink missing initial jump_settled\\n", stderr)
      exit(1)
    }
    if ((shrinkPre["progress"] as? Double) ?? -1.0) != 1.0 {
      fputs("FAIL: shrink pre-resize expected 1.0 got \\(String(describing: shrinkPre["progress"]))\\n", stderr)
      exit(1)
    }
    shrinkView.onScrollJumpSettled.events.removeAll()
    shrinkView.onViewportProgressChange.events.removeAll()
    shrinkView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    shrinkView.layoutSubviews()
    guard let shrinkPostJump = shrinkView.onScrollJumpSettled.events.last else {
      fputs("FAIL: shrink missing reconciled onScrollJumpSettled\\n", stderr)
      exit(1)
    }
    let shrinkPostProgress = (shrinkPostJump["progress"] as? Double) ?? -1.0
    if abs(shrinkPostProgress - expectedChapterProgress) > 0.001 || ((shrinkPostJump["scrollable"] as? Bool) ?? false) != true {
      fputs("FAIL: shrink post-resize progress=\\(shrinkPostProgress) expected=\\(expectedChapterProgress)\\n", stderr)
      exit(1)
    }
    guard let shrinkPostViewport = shrinkView.onViewportProgressChange.events.last else {
      fputs("FAIL: shrink missing onViewportProgressChange\\n", stderr)
      exit(1)
    }
    if abs(((shrinkPostViewport["progress"] as? Double) ?? -1.0) - expectedChapterProgress) > 0.001 {
      fputs("FAIL: shrink viewport progress mismatch\\n", stderr)
      exit(1)
    }
    if !shrinkView.onScrollProgress.events.isEmpty {
      fputs("FAIL: shrink emitted passive onScrollProgress\\n", stderr)
      exit(1)
    }

    let growView = AlmetiaReaderTextView(appContext: nil)
    growView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    growView.setDocumentKey("doc-uikit-resize-grow:snap-1")
    growView.setInitialProgressUnit("scroll")
    growView.setInitialProgress(0.5)
    growView.setPlainText(resizeText)
    growView.setBlocks([[
      "kind": "heading",
      "level": 1,
      "startOffset": chapterOffset,
      "endOffset": chapterOffset + chapterRange.length,
    ]])
    growView.layoutSubviews()
    growView.onScrollJumpSettled.events.removeAll()
    growView.onViewportProgressChange.events.removeAll()
    growView.setScrollRequest(["requestId": 1, "offset": chapterOffset])
    growView.layoutSubviews()
    guard let growPre = growView.onScrollJumpSettled.events.last else {
      fputs("FAIL: grow missing initial jump_settled\\n", stderr)
      exit(1)
    }
    if abs(((growPre["progress"] as? Double) ?? -1.0) - expectedChapterProgress) > 0.001 {
      fputs("FAIL: grow pre-resize progress mismatch\\n", stderr)
      exit(1)
    }
    growView.onScrollJumpSettled.events.removeAll()
    growView.onViewportProgressChange.events.removeAll()
    growView.frame = CGRect(x: 0, y: 0, width: 1024, height: 1366)
    growView.layoutSubviews()
    guard let growPostJump = growView.onScrollJumpSettled.events.last else {
      fputs("FAIL: grow missing reconciled onScrollJumpSettled\\n", stderr)
      exit(1)
    }
    if ((growPostJump["progress"] as? Double) ?? -1.0) != 1.0 || ((growPostJump["scrollable"] as? Bool) ?? false) != true {
      fputs("FAIL: grow post-resize expected 1.0 got \\(String(describing: growPostJump["progress"]))\\n", stderr)
      exit(1)
    }
    if !growView.onScrollProgress.events.isEmpty {
      fputs("FAIL: grow emitted passive onScrollProgress\\n", stderr)
      exit(1)
    }

    let fontView = AlmetiaReaderTextView(appContext: nil)
    fontView.frame = CGRect(x: 0, y: 0, width: 1024, height: 1366)
    fontView.setDocumentKey("doc-uikit-font-grow:snap-1")
    fontView.setInitialProgressUnit("scroll")
    fontView.setInitialProgress(0.5)
    fontView.setPlainText(resizeText)
    fontView.layoutSubviews()
    fontView.setScrollRequest(["requestId": 2, "offset": chapterOffset])
    fontView.layoutSubviews()
    fontView.onScrollJumpSettled.events.removeAll()
    fontView.setFontSize(32.0)
    fontView.layoutSubviews()
    guard let fontPost = fontView.onScrollJumpSettled.events.last else {
      fputs("FAIL: font grow missing reconciled onScrollJumpSettled\\n", stderr)
      exit(1)
    }
    if abs(((fontPost["progress"] as? Double) ?? -1.0) - expectedChapterProgress) > 0.001 {
      fputs("FAIL: font grow progress=\\(String(describing: fontPost["progress"])) expected=\\(expectedChapterProgress)\\n", stderr)
      exit(1)
    }
    if !fontView.onScrollProgress.events.isEmpty {
      fputs("FAIL: font grow emitted passive onScrollProgress\\n", stderr)
      exit(1)
    }

    let completedView = AlmetiaReaderTextView(appContext: nil)
    completedView.frame = CGRect(x: 0, y: 0, width: 1024, height: 1366)
    completedView.setDocumentKey("doc-uikit-completed-resize:snap-1")
    completedView.setInitialProgressUnit("utf16")
    completedView.setInitialProgress(1.0)
    completedView.setPlainText(resizeText)
    completedView.layoutSubviews()
    completedView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    completedView.layoutSubviews()
    guard let completedTv = completedView.subviews.first as? UITextView else {
      fputs("FAIL: missing completed UITextView\\n", stderr)
      exit(1)
    }
    let completedMaxY = max(0.0, completedTv.contentSize.height - completedTv.bounds.height)
    if abs(completedTv.contentOffset.y - completedMaxY) > 2.0 || !completedView.onScrollProgress.events.isEmpty {
      fputs("FAIL: completed resize drifted y=\\(completedTv.contentOffset.y) maxY=\\(completedMaxY)\\n", stderr)
      exit(1)
    }

    let dragResizeView = AlmetiaReaderTextView(appContext: nil)
    dragResizeView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    dragResizeView.setDocumentKey("doc-uikit-drag-resize:snap-1")
    dragResizeView.setInitialProgressUnit("utf16")
    dragResizeView.setInitialProgress(0.95)
    dragResizeView.setPlainText(resizeText)
    dragResizeView.layoutSubviews()
    dragResizeView.setScrollRequest(["requestId": 3, "offset": chapterOffset])
    dragResizeView.layoutSubviews()
    guard let dragTv = dragResizeView.subviews.first as? UITextView else {
      fputs("FAIL: missing drag UITextView\\n", stderr)
      exit(1)
    }
    let chapterY = dragTv.contentOffset.y
    dragResizeView.scrollViewWillBeginDragging(dragTv)
    dragTv.setContentOffset(CGPoint(x: 0.0, y: chapterY), animated: false)
    dragResizeView.scrollViewDidEndDragging(dragTv, willDecelerate: false)
    dragResizeView.onScrollJumpSettled.events.removeAll()
    dragResizeView.onViewportProgressChange.events.removeAll()
    dragResizeView.onScrollProgress.events.removeAll()
    dragResizeView.frame = CGRect(x: 0, y: 0, width: 1024, height: 1366)
    dragResizeView.layoutSubviews()
    if !dragResizeView.onScrollJumpSettled.events.isEmpty {
      fputs("FAIL: resize after drag emitted stale onScrollJumpSettled\\n", stderr)
      exit(1)
    }
    guard let dragGrowViewport = dragResizeView.onViewportProgressChange.events.last else {
      fputs("FAIL: resize after drag missing onViewportProgressChange\\n", stderr)
      exit(1)
    }
    if ((dragGrowViewport["progress"] as? Double) ?? -1.0) != 1.0 || !dragResizeView.onScrollProgress.events.isEmpty {
      fputs("FAIL: resize after drag expected 1.0 with 0 passive writes\\n", stderr)
      exit(1)
    }
    dragResizeView.onViewportProgressChange.events.removeAll()
    dragResizeView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    dragResizeView.layoutSubviews()
    guard let dragShrinkViewport = dragResizeView.onViewportProgressChange.events.last else {
      fputs("FAIL: round-trip shrink missing onViewportProgressChange\\n", stderr)
      exit(1)
    }
    if abs(((dragShrinkViewport["progress"] as? Double) ?? -1.0) - expectedChapterProgress) > 0.002 || !dragResizeView.onScrollProgress.events.isEmpty {
      fputs("FAIL: round-trip shrink expected \\(expectedChapterProgress) got \\(String(describing: dragShrinkViewport["progress"]))\\n", stderr)
      exit(1)
    }

    let shortCompletedParas = (0..<12).map { idx in
      String(format: "Paragraph %02d body text with fifty total chars.", idx + 1)
    }
    let shortCompletedText = shortCompletedParas.joined(separator: "\\n\\n")
    let shortCompletedView = AlmetiaReaderTextView(appContext: nil)
    shortCompletedView.frame = CGRect(x: 0, y: 0, width: 1024, height: 1366)
    shortCompletedView.setDocumentKey("doc-uikit-short-completed:snap-1")
    shortCompletedView.setInitialProgressUnit("utf16")
    shortCompletedView.setInitialProgress(1.0)
    shortCompletedView.setPlainText(shortCompletedText)
    shortCompletedView.layoutSubviews()
    shortCompletedView.onViewportProgressChange.events.removeAll()
    shortCompletedView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    shortCompletedView.layoutSubviews()
    guard let shortCompletedTv = shortCompletedView.subviews.first as? UITextView else {
      fputs("FAIL: missing shortCompleted UITextView\\n", stderr)
      exit(1)
    }
    let shortCompletedMaxY = max(0.0, shortCompletedTv.contentSize.height - shortCompletedTv.bounds.height)
    if shortCompletedMaxY <= 10.0 || abs(shortCompletedTv.contentOffset.y - shortCompletedMaxY) > 2.0 {
      fputs("FAIL: short completed shrink drifted y=\\(shortCompletedTv.contentOffset.y) maxY=\\(shortCompletedMaxY)\\n", stderr)
      exit(1)
    }
    guard let shortViewport = shortCompletedView.onViewportProgressChange.events.last else {
      fputs("FAIL: short completed shrink missing onViewportProgressChange\\n", stderr)
      exit(1)
    }
    if ((shortViewport["progress"] as? Double) ?? -1.0) != 1.0 || ((shortViewport["scrollable"] as? Bool) ?? false) != true || !shortCompletedView.onScrollProgress.events.isEmpty {
      fputs("FAIL: short completed shrink viewport mismatch\\n", stderr)
      exit(1)
    }
    shortCompletedView.frame = CGRect(x: 0, y: 0, width: 1024, height: 1366)
    shortCompletedView.layoutSubviews()
    shortCompletedView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    shortCompletedView.layoutSubviews()
    if abs(shortCompletedTv.contentOffset.y - shortCompletedMaxY) > 2.0 || !shortCompletedView.onScrollProgress.events.isEmpty {
      fputs("FAIL: short completed round-trip drifted y=\\(shortCompletedTv.contentOffset.y) maxY=\\(shortCompletedMaxY)\\n", stderr)
      exit(1)
    }

    let shortUnclampedView = AlmetiaReaderTextView(appContext: nil)
    shortUnclampedView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    shortUnclampedView.setDocumentKey("doc-uikit-short-unclamped-41:snap-1")
    shortUnclampedView.setInitialProgressUnit("utf16")
    shortUnclampedView.setInitialProgress(0.41)
    shortUnclampedView.setPlainText(shortCompletedText)
    shortUnclampedView.layoutSubviews()
    guard let initial41Event = shortUnclampedView.onInitialProgressSettled.events.last else {
      fputs("FAIL: short unclamped missing onInitialProgressSettled\\n", stderr)
      exit(1)
    }
    if abs(((initial41Event["progress"] as? Double) ?? -1.0) - 0.41) > 0.0001 {
      fputs("FAIL: short unclamped initial expected 0.41 got \\(String(describing: initial41Event["progress"]))\\n", stderr)
      exit(1)
    }
    shortUnclampedView.setScrollRequest(["requestId": 1, "offset": 0])
    shortUnclampedView.layoutSubviews()
    shortUnclampedView.onScrollJumpSettled.events.removeAll()
    shortUnclampedView.setScrollRequest(["requestId": 2, "offset": 0, "progress": 0.41, "progressUnit": "utf16"])
    shortUnclampedView.layoutSubviews()
    guard let return41Event = shortUnclampedView.onScrollJumpSettled.events.last else {
      fputs("FAIL: short unclamped Return missing onScrollJumpSettled\\n", stderr)
      exit(1)
    }
    if abs(((return41Event["progress"] as? Double) ?? -1.0) - 0.41) > 0.0001 {
      fputs("FAIL: short unclamped Return expected 0.41 got \\(String(describing: return41Event["progress"]))\\n", stderr)
      exit(1)
    }
    shortUnclampedView.onViewportProgressChange.events.removeAll()
    shortUnclampedView.frame = CGRect(x: 0, y: 0, width: 1024, height: 400)
    shortUnclampedView.layoutSubviews()
    if !shortUnclampedView.onViewportProgressChange.events.isEmpty {
      fputs("FAIL: short unclamped resize unexpectedly changed progress \\(shortUnclampedView.onViewportProgressChange.events)\\n", stderr)
      exit(1)
    }

    let clamped85View = AlmetiaReaderTextView(appContext: nil)
    clamped85View.frame = CGRect(x: 0, y: 0, width: 1024, height: 1366)
    clamped85View.setDocumentKey("doc-uikit-clamped-85:snap-1")
    clamped85View.setInitialProgressUnit("utf16")
    clamped85View.setInitialProgress(0.85)
    clamped85View.setPlainText(resizeText)
    clamped85View.layoutSubviews()
    guard let clamped85Initial = clamped85View.onInitialProgressSettled.events.last else {
      fputs("FAIL: clamped 85 open missing onInitialProgressSettled\\n", stderr)
      exit(1)
    }
    if ((clamped85Initial["progress"] as? Double) ?? -1.0) != 1.0 || ((clamped85Initial["scrollable"] as? Bool) ?? false) != true {
      fputs("FAIL: clamped 85 open expected 1.0 got \\(clamped85Initial)\\n", stderr)
      exit(1)
    }
    clamped85View.setScrollRequest(["requestId": 1, "offset": 0])
    clamped85View.layoutSubviews()
    clamped85View.onScrollJumpSettled.events.removeAll()
    clamped85View.setScrollRequest(["requestId": 2, "offset": 0, "progress": 0.85, "progressUnit": "utf16"])
    clamped85View.layoutSubviews()
    guard let clamped85Return = clamped85View.onScrollJumpSettled.events.last else {
      fputs("FAIL: clamped 85 Return missing onScrollJumpSettled\\n", stderr)
      exit(1)
    }
    if ((clamped85Return["progress"] as? Double) ?? -1.0) != 1.0 || ((clamped85Return["scrollable"] as? Bool) ?? false) != true {
      fputs("FAIL: clamped 85 Return expected 1.0 got \\(clamped85Return)\\n", stderr)
      exit(1)
    }

    let directLegacy41View = AlmetiaReaderTextView(appContext: nil)
    directLegacy41View.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    directLegacy41View.setDocumentKey("doc-uikit-legacy-41-direct:snap-1")
    directLegacy41View.setInitialProgressUnit("scroll")
    directLegacy41View.setInitialProgress(0.41)
    directLegacy41View.setPlainText(shortCompletedText)
    directLegacy41View.layoutSubviews()
    guard let directLegacy41Initial = directLegacy41View.onInitialProgressSettled.events.last else {
      fputs("FAIL: direct legacy 41 missing onInitialProgressSettled\\n", stderr)
      exit(1)
    }
    let directLegacy41Progress = (directLegacy41Initial["progress"] as? Double) ?? -1.0
    if directLegacy41Progress <= 0.1 || directLegacy41Progress >= 0.6 || ((directLegacy41Initial["scrollable"] as? Bool) ?? false) != true {
      fputs("FAIL: direct legacy 41 unexpected settled \\(directLegacy41Initial)\\n", stderr)
      exit(1)
    }

    let deferredLegacy41View = AlmetiaReaderTextView(appContext: nil)
    deferredLegacy41View.frame = CGRect(x: 0, y: 0, width: 1024, height: 1600)
    deferredLegacy41View.setDocumentKey("doc-uikit-legacy-41-deferred:snap-1")
    deferredLegacy41View.setInitialProgressUnit("scroll")
    deferredLegacy41View.setInitialProgress(0.41)
    deferredLegacy41View.setPlainText(shortCompletedText)
    deferredLegacy41View.layoutSubviews()
    guard let deferredOpenEvent = deferredLegacy41View.onInitialProgressSettled.events.last else {
      fputs("FAIL: deferred legacy 41 open missing onInitialProgressSettled\\n", stderr)
      exit(1)
    }
    if ((deferredOpenEvent["scrollable"] as? Bool) ?? true) != false {
      fputs("FAIL: deferred legacy 41 open expected scrollable false got \\(deferredOpenEvent)\\n", stderr)
      exit(1)
    }
    deferredLegacy41View.onInitialProgressSettled.events.removeAll()
    deferredLegacy41View.onViewportProgressChange.events.removeAll()
    deferredLegacy41View.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    deferredLegacy41View.layoutSubviews()
    guard let deferredShrinkEvent = deferredLegacy41View.onInitialProgressSettled.events.last else {
      fputs("FAIL: deferred legacy 41 shrink did not emit onInitialProgressSettled\\n", stderr)
      exit(1)
    }
    let deferredShrinkProgress = (deferredShrinkEvent["progress"] as? Double) ?? -1.0
    if abs(deferredShrinkProgress - directLegacy41Progress) > 0.0001 || ((deferredShrinkEvent["scrollable"] as? Bool) ?? false) != true {
      fputs("FAIL: deferred legacy 41 shrink expected \\(directLegacy41Progress) got \\(deferredShrinkEvent)\\n", stderr)
      exit(1)
    }
    if !deferredLegacy41View.onViewportProgressChange.events.isEmpty {
      fputs("FAIL: deferred legacy 41 shrink emitted unexpected viewport progress \\(deferredLegacy41View.onViewportProgressChange.events)\\n", stderr)
      exit(1)
    }
    deferredLegacy41View.frame = CGRect(x: 0, y: 0, width: 1024, height: 1600)
    deferredLegacy41View.layoutSubviews()
    deferredLegacy41View.onViewportProgressChange.events.removeAll()
    deferredLegacy41View.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    deferredLegacy41View.layoutSubviews()
    guard let roundTripLegacyEvent = deferredLegacy41View.onViewportProgressChange.events.last else {
      fputs("FAIL: deferred legacy 41 round-trip missing onViewportProgressChange\\n", stderr)
      exit(1)
    }
    if abs(((roundTripLegacyEvent["progress"] as? Double) ?? -1.0) - directLegacy41Progress) > 0.0001 || ((roundTripLegacyEvent["scrollable"] as? Bool) ?? false) != true {
      fputs("FAIL: deferred legacy 41 round-trip expected \\(directLegacy41Progress) got \\(roundTripLegacyEvent)\\n", stderr)
      exit(1)
    }

    let deferredRouteLegacyView = AlmetiaReaderTextView(appContext: nil)
    deferredRouteLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 1600)
    deferredRouteLegacyView.setDocumentKey("doc-uikit-legacy-41-route:snap-1")
    deferredRouteLegacyView.setInitialProgressUnit("utf16")
    deferredRouteLegacyView.setInitialProgress(0.0)
    deferredRouteLegacyView.setLegacySavedProgress(0.41)
    deferredRouteLegacyView.setPlainText(shortCompletedText)
    deferredRouteLegacyView.layoutSubviews()
    deferredRouteLegacyView.onInitialProgressSettled.events.removeAll()
    deferredRouteLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    deferredRouteLegacyView.layoutSubviews()
    guard let deferredRouteEvent = deferredRouteLegacyView.onInitialProgressSettled.events.last else {
      fputs("FAIL: deferred route legacy 41 shrink did not emit onInitialProgressSettled\\n", stderr)
      exit(1)
    }
    let deferredRouteProgress = (deferredRouteEvent["progress"] as? Double) ?? -1.0
    if abs(deferredRouteProgress - directLegacy41Progress) > 0.0001 || ((deferredRouteEvent["scrollable"] as? Bool) ?? false) != true {
      fputs("FAIL: deferred route legacy 41 expected \\(directLegacy41Progress) got \\(deferredRouteEvent)\\n", stderr)
      exit(1)
    }

    let mediaLegacyView = AlmetiaReaderTextView(appContext: nil)
    mediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    mediaLegacyView.setDocumentKey("doc-uikit-legacy-media-41:snap-1")
    mediaLegacyView.setInitialProgressUnit("scroll")
    mediaLegacyView.setInitialProgress(0.41)
    mediaLegacyView.setPlainText(shortCompletedText)
    let midAnchorOffset = (shortCompletedParas.prefix(4).joined(separator: "\\n\\n") as NSString).length + 2
    mediaLegacyView.setMedia([[
      "id": "slot-mid-legacy",
      "mediaId": "media-mid-legacy",
      "anchorOffset": midAnchorOffset,
      "alt": "Mid diagram",
      "placement": "block",
      "width": 800.0,
      "height": 640.0,
      "state": "missing"
    ]])
    mediaLegacyView.layoutSubviews()
    guard let mediaLegacyTv = mediaLegacyView.subviews.first as? UITextView else {
      fputs("FAIL: missing mediaLegacy UITextView\\n", stderr)
      exit(1)
    }
    let mediaInitialY = mediaLegacyTv.contentOffset.y
    if mediaInitialY <= 150.0 {
      fputs("FAIL: media legacy 41 did not restore inside media y=\\(mediaInitialY)\\n", stderr)
      exit(1)
    }
    guard
      let initialMediaEvent = mediaLegacyView.onInitialProgressSettled.events.last,
      let initialMediaConverted = initialMediaEvent["progress"] as? Double,
      let initialMediaAnchor = initialMediaEvent["mediaAnchor"] as? [String: Any],
      let initialAnchorSlotId = initialMediaAnchor["slotId"] as? String,
      let initialAnchorFraction = initialMediaAnchor["fraction"] as? Double,
      initialAnchorSlotId == "slot-mid-legacy",
      initialAnchorFraction > 0.1,
      initialAnchorFraction < 0.9
    else {
      fputs("FAIL: media legacy 41 did not emit mediaAnchor on initial settle: \\(String(describing: mediaLegacyView.onInitialProgressSettled.events.last))\\n", stderr)
      exit(1)
    }
    mediaLegacyView.onScrollProgress.events.removeAll()
    mediaLegacyView.setScrollRequest(["requestId": 10, "offset": 0])
    if mediaLegacyTv.contentOffset.y > 20.0 {
      fputs("FAIL: media legacy Find top did not jump to top y=\\(mediaLegacyTv.contentOffset.y)\\n", stderr)
      exit(1)
    }
    mediaLegacyView.setScrollRequest([
      "requestId": 11,
      "progress": initialMediaConverted,
      "progressUnit": "utf16",
      "mediaAnchor": initialMediaAnchor,
    ])
    if abs(mediaLegacyTv.contentOffset.y - mediaInitialY) > 2.5 || !mediaLegacyView.onScrollProgress.events.isEmpty {
      fputs("FAIL: media legacy UTF-16 Return with mediaAnchor drifted from \\(mediaInitialY) to \\(mediaLegacyTv.contentOffset.y)\\n", stderr)
      exit(1)
    }
    mediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 360)
    mediaLegacyView.layoutSubviews()
    let mediaAfterShrinkY = mediaLegacyTv.contentOffset.y
    if abs(mediaAfterShrinkY - mediaInitialY) > 2.5 {
      fputs("FAIL: media legacy 41 20px shrink drifted from \\(mediaInitialY) to \\(mediaAfterShrinkY)\\n", stderr)
      exit(1)
    }
    mediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    mediaLegacyView.layoutSubviews()
    if abs(mediaLegacyTv.contentOffset.y - mediaInitialY) > 2.5 {
      fputs("FAIL: media legacy 41 restore height drifted from \\(mediaInitialY) to \\(mediaLegacyTv.contentOffset.y)\\n", stderr)
      exit(1)
    }
    mediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 2400)
    mediaLegacyView.layoutSubviews()
    mediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    mediaLegacyView.layoutSubviews()
    if abs(mediaLegacyTv.contentOffset.y - mediaInitialY) > 2.5 || !mediaLegacyView.onScrollProgress.events.isEmpty {
      fputs("FAIL: media legacy 41 round-trip drifted from \\(mediaInitialY) to \\(mediaLegacyTv.contentOffset.y)\\n", stderr)
      exit(1)
    }
    mediaLegacyView.setScrollRequest(["requestId": 1, "progress": 0.41, "progressUnit": "scroll"])
    let mediaJumpY = mediaLegacyTv.contentOffset.y
    mediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 360)
    mediaLegacyView.layoutSubviews()
    mediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 2400)
    mediaLegacyView.layoutSubviews()
    mediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    mediaLegacyView.layoutSubviews()
    if abs(mediaLegacyTv.contentOffset.y - mediaJumpY) > 2.5 || !mediaLegacyView.onScrollProgress.events.isEmpty {
      fputs("FAIL: media legacy Return round-trip drifted from \\(mediaJumpY) to \\(mediaLegacyTv.contentOffset.y)\\n", stderr)
      exit(1)
    }

    let deferredMediaLegacyView = AlmetiaReaderTextView(appContext: nil)
    deferredMediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 2400)
    deferredMediaLegacyView.setDocumentKey("doc-uikit-deferred-legacy-media-41:snap-1")
    deferredMediaLegacyView.setInitialProgressUnit("scroll")
    deferredMediaLegacyView.setInitialProgress(0.41)
    deferredMediaLegacyView.setPlainText(shortCompletedText)
    deferredMediaLegacyView.setMedia([[
      "id": "slot-mid-legacy",
      "mediaId": "media-mid-legacy",
      "anchorOffset": midAnchorOffset,
      "alt": "Mid diagram",
      "placement": "block",
      "width": 800.0,
      "height": 640.0,
      "state": "missing"
    ]])
    deferredMediaLegacyView.layoutSubviews()
    deferredMediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    deferredMediaLegacyView.layoutSubviews()
    guard let deferredMediaTv = deferredMediaLegacyView.subviews.first as? UITextView else {
      fputs("FAIL: missing deferredMedia UITextView\\n", stderr)
      exit(1)
    }
    let deferredMediaInitialY = deferredMediaTv.contentOffset.y
    deferredMediaLegacyView.onScrollProgress.events.removeAll()
    deferredMediaLegacyView.frame = CGRect(x: 0, y: 0, width: 1024, height: 360)
    deferredMediaLegacyView.layoutSubviews()
    if abs(deferredMediaTv.contentOffset.y - deferredMediaInitialY) > 2.5 || !deferredMediaLegacyView.onScrollProgress.events.isEmpty {
      fputs("FAIL: deferred media legacy 41 shrink drifted from \\(deferredMediaInitialY) to \\(deferredMediaTv.contentOffset.y)\\n", stderr)
      exit(1)
    }

    let combinedWidthFontView = AlmetiaReaderTextView(appContext: nil)
    combinedWidthFontView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    combinedWidthFontView.setDocumentKey("doc-uikit-width-font-combined:snap-1")
    combinedWidthFontView.setInitialProgressUnit("scroll")
    combinedWidthFontView.setInitialProgress(0.41)
    combinedWidthFontView.setPlainText(shortCompletedText)
    combinedWidthFontView.setMedia([[
      "id": "slot-mid-legacy",
      "mediaId": "media-mid-legacy",
      "anchorOffset": midAnchorOffset,
      "alt": "Mid diagram",
      "placement": "block",
      "width": 800.0,
      "height": 640.0,
      "state": "missing"
    ]])
    combinedWidthFontView.layoutSubviews()
    combinedWidthFontView.onScrollProgress.events.removeAll()
    combinedWidthFontView.frame = CGRect(x: 0, y: 0, width: 680, height: 380)
    combinedWidthFontView.setFontSize(24.0)
    combinedWidthFontView.layoutSubviews()

    let separateWidthFontView = AlmetiaReaderTextView(appContext: nil)
    separateWidthFontView.frame = CGRect(x: 0, y: 0, width: 1024, height: 380)
    separateWidthFontView.setDocumentKey("doc-uikit-width-font-separate:snap-1")
    separateWidthFontView.setInitialProgressUnit("scroll")
    separateWidthFontView.setInitialProgress(0.41)
    separateWidthFontView.setPlainText(shortCompletedText)
    separateWidthFontView.setMedia([[
      "id": "slot-mid-legacy",
      "mediaId": "media-mid-legacy",
      "anchorOffset": midAnchorOffset,
      "alt": "Mid diagram",
      "placement": "block",
      "width": 800.0,
      "height": 640.0,
      "state": "missing"
    ]])
    separateWidthFontView.layoutSubviews()
    separateWidthFontView.onScrollProgress.events.removeAll()
    separateWidthFontView.frame = CGRect(x: 0, y: 0, width: 680, height: 380)
    separateWidthFontView.layoutSubviews()
    separateWidthFontView.setFontSize(24.0)
    separateWidthFontView.layoutSubviews()

    guard
      let combinedTv = combinedWidthFontView.subviews.first as? UITextView,
      let separateTv = separateWidthFontView.subviews.first as? UITextView
    else {
      fputs("FAIL: missing width+font UITextView\\n", stderr)
      exit(1)
    }
    if abs(combinedTv.contentOffset.y - separateTv.contentOffset.y) > 2.5 || !combinedWidthFontView.onScrollProgress.events.isEmpty {
      fputs("FAIL: width+font before layout drifted combined=\\(combinedTv.contentOffset.y) control=\\(separateTv.contentOffset.y)\\n", stderr)
      exit(1)
    }
    print("uikit-deep-jump: passed")
  }
}
`,
        "utf8",
      );
      const compileStub = spawnSync(
        "xcrun",
        [
          "swiftc",
          "-target",
          target,
          "-sdk",
          sdkPath,
          "-F",
          iosSupportFrameworks,
          "-I",
          path.join(sdkPath, "System/iOSSupport/usr/include"),
          "-parse-as-library",
          "-emit-module",
          "-emit-library",
          "-module-name",
          "ExpoModulesCore",
          "-o",
          dylibPath,
          stubPath,
        ],
        { encoding: "utf8", timeout: 45_000 },
      );
      expect(compileStub.status).toBe(0);
      const compileMain = spawnSync(
        "xcrun",
        [
          "swiftc",
          "-target",
          target,
          "-sdk",
          sdkPath,
          "-F",
          iosSupportFrameworks,
          "-I",
          tmpDir,
          "-L",
          tmpDir,
          "-lExpoModulesCore",
          "-Xlinker",
          "-rpath",
          "-Xlinker",
          tmpDir,
          "-parse-as-library",
          "-o",
          binPath,
          mainPath,
          path.join(iosDir, "ReaderAttachmentOffsetMapper.swift"),
          path.join(iosDir, "ReaderScrollRestoreState.swift"),
          path.join(iosDir, "AlmetiaReaderTextView.swift"),
        ],
        { encoding: "utf8", timeout: 45_000 },
      );
      expect(compileMain.status).toBe(0);
      const run = spawnSync(binPath, [], { encoding: "utf8", timeout: 15_000 });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("uikit-deep-jump: passed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("drains queued iOS passages with unparseable punycode sourceUrl by omitting attributedUrl while still quarantining non-http schemes", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_A, "user-1");
    const backend = createInMemoryAppGroupBackend();
    const punycodeCaptureId = "ffffffff-ffff-4fff-8fff-ffffffffff01";
    const validCaptureId = "ffffffff-ffff-4fff-8fff-ffffffffff02";
    const jsCaptureId = "ffffffff-ffff-4fff-8fff-ffffffffff03";

    await backend.writeFileAtomic(
      `${PENDING_CAPTURES_DIR}/${punycodeCaptureId}.json`,
      JSON.stringify({
        version: 1,
        captureId: punycodeCaptureId,
        spaceId: SPACE_A,
        kind: "passage",
        text: "Note referencing https://xn--a.example.com/a in prose.",
        sourceUrl: "https://xn--a.example.com/a",
        createdAt: "2026-12-09T12:00:00.000Z",
      }),
    );
    await backend.writeFileAtomic(
      `${PENDING_CAPTURES_DIR}/${validCaptureId}.json`,
      JSON.stringify({
        version: 1,
        captureId: validCaptureId,
        spaceId: SPACE_A,
        kind: "passage",
        text: "Note referencing https://almetia.com/guide in prose.",
        sourceUrl: "https://almetia.com/guide",
        createdAt: "2026-12-09T12:01:00.000Z",
      }),
    );
    await backend.writeFileAtomic(
      `${PENDING_CAPTURES_DIR}/${jsCaptureId}.json`,
      JSON.stringify({
        version: 1,
        captureId: jsCaptureId,
        spaceId: SPACE_A,
        kind: "passage",
        text: "Suspicious payload",
        sourceUrl: "javascript:alert(1)",
        createdAt: "2026-12-09T12:02:00.000Z",
      }),
    );

    const drained = await drainAppGroupShareQueue({
      store,
      authorizedSpaceId: SPACE_A,
      backend,
    });

    expect(drained.enqueuedCount).toBe(2);
    expect(drained.quarantinedCount).toBe(1);

    const punycodeOp = store.getOutboxItem(punycodeCaptureId);
    expect(punycodeOp?.kind).toBe("highlight.standalone.create");
    expect(JSON.parse(punycodeOp?.payload_json ?? "{}")).toEqual({
      clientOpId: punycodeCaptureId,
      kind: "highlight.standalone.create",
      text: "Note referencing https://xn--a.example.com/a in prose.",
      provenance: "unverified",
    });

    const validOp = store.getOutboxItem(validCaptureId);
    expect(JSON.parse(validOp?.payload_json ?? "{}")).toEqual({
      clientOpId: validCaptureId,
      kind: "highlight.standalone.create",
      text: "Note referencing https://almetia.com/guide in prose.",
      provenance: "unverified",
      attributedUrl: "https://almetia.com/guide",
    });

    expect(store.getOutboxItem(jsCaptureId)).toBeNull();
    expect(
      await backend.readFile(`${QUARANTINE_DIR}/${jsCaptureId}.json`),
    ).not.toBeNull();
    store.close();
  });
});

const sharedFile = {
  path: "content://photos/42",
  fileName: "photo.gif",
  mimeType: "image/gif",
  width: 2,
  height: 2,
};
const imageBytes = Uint8Array.from([
  71, 73, 70, 56, 57, 97, 2, 0, 2, 0, 128, 0, 0, 0, 0, 0, 255, 255, 255, 44, 0,
  0, 0, 0, 2, 0, 2, 0, 0, 2, 2, 132, 81, 0, 59,
]);
const captureId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee44";
test("[criterion:CAP-3] [control:android-byte-limit] accepts 10,485,760 bytes and rejects oversized, empty, corrupt or revoked sources", async () => {
  const bytes = new Uint8Array(10_485_760);
  bytes.set(imageBytes);
  expect(
    (await queue.readShareImage(sharedFile, async () => bytes)).byteLength,
  ).toBe(10_485_760);
  const oversized = new Uint8Array(10_485_761);
  oversized.set(imageBytes);
  for (const invalid of [
    new Uint8Array(0),
    oversized,
    new Uint8Array([1, 2, 3]),
  ]) {
    await expect(
      queue.readShareImage(sharedFile, async () => invalid),
    ).rejects.toThrow(/image/i);
  }
  for (const invalid of [
    { width: 0 },
    { height: -1 },
    { width: NaN },
    { height: Infinity },
    { mimeType: "image/png" },
    { mimeType: "image/heic" },
    { size: 10_485_761 },
    { size: 0 },
  ]) {
    await expect(
      queue.readShareImage(
        { ...sharedFile, ...invalid },
        async () => imageBytes,
      ),
    ).rejects.toThrow(/image/i);
  }
  await expect(
    queue.readShareImage(sharedFile, async () => {
      throw new Error("revoked");
    }),
  ).rejects.toThrow(/share the image again/i);
});

test("[criterion:CAP-2] [control:android-write-order] commits verified bytes before publishing the queue entry and rejects partial writes", async () => {
  const backend = createInMemoryAppGroupBackend();
  const input = {
    backend,
    captureId,
    spaceId: SPACE_A,
    bytes: imageBytes.slice(),
    createdAt: "2026-12-14T10:00:00.000Z",
  };
  await expect(
    queue.stageImageShare({
      ...input,
      backend: {
        ...backend,
        writeBinaryFile(path, bytes) {
          backend.writeBinaryFile(path, bytes.slice(1));
        },
      },
    }),
  ).rejects.toThrow(/staged/i);
  expect(await countPendingAppGroupCaptures(backend)).toBe(0);
  await queue.stageImageShare(input);
  input.bytes.fill(0);
  expect(await countPendingAppGroupCaptures(backend)).toBe(1);
  expect(
    backend.binaryFiles.get(PENDING_MEDIA_DIR + "/" + captureId + ".gif"),
  ).toEqual(imageBytes);
});

test("[criterion:CAP-2] [criterion:CACHE-5] includes the document image share queue in iOS pending counts, sync drain, and sign-out wipe", async () => {
  const appGroupBackend = createInMemoryAppGroupBackend();
  const docImageBackend = createInMemoryAppGroupBackend();
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceId(SPACE_A);

  queue.setDefaultAppGroupBackendForTests(appGroupBackend);
  queue.setDefaultImageShareBackendForTests(docImageBackend);
  try {
    const offlineOutcome = await queue.submitImageShare({
      apiBaseUrl: "https://api.example.test",
      authToken: "token",
      provider: "api",
      spaceId: SPACE_A,
      bytes: imageBytes,
      idempotencyKey: captureId,
      createdAt: "2026-12-14T10:00:00.000Z",
      verifyAuthorizedSpace: () => SPACE_A,
      fetchFn: async () => {
        throw new TypeError("Offline");
      },
    });
    expect(offlineOutcome).toEqual({ status: "queued" });
    expect(await countPendingAppGroupCaptures()).toBe(1);
    expect(await queue.countPendingOutboxAndAppGroup(store)).toBe(1);

    const mediaId = "99999999-9999-4999-8999-999999999901";
    const documentId = "99999999-9999-4999-8999-999999999902";
    const drained = await drainPendingImageShares({
      authorizedSpaceId: SPACE_A,
      apiBaseUrl: "https://api.example.test",
      authToken: "token",
      verifyAuthorizedSpace: () => SPACE_A,
      fetchFn: async (url) => {
        if (url.endsWith("/v1/media/uploads")) {
          return new Response(
            JSON.stringify({
              mediaId,
              storageKey: `${SPACE_A}/${mediaId}`,
              uploadUrl: "https://uploads.example.test/put",
              token: "tok",
              expiresAt: "2026-12-14T11:00:00.000Z",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://uploads.example.test/put") {
          return new Response(null, { status: 200 });
        }
        if (url.endsWith("/v1/media/finalize")) {
          return new Response(
            JSON.stringify({
              media: {
                id: mediaId,
                spaceId: SPACE_A,
                storageKey: `${SPACE_A}/${mediaId}`,
                contentHash: "a".repeat(64),
                mimeType: "image/gif",
                byteSize: imageBytes.byteLength,
                width: 2,
                height: 2,
                origin: "share",
                sourceUrl: null,
                status: "ready",
                expiresAt: null,
                createdAt: "2026-12-14T10:00:00.000Z",
                updatedAt: "2026-12-14T10:00:00.000Z",
              },
              deduplicated: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v1/captures/image")) {
          return new Response(
            JSON.stringify({
              captureEventId: "88888888-8888-4888-8888-888888888840",
              documentId,
              snapshotId: "88888888-8888-4888-8888-888888888842",
              mediaId,
              duplicate: false,
              resolvedToInbox: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    expect(drained.uploadedCount).toBe(1);
    expect(await countPendingAppGroupCaptures()).toBe(0);

    const secondId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee45";
    await queue.stageImageShare({
      backend: docImageBackend,
      captureId: secondId,
      spaceId: SPACE_A,
      bytes: imageBytes,
      createdAt: "2026-12-14T10:05:00.000Z",
    });
    await writePendingCaptureAtomic(appGroupBackend, {
      version: 1,
      captureId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee46",
      spaceId: SPACE_A,
      kind: "url",
      url: "https://almetia.com/post",
      createdAt: "2026-12-14T10:06:00.000Z",
    });
    expect(await countPendingAppGroupCaptures()).toBe(2);
    expect(await wipeAppGroupQueue()).toBe(true);
    expect(await countPendingAppGroupCaptures()).toBe(0);
    expect(appGroupBackend.files.size).toBe(0);
    expect(docImageBackend.files.size).toBe(0);
    expect(docImageBackend.binaryFiles.size).toBe(0);
  } finally {
    queue.setDefaultAppGroupBackendForTests(undefined);
    queue.setDefaultImageShareBackendForTests(undefined);
    store.close();
  }
});

test("[criterion:CACHE-5] [criterion:CAP-2] sign-out cancels stalled serialized image uploads across all request stages without blocking wipe", async () => {
  const mediaId = "99999999-9999-4999-8999-999999999911";
  const documentId = "99999999-9999-4999-8999-999999999912";
  const stages = ["reserve", "put", "finalize", "capture"] as const;

  for (const useBackend of [true, false]) {
    for (const stallStage of stages) {
      const backend = createInMemoryAppGroupBackend();
      queue.setDefaultImageShareBackendForTests(useBackend ? backend : null);
      let releaseStalledFetch: ((resp: Response) => void) | undefined;
      let stalledSignal: AbortSignal | undefined;
      let markStalled: (() => void) | undefined;
      const reachedStall = new Promise<void>((resolve) => {
        markStalled = resolve;
      });
      let activeSpace: string | null = SPACE_A;

      try {
        const submitPromise = queue.submitImageShare({
          apiBaseUrl: "https://api.example.test",
          authToken: "token",
          provider: "api",
          spaceId: SPACE_A,
          bytes: imageBytes,
          idempotencyKey: captureId,
          createdAt: "2026-12-14T10:00:00.000Z",
          verifyAuthorizedSpace: () => activeSpace,
          ...(useBackend ? { backend } : {}),
          fetchFn: async (url, init) => {
            const stage = url.endsWith("/v1/media/uploads")
              ? "reserve"
              : url === "https://uploads.example.test/put"
                ? "put"
                : url.endsWith("/v1/media/finalize")
                  ? "finalize"
                  : "capture";
            if (stage === stallStage) {
              stalledSignal = init?.signal ?? undefined;
              markStalled?.();
              return await new Promise<Response>((resolve) => {
                releaseStalledFetch = resolve;
              });
            }
            if (stage === "reserve") {
              return new Response(
                JSON.stringify({
                  mediaId,
                  storageKey: `${SPACE_A}/${mediaId}`,
                  uploadUrl: "https://uploads.example.test/put",
                  token: "tok",
                  expiresAt: "2026-12-14T11:00:00.000Z",
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            if (stage === "put") {
              return new Response(null, { status: 200 });
            }
            if (stage === "finalize") {
              return new Response(
                JSON.stringify({
                  media: {
                    id: mediaId,
                    spaceId: SPACE_A,
                    storageKey: `${SPACE_A}/${mediaId}`,
                    contentHash: "a".repeat(64),
                    mimeType: "image/gif",
                    byteSize: imageBytes.byteLength,
                    width: 2,
                    height: 2,
                    origin: "share",
                    sourceUrl: null,
                    status: "ready",
                    expiresAt: null,
                    createdAt: "2026-12-14T10:00:00.000Z",
                    updatedAt: "2026-12-14T10:00:00.000Z",
                  },
                  deduplicated: false,
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return new Response(
              JSON.stringify({
                captureEventId: "88888888-8888-4888-8888-888888888840",
                documentId,
                snapshotId: "88888888-8888-4888-8888-888888888842",
                mediaId,
                duplicate: false,
                resolvedToInbox: true,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        });

        await reachedStall;
        activeSpace = null;
        let wiped = false;
        const suspendResult = await Promise.race([
          withMobileSyncSuspended(async () => {
            wiped = true;
            return "wiped" as const;
          }),
          new Promise<"timed_out">((resolve) =>
            setTimeout(() => resolve("timed_out"), 150),
          ),
        ]);

        expect(suspendResult).toBe("wiped");
        expect(wiped).toBe(true);
        expect(stalledSignal?.aborted).toBe(true);
        expect(await submitPromise).toEqual({ status: "aborted" });
        expect(
          [...backend.files.keys()].filter((k) => k.startsWith("receipts/")),
        ).toEqual([]);
      } finally {
        releaseStalledFetch?.(new Response(null, { status: 500 }));
        queue.setDefaultImageShareBackendForTests(undefined);
      }
    }
  }
});

test("[criterion:CAP-2] [criterion:CAP-3] stageImageShare repairs missing or corrupt staged media bytes when resubmitted with the same capture ID", async () => {
  for (const mode of [
    "missing",
    "corrupt_short",
    "corrupt_same_len",
  ] as const) {
    const backend = createInMemoryAppGroupBackend();
    const staged = await queue.stageImageShare({
      backend,
      captureId,
      spaceId: SPACE_A,
      bytes: imageBytes,
      createdAt: "2026-12-14T10:00:00.000Z",
    });
    expect(staged).toEqual({ status: "staged" });

    const manifestPath = `${PENDING_CAPTURES_DIR}/${captureId}.json`;
    const mediaPath = `${PENDING_MEDIA_DIR}/${captureId}.gif`;
    const manifestRaw = await backend.readFile(manifestPath);
    expect(manifestRaw).not.toBeNull();
    const parsedManifest = parseAppGroupCapture(manifestRaw ?? "");
    expect(parsedManifest.ok).toBe(true);
    const finalizedMediaId = "99999999-9999-4999-8999-999999999977";
    if (parsedManifest.ok && parsedManifest.item.kind === "image") {
      await writePendingCaptureAtomic(backend, {
        ...parsedManifest.item,
        mediaId: finalizedMediaId,
      });
    }

    if (mode === "missing") {
      await backend.deleteFile(mediaPath);
    } else if (mode === "corrupt_short") {
      backend.writeBinaryFile(mediaPath, new Uint8Array([0, 1, 2]));
    } else {
      const mutated = new Uint8Array(imageBytes);
      mutated[mutated.length - 1] = (mutated[mutated.length - 1] ?? 0) ^ 0xff;
      backend.writeBinaryFile(mediaPath, mutated);
    }

    const outcome = await queue.submitImageShare({
      apiBaseUrl: "https://api.example.test",
      authToken: "token",
      provider: "api",
      spaceId: SPACE_A,
      bytes: imageBytes,
      idempotencyKey: captureId,
      createdAt: "2026-12-14T10:00:00.000Z",
      backend,
      verifyAuthorizedSpace: () => SPACE_A,
      fetchFn: async () => {
        throw new TypeError("Offline");
      },
    });

    expect(outcome).toEqual({ status: "queued" });
    expect(backend.binaryFiles.get(mediaPath)).toEqual(imageBytes);
    const afterManifest = parseAppGroupCapture(
      (await backend.readFile(manifestPath)) ?? "",
    );
    expect(afterManifest.ok).toBe(true);
    if (afterManifest.ok && afterManifest.item.kind === "image") {
      expect(afterManifest.item.mediaId).toBe(finalizedMediaId);
    }
  }
});

test("[criterion:AG-PATH-1] [control:ios-app-group-path-private-var] resolves non-existent and existing App Group paths identically across /private/var symlinks while blocking traversal and symlinks", () => {
  const moduleSwift = readFileSync(
    path.resolve(
      import.meta.dir,
      "../../modules/almetia-app-group/ios/AlmetiaAppGroupModule.swift",
    ),
    "utf8",
  );
  const pathSwiftPath = path.resolve(
    import.meta.dir,
    "../../modules/almetia-app-group/ios/AlmetiaAppGroupPath.swift",
  );
  const pathSwift = readFileSync(pathSwiftPath, "utf8");

  if (process.platform === "darwin") {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "almetia-app-group-path-"),
    );
    try {
      const harnessPath = path.join(tmpDir, "main.swift");
      const binPath = path.join(tmpDir, "app-group-path-test");
      fs.writeFileSync(
        harnessPath,
        `
import Darwin
import Foundation

func fail(_ message: String) -> Never {
  fputs("FAIL: \\(message)\\n", stderr)
  exit(1)
}

func assertTrue(_ condition: Bool, _ message: String) {
  if !condition {
    fail(message)
  }
}

func assertNil(_ value: URL?, _ message: String) {
  if let actual = value {
    fail("\\(message) — expected nil, got \\(actual.path)")
  }
}

let fm = FileManager.default
let unique = "almetia-ag-path-\\(UUID().uuidString)"
let privateContainerPath = "/private/var/tmp/\\(unique)"
let varContainerPath = "/var/tmp/\\(unique)"
let outsidePath = "/private/var/tmp/\\(unique)-outside"

defer {
  try? fm.removeItem(atPath: privateContainerPath)
  try? fm.removeItem(atPath: outsidePath)
}

do {
  try fm.createDirectory(atPath: privateContainerPath, withIntermediateDirectories: true)
  try fm.createDirectory(atPath: outsidePath, withIntermediateDirectories: true)
  try "secret".write(
    toFile: "\\(outsidePath)/secret.txt",
    atomically: true,
    encoding: .utf8
  )
} catch {
  fail("setup failed: \\(error)")
}

let privateContainerUrl = URL(fileURLWithPath: privateContainerPath, isDirectory: true)
let varContainerUrl = URL(fileURLWithPath: varContainerPath, isDirectory: true)

guard let fromPrivate = AlmetiaAppGroupPath.resolveSafeUrl(
  containerUrl: privateContainerUrl,
  relativePath: "projects-snapshot.json"
) else {
  fail("non-existent projects-snapshot.json under /private/var/tmp returned nil")
}

guard let fromVar = AlmetiaAppGroupPath.resolveSafeUrl(
  containerUrl: varContainerUrl,
  relativePath: "projects-snapshot.json"
) else {
  fail("non-existent projects-snapshot.json under /var/tmp returned nil")
}

assertTrue(
  fromPrivate.path == fromVar.path,
  "canonical paths differ: \\(fromPrivate.path) vs \\(fromVar.path)"
)

let snapshotJson = "{\\"version\\":1,\\"spaceId\\":\\"space-1\\",\\"projects\\":[]}"
assertTrue(
  AlmetiaAppGroupPath.writeAtomic(contents: snapshotJson, to: fromPrivate),
  "writeAtomic failed for projects-snapshot.json"
)

guard let afterWrite = AlmetiaAppGroupPath.resolveSafeUrl(
  containerUrl: privateContainerUrl,
  relativePath: "projects-snapshot.json"
) else {
  fail("existing projects-snapshot.json returned nil")
}

assertTrue(
  afterWrite.path == fromPrivate.path,
  "existing path changed after write: \\(afterWrite.path) vs \\(fromPrivate.path)"
)
assertTrue(
  (try? String(contentsOf: afterWrite, encoding: .utf8)) == snapshotJson,
  "written snapshot contents did not round-trip"
)

guard let nestedCapture = AlmetiaAppGroupPath.resolveSafeUrl(
  containerUrl: privateContainerUrl,
  relativePath: "pending-captures/cap-1.json"
) else {
  fail("non-existent nested capture path returned nil")
}
assertTrue(
  AlmetiaAppGroupPath.writeAtomic(contents: "{\\"ok\\":true}", to: nestedCapture),
  "writeAtomic failed for nested capture"
)
assertTrue(
  AlmetiaAppGroupPath.removeIgnoringMissing(at: nestedCapture),
  "removeIgnoringMissing failed for existing file"
)
assertTrue(
  AlmetiaAppGroupPath.removeIgnoringMissing(at: nestedCapture),
  "removeIgnoringMissing failed for missing file"
)

let invalidPaths = [
  "",
  "   ",
  "/etc/passwd",
  "pending-captures/",
  "pending-captures//a.json",
  "pending-captures\\\\a.json",
  "a\\u{0}b.json",
  ".",
  "..",
  "../outside.json",
  "pending-captures/../outside.json",
  "pending-captures/./a.json",
]
for bad in invalidPaths {
  assertNil(
    AlmetiaAppGroupPath.resolveSafeUrl(containerUrl: privateContainerUrl, relativePath: bad),
    "invalid path was accepted: \\(bad.debugDescription)"
  )
}

do {
  try fm.createSymbolicLink(
    atPath: "\\(privateContainerPath)/escape-dir",
    withDestinationPath: outsidePath
  )
  try fm.createSymbolicLink(
    atPath: "\\(privateContainerPath)/escape-file.txt",
    withDestinationPath: "\\(outsidePath)/secret.txt"
  )
  try fm.createSymbolicLink(
    atPath: "\\(privateContainerPath)/dangling.json",
    withDestinationPath: "\\(outsidePath)/does-not-exist.json"
  )
  try "plain".write(
    toFile: "\\(privateContainerPath)/not-a-dir",
    atomically: true,
    encoding: .utf8
  )
} catch {
  fail("symlink setup failed: \\(error)")
}

assertNil(
  AlmetiaAppGroupPath.resolveSafeUrl(containerUrl: privateContainerUrl, relativePath: "escape-file.txt"),
  "symlink file was accepted"
)
assertNil(
  AlmetiaAppGroupPath.resolveSafeUrl(containerUrl: privateContainerUrl, relativePath: "dangling.json"),
  "dangling symlink was accepted"
)
assertNil(
  AlmetiaAppGroupPath.resolveSafeUrl(containerUrl: privateContainerUrl, relativePath: "escape-dir/secret.txt"),
  "symlink dir existing child was accepted"
)
assertNil(
  AlmetiaAppGroupPath.resolveSafeUrl(containerUrl: privateContainerUrl, relativePath: "escape-dir/new.json"),
  "symlink dir non-existent child was accepted"
)
assertNil(
  AlmetiaAppGroupPath.resolveSafeUrl(containerUrl: privateContainerUrl, relativePath: "not-a-dir/child.json"),
  "file-as-parent path was accepted"
)
assertNil(
  AlmetiaAppGroupPath.resolveSafeUrl(
    containerUrl: URL(fileURLWithPath: "/private/var/tmp/\\(unique)-missing-root", isDirectory: true),
    relativePath: "projects-snapshot.json"
  ),
  "missing container root was accepted"
)

print("app-group-path: all scenarios passed")
`,
        "utf8",
      );

      const compile = spawnSync(
        "xcrun",
        ["swiftc", pathSwiftPath, harnessPath, "-o", binPath],
        {
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(compile.status).toBe(0);
      const run = spawnSync(binPath, [], {
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("app-group-path: all scenarios passed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  expect(moduleSwift).not.toContain("standardizedFileURL");
  expect(pathSwift).not.toContain("standardizedFileURL");
  expect(pathSwift).not.toContain("resolvingSymlinksInPath");
}, 30_000);

test("[criterion:AG-PATH-2] [control:sync-projects-snapshot-write-failure] returns unavailable when App Group writeFileAtomic or deleteFile fails and preserves ordered effect composition", async () => {
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceId(SPACE_A);

  const failedWriteEffects: string[] = [];
  const failingWriteBackend = {
    ...createInMemoryAppGroupBackend(),
    writeFileAtomic: async (file: string) => {
      failedWriteEffects.push(`write:${file}`);
      return false;
    },
    readFile: async (file: string) => {
      failedWriteEffects.push(`read:${file}`);
      return null;
    },
    deleteFile: async (file: string) => {
      failedWriteEffects.push(`delete:${file}`);
      return true;
    },
  };

  const writeResult = await syncProjectsSnapshot({
    store,
    spaceId: SPACE_A,
    backend: failingWriteBackend,
    nowIso: "2026-12-18T10:00:00.000Z",
  });
  expect(writeResult).toEqual({ status: "unavailable" });
  expect(failedWriteEffects).toEqual([`write:${PROJECTS_SNAPSHOT_FILE}`]);

  const failedClearEffects: string[] = [];
  const failingDeleteBackend = {
    ...createInMemoryAppGroupBackend(),
    deleteFile: async (file: string) => {
      failedClearEffects.push(`delete:${file}`);
      return false;
    },
  };
  const clearResult = await syncProjectsSnapshot({
    store,
    spaceId: null,
    backend: failingDeleteBackend,
  });
  expect(clearResult).toEqual({ status: "unavailable" });
  expect(failedClearEffects).toEqual([
    `delete:${PROJECTS_SNAPSHOT_FILE}`,
    `delete:${RECENT_PROJECTS_FILE}`,
  ]);

  type SyncSnapshotRes = Awaited<ReturnType<typeof syncProjectsSnapshot>>;
  const pureOk = async (res: SyncSnapshotRes): Promise<SyncSnapshotRes> => res;
  const bindSnapshot = async (
    first: Promise<SyncSnapshotRes>,
    next: (value: SyncSnapshotRes) => Promise<SyncSnapshotRes>,
  ): Promise<SyncSnapshotRes> => {
    const res = await first;
    return res.status === "unavailable" ? res : next(res);
  };
  const runLogged = async (
    mode: "ok" | "fail",
  ): Promise<{
    readonly result: SyncSnapshotRes;
    readonly effects: readonly string[];
  }> => {
    const effects: string[] = [];
    const base = createInMemoryAppGroupBackend();
    const backend = {
      ...base,
      writeFileAtomic: async (file: string, contents: string) => {
        effects.push(`write:${file}`);
        return mode === "ok" ? base.writeFileAtomic(file, contents) : false;
      },
      readFile: async (file: string) => {
        effects.push(`read:${file}`);
        return base.readFile(file);
      },
      deleteFile: async (file: string) => {
        effects.push(`delete:${file}`);
        return mode === "ok" ? base.deleteFile(file) : false;
      },
    };
    const result = await syncProjectsSnapshot({
      store,
      spaceId: SPACE_A,
      backend,
      nowIso: "2026-12-18T10:00:00.000Z",
    });
    return { result, effects };
  };

  for (const mode of ["ok", "fail"] as const) {
    const direct = await runLogged(mode);
    const leftId = await runLogged(mode);
    const leftBound = await bindSnapshot(pureOk(leftId.result), async (r) => r);
    const rightId = await runLogged(mode);
    const rightBound = await bindSnapshot(
      Promise.resolve(rightId.result),
      pureOk,
    );
    expect(leftBound).toEqual(direct.result);
    expect(rightBound).toEqual(direct.result);
    expect(leftId.effects).toEqual(direct.effects);
    expect(rightId.effects).toEqual(direct.effects);

    const step1 = async (r: SyncSnapshotRes): Promise<SyncSnapshotRes> =>
      r.status === "written" ? { ...r, projectCount: r.projectCount + 1 } : r;
    const step2 = async (r: SyncSnapshotRes): Promise<SyncSnapshotRes> =>
      r.status === "written" ? { ...r, projectCount: r.projectCount * 2 } : r;
    const assocLeft = await bindSnapshot(
      bindSnapshot(Promise.resolve(direct.result), step1),
      step2,
    );
    const assocRight = await bindSnapshot(
      Promise.resolve(direct.result),
      async (r) => bindSnapshot(step1(r), step2),
    );
    expect(assocLeft).toEqual(assocRight);
  }
});
