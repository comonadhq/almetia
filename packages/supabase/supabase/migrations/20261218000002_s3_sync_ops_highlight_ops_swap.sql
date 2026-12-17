set local lock_timeout = '5s';

alter table public.sync_ops
  drop constraint sync_ops_op_kind_check;

alter table public.sync_ops
  rename constraint sync_ops_op_kind_check_next to sync_ops_op_kind_check;
