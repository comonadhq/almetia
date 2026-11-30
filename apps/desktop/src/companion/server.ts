import { randomBytes, timingSafeEqual } from "node:crypto";
import { parseKindleNotebookBooksHtml } from "@almetia/connectors";
import {
  compareSyncCursor,
  type LocalSpaceStore,
  type SyncCursorState,
  SyncDeltaPayloadSchema,
} from "@almetia/sqlite-sync";
import { Hono } from "hono";
import { z } from "zod";
import {
  DEFAULT_KINDLE_USB_CLIPPINGS_PATH,
  scanKindleUsbFile,
} from "./kindle-usb";

export type CompanionFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface CompanionConfig {
  readonly launchToken: string;
  readonly store: LocalSpaceStore;
  readonly cloudApiBaseUrl: string;
  readonly cloudAuthToken: string;
  readonly kindleUsbPath?: string;
  readonly fetchFn?: CompanionFetch;
}

export function generateLaunchToken(): string {
  return randomBytes(32).toString("hex");
}

function constantTimeEquals(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

const ImportClippingsBodySchema = z.strictObject({
  clippingsText: z.string().min(1),
});

const ImportCloudHtmlBodySchema = z.strictObject({
  libraryHtml: z.string().optional(),
  books: z
    .array(
      z.strictObject({
        asin: z.string().min(1),
        title: z.string().min(1),
        author: z.string().nullable().optional(),
        annotationsHtml: z.string().min(1),
      }),
    )
    .default([]),
});

const QuickCaptureBodySchema = z.strictObject({
  url: z.url(),
  title: z.string().min(1).max(500).optional(),
});

export async function pullDelta(options: {
  readonly store: LocalSpaceStore;
  readonly cloudApiBaseUrl: string;
  readonly cloudAuthToken: string;
  readonly fetchFn: CompanionFetch;
  readonly limit?: number;
  readonly maxPages?: number;
}): Promise<SyncCursorState> {
  const base = options.cloudApiBaseUrl.replace(/\/$/, "");
  const limit = options.limit ?? 200;
  const maxPages = options.maxPages ?? 1_000;

  let cursor = options.store.getSyncCursor();
  let stats = options.store.getStats();
  let pagesPulled = 0;

  while (pagesPulled < maxPages) {
    const resp = await options.fetchFn(
      `${base}/v1/sync/pull?sinceXid=${cursor.xid}&sinceSeq=${cursor.seq}&limit=${limit}`,
      {
        headers: {
          authorization: `Bearer ${options.cloudAuthToken}`,
        },
      },
    );
    if (!resp.ok) {
      throw new Error(`Cloud sync pull failed with HTTP ${resp.status}`);
    }
    const delta = SyncDeltaPayloadSchema.parse(await resp.json());
    stats = options.store.applyDelta(delta);
    pagesPulled += 1;
    if (!delta.hasMore) {
      return stats;
    }
    const nextCursor = options.store.getSyncCursor();
    if (compareSyncCursor(nextCursor, cursor) <= 0) {
      throw new Error(
        "Cloud sync pull cursor did not advance while hasMore was true",
      );
    }
    cursor = nextCursor;
  }

  throw new Error(`Cloud sync pull exceeded maximum page limit (${maxPages})`);
}

export function createCompanionApp(config: CompanionConfig) {
  const app = new Hono();
  const fetchFn: CompanionFetch =
    config.fetchFn ?? ((url, init) => fetch(url, init));
  const cloudBase = config.cloudApiBaseUrl.replace(/\/$/, "");
  const kindleUsbPath =
    config.kindleUsbPath ?? DEFAULT_KINDLE_USB_CLIPPINGS_PATH;
  let lastUsbHash: string | null = null;

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.use("*", async (c, next) => {
    if (c.req.path === "/health") {
      await next();
      return;
    }
    const authHeader = c.req.header("authorization") ?? "";
    const prefix = "Bearer ";
    if (!authHeader.startsWith(prefix)) {
      return c.json({ error: "Missing companion bearer token" }, 401);
    }
    const presented = authHeader.slice(prefix.length);
    if (!constantTimeEquals(config.launchToken, presented)) {
      return c.json({ error: "Invalid companion bearer token" }, 401);
    }
    await next();
  });

  app.get("/status", (c) => {
    const stats = config.store.getStats();
    return c.json({
      ...stats,
      kindleUsbPath,
      lastUsbSha256: lastUsbHash,
    });
  });

  app.get("/local/documents", (c) => {
    return c.json({ documents: config.store.listDocuments() });
  });

  app.get("/local/highlights", (c) => {
    const documentId = c.req.query("documentId");
    return c.json({
      highlights: config.store.listHighlights(documentId ?? undefined),
    });
  });

  app.post("/sync/now", async (c) => {
    try {
      const stats = await pullDelta({
        store: config.store,
        cloudApiBaseUrl: cloudBase,
        cloudAuthToken: config.cloudAuthToken,
        fetchFn,
      });
      return c.json(stats);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Sync failed" },
        502,
      );
    }
  });

  app.post("/kindle/scan-usb", async (c) => {
    const scan = await scanKindleUsbFile(kindleUsbPath, lastUsbHash);
    if (scan.status !== "changed" || scan.clippingsText === null) {
      return c.json({ status: scan.status, sha256: scan.sha256 });
    }
    const resp = await fetchFn(`${cloudBase}/v1/ingestion/kindle-clippings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.cloudAuthToken}`,
      },
      body: JSON.stringify({ clippingsText: scan.clippingsText }),
    });
    if (!resp.ok) {
      return c.json(
        { error: `Kindle clippings upload failed (${resp.status})` },
        502,
      );
    }
    lastUsbHash = scan.sha256;
    const summary: unknown = await resp.json();
    const stats = await pullDelta({
      store: config.store,
      cloudApiBaseUrl: cloudBase,
      cloudAuthToken: config.cloudAuthToken,
      fetchFn,
    });
    return c.json({ status: "synced", sha256: scan.sha256, summary, stats });
  });

  app.post("/kindle/import-clippings", async (c) => {
    const parsed = ImportClippingsBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid clippings payload" }, 400);
    }
    const resp = await fetchFn(`${cloudBase}/v1/ingestion/kindle-clippings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.cloudAuthToken}`,
      },
      body: JSON.stringify({ clippingsText: parsed.data.clippingsText }),
    });
    if (!resp.ok) {
      return c.json({ error: `Cloud import failed (${resp.status})` }, 502);
    }
    const summary: unknown = await resp.json();
    const stats = await pullDelta({
      store: config.store,
      cloudApiBaseUrl: cloudBase,
      cloudAuthToken: config.cloudAuthToken,
      fetchFn,
    });
    return c.json({ summary, stats });
  });

  app.post("/kindle/import-cloud-html", async (c) => {
    const parsed = ImportCloudHtmlBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid Kindle Cloud payload" }, 400);
    }
    const discovered =
      parsed.data.libraryHtml !== undefined
        ? parseKindleNotebookBooksHtml(parsed.data.libraryHtml)
        : [];
    const results: unknown[] = [];
    for (const book of parsed.data.books) {
      const resp = await fetchFn(`${cloudBase}/v1/ingestion/kindle-cloud`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.cloudAuthToken}`,
        },
        body: JSON.stringify({
          asin: book.asin,
          title: book.title,
          author: book.author ?? null,
          annotationsHtml: book.annotationsHtml,
        }),
      });
      if (!resp.ok) {
        return c.json(
          { error: `Cloud import failed for ${book.asin} (${resp.status})` },
          502,
        );
      }
      results.push(await resp.json());
    }
    const stats = await pullDelta({
      store: config.store,
      cloudApiBaseUrl: cloudBase,
      cloudAuthToken: config.cloudAuthToken,
      fetchFn,
    });
    return c.json({
      discoveredBooksCount: discovered.length,
      syncedBooksCount: results.length,
      results,
      stats,
    });
  });

  app.post("/quick-capture", async (c) => {
    const parsed = QuickCaptureBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid URL payload" }, 400);
    }
    const resp = await fetchFn(`${cloudBase}/v1/documents/save-url`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.cloudAuthToken}`,
      },
      body: JSON.stringify(parsed.data),
    });
    if (!resp.ok) {
      return c.json({ error: `Quick capture failed (${resp.status})` }, 502);
    }
    const saved: unknown = await resp.json();
    const stats = await pullDelta({
      store: config.store,
      cloudApiBaseUrl: cloudBase,
      cloudAuthToken: config.cloudAuthToken,
      fetchFn,
    });
    return c.json({ saved, stats });
  });

  return app;
}
