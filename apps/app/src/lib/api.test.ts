import { describe, expect, test } from "bun:test";
import superjson from "superjson";
import { z } from "zod";
import {
  ApiClientError,
  buildMcpConfigSnippet,
  createApiClient,
  createApiToken,
  createHighlight,
  fetchSpaceMe,
  fetchTriageQueue,
  formatSpaceInboxAddress,
  listApiTokens,
  mapTrpcError,
  retryDocumentCache,
  revokeApiToken,
  rotateSpaceInboxSlug,
  searchBrain,
  submitRecallReview,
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
): Response {
  return new Response(
    JSON.stringify({
      error: superjson.serialize({
        code,
        message,
        data: { code: trpcCode, httpStatus },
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
        return trpcOkResponse({ query: "metis", scope: "evergreen", hits: [] });
      },
    });

    const queue = await fetchTriageQueue(client, { readingStatus: "inbox" });
    expect(queue.documents.length).toBe(1);
    expect(queue.documents[0]?.title).toBe("On Metis");

    const search = await searchBrain(client, {
      query: "metis",
      scope: "evergreen",
    });
    expect(search.scope).toBe("evergreen");
    expect(calls[0]?.auth).toBe("Bearer alm_pat_test_123");
    expect(
      calls[0]?.url.startsWith("http://127.0.0.1:3602/trpc/documents.list"),
    ).toBe(true);
    expect(calls[0]?.input).toEqual({ readingStatus: "inbox" });
    expect(
      calls[1]?.url.startsWith("http://127.0.0.1:3602/trpc/brain.search"),
    ).toBe(true);
    expect(calls[1]?.input).toEqual({
      query: "metis",
      scope: "evergreen",
      limit: 12,
    });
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
