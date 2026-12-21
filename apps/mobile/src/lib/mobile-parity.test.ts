import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLocalSpaceStore,
  flushOutbox,
  type LocalSpaceStore,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  readVerifiedNoteDetail,
  readVerifiedNotesView,
  saveMobileNoteDraft,
} from "./mobile-notes";
import {
  filterAvailableProjectDocuments,
  formatBrainStatusLabel,
  formatDocumentKindLabel,
  formatReadingStatusLabel,
  hydrateMissingMobileHighlight,
  orderMobileHighlightsForTarget,
  queueMobileDocumentTriage,
  queueMobileProjectCreate,
  queueMobileProjectItemsChange,
  queueMobileProjectLearningPause,
  queueMobileProjectUpdate,
  queueMobileStandaloneHighlight,
  queueMobileStandaloneHighlightUpdate,
  readVerifiedMobileHighlightsView,
  readVerifiedMobileInboxView,
  readVerifiedMobileLibraryView,
  readVerifiedMobileProjectDetailView,
  readVerifiedMobileProjectsView,
  readVerifiedMobileTodayView,
  reloadVerifiedMobileProjectDetailView,
} from "./mobile-parity";
import { readVerifiedMobileReviewSession } from "./mobile-review";
import { createMobileSearchController } from "./mobile-search";
import {
  readVerifiedDocumentReaderView,
  readVerifiedOfflineCacheSnapshot,
  resetMobileSpaceVerificationState,
} from "./mobile-space-view";

const USER_ID = "user-b13-parity";
const SPACE_ID = "10000000-0000-4000-8000-000000000001";
const DOC_INBOX_ID = "20000000-0000-4000-8000-000000000001";
const DOC_LATER_ID = "20000000-0000-4000-8000-000000000002";
const DOC_DISCARDED_ID = "20000000-0000-4000-8000-000000000003";
const HL_STANDALONE_ID = "30000000-0000-4000-8000-000000000001";
const PROJECT_ID = "40000000-0000-4000-8000-000000000001";
const NOTE_ID = "50000000-0000-4000-8000-000000000001";
const NOW_ISO = "2026-12-09T12:00:00.000Z";

