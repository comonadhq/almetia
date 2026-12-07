import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  type ExportBundleV1,
  type ExportManifestV1,
  listZipEntries,
  renderExportBundle,
  SPACE_DELETE_CONFIRMATION,
} from "@almetia/schemas";
import {
  clearOfflineStore,
  getOfflineStore,
  listOfflineNoteDrafts,
  saveOfflineNoteDraft,
} from "../lib/offline-store";
import {
  cleanup,
  fireEvent,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
  within,
} from "./setup";
import superjson from "superjson";

function trpcRestoreConflict(message: string): Response {
  return new Response(
    JSON.stringify({
      error: superjson.serialize({
        code: -32009,
        message,
        data: { code: "CONFLICT", httpStatus: 409 },
      }),
    }),
    { status: 409, headers: { "content-type": "application/json" } },
  );
}

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_CREATE_OBJECT_URL = URL.createObjectURL;
const ORIGINAL_REVOKE_OBJECT_URL = URL.revokeObjectURL;

const SPACE_ID = "20000000-0000-4000-8000-000000000017";
const PROJECT_ID = "30000000-0000-4000-8000-000000000017";
const DOC_ID = "40000000-0000-4000-8000-000000000017";
const TS = "2026-12-01T12:00:00.000Z";

function sampleManifest(
  scope: ExportManifestV1["scope"] = { kind: "space" },
): ExportManifestV1 {
  return {
    formatVersion: 1,
    exportedAt: TS,
    scope,
    space: { id: SPACE_ID, name: "Reader Space" },
    sources: [],
    projects: [
      {
        id: PROJECT_ID,
        name: "B17 Export Project",
        descriptionMarkdown: "Project export check.",
        status: "active",
        learningPaused: false,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    documents: [
      {
        id: DOC_ID,
        sourceId: null,
        kind: "web",
        title: "Portable Knowledge",
        author: "Author",
        canonicalUrl: "https://example.com/portable",
        asin: null,
        externalId: null,
        readingStatus: "archived",
        brainStatus: "evergreen",
        fetchStatus: "ready",
        readingProgress: 1,
        lastReadAt: TS,
        wordCount: 500,
        aiSummary: null,
        metadata: {},
        mediaIds: [],
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    snapshots: [],
    media: [],
    highlights: [],
    notes: [],
    tags: [],
    projectItems: [],
    knowledgeLinks: [],
    learningEnrolments: [],
    recallCards: [],
    reviewEvents: [],
  };
}

function installTrpcMock(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): { readonly urls: string[] } {
  const urls: string[] = [];
  const mocked = async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    urls.push(url);
    return handler(url, init);
  };
  Reflect.set(globalThis, "fetch", mocked);
  return { urls };
}

afterEach(async () => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  URL.createObjectURL = ORIGINAL_CREATE_OBJECT_URL;
  URL.revokeObjectURL = ORIGINAL_REVOKE_OBJECT_URL;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
  await clearOfflineStore();
});

describe("B17 portal Settings export/restore, Project export, and Delete Space [criterion:B17-UI-1] [control:b17-portal-ui]", () => {
  test("Settings exports Space ZIP archive, restores manifest.json, and surfaces 409 conflict over /trpc with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    const manifest = sampleManifest();
    const bundle: ExportBundleV1 = renderExportBundle(manifest);
    const createdBlobs: Blob[] = [];
    let restoreAttempts = 0;

    URL.createObjectURL = (obj: Blob | MediaSource) => {
      if (obj instanceof Blob) {
        createdBlobs.push(obj);
      }
      return "blob:almetia-test-zip";
    };
    URL.revokeObjectURL = () => {};

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/export.create")) {
        return trpcOk(bundle);
      }
      if (url.includes("/trpc/export.restore")) {
        restoreAttempts += 1;
        const input = readTrpcInput(url, init);
        expect(input).toMatchObject({ manifest: { formatVersion: 1 } });
        if (restoreAttempts === 1) {
          return trpcRestoreConflict(
            "Restore conflicts with an existing primary key or unique value",
          );
        }
        return trpcOk({
          formatVersion: 1,
          spaceId: SPACE_ID,
          restored: {
            sources: 0,
            projects: 1,
            documents: 1,
            snapshots: 0,
            highlights: 0,
            notes: 0,
            tags: 0,
            projectItems: 0,
            knowledgeLinks: 0,
            learningEnrolments: 0,
            recallCards: 0,
            reviewEvents: 0,
            chunksRebuilt: 1,
          },
          skippedReviewEvents: 0,
        });
      }
      return trpcOk({});
    });

    const { ExportRestoreCard } =
      await import("../components/settings/export-restore-card");
    render(<ExportRestoreCard />);

    await user.click(
      screen.getByRole("button", { name: /Download Space ZIP/i }),
    );
    await screen.findByText(/Exported 4 files/i);

    expect(createdBlobs).toHaveLength(1);
    const zipBlob = createdBlobs[0];
    expect(zipBlob).toBeDefined();
    if (zipBlob !== undefined) {
      const bytes = new Uint8Array(await zipBlob.arrayBuffer());
      const entries = listZipEntries(bytes);
      expect(entries.map((entry) => entry.path)).toContain("manifest.json");
      expect(entries.map((entry) => entry.path)).toContain("README.md");
    }

    const fileInput = screen.getByLabelText(/Restore from manifest\.json/i);
    const file = new File([JSON.stringify(manifest)], "manifest.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });

    const restoreBtn = screen.getByRole("button", {
      name: /Restore manifest/i,
    });
    await waitFor(() =>
      expect(restoreBtn.hasAttribute("disabled")).toBe(false),
    );

    // First attempt returns 409 conflict alert
    await user.click(restoreBtn);
    await screen.findByRole("alert");

    // Second attempt succeeds and reports restored counts
    await user.click(restoreBtn);
    await screen.findByText(/Restore complete/i);
    expect(restoreAttempts).toBe(2);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("Project detail page exports a single Project ZIP via export.create(projectId) with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    const projectBundle = renderExportBundle(
      sampleManifest({
        kind: "project",
        projectId: PROJECT_ID,
        projectName: "B17 Export Project",
      }),
    );
    const exportInputs: unknown[] = [];

    URL.createObjectURL = () => "blob:almetia-project-zip";
    URL.revokeObjectURL = () => {};

    testNavigation.params = { id: PROJECT_ID };
    testNavigation.pathname = `/projects/${PROJECT_ID}`;

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/projects.get")) {
        return trpcOk({
          project: {
            id: PROJECT_ID,
            spaceId: SPACE_ID,
            name: "B17 Export Project",
            descriptionMarkdown: "Project export check.",
            status: "active",
            learningPaused: false,
            documentCount: 0,
            highlightCount: 0,
            noteCount: 0,
            syncSeq: 1,
            syncXid: 1,
            createdAt: TS,
            updatedAt: TS,
          },
          documents: [],
          highlights: [],
          notes: [],
        });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/export.create")) {
        exportInputs.push(readTrpcInput(url, init));
        return trpcOk(projectBundle);
      }
      return trpcOk({});
    });

    const { default: ProjectDetailPage } =
      await import("../app/(portal)/projects/[id]/page");
    render(<ProjectDetailPage />);

    await screen.findByRole("heading", { name: "B17 Export Project" });
    await user.click(screen.getByRole("button", { name: /Export Project/i }));

    await waitFor(() => expect(exportInputs).toHaveLength(1));
    expect(exportInputs[0]).toEqual({ projectId: PROJECT_ID });
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("Settings Delete Space AlertDialog requires DELETE MY SPACE, calls space.delete, wipes offline store, and redirects to /login", async () => {
    const user = userEvent.setup();
    const deleteInputs: unknown[] = [];

    await getOfflineStore().ensureSpace(SPACE_ID);
    await saveOfflineNoteDraft({
      spaceId: SPACE_ID,
      title: "Draft before delete",
      slug: "draft-before-delete",
      bodyMarkdown: "Must be wiped.",
    });
    expect(await listOfflineNoteDrafts(SPACE_ID)).toHaveLength(1);

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/space.delete")) {
        deleteInputs.push(readTrpcInput(url, init));
        return trpcOk({
          deleted: true,
          spaceId: SPACE_ID,
          userId: "10000000-0000-4000-8000-000000000017",
          deletionPath: "rpc",
          stripeCancelled: false,
        });
      }
      return trpcOk({});
    });

    const { DeleteSpaceCard } =
      await import("../components/settings/delete-space-card");
    render(<DeleteSpaceCard />);

    await user.click(screen.getByRole("button", { name: /^Delete Space$/i }));
    const dialog = await screen.findByRole("alertdialog");

    const confirmBtn = within(dialog).getByRole("button", {
      name: /Delete Space permanently/i,
    });
    expect(confirmBtn.hasAttribute("disabled")).toBe(true);

    const input = within(dialog).getByLabelText(/DELETE MY SPACE/i);
    await user.type(input, "delete my space");
    expect(confirmBtn.hasAttribute("disabled")).toBe(true);

    await user.clear(input);
    await user.type(input, SPACE_DELETE_CONFIRMATION);
    expect(confirmBtn.hasAttribute("disabled")).toBe(false);

    await user.click(confirmBtn);

    await waitFor(() => expect(deleteInputs).toHaveLength(1));
    expect(deleteInputs[0]).toEqual({
      confirmation: SPACE_DELETE_CONFIRMATION,
    });
    await waitFor(() => expect(testNavigation.pushed).toContain("/login"));

    expect(await listOfflineNoteDrafts(SPACE_ID)).toHaveLength(0);
    expect(await getOfflineStore().readActiveSpaceId()).toBeNull();
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("DeleteSpaceCard still signs out and redirects to /login when clearOfflineStore rejects after server deletion", async () => {
    const user = userEvent.setup();
    const store = getOfflineStore();
    let clearAttempts = 0;
    const clearSpy = spyOn(store, "clear").mockImplementation(async () => {
      clearAttempts += 1;
      throw new Error("IndexedDB open failed");
    });

    try {
      installTrpcMock((url) => {
        if (url.includes("/trpc/space.delete")) {
          return trpcOk({
            deleted: true,
            spaceId: SPACE_ID,
            userId: "10000000-0000-4000-8000-000000000017",
            deletionPath: "rpc",
            stripeCancelled: false,
          });
        }
        return trpcOk({});
      });

      const { DeleteSpaceCard } =
        await import("../components/settings/delete-space-card");
      render(<DeleteSpaceCard />);

      await user.click(screen.getByRole("button", { name: /^Delete Space$/i }));
      const dialog = await screen.findByRole("alertdialog");
      const input = within(dialog).getByLabelText(/DELETE MY SPACE/i);
      await user.type(input, SPACE_DELETE_CONFIRMATION);
      await user.click(
        within(dialog).getByRole("button", {
          name: /Delete Space permanently/i,
        }),
      );

      await waitFor(() => expect(testNavigation.pushed).toContain("/login"));
      expect(clearAttempts).toBeGreaterThanOrEqual(1);
      expect(within(dialog).queryByRole("alert")).toBeNull();
    } finally {
      clearSpy.mockRestore();
    }
  });

  test("ExportRestoreCard invalidates previous manifest immediately on new file selection and ignores stale async file reads", async () => {
    const user = userEvent.setup();
    const restoredManifests: ExportManifestV1[] = [];

    installTrpcMock((url, init) => {
      if (url.includes("/trpc/export.restore")) {
        const body = readTrpcInput(url, init) as {
          readonly manifest: ExportManifestV1;
        };
        restoredManifests.push(body.manifest);
        return trpcOk({
          formatVersion: 1,
          spaceId: SPACE_ID,
          restored: {
            sources: 0,
            projects: 1,
            documents: 1,
            snapshots: 0,
            highlights: 0,
            notes: 0,
            tags: 0,
            projectItems: 0,
            knowledgeLinks: 0,
            learningEnrolments: 0,
            recallCards: 0,
            reviewEvents: 0,
            chunksRebuilt: 0,
          },
          skippedReviewEvents: 0,
        });
      }
      return trpcOk({});
    });

    const manifestA: ExportManifestV1 = {
      ...sampleManifest(),
      space: { id: SPACE_ID, name: "Space A" },
    };
    const manifestB: ExportManifestV1 = {
      ...sampleManifest(),
      space: { id: SPACE_ID, name: "Space B" },
    };
    const manifestC: ExportManifestV1 = {
      ...sampleManifest(),
      space: { id: SPACE_ID, name: "Space C" },
    };

    const fileA = new File([JSON.stringify(manifestA)], "manifest-a.json", {
      type: "application/json",
    });

    let resolveB: ((text: string) => void) | undefined;
    const pendingTextB = new Promise<string>((resolve) => {
      resolveB = resolve;
    });
    const fileB = new File([JSON.stringify(manifestB)], "manifest-b.json", {
      type: "application/json",
    });
    fileB.text = () => pendingTextB;

    const fileC = new File([JSON.stringify(manifestC)], "manifest-c.json", {
      type: "application/json",
    });

    const { ExportRestoreCard } =
      await import("../components/settings/export-restore-card");
    render(<ExportRestoreCard />);

    const fileInput = screen.getByLabelText(/Restore from manifest\.json/i);
    const restoreBtn = screen.getByRole("button", {
      name: /Restore manifest/i,
    });

    // 1. Load manifest A -> Restore enabled
    fireEvent.change(fileInput, { target: { files: [fileA] } });
    await screen.findByText("manifest-a.json");
    expect(restoreBtn.hasAttribute("disabled")).toBe(false);

    // 2. Select manifest B whose read is still pending -> A must be cleared immediately and Restore disabled
    fireEvent.change(fileInput, { target: { files: [fileB] } });
    expect(restoreBtn.hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText("manifest-a.json")).toBeNull();

    // 3. Select manifest C which completes before B -> C loads and enables Restore
    fireEvent.change(fileInput, { target: { files: [fileC] } });
    await screen.findByText("manifest-c.json");
    expect(restoreBtn.hasAttribute("disabled")).toBe(false);

    // 4. Stale manifest B finishes later -> must NOT overwrite C
    resolveB?.(JSON.stringify(manifestB));
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByText("manifest-c.json")).toBeDefined();
    expect(screen.queryByText("manifest-b.json")).toBeNull();

    await user.click(restoreBtn);
    await waitFor(() => expect(restoredManifests).toHaveLength(1));
    expect(restoredManifests[0]?.space.name).toBe("Space C");
  });
});
