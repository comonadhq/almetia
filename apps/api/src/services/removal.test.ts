import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { API_SCOPES, type RemovalAction } from "@almetia/schemas";
import { z } from "zod";
import { type SpacePrincipal } from "../auth/jwks";
import { previewRemoval, confirmRemoval } from "./removal";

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

test("failure after retirement rolls back cards and enrolment with the receipt [control:removal-rollback]", async () => {
  const { first } = await documentFixture();
  const input = await command({
    kind: "end_learning",
    subject: { kind: "highlight", highlightId: first },
  });
  const q = db.client;
  await q`create function public.reject_removal_test() returns trigger language plpgsql as $$
   begin raise exception 'failed receipt'; end $$`;
  try {
    await q`create trigger reject_receipt_test before insert on public.removal_requests for each row
   when (new.action->'subject'->>'kind'='highlight' and new.grant_id is null) execute function public.reject_removal_test()`;
    await expect(confirmRemoval(db, owner, input)).rejects.toThrow(
      "Failed query",
    );
    expect(
      await q`select id from public.recall_cards where highlight_id=${first} and deleted_at is null`,
    ).toHaveLength(2);
    expect(
      await q`select id from public.learning_enrolments where highlight_id=${first} and deleted_at is null`,
    ).toHaveLength(1);
    expect(
      await q`select id from public.removal_requests where operation_id=${input.operationId}`,
    ).toHaveLength(0);
  } finally {
    await q`drop trigger if exists reject_receipt_test on public.removal_requests`;
    await q`drop function public.reject_removal_test()`;
  }
  expect(await confirmRemoval(db, owner, input)).toMatchObject({
    cardCount: 2,
  });
});