async function seedParityStore() {
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 10,
    hasMore: false,
    documents: [
      {
        id: DOC_INBOX_ID,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Offline Architecture Essay",
        author: "M. Kleppmann",
        canonicalUrl: "https://example.com/local-first",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
        readingProgress: 0,
        syncSeq: 1,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
      {
        id: DOC_LATER_ID,
        spaceId: SPACE_ID,
        kind: "epub",
        title: "Thinking in Systems",
        author: "Donella Meadows",
        canonicalUrl: null,
        readingStatus: "later",
        brainStatus: "evergreen",
        fetchStatus: "ready",
        readingProgress: 0.45,
        syncSeq: 2,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
      {
        id: DOC_DISCARDED_ID,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Discarded Link",
        author: null,
        canonicalUrl: "https://example.com/old",
        readingStatus: "discarded",
        brainStatus: "none",
        fetchStatus: "ready",
        readingProgress: 0,
        syncSeq: 3,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    snapshots: [],
    highlights: [
      {
        id: HL_STANDALONE_ID,
        spaceId: SPACE_ID,
        documentId: null,
        text: "A system is more than the sum of its parts.",
        note: "Initial note",
        color: "amber",
        locationStart: "0",
        contentHash: "hash-standalone-1",
        provenance: "unverified",
        attributedTo: "Donella Meadows",
        attributedWork: "Thinking in Systems",
        attributedUrl: null,
        attributedLocator: "ch. 1",
        convertedFromDocumentId: null,
        anchor: null,
        syncSeq: 4,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    recallCards: [],
    notes: [
      {
        id: NOTE_ID,
        spaceId: SPACE_ID,
        title: "Feedback Loops",
        slug: "feedback-loops",
        bodyMarkdown: "Balancing loops stabilize stock levels.",
        syncSeq: 5,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Systems Study",
        descriptionMarkdown: "Core reading list on **systems**.",
        status: "active",
        learningPaused: false,
        syncSeq: 6,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    projectItems: [
      {
        id: "60000000-0000-4000-8000-000000000001",
        spaceId: SPACE_ID,
        projectId: PROJECT_ID,
        documentId: DOC_LATER_ID,
        highlightId: null,
        noteId: null,
        syncSeq: 7,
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

describe("B13 mobile parity data controllers [control:b13-mobile-parity]", () => {
  beforeEach(() => {
    resetMobileSpaceVerificationState();
  });

  test("hides raw brain_status=none labels and formats reading/kind labels cleanly [criterion:B13-THEME-1]", () => {
    expect(formatBrainStatusLabel("none")).toBeNull();
    expect(formatBrainStatusLabel("reference")).toBe("Reference");
    expect(formatBrainStatusLabel("evergreen")).toBe("Evergreen");
    expect(formatReadingStatusLabel("inbox")).toBe("Inbox");
    expect(formatReadingStatusLabel("later")).toBe("Later");
    expect(formatDocumentKindLabel("epub")).toBe("EPUB");
    expect(formatDocumentKindLabel("youtube")).toBe("YouTube");
  });

  test("Today, Inbox, and Library respect D14 filters and update immediately via offline triage outbox overlay [criterion:B13-DATA-1]", async () => {
    const store = await seedParityStore();
    const scope = { sessionUserId: USER_ID, getStore: () => store };

    const today = readVerifiedMobileTodayView({ ...scope, nowIso: NOW_ISO });
    expect(today.authorized).toBe(true);
    expect(today.inboxCount).toBe(1);
    expect(today.continueReading.map((d) => d.id)).toEqual([DOC_LATER_ID]);
    expect(today.recentHighlights.length).toBe(1);
    expect(today.activeProjects[0]?.documentCount).toBe(1);

    const defaultLibrary = readVerifiedMobileLibraryView(scope);
    expect(defaultLibrary.items.map((d) => d.id)).toEqual([
      DOC_INBOX_ID,
      DOC_LATER_ID,
    ]);
    expect(
      readVerifiedMobileLibraryView({
        ...scope,
        brainFilter: "unsorted",
      }).items.map((d) => d.id),
    ).toEqual([DOC_INBOX_ID]);
    expect(
      readVerifiedMobileLibraryView({
        ...scope,
        readingFilter: "discarded",
      }).items.map((d) => d.id),
    ).toEqual([DOC_DISCARDED_ID]);

    const triaged = queueMobileDocumentTriage({
      ...scope,
      documentId: DOC_INBOX_ID,
      readingStatus: "later",
      brainStatus: "reference",
      nowIso: NOW_ISO,
    });
    expect(triaged.kind).toBe("ok");

    expect(readVerifiedMobileInboxView(scope).items).toEqual([]);
    expect(
      readVerifiedMobileLibraryView({
        ...scope,
        brainFilter: "reference",
      }).items.map((d) => d.id),
    ).toEqual([DOC_INBOX_ID]);

    store.close();
  });

  test("Projects, Standalone Highlights, and Search reflect queued offline mutations immediately [criterion:B13-DATA-1]", async () => {
    const store = await seedParityStore();
    const scope = { sessionUserId: USER_ID, getStore: () => store };

    expect(
      queueMobileStandaloneHighlight({
        ...scope,
        text: "Offline quote about clarity.",
        note: "Remember **this**.",
        attributedWork: "Notes on Design",
        nowIso: NOW_ISO,
      }).kind,
    ).toBe("ok");

    expect(
      queueMobileStandaloneHighlightUpdate({
        ...scope,
        highlightId: HL_STANDALONE_ID,
        note: "Updated standalone note",
        nowIso: NOW_ISO,
      }).kind,
    ).toBe("ok");

    const highlights = readVerifiedMobileHighlightsView({
      ...scope,
      filter: "standalone",
    });
    expect(highlights.items.length).toBe(2);
    const localDraftHighlight = highlights.items.find(
      (h) => h.id !== HL_STANDALONE_ID,
    );
    const syncedEditedHighlight = highlights.items.find(
      (h) => h.id === HL_STANDALONE_ID,
    );
    expect(localDraftHighlight?.pendingSync).toBe(true);
    expect(localDraftHighlight?.isLocalDraft).toBe(true);
    expect(syncedEditedHighlight?.pendingSync).toBe(true);
    expect(syncedEditedHighlight?.isLocalDraft).toBe(false);
    expect(syncedEditedHighlight?.note).toBe("Updated standalone note");

    expect(
      queueMobileProjectCreate({
        ...scope,
        name: "Local-First Craft",
        descriptionMarkdown: "Notes on offline sync.",
        nowIso: NOW_ISO,
      }).kind,
    ).toBe("ok");
    expect(
      queueMobileProjectUpdate({
        ...scope,
        projectId: PROJECT_ID,
        descriptionMarkdown: "Updated **systems** roadmap.",
        nowIso: NOW_ISO,
      }).kind,
    ).toBe("ok");
    expect(
      queueMobileProjectLearningPause({
        ...scope,
        projectId: PROJECT_ID,
        learningPaused: true,
        nowIso: NOW_ISO,
      }).kind,
    ).toBe("ok");
    expect(
      queueMobileProjectItemsChange({
        ...scope,
        projectId: PROJECT_ID,
        action: "add",
        items: [{ kind: "document", documentId: DOC_INBOX_ID }],
        nowIso: NOW_ISO,
      }).kind,
    ).toBe("ok");

    const projects = readVerifiedMobileProjectsView(scope);
    expect(projects.projects.length).toBe(2);
    const localDraftProject = projects.projects.find(
      (p) => p.id !== PROJECT_ID,
    );
    const syncedEditedProject = projects.projects.find(
      (p) => p.id === PROJECT_ID,
    );
    expect(localDraftProject?.pendingSync).toBe(true);
    expect(localDraftProject?.isLocalDraft).toBe(true);
    expect(syncedEditedProject?.pendingSync).toBe(true);
    expect(syncedEditedProject?.isLocalDraft).toBe(false);
    const detail = readVerifiedMobileProjectDetailView({
      ...scope,
      projectId: PROJECT_ID,
    });
    expect(detail.project?.isLocalDraft).toBe(false);
    expect(detail.project?.pendingSync).toBe(true);
    expect(detail.project?.learningPaused).toBe(true);
    expect(detail.project?.descriptionMarkdown).toBe(
      "Updated **systems** roadmap.",
    );
    expect(detail.documents.map((d) => d.id).sort()).toEqual(
      [DOC_INBOX_ID, DOC_LATER_ID].sort(),
    );

    const controller = createMobileSearchController({
      getStore: scope.getStore,
      apiBaseUrl: "https://api.example",
    });
    async function search(query: string) {
      const result = await controller.search({
        session: { user: { id: USER_ID }, access_token: "offline" },
        offline: true,
        query,
      });
      if (result.ok === false) throw new Error(result.error);
      return result.value;
    }
    const systems = await search("Systems");
    expect(
      systems.hits
        .filter((hit) => hit.kind === "document")
        .map((hit) => hit.id),
    ).toEqual([DOC_LATER_ID]);
    expect(
      systems.hits
        .filter((hit) => hit.kind === "highlight")
        .map((hit) => hit.id),
    ).toEqual([HL_STANDALONE_ID]);
    expect(systems.projects.map((p) => p.id)).toEqual([PROJECT_ID]);

    const draftHighlightSearch = await search("clarity");
    expect(draftHighlightSearch.hits).toHaveLength(1);
    expect(draftHighlightSearch.hits[0]).toMatchObject({
      kind: "highlight",
      isLocalDraft: true,
      pendingSync: true,
    });

    const editedHighlightSearch = await search("Updated standalone note");
    expect(editedHighlightSearch.hits.map((hit) => hit.id)).toEqual([
      HL_STANDALONE_ID,
    ]);
    expect(editedHighlightSearch.hits[0]).toMatchObject({
      kind: "highlight",
      note: "Updated standalone note",
      pendingSync: true,
      isLocalDraft: false,
    });
    expect((await search("Initial note")).hits).toEqual([]);

    const draftProjectSearch = await search("Local-First Craft");
    expect(draftProjectSearch.projects).toHaveLength(1);
    expect(draftProjectSearch.projects[0]?.isLocalDraft).toBe(true);
    expect((await search("roadmap")).projects.map((p) => p.id)).toEqual([
      PROJECT_ID,
    ]);
    expect((await search("Discarded")).hits).toEqual([]);

    const savedNote = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "Offline Synthesis Draft",
      bodyMarkdown: "Unique synthesis note keyword.",
      createdAtIso: NOW_ISO,
    });
    expect(savedNote.kind).toBe("ok");
    const noteSearch = await search("synthesis note keyword");
    expect(noteSearch.hits.map((hit) => hit.title)).toEqual([
      "Offline Synthesis Draft",
    ]);
    expect(noteSearch.hits[0]?.kind).toBe("note");
    if (savedNote.kind === "ok")
      expect(noteSearch.hits[0]?.route).toEqual({
        pathname: "/notes/[id]",
        params: { id: savedNote.routeId },
      });

    const twelveDocs = Array.from({ length: 12 }, (_, idx) => ({
      id: `doc-${idx + 1}`,
      title: `Essay ${idx + 1}`,
      author: idx === 10 ? "Special Author" : "General Author",
      canonical_url: null,
      kind: "web",
      reading_status: "later",
      brain_status: "reference",
      fetch_status: "ready",
      reading_progress: 0,
      reading_progress_unit: "scroll" as const,
      download_state: "downloaded" as const,
      updated_at: NOW_ISO,
      sync_seq: idx + 1,
    }));
    expect(filterAvailableProjectDocuments(twelveDocs, "").length).toBe(12);
    expect(
      filterAvailableProjectDocuments(twelveDocs, "Essay 12").map((d) => d.id),
    ).toEqual(["doc-12"]);
    expect(
      filterAvailableProjectDocuments(twelveDocs, "special author").map(
        (d) => d.id,
      ),
    ).toEqual(["doc-11"]);

    const signedOut = readVerifiedMobileTodayView({
      sessionUserId: null,
      getStore: () => store,
    });
    expect(signedOut.authorized).toBe(false);
    expect(signedOut.inboxCount).toBe(0);

    store.close();
  });

  test("remaps open draft Project routes to the server Project ID after creation syncs and clears aliases on wipe [criterion:B13-DATA-1]", async () => {
    const store = await seedParityStore();
    const scope = { sessionUserId: USER_ID, getStore: () => store };
    const serverProjectId = "40000000-0000-4000-8000-000000000099";

    const created = queueMobileProjectCreate({
      ...scope,
      name: "Offline Research",
      descriptionMarkdown: "Draft description before sync.",
      nowIso: NOW_ISO,
    });
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") {
      throw new Error("Expected project.create to enqueue");
    }
    const draftId = created.clientOpId;

    const beforeSync = reloadVerifiedMobileProjectDetailView({
      ...scope,
      projectId: draftId,
    });
    expect(beforeSync.replacedRoute).toBe(false);
    expect(beforeSync.projectId).toBe(draftId);
    expect(beforeSync.detail.project?.isLocalDraft).toBe(true);
    expect(beforeSync.detail.project?.name).toBe("Offline Research");

    const flush = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "https://api.almetia.com",
      authToken: "token-1",
      nowIso: "2026-12-09T12:05:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            serverTime: "2026-12-09T12:05:00.000Z",
            results: [
              {
                clientOpId: draftId,
                kind: "project.create",
                status: "applied",
                replayed: false,
                entityId: serverProjectId,
                serverRecord: {
                  id: serverProjectId,
                  name: "Offline Research",
                  descriptionMarkdown: "Draft description before sync.",
                  status: "active",
                  learningPaused: false,
                  syncSeq: 12,
                  syncXid: 2,
                  updatedAt: "2026-12-09T12:05:00.000Z",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(flush.flushedCount).toBe(1);
    expect(flush.failedCount).toBe(0);

    const replacedRoutes: string[] = [];
    const afterSync = reloadVerifiedMobileProjectDetailView({
      ...scope,
      projectId: draftId,
      trackedDraftName: "Offline Research",
      onReplaceRoute: (nextId) => replacedRoutes.push(nextId),
    });
    expect(afterSync.replacedRoute).toBe(true);
    expect(afterSync.projectId).toBe(serverProjectId);
    expect(replacedRoutes).toEqual([serverProjectId]);
    expect(afterSync.detail.project?.id).toBe(serverProjectId);
    expect(afterSync.detail.project?.isLocalDraft).toBe(false);
    expect(afterSync.detail.project?.pendingSync).toBe(false);
    expect(afterSync.detail.project?.name).toBe("Offline Research");

    store.applyDelta({
      cursorXid: 2,
      cursorSeq: 15,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: serverProjectId,
          spaceId: SPACE_ID,
          name: "Renamed on Web",
          descriptionMarkdown: "Updated remotely.",
          status: "active",
          learningPaused: false,
          syncSeq: 15,
          syncXid: 2,
          updatedAt: "2026-12-09T12:10:00.000Z",
          deletedAt: null,
        },
      ],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    const afterRename = reloadVerifiedMobileProjectDetailView({
      ...scope,
      projectId: draftId,
      trackedDraftName: "Offline Research",
    });
    expect(afterRename.replacedRoute).toBe(true);
    expect(afterRename.projectId).toBe(serverProjectId);
    expect(afterRename.detail.project?.name).toBe("Renamed on Web");

    const duplicate = queueMobileProjectCreate({
      ...scope,
      name: "Systems Study",
      nowIso: "2026-12-09T12:11:00.000Z",
    });
    expect(duplicate.kind).toBe("ok");
    if (duplicate.kind === "ok") {
      store.markFailed(duplicate.clientOpId, "duplicate_name: already exists");
      const failedReload = reloadVerifiedMobileProjectDetailView({
        ...scope,
        projectId: duplicate.clientOpId,
        trackedDraftName: "Systems Study",
      });
      expect(failedReload.replacedRoute).toBe(false);
      expect(failedReload.detail.project).toBeNull();
    }

    store.wipe();
    expect(store.resolveCreatedProjectId(SPACE_ID, draftId)).toBeNull();

    store.close();
  });

  test("[criterion:SEARCH-6] hydrates an uncached remote Highlight via Space sync and moves it to the top of Highlights", async () => {
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    const localHighlightId = "90000000-0000-4000-8000-000000000001";
    const remoteHighlightId = "90000000-0000-4000-8000-000000000002";
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: localHighlightId,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Older local standalone quote",
          note: null,
          color: "amber",
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Local Book",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          locationStart: "0",
          contentHash: "hash-local-hl-1",
          anchor: null,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-14T12:05:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });

    let syncCalls = 0;
    const loaded = await hydrateMissingMobileHighlight({
      highlightId: remoteHighlightId,
      sessionUserId: USER_ID,
      getStore: () => store,
      syncSpace: async (expectedUserId) => {
        syncCalls += 1;
        expect(expectedUserId).toBe(USER_ID);
        store.applyDelta({
          cursorXid: 1,
          cursorSeq: 2,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: remoteHighlightId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Standalone quote created on desktop",
              note: "Remote annotation",
              color: "amber",
              provenance: "unverified",
              attributedTo: null,
              attributedWork: "Desktop Book",
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              locationStart: "0",
              contentHash: "hash-remote-hl-2",
              anchor: null,
              syncSeq: 2,
              syncXid: 1,
              updatedAt: "2026-12-14T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
          reviewEvents: [],
        });
      },
    });
    expect(syncCalls).toBe(1);
    expect(loaded.kind).toBe("loaded");
    if (loaded.kind === "loaded") {
      expect(loaded.synced).toBe(true);
      expect(loaded.highlight.id).toBe(remoteHighlightId);
      const ordered = orderMobileHighlightsForTarget(
        loaded.view.items,
        remoteHighlightId,
      );
      expect(ordered.map((item) => item.id)).toEqual([
        remoteHighlightId,
        localHighlightId,
      ]);
    }

    const cachedAgain = await hydrateMissingMobileHighlight({
      highlightId: remoteHighlightId,
      sessionUserId: USER_ID,
      getStore: () => store,
      syncSpace: async () => {
        syncCalls += 1;
      },
    });
    expect(syncCalls).toBe(1);
    expect(cachedAgain.kind).toBe("loaded");
    if (cachedAgain.kind === "loaded") {
      expect(cachedAgain.synced).toBe(false);
    }

    const offlineMissing = await hydrateMissingMobileHighlight({
      highlightId: "90000000-0000-4000-8000-000000000099",
      sessionUserId: USER_ID,
      getStore: () => store,
      syncSpace: async () => {
        throw new Error("Offline");
      },
    });
    expect(offlineMissing.kind).toBe("not_found");

    let current = true;
    const cancelled = await hydrateMissingMobileHighlight({
      highlightId: "90000000-0000-4000-8000-000000000098",
      sessionUserId: USER_ID,
      getStore: () => store,
      syncSpace: async () => {
        current = false;
      },
      isCurrentNavigation: () => current,
    });
    expect(cancelled.kind).toBe("cancelled");

    const screenSource = readFileSync(
      join(import.meta.dir, "../../app/highlights.tsx"),
      "utf8",
    );
    expect(screenSource).toContain("useLocalSearchParams");
    expect(screenSource).toContain("hydrateMissingMobileHighlight");
    expect(screenSource).toContain("orderMobileHighlightsForTarget");
    store.close();
  });

  test("[criterion:SEARCH-6] keeps Highlight hydration loading state across filter and query switches until sync finishes", () => {
    const script = `
import { mock } from "bun:test";
import React from "react";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";

const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user-hl-filter-probe";
const REMOTE_HL_ID = "90000000-0000-4000-8000-000000000077";

const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);

let finishSync = null;
let syncCalls = 0;
const authVal = { session: { user: { id: USER_ID } }, userEmail: null };
const themeVal = {
  tokens: {
    colors: {
      background: "#fff", surface: "#fff", surfaceRaised: "#eee",
      border: "#ccc", text: "#000", textMuted: "#666", textFaint: "#999",
      accent: "#00f", onAccent: "#fff",
    },
    radii: { small: 4, medium: 8 },
  },
};

mock.module("expo-router", () => ({
  Link: ({ children }) => children,
  useFocusEffect: () => {},
  useLocalSearchParams: () => ({ highlightId: REMOTE_HL_ID }),
  useRouter: () => ({ push: () => {}, back: () => {}, replace: () => {} }),
}));
mock.module("@/lib/auth/auth-context", () => ({ useMobileAuth: () => authVal }));
mock.module("@/lib/auth/supabase",()=>({DEFAULT_MOBILE_API_URL:"https://api.almetia.test"}));
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store, getOpenMobileSpaceStore: () => store }));
mock.module("@/theme/theme-context", () => ({ useMobileTheme: () => themeVal }));
mock.module("@/components/markdown/MobileMarkdownContent", () => ({ MobileMarkdownContent: () => null }));
mock.module("@/components/markdown/MobileMarkdownEditor", () => ({ MobileMarkdownEditor: () => null }));

const { notifyMobileSpaceViewChange } = await import("./src/lib/mobile-space-view");

mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => {
    syncCalls += 1;
    await new Promise((r) => { finishSync = r; });
    store.applyDelta({
      cursorXid: 1, cursorSeq: 1, hasMore: false,
      documents: [], snapshots: [], recallCards: [], notes: [],
      projects: [], projectItems: [], captureEvents: [],
      learningEnrolments: [], reviewEvents: [],
      highlights: [{
        id: REMOTE_HL_ID, spaceId: SPACE_ID, documentId: null,
        text: "Remote synced quote", note: null, color: "amber",
        provenance: "unverified", attributedTo: null, attributedWork: "Book",
        attributedUrl: null, attributedLocator: null, convertedFromDocumentId: null,
        locationStart: "0", contentHash: "hash-remote-hl-77", anchor: null,
        syncSeq: 1, syncXid: 1, updatedAt: "2026-12-14T12:00:00.000Z", deletedAt: null,
      }],
    });
    notifyMobileSpaceViewChange();
  },
}));

const { act, fireEvent, render, screen } = await import("./src/test/native");
const { default: MobileHighlightsScreen } = await import("./app/highlights");

render(React.createElement(MobileHighlightsScreen));
await act(async () => { await Promise.resolve(); await Promise.resolve(); });

await act(async () => {
  fireEvent.click(screen.getByText("Documents"));
});
const onDocumentsFilter = {
  loading: screen.queryByText("Loading Highlight...") !== null,
  retry: screen.queryByText("Retry sync") !== null,
  syncCalls,
};
await act(async () => {
  fireEvent.click(screen.getByText("All"));
});
const afterFilterToggle = {
  loading: screen.queryByText("Loading Highlight...") !== null,
  retry: screen.queryByText("Retry sync") !== null,
  syncCalls,
};

const filterInput = screen.getByLabelText("Filter Highlights");
await act(async () => {
  fireEvent.change(filterInput, { target: { value: "needle" } });
});
const withQueryActive = {
  loading: screen.queryByText("Loading Highlight...") !== null,
  retry: screen.queryByText("Retry sync") !== null,
  syncCalls,
};
await act(async () => {
  fireEvent.change(filterInput, { target: { value: "" } });
});
const afterQueryClear = {
  loading: screen.queryByText("Loading Highlight...") !== null,
  retry: screen.queryByText("Retry sync") !== null,
  syncCalls,
};

finishSync?.();
await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
const afterSyncLoaded = {
  loading: screen.queryByText("Loading Highlight...") !== null,
  retry: screen.queryByText("Retry sync") !== null,
  hasQuote: screen.queryByText("Remote synced quote") !== null,
  syncCalls,
};

store.applyDelta({
  cursorXid: 1, cursorSeq: 2, hasMore: false,
  documents: [], snapshots: [], recallCards: [], notes: [],
  projects: [], projectItems: [], captureEvents: [],
  learningEnrolments: [], reviewEvents: [],
  highlights: [{
    id: REMOTE_HL_ID, spaceId: SPACE_ID, documentId: null,
    text: "Remote synced quote", note: null, color: "amber",
    provenance: "unverified", attributedTo: null, attributedWork: "Book",
    attributedUrl: null, attributedLocator: null, convertedFromDocumentId: null,
    locationStart: "0", contentHash: "hash-remote-hl-77", anchor: null,
    syncSeq: 2, syncXid: 1, updatedAt: "2026-12-14T12:05:00.000Z",
    deletedAt: "2026-12-14T12:05:00.000Z",
  }],
});
await act(async () => { notifyMobileSpaceViewChange(); await Promise.resolve(); });
const afterDelete = {
  loading: screen.queryByText("Loading Highlight...") !== null,
  retry: screen.queryByText("Retry sync") !== null,
};

console.log(JSON.stringify({ onDocumentsFilter, afterFilterToggle, withQueryActive, afterQueryClear, afterSyncLoaded, afterDelete }));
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
        onDocumentsFilter: z.object({
          loading: z.boolean(),
          retry: z.boolean(),
          syncCalls: z.number(),
        }),
        afterFilterToggle: z.object({
          loading: z.boolean(),
          retry: z.boolean(),
          syncCalls: z.number(),
        }),
        withQueryActive: z.object({
          loading: z.boolean(),
          retry: z.boolean(),
          syncCalls: z.number(),
        }),
        afterQueryClear: z.object({
          loading: z.boolean(),
          retry: z.boolean(),
          syncCalls: z.number(),
        }),
        afterSyncLoaded: z.object({
          loading: z.boolean(),
          retry: z.boolean(),
          hasQuote: z.boolean(),
          syncCalls: z.number(),
        }),
        afterDelete: z.object({
          loading: z.boolean(),
          retry: z.boolean(),
        }),
      })
      .parse(JSON.parse(proc.stdout.toString().trim()));
    expect(out.onDocumentsFilter).toEqual({
      loading: true,
      retry: false,
      syncCalls: 1,
    });
    expect(out.afterFilterToggle).toEqual({
      loading: true,
      retry: false,
      syncCalls: 1,
    });
    expect(out.withQueryActive).toEqual({
      loading: true,
      retry: false,
      syncCalls: 1,
    });
    expect(out.afterQueryClear).toEqual({
      loading: true,
      retry: false,
      syncCalls: 1,
    });
    expect(out.afterSyncLoaded).toEqual({
      loading: false,
      retry: false,
      hasQuote: true,
      syncCalls: 1,
    });
    expect(out.afterDelete).toEqual({
      loading: false,
      retry: true,
    });
  });

  test("[criterion:BROWSE-1] Browse never shows a discarded Document when sync acknowledges the queued discard between table reads", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r25-f5-browse-snap-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_ID, USER_ID);
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: DOC_INBOX_ID,
            spaceId: SPACE_ID,
            kind: "web",
            title: "Discarded During Ack",
            author: null,
            canonicalUrl: "https://example.com/r25-f5",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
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
      });

      const queued = queueMobileDocumentTriage({
        sessionUserId: USER_ID,
        getStore: () => storeA,
        documentId: DOC_INBOX_ID,
        readingStatus: "discarded",
        clientOpId: "op-discard-r25-f5",
        nowIso: "2026-12-09T12:01:00.000Z",
      });
      expect(queued.kind).toBe("ok");

      const beforeAck = readVerifiedMobileLibraryView({
        sessionUserId: USER_ID,
        getStore: () => storeA,
      });
      expect(beforeAck.items.map((doc) => doc.id)).toEqual([]);

      let acknowledgedBetweenReads = false;
      const racingStoreA: LocalSpaceStore = {
        ...storeA,
        listDocuments() {
          const docs = storeA.listDocuments();
          if (!acknowledgedBetweenReads) {
            acknowledgedBetweenReads = true;
            storeB.acknowledgeEntityOutboxItem({
              outboxId: "op-discard-r25-f5",
              spaceId: SPACE_ID,
              target: { kind: "document", id: DOC_INBOX_ID },
              baseSyncSeq: 1,
              baseUpdatedAt: NOW_ISO,
              serverRecord: {
                id: DOC_INBOX_ID,
                readingStatus: "discarded",
                brainStatus: "none",
                syncSeq: 2,
                updatedAt: "2026-12-09T12:02:00.000Z",
              },
              acknowledgedAtIso: "2026-12-09T12:02:00.000Z",
            });
          }
          return docs;
        },
      };

      const duringAck = readVerifiedMobileLibraryView({
        sessionUserId: USER_ID,
        getStore: () => racingStoreA,
      });
      expect(acknowledgedBetweenReads).toBe(true);
      expect(duringAck.items.map((doc) => doc.id)).toEqual([]);

      const afterAck = readVerifiedMobileLibraryView({
        sessionUserId: USER_ID,
        getStore: () => storeA,
      });
      expect(afterAck.items.map((doc) => doc.id)).toEqual([]);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:BROWSE-1] [criterion:CACHE-5] verified views never return authorized empty data when another connection wipes SQLite after scope resolution", async () => {
    const viewNames = [
      "browse",
      "inbox",
      "reader",
      "notes",
      "noteDetail",
      "highlights",
      "projects",
      "projectDetail",
      "settings",
      "today",
      "review",
      "search",
    ] as const;

    for (const viewName of viewNames) {
      const tmpDir = mkdtempSync(join(tmpdir(), `almetia-r26-f5-${viewName}-`));
      const dbPath = join(tmpDir, "space.sqlite");
      const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
      const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        storeA.initSchema();
        storeA.setActiveSpaceOwner(SPACE_ID, USER_ID);
        storeA.applyDelta({
          cursorXid: 1,
          cursorSeq: 6,
          hasMore: false,
          documents: [
            {
              id: DOC_INBOX_ID,
              spaceId: SPACE_ID,
              kind: "web",
              title: "Populated Doc",
              author: null,
              canonicalUrl: "https://example.com/r26-f5",
              readingStatus: "inbox",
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
              id: "60000000-0000-4000-8000-000000000001",
              documentId: DOC_INBOX_ID,
              spaceId: SPACE_ID,
              markdownContent: "Populated snapshot content",
              extractedWith: "defuddle",
              contentHash: "snap-r26-f5",
              capturedAt: NOW_ISO,
              syncSeq: 2,
              deletedAt: null,
            },
          ],
          highlights: [
            {
              id: HL_STANDALONE_ID,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Populated quote",
              note: null,
              color: "amber",
              locationStart: null,
              provenance: "unverified",
              attributedTo: null,
              attributedWork: "Book",
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "hl-r26-f5",
              syncSeq: 3,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [
            {
              id: NOTE_ID,
              spaceId: SPACE_ID,
              title: "Populated Note",
              slug: "populated-note",
              bodyMarkdown: "Note body",
              syncSeq: 4,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          projects: [
            {
              id: PROJECT_ID,
              spaceId: SPACE_ID,
              name: "Populated Project",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              syncSeq: 5,
              updatedAt: NOW_ISO,
              deletedAt: null,
            },
          ],
          projectItems: [],
        });

        let activeSpaceReads = 0;
        let wipedDuringRead = false;
        const racingStoreA: LocalSpaceStore = {
          ...storeA,
          getActiveSpaceId() {
            const value = storeA.getActiveSpaceId();
            activeSpaceReads += 1;
            if (activeSpaceReads === 2 && !wipedDuringRead) {
              wipedDuringRead = true;
              storeB.wipe();
            }
            return value;
          },
        };

        if (viewName === "browse") {
          const snap = readVerifiedMobileLibraryView({
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.items.map((doc) => doc.id)).toEqual([DOC_INBOX_ID]);
          const next = readVerifiedMobileLibraryView({
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "inbox") {
          const snap = readVerifiedMobileInboxView({
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.items.map((doc) => doc.id)).toEqual([DOC_INBOX_ID]);
          const next = readVerifiedMobileInboxView({
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "reader") {
          const snap = readVerifiedDocumentReaderView({
            documentId: DOC_INBOX_ID,
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.document?.id).toBe(DOC_INBOX_ID);
          expect(snap.snapshot?.document_id).toBe(DOC_INBOX_ID);
          const next = readVerifiedDocumentReaderView({
            documentId: DOC_INBOX_ID,
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "notes") {
          const snap = readVerifiedNotesView({
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.notes.map((note) => note.id)).toEqual([NOTE_ID]);
          const next = readVerifiedNotesView({
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "noteDetail") {
          const snap = readVerifiedNoteDetail({
            routeId: NOTE_ID,
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.note?.id).toBe(NOTE_ID);
          const next = readVerifiedNoteDetail({
            routeId: NOTE_ID,
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "highlights") {
          const snap = readVerifiedMobileHighlightsView({
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.items.map((hl) => hl.id)).toEqual([HL_STANDALONE_ID]);
          const next = readVerifiedMobileHighlightsView({
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "projects") {
          const snap = readVerifiedMobileProjectsView({
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.projects.map((project) => project.id)).toEqual([
            PROJECT_ID,
          ]);
          const next = readVerifiedMobileProjectsView({
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "projectDetail") {
          const snap = readVerifiedMobileProjectDetailView({
            projectId: PROJECT_ID,
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.project?.id).toBe(PROJECT_ID);
          const next = readVerifiedMobileProjectDetailView({
            projectId: PROJECT_ID,
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "settings") {
          const snap = readVerifiedOfflineCacheSnapshot({
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.snapshotCount).toBe(1);
          const next = readVerifiedOfflineCacheSnapshot({
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "today") {
          const snap = readVerifiedMobileTodayView({
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.inboxCount).toBe(1);
          const next = readVerifiedMobileTodayView({
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else if (viewName === "review") {
          const snap = readVerifiedMobileReviewSession({
            sessionUserId: USER_ID,
            getStore: () => racingStoreA,
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.authorized).toBe(true);
          expect(snap.projects.map((project) => project.id)).toEqual([
            PROJECT_ID,
          ]);
          const next = readVerifiedMobileReviewSession({
            sessionUserId: USER_ID,
            getStore: () => storeA,
          });
          expect(next.authorized).toBe(false);
        } else {
          const controller = createMobileSearchController({
            getStore: () => racingStoreA,
            apiBaseUrl: "https://api.example.test",
          });
          const snap = await controller.search({
            session: {
              access_token: "token-r26-f5",
              user: { id: USER_ID },
            },
            offline: true,
            query: "Populated",
          });
          expect(wipedDuringRead).toBe(true);
          expect(snap.ok).toBe(true);
          if (snap.ok) {
            expect(snap.value.hits.some((hit) => hit.id === DOC_INBOX_ID)).toBe(
              true,
            );
          }
          const next = await controller.search({
            session: {
              access_token: "token-r26-f5",
              user: { id: USER_ID },
            },
            offline: true,
            query: "Populated",
          });
          expect(next.ok).toBe(false);
          if (!next.ok) {
            expect(next.error).toBe("unauthorized");
          }
        }
      } finally {
        storeB.close();
        storeA.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("[criterion:CACHE-3] Settings offline cache snapshot never mixes zero pinned bytes with a concurrently pinned Document", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r26-f7-settings-snap-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(SPACE_ID, USER_ID);
      const oneMiB = "a".repeat(1024 * 1024);
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: DOC_INBOX_ID,
            spaceId: SPACE_ID,
            kind: "web",
            title: "One MiB Doc",
            author: null,
            canonicalUrl: "https://example.com/r26-f7",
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
            id: "60000000-0000-4000-8000-000000000002",
            documentId: DOC_INBOX_ID,
            spaceId: SPACE_ID,
            markdownContent: oneMiB,
            extractedWith: "defuddle",
            contentHash: "snap-r26-f7",
            capturedAt: NOW_ISO,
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

      let pinnedBetweenReads = false;
      const racingStoreA: LocalSpaceStore = {
        ...storeA,
        getCacheBreakdown(spaceId) {
          const breakdown = storeA.getCacheBreakdown(spaceId);
          if (!pinnedBetweenReads) {
            pinnedBetweenReads = true;
            storeB.pinDocumentOffline(
              DOC_INBOX_ID,
              SPACE_ID,
              "2026-12-09T12:05:00.000Z",
            );
          }
          return breakdown;
        },
      };

      const duringPin = readVerifiedOfflineCacheSnapshot({
        sessionUserId: USER_ID,
        getStore: () => racingStoreA,
      });
      expect(pinnedBetweenReads).toBe(true);
      expect(duringPin.authorized).toBe(true);
      expect(duringPin.breakdown.pinnedBytes).toBe(0);
      expect(duringPin.breakdown.pinnedCount).toBe(0);
      expect(duringPin.pinnedDocs).toEqual([]);

      const afterPin = readVerifiedOfflineCacheSnapshot({
        sessionUserId: USER_ID,
        getStore: () => storeA,
      });
      expect(afterPin.authorized).toBe(true);
      expect(afterPin.breakdown.pinnedBytes).toBe(1024 * 1024);
      expect(afterPin.breakdown.pinnedCount).toBe(1);
      expect(afterPin.pinnedDocs.map((doc) => doc.id)).toEqual([DOC_INBOX_ID]);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("readVerifiedMobileTodayView keeps pinned active Highlights and their deduplicated targets outside the 5 recent slice while excluding deleted rows", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_ID, USER_ID);
      resetMobileSpaceVerificationState();
      const oldServerId = "33333333-3333-4333-8333-333333333950";
      const draftId = "99999999-9999-4999-8999-999999999950";
      const highlights = [
        {
          id: oldServerId,
          spaceId: SPACE_ID,
          documentId: DOC_INBOX_ID,
          text: "Older Highlight outside top five",
          note: null,
          color: "amber",
          locationStart: null,
          contentHash: "h-old-pinned",
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-01T10:00:00.000Z",
          deletedAt: null,
        },
        ...Array.from({ length: 6 }, (_, index) => ({
          id: `33333333-3333-4333-8333-33333333395${String(index + 1)}`,
          spaceId: SPACE_ID,
          documentId: DOC_INBOX_ID,
          text: `Recent Highlight ${String(index + 1)}`,
          note: null,
          color: "amber",
          locationStart: null,
          contentHash: `h-recent-${String(index + 1)}`,
          syncSeq: 10 + index,
          syncXid: 10 + index,
          updatedAt: `2026-12-1${String(index + 1)}T10:00:00.000Z`,
          deletedAt: null,
        })),
      ];
      store.applyDelta({
        cursorSeq: 20,
        cursorXid: 20,
        hasMore: false,
        documents: [
          {
            id: DOC_INBOX_ID,
            spaceId: SPACE_ID,
            kind: "web",
            title: "Today Doc",
            author: null,
            canonicalUrl: "https://example.com/today",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: "2026-12-01T09:00:00.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights,
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      store.acknowledgeCreatedHighlightOutboxItem({
        outboxId: draftId,
        clientOpId: draftId,
        spaceId: SPACE_ID,
        entityId: oldServerId,
        documentId: DOC_INBOX_ID,
        text: "Older Highlight outside top five",
        note: null,
        color: "amber",
        locationStart: null,
        anchorJson: null,
        contentHash: "h-old-pinned",
        syncSeq: 1,
        syncXid: 1,
        updatedAt: "2026-12-01T10:00:00.000Z",
        hasAuthoritativeRevision: true,
        deduplicated: true,
      });

      const unpinned = readVerifiedMobileTodayView({
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(unpinned.recentHighlights).toHaveLength(5);
      expect(unpinned.recentHighlights.some((h) => h.id === oldServerId)).toBe(
        false,
      );

      const pinnedByDraft = readVerifiedMobileTodayView({
        sessionUserId: USER_ID,
        getStore: () => store,
        pinnedHighlightIds: [draftId, "33333333-3333-4333-8333-333333333956"],
      });
      expect(pinnedByDraft.recentHighlights).toHaveLength(6);
      expect(pinnedByDraft.recentHighlights[5]?.id).toBe(oldServerId);

      store.applyDelta({
        cursorSeq: 21,
        cursorXid: 21,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [
          {
            id: oldServerId,
            spaceId: SPACE_ID,
            documentId: DOC_INBOX_ID,
            text: "Older Highlight outside top five",
            note: null,
            color: "amber",
            locationStart: null,
            contentHash: "h-old-pinned",
            syncSeq: 21,
            syncXid: 21,
            updatedAt: "2026-12-18T10:00:00.000Z",
            deletedAt: "2026-12-18T10:00:00.000Z",
          },
        ],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      const afterDelete = readVerifiedMobileTodayView({
        sessionUserId: USER_ID,
        getStore: () => store,
        pinnedHighlightIds: [oldServerId],
      });
      expect(afterDelete.recentHighlights).toHaveLength(5);
      expect(
        afterDelete.recentHighlights.some((h) => h.id === oldServerId),
      ).toBe(false);
    } finally {
      store.close();
    }
  });
});
