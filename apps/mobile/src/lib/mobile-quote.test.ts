import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PinTodayQuoteInputSchema, type TodayQuote } from "@almetia/schemas";
import {
  clearMobileTodayQuote,
  createMobileQuoteController,
  fetchMobileTodayQuote,
  pinMobileTodayQuote,
  resolveMobileTodayQuoteCard,
} from "./mobile-quote";
import {
  invalidateMobileSyncForAuth,
  resetMobileSessionUser,
  syncMobileSessionUser,
} from "./sync-lifecycle";

const HIGHLIGHT_ID = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "22222222-2222-4222-8222-222222222222";
const NOTE_ID = "33333333-3333-4333-8333-333333333333";
const SPACE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SPACE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function makeHighlightQuote(
  overrides: Partial<Extract<TodayQuote, { readonly kind: "highlight" }>> = {},
): Extract<TodayQuote, { readonly kind: "highlight" }> {
  return {
    kind: "highlight",
    subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
    pinnedDate: "2026-12-14",
    pinnedAt: "2026-12-14T08:00:00.000Z",
    expiresAt: "2026-12-15T00:00:00.000Z",
    text: "Clarity precedes mastery.",
    note: "Apply this before planning.",
    documentId: DOC_ID,
    sourceTitle: "Deep Work",
    author: "Cal Newport",
    attributedTo: null,
    attributedWork: null,
    provenance: null,
    ...overrides,
  };
}

function makeNoteQuote(
  overrides: Partial<Extract<TodayQuote, { readonly kind: "note" }>> = {},
): Extract<TodayQuote, { readonly kind: "note" }> {
  return {
    kind: "note",
    subject: { kind: "note", noteId: NOTE_ID },
    pinnedDate: "2026-12-14",
    pinnedAt: "2026-12-14T09:00:00.000Z",
    expiresAt: "2026-12-15T00:00:00.000Z",
    title: "Evergreen Synthesis",
    bodyMarkdown: "Connect spaced recall to daily focus.",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  resetMobileSessionUser();
});

describe("mobile Quote of the Day card projection [control:mobile-quote-card]", () => {
  test("maps Document Highlight, Standalone Highlight, and Evergreen Note to typed Expo Router links with deduplicated attribution [criterion:MQOTD-2]", () => {
    const docHighlight = makeHighlightQuote();
    expect(resolveMobileTodayQuoteCard(docHighlight)).toEqual({
      kind: "highlight",
      kindLabel: "Document Highlight",
      href: `/document/${DOC_ID}`,
      linkLabel: "Open Document",
      attribution: "Deep Work · Cal Newport",
    });

    const duplicateAttribution = makeHighlightQuote({
      sourceTitle: "Deep Work",
      author: "  Deep Work  ",
    });
    expect(resolveMobileTodayQuoteCard(duplicateAttribution).attribution).toBe(
      "Deep Work",
    );

    const standalone = makeHighlightQuote({
      documentId: null,
      sourceTitle: null,
      author: null,
      attributedWork: "Meditations",
      attributedTo: "Marcus Aurelius",
      provenance: "verified",
    });
    expect(resolveMobileTodayQuoteCard(standalone)).toEqual({
      kind: "highlight",
      kindLabel: "Standalone Highlight",
      href: "/highlights",
      linkLabel: "Open Highlights",
      attribution: "Meditations · Marcus Aurelius",
    });

    const unattributedStandalone = makeHighlightQuote({
      documentId: null,
      sourceTitle: "   ",
      author: null,
      attributedWork: null,
      attributedTo: null,
    });
    expect(
      resolveMobileTodayQuoteCard(unattributedStandalone).attribution,
    ).toBeNull();

    const note = makeNoteQuote();
    expect(resolveMobileTodayQuoteCard(note)).toEqual({
      kind: "note",
      kindLabel: "Evergreen Note",
      href: `/notes/${NOTE_ID}`,
      linkLabel: "Open Evergreen Note",
      attribution: null,
    });
  });
});

