import {
  DB_QUEUE_CONCURRENCY_LIMIT,
  DB_QUEUE_NAME,
  JOB_SCHEMAS,
} from "@almetia/jobs";
import { logInfo } from "@almetia/logger";
import { queue, schemaTask } from "@trigger.dev/sdk/v3";

export const almetiaDbQueue = queue({
  name: DB_QUEUE_NAME,
  concurrencyLimit: DB_QUEUE_CONCURRENCY_LIMIT,
});

export const cacheDocumentUrlTask = schemaTask({
  id: "document.cache_url",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["document.cache_url"],
  run: async (payload) => {
    logInfo("task.document.cache_url.received", {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
    });
    return { status: "queued_for_b03", documentId: payload.documentId };
  },
});

export const enrichDocumentTask = schemaTask({
  id: "document.enrich",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["document.enrich"],
  run: async (payload) => {
    logInfo("task.document.enrich.received", {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
      snapshotId: payload.snapshotId,
    });
    return { status: "queued_for_b03", snapshotId: payload.snapshotId };
  },
});
