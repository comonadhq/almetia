import { describe, expect, test } from "bun:test";
import { ExtensionRuntimeMessageSchema } from "./messages";
import {
  SaveUrlInputSchema,
  StandaloneHighlightCreateInputSchema,
} from "@almetia/schemas";
import {
  buildPortalDocumentUrl,
  captureActivePage,
  cleanYouTubeTabTitle,
  clipPageAndOptionalHighlight,
  createProject,
  createStandaloneHighlight,
  ExtensionApiError,
  type ExtensionConfig,
  ExtensionConfigSchema,
  type FetchLike,
  findDocumentByUrl,
  formatSpaceDisplayName,
  getDocumentDetail,
  isYouTubeVideoUrl,
  listProjects,
  testApiConnection,
  validateClippableUrl,
} from "./clipper";

const BASE_CONFIG: ExtensionConfig = {
  apiBaseUrl: "https://api.almetia.com/",
  token: "alm_pat_test_secret_token",
};

describe("validateClippableUrl", () => {
  test("accepts http and https web URLs", () => {
    expect(validateClippableUrl("https://almetia.com/docs")).toEqual({
      ok: true,
      url: "https://almetia.com/docs",
    });
    expect(validateClippableUrl("http://example.com/post?a=1")).toEqual({
      ok: true,
      url: "http://example.com/post?a=1",
    });
  });

  test("rejects chrome internal URLs and missing URLs", () => {
    expect(validateClippableUrl("chrome://extensions").ok).toBe(false);
    expect(validateClippableUrl("about:blank").ok).toBe(false);
    expect(validateClippableUrl(undefined).ok).toBe(false);
  });
});

describe("buildPortalDocumentUrl", () => {
  test("links directly to the Almetia portal document view", () => {
    expect(buildPortalDocumentUrl("doc-123")).toBe(
      "https://app.almetia.com/documents/doc-123",
    );
  });
});

describe("testApiConnection", () => {
  test("calls GET /v1/space/me with bearer auth and returns Space metadata", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const fakeFetch: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: input, auth: headers.get("authorization") });
      return new Response(
        JSON.stringify({
          id: "space-1",
          name: "Personal Space",
          inboxSlug: "reader-abc",
          plan: "pro",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const space = await testApiConnection(BASE_CONFIG, fakeFetch);
    expect(space.name).toBe("Personal Space");
    expect(calls).toEqual([
      {
        url: "https://api.almetia.com/v1/space/me",
        auth: "Bearer alm_pat_test_secret_token",
      },
    ]);
  });

  test("accepts null Space name returned for default Spaces", async () => {
    const fakeFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          id: "space-2",
          name: null,
          inboxSlug: "k7m9p2q4x8",
          plan: "personal",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const space = await testApiConnection(BASE_CONFIG, fakeFetch);
    expect(space.name).toBeNull();
    expect(space.inboxSlug).toBe("k7m9p2q4x8");
    expect(formatSpaceDisplayName(space.name)).toBe("your Almetia Space");
    expect(formatSpaceDisplayName("  Research  ")).toBe("Research");
  });

  test("surfaces structured API error messages on 401", async () => {
    const fakeFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          error: "invalid_token",
          message: "Personal Access Token has been revoked",
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );

    await expect(testApiConnection(BASE_CONFIG, fakeFetch)).rejects.toThrow(
      "Personal Access Token has been revoked",
    );
  });
});

