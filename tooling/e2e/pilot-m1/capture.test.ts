import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import { resolve } from "node:path";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  documents,
  documentSnapshots,
  type SpaceDb,
  spaces,
} from "@almetia/db";
import { makeGuardedWebFetchLayer } from "@almetia/domain-ingestion";
import { createInMemoryJobTransport, type JobTransport } from "@almetia/jobs";
import {
  executeCacheDocumentUrl,
  STALL_TIMEOUT_MS,
  sweepStalled,
} from "@almetia/tasks/documents";
import { and, eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const PILOT_USER = "ee111111-1111-4111-8111-111111111111";
const SERVE_PATH = resolve(import.meta.dir, "../../../apps/api/src/serve.ts");

const FIXTURE_PAGES = [
  {
    slug: "article-1",
    title: "Commonplace Memory Systems",
    body: "Saving articles into a personal commonplace book works only when every link reaches an archived Snapshot with clean typography and durable citations.",
  },
  {
    slug: "article-2",
    title: "Guarded Fetch Boundaries",
    body: "Validating every resolved address and pinning that IP on the socket stops private network probing and DNS rebinding across redirects.",
  },
  {
    slug: "article-3",
    title: "Canonical URL Identity",
    body: "Normalizing tracking parameters, fragments, and trailing slashes keeps two forms of one link mapped to one Document in a Space.",
  },
  {
    slug: "article-4",
    title: "Allow-List HTML Sanitisation",
    body: "Passing every fetched and imported Snapshot through one allow-list sanitiser removes scripts, iframes, inline handlers, and javascript links.",
  },
  {
    slug: "article-5",
    title: "Explicit Job Transport Contracts",
    body: "Failing production startup when the background queue secret is missing prevents silent queues that leave saved links pending forever.",
  },
] as const;

const SaveUrlRespSchema = z.object({
  document: z.object({
    id: z.string(),
    canonicalUrl: z.string().nullable(),
    fetchStatus: z.string(),
    fetchError: z.string().nullable().optional(),
  }),
  jobQueued: z.boolean(),
  deduplicated: z.boolean(),
});

const DetailRespSchema = z.object({
  document: z.object({
    id: z.string(),
    title: z.string(),
    fetchStatus: z.string(),
    fetchError: z.string().nullable().optional(),
    fetchAttempts: z.number().optional(),
  }),
  snapshot: z
    .object({
      id: z.string(),
      markdownContent: z.string(),
      extractedWith: z.string(),
    })
    .nullable(),
});

const RetryRespSchema = z.object({
  document: z.object({
    id: z.string(),
    fetchStatus: z.string(),
    fetchError: z.string().nullable(),
  }),
  jobQueued: z.boolean(),
  idempotencyKey: z.string().nullable(),
});

describe("Almetia Pilot M1 B01/S1 Capture Journey", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let jwt = "";
  let jwksFetch: (url: string) => Promise<Response>;
  let server: http.Server;
  let port = 0;
  let flakyShouldPass = false;
  const blockedHits: string[] = [];

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${PILOT_USER}, 'pilot-m1-b01@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, PILOT_USER));
    const spaceRow = rows[0];
    if (spaceRow === undefined) {
      throw new Error("Expected Space for PILOT_USER");
    }
    spaceId = spaceRow.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "pilot-b01-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "pilot-b01-k1" })
      .setSubject(PILOT_USER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    server = http.createServer((req, res) => {
      const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (urlPath === "/secret-blocked") {
        blockedHits.push(urlPath);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("blocked secret");
        return;
      }
      if (urlPath === "/flaky") {
        if (!flakyShouldPass) {
          res.writeHead(503, { "content-type": "text/plain" });
          res.end("temporarily unavailable");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          "<!doctype html><html><head><title>Recovered Essay</title></head><body><article><h1>Recovered Essay</h1><p>Retrying a transiently failed Document with a new idempotency key succeeds cleanly and writes an archived Snapshot into the Space.</p></article></body></html>",
        );
        return;
      }
      const page = FIXTURE_PAGES.find((p) => `/${p.slug}` === urlPath);
      if (page === undefined) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>${page.title}</title></head><body><article><h1>${page.title}</h1><p>${page.body}</p><script>window.bad = 1;</script><img src="https://cdn.example.com/ok.png" onerror="alert(1)" /></article></body></html>`,
      );
    });
    await new Promise<void>((resolveListen) =>
      server.listen(0, "127.0.0.1", resolveListen),
    );
    const addr = server.address();
    port = typeof addr === "object" && addr !== null ? addr.port : 0;
  });

  afterAll(async () => {
    server.close();
    await spaceDb.client`delete from auth.users where id = ${PILOT_USER}`;
    await spaceDb.close();
  });

  test("caches 5 of 5 fixture pages to ready with sanitized Snapshots [control:pilot-m1-fixture-cache]", async () => {
    const transport = createInMemoryJobTransport();
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/pilot-b01", fetchFn: jwksFetch },
      jobTransport: transport,
    });
    const webFetchLayer = makeGuardedWebFetchLayer({
      lookup: async (hostname) => {
        if (hostname === "fixtures.almetia.test") {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        return [{ address: "127.0.0.1", family: 4 }];
      },
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });

    const docIds: string[] = [];
    for (const page of FIXTURE_PAGES) {
      const saveResp = await apiApp.request("/v1/documents/save-url", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          url: `http://fixtures.almetia.test:${port}/${page.slug}?utm_source=pilot`,
        }),
      });
      expect(saveResp.status).toBe(200);
      const saved = SaveUrlRespSchema.parse(await saveResp.json());
      expect(saved.jobQueued).toBe(true);
      expect(saved.document.fetchStatus).toBe("pending");
      docIds.push(saved.document.id);
    }

    expect(transport.runs.length).toBe(5);
    let readyCount = 0;
    for (const run of transport.runs) {
      const docId = run.payload.documentId ?? "";
      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId: docId },
        { spaceDb, webFetchLayer },
      );
      expect(settled.status).toBe("ready");
      if (settled.status === "ready") {
        readyCount += 1;
      }
    }
    expect(readyCount).toBe(5);

    for (const [idx, docId] of docIds.entries()) {
      const detailResp = await apiApp.request(
        `/v1/documents/detail?documentId=${docId}`,
        { headers: { authorization: `Bearer ${jwt}` } },
      );
      expect(detailResp.status).toBe(200);
      const detail = DetailRespSchema.parse(await detailResp.json());
      expect(detail.document.fetchStatus).toBe("ready");
      expect(detail.document.fetchError).toBeNull();
      expect(detail.snapshot).not.toBeNull();
      expect(detail.snapshot?.markdownContent).toContain(
        FIXTURE_PAGES[idx]?.body ?? "",
      );
    }
  });

  test("fails every blocked IP range and DNS rebinding answer with blocked_target [control:pilot-m1-blocked-targets]", async () => {
    const transport = createInMemoryJobTransport();
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/pilot-b01", fetchFn: jwksFetch },
      jobTransport: transport,
    });

    const blockedUrls = [
      `http://127.0.0.1:${port}/secret-blocked`,
      "http://10.0.0.1/private",
      "http://172.16.0.1/private",
      "http://192.168.1.1/private",
      "http://169.254.169.254/latest/meta-data",
      "http://100.64.0.1/cgnat",
      "http://0.0.0.0/unspecified",
      "http://[::1]/loopback6",
      "http://[fc00::1]/ula6",
      "http://[fe80::1]/linklocal6",
      "http://[::ffff:127.0.0.1]/mapped",
    ];

    const guardLayer = makeGuardedWebFetchLayer({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });

    for (const url of blockedUrls) {
      const saveResp = await apiApp.request("/v1/documents/save-url", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ url }),
      });
      expect(saveResp.status).toBe(200);
      const saved = SaveUrlRespSchema.parse(await saveResp.json());

      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId: saved.document.id },
        { spaceDb, webFetchLayer: guardLayer },
      );
      expect(settled).toEqual({
        status: "failed",
        documentId: saved.document.id,
        error: "blocked_target",
        attempts: 1,
      });

      const retryBlocked = await apiApp.request("/v1/documents/retry-cache", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ documentId: saved.document.id }),
      });
      expect(retryBlocked.status).toBe(400);
    }

    let rebindLookupCount = 0;
    const rebindLayer = makeGuardedWebFetchLayer({
      lookup: async () => {
        rebindLookupCount += 1;
        if (rebindLookupCount === 1) {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        return [{ address: "127.0.0.1", family: 4 }];
      },
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });

    const rebindSave = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: `http://rebind.almetia.test:${port}/secret-blocked`,
      }),
    });
    expect(rebindSave.status).toBe(200);
    const rebindDoc = SaveUrlRespSchema.parse(await rebindSave.json());

    const rebindSettled = await executeCacheDocumentUrl(
      { spaceId, documentId: rebindDoc.document.id },
      { spaceDb, webFetchLayer: rebindLayer },
    );
    expect(rebindSettled).toEqual({
      status: "failed",
      documentId: rebindDoc.document.id,
      error: "blocked_target",
      attempts: 1,
    });
    expect(blockedHits).toEqual([]);
  });

  test("matches stored raw utm_source URL when saving canonical form [control:pilot-m1-canonical-save]", async () => {
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/pilot-b01", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const [legacy] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Older Raw URL Document",
        canonicalUrl: "https://canon.almetia.test/guide?utm_source=hn",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    expect(legacy?.id).toBeDefined();

    const saveResp = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: "https://canon.almetia.test/guide" }),
    });
    expect(saveResp.status).toBe(200);
    const body = SaveUrlRespSchema.parse(await saveResp.json());
    expect(body.document.id).toBe(legacy?.id ?? "");
    expect(body.deduplicated).toBe(true);
  });

  test("retries a failed Document with a new idempotency key and sweeps stalled Documents [control:pilot-m1-retry-cache]", async () => {
    const transport = createInMemoryJobTransport();
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/pilot-b01", fetchFn: jwksFetch },
      jobTransport: transport,
    });
    const webFetchLayer = makeGuardedWebFetchLayer({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });

    flakyShouldPass = false;
    const saveResp = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: `http://fixtures.almetia.test:${port}/flaky`,
      }),
    });
    expect(saveResp.status).toBe(200);
    const saved = SaveUrlRespSchema.parse(await saveResp.json());
    expect(transport.runs.length).toBe(1);
    const firstKey = transport.runs[0]?.idempotencyKey;

    const firstAttempt = await executeCacheDocumentUrl(
      { spaceId, documentId: saved.document.id },
      { spaceDb, webFetchLayer },
    );
    expect(firstAttempt.status).toBe("failed");

    flakyShouldPass = true;
    const retryResp = await apiApp.request("/v1/documents/retry-cache", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ documentId: saved.document.id }),
    });
    expect(retryResp.status).toBe(200);
    const retried = RetryRespSchema.parse(await retryResp.json());
    expect(retried.document.fetchStatus).toBe("pending");
    expect(retried.jobQueued).toBe(true);
    expect(transport.runs.length).toBe(2);
    expect(transport.runs[1]?.idempotencyKey).not.toBe(firstKey);

    const secondAttempt = await executeCacheDocumentUrl(
      { spaceId, documentId: saved.document.id },
      { spaceDb, webFetchLayer },
    );
    expect(secondAttempt.status).toBe("ready");

    const now = new Date();
    const [stalledDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Stalled Link",
        canonicalUrl: "https://stalled.almetia.test/item",
        fetchStatus: "fetching",
        updatedAt: new Date(now.getTime() - STALL_TIMEOUT_MS - 60_000),
      })
      .returning({ id: documents.id });
    const swept = await sweepStalled(spaceDb, { now, spaceId });
    expect(swept.stalledDocumentIds).toContain(stalledDoc?.id ?? "");
  });

  test("re-saving a retryable failed URL resets it to pending so executeCacheDocumentUrl caches it to ready while blocked_target stays failed", async () => {
    const transport = createInMemoryJobTransport();
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/pilot-b01", fetchFn: jwksFetch },
      jobTransport: transport,
    });
    const webFetchLayer = makeGuardedWebFetchLayer({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });

    flakyShouldPass = false;
    const resaveUrl = `http://fixtures.almetia.test:${port}/flaky?case=resave`;
    const firstSave = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: resaveUrl }),
    });
    expect(firstSave.status).toBe(200);
    const savedFirst = SaveUrlRespSchema.parse(await firstSave.json());
    expect(transport.runs.length).toBe(1);
    const firstKey = transport.runs[0]?.idempotencyKey;

    const failedAttempt = await executeCacheDocumentUrl(
      { spaceId, documentId: savedFirst.document.id },
      { spaceDb, webFetchLayer },
    );
    expect(failedAttempt.status).toBe("failed");

    flakyShouldPass = true;
    const secondSave = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: resaveUrl }),
    });
    expect(secondSave.status).toBe(200);
    const savedSecond = SaveUrlRespSchema.parse(await secondSave.json());
    expect(savedSecond.deduplicated).toBe(true);
    expect(savedSecond.jobQueued).toBe(true);
    expect(savedSecond.document.fetchStatus).toBe("pending");
    expect(savedSecond.document.fetchError).toBeNull();
    expect(transport.runs.length).toBe(2);
    expect(transport.runs[1]?.idempotencyKey).not.toBe(firstKey);

    const recoveredAttempt = await executeCacheDocumentUrl(
      { spaceId, documentId: savedFirst.document.id },
      { spaceDb, webFetchLayer },
    );
    expect(recoveredAttempt.status).toBe("ready");

    const blockedSave = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: `http://127.0.0.1:${port}/secret-blocked?case=resave-blocked`,
      }),
    });
    expect(blockedSave.status).toBe(200);
    const blockedDoc = SaveUrlRespSchema.parse(await blockedSave.json());
    const blockedRun = await executeCacheDocumentUrl(
      { spaceId, documentId: blockedDoc.document.id },
      { spaceDb, webFetchLayer },
    );
    expect(blockedRun).toEqual({
      status: "failed",
      documentId: blockedDoc.document.id,
      error: "blocked_target",
      attempts: 1,
    });
    const runsBeforeBlockedResave = transport.runs.length;
    const blockedResave = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: `http://127.0.0.1:${port}/secret-blocked?case=resave-blocked`,
      }),
    });
    expect(blockedResave.status).toBe(200);
    const blockedResaved = SaveUrlRespSchema.parse(await blockedResave.json());
    expect(blockedResaved.jobQueued).toBe(false);
    expect(blockedResaved.document.fetchStatus).toBe("failed");
    expect(blockedResaved.document.fetchError).toBe("blocked_target");
    expect(transport.runs.length).toBe(runsBeforeBlockedResave);
  });

  test("re-saving a Document stalled before its first fetch dispatches once across 4 concurrent calls and caches to ready", async () => {
    const transport = createInMemoryJobTransport();
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/pilot-b01", fetchFn: jwksFetch },
      jobTransport: transport,
    });
    const webFetchLayer = makeGuardedWebFetchLayer({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });

    const stalledUrl = `http://fixtures.almetia.test:${port}/flaky?case=stalled-zero-attempts`;
    const initialSave = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: stalledUrl }),
    });
    expect(initialSave.status).toBe(200);
    const savedInitial = SaveUrlRespSchema.parse(await initialSave.json());
    expect(savedInitial.jobQueued).toBe(true);
    expect(transport.runs.length).toBe(1);
    const firstKey = transport.runs[0]?.idempotencyKey;
    expect(firstKey).toBeDefined();

    const futureNow = new Date(Date.now() + STALL_TIMEOUT_MS + 60_000);
    const swept = await sweepStalled(spaceDb, { now: futureNow, spaceId });
    expect(swept.stalledDocumentIds).toContain(savedInitial.document.id);

    const [stalledRow] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
        fetchAttempts: documents.fetchAttempts,
      })
      .from(documents)
      .where(eq(documents.id, savedInitial.document.id));
    expect(stalledRow).toEqual({
      fetchStatus: "failed",
      fetchError: "stalled",
      fetchAttempts: 0,
    });

    flakyShouldPass = true;
    const concurrentResaves = await Promise.all(
      Array.from({ length: 4 }, () =>
        apiApp.request("/v1/documents/save-url", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({ url: stalledUrl }),
        }),
      ),
    );
    const parsedResaves = await Promise.all(
      concurrentResaves.map(async (resp) => {
        expect(resp.status).toBe(200);
        return SaveUrlRespSchema.parse(await resp.json());
      }),
    );

    expect(parsedResaves.filter((item) => item.jobQueued).length).toBe(1);
    expect(parsedResaves.filter((item) => !item.jobQueued).length).toBe(3);
    expect(transport.runs.length).toBe(2);
    expect(transport.runs[1]?.idempotencyKey).not.toBe(firstKey);

    const settled = await executeCacheDocumentUrl(
      { spaceId, documentId: savedInitial.document.id },
      { spaceDb, webFetchLayer },
    );
    expect(settled.status).toBe("ready");

    const detailResp = await apiApp.request(
      `/v1/documents/detail?documentId=${savedInitial.document.id}`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(detailResp.status).toBe(200);
    const detail = DetailRespSchema.parse(await detailResp.json());
    expect(detail.document.fetchStatus).toBe("ready");
    expect(detail.document.fetchError).toBeNull();
    expect(detail.snapshot).not.toBeNull();
  });

  test("recovers immediately when initial saveUrl transport fails and caches to ready after recovery", async () => {
    let shouldFail = true;
    const runs: { readonly idempotencyKey: string; readonly ok: boolean }[] =
      [];
    let seq = 0;
    const transport: JobTransport = {
      async trigger({ idempotencyKey }) {
        if (shouldFail) {
          runs.push({ idempotencyKey, ok: false });
          throw new Error("Simulated queue outage");
        }
        seq += 1;
        runs.push({ idempotencyKey, ok: true });
        return { runId: `pilot_recover_${String(seq)}` };
      },
    };
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/pilot-b01", fetchFn: jwksFetch },
      jobTransport: transport,
    });
    const webFetchLayer = makeGuardedWebFetchLayer({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });

    const recoveryUrl = `http://fixtures.almetia.test:${port}/flaky?case=dispatch-recovery`;
    const failedInit = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: recoveryUrl }),
    });
    expect(failedInit.status).toBe(200);
    const failedBody = SaveUrlRespSchema.parse(await failedInit.json());
    expect(failedBody.jobQueued).toBe(false);
    expect(failedBody.document.fetchStatus).toBe("failed");
    expect(failedBody.document.fetchError).toBe(
      "dispatch_failed: Failed to enqueue background job",
    );
    expect(runs.length).toBe(1);
    const initialKey = runs[0]?.idempotencyKey;

    shouldFail = false;
    flakyShouldPass = true;
    const concurrentRepeats = await Promise.all(
      Array.from({ length: 4 }, () =>
        apiApp.request("/v1/documents/save-url", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({ url: recoveryUrl }),
        }),
      ),
    );
    const parsedRepeats = await Promise.all(
      concurrentRepeats.map(async (resp) => {
        expect(resp.status).toBe(200);
        return SaveUrlRespSchema.parse(await resp.json());
      }),
    );
    expect(parsedRepeats.filter((item) => item.jobQueued).length).toBe(1);
    expect(parsedRepeats.filter((item) => !item.jobQueued).length).toBe(3);
    expect(runs.length).toBe(2);
    expect(runs[1]?.ok).toBe(true);
    expect(runs[1]?.idempotencyKey).not.toBe(initialKey);

    const settled = await executeCacheDocumentUrl(
      { spaceId, documentId: failedBody.document.id },
      { spaceDb, webFetchLayer },
    );
    expect(settled.status).toBe("ready");

    const detailResp = await apiApp.request(
      `/v1/documents/detail?documentId=${failedBody.document.id}`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(detailResp.status).toBe(200);
    const detail = DetailRespSchema.parse(await detailResp.json());
    expect(detail.document.fetchStatus).toBe("ready");
    expect(detail.document.fetchError).toBeNull();
    expect(detail.snapshot).not.toBeNull();
  });

  test("strips script and onerror from newsletter import Snapshots [control:pilot-m1-newsletter-sanitize]", async () => {
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/pilot-b01", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const resp = await apiApp.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        from: "Digest <digest@almetia.test>",
        to: "abc1234567@inbox.almetia.com",
        subject: "Pilot Newsletter Safety Check",
        html: '<p>Readable newsletter text.</p><script>alert("xss")</script><img src="https://cdn.example.com/a.png" onerror="steal()" /><iframe src="https://evil.test"></iframe><a href="javascript:evil()">Link</a>',
      }),
    });
    expect(resp.status).toBe(200);

    const [doc] = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.title, "Pilot Newsletter Safety Check"),
        ),
      );
    expect(doc?.id).toBeDefined();

    const [snap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          eq(documentSnapshots.documentId, doc?.id ?? ""),
        ),
      );
    expect(snap).toBeDefined();
    const combined = `${snap?.markdownContent ?? ""}\n${snap?.sanitizedHtml ?? ""}`;
    expect(combined).toContain("Readable newsletter text.");
    expect(combined).not.toContain("<script");
    expect(combined).not.toContain("onerror");
    expect(combined).not.toContain("<iframe");
    expect(combined).not.toContain("javascript:");
  });

  test("exits with code 1 when production API boots without TRIGGER_SECRET_KEY [control:pilot-m1-prod-boot]", async () => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (key === "TRIGGER_SECRET_KEY" || key === "TRIGGER_API_URL") continue;
      env[key] = value;
    }
    env.NODE_ENV = "production";
    env.ALMETIA_API_PORT = "0";
    env.DATABASE_URL = "postgresql://invalid:invalid@127.0.0.1:1/unused";

    const proc = Bun.spawn(["bun", SERVE_PATH], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    expect(exitCode).toBe(1);
  });
});
