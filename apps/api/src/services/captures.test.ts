import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  bootSpaceDb,
  captureEvents,
  documents,
  projectItems,
  projects,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import {
  createInMemoryJobTransport,
  JOB_SCHEMAS,
  type JobTransport,
} from "@almetia/jobs";
import { AgentGrantIdSchema, type ApiScope } from "@almetia/schemas";
import { eq, sql } from "drizzle-orm";
import {
  attachDocumentToProject,
  discardCaptureEvent,
  getCaptureEvent,
  listCaptureEvents,
  recordCaptureEvent,
  retryCaptureEvent,
  submitAgentCapture,
  transitionCaptureEvent,
} from "./captures";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aaaa8001-1111-4111-8111-111111111111";

describe("Capture Events service", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let activeProjectId = "";
  let archivedProjectId = "";
  let deletedProjectId = "";
  let docId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_A}, 'cap-svc@almetia.test')
      on conflict (id) do nothing
    `;
    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_A))
      .limit(1);
    const space = spaceRows[0];
    if (space === undefined) {
      throw new Error("Expected Space for test user");
    }
    spaceId = space.id;

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [activeProj] = await tx
          .insert(projects)
          .values({
            spaceId,
            name: `Cap Active ${Date.now()}`,
            status: "active",
          })
          .returning({ id: projects.id });
        const [archivedProj] = await tx
          .insert(projects)
          .values({
            spaceId,
            name: `Cap Archived ${Date.now()}`,
            status: "archived",
          })
          .returning({ id: projects.id });
        const [deletedProj] = await tx
          .insert(projects)
          .values({
            spaceId,
            name: `Cap Deleted ${Date.now()}`,
            status: "active",
            deletedAt: new Date(),
          })
          .returning({ id: projects.id });
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "web",
            title: "Capture Target Doc",
            readingStatus: "inbox",
            brainStatus: "none",
          })
          .returning({ id: documents.id });
        if (
          activeProj === undefined ||
          archivedProj === undefined ||
          deletedProj === undefined ||
          doc === undefined
        ) {
          throw new Error("Failed to seed capture service fixtures");
        }
        activeProjectId = activeProj.id;
        archivedProjectId = archivedProj.id;
        deletedProjectId = deletedProj.id;
        docId = doc.id;
      },
    );
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_A}`;
    await spaceDb.close();
  });

  test("[control:captures-idempotent] commits before target write, returns 409 on payload mismatch, prevents double claim, and reclaims expired lease", async () => {
    const actor = { userId: USER_A, spaceId };
    const key = `svc-idem-${Date.now()}`;
    const payload = { kind: "web_clip", url: "https://example.com/idem" };

    const [first, second] = await Promise.all([
      recordCaptureEvent(spaceDb, actor, {
        provider: "web_clip",
        idempotencyKey: key,
        payload,
      }),
      recordCaptureEvent(spaceDb, actor, {
        provider: "web_clip",
        idempotencyKey: key,
        payload,
      }),
    ]);

    const outcomes = [first, second];
    const claimed = outcomes.filter((o) => o.kind === "claimed");
    const existing = outcomes.filter((o) => o.kind === "existing");
    expect(claimed.length).toBe(1);
    expect(existing.length).toBe(1);
    const won = claimed[0];
    if (won === undefined || won.kind !== "claimed") {
      throw new Error("Expected one claimed outcome");
    }

    const mismatch = await recordCaptureEvent(spaceDb, actor, {
      provider: "web_clip",
      idempotencyKey: key,
      payload: { kind: "web_clip", url: "https://example.com/other" },
    });
    expect(mismatch.kind).toBe("payload_conflict");

    await spaceDb.db
      .update(captureEvents)
      .set({ leaseExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(captureEvents.id, won.event.id));

    const reclaimed = await recordCaptureEvent(spaceDb, actor, {
      provider: "web_clip",
      idempotencyKey: key,
      payload,
    });
    expect(reclaimed.kind).toBe("claimed");
    if (reclaimed.kind !== "claimed") {
      throw new Error("Expected expired lease reclaim");
    }
    expect(reclaimed.event.id).toBe(won.event.id);
    expect(reclaimed.claimToken).not.toBe(won.claimToken);

    const staleFinish = await transitionCaptureEvent(spaceDb, actor, {
      kind: "complete",
      eventId: won.event.id,
      claimToken: won.claimToken,
      resultDocumentId: docId,
    });
    expect(staleFinish.kind).toBe("fenced_out");

    const failed = await transitionCaptureEvent(spaceDb, actor, {
      kind: "fail",
      eventId: reclaimed.event.id,
      claimToken: reclaimed.claimToken,
      errorCode: "target_db_error",
      errorMessage: "Simulated target transaction rollback",
    });
    expect(failed.kind).toBe("updated");
    if (failed.kind === "updated") {
      expect(failed.event.state).toBe("failed");
      expect(failed.event.errorCode).toBe("target_db_error");
    }
  });

  test("handles deleted Project fallbackToInbox true vs false and allows archived Projects", async () => {
    const actor = { userId: USER_A, spaceId };

    const archivedOk = await recordCaptureEvent(spaceDb, actor, {
      provider: "web_clip",
      idempotencyKey: `archived-proj-${Date.now()}`,
      payload: { kind: "web_clip", url: "https://example.com/archived" },
      destinationProjectId: archivedProjectId,
      fallbackToInbox: false,
    });
    expect(archivedOk.kind).toBe("claimed");
    if (archivedOk.kind === "claimed") {
      expect(archivedOk.destinationProjectId).toBe(archivedProjectId);
      expect(archivedOk.resolvedToInbox).toBe(false);
    }

    const fallbackTrue = await recordCaptureEvent(spaceDb, actor, {
      provider: "web_clip",
      idempotencyKey: `deleted-fallback-true-${Date.now()}`,
      payload: { kind: "web_clip", url: "https://example.com/fb-true" },
      destinationProjectId: deletedProjectId,
      fallbackToInbox: true,
    });
    expect(fallbackTrue.kind).toBe("claimed");
    if (fallbackTrue.kind === "claimed") {
      expect(fallbackTrue.destinationProjectId).toBeNull();
      expect(fallbackTrue.resolvedToInbox).toBe(true);
    }

    const fallbackFalse = await recordCaptureEvent(spaceDb, actor, {
      provider: "web_clip",
      idempotencyKey: `deleted-fallback-false-${Date.now()}`,
      payload: { kind: "web_clip", url: "https://example.com/fb-false" },
      destinationProjectId: deletedProjectId,
      fallbackToInbox: false,
    });
    expect(fallbackFalse.kind).toBe("project_not_found");
    if (fallbackFalse.kind === "project_not_found") {
      expect(fallbackFalse.event.state).toBe("failed");
      expect(fallbackFalse.event.errorCode).toBe("project_not_found");
    }
  });

  test("[control:captures-replay-bounds] enforces atomic retry claim, discard fencing, dispatch-failure revert, and retry cap", async () => {
    const actor = { userId: USER_A, spaceId };
    const created = await recordCaptureEvent(spaceDb, actor, {
      provider: "web_clip",
      idempotencyKey: `replay-bounds-${Date.now()}`,
      payload: { kind: "web_clip", url: "https://example.com/retry-test" },
      destinationProjectId: activeProjectId,
    });
    if (created.kind !== "claimed") {
      throw new Error("Expected initial claim");
    }
    await transitionCaptureEvent(spaceDb, actor, {
      kind: "fail",
      eventId: created.event.id,
      claimToken: created.claimToken,
      errorCode: "fetch_timeout",
      errorMessage: "Initial fetch timed out",
    });

    const failingTransport: JobTransport = {
      trigger: async () => {
        throw new Error("Trigger 503 unavailable");
      },
    };
    const reverted = await retryCaptureEvent(
      spaceDb,
      actor,
      failingTransport,
      created.event.id,
      { maxRetries: 2 },
    );
    expect(reverted.kind).toBe("ok");
    if (reverted.kind === "ok") {
      expect(reverted.jobQueued).toBe(false);
      expect(reverted.event.state).toBe("failed");
      expect(reverted.event.errorCode).toBe("dispatch_failed");
      expect(reverted.event.retryCount).toBe(1);
    }

    const goodTransport = createInMemoryJobTransport();
    const [r1, r2] = await Promise.all([
      retryCaptureEvent(spaceDb, actor, goodTransport, created.event.id, {
        maxRetries: 2,
      }),
      retryCaptureEvent(spaceDb, actor, goodTransport, created.event.id, {
        maxRetries: 2,
      }),
    ]);
    const retryWinners = [r1, r2].filter((r) => r.kind === "ok");
    const retryConflicts = [r1, r2].filter((r) => r.kind === "conflict");
    expect(retryWinners.length).toBe(1);
    expect(retryConflicts.length).toBe(1);
    expect(goodTransport.runs.length).toBe(1);
    const replayPayload = goodTransport.runs[0]?.payload;
    expect(replayPayload?.captureEventId).toBe(created.event.id);
    const replayClaimToken = replayPayload?.claimToken ?? "";

    const discarded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => discardCaptureEvent(tx, spaceId, created.event.id),
    );
    expect(discarded.kind).toBe("ok");

    const fencedComplete = await transitionCaptureEvent(spaceDb, actor, {
      kind: "complete",
      eventId: created.event.id,
      claimToken: replayClaimToken,
      resultDocumentId: docId,
    });
    expect(fencedComplete.kind).toBe("fenced_out");

    const retryDiscarded = await retryCaptureEvent(
      spaceDb,
      actor,
      goodTransport,
      created.event.id,
      { maxRetries: 5 },
    );
    expect(retryDiscarded.kind).toBe("conflict");
    if (retryDiscarded.kind === "conflict") {
      expect(retryDiscarded.code).toBe("capture_terminal");
    }

    const fetched = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const one = await getCaptureEvent(tx, spaceId, created.event.id);
        const list = await listCaptureEvents(tx, spaceId, {
          state: "discarded",
          limit: 10,
        });
        return { one, list };
      },
    );
    expect(fetched.one?.state).toBe("discarded");
    expect(fetched.list.some((item) => item.id === created.event.id)).toBe(
      true,
    );
  });

  test("rejects retry once retry_count reaches maxRetries", async () => {
    const actor = { userId: USER_A, spaceId };
    const created = await recordCaptureEvent(spaceDb, actor, {
      provider: "note",
      idempotencyKey: `retry-cap-${Date.now()}`,
      payload: { kind: "note", slug: "cap-note" },
    });
    if (created.kind !== "claimed") {
      throw new Error("Expected initial claim");
    }
    await transitionCaptureEvent(spaceDb, actor, {
      kind: "fail",
      eventId: created.event.id,
      claimToken: created.claimToken,
      errorCode: "boom",
      errorMessage: "failed",
    });
    await spaceDb.db.execute(
      sql`update public.capture_events set retry_count = 5 where id = ${created.event.id}::uuid`,
    );

    const capped = await retryCaptureEvent(
      spaceDb,
      actor,
      createInMemoryJobTransport(),
      created.event.id,
      { maxRetries: 5 },
    );
    expect(capped.kind).toBe("conflict");
    if (capped.kind === "conflict") {
      expect(capped.code).toBe("retry_limit_reached");
    }
  });

  test("attachDocumentToProject locks and rejects soft-deleted Projects without inserting project_items", async () => {
    const result = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => attachDocumentToProject(tx, spaceId, deletedProjectId, docId),
    );
    expect(result).toBe("project_not_found");

    const memberships = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(eq(projectItems.projectId, deletedProjectId));
    expect(memberships).toHaveLength(0);
  });

  test("listCaptureEvents projects only summary columns and excludes raw payload JSONB", async () => {
    await recordCaptureEvent(
      spaceDb,
      { userId: USER_A, spaceId },
      {
        provider: "web_clip",
        idempotencyKey: `summary-proj-${Date.now()}`,
        payload: { kind: "web_clip", url: "https://example.com/big-payload" },
      },
    );
    let selectedFields: unknown = "not-called";
    const rows = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const observedTx = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === "select") {
              return (...args: unknown[]) => {
                selectedFields = args[0];
                return Reflect.apply(target.select, target, args);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        return listCaptureEvents(observedTx, spaceId, { limit: 20 });
      },
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(typeof selectedFields).toBe("object");
    expect(selectedFields).not.toBeNull();
    if (typeof selectedFields === "object" && selectedFields !== null) {
      expect("payload" in selectedFields).toBe(false);
      expect("id" in selectedFields).toBe(true);
      expect("state" in selectedFields).toBe(true);
    }
  });

  async function createCaptureAgent() {
    const tokenId = randomUUID();
    const grantId = AgentGrantIdSchema.parse(randomUUID());
    const scopes: ApiScope[] = ["capture:read", "capture:write"];
    await spaceDb.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes) values
      (${tokenId}, ${spaceId}, ${`Agent Retry PAT ${tokenId}`}, ${createHash("sha256").update(tokenId).digest("hex")}, ${scopes})`;
    await spaceDb.client`insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at) values
      (${grantId}, ${spaceId}, ${tokenId}, 'Agent Retry Grant', ${scopes}, now() + interval '1 day')`;
    await spaceDb.client`insert into public.agent_grant_projects (space_id, grant_id, project_id) values
      (${spaceId}, ${grantId}, ${activeProjectId})`;
    return {
      kind: "pat",
      userId: USER_A,
      spaceId,
      grantId,
      tokenId,
      scopes,
      grantOperations: scopes,
      plan: "trial",
      trialEndsAt: null,
    } as const;
  }

  test("keeps the committed result if the dispatch reply is lost [control:agent-receipt-race]", async () => {
    const agent = await createCaptureAgent();
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => attachDocumentToProject(tx, spaceId, activeProjectId, docId),
    );
    const transport = createInMemoryJobTransport(async ({ payload }) => {
      const { captureEventId, claimToken } =
        JOB_SCHEMAS["capture.replay"].parse(payload);
      await transitionCaptureEvent(
        spaceDb,
        { userId: USER_A, spaceId },
        {
          kind: "complete",
          eventId: captureEventId,
          claimToken,
          resultDocumentId: docId,
        },
      );
      throw new Error("Lost dispatch reply");
    });
    const input = {
      provider: "web_clip",
      destinationProjectId: activeProjectId,
      payload: { kind: "web_clip", url: "https://example.test/fast" },
    } as const;
    const first = await submitAgentCapture(spaceDb, transport, agent, input);
    if (first.kind !== "submitted") {
      throw new Error("Expected a receipt after the worker committed");
    }
    expect(first).toMatchObject({
      kind: "submitted",
      jobQueued: false,
      deduplicated: false,
      event: {
        state: "completed",
        resultDocumentId: docId,
        errorCode: null,
        webCopyStatus: null,
        citation: null,
      },
    });
    expect(await submitAgentCapture(spaceDb, transport, agent, input)).toEqual({
      ...first,
      deduplicated: true,
    });
    expect(transport.runs).toHaveLength(1);
  });

  test("reclaims the same agent Capture Event after a dispatch failure [control:agent-receipt-retry]", async () => {
    const agent = await createCaptureAgent();
    const failingTransport: JobTransport = {
      trigger: async () => {
        throw new Error("Trigger 503 unavailable");
      },
    };
    const input = {
      provider: "note",
      destinationProjectId: activeProjectId,
      payload: {
        kind: "note",
        createOnly: true,
        title: "Transient Agent Note",
        bodyMarkdown: "Retry me once transport recovers.",
      },
    } as const;
    const first = await submitAgentCapture(
      spaceDb,
      failingTransport,
      agent,
      input,
    );
    expect(first.kind).toBe("submitted");
    if (first.kind !== "submitted") {
      throw new Error("Expected the stored dispatch failure");
    }
    expect(first.jobQueued).toBe(false);
    expect(first.event.state).toBe("failed");
    expect(first.event.errorCode).toBe("dispatch_failed");

    const healthyTransport = createInMemoryJobTransport();
    const retried = await submitAgentCapture(
      spaceDb,
      healthyTransport,
      agent,
      input,
    );
    expect(retried.kind).toBe("submitted");
    if (retried.kind !== "submitted") {
      throw new Error("Expected a retry receipt");
    }
    expect(retried.jobQueued).toBe(true);
    expect(retried.deduplicated).toBe(true);
    expect(retried.event.id).toBe(first.event.id);
    expect(retried.event.state).toBe("processing");
    expect(healthyTransport.runs).toHaveLength(1);
    expect(healthyTransport.runs[0]?.taskId).toBe("capture.replay");
  });
});
