-- 20261203a: a partner sends a document for the provider to sign (partner
-- portal build list step 6, e-sign).
--
-- Jessica's decisions (2026-12-02):
--   * Direction: the PARK sends, the provider (J2S) signs.
--   * ONE signer: an owner or admin of the provider. The partner uploading it
--     for signature is its side; there is no countersign.
--   * The signed copy is the original PDF with a SIGNATURE PAGE added (who,
--     when, from where, what they agreed to). It becomes the document's
--     current file; the original stays under Earlier versions (20261104a).
--   * Built ahead of demand ("Not yet, build it anyway").
--
-- EXTENDS the partner upload (20261202s): the same provider_documents row,
-- file, history, view and readers. New facts:
--   provider_documents.signature_requested_at / _by - the partner asked for a
--     signature (only on a PDF it uploaded; only its definer RPCs set them).
--   provider_document_signatures - one row per signing: the typed name, the
--     statement agreed to, IP, browser, and a SHA-256 of the file before and
--     after. Written only by the sign-provider-document edge function through
--     record_document_signature (service_role).
-- A document is SIGNED when a signature exists for its CURRENT file, so a new
-- version uploaded later is unsigned again (derived, never a stale flag).
--
-- The partner is emailed when it is signed: a fourth kind, 'signed', in
-- partner_marketing_notices_due (partner-marketing-notify-cron), to the
-- partner login who asked. The provider's 'document' email says when a
-- document needs signing (note = 'sign').
--
-- PROD ORDER: this migration, then the edge functions
-- (sign-provider-document, partner-marketing-notify-cron), then the frontend.
-- The old frontend keeps working against it: both partner RPCs keep their
-- named arguments, the new one has a default.

-- 1. The request ------------------------------------------------------------
alter table public.provider_documents
  add column if not exists signature_requested_at timestamptz,
  add column if not exists signature_requested_by uuid;

comment on column public.provider_documents.signature_requested_at is
  'The partner that uploaded this PDF asked the provider to sign it (20261203a). Set only by partner_add_document / partner_update_document. Signed = a provider_document_signatures row for the current storage_path.';
comment on column public.provider_documents.signature_requested_by is
  'The partner login that asked for the signature; emailed when it is signed.';

alter table public.provider_documents drop constraint if exists provider_documents_signature_request;
alter table public.provider_documents add constraint provider_documents_signature_request check (
  signature_requested_at is null
  or (uploaded_by_partner_id is not null and lower(storage_path) like '%.pdf')
);

-- Only the partner RPCs and the signing record set the request (they set
-- enrops.document_signature_write for their own transaction). A provider's own
-- new file ends an open request: it supplied the file itself.
create or replace function private.guard_document_signature_request()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(current_setting('enrops.document_signature_write', true), '') <> 'on' then
    if tg_op = 'INSERT' then
      new.signature_requested_at := null;
      new.signature_requested_by := null;
    else
      new.signature_requested_at := old.signature_requested_at;
      new.signature_requested_by := old.signature_requested_by;
      if new.storage_path is distinct from old.storage_path then
        new.signature_requested_at := null;
        new.signature_requested_by := null;
      end if;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.guard_document_signature_request() from public, anon, authenticated;

drop trigger if exists provider_documents_signature_request_guard on public.provider_documents;
create trigger provider_documents_signature_request_guard
  before insert or update on public.provider_documents
  for each row execute function private.guard_document_signature_request();

-- 2. The signatures ---------------------------------------------------------
create table if not exists public.provider_document_signatures (
  id                     uuid primary key default gen_random_uuid(),
  document_id            uuid not null references public.provider_documents(id) on delete cascade,
  organization_id        uuid not null,
  partner_id             uuid not null references public.partners(id) on delete restrict,
  requested_by           uuid,
  signer_user_id         uuid not null,
  signer_name            text not null check (length(btrim(signer_name)) between 2 and 200),
  signer_email           text,
  statement              text not null,
  ip                     text,
  user_agent             text,
  original_storage_path  text not null,
  original_sha256        text not null,
  signed_storage_path    text not null unique,
  signed_sha256          text not null,
  signed_at              timestamptz not null default now(),
  partner_notified_at    timestamptz
);
create index if not exists provider_document_signatures_doc on public.provider_document_signatures (document_id, signed_at desc);
create index if not exists provider_document_signatures_notice_due
  on public.provider_document_signatures (organization_id, partner_id) where partner_notified_at is null;

comment on table public.provider_document_signatures is
  'One row per signing of a partner-sent document (20261203a). Written only by record_document_signature (sign-provider-document edge function); readable by whoever can read the document.';
comment on column public.provider_document_signatures.partner_notified_at is
  'When the partner was emailed that it was signed (partner-marketing-notify-cron, kind signed). NULL = not yet.';

