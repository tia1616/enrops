-- 20261209b: the weekly off-site file backup also covers provider documents and
-- flyers. PROD-ONLY infra (staging has no backup; see
-- 20260703_backup_storage_objects_infra.sql). Applied on prod 2026-12-09:
-- 247 of 247 files copied, restore check matched on all five buckets.
--
-- class-photos is left out ON PURPOSE: the backup never deletes, so a child's
-- photo a family asked us to remove would stay in the copy forever.

create or replace function public.list_private_backup_objects()
returns table(bucket_id text, name text, size bigint, mimetype text, updated_at timestamptz)
language sql
security definer
set search_path = ''
as $$
  select o.bucket_id,
         o.name,
         (o.metadata->>'size')::bigint,
         o.metadata->>'mimetype',
         o.updated_at
  from storage.objects o
  where o.bucket_id in ('contractor-documents','curriculum-documents','program-documents','training-videos',
                        'provider-documents','partner-marketing')
    and o.name not like '%.emptyFolderPlaceholder'
$$;

revoke all on function public.list_private_backup_objects() from public, anon, authenticated;
grant execute on function public.list_private_backup_objects() to service_role;
