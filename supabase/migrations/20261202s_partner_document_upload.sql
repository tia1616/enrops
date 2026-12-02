-- 20261202s: a partner uploads a document onto a provider's record (partner
-- portal build list step 5, Jessica 2026-12-02: "we're supposed to build the
-- ability to upload docs").
--
-- Her decisions (2026-12-02):
--   * It lands IN the provider's Documents list for that partner, marked
--     "From <partner>". One list of everything between them.
--   * Who: an every-site admin of the partner (the people who set its
--     requirements). A site-limited admin or a viewer only looks.
--   * What: an Agreement (partner agreement, scope of work) or Other (a form to
--     fill in). Insurance and business license stay the provider's own.
--   * It COUNTS toward the requirement (a signed agreement on file is on file),
--     so the provider's usual expiry reminders apply. E-sign is the next step
--     and will attach to these same rows.
--   * EITHER side may replace or remove it.
--
-- EXTENDS provider_documents (20261012b): the same row, file, history
-- (20261104a), view, partner read policy and readers (expiry reminders, Monday
-- summary, decision snapshot, to-do) all apply unchanged. The one new fact is
-- uploaded_by_partner_id.
--
-- WHO WRITES. Partners never write the table directly (every partner write is a
-- SECURITY DEFINER RPC, as record_partner_decision / set_partner_logo): the
-- admin_* RLS policies stay provider-admin only. The gate is the ONE existing
-- rule private.requirements_editor (20261120r). A partner row is always for
-- that partner only (partner_id = uploaded_by_partner_id), never "every
-- partner". The provider's admins keep their direct Manage (rename, new
-- version, remove) through the existing policies.
--
-- FILES. The bucket's path rule (first folder = the provider's id) is kept, so
-- a partner may upload INTO the provider's folder when it is an every-site
-- admin of one of that provider's active partners. It may read or delete only
-- objects it uploaded itself (owner_id), never list the provider's folder.
-- The RPCs accept only a file the caller uploaded.
--
-- PROD ORDER: this migration BEFORE the frontend (the list reads
-- uploaded_by_partner_id from the view).

-- 1. The column -------------------------------------------------------------
alter table public.provider_documents
  add column if not exists uploaded_by_partner_id uuid references public.partners(id) on delete restrict;

comment on column public.provider_documents.uploaded_by_partner_id is
  'Set when a partner uploaded this document (partner_add_document). Always equals partner_id: shown to that partner only. Kept on every edit.';

alter table public.provider_documents drop constraint if exists provider_documents_partner_upload;
alter table public.provider_documents add constraint provider_documents_partner_upload check (
  uploaded_by_partner_id is null
  or (partner_id = uploaded_by_partner_id and doc_type in ('agreement', 'other'))
);

-- Nobody can claim a partner uploaded something it did not, or change who did.
create or replace function private.guard_partner_upload()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    new.uploaded_by_partner_id := old.uploaded_by_partner_id;
  elsif new.uploaded_by_partner_id is not null
        and private.requirements_editor(new.uploaded_by_partner_id, new.organization_id) is null then
    raise exception 'Only that partner''s admin can upload as the partner' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function private.guard_partner_upload() from public, anon, authenticated;

drop trigger if exists provider_documents_partner_upload_guard on public.provider_documents;
create trigger provider_documents_partner_upload_guard
  before insert or update on public.provider_documents
  for each row execute function private.guard_partner_upload();

-- 2. The view (append the column; security_invoker restated, 20261026b) ------
create or replace view public.provider_documents_with_status
with (security_invoker = on) as
select d.id, d.organization_id, d.partner_id, d.doc_type, d.title, d.received_on, d.effective_on,
       d.expires_on, d.storage_path, d.original_filename, d.created_by, d.created_at, d.updated_at,
       private.document_expiry_status(d.expires_on, d.organization_id) as expiry_status,
       d.uploaded_by_partner_id
from public.provider_documents d;

-- 3. The storage gate: may this login upload into this provider's folder? ----
create or replace function private.partner_document_writer(p_org uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select bool_or(private.requirements_editor(p.id, p_org) is not null)
    from public.partners p
    where p.organization_id = p_org), false);
$$;
-- Storage policies run as the caller, so authenticated needs it (the
-- can_edit_partner_logo pattern, 20261123r).
revoke all on function private.partner_document_writer(uuid) from public, anon;
grant execute on function private.partner_document_writer(uuid) to authenticated, service_role;

-- A file this login uploaded into the provider's documents bucket.
create or replace function private.own_document_upload(p_path text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from storage.objects o
    where o.bucket_id = 'provider-documents' and o.name = p_path
      and auth.uid() is not null and o.owner_id = auth.uid()::text);
$$;
revoke all on function private.own_document_upload(text) from public, anon, authenticated;
grant execute on function private.own_document_upload(text) to service_role;

