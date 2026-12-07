import { createHash } from "node:crypto";
import { logError } from "@almetia/logger";
import { Cause, Data, Effect, Exit, Option } from "effect";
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
  "document.rehost_media": z.strictObject({
    spaceId: z.uuid(),
    documentId: z.uuid(),
    snapshotId: z.uuid(),
    claimToken: z.uuid().optional(),
  }),
  "recall.daily_digest": z.strictObject({
    spaceId: z.uuid(),
    deliveryId: z.uuid().optional(),
  }),
  "capture.replay": z.strictObject({
    spaceId: z.uuid(),
    captureEventId: z.uuid(),
    claimToken: z.uuid(),
  }),
  "feeds.poll_source": z.strictObject({
    spaceId: z.uuid(),
    sourceId: z.uuid(),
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
  retryNonce?: string,
): string {
  const entries = Object.entries(payload)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  const canonical =
    retryNonce !== undefined
      ? JSON.stringify([jobName, entries, retryNonce])
      : JSON.stringify([jobName, entries]);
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
  readonly idempotencyKey?: string;
  readonly retryNonce?: string;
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

  const idempotencyKey =
    options.idempotencyKey !== undefined &&
    options.idempotencyKey.trim().length > 0
      ? options.idempotencyKey.trim()
      : computeJobIdempotencyKey(jobName, parsed.payload, options.retryNonce);
  const timeoutMs = options.timeoutMs ?? 5_000;

  const cleanPayload: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.payload)) {
    if (typeof value === "string") {
      cleanPayload[key] = value;
    }
  }

  return Effect.tryPromise({
    try: async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const result = await transport.trigger({
          taskId: jobName,
          payload: cleanPayload,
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

export type DispatchJobOutcome =
  | {
      readonly ok: true;
      readonly runId: string;
      readonly idempotencyKey: string;
    }
  | { readonly ok: false; readonly error: JobError };

export async function dispatchJobResult<K extends JobName>(
  transport: JobTransport,
  jobName: K,
  rawPayload: unknown,
  options: DispatchOptions = {},
): Promise<DispatchJobOutcome> {
  const exit = await Effect.runPromiseExit(
    dispatchJob(transport, jobName, rawPayload, options),
  );
  if (Exit.isSuccess(exit)) {
    return {
      ok: true,
      runId: exit.value.runId,
      idempotencyKey: exit.value.idempotencyKey,
    };
  }
  const failure = Option.getOrUndefined(Cause.failureOption(exit.cause));
  return {
    ok: false,
    error:
      failure ??
      new JobDispatchError({
        jobName,
        message: "Failed to enqueue background job",
        retryable: true,
      }),
  };
}

export interface DispatchedJobRecord {
  readonly taskId: JobName;
  readonly payload: Readonly<Record<string, string>>;
  readonly idempotencyKey: string;
  readonly runId: string;
}

export interface InMemoryJobTransport extends JobTransport {
  readonly runs: readonly DispatchedJobRecord[];
}

export function createInMemoryJobTransport(
  onTrigger?: (record: DispatchedJobRecord) => void | Promise<void>,
): InMemoryJobTransport {
  const runs: DispatchedJobRecord[] = [];
  let seq = 0;
  return {
    runs,
    async trigger({ taskId, payload, idempotencyKey }) {
      seq += 1;
      const runId = `mem_${seq}_${idempotencyKey}`;
      const record: DispatchedJobRecord = {
        taskId,
        payload: { ...payload },
        idempotencyKey,
        runId,
      };
      runs.push(record);
      if (onTrigger !== undefined) {
        await onTrigger(record);
      }
      return { runId };
    },
  };
}

export type TriggerFetchFn = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export interface TriggerTransportOptions {
  readonly secretKey: string;
  readonly apiUrl?: string;
  readonly fetchFn?: TriggerFetchFn;
}

const DEFAULT_TRIGGER_API_URL = "https://api.trigger.dev";

const TriggerResponseSchema = z.object({
  id: z.string().min(1),
});

export function createTriggerJobTransport(
  options: TriggerTransportOptions,
): JobTransport {
  const secretKey = options.secretKey.trim();
  const baseUrl = (options.apiUrl ?? DEFAULT_TRIGGER_API_URL).replace(
    /\/+$/,
    "",
  );
  const fetchFn: TriggerFetchFn =
    options.fetchFn ?? ((url, init) => fetch(url, init));

  return {
    async trigger({ taskId, payload, idempotencyKey, signal }) {
      const endpoint = `${baseUrl}/api/v1/tasks/${encodeURIComponent(taskId)}/trigger`;
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secretKey}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          payload,
          options: {
            idempotencyKey,
            queue: { name: DB_QUEUE_NAME },
          },
        }),
        signal,
      });

      if (!response.ok) {
        throw new Error(`Trigger.dev returned HTTP ${String(response.status)}`);
      }

      const raw: unknown = await response.json();
      const parsed = TriggerResponseSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error("Invalid Trigger.dev trigger response");
      }

      return { runId: parsed.data.id };
    },
  };
}

export type TransportSelection =
  | {
      readonly ok: true;
      readonly kind: "trigger" | "memory";
      readonly transport: JobTransport;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export function selectTransport(
  env: Readonly<Record<string, string | undefined>>,
  options?: { readonly fetchFn?: TriggerFetchFn },
): TransportSelection {
  const secretKey = env.TRIGGER_SECRET_KEY?.trim() ?? "";
  if (secretKey.length > 0) {
    const apiUrl = env.TRIGGER_API_URL?.trim();
    return {
      ok: true,
      kind: "trigger",
      transport: createTriggerJobTransport({
        secretKey,
        ...(apiUrl !== undefined && apiUrl.length > 0 ? { apiUrl } : {}),
        ...(options?.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      }),
    };
  }

  if (env.NODE_ENV === "production") {
    return {
      ok: false,
      message: "TRIGGER_SECRET_KEY is required when NODE_ENV=production",
    };
  }

  return {
    ok: true,
    kind: "memory",
    transport: createInMemoryJobTransport(),
  };
}
