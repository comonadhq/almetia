import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  captureEvents,
  documents,
  documentSnapshots,
  highlights,
  projectItems,
  projects,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  createChunkedSecureStorage,
  performMobileLocalWipe,
  performMobileSpaceSwitch,
  type SecureStoreBackend,
} from "@almetia/mobile/auth";
import { mapNativeSelection } from "@almetia/mobile/reader-anchors";
import {
  createInMemoryAppGroupBackend,
  drainShareItem,
  PENDING_CAPTURES_DIR,
  PROJECTS_SNAPSHOT_FILE,
  ProjectsSnapshotSchema,
  QUARANTINE_DIR,
  setDefaultAppGroupBackendForTests,
  writePendingCaptureAtomic,
} from "@almetia/mobile/share-queue";
import {
  markMobileSpaceVerified,
  resetMobileSpaceVerificationState,
} from "@almetia/mobile/space-view";
import {
  drainPendingAppGroupShares,
  flushOutbox,
  getMobileSyncEpoch,
  pullMobileDelta,
  queueAnchoredHighlight,
  runActiveMobileSpaceSync,
  syncMobileSpace,
} from "@almetia/mobile/sync";
import {
  HighlightAnchorSchema,
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
} from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { and, eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aa12b120-1111-4111-8111-111111111111";
const USER_B = "bb12b120-2222-4222-8222-222222222222";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const MOBILE_ROOT = resolve(REPO_ROOT, "apps/mobile");

const DocumentDetailSchema = z.object({
  document: z.object({
    id: z.string(),
    spaceId: z.string(),
    readingStatus: z.string(),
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

function createInMemorySecureStorage() {
  const map = new Map<string, string>();
  const backend: SecureStoreBackend = {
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
  return createChunkedSecureStorage(backend);
}

describe("pilot-m3 B12 native iOS Share Extension, App Group drain, Inbox fallback, and full M3 journey", () => {
  let spaceDb: SpaceDb;
  let app: ReturnType<typeof createApiApp>;
  let jwtA = "";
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
        (${USER_A}, 'b12-a@almetia.test'),
        (${USER_B}, 'b12-b@almetia.test')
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
      throw new Error("Expected auto-provisioned spaces for B12 E2E users");
    }
    spaceAId = spaceA.id;
    spaceBId = spaceB.id;

    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const jwkPublic = {
      ...(await exportJWK(publicKey)),
      kid: "pilot-m3-b12-key",
      alg: "ES256",
      use: "sig",
    };

    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/b12-e2e",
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
      email: "b12-a@almetia.test",
    })
      .setProtectedHeader({ alg: "ES256", kid: jwkPublic.kid })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
  });

  afterAll(async () => {
    resetMobileSpaceVerificationState();
    setDefaultAppGroupBackendForTests(undefined);
    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.close();
  });

  test("[criterion:B12-BUILD-1] [control:b12-no-host-launch] configures native SwiftUI ShareExtension with disableIOS, group.com.almetia.shared, signed-out guard, and zero openURL calls", () => {
    const rawAppJson: unknown = JSON.parse(
      readFileSync(resolve(MOBILE_ROOT, "app.json"), "utf8"),
    );
    const appJson = z
      .object({
        expo: z.object({
          plugins: z.array(z.unknown()),
        }),
      })
      .parse(rawAppJson);

    const shareIntentEntry = appJson.expo.plugins.find(
      (entry) => Array.isArray(entry) && entry[0] === "expo-share-intent",
    );
    expect(Array.isArray(shareIntentEntry)).toBe(true);
    if (Array.isArray(shareIntentEntry)) {
      const shareIntentOpts = z
        .object({ disableIOS: z.boolean() })
        .parse(shareIntentEntry[1]);
      expect(shareIntentOpts.disableIOS).toBe(true);
    }

    const hasNativePlugin = appJson.expo.plugins.some(
      (entry) =>
        entry === "./plugins/with-almetia-share-extension.cjs" ||
        (Array.isArray(entry) &&
          entry[0] === "./plugins/with-almetia-share-extension.cjs"),
    );
    expect(hasNativePlugin).toBe(true);

    const extensionDir = resolve(MOBILE_ROOT, "ios-extensions/ShareExtension");
    const swiftController = readFileSync(
      resolve(extensionDir, "ShareViewController.swift"),
      "utf8",
    );
    const swiftView = readFileSync(
      resolve(extensionDir, "ShareExtensionView.swift"),
      "utf8",
    );
    const entitlements = readFileSync(
      resolve(extensionDir, "ShareExtension.entitlements"),
      "utf8",
    );

    expect(
      existsSync(
        resolve(
          MOBILE_ROOT,
          "modules/almetia-app-group/ios/AlmetiaAppGroupModule.swift",
        ),
      ),
    ).toBe(true);
    expect(entitlements).toContain("group.com.almetia.shared");
    expect(swiftController).toContain("completeRequest");
    expect(swiftView).toContain("Sign in to Almetia first");
    expect(swiftView).toContain("Darwin.rename");

    for (const source of [swiftController, swiftView]) {
      expect(source).not.toContain("openURL");
      expect(source).not.toContain("UIApplication.shared");
      expect(source).not.toContain("almetia://");
    }
  });

  test("[criterion:B12-SNAPSHOT-1] [control:b12-projects-snapshot] [control:b12-signout-wipe] writes Space-tagged active projects-snapshot.json on sync pull and wipes snapshot, pending-captures, and quarantine on sign-out and Space switch", async () => {
    const [activeProj, archivedProj, deletedProj] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [active] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `Snapshot Active ${uniq}`,
            descriptionMarkdown: "",
            status: "active",
          })
          .returning({ id: projects.id, name: projects.name });
        const [archived] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `Snapshot Archived ${uniq}`,
            descriptionMarkdown: "",
            status: "archived",
          })
          .returning({ id: projects.id, name: projects.name });
        const [deleted] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `Snapshot Deleted ${uniq}`,
            descriptionMarkdown: "",
            status: "active",
            deletedAt: new Date(),
          })
          .returning({ id: projects.id, name: projects.name });
        return [active, archived, deleted] as const;
      },
    );
    if (
      activeProj === undefined ||
      archivedProj === undefined ||
      deletedProj === undefined
    ) {
      throw new Error("Expected seeded Projects for snapshot test");
    }

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    const appGroup = createInMemoryAppGroupBackend();
    setDefaultAppGroupBackendForTests(appGroup);
    resetMobileSpaceVerificationState();

    try {
      const pullRes = await pullMobileDelta({
        store,
        userId: USER_A,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        fetchFn: apiFetch,
        appGroupBackend: appGroup,
      });
      expect(pullRes.requiresSignIn).toBe(false);

      const rawSnapshot = await appGroup.readFile(PROJECTS_SNAPSHOT_FILE);
      expect(rawSnapshot).not.toBeNull();
      const snapshot = ProjectsSnapshotSchema.parse(
        JSON.parse(rawSnapshot ?? "{}"),
      );
      expect(snapshot.spaceId).toBe(spaceAId);
      expect(snapshot.projects.map((p) => p.id)).toContain(activeProj.id);
      expect(snapshot.projects.map((p) => p.id)).not.toContain(archivedProj.id);
      expect(snapshot.projects.map((p) => p.id)).not.toContain(deletedProj.id);

      await writePendingCaptureAtomic(appGroup, {
        version: 1,
        captureId: crypto.randomUUID(),
        spaceId: spaceAId,
        kind: "url",
        url: `https://example.com/wipe-me-${uniq}`,
        projectId: activeProj.id,
        createdAt: new Date().toISOString(),
      });
      await appGroup.writeFileAtomic(`${QUARANTINE_DIR}/bad.json`, "{bad");

      const storage = createInMemorySecureStorage();
      await performMobileLocalWipe({ store, storage });
      expect(await appGroup.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);
      expect(await appGroup.listFiles(QUARANTINE_DIR)).toEqual([]);

      const repull = await pullMobileDelta({
        store,
        userId: USER_A,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        fetchFn: apiFetch,
        appGroupBackend: appGroup,
      });
      expect(repull.requiresSignIn).toBe(false);
      await writePendingCaptureAtomic(appGroup, {
        version: 1,
        captureId: crypto.randomUUID(),
        spaceId: spaceAId,
        kind: "url",
        url: `https://example.com/switch-wipe-${uniq}`,
        createdAt: new Date().toISOString(),
      });
      await appGroup.writeFileAtomic(
        `${QUARANTINE_DIR}/corrupt-switch.json`,
        "broken",
      );

      const switched = await performMobileSpaceSwitch({
        store,
        storage,
        nextSpaceId: spaceBId,
        force: true,
      });
      expect(switched.status).toBe("switched");
      expect(await appGroup.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();
      expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);
      expect(await appGroup.listFiles(QUARANTINE_DIR)).toEqual([]);
    } finally {
      setDefaultAppGroupBackendForTests(undefined);
      store.close();
    }
  });

  test("[criterion:B12-DRAIN-1] [control:b12-queue-idempotent] serializes concurrent App Group drains via sync.push, attaches active and archived Projects, falls back deleted Projects to Inbox, creates unverified Standalone Highlights, quarantines corrupt and foreign Space files, and handles ENOENT ack idempotently", async () => {
    const [activeProj, archivedProj, deletedProj] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [active] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `Drain Active ${uniq}`,
            descriptionMarkdown: "",
            status: "active",
          })
          .returning({ id: projects.id });
        const [archived] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `Drain Archived ${uniq}`,
            descriptionMarkdown: "",
            status: "archived",
          })
          .returning({ id: projects.id });
        const [deleted] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `Drain Deleted ${uniq}`,
            descriptionMarkdown: "",
            status: "active",
            deletedAt: new Date(),
          })
          .returning({ id: projects.id });
        return [active, archived, deleted] as const;
      },
    );
    if (
      activeProj === undefined ||
      archivedProj === undefined ||
      deletedProj === undefined
    ) {
      throw new Error("Expected seeded Projects for B12 drain test");
    }

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(spaceAId, USER_A);
    resetMobileSpaceVerificationState();
    markMobileSpaceVerified({
      userId: USER_A,
      spaceId: spaceAId,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const appGroup = createInMemoryAppGroupBackend();

    const activeCaptureId = crypto.randomUUID();
    const archivedCaptureId = crypto.randomUUID();
    const deletedCaptureId = crypto.randomUUID();
    const passageCaptureId = crypto.randomUUID();
    const foreignCaptureId = crypto.randomUUID();

    const activeUrl = `https://example.com/b12-active-${uniq}`;
    const archivedUrl = `https://example.com/b12-archived-${uniq}`;
    const deletedUrl = `https://example.com/b12-deleted-${uniq}`;
    const passageText = `Unverified standalone passage ${uniq}`;

    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: activeCaptureId,
      spaceId: spaceAId,
      kind: "url",
      url: activeUrl,
      title: "Active Project Share",
      projectId: activeProj.id,
      createdAt: new Date().toISOString(),
    });
    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: archivedCaptureId,
      spaceId: spaceAId,
      kind: "url",
      url: archivedUrl,
      title: "Archived Project Share",
      projectId: archivedProj.id,
      createdAt: new Date().toISOString(),
    });
    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: deletedCaptureId,
      spaceId: spaceAId,
      kind: "url",
      url: deletedUrl,
      title: "Deleted Project Fallback Share",
      projectId: deletedProj.id,
      createdAt: new Date().toISOString(),
    });
    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: passageCaptureId,
      spaceId: spaceAId,
      kind: "passage",
      text: passageText,
      note: "Captured from iOS Share Sheet",
      sourceTitle: "Paper Book Excerpt",
      createdAt: new Date().toISOString(),
    });
    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: foreignCaptureId,
      spaceId: spaceBId,
      kind: "url",
      url: `https://example.com/b12-foreign-${uniq}`,
      createdAt: new Date().toISOString(),
    });
    await appGroup.writeFileAtomic(
      `${PENDING_CAPTURES_DIR}/poison.json`,
      "{corrupt-json",
    );
    await appGroup.writeFileAtomic(
      `${PENDING_CAPTURES_DIR}/in-flight.json.tmp`,
      '{"partial":true}',
    );

    const [fgSync, bgSync, directDrain] = await Promise.all([
      syncMobileSpace({
        store,
        userId: USER_A,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        appGroupBackend: appGroup,
        fetchFn: apiFetch,
      }),
      runActiveMobileSpaceSync({
        getAccessToken: async () => jwtA,
        getStore: () => store,
        userId: USER_A,
        apiBaseUrl: "http://api.local",
        appGroupBackend: appGroup,
        switchSpace: async () => ({ status: "unchanged" }),
        updateWidget: () => {},
        fetchFn: apiFetch,
      }),
      drainPendingAppGroupShares({
        store,
        authorizedSpaceId: spaceAId,
        sessionUserId: USER_A,
        appGroupBackend: appGroup,
      }),
    ]);

    expect(fgSync.requiresSignIn).toBe(false);
    expect(bgSync.ok).toBe(true);
    expect(directDrain.enqueuedCount).toBe(0);
    expect(store.listOutbox({ status: "failed" })).toEqual([]);
    expect(store.countPendingOutbox()).toBe(0);

    expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([
      "in-flight.json.tmp",
    ]);
    const quarantined = await appGroup.listFiles(QUARANTINE_DIR);
    expect(quarantined).toContain("poison.json");
    expect(quarantined).toContain(`foreign-${foreignCaptureId}.json`);

    const enoentAck = await drainShareItem({
      fileName: `${activeCaptureId}.json`,
      store,
      authorizedSpaceId: spaceAId,
      backend: appGroup,
    });
    expect(enoentAck.status).toBe("already_acked");

    const spaceACaptures = await spaceDb.db
      .select({
        id: captureEvents.id,
        idempotencyKey: captureEvents.idempotencyKey,
        provider: captureEvents.provider,
        destinationProjectId: captureEvents.destinationProjectId,
        resolvedToInbox: captureEvents.resolvedToInbox,
        resultDocumentId: captureEvents.resultDocumentId,
      })
      .from(captureEvents)
      .where(eq(captureEvents.spaceId, spaceAId));

    const activeEvent = spaceACaptures.find(
      (row) => row.idempotencyKey === activeCaptureId,
    );
    expect(activeEvent?.provider).toBe("ios_share");
    expect(activeEvent?.destinationProjectId).toBe(activeProj.id);
    expect(activeEvent?.resolvedToInbox).toBe(false);
    expect(activeEvent?.resultDocumentId).toBeTruthy();

    const archivedEvent = spaceACaptures.find(
      (row) => row.idempotencyKey === archivedCaptureId,
    );
    expect(archivedEvent?.destinationProjectId).toBe(archivedProj.id);
    expect(archivedEvent?.resolvedToInbox).toBe(false);

    const deletedEvent = spaceACaptures.find(
      (row) => row.idempotencyKey === deletedCaptureId,
    );
    expect(deletedEvent?.destinationProjectId).toBeNull();
    expect(deletedEvent?.resolvedToInbox).toBe(true);
    expect(deletedEvent?.resultDocumentId).toBeTruthy();

    const foreignEvent = spaceACaptures.find(
      (row) => row.idempotencyKey === foreignCaptureId,
    );
    expect(foreignEvent).toBeUndefined();

    const [archivedLink] = await spaceDb.db
      .select({ projectId: projectItems.projectId })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.spaceId, spaceAId),
          eq(projectItems.projectId, archivedProj.id),
          eq(projectItems.documentId, archivedEvent?.resultDocumentId ?? ""),
        ),
      )
      .limit(1);
    expect(archivedLink?.projectId).toBe(archivedProj.id);

    const [deletedFallbackDoc] = await spaceDb.db
      .select({ readingStatus: documents.readingStatus })
      .from(documents)
      .where(eq(documents.id, deletedEvent?.resultDocumentId ?? ""))
      .limit(1);
    expect(deletedFallbackDoc?.readingStatus).toBe("inbox");

    const standaloneRows = await spaceDb.db
      .select({
        id: highlights.id,
        documentId: highlights.documentId,
        text: highlights.text,
        note: highlights.note,
        provenance: highlights.provenance,
      })
      .from(highlights)
      .where(
        and(eq(highlights.spaceId, spaceAId), eq(highlights.text, passageText)),
      );
    expect(standaloneRows).toHaveLength(1);
    expect(standaloneRows[0]?.documentId).toBeNull();
    expect(standaloneRows[0]?.provenance).toBe("unverified");
    expect(standaloneRows[0]?.note).toBe("Captured from iOS Share Sheet");

    store.close();
  });

  test("[criterion:B12-M3-1] [control:b12-m3-full-journey] runs the full M3 journey from native Share Extension drain to Capture Event, Document Snapshot, mobile anchored Highlight, and Web Reader exact anchor resolution", async () => {
    const [journeyProject] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) =>
        tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `M3 Full Journey ${uniq}`,
            descriptionMarkdown: "",
            status: "active",
          })
          .returning({ id: projects.id }),
    );
    if (journeyProject === undefined) {
      throw new Error("Expected journey Project");
    }

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(spaceAId, USER_A);
    resetMobileSpaceVerificationState();
    markMobileSpaceVerified({
      userId: USER_A,
      spaceId: spaceAId,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const appGroup = createInMemoryAppGroupBackend();
    const shareCaptureId = crypto.randomUUID();
    const shareUrl = `https://example.com/m3-full-journey-${uniq}`;

    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: shareCaptureId,
      spaceId: spaceAId,
      kind: "url",
      url: shareUrl,
      title: "M3 Full Journey Article",
      projectId: journeyProject.id,
      createdAt: new Date().toISOString(),
    });

    const firstSync = await syncMobileSpace({
      store,
      userId: USER_A,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      appGroupBackend: appGroup,
      fetchFn: apiFetch,
    });
    expect(firstSync.requiresSignIn).toBe(false);
    expect(firstSync.flushedCount).toBe(1);

    const [captureRow] = await spaceDb.db
      .select({
        resultDocumentId: captureEvents.resultDocumentId,
        destinationProjectId: captureEvents.destinationProjectId,
      })
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, spaceAId),
          eq(captureEvents.idempotencyKey, shareCaptureId),
        ),
      )
      .limit(1);
    const documentId = captureRow?.resultDocumentId ?? null;
    expect(documentId).toBeTruthy();
    expect(captureRow?.destinationProjectId).toBe(journeyProject.id);

    const markdown = [
      "# Pilot M3 Journey 🚀",
      "",
      "Every iOS share lands in Capture Events and reconciles cleanly across devices.",
      "",
      "Family quote 👨‍👩‍👧‍👦 proves UTF-16 anchor parity on Web Reader.",
    ].join("\n");

    const snapshotId = crypto.randomUUID();
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx
          .update(documents)
          .set({ fetchStatus: "ready" })
          .where(eq(documents.id, documentId ?? ""));
        await tx.insert(documentSnapshots).values({
          id: snapshotId,
          spaceId: spaceAId,
          documentId: documentId ?? "",
          markdownContent: markdown,
          extractedWith: "defuddle",
          contentHash: `hash-m3-journey-${uniq}`,
        });
      },
    );

    const pullSnap = await pullMobileDelta({
      store,
      userId: USER_A,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      appGroupBackend: appGroup,
      fetchFn: apiFetch,
    });
    expect(pullSnap.requiresSignIn).toBe(false);

    const localSnapshot = store.getLatestSnapshot(documentId ?? "");
    expect(localSnapshot?.id).toBe(snapshotId);

    const projection = projectMarkdownToReaderText(
      localSnapshot?.markdown_content ?? "",
    );
    const phrase = "👨‍👩‍👧‍👦 proves UTF-16 anchor parity on Web Reader";
    const startOffset = projection.plainText.indexOf(phrase);
    expect(startOffset).toBeGreaterThan(0);

    const selectionEvent = {
      snapshotId,
      plainText: projection.plainText,
      startOffset,
      endOffset: startOffset + phrase.length,
      exact: phrase,
    };
    const mapped = mapNativeSelection(selectionEvent);
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) {
      throw new Error(`Unexpected mapping failure: ${mapped.error}`);
    }

    const queuedHighlight = queueAnchoredHighlight(store, {
      documentId: documentId ?? "",
      selection: mapped.value,
      note: "Verified across B12 -> B11 -> B08 -> B10 -> B09",
      color: "yellow",
      sessionUserId: USER_A,
    });
    expect(queuedHighlight.ok).toBe(true);

    const pushHighlight = await flushOutbox({
      store,
      userId: USER_A,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      fetchFn: apiFetch,
    });
    expect(pushHighlight.flushedCount).toBe(1);
    expect(pushHighlight.failedCount).toBe(0);

    const detailResp = await apiFetch(
      `http://api.local/v1/documents/detail?documentId=${documentId ?? ""}`,
      {
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(detailResp.status).toBe(200);
    const detail = DocumentDetailSchema.parse(await detailResp.json());
    expect(detail.snapshot?.id).toBe(snapshotId);
    expect(detail.highlights).toHaveLength(1);
    const serverHighlight = detail.highlights[0];
    expect(serverHighlight?.anchor).not.toBeNull();

    const webProjection = projectMarkdownToReaderText(
      detail.snapshot?.markdownContent ?? "",
    );
    if (
      serverHighlight?.anchor === null ||
      serverHighlight?.anchor === undefined
    ) {
      throw new Error("Expected Highlight anchor from Web Reader detail API");
    }
    const resolved = resolveHighlightAnchor(
      webProjection.plainText,
      serverHighlight.anchor,
    );
    expect(resolved.status).toBe("exact");
    if (resolved.status === "exact") {
      expect(
        webProjection.plainText.slice(resolved.startOffset, resolved.endOffset),
      ).toBe(phrase);
    }

    store.close();
  });
});
