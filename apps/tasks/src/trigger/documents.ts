import {
  AiService,
  enrichDocument,
  FakeAiLayer,
  makeGatewayAiLayer,
} from "@almetia/domain-ai";
import {
  chunkMarkdown,
  extractUrl,
  makeDefaultWebFetchLayer,
} from "@almetia/domain-ingestion";
import {
  DB_QUEUE_CONCURRENCY_LIMIT,
  DB_QUEUE_NAME,
  JOB_SCHEMAS,
} from "@almetia/jobs";
import { logInfo } from "@almetia/logger";
import { queue, schemaTask } from "@trigger.dev/sdk/v3";
import { Effect } from "effect";

export const almetiaDbQueue = queue({
  name: DB_QUEUE_NAME,
  concurrencyLimit: DB_QUEUE_CONCURRENCY_LIMIT,
});

function resolveAiLayer() {
  const apiKey = process.env.AI_GATEWAY_API_KEY;
  if (apiKey !== undefined && apiKey.trim().length > 0) {
    return makeGatewayAiLayer({ apiKey });
  }
  return FakeAiLayer;
}

export async function runCacheAndEnrichPipeline(
  rawUrl: string,
  options?: {
    readonly webFetchLayer?: ReturnType<typeof makeDefaultWebFetchLayer>;
    readonly aiLayer?: ReturnType<typeof resolveAiLayer>;
  },
) {
  const extracted = await Effect.runPromise(
    Effect.provide(
      extractUrl(rawUrl),
      options?.webFetchLayer ?? makeDefaultWebFetchLayer(),
    ),
  );
  const chunks = chunkMarkdown(extracted.markdown);
  const aiLayer = options?.aiLayer ?? resolveAiLayer();
  const enrichment = await Effect.runPromise(
    Effect.provide(
      enrichDocument({ title: extracted.title, markdown: extracted.markdown }),
      aiLayer,
    ),
  );
  const embeddings = await Effect.runPromise(
    Effect.provide(
      Effect.flatMap(AiService, (svc) =>
        svc.embedTexts(chunks.map((c) => c.content)),
      ),
      aiLayer,
    ),
  );
  return { extracted, chunks, enrichment, embeddings };
}

export const cacheDocumentUrlTask = schemaTask({
  id: "document.cache_url",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["document.cache_url"],
  run: async (payload) => {
    logInfo("task.document.cache_url.started", {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
    });
    return { status: "dispatched", documentId: payload.documentId };
  },
});

export const enrichDocumentTask = schemaTask({
  id: "document.enrich",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["document.enrich"],
  run: async (payload) => {
    logInfo("task.document.enrich.started", {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
      snapshotId: payload.snapshotId,
    });
    return { status: "dispatched", snapshotId: payload.snapshotId };
  },
});
