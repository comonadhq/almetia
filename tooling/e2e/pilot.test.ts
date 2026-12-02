import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  bootSpaceDb,
  documents,
  highlights,
  notes,
  projects,
  reviewEvents,
  type SpaceDb,
  spaces,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  BillingStatusSchema,
  encodeZipArchive,
  ExportBundleV1Schema,
  ExportRestoreSummarySchema,
  listZipEntries,
  SPACE_DELETE_CONFIRMATION,
  WeeklyLoopMetricsSchema,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  flushOutbox,
  openAutoSqlite,
  pullSpacePages,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../../apps/api/src/app";
import type { FetchLike } from "../../apps/api/src/auth/jwks";
import type {
  StripeBillingClient,
  StripeOpenCheckoutSession,
} from "../../apps/api/src/services/billing";
import { signStripeWebhookPayload } from "../../apps/api/src/webhooks/stripe";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const STRIPE_SECRET = "whsec_b18_pilot_5stage_secret_0123456789";

function createPilotStripeClient(cancelled: string[]): StripeBillingClient {
  let seq = 0;
  const openSessionsByCustomer = new Map<string, StripeOpenCheckoutSession[]>();
  return {
    async createCustomer({ spaceId }) {
      seq += 1;
      return { id: `cus_pilot_${spaceId.slice(0, 8)}_${String(seq)}` };
    },
    async createCheckoutSession({
      customerId,
      priceId,
      successUrl,
      cancelUrl,
    }) {
      seq += 1;
      const session = {
        id: `cs_pilot_${String(seq)}`,
        url: `https://checkout.stripe.com/c/pay/${priceId}_${String(seq)}`,
      };
      const existing = openSessionsByCustomer.get(customerId) ?? [];
      existing.push({
        id: session.id,
        url: session.url,
        priceId,
        successUrl,
        cancelUrl,
      });
      openSessionsByCustomer.set(customerId, existing);
      return session;
    },
    async listOpenCheckoutSessions(customerId) {
      return [...(openSessionsByCustomer.get(customerId) ?? [])];
    },
    async expireCheckoutSession(sessionId) {
      for (const [custId, list] of openSessionsByCustomer.entries()) {
        openSessionsByCustomer.set(
          custId,
          list.filter((session) => session.id !== sessionId),
        );
      }
    },
    async listCustomerSubscriptions() {
      return [];
    },
    async retrieveSubscription(subscriptionId) {
      return {
        id: subscriptionId,
        status: "active",
        currentPeriodEnd: null,
      };
    },
    async createPortalSession({ customerId }) {
      return { url: `https://billing.stripe.com/p/session/${customerId}` };
    },
    async cancelSubscription(subscriptionId) {
      cancelled.push(subscriptionId);
      return { cancelled: true };
    },
  };
}

