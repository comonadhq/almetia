set local lock_timeout = '5s';

alter table public.sync_ops
  validate constraint sync_ops_op_kind_check_next;
