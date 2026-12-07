import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import {
  computeJobIdempotencyKey,
  createInMemoryJobTransport,
  dispatchJob,
  type JobTransport,
  parseJobPayload,
  selectTransport,
} from "./dispatch";

const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "22222222-2222-4222-8222-222222222222";

describe("@almetia/jobs [criterion:JOB-1] [control:trigger-ids-only]", () => {
  test("rejects extra body or secret keys before network I/O", async () => {
    let called = 0;
    const transport: JobTransport = {
      async trigger() {
        called += 1;
        return { runId: "should-not-run" };
      },
    };

    const exit = await Effect.runPromiseExit(
      dispatchJob(transport, "document.cache_url", {
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        htmlBody: "<html>private</html>",
        secretToken: "sk-live-secret",
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(called).toBe(0);
    expect(
      parseJobPayload("document.cache_url", {
        spaceId: SPACE_ID,
        documentId: DOC_ID,
      }).ok,
    ).toBe(true);
  });

  test("generates deterministic idempotencyKey across identical retries", async () => {
    const keys: string[] = [];
    const transport: JobTransport = {
      async trigger({ idempotencyKey }) {
        keys.push(idempotencyKey);
        return { runId: `run_${idempotencyKey}` };
      },
    };

    const first = await Effect.runPromise(
      dispatchJob(transport, "document.cache_url", {
        spaceId: SPACE_ID,
        documentId: DOC_ID,
      }),
    );
    const second = await Effect.runPromise(
      dispatchJob(transport, "document.cache_url", {
        documentId: DOC_ID,
        spaceId: SPACE_ID,
      }),
    );

    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(first.idempotencyKey).toBe(
      computeJobIdempotencyKey("document.cache_url", {
        spaceId: SPACE_ID,
        documentId: DOC_ID,
      }),
    );
    expect(keys).toEqual([first.idempotencyKey, second.idempotencyKey]);
  });

  test("fails with typed JobDispatchError on Trigger.dev timeout or 503", async () => {
    const slowTransport: JobTransport = {
      trigger({ signal }) {
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () =>
            reject(new Error("aborted with Bearer secret-123")),
          );
        });
      },
    };

    const exit = await Effect.runPromiseExit(
      dispatchJob(
        slowTransport,
        "document.cache_url",
        { spaceId: SPACE_ID, documentId: DOC_ID },
        { timeoutMs: 25 },
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("selectTransport refuses production boot without TRIGGER_SECRET_KEY", () => {
    const missing = selectTransport({ NODE_ENV: "production" });
    expect(missing).toEqual({
      ok: false,
      message: "TRIGGER_SECRET_KEY is required when NODE_ENV=production",
    });

    const blank = selectTransport({
      NODE_ENV: "production",
      TRIGGER_SECRET_KEY: "   ",
    });
    expect(blank.ok).toBe(false);
  });

  test("selectTransport builds Trigger.dev HTTP transport when TRIGGER_SECRET_KEY is set", async () => {
    const requests: { url: string; auth: string | null; body: string }[] = [];
    const selection = selectTransport(
      {
        NODE_ENV: "production",
        TRIGGER_SECRET_KEY: "tr_prod_secret_key",
        TRIGGER_API_URL: "https://trigger.example.test",
      },
      {
        fetchFn: async (url, init) => {
          const headers = new Headers(init.headers);
          requests.push({
            url,
            auth: headers.get("authorization"),
            body: typeof init.body === "string" ? init.body : "",
          });
          return new Response(JSON.stringify({ id: "run_abc123" }), {
            status: 200,
          });
        },
      },
    );

    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    expect(selection.kind).toBe("trigger");

    const dispatched = await Effect.runPromise(
      dispatchJob(selection.transport, "document.cache_url", {
        spaceId: SPACE_ID,
        documentId: DOC_ID,
      }),
    );

    expect(dispatched.runId).toBe("run_abc123");
    expect(requests.length).toBe(1);
    expect(requests[0]?.url).toBe(
      "https://trigger.example.test/api/v1/tasks/document.cache_url/trigger",
    );
    expect(requests[0]?.auth).toBe("Bearer tr_prod_secret_key");
    expect(JSON.parse(requests[0]?.body ?? "{}")).toEqual({
      payload: { spaceId: SPACE_ID, documentId: DOC_ID },
      options: {
        idempotencyKey: dispatched.idempotencyKey,
        queue: { name: "almetia-db" },
      },
    });
  });

  test("createInMemoryJobTransport records dispatched payloads and idempotency keys", async () => {
    const transport = createInMemoryJobTransport();
    const res = await Effect.runPromise(
      dispatchJob(transport, "document.cache_url", {
        spaceId: SPACE_ID,
        documentId: DOC_ID,
      }),
    );
    expect(transport.runs).toEqual([
      {
        taskId: "document.cache_url",
        payload: { spaceId: SPACE_ID, documentId: DOC_ID },
        idempotencyKey: res.idempotencyKey,
        runId: res.runId,
      },
    ]);
  });

  test("retryNonce generates a fresh idempotencyKey per retry while keeping payload IDs-only", async () => {
    const transport = createInMemoryJobTransport();
    const initial = await Effect.runPromise(
      dispatchJob(transport, "document.cache_url", {
        spaceId: SPACE_ID,
        documentId: DOC_ID,
      }),
    );
    const retry1 = await Effect.runPromise(
      dispatchJob(
        transport,
        "document.cache_url",
        { spaceId: SPACE_ID, documentId: DOC_ID },
        { retryNonce: "retry:1:a" },
      ),
    );
    const retry2 = await Effect.runPromise(
      dispatchJob(
        transport,
        "document.cache_url",
        { spaceId: SPACE_ID, documentId: DOC_ID },
        { retryNonce: "retry:2:b" },
      ),
    );

    expect(retry1.idempotencyKey).not.toBe(initial.idempotencyKey);
    expect(retry2.idempotencyKey).not.toBe(retry1.idempotencyKey);
    expect(retry2.idempotencyKey).not.toBe(initial.idempotencyKey);
    expect(transport.runs.map((r) => r.payload)).toEqual([
      { spaceId: SPACE_ID, documentId: DOC_ID },
      { spaceId: SPACE_ID, documentId: DOC_ID },
      { spaceId: SPACE_ID, documentId: DOC_ID },
    ]);
  });

  test("capture.replay enforces IDs-only payload with spaceId, captureEventId, and claimToken", async () => {
    const transport = createInMemoryJobTransport();
    const captureEventId = "33333333-3333-4333-8333-333333333333";
    const claimToken = "44444444-4444-4444-8444-444444444444";

    const dispatched = await Effect.runPromise(
      dispatchJob(transport, "capture.replay", {
        spaceId: SPACE_ID,
        captureEventId,
        claimToken,
      }),
    );

    expect(dispatched.runId.length).toBeGreaterThan(0);
    expect(transport.runs[0]?.payload).toEqual({
      spaceId: SPACE_ID,
      captureEventId,
      claimToken,
    });

    const rejected = await Effect.runPromise(
      Effect.either(
        dispatchJob(transport, "capture.replay", {
          spaceId: SPACE_ID,
          captureEventId,
          claimToken,
          rawBody: "forbidden payload",
        }),
      ),
    );
    expect(rejected._tag).toBe("Left");
  });

  test("feeds.poll_source enforces IDs-only payload with spaceId and sourceId", async () => {
    const transport = createInMemoryJobTransport();
    const sourceId = "55555555-5555-4555-8555-555555555555";

    const dispatched = await Effect.runPromise(
      dispatchJob(transport, "feeds.poll_source", {
        spaceId: SPACE_ID,
        sourceId,
      }),
    );

    expect(dispatched.runId.length).toBeGreaterThan(0);
    expect(transport.runs[0]?.payload).toEqual({
      spaceId: SPACE_ID,
      sourceId,
    });

    const rejected = await Effect.runPromise(
      Effect.either(
        dispatchJob(transport, "feeds.poll_source", {
          spaceId: SPACE_ID,
          sourceId,
          feedUrl: "https://example.com/rss.xml",
        }),
      ),
    );
    expect(rejected._tag).toBe("Left");
  });

  test("recall.daily_digest accepts optional deliveryId UUID while rejecting non-ID fields", async () => {
    const transport = createInMemoryJobTransport();
    const deliveryId = "66666666-6666-4666-8666-666666666666";

    await Effect.runPromise(
      dispatchJob(transport, "recall.daily_digest", {
        spaceId: SPACE_ID,
      }),
    );
    await Effect.runPromise(
      dispatchJob(transport, "recall.daily_digest", {
        spaceId: SPACE_ID,
        deliveryId,
      }),
    );

    expect(transport.runs[0]?.payload).toEqual({ spaceId: SPACE_ID });
    expect(transport.runs[1]?.payload).toEqual({
      spaceId: SPACE_ID,
      deliveryId,
    });

    const rejected = await Effect.runPromise(
      Effect.either(
        dispatchJob(transport, "recall.daily_digest", {
          spaceId: SPACE_ID,
          digestDate: "2026-12-08",
        }),
      ),
    );
    expect(rejected._tag).toBe("Left");
  });

  test("document.rehost_media enforces IDs-only payload with required claimToken and distinct retryNonce keys [criterion:B07-REHOST-1]", async () => {
    const transport = createInMemoryJobTransport();
    const documentId = "77777777-7777-4777-8777-777777777777";
    const snapshotId = "88888888-8888-4888-8888-888888888888";
    const claimA = "99999999-9999-4999-8999-999999999991";
    const claimB = "99999999-9999-4999-8999-999999999992";

    const first = await Effect.runPromise(
      dispatchJob(
        transport,
        "document.rehost_media",
        { spaceId: SPACE_ID, documentId, snapshotId, claimToken: claimA },
        { retryNonce: claimA },
      ),
    );
    const second = await Effect.runPromise(
      dispatchJob(
        transport,
        "document.rehost_media",
        { spaceId: SPACE_ID, documentId, snapshotId, claimToken: claimB },
        { retryNonce: claimB },
      ),
    );

    expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
    expect(transport.runs[0]?.payload).toEqual({
      spaceId: SPACE_ID,
      documentId,
      snapshotId,
      claimToken: claimA,
    });

    const missingClaim = await Effect.runPromise(
      Effect.either(
        dispatchJob(transport, "document.rehost_media", {
          spaceId: SPACE_ID,
          documentId,
          snapshotId,
        }),
      ),
    );
    expect(missingClaim._tag).toBe("Left");

    const rejected = await Effect.runPromise(
      Effect.either(
        dispatchJob(transport, "document.rehost_media", {
          spaceId: SPACE_ID,
          documentId,
          snapshotId,
          claimToken: claimA,
          imageUrl: "https://cdn.example/not-allowed-in-payload.png",
        }),
      ),
    );
    expect(rejected._tag).toBe("Left");
  });
});
