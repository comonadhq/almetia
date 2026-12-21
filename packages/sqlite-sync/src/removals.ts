import {
  type RemovalAction,
  RemovalBasisSchema,
  type RemovalConfirmSyncOp,
  type RemovalRevision,
  RemovalRevisionSchema,
} from "@almetia/schemas";
import { z } from "zod";
import type { SqliteDriver } from "./expo-driver";

export function removalTarget(action: RemovalAction) {
  const target = action.kind === "end_learning" ? action.subject : action;
  if ("documentId" in target)
    return { kind: "document", id: target.documentId } as const;
  if ("highlightId" in target)
    return { kind: "highlight", id: target.highlightId } as const;
  return { kind: "note", id: target.noteId } as const;
}

const LocalPreviewRowSchema = z.union([
  RemovalRevisionSchema,
  z.strictObject({
    kind: z.literal("project"),
    id: z.string().min(1),
    syncSeq: z.literal(0),
  }),
]);

export function readRemovalRevisions(
  driver: SqliteDriver,
  spaceId: string,
  action: RemovalAction,
  preview = false,
): RemovalRevision[] | null {
  const target = removalTarget(action);
  const rows = driver.all(
    `
   with target(space, doc, passage, note, deleting) as (values (?, ?, ?, ?, ?)),
   passages as (
     select h.id,h.sync_seq,h.document_id,h.converted_from_document_id
     from highlights h,target t where h.space_id=t.space and h.deleted_at is null
       and (h.document_id=t.doc or h.id=t.passage)
   ), subjects(kind,id) as (
     select 'highlight',id from passages
     union all select 'note',note from target where note is not null
     union all select 'document',doc from target where doc is not null
   ), revisions(rank,kind,id,syncSeq,documentId,convertedFromDocumentId) as (
     select 1,'document',d.id,d.sync_seq,null,null from documents d,target t
       where d.space_id=t.space and d.id=t.doc and d.deleted_at is null
         and (? or not exists (select 1 from evicted_snapshots s where s.document_id=t.doc and s.space_id=t.space))
     union all select 2,'note',n.id,n.sync_seq,null,null from notes n,target t
       where n.space_id=t.space and n.id=t.note and n.deleted_at is null
     union all select 3,'highlight',id,sync_seq,document_id,converted_from_document_id from passages
     union all select 4,'card',case when c.highlight_id is null or c.note_id is null then c.id end,
       c.sync_seq,null,null from recall_cards c,target t
       where c.space_id=t.space and c.deleted_at is null and (c.note_id=t.note or c.highlight_id in (select id from passages))
     union all select 5,'enrolment',case when e.highlight_id is null or e.note_id is null then e.id end,
       e.sync_seq,null,null from learning_enrolments e,target t
       where e.space_id=t.space and e.deleted_at is null and (e.note_id=t.note or e.highlight_id in (select id from passages))
     union all select 6,'snapshot',s.id,s.sync_seq,null,null from document_snapshots s,target t
       where s.space_id=t.space and s.document_id=t.doc and s.deleted_at is null
     union all select 7,'project',case when (p.document_id is not null)+(p.highlight_id is not null)+(p.note_id is not null)=1 then p.id end,
       p.sync_seq,null,null from project_items p,target t
       where p.space_id=t.space and t.deleting and p.deleted_at is null
         and (p.document_id=t.doc or p.note_id=t.note or p.highlight_id in (select id from passages))
     union all select 8,'link',k.id,k.sync_seq,null,null from knowledge_links k,target t
       where k.space_id=t.space and t.deleting and k.deleted_at is null
         and ((k.from_type,k.from_id) in (select * from subjects) or (k.to_type,k.to_id) in (select * from subjects))
   )
   select kind,id,syncSeq,documentId,convertedFromDocumentId from revisions order by rank,id`,
    [
      spaceId,
      target.kind === "document" ? target.id : null,
      target.kind === "highlight" ? target.id : null,
      target.kind === "note" ? target.id : null,
      action.kind === "end_learning" ? 0 : 1,
      preview ? 1 : 0,
    ],
  );
  const versions = rows.map((row) =>
    row.kind === "highlight"
      ? row
      : { kind: row.kind, id: row.id, syncSeq: row.syncSeq },
  );
  let revisions: RemovalRevision[];
  if (preview) {
    revisions = versions.flatMap((row) => {
      const local = LocalPreviewRowSchema.safeParse(row);
      return local.success ? [local.data] : [];
    });
  } else {
    const basis = RemovalBasisSchema.safeParse({
      kind: "cached",
      rows: versions,
    });
    if (!basis.success || basis.data.kind !== "cached") return null;
    revisions = basis.data.rows;
  }
  if (
    !revisions.some((row) => row.kind === target.kind && row.id === target.id)
  )
    return null;
  if (
    !preview &&
    action.kind === "end_learning" &&
    !revisions.some((row) => row.kind === "enrolment" || row.kind === "card")
  )
    return null;
  return revisions;
}