describe("clipPageAndOptionalHighlight", () => {
  test("saves page without creating a highlight when selection is blank", async () => {
    const paths: string[] = [];
    const fakeFetch: FetchLike = async (input) => {
      paths.push(input);
      return new Response(
        JSON.stringify({
          document: {
            id: "doc-abc",
            title: "Calm Reading",
            canonicalUrl: "https://example.com/calm",
            readingStatus: "inbox",
            fetchStatus: "ready",
          },
          captureEventId: "75691876-1111-4111-8111-111111111111",
          jobQueued: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const result = await clipPageAndOptionalHighlight(
      BASE_CONFIG,
      {
        url: "https://example.com/calm",
        title: "Calm Reading",
        selectionText: "   ",
      },
      fakeFetch,
    );

    expect(paths).toEqual(["https://api.almetia.com/v1/documents/save-url"]);
    expect(result).toEqual({
      documentId: "doc-abc",
      title: "Calm Reading",
      portalUrl: "https://app.almetia.com/documents/doc-abc",
      highlightId: null,
      highlightDeduplicated: false,
    });
  });

  test("saves page and creates linked highlight with note when selection is provided", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const fakeFetch: FetchLike = async (input, init) => {
      const parsedBody: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url: input, body: parsedBody });

      if (input.endsWith("/v1/documents/save-url")) {
        return new Response(
          JSON.stringify({
            document: {
              id: "doc-999",
              title: "Second Brain Notes",
              canonicalUrl: "https://example.com/notes",
              readingStatus: "inbox",
              fetchStatus: "ready",
            },
            captureEventId: "75691876-1111-4111-8111-111111111111",
            jobQueued: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          highlight: {
            id: "hl-777",
            documentId: "doc-999",
            text: "Knowledge compounds when revisited.",
            note: "Core recall principle",
          },
          deduplicated: false,
          recallCardCreated: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const result = await clipPageAndOptionalHighlight(
      BASE_CONFIG,
      {
        url: "https://example.com/notes",
        title: "Second Brain Notes",
        selectionText: "Knowledge compounds when revisited.",
        note: "Core recall principle",
      },
      fakeFetch,
    );

    expect(requests).toEqual([
      {
        url: "https://api.almetia.com/v1/documents/save-url",
        body: {
          url: "https://example.com/notes",
          title: "Second Brain Notes",
        },
      },
      {
        url: "https://api.almetia.com/v1/highlights",
        body: {
          documentId: "doc-999",
          text: "Knowledge compounds when revisited.",
          note: "Core recall principle",
        },
      },
    ]);
    expect(result).toEqual({
      documentId: "doc-999",
      title: "Second Brain Notes",
      portalUrl: "https://app.almetia.com/documents/doc-999",
      highlightId: "hl-777",
      highlightDeduplicated: false,
    });
  });

  test("clips an open YouTube tab title and visible transcript via /v1/documents/attach-transcript without timedtext scraping [criterion:B26-UI-1]", async () => {
    expect(
      isYouTubeVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10"),
    ).toBe(true);
    expect(isYouTubeVideoUrl("https://youtu.be/dQw4w9WgXcQ")).toBe(true);
    expect(isYouTubeVideoUrl("https://example.com/watch?v=dQw4w9WgXcQ")).toBe(
      false,
    );
    expect(cleanYouTubeTabTitle("(2) Memory Systems - YouTube")).toBe(
      "Memory Systems",
    );

    const requests: { url: string; body: unknown }[] = [];
    const fakeFetch: FetchLike = async (input, init) => {
      const parsedBody: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url: input, body: parsedBody });
      if (input.endsWith("/v1/documents/save-url")) {
        return new Response(
          JSON.stringify({
            document: {
              id: "doc-yt-1",
              title: "Memory Systems",
              canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
              readingStatus: "inbox",
              fetchStatus: "ready",
            },
            captureEventId: "75691876-1111-4111-8111-111111111111",
            jobQueued: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          documentId: "doc-yt-1",
          snapshotId: "snap-yt-1",
          format: "txt",
          cueCount: 2,
          wordCount: 8,
          chunksCreated: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const result = await clipPageAndOptionalHighlight(
      BASE_CONFIG,
      {
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=track",
        title: "(1) Memory Systems - YouTube",
        transcriptText: "[00:05] First idea.\n[00:12] Second idea.",
      },
      fakeFetch,
    );

    expect(requests.some((req) => req.url.includes("timedtext"))).toBe(false);
    expect(requests).toEqual([
      {
        url: "https://api.almetia.com/v1/documents/save-url",
        body: {
          url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=track",
          title: "Memory Systems",
        },
      },
      {
        url: "https://api.almetia.com/v1/documents/attach-transcript",
        body: {
          documentId: "doc-yt-1",
          transcript: "[00:05] First idea.\n[00:12] Second idea.",
          format: "auto",
          source: "clipper",
        },
      },
    ]);
    expect(result).toMatchObject({ transcriptAttached: true });
  });

  test("submits page_as_seen via /v1/captures/page, looks up saved URLs, manages Projects, creates Standalone Highlights, and classifies 401/402 errors", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const captureEventId = "22222222-2222-4222-8222-222222222222";
    const uploadId = "33333333-3333-4333-8333-333333333333";
    const calls: { url: string; method: string; body: unknown }[] = [];

    const fakeFetch: FetchLike = async (url, init) => {
      const body: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init?.method ?? "GET", body });

      if (url.endsWith("/v1/captures/page")) {
        return new Response(
          JSON.stringify({
            captureEventId,
            documentId: null,
            uploadId,
            mode: "page_as_seen",
            duplicate: false,
            jobQueued: true,
            resolvedToInbox: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/documents?url=")) {
        return new Response(
          JSON.stringify({
            documents: [
              {
                id: "doc-found",
                title: "Saved Essay",
                canonicalUrl: "https://example.invalid/essay",
                readingStatus: "inbox",
                fetchStatus: "ready",
              },
            ],
            nextCursor: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/projects") && (init?.method ?? "GET") === "GET") {
        return new Response(
          JSON.stringify({
            projects: [{ id: projectId, name: "Research", status: "active" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/projects") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            project: { id: projectId, name: "New Topic", status: "active" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/highlights/standalone")) {
        return new Response(
          JSON.stringify({
            highlight: {
              id: "sh-1",
              text: "Standalone passage",
              note: "Note",
            },
            deduplicated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected ${url}`);
    };

    const captured = await captureActivePage(
      BASE_CONFIG,
      {
        url: "https://example.invalid/essay/",
        title: "Saved Essay",
        mode: "page_as_seen",
        html: "<article><p>Body</p></article>",
        projectId,
        idempotencyKey: "ext:test-1",
      },
      fakeFetch,
    );
    expect(captured.captureEventId).toBe(captureEventId);
    expect(captured.mode).toBe("page_as_seen");
    expect(captured.uploadId).toBe(uploadId);

    const found = await findDocumentByUrl(
      BASE_CONFIG,
      "https://example.invalid/essay/",
      fakeFetch,
    );
    expect(found?.id).toBe("doc-found");

    expect(await listProjects(BASE_CONFIG, fakeFetch)).toEqual([
      { id: projectId, name: "Research", status: "active" },
    ]);
    expect(
      await createProject(BASE_CONFIG, { name: "New Topic" }, fakeFetch),
    ).toEqual({ id: projectId, name: "New Topic", status: "active" });

    const standalone = await createStandaloneHighlight(
      BASE_CONFIG,
      {
        text: "Standalone passage",
        note: "Note",
        attributedUrl: "https://example.invalid/essay/",
        projectId,
      },
      fakeFetch,
    );
    expect(standalone.highlight.id).toBe("sh-1");

    let caughtError: unknown;
    try {
      await listProjects(
        BASE_CONFIG,
        async () =>
          new Response(JSON.stringify({ message: "Lapsed Space" }), {
            status: 402,
            headers: { "content-type": "application/json" },
          }),
      );
    } catch (err) {
      caughtError = err;
    }
    expect(caughtError instanceof ExtensionApiError).toBe(true);
    if (caughtError instanceof ExtensionApiError) {
      expect(caughtError.isLapsedError).toBe(true);
      expect(caughtError.isAuthError).toBe(false);
    }
    expect(calls.length).toBe(5);
  });

  test("createStandaloneHighlight emits schema-valid provenance and omits non-http attributedUrl", async () => {
    const bodies: unknown[] = [];
    const fakeFetch: FetchLike = async (_url, init) => {
      bodies.push(
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      );
      return new Response(
        JSON.stringify({
          highlight: { id: "sh-valid", text: "Passage", note: null },
          deduplicated: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    await createStandaloneHighlight(
      BASE_CONFIG,
      {
        text: "Direct capture passage",
        attributedUrl: "https://example.invalid/post",
      },
      fakeFetch,
    );
    await createStandaloneHighlight(
      BASE_CONFIG,
      {
        text: "Local file passage",
        attributedUrl: "file:///Users/demo/notes.html",
      },
      fakeFetch,
    );

    const parsedWeb = StandaloneHighlightCreateInputSchema.parse(bodies[0]);
    expect(parsedWeb.provenance).toBe("verified");
    expect(parsedWeb.attributedUrl).toBe("https://example.invalid/post");

    const parsedLocal = StandaloneHighlightCreateInputSchema.parse(bodies[1]);
    expect(parsedLocal.attributedUrl).toBeUndefined();
  });

  test("clipPageAndOptionalHighlight omits projectId when null so Inbox YouTube saves satisfy SaveUrlInputSchema", async () => {
    const bodies: unknown[] = [];
    const fakeFetch: FetchLike = async (_url, init) => {
      bodies.push(
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      );
      return new Response(
        JSON.stringify({
          document: {
            id: "doc-yt-inbox",
            title: "Talk",
            canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            readingStatus: "inbox",
            fetchStatus: "ready",
          },
          captureEventId: "75691876-1111-4111-8111-111111111111",
          jobQueued: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    await clipPageAndOptionalHighlight(
      BASE_CONFIG,
      {
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        title: "Talk - YouTube",
        projectId: null,
      },
      fakeFetch,
    );

    const parsed = SaveUrlInputSchema.parse(bodies[0]);
    expect(parsed.projectId).toBeUndefined();
  });

  test("getDocumentDetail parses server projects array from /v1/documents/detail", async () => {
    const detail = await getDocumentDetail(
      BASE_CONFIG,
      "11111111-1111-4111-8111-111111111111",
      async () =>
        new Response(
          JSON.stringify({
            document: {
              id: "11111111-1111-4111-8111-111111111111",
              title: "Saved Essay",
              canonicalUrl: "https://example.invalid/essay",
              readingStatus: "inbox",
              fetchStatus: "ready",
            },
            highlights: [],
            projects: [
              {
                id: "22222222-2222-4222-8222-222222222222",
                name: "Research",
                status: "active",
              },
            ],
            projectIds: ["22222222-2222-4222-8222-222222222222"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    expect(detail.projects).toEqual([
      {
        id: "22222222-2222-4222-8222-222222222222",
        name: "Research",
        status: "active",
      },
    ]);
  });

  test("rejects non-http(s) URLs in ExtensionConfigSchema and ExtensionRuntimeMessageSchema", () => {
    expect(
      ExtensionConfigSchema.safeParse({
        apiBaseUrl: "javascript:alert(1)",
        token: "alm_pat_test",
      }).success,
    ).toBe(false);
    expect(
      ExtensionConfigSchema.safeParse({
        apiBaseUrl: "https://api.almetia.com",
        portalBaseUrl: "file:///etc/passwd",
        token: "alm_pat_test",
      }).success,
    ).toBe(false);
    expect(
      ExtensionRuntimeMessageSchema.safeParse({
        type: "almetia:authenticate",
        apiBaseUrl: "javascript:alert(1)",
      }).success,
    ).toBe(false);
  });
});
