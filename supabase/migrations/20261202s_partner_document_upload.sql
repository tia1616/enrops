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