const tables = {
  document: "documents",
  highlight: "highlights",
  note: "notes",
  card: "recall_cards",
  enrolment: "learning_enrolments",
  project: "project_items",
  link: "knowledge_links",
  snapshot: "document_snapshots",
} satisfies Record<RemovalRevision["kind"], string>;

export const removalSchema = `
  create table if not exists removal_effects (
    space_id text not null, op_id text not null, kind text not null,
    entity_id text not null, sync_seq integer not null, converting integer not null,
    applied_at text, primary key (op_id,kind,entity_id)
  );
  create index if not exists removal_effects_entity on removal_effects(kind,entity_id,space_id,sync_seq);
  create trigger if not exists discard_removal after delete on sync_outbox
    when old.kind='removal.confirm'
    begin
      delete from removal_effects where op_id=old.id and applied_at is null;
    end;
  create view if not exists active_removals as
    select r.* from removal_effects r
    where r.space_id=(select value from sync_meta where key='active_space_id')
      and exists(select 1 from sync_meta where key='active_user_id' and value<>'')
      and (r.applied_at is not null or exists (
        select 1 from sync_outbox o where o.id=r.op_id and o.space_id=r.space_id
          and o.kind='removal.confirm' and o.status in ('queued','in_flight')
      ));
  ${Object.entries(tables)
    .map(
      ([kind, table]) => `
    create view if not exists retained_${table} as
    select t.* from ${table === "highlights" ? "indexed_highlights" : table} t where not exists (
      select 1 from active_removals r where r.kind='${kind}' and r.entity_id=t.id
        and r.space_id=t.space_id and r.sync_seq=t.sync_seq and r.converting=0
    );`,
    )
    .join("\n")}
  create view if not exists queued_highlight_deletes as
    select h.id, h.space_id from sync_outbox o join indexed_highlights h
      on h.space_id=o.space_id and h.id=json_extract(case when json_valid(o.payload_json) then o.payload_json end,'$.id')
    where o.kind='highlight.delete' and o.status in ('queued','in_flight') and o.legacy_unowned=0
      and o.depends_on_op_id is null and json_valid(o.payload_json)
      and ((json_extract(o.payload_json,'$.baseSyncSeq') is null and h.converted_from_document_id is null) or (
        json_extract(o.payload_json,'$.baseSyncSeq')=h.sync_seq
        and json_extract(o.payload_json,'$.origin.documentId') is h.document_id
        and json_extract(o.payload_json,'$.origin.convertedFromDocumentId') is h.converted_from_document_id));
  create view if not exists indexed_highlights as
    select h.id,h.space_id,h.text,h.note,h.color,h.sync_seq,h.sync_xid,h.updated_at,h.deleted_at,
      case when d.id is null then h.document_id end as document_id,
      case when d.id is null then h.location_start end as location_start,
      case when d.id is null then h.anchor_json end as anchor_json,
      case when d.id is null then h.provenance else 'verified' end as provenance,
      case when d.id is null then h.attributed_to else d.author end as attributed_to,
      case when d.id is null then h.attributed_work else d.title end as attributed_work,
      case when d.id is null then h.attributed_url else d.canonical_url end as attributed_url,
      case when d.id is null then h.attributed_locator else h.location_start end as attributed_locator,
      coalesce(d.id,h.converted_from_document_id) as converted_from_document_id
    from highlights h
    left join documents d on d.id=h.document_id and d.space_id=h.space_id and exists (
      select 1 from active_removals r where r.kind='highlight' and r.entity_id=h.id
        and r.space_id=h.space_id and r.sync_seq=h.sync_seq and r.converting=1
    );
`;

