import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcConflict,
  trpcOk,
  userEvent,
  waitFor,
  within,
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

const SPACE_ID = "20000000-0000-4000-8000-000000000001";
const DOC_ID = "30000000-0000-4000-8000-000000000020";
const HL_1 = "40000000-0000-4000-8000-000000000021";
const HL_2 = "40000000-0000-4000-8000-000000000022";
const UPLOAD_ID = "80000000-0000-4000-8000-000000000001";
const SOURCE_ID = "90000000-0000-4000-8000-000000000001";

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

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
});

describe("B16 portal /import uploads and Document Highlight edit/delete [criterion:B16-UI-1] [control:b16-portal-ui]", () => {
  test("/import uploads a Kindle Clippings file via captures.upload and imports by uploadId over /trpc with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    const uploadInputs: unknown[] = [];
    const importInputs: unknown[] = [];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_ID,
          ownerId: "10000000-0000-4000-8000-000000000001",
          name: "Reader Space",
          inboxSlug: "abc1234567",
          plan: "beta",
          createdAt: "2026-12-01T08:00:00.000Z",
        });
      }
      if (url.includes("/trpc/captures.upload")) {
        uploadInputs.push(readTrpcInput(url, init));
        return trpcOk({
          upload: {
            id: UPLOAD_ID,
            spaceId: SPACE_ID,
            provider: "kindle_clippings",
            filename: "My Clippings.txt",
            contentType: "text/plain",
            byteSize: 82,
            sha256: "a".repeat(64),
            createdAt: "2026-12-01T08:00:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/ingestion.importKindleClippings")) {
        importInputs.push(readTrpcInput(url, init));
        return trpcOk({
          sourceId: SOURCE_ID,
          documentsCreated: 1,
          documentsMatched: 0,
          highlightsCreated: 2,
          highlightsSkipped: 0,
          recallCardsCreated: 0,
        });
      }
      return trpcOk({});
    });

    const { default: ImportSourcesPage } =
      await import("../app/(portal)/import/page");
    render(<ImportSourcesPage />);

    await user.click(screen.getByRole("tab", { name: /Kindle/i }));

    const fileInput = screen.getByLabelText(/Upload Kindle Clippings file/i);
    const clippingsContent =
      "The Odyssey (Homer)\n- Your Highlight on Location 10-12\n\nTell me, Muse.\n==========";
    const file = new File([clippingsContent], "My Clippings.txt", {
      type: "text/plain",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await screen.findByText(/My Clippings\.txt \(81 B\)/i);
    await user.click(
      screen.getByRole("button", { name: /Import Kindle Clippings/i }),
    );

    await screen.findByText(/Import Complete/i);
    expect(uploadInputs).toHaveLength(1);
    expect(uploadInputs[0]).toMatchObject({
      provider: "kindle_clippings",
      filename: "My Clippings.txt",
      contentText: clippingsContent,
    });
    expect(importInputs).toEqual([{ uploadId: UPLOAD_ID }]);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("/highlights edits and deletes Document Highlights over /trpc and surfaces 409 target_conflict", async () => {
    const user = userEvent.setup();
    const updateCalls: unknown[] = [];
    const deleteCalls: unknown[] = [];
    let currentHighlights = [
      {
        id: HL_1,
        documentId: DOC_ID,
        text: "Original imported quote.",
        note: "Initial note",
        color: "yellow",
        locationStart: "100",
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: null,
        isFavorite: false,
        createdAt: "2026-12-01T08:00:00.000Z",
      },
      {
        id: HL_2,
        documentId: DOC_ID,
        text: "Second passage at same location.",
        note: null,
        color: "yellow",
        locationStart: "100",
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: null,
        isFavorite: false,
        createdAt: "2026-12-01T08:01:00.000Z",
      },
    ];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: currentHighlights });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.update")) {
        const input = readTrpcInput(url, init) as {
          id: string;
          text?: string;
          note?: string | null;
        };
        updateCalls.push(input);
        if (input.text === "Second passage at same location.") {
          return trpcConflict(
            "Another Highlight on this Document already uses this text at this location",
            HL_2,
          );
        }
        currentHighlights = currentHighlights.map((item) =>
          item.id === input.id
            ? {
                ...item,
                text: input.text ?? item.text,
                note: input.note !== undefined ? input.note : item.note,
              }
            : item,
        );
        const updated = currentHighlights.find((item) => item.id === input.id);
        return trpcOk({ highlight: updated });
      }
      if (url.includes("/trpc/highlights.delete")) {
        const input = readTrpcInput(url, init) as { id: string };
        deleteCalls.push(input);
        currentHighlights = currentHighlights.filter(
          (item) => item.id !== input.id,
        );
        return trpcOk({
          highlightId: input.id,
          deletedAt: "2026-12-01T09:00:00.000Z",
          recallCardsDeleted: 0,
          enrolmentsDeleted: 0,
        });
      }
      return trpcOk({});
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await screen.findByText("Original imported quote.");
    const card1 = document.getElementById(`highlight-${HL_1}`);
    expect(card1).not.toBeNull();
    if (card1 === null) return;

    await user.click(within(card1).getByRole("button", { name: /^Edit$/i }));
    const dialog = await screen.findByRole("dialog");
    const textInput = within(dialog).getByLabelText(/Passage text/i);
    await user.clear(textInput);
    await user.type(textInput, "Second passage at same location.");
    await user.click(
      within(dialog).getByRole("button", { name: /Save changes/i }),
    );

    await within(dialog).findByRole("alert");

    await user.clear(textInput);
    await user.type(textInput, "Refined reader wording.");
    const noteInput = within(dialog).getByLabelText(/Reflection note/i);
    await user.clear(noteInput);
    await user.type(noteInput, "Personal synthesis");
    await user.click(
      within(dialog).getByRole("button", { name: /Save changes/i }),
    );

    await screen.findByText("Refined reader wording.");
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[1]).toMatchObject({
      id: HL_1,
      text: "Refined reader wording.",
      note: "Personal synthesis",
    });

    const refreshedCard1 = document.getElementById(`highlight-${HL_1}`);
    expect(refreshedCard1).not.toBeNull();
    if (refreshedCard1 === null) return;
    await user.click(
      within(refreshedCard1).getByRole("button", { name: /^Delete$/i }),
    );
    const confirmDialog = await screen.findByRole("alertdialog");
    await user.click(
      within(confirmDialog).getByRole("button", { name: /Delete Highlight/i }),
    );

    await waitFor(() => {
      expect(screen.queryByText("Refined reader wording.")).toBeNull();
    });
    expect(deleteCalls).toEqual([{ id: HL_1 }]);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("DocumentHighlightsSidebar edits and deletes Document Highlights over /trpc", async () => {
    const user = userEvent.setup();
    const updateCalls: unknown[] = [];
    const deleteCalls: unknown[] = [];
    let refreshCount = 0;

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/highlights.update")) {
        const input = readTrpcInput(url, init) as {
          id: string;
          text?: string;
          note?: string | null;
        };
        updateCalls.push(input);
        return trpcOk({
          highlight: {
            id: HL_1,
            documentId: DOC_ID,
            text: input.text ?? "Sidebar quote",
            note: input.note ?? null,
            color: "amber",
            locationStart: null,
            anchor: null,
            createdAt: "2026-12-01T08:00:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/highlights.delete")) {
        const input = readTrpcInput(url, init) as { id: string };
        deleteCalls.push(input);
        return trpcOk({
          highlightId: input.id,
          deletedAt: "2026-12-01T09:00:00.000Z",
          recallCardsDeleted: 0,
          enrolmentsDeleted: 0,
        });
      }
      return trpcOk({});
    });

    const { DocumentHighlightsSidebar } =
      await import("../components/reader/document-highlights-sidebar");
    render(
      <DocumentHighlightsSidebar
        documentId={DOC_ID}
        highlights={[
          {
            id: HL_1,
            documentId: DOC_ID,
            documentTitle: null,
            documentAuthor: null,
            text: "Sidebar quote",
            note: "Old sidebar note",
            color: "amber",
            locationStart: null,
            provenance: null,
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchor: null,
            isFavorite: false,
            createdAt: "2026-12-01T08:00:00.000Z",
          },
        ]}
        resolvedByHighlightId={new Map()}
        onLocateHighlight={() => {}}
        onHighlightsChanged={async () => {
          refreshCount += 1;
        }}
      />,
    );

    await user.click(screen.getByRole("button", { name: /^Edit$/i }));
    const editDialog = await screen.findByRole("dialog");
    const editText = within(editDialog).getByLabelText(/Highlight passage/i);
    await user.clear(editText);
    await user.type(editText, "Edited sidebar quote");
    await user.click(
      within(editDialog).getByRole("button", { name: /Save changes/i }),
    );

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toMatchObject({
      id: HL_1,
      text: "Edited sidebar quote",
    });

    await user.click(screen.getByRole("button", { name: /^Delete$/i }));
    const alertDialog = await screen.findByRole("alertdialog");
    await user.click(
      within(alertDialog).getByRole("button", { name: /Delete Highlight/i }),
    );

    await waitFor(() => expect(deleteCalls).toHaveLength(1));
    expect(deleteCalls).toEqual([{ id: HL_1 }]);
    expect(refreshCount).toBe(2);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });
});