describe("Almetia Paid Pilot 5-Stage End-to-End Journey [criterion:B18-PILOT-E2E-1] [prop:b18-pilot-5-stages] [control:b18-pilot-5-stages]", () => {
  let spaceDb: SpaceDb;
  let jwksFetch: FetchLike;
  let signJwt: (userId: string) => Promise<string>;
  const userAId = randomUUID();
  const userBId = randomUUID();
  const eventPrefix = `evt_pilot5_${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "pilot5-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    signJwt = (userId: string) =>
      new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "pilot5-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("15m")
        .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from private.stripe_webhook_events
      where event_id like ${`${eventPrefix}%`}
    `;
    await spaceDb.client`
      delete from auth.users where id in (${userAId}, ${userBId})
    `;
    await spaceDb.close();
  });

  test("passes 5 of 5 pilot journey stages from sign-up and Readwise import through offline read, review, export/restore, Stripe lifecycle, weekly loop, and Space deletion", async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1_000);
    const cancelledSubs: string[] = [];

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/pilot5", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      billing: {
        stripeClient: createPilotStripeClient(cancelledSubs),
        priceIdMonthly: "price_pilot_monthly_10",
        priceIdAnnual: "price_pilot_annual_96",
        webhookSecret: STRIPE_SECRET,
        nowMs: () => nowMs,
      },
    });

    const appFetch: SyncFetch = (input, init) => {
      const target = new URL(input);
      return Promise.resolve(
        app.request(`${target.pathname}${target.search}`, init),
      );
    };

    // =========================================================================
    // STAGE 1: Sign-up (14-day cardless trial) + Readwise import + Onboarding
    // =========================================================================
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${userAId}, ${`pilot-reader-a-${userAId.slice(0, 6)}@almetia.test`}),
        (${userBId}, ${`pilot-reader-b-${userBId.slice(0, 6)}@almetia.test`})
    `;

    const [spaceA] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userAId));
    const [spaceB] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userBId));
    if (spaceA === undefined || spaceB === undefined) {
      throw new Error("Expected Spaces A and B to be provisioned on sign-up");
    }

    const jwtA = await signJwt(userAId);
    const jwtB = await signJwt(userBId);
    const authA = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const authB = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtB}`,
    };

    const initialBilling = BillingStatusSchema.parse(
      await (
        await app.request("/v1/billing/status", {
          headers: { authorization: `Bearer ${jwtA}` },
        })
      ).json(),
    );
    expect(initialBilling.plan).toBe("trial");
    expect(initialBilling.entitlement).toBe("active");
    expect(initialBilling.trialDaysRemaining).toBeGreaterThanOrEqual(13);

    const rwImportResp = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authA,
      body: JSON.stringify({
        format: "v2_json",
        payload: [
          {
            user_book_id: 501,
            title: "Meditations",
            author: "Marcus Aurelius",
            category: "books",
            asin: "B000PILOT01",
            highlights: [
              {
                text: "The impediment to action advances action.",
                note: "Stoic framing",
                location: 42,
              },
              {
                text: "Waste no more time arguing about what a good person should be. Be one.",
                note: null,
                location: 108,
              },
            ],
          },
        ],
      }),
    });
    expect(rwImportResp.status).toBe(200);
    expect(await rwImportResp.json()).toMatchObject({
      documentsCreated: 1,
      highlightsCreated: 2,
    });

    const projectResp = await app.request("/v1/projects", {
      method: "POST",
      headers: authA,
      body: JSON.stringify({
        name: "Pilot Philosophy",
        descriptionMarkdown: "Stage 1 through 5 pilot verification project.",
      }),
    });
    expect(projectResp.status).toBe(200);
    const { project } = z
      .object({ project: z.object({ id: z.uuid() }) })
      .parse(await projectResp.json());

    const docsList = z
      .object({ documents: z.array(z.object({ id: z.uuid() })) })
      .parse(
        await (
          await app.request("/v1/documents", {
            headers: { authorization: `Bearer ${jwtA}` },
          })
        ).json(),
      );
    const bookDocId = docsList.documents[0]?.id;
    if (bookDocId === undefined) throw new Error("Expected imported Document");

    const attachResp = await app.request("/v1/projects/items", {
      method: "POST",
      headers: authA,
      body: JSON.stringify({
        projectId: project.id,
        items: [{ kind: "document", documentId: bookDocId }],
      }),
    });
    expect(attachResp.status).toBe(200);

    const dismissResp = await app.request("/v1/space/settings", {
      method: "PATCH",
      headers: authA,
      body: JSON.stringify({ onboardingDismissed: true }),
    });
    expect(dismissResp.status).toBe(200);

    // =========================================================================
    // STAGE 2: Offline read (last_read_at) + Highlight via sqlite-sync
    // =========================================================================
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceId(spaceA.id);

      const initialPull = await pullSpacePages({
        store,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        fetchFn: appFetch,
      });
      expect(initialPull.pagesPulled).toBeGreaterThanOrEqual(1);
      expect(store.listDocuments().some((d) => d.id === bookDocId)).toBe(true);

      store.enqueueOutbox(
        `pilot-read-${randomUUID()}`,
        "document.update_progress",
        {
          documentId: bookDocId,
          readingProgress: 0.65,
        },
      );
      store.enqueueOutbox(
        `pilot-hl-${randomUUID()}`,
        "highlight.standalone.create",
        {
          text: "Offline commonplace quote captured on a flight.",
          provenance: "verified",
          attributedTo: "Seneca",
        },
      );

      const stage2Flush = await flushOutbox({
        store,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        nowIso: new Date(nowMs).toISOString(),
        fetchFn: appFetch,
      });
      expect(stage2Flush).toEqual({
        flushedCount: 2,
        failedCount: 0,
        queuedCount: 0,
        requiresSignIn: false,
      });

      const [bookRow] = await spaceDb.db
        .select({
          readingProgress: documents.readingProgress,
          lastReadAt: documents.lastReadAt,
        })
        .from(documents)
        .where(eq(documents.id, bookDocId));
      expect(bookRow?.readingProgress).toBeCloseTo(0.65, 2);
      expect(bookRow?.lastReadAt).not.toBeNull();

      // =======================================================================
      // STAGE 3: Offline review + Evergreen Note citing 2 Highlights
      // =======================================================================
      const hlList = z
        .object({ highlights: z.array(z.object({ id: z.uuid() })) })
        .parse(
          await (
            await app.request("/v1/highlights", {
              headers: { authorization: `Bearer ${jwtA}` },
            })
          ).json(),
        );
      expect(hlList.highlights.length).toBeGreaterThanOrEqual(3);
      const hl1Id = hlList.highlights[0]?.id;
      const hl2Id = hlList.highlights[1]?.id;
      if (!hl1Id || !hl2Id) throw new Error("Expected 2 highlights");

      for (const hlId of [hl1Id, hl2Id]) {
        const enrol = await app.request("/v1/learning/enrolment", {
          method: "POST",
          headers: authA,
          body: JSON.stringify({
            subject: { kind: "highlight", highlightId: hlId },
            status: "active",
          }),
        });
        expect(enrol.status).toBe(200);
      }

      const cardResp = await app.request("/v1/recall/cards", {
        method: "POST",
        headers: authA,
        body: JSON.stringify({
          subject: { kind: "highlight", highlightId: hl1Id },
          mode: "cloze",
          front: "The impediment to action {{c1::advances action}}.",
          back: "advances action",
        }),
      });
      expect(cardResp.status).toBe(200);
      const { card } = z
        .object({ card: z.object({ id: z.uuid() }) })
        .parse(await cardResp.json());

      // Record Recall + Reflect + Evergreen Note citing 2 Highlights via offline sync outbox!
      const reviewedAt = new Date(nowMs).toISOString();
      store.enqueueOutbox(
        `pilot-rev-recall-${randomUUID()}`,
        "review.event.record",
        {
          event: {
            mode: "recall",
            clientEventId: randomUUID(),
            cardId: card.id,
            rating: 3,
            reviewedAt,
          },
        },
      );
      store.enqueueOutbox(
        `pilot-rev-reflect-${randomUUID()}`,
        "review.event.record",
        {
          event: {
            mode: "reflect",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId: hl2Id },
            reviewedAt,
          },
        },
      );
      store.enqueueOutbox(`pilot-note-${randomUUID()}`, "note.upsert", {
        title: "Pilot Synthesis Note",
        slug: "pilot-synthesis-note",
        bodyMarkdown: [
          "Combining two passages:",
          `- [Impediment](almetia://highlight/${hl1Id}?rel=supports)`,
          `- [Character](almetia://highlight/${hl2Id}?rel=supports)`,
        ].join("\n"),
      });

      const stage3Flush = await flushOutbox({
        store,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        nowIso: reviewedAt,
        fetchFn: appFetch,
      });
      expect(stage3Flush).toEqual({
        flushedCount: 3,
        failedCount: 0,
        queuedCount: 0,
        requiresSignIn: false,
      });

      const notesList = z
        .object({
          notes: z.array(z.object({ id: z.uuid(), slug: z.string() })),
        })
        .parse(
          await (
            await app.request("/v1/notes", {
              headers: { authorization: `Bearer ${jwtA}` },
            })
          ).json(),
        );
      const synthNote = notesList.notes.find(
        (n) => n.slug === "pilot-synthesis-note",
      );
      if (synthNote === undefined) throw new Error("Expected synthesis Note");

      // Attach synthesis Note and both Highlights to the Project for Stage 4 Project export.
      const attachStage3 = await app.request("/v1/projects/items", {
        method: "POST",
        headers: authA,
        body: JSON.stringify({
          projectId: project.id,
          items: [
            { kind: "note", noteId: synthNote.id },
            { kind: "highlight", highlightId: hl1Id },
            { kind: "highlight", highlightId: hl2Id },
          ],
        }),
      });
      expect(attachStage3.status).toBe(200);

      // =======================================================================
      // STAGE 4: Project export ZIP + UUID-preserving restore into empty Space B
      // =======================================================================
      const exportResp = await app.request("/v1/export", {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ projectId: project.id }),
      });
      expect(exportResp.status).toBe(200);
      const bundle = ExportBundleV1Schema.parse(await exportResp.json());

      const zipBytes = encodeZipArchive([
        {
          path: "manifest.json",
          content: JSON.stringify(bundle.manifest, null, 2),
        },
        ...bundle.files,
      ]);
      const zipPaths = listZipEntries(zipBytes).map((entry) => entry.path);
      expect(zipPaths).toContain("manifest.json");
      expect(zipPaths.some((entry) => entry.endsWith(".md"))).toBe(true);

      // Restore manifest into empty Space B? Note: export.restore rejects foreign-Space PKs
      // that still exist in Space A! So first check restore works after Space A deletion OR
      // test full Space A deletion -> restore into empty Space B preserving exact UUIDs!
      // Let's execute Stage 5 Stripe lifecycle + Weekly Loop FIRST, then delete Space A and
      // restore the exported Project ZIP into empty Space B proving 100% UUID preservation!

      // =======================================================================
      // STAGE 5: Stripe trial -> pro -> past_due -> lapsed 402 + D16 loop +
      //          Space A deletion cancelling Stripe + restore into Space B
      // =======================================================================
      const checkoutResp = await app.request("/v1/billing/checkout", {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ interval: "monthly" }),
      });
      expect(checkoutResp.status).toBe(200);

      const [spaceAWithCust] = await spaceDb.db
        .select({ stripeCustomerId: spaces.stripeCustomerId })
        .from(spaces)
        .where(eq(spaces.id, spaceA.id));
      const customerA = spaceAWithCust?.stripeCustomerId ?? "";
      expect(customerA.startsWith("cus_pilot_")).toBe(true);

      const sendWebhook = async (event: Record<string, unknown>) => {
        const raw = JSON.stringify(event);
        return app.request("/webhooks/stripe", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "stripe-signature": signStripeWebhookPayload(
              raw,
              STRIPE_SECRET,
              nowSec,
            ),
          },
          body: raw,
        });
      };

      expect(
        (
          await sendWebhook({
            id: `${eventPrefix}_checkout_1`,
            type: "checkout.session.completed",
            created: nowSec,
            data: {
              object: {
                mode: "subscription",
                payment_status: "paid",
                customer: customerA,
                subscription: "sub_pilot_1",
                metadata: { space_id: spaceA.id },
              },
            },
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await sendWebhook({
            id: `${eventPrefix}_past_due`,
            type: "invoice.payment_failed",
            created: nowSec + 5,
            data: {
              object: {
                customer: customerA,
                subscription: "sub_pilot_1",
              },
            },
          })
        ).status,
      ).toBe(200);

      const pastDueStatus = BillingStatusSchema.parse(
        await (
          await app.request("/v1/billing/status", {
            headers: { authorization: `Bearer ${jwtA}` },
          })
        ).json(),
      );
      expect(pastDueStatus.plan).toBe("pro");
      expect(pastDueStatus.entitlement).toBe("active");
      expect(pastDueStatus.stripeSubscriptionStatus).toBe("past_due");

      expect(
        (
          await sendWebhook({
            id: `${eventPrefix}_sub_deleted`,
            type: "customer.subscription.deleted",
            created: nowSec + 10,
            data: {
              object: {
                id: "sub_pilot_1",
                customer: customerA,
                status: "canceled",
              },
            },
          })
        ).status,
      ).toBe(200);

      // Lapsed Space returns 402 on writes & Ghostreader, and keeps sqlite-sync op queued!
      const lapsedSave = await app.request("/v1/documents/save-url", {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ url: "https://example.com/pilot-lapsed" }),
      });
      expect(lapsedSave.status).toBe(402);

      store.enqueueOutbox(
        `pilot-lapsed-op-${randomUUID()}`,
        "highlight.standalone.create",
        {
          text: "Queued offline while lapsed and flushed after renewal",
          provenance: "verified",
        },
      );
      const lapsedFlush = await flushOutbox({
        store,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        nowIso: new Date(nowMs + 10_000).toISOString(),
        fetchFn: appFetch,
      });
      expect(lapsedFlush).toEqual({
        flushedCount: 0,
        failedCount: 0,
        queuedCount: 1,
        requiresSignIn: false,
      });

      // Renew via new Stripe checkout webhook -> queued outbox op flushes!
      expect(
        (
          await sendWebhook({
            id: `${eventPrefix}_renewed`,
            type: "checkout.session.completed",
            created: nowSec + 20,
            data: {
              object: {
                mode: "subscription",
                payment_status: "paid",
                customer: customerA,
                subscription: "sub_pilot_renewed",
                metadata: { space_id: spaceA.id },
              },
            },
          })
        ).status,
      ).toBe(200);

      const renewedFlush = await flushOutbox({
        store,
        apiBaseUrl: "http://api.local",
        authToken: jwtA,
        nowIso: new Date(nowMs + 120_000).toISOString(),
        fetchFn: appFetch,
      });
      expect(renewedFlush).toEqual({
        flushedCount: 1,
        failedCount: 0,
        queuedCount: 0,
        requiresSignIn: false,
      });

      // Verify D16 Weekly Loop = true and all 4 onboarding steps complete!
      const loopMetrics = WeeklyLoopMetricsSchema.parse(
        await (
          await app.request("/v1/metrics/weekly-loop?windowDays=7", {
            headers: { authorization: `Bearer ${jwtA}` },
          })
        ).json(),
      );
      expect(loopMetrics.hasCaptureOrRead).toBe(true);
      expect(loopMetrics.hasHighlight).toBe(true);
      expect(loopMetrics.hasRecallOrReflect).toBe(true);
      expect(loopMetrics.loopCompleted).toBe(true);
      expect(loopMetrics.onboarding).toMatchObject({
        dismissed: true,
        completedSteps: {
          firstCapture: true,
          firstHighlight: true,
          firstReview: true,
          firstExport: true,
        },
      });

      // Delete Space A -> Stripe cancels sub_pilot_renewed first, 0 rows remain for Space A!
      const deleteAResp = await app.request("/v1/space", {
        method: "DELETE",
        headers: authA,
        body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
      });
      expect(deleteAResp.status).toBe(200);
      expect(await deleteAResp.json()).toMatchObject({
        deleted: true,
        spaceId: spaceA.id,
        stripeCancelled: true,
      });
      expect(cancelledSubs).toEqual(["sub_pilot_renewed"]);

      expect(
        await spaceDb.db.select().from(spaces).where(eq(spaces.id, spaceA.id)),
      ).toHaveLength(0);
      expect(
        await spaceDb.db
          .select()
          .from(documents)
          .where(eq(documents.spaceId, spaceA.id)),
      ).toHaveLength(0);
      expect(
        await spaceDb.db
          .select()
          .from(highlights)
          .where(eq(highlights.spaceId, spaceA.id)),
      ).toHaveLength(0);
      expect(
        await spaceDb.db
          .select()
          .from(notes)
          .where(eq(notes.spaceId, spaceA.id)),
      ).toHaveLength(0);
      expect(
        await spaceDb.db
          .select()
          .from(projects)
          .where(eq(projects.spaceId, spaceA.id)),
      ).toHaveLength(0);
      expect(
        await spaceDb.db
          .select()
          .from(reviewEvents)
          .where(eq(reviewEvents.spaceId, spaceA.id)),
      ).toHaveLength(0);

      // Restore exported Project manifest into empty Space B preserving exact UUIDs!
      const restoreResp = await app.request("/v1/export/restore", {
        method: "POST",
        headers: authB,
        body: JSON.stringify({ manifest: bundle.manifest }),
      });
      expect(restoreResp.status).toBe(200);
      const restored = ExportRestoreSummarySchema.parse(
        await restoreResp.json(),
      );
      expect(restored.restored.projects).toBe(1);
      expect(restored.restored.documents).toBe(1);
      expect(restored.restored.highlights).toBeGreaterThanOrEqual(2);
      expect(restored.restored.notes).toBe(1);
      expect(restored.restored.recallCards).toBe(1);

      const spaceBProject = await spaceDb.db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.spaceId, spaceB.id));
      expect(spaceBProject.map((p) => p.id)).toEqual([project.id]);

      const spaceBNote = await spaceDb.db
        .select({ id: notes.id })
        .from(notes)
        .where(eq(notes.spaceId, spaceB.id));
      expect(spaceBNote.map((n) => n.id)).toEqual([synthNote.id]);

      const [spaceBDoc] = await spaceDb.db
        .select({ id: documents.id, lastReadAt: documents.lastReadAt })
        .from(documents)
        .where(eq(documents.spaceId, spaceB.id));
      expect(spaceBDoc?.id).toBe(bookDocId);
      expect(spaceBDoc?.lastReadAt).not.toBeNull();

      const spaceBLoopResp = await app.request(
        "/v1/metrics/weekly-loop?windowDays=7",
        { headers: { authorization: `Bearer ${jwtB}` } },
      );
      expect(spaceBLoopResp.status).toBe(200);
      const spaceBLoop = WeeklyLoopMetricsSchema.parse(
        await spaceBLoopResp.json(),
      );
      expect(spaceBLoop.documentsReadCount).toBe(1);
      expect(spaceBLoop.hasCaptureOrRead).toBe(true);
    } finally {
      store.close();
    }
  }, 30_000);
});
