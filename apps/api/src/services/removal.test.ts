import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { bootSpaceDb, type SpaceDb, withSpaceTransaction } from "@almetia/db";
import {
  SyncPushInputSchema,
  API_SCOPES,
  LearningBulkPauseProjectInputSchema,
  RecordReviewEventsInputSchema,
  AGENT_FULL_OPERATIONS,
  AgentGrantIdSchema,
  type RemovalAction,
  DailyReviewQueryInputSchema,
  ResolvePendingAgentReviewInputSchema,
} from "@almetia/schemas";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { updateNoteById, upsertNoteWithLinks } from "./notes";
import { pushSpaceOps } from "./sync";
import { z } from "zod";
import { sessionClaimsForPrincipal, type SpacePrincipal } from "../auth/jwks";
import {
  recordReviewEvents,
  setLearningEnrolment,
  bulkPauseProjectLearning,
  createRecallCard,
  getDailyReviewPlan,
  getExtraPractice,
  resolvePendingAgentReview,
} from "./learning";
import {
  previewRemoval,
  confirmRemoval,
  proposeRemoval,
  listAgentRequests,
  resolveAgentRequest,
  listPausedSubjects,
} from "./removal";

const userId = randomUUID();
let db: SpaceDb;
let owner: SpacePrincipal;
beforeAll(async () => {
  db = bootSpaceDb({
    connectionString:
      process.env.ALMETIA_TEST_DATABASE_URL ??
      "postgresql://postgres:postgres@127.0.0.1:54922/postgres",
  });
  await db.client`insert into auth.users(id,email) values(${userId},${userId + "@example.test"})`;
  const [row] =
    await db.client`select id from public.spaces where owner_id=${userId}`;
  owner = {
    kind: "jwt",
    userId,
    spaceId: z.uuid().parse(row?.id),
    scopes: API_SCOPES,
    plan: "beta",
    trialEndsAt: null,
  };
});
afterAll(async () => {
  await db.client`delete from auth.users where id=${userId}`;
  await db.close();
});

