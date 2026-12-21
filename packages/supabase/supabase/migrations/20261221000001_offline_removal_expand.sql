set local lock_timeout = '5s';

alter table public.sync_ops
  add constraint sync_ops_op_kind_check_next check (
    op_kind in (
      'project.create',
      'project.update',
      'project.delete',
      'project.items.add',
      'project.items.remove',
      'highlight.create',
      'highlight.update',
      'highlight.delete',
      'highlight.standalone.create',
      'highlight.standalone.update',
      'document.triage',
      'document.update_progress',
      'document.delete',
      'note.upsert',
      'recall.review',
      'capture.create',
      'learning.enrolment.set',
      'learning.enrolment.bulk_pause',
      'project.learning_pause.set',
      'removal.confirm',
      'review.event.record'
    )
  ) not valid;
