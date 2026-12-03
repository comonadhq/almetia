import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

const SPACE_ID = "20000000-0000-4000-8000-00000000b301";
const UPLOAD_GPB_ID = "80000000-0000-4000-8000-00000000b301";
const UPLOAD_POCKET_ID = "80000000-0000-4000-8000-00000000b302";
const SOURCE_ID = "90000000-0000-4000-8000-00000000b301";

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

describe("B30 portal /import tabs for Play Books, Pocket, and Instapaper [criterion:B30-DESKTOP-UI-1]", () => {
  test("encodes uploaded Google Play Books .docx bytes as base64 UTF-8 and imports via /trpc with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    const uploadInputs: unknown[] = [];
    const importInputs: unknown[] = [];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/captures.upload")) {
        uploadInputs.push(readTrpcInput(url, init));
        return trpcOk({
          upload: {
            id: UPLOAD_GPB_ID,
            spaceId: SPACE_ID,
            provider: "google_play_books",
            filename: "Thinking in Systems.docx",
            contentType:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            byteSize: 16,
            sha256: "b".repeat(64),
            createdAt: "2026-12-03T08:00:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/ingestion.importGooglePlayBooks")) {
        importInputs.push(readTrpcInput(url, init));
        return trpcOk({
          sourceId: SOURCE_ID,
          documentsCreated: 1,
          documentsMatched: 0,
          highlightsCreated: 3,
          highlightsSkipped: 0,
          recallCardsCreated: 0,
        });
      }
      return trpcOk({});
    });

    const { default: ImportSourcesPage } =
      await import("../app/(portal)/import/page");
    render(<ImportSourcesPage />);

    await user.click(screen.getByRole("tab", { name: /Play Books/i }));

    const fileInput = screen.getByLabelText(
      /Upload Google Play Books Notes file/i,
    );
    const rawDocxBytes = new Uint8Array([
      0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0xde, 0xad,
      0xbe, 0xef, 0x00, 0xff,
    ]);
    const expectedBase64 = Buffer.from(rawDocxBytes).toString("base64");
    const file = new File([rawDocxBytes], "Thinking in Systems.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await screen.findByText(/Thinking in Systems\.docx \(16 B\)/i);
    await user.click(
      screen.getByRole("button", { name: /Import Play Books Notes/i }),
    );

    await screen.findByText(/Import Complete/i);
    expect(uploadInputs).toHaveLength(1);
    expect(uploadInputs[0]).toMatchObject({
      provider: "google_play_books",
      filename: "Thinking in Systems.docx",
      contentText: expectedBase64,
    });
    expect(importInputs).toEqual([
      {
        format: "docx",
        filename: "Thinking in Systems.docx",
        uploadId: UPLOAD_GPB_ID,
      },
    ]);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("imports Pocket file uploads and Instapaper inline CSV over /trpc with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    const uploadInputs: unknown[] = [];
    const pocketInputs: unknown[] = [];
    const instapaperInputs: unknown[] = [];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/captures.upload")) {
        uploadInputs.push(readTrpcInput(url, init));
        return trpcOk({
          upload: {
            id: UPLOAD_POCKET_ID,
            spaceId: SPACE_ID,
            provider: "pocket",
            filename: "ril_export.html",
            contentType: "text/html",
            byteSize: 120,
            sha256: "c".repeat(64),
            createdAt: "2026-12-03T08:00:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/ingestion.importPocket")) {
        pocketInputs.push(readTrpcInput(url, init));
        return trpcOk({
          sourceId: SOURCE_ID,
          documentsCreated: 2,
          documentsMatched: 0,
          highlightsCreated: 0,
          highlightsSkipped: 0,
          recallCardsCreated: 0,
        });
      }
      if (url.includes("/trpc/ingestion.importInstapaper")) {
        instapaperInputs.push(readTrpcInput(url, init));
        return trpcOk({
          sourceId: SOURCE_ID,
          documentsCreated: 1,
          documentsMatched: 0,
          highlightsCreated: 1,
          highlightsSkipped: 0,
          recallCardsCreated: 0,
        });
      }
      return trpcOk({});
    });

    const { default: ImportSourcesPage } =
      await import("../app/(portal)/import/page");
    render(<ImportSourcesPage />);

    await user.click(screen.getByRole("tab", { name: /Pocket/i }));
    const pocketFileInput = screen.getByLabelText(/Upload Pocket export file/i);
    const pocketHtml =
      '<h1>Unread</h1><ul><li><a href="https://pocket.example/a" time_added="1730000000">Pocket A</a></li></ul>';
    const pocketFile = new File([pocketHtml], "ril_export.html", {
      type: "text/html",
    });
    fireEvent.change(pocketFileInput, { target: { files: [pocketFile] } });
    await screen.findByText(/ril_export\.html/i);
    await user.click(
      screen.getByRole("button", { name: /Import Pocket Export/i }),
    );
    await screen.findByText(/Documents created: 2/i);

    expect(uploadInputs[0]).toMatchObject({
      provider: "pocket",
      filename: "ril_export.html",
      contentText: pocketHtml,
    });
    expect(pocketInputs).toEqual([
      { format: "html", uploadId: UPLOAD_POCKET_ID },
    ]);

    await user.click(screen.getByRole("tab", { name: /Instapaper/i }));
    const instapaperTextarea = screen.getByLabelText(
      /Instapaper CSV or HTML payload/i,
    );
    const instapaperCsv =
      'URL,Title,Selection,Folder,Timestamp\n"https://insta.example/one","Insta One","Key quote","Unread",1730000100';
    await user.click(instapaperTextarea);
    await user.paste(instapaperCsv);
    await user.click(
      screen.getByRole("button", { name: /Import Instapaper Export/i }),
    );
    await screen.findByText(/Highlights created: 1/i);

    expect(instapaperInputs).toEqual([
      { format: "csv", contentText: instapaperCsv },
    ]);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("reads a newly selected Play Books HTML file as plain text even when DOCX format was previously active", async () => {
    const user = userEvent.setup();
    const uploadInputs: unknown[] = [];
    const importInputs: unknown[] = [];

    installTrpcMock((url, init) => {
      if (url.includes("/trpc/captures.upload")) {
        uploadInputs.push(readTrpcInput(url, init));
        return trpcOk({
          upload: {
            id: UPLOAD_GPB_ID,
            spaceId: SPACE_ID,
            provider: "google_play_books",
            filename: "Notes.html",
            contentType: "text/html",
            byteSize: 33,
            sha256: "d".repeat(64),
            createdAt: "2026-12-03T08:00:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/ingestion.importGooglePlayBooks")) {
        importInputs.push(readTrpcInput(url, init));
        return trpcOk({
          sourceId: SOURCE_ID,
          documentsCreated: 1,
          documentsMatched: 0,
          highlightsCreated: 1,
          highlightsSkipped: 0,
          recallCardsCreated: 0,
        });
      }
      return trpcOk({});
    });

    const { default: ImportSourcesPage } =
      await import("../app/(portal)/import/page");
    render(<ImportSourcesPage />);

    await user.click(screen.getByRole("tab", { name: /Play Books/i }));
    await user.click(screen.getByRole("radio", { name: /^DOCX$/i }));

    const fileInput = screen.getByLabelText(
      /Upload Google Play Books Notes file/i,
    );
    const htmlContent = '<h1>Notes from "Switch Test"</h1>';
    const htmlFile = new File([htmlContent], "Notes.html", {
      type: "text/html",
    });
    fireEvent.change(fileInput, { target: { files: [htmlFile] } });

    await screen.findByText(/Notes\.html \(33 B\)/i);
    await user.click(
      screen.getByRole("button", { name: /Import Play Books Notes/i }),
    );
    await screen.findByText(/Import Complete/i);

    expect(uploadInputs).toHaveLength(1);
    expect(uploadInputs[0]).toMatchObject({
      provider: "google_play_books",
      filename: "Notes.html",
      contentText: htmlContent,
    });
    expect(importInputs).toEqual([
      {
        format: "html",
        filename: "Notes.html",
        uploadId: UPLOAD_GPB_ID,
      },
    ]);
  });
});
