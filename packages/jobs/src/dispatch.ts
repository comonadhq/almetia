import { createHash } from "node:crypto";
import { logError } from "@almetia/logger";
import { Data, Effect } from "effect";
import { z } from "zod";

export const DB_QUEUE_NAME = "almetia-db";
export const DB_QUEUE_CONCURRENCY_LIMIT = 10;

export const JOB_SCHEMAS = {
  "document.cache_url": z.strictObject({
    spaceId: z.uuid(),
    documentId: z.uuid(),
  }),
  "document.enrich": z.strictObject({
    spaceId: z.uuid(),
    documentId: z.uuid(),
    snapshotId: z.uuid(),
  }),
  "recall.daily_digest": z.strictObject({
    spaceId: z.uuid(),
  }),
} as const;

export type JobName = keyof typeof JOB_SCHEMAS;
export type JobPayloadFor<K extends JobName> = z.infer<(typeof JOB_SCHEMAS)[K]>;

export class JobValidationError extends Data.TaggedError("JobValidationError")<{
  readonly jobName: JobName;
  readonly message: string;
}> {}

export class JobDispatchError extends Data.TaggedError("JobDispatchError")<{
  readonly jobName: JobName;
  readonly message: string;
  readonly retryable: boolean;
}> {}

export type JobError = JobValidationError | JobDispatchError;

export interface JobTransport {
  readonly trigger: (input: {
    readonly taskId: JobName;
    readonly payload: Record<string, string>;
    readonly idempotencyKey: string;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly runId: string }>;
}

export function computeJobIdempotencyKey<K extends JobName>(
  jobName: K,
  payload: JobPayloadFor<K>,
): string {
  const entries = Object.entries(payload).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const canonical = JSON.stringify([jobName, entries]);
  return createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function parseJobPayload<K extends JobName>(
  jobName: K,
  raw: unknown,
):
  | { readonly ok: true; readonly payload: JobPayloadFor<K> }
  | { readonly ok: false; readonly message: string } {
  const schema = JOB_SCHEMAS[jobName];
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.message };
  }
  return { ok: true, payload: parsed.data as JobPayloadFor<K> };
}

export interface DispatchOptions {
  readonly timeoutMs?: number;
}

export function dispatchJob<K extends JobName>(
  transport: JobTransport,
  jobName: K,
  rawPayload: unknown,
  options: DispatchOptions = {},
): Effect.Effect<
  { readonly runId: string; readonly idempotencyKey: string },
  JobError
> {
  const parsed = parseJobPayload(jobName, rawPayload);
  if (!parsed.ok) {
    return Effect.fail(
      new JobValidationError({ jobName, message: parsed.message }),
    );
  }

  const idempotencyKey = computeJobIdempotencyKey(jobName, parsed.payload);
  const timeoutMs = options.timeoutMs ?? 5_000;

  return Effect.tryPromise({
    try: async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const result = await transport.trigger({
          taskId: jobName,
          payload: parsed.payload,
          idempotencyKey,
          signal: controller.signal,
        });
        return { runId: result.runId, idempotencyKey };
      } finally {
        clearTimeout(timer);
      }
    },
    catch: (err) => {
      const message =
        err instanceof Error ? err.message : "Job dispatch failed";
      logError("jobs.dispatch_failed", {
        jobName,
        idempotencyKey,
        error: message,
      });
      return new JobDispatchError({
        jobName,
        message: "Failed to enqueue background job",
        retryable: true,
      });
    },
  });
}

export function createNoopJobTransport(): JobTransport {
  return {
    async trigger({ idempotencyKey }) {
      return { runId: `local_${idempotencyKey}` };
    },
  };
}