async function documentFixture() {
  const { spaceId } = owner;
  const documentId = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    other = randomUUID(),
    note = randomUUID(),
    project = randomUUID();
  const q = db.client;
  await q`insert into public.documents(space_id,id,title,kind,author,reading_status) values (${spaceId},${documentId},'On memory','web','Author','archived')`;
  await q`insert into public.highlights (space_id,id,document_id,text,content_hash,provenance,note) values
   (${spaceId},${first},${documentId},'Same words','first',null,'Keep my annotation'),
   (${spaceId},${second},${documentId},'Second sentence','second',null,null),
   (${spaceId},${other},null,'Same words',${other},'unverified',null)`;
  await q`insert into public.notes (id,space_id,title,slug,body_markdown) values(${note},${spaceId},'Independent',${note},'A related note')`;
  await q`insert into public.projects (id,space_id,name) values(${project},${spaceId},${project})`;
  await q`insert into public.project_items (space_id,project_id,highlight_id) values
   (${spaceId},${project},${first}),(${spaceId},${project},${other})`;
  await q`insert into public.daily_quotes(space_id,highlight_id,pinned_date) values(${spaceId},${first},'2026-12-21')
   on conflict(space_id) do update set highlight_id=excluded.highlight_id`;
  await q`insert into public.knowledge_links(space_id,from_type,from_id,to_type,to_id,relation)
    values(${spaceId},'note',${note},'highlight',${first},'supports'),(${spaceId},'note',${note},'document',${documentId},'supports')`;
  await q`insert into public.learning_enrolments (space_id,highlight_id) values(${spaceId},${first})`;
  await q`insert into public.recall_cards (space_id,highlight_id,front,muted) values
   (${spaceId},${first},'First',false),(${spaceId},${first},'Second',true)`;
  return { documentId, first, second, note, other, project };
}
async function command(action: RemovalAction) {
  const { previewKey, expiresAt } = await previewRemoval(db, owner, action);
  return { action, previewKey, expiresAt, operationId: randomUUID() };
}
test("a lost reply replays only the first removal and preserves quoted text [control:removal-replay]", async () => {
  const { first } = await documentFixture();
  const action = {
    kind: "end_learning",
    subject: { kind: "highlight", highlightId: first },
  } as const;
  const input = await command(action);
  const [a, b] = await Promise.all([
    confirmRemoval(db, owner, input),
    confirmRemoval(db, owner, input),
  ]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({
    cardCount: 2,
    enrolmentCount: 1,
    action,
    operationId: input.operationId,
  });
  expect(await confirmRemoval(db, owner, input)).toEqual(a);
  await expect(
    confirmRemoval(db, owner, {
      ...input,
      action: { kind: "delete_highlight", highlightId: first },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await db.client`select id from public.recall_cards where highlight_id=${first} and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    await db.client`select id from public.learning_enrolments where highlight_id=${first} and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    await db.client`select h.id from public.highlights h join public.daily_quotes q on q.highlight_id=h.id
   where h.id=${first} and h.deleted_at is null and h.text='Same words'`,
  ).toHaveLength(1);
});

test("deleting only a Document keeps each passage, pin, annotation and schedule but removes links to the Document [control:keep-passages]", async () => {
  const { documentId, first, second, note } = await documentFixture();
  const q = db.client;
  const schedules = () =>
    q`select id, due_at, muted, sync_seq from public.recall_cards where highlight_id=${first} and deleted_at is null order by id`;
  const before = await schedules();
  const action = {
    kind: "delete_document",
    documentId,
    includeHighlights: false,
  } as const;
  expect(await previewRemoval(db, owner, action)).toMatchObject({
    highlightCount: 2,
    cardCount: 2,
    enrolmentCount: 1,
    title: "On memory",
  });
  await confirmRemoval(db, owner, await command(action));
  expect(await schedules()).toEqual(before);
  expect(
    await q`select id from public.highlights where id in (${first},${second}) and deleted_at is null
 and document_id is null and converted_from_document_id=${documentId} and attributed_work='On memory' and attributed_to='Author'`,
  ).toHaveLength(2);
  expect(
    await q`select id from public.highlights h join public.daily_quotes q on q.highlight_id=h.id
  where h.id=${first} and h.note='Keep my annotation'`,
  ).toHaveLength(1);
  expect(
    await q`select id from public.knowledge_links where from_id=${note} and to_id=${documentId} and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    await q`select id from public.knowledge_links where from_id=${note} and to_id=${first} and deleted_at is null`,
  ).toHaveLength(1);
  await confirmRemoval(
    db,
    owner,
    await command({ kind: "delete_highlight", highlightId: first }),
  );
  expect(
    await q`select id from public.highlights where id=${first} and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    await q`select id from public.highlights where id=${second} and deleted_at is null`,
  ).toHaveLength(1);
});

test("a new passage with the same words and total invalidates a preview [control:swap-impact]", async () => {
  const { documentId, second, first } = await documentFixture();
  const q = db.client;
  const input = await command({
    kind: "delete_document",
    documentId,
    includeHighlights: true,
  });
  const standalone = await command({
    kind: "delete_highlight",
    highlightId: first,
  });
  await q`update public.highlights set deleted_at=now() where id=${second}`;
  await q`insert into public.highlights(space_id,document_id,text,content_hash) values(${owner.spaceId},${documentId},'Second sentence','second')`;
  await expect(confirmRemoval(db, owner, input)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(
    await q`select id from public.highlights where document_id=${documentId} and deleted_at is null`,
  ).toHaveLength(2);
  await confirmRemoval(
    db,
    owner,
    await command({
      ...input.action,
      kind: "delete_document",
      documentId,
      includeHighlights: false,
    }),
  );
  await expect(confirmRemoval(db, owner, standalone)).rejects.toMatchObject({
    code: "CONFLICT",
  });
});

test("including passages preserves equal text elsewhere and independent Notes [control:delete-passages]", async () => {
  const { documentId, first, second, other, project, note } =
    await documentFixture();
  const q = db.client;
  const receipt = await confirmRemoval(
    db,
    owner,
    await command({
      kind: "delete_document",
      documentId,
      includeHighlights: true,
    }),
  );
  expect(receipt).toMatchObject({ highlightCount: 2, cardCount: 2 });
  expect(
    await q`select id from public.documents where id=${documentId} and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    await q`select id from public.highlights where id in (${first},${second}) and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    await q`select id from public.notes where id=${note} and deleted_at is null`,
  ).toHaveLength(1);
  expect(
    await q`select id from public.knowledge_links where from_id=${note} and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    await q`select id from public.recall_cards where highlight_id=${first} and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    await q`select id from public.project_items where project_id=${project} and highlight_id=${first} and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    await q`select m.id from public.project_items m join public.highlights h on h.id=m.highlight_id
 where m.project_id=${project} and h.id=${other} and m.deleted_at is null and h.deleted_at is null`,
  ).toHaveLength(1);
  expect(
    await q`select space_id from public.daily_quotes where highlight_id=${first}`,
  ).toHaveLength(0);
  await confirmRemoval(
    db,
    owner,
    await command({ kind: "delete_highlight", highlightId: other }),
  );
  expect(
    await q`select id from public.highlights where id=${other} and deleted_at is null`,
  ).toHaveLength(0);
});

test("failure after retirement rolls back cards and enrolment with the receipt [control:removal-rollback] [control:pending-rollback]", async () => {
  const { first } = await documentFixture();
  const input = await command({
    kind: "end_learning",
    subject: { kind: "highlight", highlightId: first },
  });
  input.operationId = "ab52fdaa-26b2-4ca9-b2fe-4e601157a3ee";
  const q = db.client;
  const pending = await proposeRemoval(db, await assistant(), {
    action: input.action,
    operationId: input.operationId,
  });
  const approve = () =>
    resolveAgentRequest(db, owner, { id: pending.id, decision: "approve" });
  await q`create function public.reject_removal_test() returns trigger language plpgsql as $$
   begin raise exception 'failed receipt'; end $$`;
  try {
    await q`create trigger reject_receipt_test before insert or update on public.removal_requests for each row
   when (new.operation_id='ab52fdaa-26b2-4ca9-b2fe-4e601157a3ee') execute function public.reject_removal_test()`;
    await expect(confirmRemoval(db, owner, input)).rejects.toThrow(
      "Failed query",
    );
    await expect(approve()).rejects.toThrow("Failed query");
    expect(
      await q`select id from public.removal_requests where id=${pending.id} and status='pending' and decided_at is null`,
    ).toHaveLength(1);
    expect(
      await q`select id from public.agent_grant_events where row_id=${pending.id} and operation='update'`,
    ).toHaveLength(0);
    expect(
      await q`select id from public.recall_cards where highlight_id=${first} and deleted_at is null`,
    ).toHaveLength(2);
    expect(
      await q`select id from public.learning_enrolments where highlight_id=${first} and deleted_at is null`,
    ).toHaveLength(1);
    expect(
      await q`select id from public.removal_requests where operation_id=${input.operationId} and grant_id is null`,
    ).toHaveLength(0);
  } finally {
    await q`drop trigger if exists reject_receipt_test on public.removal_requests`;
    await q`drop function public.reject_removal_test()`;
  }
  expect(await confirmRemoval(db, owner, input)).toMatchObject({
    cardCount: 2,
  });
  expect((await approve()).status).toBe("stale");
});

async function assistant(projectId?: string): Promise<SpacePrincipal> {
  const tokenId = randomUUID(),
    grantId = AgentGrantIdSchema.parse(randomUUID());
  await db.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes)
  values (${tokenId},${owner.spaceId},'Personal',${randomUUID()},${[...API_SCOPES]})`;
  await db.client`insert into public.agent_grants(id,space_id,label,api_token_id,operations,expires_at,scope_kind)
  values (${grantId},${owner.spaceId},'Personal',${tokenId},${[...AGENT_FULL_OPERATIONS]},now()+interval '1 day',${projectId ? "selected_projects" : "entire_library"})`;
  if (projectId)
    await db.client`insert into public.agent_grant_projects(space_id,grant_id,project_id) values(${owner.spaceId},${grantId},${projectId})`;
  return {
    ...owner,
    kind: "pat",
    tokenId,
    grantId,
    grantOperations: AGENT_FULL_OPERATIONS,
    grantScopeKind: projectId ? "selected_projects" : "entire_library",
  };
}
test("two owner approvals commit one current proposal, and a third passage blocks the first proposal [control:owner-once]", async () => {
  const { documentId, first } = await documentFixture();
  const agent = await assistant();
  const input = {
    action: { kind: "delete_document", documentId, includeHighlights: true },
    operationId: randomUUID(),
  } as const;
  const request = await proposeRemoval(db, agent, input);
  expect(Object.keys(request).sort()).toEqual(["expiresAt", "id", "status"]);
  expect(request.status).toBe("pending");
  expect(await proposeRemoval(db, agent, input)).toEqual(request);
  await expect(
    proposeRemoval(db, agent, {
      ...input,
      action: { ...input.action, includeHighlights: false },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const resolve = (id: string) =>
    resolveAgentRequest(db, owner, { id, decision: "approve" });
  const q = db.client;
  const initial = (await listAgentRequests(db, owner)).requests.find(
    (r) => r.id === request.id,
  );
  expect(initial).toMatchObject({
    title: "On memory",
    clientName: "Personal",
    highlightCount: 2,
    cardCount: 2,
  });
  await q`insert into public.highlights (space_id,document_id,text,content_hash) values(${owner.spaceId},${documentId},'Third','third')`;
  expect((await resolve(request.id)).status).toBe("stale");
  expect(
    await q`select id from public.highlights where document_id=${documentId} and deleted_at is null`,
  ).toHaveLength(3);
  const current = { ...input, operationId: randomUUID() };
  const next = await proposeRemoval(db, agent, current);
  const [a, b] = await Promise.all([resolve(next.id), resolve(next.id)]);
  expect(a.status).toBe("approved");
  expect(a).toEqual(b);
  expect(await proposeRemoval(db, agent, current)).toEqual(a);
  expect(
    await q`select id from public.agent_grant_events where row_id=${next.id} and operation='update'`,
  ).toHaveLength(1);
  expect(
    await q`select id from public.highlights where id=${first} and deleted_at is null`,
  ).toHaveLength(0);
});

test("a refusal, expiry, revocation, scope loss and a different owner cannot remove a passage [control:request-access]", async () => {
  const { first, second, project } = await documentFixture();
  const agent = await assistant(project);
  const action = { kind: "delete_highlight", highlightId: first } as const;
  const ask = () =>
    proposeRemoval(db, agent, { action, operationId: randomUUID() });
  const approve = (id: string) =>
    resolveAgentRequest(db, owner, { id, decision: "approve" });
  await expect(
    proposeRemoval(db, agent, {
      action: { ...action, highlightId: second },
      operationId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  const denied = await ask();
  await expect(
    resolveAgentRequest(db, agent, { id: denied.id, decision: "approve" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    resolveAgentRequest(
      db,
      { ...owner, kind: "pat" },
      { id: denied.id, decision: "approve" },
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    resolveAgentRequest(
      db,
      { ...owner, userId: randomUUID() },
      { id: denied.id, decision: "approve" },
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(
    (
      await resolveAgentRequest(db, owner, {
        id: denied.id,
        decision: "decline",
      })
    ).status,
  ).toBe("declined");
  expect((await approve(denied.id)).status).toBe("declined");
  const expired = await ask();
  const q = db.client;
  await q`update public.removal_requests set created_at=now()-interval '2 days',expires_at=now()-interval '1 day' where id=${expired.id}`;
  expect((await approve(expired.id)).status).toBe("expired");
  const narrow = await ask();
  const revoked = await ask();
  await q`update public.agent_grants set revoked_at=now() where id=${agent.grantId ?? ""}`;
  expect((await approve(revoked.id)).status).toBe("revoked");
  const replacement = await assistant(project);
  expect((await approve(narrow.id)).status).toBe("revoked");
  const final = await proposeRemoval(db, replacement, {
    action,
    operationId: randomUUID(),
  });
  await q`update public.project_items set deleted_at=now() where project_id=${project} and highlight_id=${first}`;
  expect((await approve(final.id)).status).toBe("revoked");
  expect(
    await q`select id from public.highlights where id=${first} and deleted_at is null`,
  ).toHaveLength(1);
});

type Writer = Parameters<Parameters<SpaceDb["client"]["begin"]>[1]>[0];

async function waitForBlock(writer: Writer) {
  const deadline = performance.now() + 2000;
  while (performance.now() < deadline) {
    const [lock] = await writer`
      select exists(select 1 from pg_locks where not granted
        and pg_backend_pid()=any(pg_blocking_pids(pid))) as blocked`;
    if (lock?.blocked === true) return;
  }
  throw new Error("The competing operation did not wait for the row lock.");
}

test("a Snapshot update in progress must finish before the impact comparison [control:snapshot-impact]", async () => {
  const { documentId } = await documentFixture();
  const q = db.client;
  await q`insert into public.document_snapshots(space_id,document_id,markdown_content,sanitized_html,extracted_with,content_hash)
    values (${owner.spaceId},${documentId},'First','<p>First</p>','defuddle',${randomUUID()})`;
  const input = await command({
    kind: "delete_document",
    documentId,
    includeHighlights: false,
  });
  const { result } = await q.begin(async (writer) => {
    await writer`update public.document_snapshots set sanitized_html='<p>Changed</p>' where document_id=${documentId}`;
    const result = confirmRemoval(db, owner, input);
    await waitForBlock(writer);
    return { result };
  });
  await expect(result).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await q`select id from public.document_snapshots where document_id=${documentId} and deleted_at is null`,
  ).toHaveLength(1);
});

test("approval waits for an in-flight revocation and keeps the passage [control:revocation-race]", async () => {
  const { first } = await documentFixture();
  const agent = await assistant();
  const grantId = AgentGrantIdSchema.parse(agent.grantId);
  const { id } = await proposeRemoval(db, agent, {
    operationId: randomUUID(),
    action: { kind: "delete_highlight", highlightId: first },
  });
  const { decision } = await db.client.begin(async (writer) => {
    await writer`update public.agent_grants set revoked_at=clock_timestamp() where id=${grantId}`;
    const decision = resolveAgentRequest(db, owner, {
      id,
      decision: "approve",
    });
    await waitForBlock(writer);
    return { decision };
  });
  expect((await decision).status).toBe("revoked");
  expect(
    await db.client`select id from public.highlights where id=${first} and deleted_at is null`,
  ).toHaveLength(1);
});

test("Pause preserves schedules and an old grade cannot reach a fresh card [control:pause-resume] [control:retired-grade]", async () => {
  const { first } = await documentFixture();
  const subject = { kind: "highlight", highlightId: first } as const;
  const { spaceId } = owner;
  const q = db.client;
  await q`update public.recall_cards set muted=false,due_at=now()-interval '2 days' where highlight_id=${first}`;
  const cards = () =>
    q`select id,due_at,stability,difficulty,reps,sync_seq from public.recall_cards where highlight_id=${first} and deleted_at is null order by id`;
  const original = await cards();
  const oldId = z.uuid().parse(original[0]?.id);
  const [enrolment] =
    await q`select id from public.learning_enrolments where highlight_id=${first}`;
  const enrolmentId = z.uuid().parse(enrolment?.id);
  const session = { userId, role: "authenticated" } as const;
  const set = (status: "active" | "paused") =>
    withSpaceTransaction(db, session, (tx) =>
      setLearningEnrolment(tx, spaceId, { subject, status, enrolmentId }),
    );
  const eligible = () =>
    withSpaceTransaction(db, session, async (tx) => {
      const daily = await getDailyReviewPlan(
        tx,
        spaceId,
        DailyReviewQueryInputSchema.parse({ recallLimit: 50 }),
      );
      const extra = await getExtraPractice(
        tx,
        spaceId,
        {},
        new Date(),
        new Set(API_SCOPES),
      );
      if (daily.kind !== "ok" || extra.kind !== "ok")
        throw new Error("Expected a daily plan");
      return [daily.value.recall, extra.value.questions].map(
        (items) =>
          items.filter(
            (item) =>
              item.subject.kind === "highlight" &&
              item.subject.highlightId === first,
          ).length,
      );
    });
  expect(await eligible()).toEqual([2, 2]);
  expect((await set("paused")).kind).toBe("ok");
  expect(await eligible()).toEqual([0, 0]);
  expect((await listPausedSubjects(db, owner)).subjects).toContainEqual({
    subject,
    enrolmentId,
    title: "Same words",
    source: "On memory · Author",
    cardCount: 2,
  });
  expect((await set("active")).kind).toBe("ok");
  expect(await cards()).toEqual(original);
  expect(await eligible()).toEqual([2, 2]);
  const agent = await assistant();
  const pending = randomUUID();
  await q`insert into public.pending_agent_reviews (space_id,id,card_id,client_event_id,proposed_rating,reviewed_at,highlight_id,grant_id,evidence)
 values (${spaceId},${pending},${oldId},${randomUUID()},3,now(),${first},${agent.grantId ?? ""},'{"prompt":"Question","userResponse":"Maybe","rationale":"Unsure","confidence":"unclear"}')`;
  await q`insert into public.review_events(space_id,client_event_id,card_id,mode,rating,highlight_id,reviewed_at) values
 (${spaceId},${randomUUID()},${oldId},'recall',3,${first},now())`;
  await confirmRemoval(
    db,
    owner,
    await command({ kind: "end_learning", subject }),
  );
  expect(await eligible()).toEqual([0, 0]);
  const fresh = await withSpaceTransaction(db, session, (tx) =>
    createRecallCard(tx, spaceId, {
      subject,
      mode: "qa",
      front: "New",
      back: "New answer",
    }),
  );
  if (fresh.kind !== "ok") throw new Error("Expected a new card");
  expect(fresh.value.enrolment.id).not.toBe(enrolmentId);
  const before = await cards();
  expect(before).toHaveLength(1);
  expect((await set("active")).kind).toBe("not_found");
  const stale = await withSpaceTransaction(db, session, (tx) =>
    resolvePendingAgentReview(
      tx,
      spaceId,
      ResolvePendingAgentReviewInputSchema.parse({
        action: "accept",
        id: pending,
      }),
    ),
  );
  expect(stale.kind).toBe("conflict");
  expect(await cards()).toEqual(before);
  expect(
    await q`select id from public.review_events where highlight_id=${first}`,
  ).toHaveLength(1);
});

test("a pending grade waits for retirement and cannot outlive its card [control:pending-retirement]", async () => {
  const { first } = await documentFixture();
  const agent = await assistant();
  const q = db.client;
  const [card] =
    await q`select id from public.recall_cards where highlight_id=${first} and not muted`;
  const cardId = z.uuid().parse(card?.id);
  const event = RecordReviewEventsInputSchema.parse({
    events: [
      {
        mode: "recall",
        clientEventId: randomUUID(),
        cardId,
        rating: 3,
        reviewedAt: new Date().toISOString(),
        evidence: {
          prompt: "Question",
          userResponse: "Maybe",
          rationale: "Unsure",
          confidence: "unclear",
        },
      },
    ],
  });
  const { result } = await q.begin(async (writer) => {
    await writer`select id from public.recall_cards where id=${cardId} for update`;
    await writer`update public.recall_cards set deleted_at=now() where id=${cardId}`;
    const result = withSpaceTransaction(
      db,
      sessionClaimsForPrincipal(agent),
      (tx) =>
        recordReviewEvents(tx, owner.spaceId, event, new Date(), {
          grantId: agent.grantId,
        }),
    );
    await waitForBlock(writer);
    return { result };
  });
  expect((await result).outcomes).toMatchObject([
    { status: "rejected", reason: "card_not_found" },
  ]);
  expect(
    await q`select id from public.pending_agent_reviews where card_id=${cardId}`,
  ).toHaveLength(0);
});

test("sync waits for the subject before it locks an enrolment [control:sync-lock-order]", async () => {
  const { first } = await documentFixture();
  const [row] =
    await db.client`select sync_seq from public.learning_enrolments where highlight_id=${first}`;
  const input = SyncPushInputSchema.parse({
    ops: [
      {
        kind: "learning.enrolment.set",
        clientOpId: randomUUID(),
        status: "paused",
        subject: { kind: "highlight", highlightId: first },
        baseSyncSeq: z.coerce.number().parse(row?.sync_seq),
      },
    ],
  });
  const { result, available } = await db.client.begin(async (writer) => {
    await writer`select id from public.highlights where id=${first} for update`;
    const result = pushSpaceOps(db, owner, createInMemoryJobTransport(), input);
    await waitForBlock(writer);
    const rows =
      await writer`select id from public.learning_enrolments where highlight_id=${first} for update skip locked`;
    return { result, available: rows.length };
  });
  const sync = await result;
  expect(available).toBe(1);
  expect(sync.results[0]?.status).toBe("applied");
});

test("Pause needs a live enrolment after practice ends [control:pause-retired]", async () => {
  const { first } = await documentFixture();
  const subject = { kind: "highlight", highlightId: first } as const;
  await confirmRemoval(
    db,
    owner,
    await command({ kind: "end_learning", subject }),
  );
  const pause = await withSpaceTransaction(
    db,
    sessionClaimsForPrincipal(owner),
    (tx) =>
      setLearningEnrolment(tx, owner.spaceId, {
        subject,
        status: "paused",
        enrolmentId: null,
      }),
  );
  expect(pause.kind).toBe("not_found");
  expect(
    await db.client`select id from public.learning_enrolments where highlight_id=${first} and deleted_at is null`,
  ).toHaveLength(0);
});

test("Project Resume skips replaced enrolments until the reader selects the new ID [control:project-resume]", async () => {
  const { first, project } = await documentFixture();
  const subject = { kind: "highlight", highlightId: first } as const;
  const [original] =
    await db.client`select id from public.learning_enrolments where highlight_id=${first}`;
  const originalId = z.uuid().parse(original?.id);
  await confirmRemoval(
    db,
    owner,
    await command({ kind: "end_learning", subject }),
  );
  const freshId = randomUUID();
  await db.client`insert into public.learning_enrolments(id,space_id,highlight_id,status) values (${freshId},${owner.spaceId},${first},'paused')`;
  const resume = (enrolmentIds?: string[]) =>
    withSpaceTransaction(db, sessionClaimsForPrincipal(owner), (tx) =>
      bulkPauseProjectLearning(
        tx,
        owner.spaceId,
        LearningBulkPauseProjectInputSchema.parse({
          projectId: project,
          status: "active",
          enrolmentIds,
        }),
      ),
    );
  const unchanged: Awaited<ReturnType<typeof resume>> = {
    kind: "ok",
    value: {
      projectId: project,
      status: "active",
      updatedCount: 0,
      enrolmentIds: [],
    },
  };
  expect(await resume([originalId])).toEqual(unchanged);
  expect(await resume()).toEqual(unchanged);
  expect(await resume([freshId])).toEqual({
    kind: "ok",
    value: {
      projectId: project,
      status: "active",
      updatedCount: 1,
      enrolmentIds: [freshId],
    },
  });
  expect(await resume([freshId])).toEqual(unchanged);
});

test("a write scope includes the matching read for a proposal but a read cannot delete [control:proposal-scopes]", async () => {
  const { first } = await documentFixture();
  const agent = await assistant();
  const q = db.client;
  const tokenId = z.uuid().parse(agent.tokenId);
  const grantId = z.uuid().parse(agent.grantId);
  const ask = () =>
    proposeRemoval(db, agent, {
      action: { kind: "delete_highlight", highlightId: first },
      operationId: randomUUID(),
    });
  await q`update public.agent_grants set operations=array['highlights:read','highlights:write'] where id=${grantId}`;
  await q`update private.api_tokens set scopes=array['highlights:read'] where id=${tokenId}`;
  await expect(ask()).rejects.toMatchObject({ code: "FORBIDDEN" });
  await q`update private.api_tokens set scopes=array['highlights:write'] where id=${tokenId}`;
  const narrower = await ask();
  await q`update private.api_tokens set scopes=array['highlights:read'] where id=${tokenId}`;
  expect(
    (
      await resolveAgentRequest(db, owner, {
        id: narrower.id,
        decision: "approve",
      })
    ).status,
  ).toBe("revoked");
  await q`update private.api_tokens set scopes=array['highlights:write'] where id=${tokenId}`;
  const { id } = await ask();
  expect(
    (await resolveAgentRequest(db, owner, { id, decision: "approve" })).status,
  ).toBe("approved");
});

test("approval waits for rotation of the requesting OAuth credential [control:request-rotation]", async () => {
  const { first } = await documentFixture();
  const q = db.client;
  const clientId = randomUUID(),
    tokenId = randomUUID(),
    grantId = AgentGrantIdSchema.parse(randomUUID());
  const { spaceId } = owner;
  const agent: SpacePrincipal = {
    ...owner,
    kind: "oauth",
    tokenId,
    oauthClientId: clientId,
    grantId,
    grantScopeKind: "entire_library",
    grantOperations: AGENT_FULL_OPERATIONS,
  };
  await q`insert into private.oauth_clients(client_id,name,redirect_uris) values (${clientId},'Assistant',array['https://example.test/cb'])`;
  try {
    await q`insert into private.oauth_tokens(id,token_hash,client_id,user_id,space_id,scopes,expires_at)
 values(${tokenId},${randomUUID()},${clientId},${userId},${spaceId},${[...API_SCOPES]},now()+interval '1 hour')`;
    await q`insert into public.agent_grants(id,space_id,oauth_client_id,label,operations,expires_at,scope_kind)
 values (${grantId},${spaceId},${clientId},'Assistant',${[...AGENT_FULL_OPERATIONS]},now()+interval '1 day','entire_library')`;
    await q`insert into private.oauth_refresh_tokens(token_hash,space_id,client_id,access_token_id,grant_id,resource,expires_at)
 values (${randomUUID()},${spaceId},${clientId},${tokenId},${grantId},'https://api.test/mcp',now()+interval '1 day')`;
    const { id } = await proposeRemoval(db, agent, {
      action: { kind: "delete_highlight", highlightId: first },
      operationId: randomUUID(),
    });
    const { decision } = await q.begin(async (writer) => {
      await writer`update private.oauth_refresh_tokens set consumed_at=now() where access_token_id=${tokenId}`;
      const decision = resolveAgentRequest(db, owner, {
        id,
        decision: "approve",
      });
      await waitForBlock(writer);
      return { decision };
    });
    expect((await decision).status).toBe("revoked");
    expect(
      await q`select id from public.highlights where id=${first} and deleted_at is null`,
    ).toHaveLength(1);
  } finally {
    await q`delete from public.agent_grants where id=${grantId}`;
    await q`delete from private.oauth_clients where client_id=${clientId}`;
  }
});

test("a discarded parent ends inherited approval access [control:request-parent]", async () => {
  const { project, documentId, second } = await documentFixture();
  const q = db.client;
  await q`insert into public.project_items(space_id,project_id,document_id) values(${owner.spaceId},${project},${documentId})`;
  const agent = await assistant(project);
  const { id } = await proposeRemoval(db, agent, {
    action: { kind: "delete_highlight", highlightId: second },
    operationId: randomUUID(),
  });
  const { decision } = await q.begin(async (writer) => {
    await writer`update public.documents set reading_status='discarded' where id=${documentId}`;
    const decision = resolveAgentRequest(db, owner, {
      id,
      decision: "approve",
    });
    await waitForBlock(writer);
    return { decision };
  });
  expect((await decision).status).toBe("revoked");
  expect(
    await q`select id from public.highlights where id=${second} and deleted_at is null`,
  ).toHaveLength(1);
});

test("an independent Note stays editable without reviving a removed citation [control:edit-after-deletion]", async () => {
  const { note, first, documentId } = await documentFixture();
  const citation = `[Passage](almetia://highlight/${first}?rel=supports) [Article](almetia://document/${documentId}?rel=supports)`;
  const edit = (bodyMarkdown: string) =>
    withSpaceTransaction(db, sessionClaimsForPrincipal(owner), (tx) =>
      updateNoteById(tx, owner.spaceId, { id: note, bodyMarkdown }),
    );
  expect((await edit(citation)).kind).toBe("ok");
  await confirmRemoval(
    db,
    owner,
    await command({
      kind: "delete_document",
      documentId,
      includeHighlights: true,
    }),
  );
  const edited = "My conclusion. " + citation;
  expect((await edit(edited)).kind).toBe("ok");
  const update = await withSpaceTransaction(
    db,
    sessionClaimsForPrincipal(owner),
    (tx) =>
      upsertNoteWithLinks(tx, owner.spaceId, {
        slug: note,
        title: "Independent",
        bodyMarkdown: edited + " More.",
      }),
  );
  expect(update.kind).toBe("ok");
  expect(
    (
      await edit(
        edited + ` [Missing](almetia://highlight/${randomUUID()}?rel=supports)`,
      )
    ).kind,
  ).toBe("not_found");
  expect(
    await db.client`select id from public.knowledge_links where from_id=${note} and deleted_at is null`,
  ).toHaveLength(0);
  expect(
    z
      .array(z.object({ body_markdown: z.string() }))
      .parse(
        await db.client`select body_markdown from public.notes where id=${note}`,
      ),
  ).toEqual([{ body_markdown: edited + " More." }]);
  expect((await edit("No references")).kind).toBe("ok");
  expect((await edit(citation)).kind).toBe("not_found");
});

test("paused passages with the same words and card count show their own source [control:paused-attribution]", async () => {
  const { first, other, documentId } = await documentFixture();
  const q = db.client;
  await q`update public.learning_enrolments set status='paused' where highlight_id=${first}`;
  await q`update public.highlights set attributed_work='Essays',attributed_to='Other writer' where id=${other}`;
  await q`insert into public.learning_enrolments(space_id,highlight_id,status) values (${owner.spaceId},${other},'paused')`;
  await q`insert into public.recall_cards(space_id,highlight_id,front) values (${owner.spaceId},${other},'Third'),(${owner.spaceId},${other},'Fourth')`;
  const check = async () => {
    const { subjects } = await listPausedSubjects(db, owner);
    for (const [highlightId, source] of [
      [first, "On memory · Author"],
      [other, "Essays · Other writer"],
    ]) {
      expect(
        subjects.find(
          (row) =>
            row.subject.kind === "highlight" &&
            row.subject.highlightId === highlightId,
        ),
      ).toMatchObject({ title: "Same words", source, cardCount: 2 });
    }
  };
  await check();
  await confirmRemoval(
    db,
    owner,
    await command({
      kind: "delete_document",
      documentId,
      includeHighlights: false,
    }),
  );
  await check();
});

async function pushRemovalOps(ops: readonly unknown[], principal = owner) {
  const input = SyncPushInputSchema.parse({ ops });
  return (
    await pushSpaceOps(db, principal, createInMemoryJobTransport(), input)
  ).results;
}

async function offlineSubjects(id: string) {
  const rows = await db.client`
    select 'highlight' as kind,id,sync_seq::int as "syncSeq",document_id as "documentId",converted_from_document_id as "convertedFromDocumentId"
    from public.highlights where id=${id} and deleted_at is null`;
  return rows.map((row) => ({ ...row }));
}

test("offline deletion binds the exact origin and protects a converted passage [control:offline-origin]", async () => {
  const { documentId, second, other } = await documentFixture();
  const { spaceId } = owner;
  const rows = await offlineSubjects(second);
  const op = {
    clientOpId: randomUUID(),
    kind: "removal.confirm",
    spaceId,
    action: { kind: "delete_highlight", highlightId: second },
    basis: { kind: "cached", rows },
  };
  const versionedDelete = {
    clientOpId: randomUUID(),
    kind: "highlight.delete",
    id: second,
    origin: { documentId, convertedFromDocumentId: null },
    baseSyncSeq: rows[0]?.syncSeq,
  };
  await confirmRemoval(
    db,
    owner,
    await command({
      kind: "delete_document",
      documentId,
      includeHighlights: false,
    }),
  );
  const [stale, previous] = await pushRemovalOps([op, versionedDelete]);
  expect(stale).toMatchObject({ status: "conflict", reason: "stale_base" });
  expect(previous).toMatchObject({ status: "conflict", reason: "stale_base" });
  const converted = {
    ...op,
    clientOpId: randomUUID(),
    basis: { kind: "cached", rows: await offlineSubjects(second) },
  };
  const [refusal] = await pushRemovalOps([converted], {
    ...owner,
    kind: "pat",
  });
  expect(refusal).toMatchObject({
    status: "rejected",
    reason: "forbidden_scope",
  });
  const [wrong] = await pushRemovalOps([
    { ...converted, spaceId: randomUUID() },
  ]);
  expect(wrong).toMatchObject({
    status: "rejected",
    reason: "forbidden_scope",
  });
  const [applied, replay, collision] = await pushRemovalOps([
    converted,
    converted,
    {
      ...converted,
      action: {
        kind: "end_learning",
        subject: { kind: "highlight", highlightId: second },
      },
    },
  ]);
  expect(applied).toMatchObject({
    status: "applied",
    entityId: second,
    serverRecord: {
      action: op.action,
      spaceId,
      highlightCount: 1,
      cardCount: 0,
      enrolmentCount: 0,
    },
  });
  if (!applied) throw new Error("Missing deletion receipt");
  expect(replay).toEqual({ ...applied, replayed: true });
  expect(collision).toMatchObject({
    status: "rejected",
    reason: "op_id_conflict",
  });
  expect(await offlineSubjects(second)).toHaveLength(0);
  expect(await offlineSubjects(other)).toHaveLength(1);
});

test("cached removal rejects unseen pins and stale live previews and replays only the confirmed dependencies [control:offline-impact]", async () => {
  const { documentId, first, second, other } = await documentFixture();
  const { spaceId } = owner;
  const action = {
    kind: "delete_document",
    documentId,
    includeHighlights: true,
  } as const;
  const request = async () => {
    const { previewKey, expiresAt } = await previewRemoval(db, owner, action);
    return {
      clientOpId: randomUUID(),
      spaceId,
      kind: "removal.confirm",
      action,
      basis: { kind: "preview", previewKey, expiresAt },
    };
  };
  const saved = await request();
  const incomplete = {
    ...saved,
    clientOpId: randomUUID(),
    action: { kind: "delete_highlight", highlightId: first },
    basis: { kind: "cached", rows: await offlineSubjects(first) },
  };
  await db.client`update public.highlights set note='revision' where id=${second}`;
  const stale = await pushRemovalOps([incomplete, saved]);
  expect(stale.map((item) => item.status)).toEqual(["conflict", "conflict"]);
  expect(await offlineSubjects(first)).toHaveLength(1);
  expect(await offlineSubjects(second)).toHaveLength(1);
  const current = await request();
  const [a, b] = await Promise.all([
    pushRemovalOps([current]),
    pushRemovalOps([current]),
  ]);
  expect([a[0]?.replayed, b[0]?.replayed].sort()).toEqual([false, true]);
  expect(a[0]).toMatchObject({
    status: "applied",
    entityId: documentId,
    serverRecord: { highlightCount: 2, cardCount: 2 },
  });
  if (!a[0]) throw new Error("Missing Document receipt");
  expect(await pushRemovalOps([current])).toEqual([
    { ...a[0], replayed: true },
  ]);
  const [changed] = await pushRemovalOps([
    { ...current, action: { ...action, includeHighlights: false } },
  ]);
  expect(changed).toMatchObject({
    status: "rejected",
    reason: "op_id_conflict",
  });
  expect(await offlineSubjects(other)).toHaveLength(1);
});

test("offline end retires cards without accepting an old Resume on a new enrolment [control:mobile-fresh-learning]", async () => {
  const { first } = await documentFixture();
  const { spaceId } = owner;
  const subject = { kind: "highlight", highlightId: first } as const;
  const q = db.client;
  const [learning] =
    await q`select 'enrolment' as kind,id,sync_seq::int as "syncSeq" from public.learning_enrolments where highlight_id=${first}`;
  const cards =
    await q`select 'card' as kind,id,sync_seq::int as "syncSeq" from public.recall_cards where highlight_id=${first}`;
  const op = {
    kind: "removal.confirm",
    clientOpId: randomUUID(),
    spaceId,
    action: { kind: "end_learning", subject },
    basis: {
      kind: "cached",
      rows: [...(await offlineSubjects(first)), ...cards, learning],
    },
  };
  const [ended] = await pushRemovalOps([op]);
  expect(ended).toMatchObject({
    status: "applied",
    serverRecord: { cardCount: 2, enrolmentCount: 1, highlightCount: 1 },
  });
  const start = {
    kind: "learning.enrolment.set",
    status: "active",
    clientOpId: randomUUID(),
    subject,
    enrolmentId: null,
  };
  const [started, replayed] = await pushRemovalOps([start, start]);
  if (started?.status !== "applied")
    throw new Error("Expected one new enrolment");
  expect(started.replayed).toBe(false);
  expect(replayed).toEqual({ ...started, replayed: true });
  const [fresh] =
    await q`update public.learning_enrolments set status='paused' where highlight_id=${first} and deleted_at is null returning id,sync_seq::int as seq`;
  expect(fresh?.id).toBe(started.entityId);
  const [changed] = await pushRemovalOps([
    { ...start, clientOpId: randomUUID() },
  ]);
  expect(changed).toMatchObject({ status: "conflict", reason: "stale_base" });
  const [newCard] =
    await q`insert into public.recall_cards (space_id,highlight_id,front) values (${spaceId},${first},'New') returning id,due_at`;
  const old = {
    kind: "learning.enrolment.set",
    subject,
    status: "active",
    clientOpId: randomUUID(),
    enrolmentId: learning?.id,
    baseSyncSeq: fresh?.seq,
    baseUpdatedAt: "2098-01-01T00:00:00.000Z",
  };
  const [late, again] = await pushRemovalOps([old, op]);
  expect(late).toMatchObject({ status: "conflict", reason: "stale_base" });
  expect(again).toMatchObject({ status: "applied", replayed: true });
  const [state] =
    await q`select status from public.learning_enrolments where id=${fresh?.id}`;
  expect(state?.status).toBe("paused");
  const live =
    await q`select id,due_at from public.recall_cards where highlight_id=${first} and deleted_at is null`;
  if (!newCard) throw new Error("Missing new card");
  expect([...live]).toEqual([newCard]);
  expect(await offlineSubjects(first)).toHaveLength(1);
});