alter table public.provider_document_signatures enable row level security;
revoke all on public.provider_document_signatures from public, anon, authenticated;
grant select on public.provider_document_signatures to authenticated;
grant all on public.provider_document_signatures to service_role;

drop policy if exists provider_document_signatures_select on public.provider_document_signatures;
create policy provider_document_signatures_select on public.provider_document_signatures
  for select to authenticated
  using (exists (select 1 from public.provider_documents d where d.id = provider_document_signatures.document_id));

-- 3. The view (append; security_invoker restated, 20261026b) ----------------
create or replace view public.provider_documents_with_status
with (security_invoker = on) as
select d.id, d.organization_id, d.partner_id, d.doc_type, d.title, d.received_on, d.effective_on,
       d.expires_on, d.storage_path, d.original_filename, d.created_by, d.created_at, d.updated_at,
       private.document_expiry_status(d.expires_on, d.organization_id) as expiry_status,
       d.uploaded_by_partner_id,
       d.signature_requested_at,
       s.signed_at,
       s.signer_name as signed_by_name
from public.provider_documents d
left join lateral (
  select x.signed_at, x.signer_name
  from public.provider_document_signatures x
  where x.document_id = d.id and x.signed_storage_path = d.storage_path
  order by x.signed_at desc
  limit 1
) s on true;

