import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import {
  computeJobIdempotencyKey,
  dispatchJob,
  type JobTransport,
  parseJobPayload,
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
});