-- 4. The partner's writes ----------------------------------------------------
create or replace function public.partner_add_document(
  p_partner_id uuid,
  p_doc_type text,
  p_title text,
  p_expires_on date,
  p_storage_path text,
  p_filename text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := (select p.organization_id from public.partners p where p.id = p_partner_id);
  v_id uuid;
begin
  if v_org is null or private.requirements_editor(p_partner_id, v_org) is null then
    raise exception 'Only an admin who sees every site can add documents' using errcode = '42501';
  end if;
  if p_doc_type is null or p_doc_type not in ('agreement', 'other') then
    raise exception 'Choose agreement or other' using errcode = '22023';
  end if;
  -- A fresh upload only (see partner_update_document).
  if not private.own_document_upload(p_storage_path)
     or exists (select 1 from public.provider_document_versions v where v.storage_path = p_storage_path) then
    raise exception 'Upload the file first' using errcode = '22023';
  end if;

  insert into public.provider_documents (
    organization_id, partner_id, uploaded_by_partner_id, doc_type, title, expires_on,
    storage_path, original_filename
  ) values (
    v_org, p_partner_id, p_partner_id, p_doc_type, btrim(coalesce(p_title, '')), p_expires_on,
    p_storage_path, nullif(btrim(coalesce(p_filename, '')), '')
  )
  returning id into v_id;

  insert into public.audit_events (organization_id, partner_id, actor_user_id, actor_role, action, subject_type, subject_id, after)
  values (v_org, p_partner_id, auth.uid(), 'host_admin', 'partner_document_added', 'provider_document', v_id,
          jsonb_build_object('partner_id', p_partner_id, 'doc_type', p_doc_type, 'title', btrim(coalesce(p_title, '')),
                             'expires_on', p_expires_on));
  return v_id;
end;
$$;
revoke all on function public.partner_add_document(uuid, text, text, date, text, text) from public, anon;
grant execute on function public.partner_add_document(uuid, text, text, date, text, text) to authenticated, service_role;

-- Rename, change the expiry, or upload a new version (the old file goes to the
-- document's history, 20261104a). Only a document this partner uploaded.
create or replace function public.partner_update_document(
  p_id uuid,
  p_title text,
  p_expires_on date,
  p_storage_path text,
  p_filename text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.provider_documents;
  v_new_file boolean;
begin
  select * into v_row from public.provider_documents d where d.id = p_id;
  if v_row.id is null or v_row.uploaded_by_partner_id is null
     or private.requirements_editor(v_row.uploaded_by_partner_id, v_row.organization_id) is null then
    raise exception 'Only an admin at the partner that added it can change it' using errcode = '42501';
  end if;
  v_new_file := p_storage_path is not null and p_storage_path is distinct from v_row.storage_path;
  -- A fresh upload only: never a file already in some document's history,
  -- which removing that document would delete from under this one.
  if v_new_file and (not private.own_document_upload(p_storage_path)
       or exists (select 1 from public.provider_document_versions v where v.storage_path = p_storage_path)) then
    raise exception 'Upload the file first' using errcode = '22023';
  end if;

  update public.provider_documents d set
    title = btrim(coalesce(p_title, '')),
    expires_on = p_expires_on,
    storage_path = case when v_new_file then p_storage_path else d.storage_path end,
    original_filename = case when v_new_file then nullif(btrim(coalesce(p_filename, '')), '') else d.original_filename end
  where d.id = p_id;

  insert into public.audit_events (organization_id, partner_id, actor_user_id, actor_role, action, subject_type, subject_id, before, after)
  values (v_row.organization_id, v_row.uploaded_by_partner_id, auth.uid(), 'host_admin', 'partner_document_updated', 'provider_document', p_id,
          jsonb_build_object('title', v_row.title, 'expires_on', v_row.expires_on),
          jsonb_build_object('title', btrim(coalesce(p_title, '')), 'expires_on', p_expires_on, 'new_file', v_new_file));
  return true;
end;
$$;
revoke all on function public.partner_update_document(uuid, text, date, text, text) from public, anon;
grant execute on function public.partner_update_document(uuid, text, date, text, text) to authenticated, service_role;

-- Remove a document this partner uploaded, with its history. Returns the file
-- paths so the page can delete the ones this login uploaded; any others stay,
-- readable only to the provider's own admins (as deleteProviderDocument).
create or replace function public.partner_remove_document(p_id uuid)
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.provider_documents;
  v_paths text[];
begin
  select * into v_row from public.provider_documents d where d.id = p_id;
  if v_row.id is null or v_row.uploaded_by_partner_id is null
     or private.requirements_editor(v_row.uploaded_by_partner_id, v_row.organization_id) is null then
    raise exception 'Only an admin at the partner that added it can remove it' using errcode = '42501';
  end if;
  v_paths := array[v_row.storage_path]
    || coalesce((select array_agg(v.storage_path) from public.provider_document_versions v where v.document_id = p_id), '{}');
  delete from public.provider_documents d where d.id = p_id;
  insert into public.audit_events (organization_id, partner_id, actor_user_id, actor_role, action, subject_type, subject_id, before)
  values (v_row.organization_id, v_row.uploaded_by_partner_id, auth.uid(), 'host_admin', 'partner_document_removed', 'provider_document', p_id,
          jsonb_build_object('partner_id', v_row.partner_id, 'doc_type', v_row.doc_type, 'title', v_row.title,
                             'expires_on', v_row.expires_on));
  return v_paths;
end;
$$;
revoke all on function public.partner_remove_document(uuid) from public, anon;
grant execute on function public.partner_remove_document(uuid) to authenticated, service_role;

-- 5. Storage policies (CASE, not AND: no uuid cast on other buckets, 12b) ----
drop policy if exists provider_documents_storage_insert on storage.objects;
create policy provider_documents_storage_insert on storage.objects
  for insert to authenticated
  with check (
    case when bucket_id = 'provider-documents'
          and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.can_admin_org(((storage.foldername(name))[1])::uuid)
        or private.partner_document_writer(((storage.foldername(name))[1])::uuid)
      else false end
  );

-- A partner reads a file through a row it can see (unchanged), or one it
-- uploaded itself (so a failed save can clean up its own file).
drop policy if exists provider_documents_storage_select on storage.objects;
create policy provider_documents_storage_select on storage.objects
  for select to authenticated
  using (
    case when bucket_id = 'provider-documents' then (
      exists (select 1 from public.provider_documents d where d.storage_path = objects.name)
      or exists (select 1 from public.provider_document_versions v where v.storage_path = objects.name)
      or case when (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           then public.can_admin_org(((storage.foldername(name))[1])::uuid)
             or (owner_id = auth.uid()::text
                 and private.partner_document_writer(((storage.foldername(name))[1])::uuid))
           else false end
    ) else false end
  );

drop policy if exists provider_documents_storage_delete on storage.objects;
create policy provider_documents_storage_delete on storage.objects
  for delete to authenticated
  using (
    case when bucket_id = 'provider-documents'
          and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.can_admin_org(((storage.foldername(name))[1])::uuid)
        or (owner_id = auth.uid()::text
            and private.partner_document_writer(((storage.foldername(name))[1])::uuid))
      else false end
  );

-- 6. Tell the provider (Jessica 2026-12-02: "yes j2s should get an email") ---
-- EXTENDS the partner notice email (20261125v, partner-marketing-notify-cron):
-- a third kind, 'document', to the provider's owners and admins, with the same
-- quiet window (one email per burst), claim-then-send and 2-day staleness cut.
-- Reply-to = the park login who added it, as an 'ask' does. Only a document a
-- partner ADDED is announced; a renewal or removal is not.
alter table public.provider_documents
  add column if not exists provider_notified_at timestamptz;
comment on column public.provider_documents.provider_notified_at is
  'Partner-added documents only: when the provider''s owners and admins were emailed (partner-marketing-notify-cron). NULL = not yet.';
-- Nothing added before this line is announced (as 20261125v).
update public.provider_documents set provider_notified_at = now()
where uploaded_by_partner_id is not null and provider_notified_at is null;

create index if not exists provider_documents_partner_notice_due
  on public.provider_documents (organization_id, uploaded_by_partner_id)
  where uploaded_by_partner_id is not null and provider_notified_at is null;

-- Same columns and order as before (create or replace keeps its grants):
-- for 'document', item_key = doc_type, media_id = the document's id (the claim
-- key), class_title = its title, updated_at = when it was added.
create or replace function public.partner_marketing_notices_due()
returns table(kind text, organization_id uuid, provider_name text, partner_id uuid, partner_name text, item_key text,
              media_id uuid, class_title text, site text, file_types text[], needs_logo boolean, needs_accessible boolean,
              note text, updated_at timestamp with time zone, to_emails text[], lead_weeks smallint, asker_email text)
language sql
stable security definer
set search_path to ''
as $function$
  with ask_groups as (
    select a.organization_id, a.partner_id
    from public.partner_marketing_asks a
    where a.provider_notified_at is null
    group by 1, 2
    having max(a.updated_at) < now() - interval '10 minutes'
        or min(a.updated_at) < now() - interval '60 minutes'
  ),
  media_rows as (
    select m.id, m.organization_id, m.item_key, m.created_at,
           coalesce(pr.curriculum, cs.curriculum_name) as title,
           pl.id as location_id, pl.name as site, pl.partner_id,
           case when m.program_id is not null then pr.status in ('open', 'draft') else cs.status = 'active' end as live
    from public.class_media m
    left join public.programs pr on pr.id = m.program_id
    left join public.camp_sessions cs on cs.id = m.camp_session_id
    left join public.program_locations pl on pl.id = coalesce(pr.program_location_id, cs.location_id)
    where m.partner_notified_at is null
  ),
  media_groups as (
    select r.organization_id, r.partner_id
    from media_rows r
    group by 1, 2
    having max(r.created_at) < now() - interval '10 minutes'
        or min(r.created_at) < now() - interval '60 minutes'
  ),
  document_groups as (
    select d.organization_id, d.uploaded_by_partner_id as partner_id
    from public.provider_documents d
    where d.uploaded_by_partner_id is not null and d.provider_notified_at is null
    group by 1, 2
    having max(d.created_at) < now() - interval '10 minutes'
        or min(d.created_at) < now() - interval '60 minutes'
  )
  select 'ask', a.organization_id, o.name, a.partner_id, p.partner_name, a.item_key,
         null::uuid, null::text, null::text,
         a.file_types, a.needs_logo, a.needs_accessible, a.note, a.updated_at,
         case when a.wanted and not coalesce(p.inactive, false)
                   and a.updated_at > now() - interval '2 days' then
           coalesce((select array_agg(distinct lower(btrim(m.email)) order by lower(btrim(m.email)))
                     from public.org_members m
                     where m.organization_id = a.organization_id and m.role in ('owner', 'admin')
                       and m.accepted_at is not null and nullif(btrim(m.email), '') is not null), '{}')
         else '{}' end,
         a.lead_weeks,
         (select lower(btrim(c.contact_email::text))
          from public.partner_portal_access pa
          join public.partner_contacts c on c.id = pa.contact_id
          where pa.auth_user_id = a.updated_by and pa.partner_id = a.partner_id
            and pa.organization_id = a.organization_id
            and nullif(btrim(c.contact_email::text), '') is not null
          order by pa.created_at limit 1)
  from public.partner_marketing_asks a
  join ask_groups g on g.organization_id = a.organization_id and g.partner_id = a.partner_id
  join public.partners p on p.id = a.partner_id
  join public.organizations o on o.id = a.organization_id
  where a.provider_notified_at is null

  union all

  select 'media', r.organization_id, o.name, r.partner_id, p.partner_name, r.item_key,
         r.id, r.title, r.site,
         null::text[], null::boolean, null::boolean, null::text, null::timestamptz,
         case when r.live and r.partner_id is not null and not coalesce(p.inactive, false)
                   and r.created_at > now() - interval '2 days' then
           coalesce((select array_agg(distinct lower(btrim(c.contact_email::text)) order by lower(btrim(c.contact_email::text)))
                     from public.partner_portal_access pa
                     join public.partner_contacts c on c.id = pa.contact_id
                     where pa.partner_id = r.partner_id and pa.organization_id = r.organization_id
                       and pa.auth_user_id is not null
                       and (pa.site_ids is null or r.location_id = any(pa.site_ids))
                       and nullif(btrim(c.contact_email::text), '') is not null), '{}')
         else '{}' end,
         null::smallint, null::text
  from media_rows r
  join media_groups g on g.organization_id = r.organization_id and g.partner_id is not distinct from r.partner_id
  join public.organizations o on o.id = r.organization_id
  left join public.partners p on p.id = r.partner_id

  union all

  select 'document', d.organization_id, o.name, d.uploaded_by_partner_id, p.partner_name, d.doc_type,
         d.id, d.title, null::text,
         null::text[], null::boolean, null::boolean, null::text, d.created_at,
         case when not coalesce(p.inactive, false) and d.created_at > now() - interval '2 days' then
           coalesce((select array_agg(distinct lower(btrim(m.email)) order by lower(btrim(m.email)))
                     from public.org_members m
                     where m.organization_id = d.organization_id and m.role in ('owner', 'admin')
                       and m.accepted_at is not null and nullif(btrim(m.email), '') is not null), '{}')
         else '{}' end,
         null::smallint,
         (select lower(btrim(c.contact_email::text))
          from public.partner_portal_access pa
          join public.partner_contacts c on c.id = pa.contact_id
          where pa.auth_user_id = d.created_by and pa.partner_id = d.uploaded_by_partner_id
            and pa.organization_id = d.organization_id
            and nullif(btrim(c.contact_email::text), '') is not null
          order by pa.created_at limit 1)
  from public.provider_documents d
  join document_groups g on g.organization_id = d.organization_id and g.partner_id = d.uploaded_by_partner_id
  join public.partners p on p.id = d.uploaded_by_partner_id
  join public.organizations o on o.id = d.organization_id
  where d.uploaded_by_partner_id is not null and d.provider_notified_at is null;
$function$;