describe("mobile Quote of the Day REST edge client [control:mobile-quote-rest]", () => {
  test("calls GET, POST, and DELETE /v1/today/quote with bearer auth, schema validation, and typed error mapping [criterion:MQOTD-1] [criterion:MQOTD-4]", async () => {
    const calls: {
      readonly url: string;
      readonly method: string;
      readonly auth: string | null;
      readonly body: string | null;
    }[] = [];
    const quote = makeHighlightQuote();

    const fetchFn = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : null;
      calls.push({
        url,
        method,
        auth: headers.get("authorization"),
        body,
      });
      if (method === "GET") {
        return jsonResponse({
          quote,
          observedAt: "2026-12-14T08:05:00.000Z",
        });
      }
      if (method === "POST") {
        return jsonResponse({
          quote,
          observedAt: "2026-12-14T08:06:00.000Z",
        });
      }
      return jsonResponse({
        cleared: true,
        observedAt: "2026-12-14T08:07:00.000Z",
      });
    };

    const fetched = await fetchMobileTodayQuote({
      apiBaseUrl: "https://api.almetia.test/",
      authToken: "tok-1",
      fetchFn,
    });
    expect(fetched).toEqual({
      kind: "ok",
      result: { quote, observedAt: "2026-12-14T08:05:00.000Z" },
    });

    const pinned = await pinMobileTodayQuote({
      apiBaseUrl: "https://api.almetia.test",
      authToken: "tok-1",
      subject: quote.subject,
      fetchFn,
    });
    expect(pinned).toEqual({
      kind: "ok",
      result: { quote, observedAt: "2026-12-14T08:06:00.000Z" },
    });

    const cleared = await clearMobileTodayQuote({
      apiBaseUrl: "https://api.almetia.test",
      authToken: "tok-1",
      input: {
        expectedSubject: quote.subject,
        expectedPinnedDate: quote.pinnedDate,
      },
      fetchFn,
    });
    expect(cleared).toEqual({
      kind: "ok",
      result: { cleared: true, observedAt: "2026-12-14T08:07:00.000Z" },
    });

    expect(calls).toEqual([
      {
        url: "https://api.almetia.test/v1/today/quote",
        method: "GET",
        auth: "Bearer tok-1",
        body: null,
      },
      {
        url: "https://api.almetia.test/v1/today/quote",
        method: "POST",
        auth: "Bearer tok-1",
        body: JSON.stringify({ subject: quote.subject }),
      },
      {
        url: "https://api.almetia.test/v1/today/quote",
        method: "DELETE",
        auth: "Bearer tok-1",
        body: JSON.stringify({
          expectedSubject: quote.subject,
          expectedPinnedDate: quote.pinnedDate,
        }),
      },
    ]);

    const invalidSubject = await pinMobileTodayQuote({
      apiBaseUrl: "https://api.almetia.test",
      authToken: "tok-1",
      subject: { kind: "highlight", highlightId: "local-draft-1" },
      fetchFn,
    });
    expect(invalidSubject.kind).toBe("invalid_input");
    expect(calls.length).toBe(3);

    const statusOutcomes = await Promise.all([
      pinMobileTodayQuote({
        apiBaseUrl: "https://api.almetia.test",
        authToken: "tok-1",
        subject: quote.subject,
        fetchFn: async () => jsonResponse({ error: "payment_required" }, 402),
      }),
      pinMobileTodayQuote({
        apiBaseUrl: "https://api.almetia.test",
        authToken: "tok-1",
        subject: quote.subject,
        fetchFn: async () => jsonResponse({ error: "unauthorized" }, 401),
      }),
      pinMobileTodayQuote({
        apiBaseUrl: "https://api.almetia.test",
        authToken: "tok-1",
        subject: quote.subject,
        fetchFn: async () => jsonResponse({ error: "not_found" }, 404),
      }),
      fetchMobileTodayQuote({
        apiBaseUrl: "https://api.almetia.test",
        authToken: "tok-1",
        fetchFn: async () => {
          throw new TypeError("Network request failed");
        },
      }),
      fetchMobileTodayQuote({
        apiBaseUrl: "https://api.almetia.test",
        authToken: "tok-1",
        fetchFn: async () => jsonResponse({ quote: "corrupt" }, 200),
      }),
    ]);

    expect(statusOutcomes.map((outcome) => outcome.kind)).toEqual([
      "lapsed",
      "unauthorized",
      "not_found",
      "network_error",
      "server_error",
    ]);
  });
});

