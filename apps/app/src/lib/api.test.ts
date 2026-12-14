import { describe, expect, test } from "bun:test";
import { encodeLibrarySearchCursor } from "@almetia/schemas";
import superjson from "superjson";
import { z } from "zod";
import {
  addProjectItems,
  ApiClientError,
  buildMcpConfigSnippet,
  createApiClient,
  createApiToken,
  createHighlight,
  createProject,
  createStandaloneHighlight,
  deleteDocument,
  deleteProject,
  fetchRelatedHighlights,
  fetchSpaceMe,
  fetchTriageQueue,
  formatSpaceInboxAddress,
  listApiTokens,
  listHighlights,
  listProjects,
  loadProjectDetail,
  mapTrpcError,
  removeProjectItems,
  retryDocumentCache,
  revokeApiToken,
  rotateSpaceInboxSlug,
  searchLibrary,
  submitRecallReview,
  updateProject,
  updateStandaloneHighlight,
} from "./api";
import { parseClozeFront } from "./cloze";

function trpcOkResponse(data: unknown): Response {
  return new Response(
    JSON.stringify({ result: { data: superjson.serialize(data) } }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

function trpcErrorResponse(
  code: number,
  httpStatus: number,
  trpcCode: string,
  message: string,
  extraData?: Record<string, unknown>,
): Response {
  return new Response(
    JSON.stringify({
      error: superjson.serialize({
        code,
        message,
        data: { code: trpcCode, httpStatus, ...extraData },
      }),
    }),
    {
      status: httpStatus,
      headers: { "content-type": "application/json" },
    },
  );
}

function readTrpcInput(url: string, init?: RequestInit): unknown {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET") {
    const parsedUrl = new URL(url);
    const rawInput = parsedUrl.searchParams.get("input");
    if (rawInput === null) return undefined;
    return superjson.parse(rawInput);
  }
  const body = typeof init?.body === "string" ? init.body : "{}";
  return superjson.parse(body);
}

describe("@almetia/app client helpers [control:portal-trpc-client]", () => {
  test("parses Cloze front segments cleanly without dropping surrounding prose", () => {
    const parts = parseClozeFront(
      "In Greek thought, {{c1::metis}} pairs foresight with {{c2::craft}}.",
    );
    expect(parts).toEqual([
      { kind: "text", text: "In Greek thought, " },
      { kind: "cloze", text: "metis" },
      { kind: "text", text: " pairs foresight with " },
      { kind: "cloze", text: "craft" },
      { kind: "text", text: "." },
    ]);
  });

  test("sends Bearer auth and targets /trpc with zero /v1 requests", async () => {
    const calls: { url: string; auth: string | null; input: unknown }[] = [];
    const client = createApiClient({
      baseUrl: "http://127.0.0.1:3602",
      token: "alm_pat_test_123",
      fetchFn: async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          auth: headers.get("authorization"),
          input: readTrpcInput(url, init),
        });
        if (url.includes("/trpc/documents.list")) {
          return trpcOkResponse({
            documents: [
              {
                id: "11111111-1111-4111-8111-111111111111",
                spaceId: "22222222-2222-4222-8222-222222222222",
                kind: "web",
                title: "On Metis",
                author: null,
                canonicalUrl: "https://almetia.com/metis",
                readingStatus: "inbox",
                brainStatus: "none",
                fetchStatus: "ready",
                createdAt: "2026-11-29T12:00:00.000Z",
                updatedAt: "2026-11-29T12:00:00.000Z",
              },
            ],
          });
        }
        return trpcOkResponse({
          query: "metis",
          requestedMode: "hybrid",
          effectiveMode: "hybrid",
          hits: [],
          nextCursor: null,
        });
      },
    });

    const queue = await fetchTriageQueue(client, { readingStatus: "inbox" });
    expect(queue.documents.length).toBe(1);
    expect(queue.documents[0]?.title).toBe("On Metis");

    const search = await searchLibrary(client, { query: "metis" });
    expect(search.effectiveMode).toBe("hybrid");
    expect(calls[0]?.auth).toBe("Bearer alm_pat_test_123");
    expect(
      calls[0]?.url.startsWith("http://127.0.0.1:3602/trpc/documents.list"),
    ).toBe(true);
    expect(calls[0]?.input).toEqual({ readingStatus: "inbox" });
    expect(
      calls[1]?.url.startsWith("http://127.0.0.1:3602/trpc/library.search"),
    ).toBe(true);
    expect(calls[1]?.input).toEqual({ query: "metis" });
    for (const call of calls) {
      expect(call.url).not.toContain("/v1/");
    }
  });

  test("maps tRPC HTTP errors to ApiClientError with exact status and message [control:portal-trpc-errors]", async () => {
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async () =>
        trpcErrorResponse(-32009, 409, "CONFLICT", "Event id conflict"),
    });

    let caught: unknown;
    try {
      await fetchSpaceMe(client);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiClientError);
    if (caught instanceof ApiClientError) {
      expect(caught.status).toBe(409);
      expect(caught.message).toBe("Event id conflict");
    }

    const fallback = mapTrpcError(new Error("Network down"));
    expect(fallback).toBeInstanceOf(ApiClientError);
    expect(fallback.status).toBe(500);
    expect(fallback.message).toBe("Network down");

    for (const [status, contentType, body] of [
      [401, "text/plain", "Unauthorized"],
      [409, "application/json", '{"message":"Conflict without tRPC envelope"}'],
      [502, "text/html", "<html><body>Bad Gateway</body></html>"],
    ] as const) {
      const nonJsonClient = createApiClient({
        baseUrl: "https://api.almetia.com",
        token: "jwt-test",
        fetchFn: async () =>
          new Response(body, {
            status,
            headers: { "content-type": contentType },
          }),
      });
      let nonJsonErr: unknown;
      try {
        await fetchSpaceMe(nonJsonClient);
      } catch (error) {
        nonJsonErr = error;
      }
      expect(nonJsonErr).toBeInstanceOf(ApiClientError);
      if (nonJsonErr instanceof ApiClientError) {
        expect(nonJsonErr.status).toBe(status);
        expect(nonJsonErr.message).toBe(body);
      }
    }
  });

  test("createHighlight accepts server response without locationStart", async () => {
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        expect(url).toBe("https://api.almetia.com/trpc/highlights.create");
        expect(init?.method).toBe("POST");
        return trpcOkResponse({
          highlight: {
            id: "hl-1",
            documentId: "doc-1",
            text: "A saved passage",
            note: null,
            color: "yellow",
            createdAt: "2026-11-30T10:00:00.000Z",
          },
          deduplicated: false,
          recallCardCreated: true,
        });
      },
    });
    const created = await createHighlight(client, {
      documentId: "doc-1",
      text: "A saved passage",
      color: "yellow",
    });
    expect(created.highlight.id).toBe("hl-1");
    expect(created.highlight.locationStart).toBeNull();
    expect(created.recallCardCreated).toBe(true);
  });

  test("fetches Space metadata and rotates inbox slug over /trpc", async () => {
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url) => {
        expect(url.startsWith("https://api.almetia.com/trpc/space.me")).toBe(
          true,
        );
        return trpcOkResponse({
          id: "space-1",
          ownerId: "user-1",
          name: "Personal",
          inboxSlug: "k7m9p2q4x8",
          inboxSlugRotatedAt: null,
          plan: "personal",
          createdAt: "2026-11-29T12:00:00.000Z",
        });
      },
    });

    const space = await fetchSpaceMe(client);
    expect(space.inboxSlug).toBe("k7m9p2q4x8");
    expect(formatSpaceInboxAddress(space.inboxSlug)).toBe(
      "k7m9p2q4x8@inbox.almetia.com",
    );

    const nullNameClient = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async () =>
        trpcOkResponse({
          id: "space-2",
          ownerId: "user-2",
          name: null,
          inboxSlug: "k7m9p2q4x8",
          inboxSlugRotatedAt: null,
          plan: "personal",
          createdAt: "2026-11-29T12:00:00.000Z",
        }),
    });
    const unnamedSpace = await fetchSpaceMe(nullNameClient);
    expect(unnamedSpace.name).toBeNull();

    const rotateClient = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        expect(url).toBe("https://api.almetia.com/trpc/space.rotateInboxSlug");
        expect(init?.method).toBe("POST");
        return trpcOkResponse({
          id: "space-1",
          inboxSlug: "m4n6p8q2r9",
          inboxSlugRotatedAt: "2026-11-29T19:20:00.000Z",
        });
      },
    });
    const rotated = await rotateSpaceInboxSlug(rotateClient);
    expect(formatSpaceInboxAddress(rotated.inboxSlug)).toBe(
      "m4n6p8q2r9@inbox.almetia.com",
    );
  });

  test("manages Personal Access Tokens over /trpc and formats MCP config snippet", async () => {
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        expect(url).toContain("/trpc/space.");
        if (
          url.includes("/trpc/space.createToken") &&
          init?.method === "POST"
        ) {
          return trpcOkResponse({
            token: {
              id: "tok-1",
              name: "Claude MCP",
              scopes: ["space:read", "brain:read"],
              expiresAt: null,
              revokedAt: null,
              lastUsedAt: null,
              createdAt: "2026-11-29T19:50:00.000Z",
            },
            rawToken: "alm_pat_demo_123",
          });
        }
        if (url.includes("/trpc/space.revokeToken")) {
          return trpcOkResponse({
            id: "tok-1",
            revokedAt: "2026-11-29T19:55:00.000Z",
          });
        }
        return trpcOkResponse({ tokens: [] });
      },
    });

    const created = await createApiToken(client, {
      name: "Claude MCP",
      scopes: ["space:read", "brain:read"],
      expiresInDays: null,
    });
    expect(created.rawToken).toBe("alm_pat_demo_123");
    const listed = await listApiTokens(client);
    expect(listed.tokens).toEqual([]);
    const revoked = await revokeApiToken(client, "tok-1");
    expect(revoked.id).toBe("tok-1");

    const snippet = buildMcpConfigSnippet(
      created.rawToken,
      "https://api.almetia.com",
    );
    expect(JSON.parse(snippet)).toEqual({
      mcpServers: {
        almetia: {
          url: "https://api.almetia.com/mcp",
          headers: {
            Authorization: "Bearer alm_pat_demo_123",
          },
        },
      },
    });
  });

  test("retryDocumentCache calls /trpc/documents.retryCache with documentId", async () => {
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        expect(url).toBe("https://api.almetia.com/trpc/documents.retryCache");
        expect(init?.method).toBe("POST");
        expect(readTrpcInput(url, init)).toEqual({ documentId: "doc-1" });
        return trpcOkResponse({
          document: {
            id: "doc-1",
            spaceId: "space-1",
            title: "Cached doc",
            canonicalUrl: "https://example.com",
            fetchStatus: "pending",
            fetchError: null,
            fetchAttempts: 1,
          },
          jobQueued: true,
          idempotencyKey: "key-retry-2",
        });
      },
    });

    const retried = await retryDocumentCache(client, "doc-1");
    expect(retried.document.fetchStatus).toBe("pending");
    expect(retried.jobQueued).toBe(true);
    expect(retried.idempotencyKey).toBe("key-retry-2");
  });

  test("sends UUID eventId and ISO reviewedAt on /trpc/recall.submitReview retries [control:portal-trpc-review-retry]", async () => {
    const sentBodies: unknown[] = [];
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        expect(url).toBe("https://api.almetia.com/trpc/recall.submitReview");
        expect(init?.method).toBe("POST");
        sentBodies.push(readTrpcInput(url, init));
        return trpcOkResponse({
          card: {
            id: "11111111-1111-4111-8111-111111111111",
            dueAt: "2026-12-01T12:00:00.000Z",
            reps: 1,
          },
          reviewLogId: "99999999-9999-4999-8999-999999999999",
          eventId: "22222222-2222-4222-8222-222222222222",
          deduplicated: false,
        });
      },
    });

    const PayloadSchema = z.object({
      cardId: z.uuid(),
      rating: z.number(),
      eventId: z.uuid(),
      reviewedAt: z.iso.datetime(),
    });

    await submitRecallReview(client, {
      cardId: "11111111-1111-4111-8111-111111111111",
      rating: 3,
    });
    await submitRecallReview(client, {
      cardId: "11111111-1111-4111-8111-111111111111",
      rating: 4,
    });

    const fixedEventId = "22222222-2222-4222-8222-222222222222";
    const fixedReviewedAt = "2026-11-29T12:00:00.000Z";
    await submitRecallReview(client, {
      cardId: "11111111-1111-4111-8111-111111111111",
      rating: 2,
      eventId: fixedEventId,
      reviewedAt: fixedReviewedAt,
    });

    const first = PayloadSchema.parse(sentBodies[0]);
    const second = PayloadSchema.parse(sentBodies[1]);
    const third = PayloadSchema.parse(sentBodies[2]);

    expect(first.eventId).not.toBe(second.eventId);
    expect(third).toEqual({
      cardId: "11111111-1111-4111-8111-111111111111",
      rating: 2,
      eventId: fixedEventId,
      reviewedAt: fixedReviewedAt,
    });
  });

  test("manages Projects and memberships over typed /trpc and rejects invalid IDs with 404", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const documentId = "22222222-2222-4222-8222-222222222222";
    const highlightId = "33333333-3333-4333-8333-333333333333";
    const summary = {
      id: projectId,
      spaceId: "44444444-4444-4444-8444-444444444444",
      name: "Ancient Philosophy",
      descriptionMarkdown: "Notes on metis and craft.",
      status: "active",
      documentCount: 1,
      highlightCount: 1,
      noteCount: 0,
      syncSeq: 12,
      syncXid: 4,
      createdAt: "2026-11-30T10:00:00.000Z",
      updatedAt: "2026-11-30T10:05:00.000Z",
    };

    const calls: { url: string; input: unknown }[] = [];
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        calls.push({ url, input: readTrpcInput(url, init) });
        if (url.includes("/trpc/projects.create")) {
          return trpcOkResponse({ project: summary });
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOkResponse({ projects: [summary] });
        }
        if (url.includes("/trpc/projects.get")) {
          return trpcOkResponse({
            project: summary,
            documents: [
              {
                id: documentId,
                title: "Seeing Like a State",
                author: "James C. Scott",
                kind: "book",
                readingStatus: "archived",
                brainStatus: "evergreen",
                fetchStatus: "ready",
                updatedAt: "2026-11-30T10:01:00.000Z",
              },
            ],
            highlights: [
              {
                id: highlightId,
                documentId: null,
                documentTitle: "Metis Essay",
                text: "Practical craft resists rigid standardization.",
                note: null,
                color: "amber",
                locationStart: null,
                isFavorite: false,
                membership: "explicit",
                createdAt: "2026-11-30T10:02:00.000Z",
              },
            ],
            notes: [],
          });
        }
        if (url.includes("/trpc/projects.update")) {
          return trpcOkResponse({
            project: { ...summary, status: "archived" },
          });
        }
        if (url.includes("/trpc/projects.addItems")) {
          return trpcOkResponse({
            projectId,
            addedCount: 1,
            alreadyPresentCount: 0,
          });
        }
        if (url.includes("/trpc/projects.removeItems")) {
          return trpcOkResponse({ projectId, removedCount: 1 });
        }
        if (url.includes("/trpc/projects.delete")) {
          return trpcOkResponse({
            id: projectId,
            deletedAt: "2026-11-30T10:10:00.000Z",
            removedMembershipCount: 2,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const created = await createProject(client, {
      name: "Ancient Philosophy",
      descriptionMarkdown: "Notes on metis and craft.",
    });
    expect(created.project.id).toBe(projectId);

    const listed = await listProjects(client, { status: "active", limit: 20 });
    expect(listed.projects.length).toBe(1);

    const detail = await loadProjectDetail(client, projectId);
    expect(detail.documents[0]?.id).toBe(documentId);
    expect(detail.highlights[0]?.membership).toBe("explicit");
    expect(detail.highlights[0]?.documentId).toBeNull();

    const added = await addProjectItems(client, {
      projectId,
      items: [{ kind: "highlight", highlightId }],
    });
    expect(added.addedCount).toBe(1);

    const removed = await removeProjectItems(client, {
      projectId,
      items: [{ kind: "highlight", highlightId }],
    });
    expect(removed.removedCount).toBe(1);

    const updated = await updateProject(client, {
      id: projectId,
      status: "archived",
    });
    expect(updated.project.status).toBe("archived");

    const deleted = await deleteProject(client, projectId);
    expect(deleted.removedMembershipCount).toBe(2);

    for (const call of calls) {
      expect(call.url).toContain("/trpc/projects.");
      expect(call.url).not.toContain("/v1/");
    }

    let invalidErr: unknown;
    try {
      await loadProjectDetail(client, "not-a-uuid");
    } catch (error) {
      invalidErr = error;
    }
    expect(invalidErr).toBeInstanceOf(ApiClientError);
    if (invalidErr instanceof ApiClientError) {
      expect(invalidErr.status).toBe(404);
    }
  });

  test("preserves 409 target_conflict reason and existingHighlightId on Standalone Highlight mutations", async () => {
    const existingId = "55555555-5555-4555-8555-555555555555";
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        if (url.includes("/trpc/highlights.createStandalone")) {
          return trpcErrorResponse(
            -32009,
            409,
            "CONFLICT",
            "A Standalone Highlight with matching text already exists with different attributes",
            {
              reason: "target_conflict",
              existingHighlightId: existingId,
            },
          );
        }
        if (url.includes("/trpc/highlights.updateStandalone")) {
          expect(readTrpcInput(url, init)).toEqual({
            id: existingId,
            provenance: "verified",
            attributedTo: "Seneca",
          });
          return trpcOkResponse({
            highlight: {
              id: existingId,
              documentId: null,
              text: "Luck is what happens when preparation meets opportunity.",
              note: "Updated reflection",
              color: "amber",
              locationStart: null,
              provenance: "verified",
              attributedTo: "Seneca",
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              createdAt: "2026-11-30T10:15:00.000Z",
            },
          });
        }
        if (url.includes("/trpc/highlights.list")) {
          expect(readTrpcInput(url, init)).toEqual({
            origin: "standalone",
            provenance: "verified",
            limit: 25,
          });
          return trpcOkResponse({
            highlights: [
              {
                id: existingId,
                documentId: null,
                text: "Luck is what happens when preparation meets opportunity.",
                note: "Updated reflection",
                color: "amber",
                locationStart: null,
                provenance: "verified",
                attributedTo: "Seneca",
                attributedWork: null,
                attributedUrl: null,
                attributedLocator: null,
                convertedFromDocumentId: null,
                anchor: null,
                isFavorite: false,
                createdAt: "2026-11-30T10:15:00.000Z",
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    let caught: unknown;
    try {
      await createStandaloneHighlight(client, {
        text: "Luck is what happens when preparation meets opportunity.",
        provenance: "secondhand",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiClientError);
    if (caught instanceof ApiClientError) {
      expect(caught.status).toBe(409);
      expect(caught.reason).toBe("target_conflict");
      expect(caught.existingHighlightId).toBe(existingId);
    }

    const updated = await updateStandaloneHighlight(client, {
      id: existingId,
      provenance: "verified",
      attributedTo: "Seneca",
    });
    expect(updated.highlight.provenance).toBe("verified");
    expect(updated.highlight.documentId).toBeNull();

    const listed = await listHighlights(client, {
      origin: "standalone",
      provenance: "verified",
      limit: 25,
    });
    expect(listed.highlights[0]?.attributedTo).toBe("Seneca");
  });

  test("searchLibrary forwards filters, mode, cursor, and AbortSignal to library.search and parses LibrarySearchOutput; related highlights and document deletion stay nullable", async () => {
    const projectId = "66666666-6666-4666-8666-666666666666";
    const documentId = "77777777-7777-4777-8777-777777777777";
    const highlightId = "88888888-8888-4888-8888-888888888888";
    const cursor = encodeLibrarySearchCursor({
      version: 1,
      fingerprint: "fp-1",
      effectiveMode: "lexical",
      score: 0.5,
      kind: "highlight",
      id: highlightId,
    });
    const controller = new AbortController();
    const signals: (AbortSignal | null | undefined)[] = [];
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        if (url.includes("/trpc/library.search")) {
          signals.push(init?.signal);
          expect(readTrpcInput(url, init)).toEqual({
            query: "metis",
            mode: "lexical",
            types: ["document", "highlight"],
            projectIds: [projectId],
            readingStatuses: ["inbox", "later", "archived", "discarded"],
            brainStatuses: ["evergreen"],
            highlightOrigin: "standalone",
            highlightProvenance: "verified",
            limit: 10,
            cursor,
          });
          return trpcOkResponse({
            query: "metis",
            requestedMode: "lexical",
            effectiveMode: "lexical",
            hits: [
              {
                kind: "highlight",
                id: highlightId,
                title: null,
                snippet: "<mark>metis</mark> is cunning intelligence",
                snippetMasked: false,
                matchedIn: ["highlight"],
                sources: ["fts"],
                score: 0.42,
                appUrl: null,
                citation: {
                  kind: "highlight",
                  highlightId,
                  documentId: null,
                  documentTitle: null,
                  documentAuthor: null,
                  canonicalUrl: null,
                  locationStart: null,
                  locationEnd: null,
                  chapter: null,
                  anchor: null,
                  provenance: "verified",
                  attributedTo: null,
                  attributedWork: null,
                  attributedUrl: null,
                  attributedLocator: null,
                  projectIds: [projectId],
                },
              },
            ],
            nextCursor: null,
          });
        }
        if (url.includes("/trpc/brain.relatedHighlights")) {
          return trpcOkResponse({
            documentId,
            related: [
              {
                highlightId: "88888888-8888-4888-8888-888888888888",
                documentId: null,
                documentTitle: null,
                documentAuthor: null,
                sourceKind: null,
                text: "Standalone insight without an attached Document.",
                note: null,
                score: 0.91,
                sources: ["fts"],
              },
            ],
          });
        }
        if (url.includes("/trpc/documents.delete")) {
          expect(readTrpcInput(url, init)).toEqual({ documentId });
          return trpcOkResponse({
            documentId,
            deletedAt: "2026-11-30T10:20:00.000Z",
            convertedHighlightCount: 1,
            convertedHighlightIds: ["88888888-8888-4888-8888-888888888888"],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const searched = await searchLibrary(
      client,
      {
        query: "metis",
        mode: "lexical",
        types: ["document", "highlight"],
        projectIds: [projectId],
        readingStatuses: ["inbox", "later", "archived", "discarded"],
        brainStatuses: ["evergreen"],
        highlightOrigin: "standalone",
        highlightProvenance: "verified",
        limit: 10,
        cursor,
      },
      { signal: controller.signal },
    );
    expect(signals).toEqual([controller.signal]);
    expect(searched.hits.map((hit) => [hit.kind, hit.id, hit.snippet])).toEqual(
      [
        [
          "highlight",
          highlightId,
          "<mark>metis</mark> is cunning intelligence",
        ],
      ],
    );
    expect(searched.nextCursor).toBeNull();

    await expect(
      searchLibrary(
        createApiClient({
          baseUrl: "https://api.almetia.com",
          token: "jwt-test",
          fetchFn: async () =>
            trpcOkResponse({ query: "metis", scope: "evergreen", hits: [] }),
        }),
        { query: "metis" },
      ),
    ).rejects.toBeInstanceOf(z.ZodError);

    const related = await fetchRelatedHighlights(client, { documentId });
    expect(related.related[0]?.documentId).toBeNull();
    expect(related.related[0]?.documentTitle).toBeNull();

    const deleted = await deleteDocument(client, documentId);
    expect(deleted.convertedHighlightCount).toBe(1);
  });

  test("enforces compile-time AppRouter contract on the typed tRPC client [control:portal-trpc-typecheck]", () => {
    const client = createApiClient({
      baseUrl: "http://127.0.0.1:3602",
      token: "jwt-test",
    });
    const assertRouterContract = () => {
      // @ts-expect-error readingStatus must match TriageState enum from AppRouter
      void client.trpc.documents.list.query({ readingStatus: "not_a_state" });
    };
    expect(typeof assertRouterContract).toBe("function");
  });
});