const OverlayRowSchema = z.object({
  kind: z.enum(["document", "note", "highlight", "conversion"]),
  id: z.string().min(1),
});

export function readRemovalOverlay(
  driver: SqliteDriver,
  spaceId: string | null,
) {
  const overlay = {
    document: new Set<string>(),
    note: new Set<string>(),
    highlight: new Set<string>(),
    conversion: new Set<string>(),
  };
  if (spaceId === null) return overlay;
  const rows = driver.all(
    `with changes as (select * from active_removals where space_id=?)
     select 'document' kind,d.id from changes r join documents d
       on r.kind='document' and d.id=r.entity_id and d.space_id=r.space_id and d.sync_seq=r.sync_seq
     union all select 'note',n.id from changes r join notes n
       on r.kind='note' and n.id=r.entity_id and n.space_id=r.space_id and n.sync_seq=r.sync_seq
     union all select case when r.converting then 'conversion' else 'highlight' end,h.id
       from changes r join highlights h
       on r.kind='highlight' and h.id=r.entity_id and h.space_id=r.space_id and h.sync_seq=r.sync_seq
     union all select 'highlight',id from queued_highlight_deletes where space_id=?
     union all select 'highlight',coalesce(o.pending_highlight_id,c.id)
       from sync_outbox o join sync_outbox c on c.id=o.depends_on_op_id and c.space_id=o.space_id
       where o.space_id=? and o.kind='highlight.delete' and o.status in ('queued','in_flight')
         and o.legacy_unowned=0 and c.legacy_unowned=0 and c.kind in ('highlight.create','highlight.standalone.create')
         and coalesce(o.pending_highlight_id,c.id)=coalesce(c.pending_highlight_id,c.id)`,
    [spaceId, spaceId, spaceId],
  );
  for (const row of rows) {
    const { kind, id } = OverlayRowSchema.parse(row);
    overlay[kind].add(id);
  }
  return overlay;
}

export function saveRemovalEffects(
  driver: SqliteDriver,
  op: RemovalConfirmSyncOp,
): boolean {
  const { action, basis, spaceId } = op;
  const rows = readRemovalRevisions(
    driver,
    spaceId,
    action,
    basis.kind === "preview",
  );
  if (rows === null) return false;
  if (basis.kind === "cached") {
    const versions = new Set(basis.rows.map((row) => JSON.stringify(row)));
    if (
      rows.length !== versions.size ||
      rows.some((row) => !versions.has(JSON.stringify(row)))
    )
      return false;
  }
  const converting =
    action.kind === "delete_document" && !action.includeHighlights;
  const effects = rows.filter((row) => {
    if (action.kind === "end_learning")
      return row.kind === "enrolment" || row.kind === "card";
    if (converting) return row.kind !== "enrolment" && row.kind !== "card";
    return true;
  });
  driver.run(
    `
    with conversion(doc) as (values (?))
    insert into removal_effects(space_id,op_id,kind,entity_id,sync_seq,converting)
    select ?,?,kind,id,seq,doc is not null and kind='highlight' from (
      select json_extract(value,'$.kind') kind,json_extract(value,'$.id') id,
        json_extract(value,'$.syncSeq') seq from json_each(?)
    ) e,conversion
    where doc is null or kind not in ('project','link')
      or (kind='project' and exists(select 1 from project_items p where p.id=e.id and p.document_id=doc))
      or (kind='link' and exists(select 1 from knowledge_links k where k.id=e.id
        and ((k.from_type='document' and k.from_id=doc) or (k.to_type='document' and k.to_id=doc))))`,
    [
      converting ? action.documentId : null,
      spaceId,
      op.clientOpId,
      JSON.stringify(effects),
    ],
  );
  return true;
}

const pruneAppliedSql = `delete from removal_effects where applied_at is not null and case kind
  ${Object.entries(tables)
    .map(
      ([kind, table]) => `when '${kind}' then not exists(
    select 1 from ${table} t where t.id=removal_effects.entity_id and t.space_id=removal_effects.space_id
    and t.sync_seq=removal_effects.sync_seq and t.deleted_at is null)`,
    )
    .join("\n")} end`;

export function pruneAppliedRemovals(driver: SqliteDriver) {
  driver.run(pruneAppliedSql);
}