describe("mobile Quote of the Day controller concurrency, expiry, and Space isolation [control:mobile-quote-controller]", () => {
  test("locks double-taps, replaces atomically across tabs, and reloads on conditional Clear mismatch [criterion:MQOTD-1] [criterion:MQOTD-3]", async () => {
    syncMobileSessionUser("user-a");
    let nowMs = Date.parse("2026-12-14T10:00:00.000Z");
    const highlightQuote = makeHighlightQuote();
    const noteQuote = makeNoteQuote();
    const pinDeferred = createDeferred<Response>();
    let postCount = 0;
    let deleteCount = 0;
    let getCount = 0;

    const controller = createMobileQuoteController({
      apiBaseUrl: "https://api.almetia.test",
      now: () => nowMs,
      fetchFn: async (_input, init) => {
        const method = init?.method ?? "GET";
        if (method === "POST") {
          postCount += 1;
          return pinDeferred.promise;
        }
        if (method === "DELETE") {
          deleteCount += 1;
          return jsonResponse({
            cleared: false,
            observedAt: "2026-12-14T10:02:00.000Z",
          });
        }
        getCount += 1;
        return jsonResponse({
          quote: noteQuote,
          observedAt: "2026-12-14T10:03:00.000Z",
        });
      },
    });

    const scope = {
      sessionUserId: "user-a",
      spaceId: SPACE_A,
      authToken: "tok-a",
    };
    const snapshots: (TodayQuote | null)[] = [];
    const unsubscribe = controller.subscribe(() => {
      snapshots.push(controller.getSnapshot(scope).quote);
    });

    const firstPin = controller.togglePin(scope, highlightQuote.subject);
    const secondPin = controller.togglePin(scope, highlightQuote.subject);
    expect(controller.getSnapshot(scope).busy).toBe(true);
    expect(postCount).toBe(1);

    pinDeferred.resolve(
      jsonResponse({
        quote: highlightQuote,
        observedAt: "2026-12-14T10:01:00.000Z",
      }),
    );
    await Promise.all([firstPin, secondPin]);

    const afterPin = controller.getSnapshot(scope);
    expect(afterPin.busy).toBe(false);
    expect(afterPin.quote).toEqual(highlightQuote);
    expect(afterPin.notice).toBe("Pinned as Quote of the Day.");
    expect(snapshots[snapshots.length - 1]).toEqual(highlightQuote);

    await controller.clearDisplayed(scope, highlightQuote);
    expect(deleteCount).toBe(1);
    expect(getCount).toBe(1);
    const afterMismatch = controller.getSnapshot(scope);
    expect(afterMismatch.quote).toEqual(noteQuote);
    expect(afterMismatch.notice).toBe(
      "Quote of the Day changed. Updated to the latest pin.",
    );

    nowMs = Date.parse("2026-12-15T00:00:01.000Z");
    controller.expireIfNeeded(scope);
    expect(controller.getSnapshot(scope).quote).toBeNull();

    unsubscribe();
    controller.dispose();
  });

  test("ignores stale older reads, reconciles buffered reads after write, and keeps confirmed state on errors [criterion:MQOTD-3] [criterion:MQOTD-4]", async () => {
    syncMobileSessionUser("user-a");
    const nowMs = Date.parse("2026-12-14T10:00:00.000Z");
    const highlightQuote = makeHighlightQuote();
    const noteQuote = makeNoteQuote();
    const slowRead = createDeferred<Response>();
    const bufferedRead = createDeferred<Response>();
    const pinWrite = createDeferred<Response>();
    let getSeq = 0;

    const controller = createMobileQuoteController({
      apiBaseUrl: "https://api.almetia.test",
      now: () => nowMs,
      fetchFn: async (_input, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") {
          getSeq += 1;
          if (getSeq === 1) return slowRead.promise;
          if (getSeq === 2) return bufferedRead.promise;
          return jsonResponse({ error: "server_error" }, 500);
        }
        return pinWrite.promise;
      },
    });

    const scope = {
      sessionUserId: "user-a",
      spaceId: SPACE_A,
      authToken: "tok-a",
    };

    const read1 = controller.refresh(scope);
    const write1 = controller.togglePin(scope, highlightQuote.subject);
    const read2 = controller.refresh(scope);

    bufferedRead.resolve(
      jsonResponse({
        quote: noteQuote,
        observedAt: "2026-12-14T10:05:00.000Z",
      }),
    );
    await read2;

    pinWrite.resolve(
      jsonResponse({
        quote: highlightQuote,
        observedAt: "2026-12-14T10:04:00.000Z",
      }),
    );
    await write1;
    expect(controller.getSnapshot(scope).quote).toEqual(noteQuote);
    expect(controller.getSnapshot(scope).notice).toBe(
      "Quote of the Day changed. Updated to the latest pin.",
    );

    slowRead.resolve(
      jsonResponse({
        quote: null,
        observedAt: "2026-12-14T09:59:00.000Z",
      }),
    );
    await read1;
    expect(controller.getSnapshot(scope).quote).toEqual(noteQuote);

    await controller.refresh(scope);
    const afterError = controller.getSnapshot(scope);
    expect(afterError.quote).toEqual(noteQuote);
    expect(afterError.error).toBe("Could not load Quote of the Day.");

    controller.dispose();
  });

  test("clears quote immediately on auth invalidation and Space switch and discards in-flight responses [criterion:MQOTD-5]", async () => {
    syncMobileSessionUser("user-a");
    const quoteA = makeHighlightQuote();
    const inFlightRead = createDeferred<Response>();

    const controller = createMobileQuoteController({
      apiBaseUrl: "https://api.almetia.test",
      now: () => Date.parse("2026-12-14T10:00:00.000Z"),
      fetchFn: async () => inFlightRead.promise,
    });

    const scopeA = {
      sessionUserId: "user-a",
      spaceId: SPACE_A,
      authToken: "tok-a",
    };
    const scopeB = {
      sessionUserId: "user-b",
      spaceId: SPACE_B,
      authToken: "tok-b",
    };

    const pending = controller.refresh(scopeA);
    invalidateMobileSyncForAuth();
    inFlightRead.resolve(
      jsonResponse({
        quote: quoteA,
        observedAt: "2026-12-14T10:01:00.000Z",
      }),
    );
    await pending;

    expect(controller.getSnapshot(scopeA).quote).toBeNull();
    expect(controller.getSnapshot(scopeB).quote).toBeNull();

    const controller2 = createMobileQuoteController({
      apiBaseUrl: "https://api.almetia.test",
      now: () => Date.parse("2026-12-14T10:00:00.000Z"),
      fetchFn: async () =>
        jsonResponse({
          quote: quoteA,
          observedAt: "2026-12-14T10:01:00.000Z",
        }),
    });

    await controller2.refresh(scopeA);
    expect(controller2.getSnapshot(scopeA).quote).toEqual(quoteA);

    syncMobileSessionUser("user-b");
    expect(controller2.getSnapshot(scopeB).quote).toBeNull();

    controller.dispose();
    controller2.dispose();
  });

  test("keeps a server-confirmed quote past local expiry when device clock is ahead [criterion:MQOTD-4]", async () => {
    syncMobileSessionUser("user-a");
    const quote = makeHighlightQuote({
      expiresAt: "2026-12-15T00:00:00.000Z",
    });
    const controller = createMobileQuoteController({
      apiBaseUrl: "https://api.almetia.test",
      now: () => Date.parse("2026-12-15T00:00:10.000Z"),
      fetchFn: async () =>
        jsonResponse({
          quote,
          observedAt: "2026-12-14T23:59:55.000Z",
        }),
    });

    const scope = {
      sessionUserId: "user-a",
      spaceId: SPACE_A,
      authToken: "tok-a",
    };
    await controller.refresh(scope);
    expect(controller.getSnapshot(scope).quote).toEqual(quote);
    expect(controller.getSnapshot(scope).serverSkewExpiresAt).toBe(
      quote.expiresAt,
    );

    controller.dispose();
  });

  test("toggles off an active pin cleanly, replaces Highlight with Note atomically, and preserves card on lapsed 402 Clear [criterion:MQOTD-1] [criterion:MQOTD-3] [criterion:MQOTD-4]", async () => {
    syncMobileSessionUser("user-a");
    const highlightQuote = makeHighlightQuote();
    const noteQuote = makeNoteQuote();
    let deleteAttempt = 0;

    const controller = createMobileQuoteController({
      apiBaseUrl: "https://api.almetia.test",
      now: () => Date.parse("2026-12-14T10:00:00.000Z"),
      fetchFn: async (_input, init) => {
        const method = init?.method ?? "GET";
        if (method === "POST") {
          const parsedBody = PinTodayQuoteInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          const quote =
            parsedBody.subject.kind === "note" ? noteQuote : highlightQuote;
          return jsonResponse({
            quote,
            observedAt:
              parsedBody.subject.kind === "note"
                ? "2026-12-14T10:02:00.000Z"
                : "2026-12-14T10:01:00.000Z",
          });
        }
        deleteAttempt += 1;
        if (deleteAttempt === 1) {
          return jsonResponse({
            cleared: true,
            observedAt: "2026-12-14T10:03:00.000Z",
          });
        }
        return jsonResponse({ error: "payment_required" }, 402);
      },
    });

    const scope = {
      sessionUserId: "user-a",
      spaceId: SPACE_A,
      authToken: "tok-a",
    };

    await controller.togglePin(scope, highlightQuote.subject);
    expect(controller.getSnapshot(scope).quote).toEqual(highlightQuote);

    await controller.togglePin(scope, noteQuote.subject);
    expect(controller.getSnapshot(scope).quote).toEqual(noteQuote);

    await controller.togglePin(scope, noteQuote.subject);
    expect(controller.getSnapshot(scope).quote).toBeNull();
    expect(controller.getSnapshot(scope).notice).toBe(
      "Cleared Quote of the Day.",
    );

    await controller.togglePin(scope, highlightQuote.subject);
    expect(controller.getSnapshot(scope).quote).toEqual(highlightQuote);

    await controller.clearDisplayed(scope, highlightQuote);
    expect(controller.getSnapshot(scope).quote).toEqual(highlightQuote);
    expect(controller.getSnapshot(scope).error).toBe(
      "Subscription required to update Quote of the Day.",
    );

    controller.dispose();
  });

  test("wires MobileQuoteOfTheDayCard above DAILY REVIEW on Today and MobileReviewPinQuoteButton across all Review modes with Geist tokens only [criterion:MQOTD-1] [criterion:MQOTD-2] [criterion:MQOTD-6]", () => {
    const mobileRoot = resolve(import.meta.dir, "../..");
    const todaySource = readFileSync(
      resolve(mobileRoot, "app/(tabs)/index.tsx"),
      "utf8",
    );
    const reviewSource = readFileSync(
      resolve(mobileRoot, "app/(tabs)/review.tsx"),
      "utf8",
    );
    const cardSource = readFileSync(
      resolve(mobileRoot, "src/components/MobileQuoteOfTheDayCard.tsx"),
      "utf8",
    );
    const buttonSource = readFileSync(
      resolve(mobileRoot, "src/components/MobileReviewPinQuoteButton.tsx"),
      "utf8",
    );

    const quoteCardIdx = todaySource.indexOf("<MobileQuoteOfTheDayCard");
    const dailyReviewIdx = todaySource.indexOf("DAILY REVIEW");
    expect(quoteCardIdx).toBeGreaterThan(-1);
    expect(dailyReviewIdx).toBeGreaterThan(quoteCardIdx);

    const cardTopIdx = reviewSource.indexOf("styles.cardTopRow");
    const pinButtonIdx = reviewSource.indexOf("<MobileReviewPinQuoteButton");
    const rediscoverBranchIdx = reviewSource.indexOf(
      '{currentItem.kind === "rediscover" ? (',
    );
    expect(cardTopIdx).toBeGreaterThan(-1);
    expect(pinButtonIdx).toBeGreaterThan(cardTopIdx);
    expect(rediscoverBranchIdx).toBeGreaterThan(pinButtonIdx);

    const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
    expect(hexPattern.test(cardSource)).toBe(false);
    expect(hexPattern.test(buttonSource)).toBe(false);
  });
});
