import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  bootSpaceDb,
  digestDeliveries,
  documents,
  highlights,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  reviewEvents,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  DigestPreviewResultSchema,
  DigestSendTestResultSchema,
  SpaceSettingsSchema,
} from "@almetia/schemas";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../app";
import type { SendDigestEmailInput, SendDigestTelegramInput } from "./digests";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_ID = "d2700001-1111-4111-8111-111111111111";

describe("B27 digest settings, preview, and isolated sendTest service [criterion:B27-DELIVERY-1]", () => {
  let spaceDb: SpaceDb;
  let privateKey: CryptoKey;
  let jwksFetch: typeof fetch;
  let jwt: string;
  let spaceId: string;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    const kp = await generateKeyPair("ES256");
    privateKey = kp.privateKey;
    const jwk = await exportJWK(kp.publicKey);
    jwk.kid = "b27-digest-key";
    jwk.alg = "ES256";
    jwk.use = "sig";

    jwksFetch = (async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    await spaceDb.client`delete from auth.users where id = ${USER_ID}::uuid`;
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_ID}::uuid, 'b27-digest@almetia.test')
    `;

    jwt = await new SignJWT({ sub: USER_ID, role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b27-digest-key" })
      .setIssuer("https://supabase.local/auth/v1")
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);

    const bootstrapApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b27", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const meResp = await bootstrapApp.request("/v1/space/me", {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(meResp.status).toBe(200);
    spaceId = z.object({ id: z.uuid() }).parse(await meResp.json()).id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_ID}::uuid`;
    await spaceDb.close();
  });

  test("deep-merges digest preferences, previews without writes, and isolates sendTest from production slots", async () => {
    const sentEmails: SendDigestEmailInput[] = [];
    const sentTelegrams: SendDigestTelegramInput[] = [];

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b27", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      digests: {
        appBaseUrl: "https://app.almetia.test",
        sendEmail: async (input) => {
          sentEmails.push(input);
          return { messageId: `re_test_${String(sentEmails.length)}` };
        },
        sendTelegram: async (input) => {
          sentTelegrams.push(input);
          return { messageId: `tg_test_${String(sentTelegrams.length)}` };
        },
      },
    });

    const projectId = randomUUID();
    const readyDocId = randomUUID();
    const unreadDocId = randomUUID();
    const readyHlId = randomUUID();
    const unreadHlId = randomUUID();
    const noteId = randomUUID();

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx.insert(projects).values({
          id: projectId,
          spaceId,
          name: "Spaced Study",
        });
        await tx.insert(documents).values([
          {
            id: readyDocId,
            spaceId,
            kind: "web",
            title: "Active Recall Essay",
            author: "E. Karpicke",
            readingStatus: "later",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          },
          {
            id: unreadDocId,
            spaceId,
            kind: "web",
            title: "Unread Inbox Feed Item",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          },
        ]);
        await tx.insert(highlights).values([
          {
            id: readyHlId,
            spaceId,
            documentId: readyDocId,
            text: "Retrieval practice builds durable memory traces.",
            contentHash: `hash-${readyHlId}`,
          },
          {
            id: unreadHlId,
            spaceId,
            documentId: unreadDocId,
            text: "Unread none Document Highlight must be excluded.",
            contentHash: `hash-${unreadHlId}`,
          },
        ]);
        await tx.insert(notes).values({
          id: noteId,
          spaceId,
          title: "Testing Effect Synthesis",
          slug: `testing-effect-${noteId.slice(0, 8)}`,
          bodyMarkdown:
            "Testing outperforms restudying over multi-week delays.",
        });
        await tx.insert(learningEnrolments).values([
          { spaceId, highlightId: readyHlId, status: "active" },
          { spaceId, highlightId: unreadHlId, status: "active" },
          { spaceId, noteId, status: "active" },
        ]);
        await tx
          .insert(projectItems)
          .values([{ spaceId, projectId, documentId: readyDocId }]);
      },
    );

    const update1 = await app.request("/v1/space/settings", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        digest: {
          enabled: true,
          cadence: "weekly",
          localSendHour: 9,
          weeklyDay: 2,
          timezone: "America/New_York",
          maxItems: 7,
          projectId,
          channels: { email: true, telegram: true },
        },
      }),
    });
    expect(update1.status).toBe(200);
    const settings1 = z
      .object({ settings: SpaceSettingsSchema })
      .parse(await update1.json()).settings;
    expect(settings1.digest).toEqual({
      enabled: true,
      cadence: "weekly",
      localSendHour: 9,
      weeklyDay: 2,
      timezone: "America/New_York",
      maxItems: 7,
      projectId,
      channels: { email: true, telegram: true },
    });

    const update2 = await app.request("/v1/space/settings", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        digest: { maxItems: 10 },
      }),
    });
    expect(update2.status).toBe(200);
    const settings2 = z
      .object({ settings: SpaceSettingsSchema })
      .parse(await update2.json()).settings;
    expect(settings2.digest.maxItems).toBe(10);
    expect(settings2.digest.timezone).toBe("America/New_York");
    expect(settings2.digest.projectId).toBe(projectId);
    expect(settings2.digest.channels).toEqual({ email: true, telegram: true });

    const badTz = await app.request("/v1/space/settings", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        digest: { timezone: "Mars/Olympus" },
      }),
    });
    expect(badTz.status).toBe(400);

    const previewRes = await app.request(
      "/v1/digests/preview?date=2026-12-03",
      {
        headers: { authorization: `Bearer ${jwt}` },
      },
    );
    expect(previewRes.status).toBe(200);
    const preview = DigestPreviewResultSchema.parse(await previewRes.json());
    expect(preview.digestDate).toBe("2026-12-03");
    expect(preview.projectId).toBe(projectId);
    expect(preview.items).toHaveLength(1);
    expect(preview.items[0]?.id).toBe(readyHlId);
    expect(preview.html).toContain("Retrieval practice builds durable memory");
    expect(preview.html).not.toContain("Unread none Document Highlight");

    const sendEmailTestRes = await app.request("/v1/digests/send-test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ channel: "email", date: "2026-12-03" }),
    });
    expect(sendEmailTestRes.status).toBe(200);
    const sentEmailOut = DigestSendTestResultSchema.parse(
      await sendEmailTestRes.json(),
    );
    expect(sentEmailOut).toEqual({
      status: "sent",
      channel: "email",
      digestDate: "2026-12-03",
      itemCount: 1,
      providerMessageId: "re_test_1",
      reason: null,
    });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.subject).toStartWith("[Test] ");

    const unlinkedTgRes = await app.request("/v1/digests/send-test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ channel: "telegram", date: "2026-12-03" }),
    });
    expect(unlinkedTgRes.status).toBe(200);
    expect(
      DigestSendTestResultSchema.parse(await unlinkedTgRes.json()).reason,
    ).toBe("telegram_not_linked");

    await spaceDb.client`
      insert into private.telegram_links (space_id, telegram_chat_id, telegram_username, telegram_first_name)
      values (${spaceId}::uuid, 8800112233, 'b27_reader', 'Reader')
    `;

    const linkedTgRes = await app.request("/v1/digests/send-test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ channel: "telegram", date: "2026-12-03" }),
    });
    expect(linkedTgRes.status).toBe(200);
    expect(DigestSendTestResultSchema.parse(await linkedTgRes.json())).toEqual({
      status: "sent",
      channel: "telegram",
      digestDate: "2026-12-03",
      itemCount: 1,
      providerMessageId: "tg_test_1",
      reason: null,
    });
    expect(sentTelegrams).toHaveLength(1);
    expect(sentTelegrams[0]?.text).toStartWith("[Test] ");

    const deliveryRows = await spaceDb.db
      .select({ id: digestDeliveries.id })
      .from(digestDeliveries)
      .where(eq(digestDeliveries.spaceId, spaceId));
    expect(deliveryRows).toHaveLength(0);

    const exposureRows = await spaceDb.db
      .select({ id: reviewEvents.id })
      .from(reviewEvents)
      .where(eq(reviewEvents.spaceId, spaceId));
    expect(exposureRows).toHaveLength(0);

    await spaceDb.db
      .update(spaces)
      .set({ plan: "lapsed" })
      .where(eq(spaces.id, spaceId));

    const lapsedPreview = await app.request(
      "/v1/digests/preview?date=2026-12-03",
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(lapsedPreview.status).toBe(200);

    const lapsedSendTest = await app.request("/v1/digests/send-test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ channel: "email", date: "2026-12-03" }),
    });
    expect(lapsedSendTest.status).toBe(402);

    await spaceDb.db
      .update(spaces)
      .set({ plan: "trial" })
      .where(eq(spaces.id, spaceId));
  });
});