-- 4. The partner asks (the 20261202s RPCs, with one more argument) ----------
drop function if exists public.partner_add_document(uuid, text, text, date, text, text);
create or replace function public.partner_add_document(
  p_partner_id uuid,
  p_doc_type text,
  p_title text,
  p_expires_on date,
  p_storage_path text,
  p_filename text,
  p_needs_signature boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := (select p.organization_id from public.partners p where p.id = p_partner_id);
  v_sign boolean := coalesce(p_needs_signature, false);
  v_id uuid;
begin
  if v_org is null or private.requirements_editor(p_partner_id, v_org) is null then
    raise exception 'Only an admin who sees every site can add documents' using errcode = '42501';
  end if;
  if p_doc_type is null or p_doc_type not in ('agreement', 'other') then
    raise exception 'Choose agreement or other' using errcode = '22023';
  end if;
  if not private.own_document_upload(p_storage_path)
     or exists (select 1 from public.provider_document_versions v where v.storage_path = p_storage_path) then
    raise exception 'Upload the file first' using errcode = '22023';
  end if;
  if v_sign and lower(p_storage_path) not like '%.pdf' then
    raise exception 'Only a PDF can be signed in enrops' using errcode = '22023';
  end if;

  perform set_config('enrops.document_signature_write', 'on', true);
  insert into public.provider_documents (
    organization_id, partner_id, uploaded_by_partner_id, doc_type, title, expires_on,
    storage_path, original_filename, signature_requested_at, signature_requested_by
  ) values (
    v_org, p_partner_id, p_partner_id, p_doc_type, btrim(coalesce(p_title, '')), p_expires_on,
    p_storage_path, nullif(btrim(coalesce(p_filename, '')), ''),
    case when v_sign then now() end, case when v_sign then auth.uid() end
  )
  returning id into v_id;
  perform set_config('enrops.document_signature_write', '', true);

  insert into public.audit_events (organization_id, partner_id, actor_user_id, actor_role, action, subject_type, subject_id, after)
  values (v_org, p_partner_id, auth.uid(), 'host_admin', 'partner_document_added', 'provider_document', v_id,
          jsonb_build_object('partner_id', p_partner_id, 'doc_type', p_doc_type, 'title', btrim(coalesce(p_title, '')),
                             'expires_on', p_expires_on, 'needs_signature', v_sign));
  return v_id;
end;
$$;
revoke all on function public.partner_add_document(uuid, text, text, date, text, text, boolean) from public, anon;
grant execute on function public.partner_add_document(uuid, text, text, date, text, text, boolean) to authenticated, service_role;

-- p_needs_signature NULL = leave the request as it is (an older page).
-- A new file with the request on asks again: the new file is unsigned. A fresh
-- request (a new file, or asked for the first time) emails the provider again
-- (provider_notified_at back to NULL; the notice is timed by the request).
-- A new file is a fresh upload only: never a file already in some document's
-- history, which removing that document would delete from under this one.
drop function if exists public.partner_update_document(uuid, text, date, text, text);
create or replace function public.partner_update_document(
  p_id uuid,
  p_title text,
  p_expires_on date,
  p_storage_path text,
  p_filename text,
  p_needs_signature boolean default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.provider_documents;
  v_new_file boolean;
  v_sign boolean;
  v_path text;
begin
  select * into v_row from public.provider_documents d where d.id = p_id;
  if v_row.id is null or v_row.uploaded_by_partner_id is null
     or private.requirements_editor(v_row.uploaded_by_partner_id, v_row.organization_id) is null then
    raise exception 'Only an admin at the partner that added it can change it' using errcode = '42501';
  end if;
  v_new_file := p_storage_path is not null and p_storage_path is distinct from v_row.storage_path;
  if v_new_file and (not private.own_document_upload(p_storage_path)
       or exists (select 1 from public.provider_document_versions v where v.storage_path = p_storage_path)) then
    raise exception 'Upload the file first' using errcode = '22023';
  end if;
  v_sign := coalesce(p_needs_signature, v_row.signature_requested_at is not null);
  v_path := case when v_new_file then p_storage_path else v_row.storage_path end;
  if v_sign and lower(v_path) not like '%.pdf' then
    raise exception 'Only a PDF can be signed in enrops' using errcode = '22023';
  end if;

  perform set_config('enrops.document_signature_write', 'on', true);
  update public.provider_documents d set
    title = btrim(coalesce(p_title, '')),
    expires_on = p_expires_on,
    storage_path = v_path,
    original_filename = case when v_new_file then nullif(btrim(coalesce(p_filename, '')), '') else d.original_filename end,
    signature_requested_at = case
      when not v_sign then null
      when v_new_file or d.signature_requested_at is null then now()
      else d.signature_requested_at end,
    signature_requested_by = case
      when not v_sign then null
      when v_new_file or d.signature_requested_at is null then auth.uid()
      else d.signature_requested_by end,
    provider_notified_at = case
      when v_sign and (v_new_file or d.signature_requested_at is null) then null
      else d.provider_notified_at end
  where d.id = p_id;
  perform set_config('enrops.document_signature_write', '', true);

  insert into public.audit_events (organization_id, partner_id, actor_user_id, actor_role, action, subject_type, subject_id, before, after)
  values (v_row.organization_id, v_row.uploaded_by_partner_id, auth.uid(), 'host_admin', 'partner_document_updated', 'provider_document', p_id,
          jsonb_build_object('title', v_row.title, 'expires_on', v_row.expires_on, 'needs_signature', v_row.signature_requested_at is not null),
          jsonb_build_object('title', btrim(coalesce(p_title, '')), 'expires_on', p_expires_on, 'new_file', v_new_file, 'needs_signature', v_sign));
  return true;
end;
$$;
revoke all on function public.partner_update_document(uuid, text, date, text, text, boolean) from public, anon;
grant execute on function public.partner_update_document(uuid, text, date, text, text, boolean) to authenticated, service_role;

-- 5. The signing record (service_role only: sign-provider-document) ---------
-- One transaction: re-checks everything under a row lock, records the
-- signature, points the document at the signed copy (the original goes to its
-- history through archive_replaced_document_file) and audits it. The request
-- stays on the row: the signature for the current file is what says "signed".
-- (Staging first had a 12-argument draft without p_signature_id.)
drop function if exists public.record_document_signature(uuid, text, text, text, uuid, text, text, text, text, text, text, text);
create or replace function public.record_document_signature(
  p_id uuid,
  p_expected_path text,
  p_signed_path text,
  p_signed_filename text,
  p_signer uuid,
  p_signer_name text,
  p_signer_email text,
  p_statement text,
  p_ip text,
  p_user_agent text,
  p_original_sha256 text,
  p_signed_sha256 text,
  p_signature_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.provider_documents;
  v_id uuid;
begin
  select * into v_row from public.provider_documents d where d.id = p_id for update;
  if v_row.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not exists (
    select 1 from public.org_members m
    where m.organization_id = v_row.organization_id and m.auth_user_id = p_signer
      and m.role in ('owner', 'admin') and m.accepted_at is not null
  ) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if v_row.signature_requested_at is null or v_row.uploaded_by_partner_id is null then
    raise exception 'not_requested' using errcode = '22023';
  end if;
  if v_row.storage_path is distinct from p_expected_path then
    raise exception 'changed' using errcode = '40001';
  end if;
  if exists (select 1 from public.provider_document_signatures s
             where s.document_id = p_id and s.signed_storage_path = v_row.storage_path) then
    raise exception 'already_signed' using errcode = '23505';
  end if;

  insert into public.provider_document_signatures (
    id, document_id, organization_id, partner_id, requested_by, signer_user_id, signer_name, signer_email,
    statement, ip, user_agent, original_storage_path, original_sha256, signed_storage_path, signed_sha256
  ) values (
    p_signature_id, p_id, v_row.organization_id, v_row.uploaded_by_partner_id, v_row.signature_requested_by, p_signer,
    btrim(p_signer_name), nullif(btrim(coalesce(p_signer_email, '')), ''),
    p_statement, p_ip, p_user_agent, v_row.storage_path, p_original_sha256, p_signed_path, p_signed_sha256
  )
  returning id into v_id;

  perform set_config('enrops.document_signature_write', 'on', true);
  update public.provider_documents d set
    storage_path = p_signed_path,
    original_filename = nullif(btrim(coalesce(p_signed_filename, '')), '')
  where d.id = p_id;
  perform set_config('enrops.document_signature_write', '', true);

  insert into public.audit_events (organization_id, partner_id, actor_user_id, actor_role, action, subject_type, subject_id, after)
  values (v_row.organization_id, v_row.uploaded_by_partner_id, p_signer, 'admin', 'provider_document_signed', 'provider_document', p_id,
          jsonb_build_object('signature_id', v_id, 'signer_name', btrim(p_signer_name), 'title', v_row.title,
                             'original_sha256', p_original_sha256, 'signed_sha256', p_signed_sha256));
  return v_id;
end;
$$;
revoke all on function public.record_document_signature(uuid, text, text, text, uuid, text, text, text, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.record_document_signature(uuid, text, text, text, uuid, text, text, text, text, text, text, text, uuid) to service_role;

-- 6. The emails (EXTENDS 20261202s section 6) -------------------------------
-- 'document' rows: note = 'sign' when the partner asked for a signature and
-- the current file isn't signed yet (signed inside the quiet window: no "sign
-- it" email). Timed by the request when there is one, so a new version sent
-- for signature, or a later ask, is announced like a new document.
-- 'signed' rows (new): to the partner login who asked, or, when that login is
-- gone, every login at the partner that sees every site. media_id = the
-- signature id (the claim key), class_title = the document title,
-- note = the signer's name, updated_at = when it was signed. No quiet window:
-- a signature is final. Same columns and order (create or replace keeps grants).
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
    having max(coalesce(d.signature_requested_at, d.created_at)) < now() - interval '10 minutes'
        or min(coalesce(d.signature_requested_at, d.created_at)) < now() - interval '60 minutes'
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
         null::text[], null::boolean, null::boolean,
         case when d.signature_requested_at is not null
                   and not exists (select 1 from public.provider_document_signatures x
                                   where x.document_id = d.id and x.signed_storage_path = d.storage_path)
              then 'sign' end,
         coalesce(d.signature_requested_at, d.created_at),
         case when not coalesce(p.inactive, false)
                   and coalesce(d.signature_requested_at, d.created_at) > now() - interval '2 days' then
           coalesce((select array_agg(distinct lower(btrim(m.email)) order by lower(btrim(m.email)))
                     from public.org_members m
                     where m.organization_id = d.organization_id and m.role in ('owner', 'admin')
                       and m.accepted_at is not null and nullif(btrim(m.email), '') is not null), '{}')
         else '{}' end,
         null::smallint,
         (select lower(btrim(c.contact_email::text))
          from public.partner_portal_access pa
          join public.partner_contacts c on c.id = pa.contact_id
          where pa.auth_user_id = coalesce(d.signature_requested_by, d.created_by) and pa.partner_id = d.uploaded_by_partner_id
            and pa.organization_id = d.organization_id
            and nullif(btrim(c.contact_email::text), '') is not null
          order by pa.created_at limit 1)
  from public.provider_documents d
  join document_groups g on g.organization_id = d.organization_id and g.partner_id = d.uploaded_by_partner_id
  join public.partners p on p.id = d.uploaded_by_partner_id
  join public.organizations o on o.id = d.organization_id
  where d.uploaded_by_partner_id is not null and d.provider_notified_at is null

  union all

  select 'signed', s.organization_id, o.name, s.partner_id, p.partner_name, d.doc_type,
         s.id, d.title, null::text,
         null::text[], null::boolean, null::boolean, s.signer_name, s.signed_at,
         case when not coalesce(p.inactive, false) and s.signed_at > now() - interval '2 days' then
           coalesce(
             (select array_agg(distinct lower(btrim(c.contact_email::text)))
              from public.partner_portal_access pa
              join public.partner_contacts c on c.id = pa.contact_id
              where pa.auth_user_id = s.requested_by and pa.partner_id = s.partner_id
                and pa.organization_id = s.organization_id
                and nullif(btrim(c.contact_email::text), '') is not null),
             (select array_agg(distinct lower(btrim(c.contact_email::text)) order by lower(btrim(c.contact_email::text)))
              from public.partner_portal_access pa
              join public.partner_contacts c on c.id = pa.contact_id
              where pa.partner_id = s.partner_id and pa.organization_id = s.organization_id
                and pa.auth_user_id is not null and pa.site_ids is null
                and nullif(btrim(c.contact_email::text), '') is not null),
             '{}')
         else '{}' end,
         null::smallint, null::text
  from public.provider_document_signatures s
  join public.provider_documents d on d.id = s.document_id
  join public.partners p on p.id = s.partner_id
  join public.organizations o on o.id = s.organization_id
  where s.partner_notified_at is null;
$function$;
