import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  buildMcpConfigSnippet,
  createApiClient,
  createApiToken,
  fetchSpaceMe,
  fetchTriageQueue,
  formatSpaceInboxAddress,
  listApiTokens,
  retryDocumentCache,
  revokeApiToken,
  rotateSpaceInboxSlug,
  searchBrain,
  submitRecallReview,
} from "./api";
import { parseClozeFront } from "./cloze";

describe("@almetia/app client helpers", () => {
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

  test("sends Bearer auth and parses typed REST /v1 responses", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const client = createApiClient({
      baseUrl: "http://127.0.0.1:3602",
      token: "alm_pat_test_123",
      fetchFn: async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({ url, auth: headers.get("authorization") });
        if (url.includes("/v1/documents")) {
          return new Response(
            JSON.stringify({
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
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ query: "metis", scope: "evergreen", hits: [] }),
          { status: 200 },
        );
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
    expect(calls[0]?.url).toBe(
      "http://127.0.0.1:3602/v1/documents?readingStatus=inbox",
    );
    expect(calls[1]?.url).toBe(
      "http://127.0.0.1:3602/v1/brain/search?query=metis&scope=evergreen&limit=12",
    );
  });

  test("fetches Space metadata and formats the personal inbox.almetia.com address", async () => {
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url) => {
        expect(url).toBe("https://api.almetia.com/v1/space/me");
        return new Response(
          JSON.stringify({
            id: "space-1",
            ownerId: "user-1",
            name: "Personal",
            inboxSlug: "k7m9p2q4x8",
            plan: "personal",
            createdAt: "2026-11-29T12:00:00.000Z",
          }),
          { status: 200 },
        );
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
        new Response(
          JSON.stringify({
            id: "space-2",
            ownerId: "user-2",
            name: null,
            inboxSlug: "k7m9p2q4x8",
            plan: "personal",
            createdAt: "2026-11-29T12:00:00.000Z",
          }),
          { status: 200 },
        ),
    });
    const unnamedSpace = await fetchSpaceMe(nullNameClient);
    expect(unnamedSpace.name).toBeNull();

    const rotateClient = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        expect(url).toBe("https://api.almetia.com/v1/space/rotate-inbox-slug");
        expect(init?.method).toBe("POST");
        return new Response(
          JSON.stringify({
            id: "space-1",
            inboxSlug: "m4n6p8q2r9",
            inboxSlugRotatedAt: "2026-11-29T19:20:00.000Z",
          }),
          { status: 200 },
        );
      },
    });
    const rotated = await rotateSpaceInboxSlug(rotateClient);
    expect(formatSpaceInboxAddress(rotated.inboxSlug)).toBe(
      "m4n6p8q2r9@inbox.almetia.com",
    );
  });

  test("manages Personal Access Tokens and formats MCP config snippet", async () => {
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/tokens") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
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
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v1/space/tokens/revoke")) {
          return new Response(
            JSON.stringify({
              id: "tok-1",
              revokedAt: "2026-11-29T19:55:00.000Z",
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ tokens: [] }), { status: 200 });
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

  test("retryDocumentCache posts documentId and parses pending response", async () => {
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        expect(url).toBe("https://api.almetia.com/v1/documents/retry-cache");
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(JSON.stringify({ documentId: "doc-1" }));
        return new Response(
          JSON.stringify({
            document: {
              id: "doc-1",
              fetchStatus: "pending",
              fetchError: null,
              fetchAttempts: 1,
            },
            jobQueued: true,
            idempotencyKey: "key-retry-2",
          }),
          { status: 200 },
        );
      },
    });

    const retried = await retryDocumentCache(client, "doc-1");
    expect(retried.document.fetchStatus).toBe("pending");
    expect(retried.jobQueued).toBe(true);
    expect(retried.idempotencyKey).toBe("key-retry-2");
  });

  test("sends UUID eventId and ISO reviewedAt on recall review submissions", async () => {
    const sentBodies: unknown[] = [];
    const client = createApiClient({
      baseUrl: "https://api.almetia.com",
      token: "jwt-test",
      fetchFn: async (url, init) => {
        expect(url).toBe("https://api.almetia.com/v1/recall/review");
        expect(init?.method).toBe("POST");
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : {};
        sentBodies.push(body);
        return new Response(
          JSON.stringify({
            card: {
              id: "11111111-1111-4111-8111-111111111111",
              dueAt: "2026-12-01T12:00:00.000Z",
              reps: 1,
            },
            reviewLogId: "99999999-9999-4999-8999-999999999999",
          }),
          { status: 200 },
        );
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
});
