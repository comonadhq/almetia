import { describe, expect, test } from "bun:test";
import {
  createApiClient,
  fetchSpaceMe,
  fetchTriageQueue,
  formatSpaceInboxAddress,
  rotateSpaceInboxSlug,
  searchBrain,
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
});
