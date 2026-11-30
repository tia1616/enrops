-- 20261130a: two asks from Stacey Allington (City of Vancouver), 2026-11-30:
--   "How do you send a general message to the partner from enrops?"
--   "Images vs posts/fliers for marketing would be helpful since our marketing
--    coordinator will combine all the camps into one post."
--
-- 1) IMAGES ONLY. A third thing a partner can ask for, beside a flyer and a
--    social graphic: a plain image per class with no words on it, for a
--    partner who builds its own posts. Same per-class upload, same board, same
--    emails; only the key 'image' is new. Never "accessible (ADA)" (that is a
--    flyer rule; the existing check already says so).
--
-- 2) WHAT, BY WHEN, WHY. An ask gets a lead time, `lead_weeks` ("needed N
--    weeks before each class starts", 1-12, null = no deadline), beside its
--    note, and the note can be longer (300 -> 600). Not a calendar date
--    (Jessica 2026-11-30): the ask is one standing rule for every class at the
--    partner's sites, this term and every later one, so each class gets its
--    own due date, its start date minus the lead time, worked out on the page.
--    Saving an ask already emails the provider's owners and admins
--    (partner-marketing-notify-cron); the lead time now goes in that email, a
--    changed lead time re-sends it, and a reply to that email reaches the
--    person at the partner who asked (asker_email), not the enrops inbox.
--
-- 3) MESSAGES. Either side can write the other a plain message from enrops
--    (the "Send Message" on a vendor profile that vendor portals use): a
--    partner login to the provider's owners and admins; a provider admin to
--    chosen contacts at the partner. Delivered as email, with reply-to set to
--    the person who wrote it, so the conversation carries on in ordinary
--    email. No inbox to check. create_partner_message decides who may send
--    and who receives (never the browser); the partner-message edge function
--    sends and marks the row.
--
-- Additive. Every change below was checked identical on staging and prod
-- before writing (2026-11-30): set_class_media, set_partner_marketing_ask,
-- partner_marketing_notices_due, rearm_marketing_ask_notice, both checks.

begin;

-- ---------------------------------------------------------------- 1 + 2: asks
alter table public.partner_marketing_asks drop constraint partner_marketing_asks_item_check;
alter table public.partner_marketing_asks add constraint partner_marketing_asks_item_check
  check (item_key in ('flyer', 'social_graphic', 'image'));
alter table public.class_media drop constraint class_media_item_check;
alter table public.class_media add constraint class_media_item_check
  check (item_key in ('flyer', 'social_graphic', 'image'));

alter table public.partner_marketing_asks add column if not exists lead_weeks smallint
  constraint partner_marketing_asks_lead_weeks_check check (lead_weeks between 1 and 12);
alter table public.partner_marketing_asks drop constraint partner_marketing_asks_note_check;
alter table public.partner_marketing_asks add constraint partner_marketing_asks_note_check
  check (note is null or char_length(note) <= 600);

-- A changed lead time is a changed ask: re-arm the provider email.
create or replace function private.rearm_marketing_ask_notice()
returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if tg_op = 'UPDATE'
     and new.wanted is not distinct from old.wanted
     and new.file_types is not distinct from old.file_types
     and new.needs_logo is not distinct from old.needs_logo
     and new.needs_accessible is not distinct from old.needs_accessible
     and new.note is not distinct from old.note
     and new.lead_weeks is not distinct from old.lead_weeks then
    return new;  -- same ask (or only the notice timestamp moved)
  end if;
  new.provider_notified_at := null;
  return new;
end;
$$;
revoke all on function private.rearm_marketing_ask_notice() from public, anon, authenticated;

-- One more argument, defaulted, so a page still on the 7-argument call keeps
-- working (it resolves here, with no lead time). The old signature is dropped
-- so PostgREST never has two candidates to choose between.
drop function if exists public.set_partner_marketing_ask(uuid, text, boolean, text[], boolean, boolean, text);
create function public.set_partner_marketing_ask(
  p_partner_id uuid, p_item_key text, p_wanted boolean, p_file_types text[],
  p_needs_logo boolean, p_needs_accessible boolean, p_note text, p_lead_weeks smallint default null)
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_org uuid;
  v_role text;
  v_before jsonb;
  v_after jsonb;
  v_types text[];
begin
  select p.organization_id into v_org from public.partners p where p.id = p_partner_id;
  v_role := case when v_org is null then null else private.requirements_editor(p_partner_id, v_org) end;
  if v_role is null then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_item_key is null or p_item_key not in ('flyer', 'social_graphic', 'image') then
    raise exception 'unknown item' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct t order by t), '{}') into v_types
  from unnest(coalesce(p_file_types, '{}')) t;
  if cardinality(v_types) = 0 or not (v_types <@ array['pdf', 'jpg', 'png']) then
    raise exception 'pick at least one file type: PDF, JPG or PNG' using errcode = '22023';
  end if;
  if p_lead_weeks is not null and p_lead_weeks not between 1 and 12 then
    raise exception 'pick between 1 and 12 weeks' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('partner_marketing:' || p_partner_id::text || ':' || p_item_key));
  select to_jsonb(m) - 'updated_at' - 'updated_by' - 'provider_notified_at' into v_before
  from public.partner_marketing_asks m where m.partner_id = p_partner_id and m.item_key = p_item_key;

  insert into public.partner_marketing_asks
    (partner_id, organization_id, item_key, wanted, file_types, needs_logo, needs_accessible, note, lead_weeks, updated_by, updated_at)
  values
    (p_partner_id, v_org, p_item_key, coalesce(p_wanted, false), v_types,
     -- A plain image has no words, so no logo either (the form hides the box;
     -- this keeps a crafted call from asking for one).
     p_item_key <> 'image' and coalesce(p_needs_logo, false),
     p_item_key = 'flyer' and coalesce(p_needs_accessible, false),
     nullif(btrim(coalesce(p_note, '')), ''), p_lead_weeks, auth.uid(), now())
  on conflict (partner_id, item_key) do update set
    wanted = excluded.wanted, file_types = excluded.file_types, needs_logo = excluded.needs_logo,
    needs_accessible = excluded.needs_accessible, note = excluded.note, lead_weeks = excluded.lead_weeks,
    updated_by = excluded.updated_by, updated_at = excluded.updated_at
  returning to_jsonb(partner_marketing_asks) - 'updated_at' - 'updated_by' - 'provider_notified_at' into v_after;

  if v_before is distinct from v_after then
    insert into public.audit_events (organization_id, partner_id, actor_user_id, actor_role, action, subject_type, before, after)
    values (v_org, p_partner_id, auth.uid(), v_role, 'partner_marketing_ask_set', 'partner_marketing_ask', v_before, v_after);
  end if;
end;
$$;
revoke all on function public.set_partner_marketing_ask(uuid, text, boolean, text[], boolean, boolean, text, smallint) from public, anon;
grant execute on function public.set_partner_marketing_ask(uuid, text, boolean, text[], boolean, boolean, text, smallint) to authenticated;

-- set_class_media: the live body, with 'image' accepted.
create or replace function public.set_class_media(
  p_kind text, p_class_id uuid, p_item_key text, p_storage_path text, p_filename text)
returns text
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_place record;
  v_types text[];
  v_ext text;
  v_old text;
begin
  select * into v_place from private.class_place(p_kind, p_class_id);
  if v_place.organization_id is null or not public.can_admin_org(v_place.organization_id) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_place.partner_id is null then
    raise exception 'this class is not at a partner''s site' using errcode = '22023';
  end if;
  if p_item_key is null or p_item_key not in ('flyer', 'social_graphic', 'image') then
    raise exception 'unknown item' using errcode = '22023';
  end if;
  -- The partner's ask sets the file types; no ask, any type the bucket takes.
  select a.file_types into v_types from public.partner_marketing_asks a
  where a.partner_id = v_place.partner_id and a.item_key = p_item_key and a.wanted;
  v_types := coalesce(v_types, array['pdf', 'jpg', 'png']);
  if p_storage_path is null or p_storage_path not like v_place.organization_id::text || '/%' then
    raise exception 'the file must be in this provider''s folder' using errcode = '22023';
  end if;
  v_ext := lower(substring(p_storage_path from '\.([A-Za-z0-9]+)$'));
  if v_ext is null or not (v_ext = any(v_types)) then
    raise exception 'file type not accepted' using errcode = '22023';
  end if;

  -- Two uploads to one class at once queue here instead of colliding.
  perform pg_advisory_xact_lock(hashtext('class_media:' || p_kind || ':' || p_class_id::text || ':' || p_item_key));
  select m.storage_path into v_old from public.class_media m
  where m.item_key = p_item_key
    and ((p_kind = 'class' and m.program_id = p_class_id) or (p_kind = 'camp' and m.camp_session_id = p_class_id));
  delete from public.class_media m
  where m.item_key = p_item_key
    and ((p_kind = 'class' and m.program_id = p_class_id) or (p_kind = 'camp' and m.camp_session_id = p_class_id));
  insert into public.class_media (organization_id, program_id, camp_session_id, item_key, storage_path, original_filename)
  values (v_place.organization_id,
    case when p_kind = 'class' then p_class_id end,
    case when p_kind = 'camp' then p_class_id end,
    p_item_key, p_storage_path, nullif(btrim(coalesce(p_filename, '')), ''));
  return v_old;
end;
$$;

-- notices_due: the 20261125v body plus two ask columns at the end (lead_weeks,
-- asker_email). New columns go LAST so the deployed cron, which reads rows by
-- name, is unaffected until it is redeployed.
drop function if exists public.partner_marketing_notices_due();
create function public.partner_marketing_notices_due()
returns table(
  kind text,
  organization_id uuid,
  provider_name text,
  partner_id uuid,
  partner_name text,
  item_key text,            -- 'flyer' | 'social_graphic' | 'image'
  media_id uuid,
  class_title text,
  site text,
  file_types text[],
  needs_logo boolean,
  needs_accessible boolean,
  note text,
  updated_at timestamptz,
  to_emails text[],
  lead_weeks smallint,      -- ask only: weeks before each class starts
  asker_email text          -- ask only: the partner login who saved it, for reply-to
)
language sql
stable
security definer
set search_path to ''
as $$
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
  left join public.partners p on p.id = r.partner_id;
$$;
revoke all on function public.partner_marketing_notices_due() from public, anon, authenticated;
grant execute on function public.partner_marketing_notices_due() to service_role;

-- ---------------------------------------------------------------- 3: messages
create table if not exists public.partner_messages (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  partner_id uuid not null references public.partners(id) on delete cascade,
  direction text not null,
  sender_user_id uuid not null,
  sender_name text,
  sender_email text not null,
  to_emails text[] not null,
  subject text not null,
  body_html text not null,
  copy_me boolean not null default false,
  status text not null default 'sending',
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  constraint partner_messages_direction_check check (direction in ('to_provider', 'to_partner')),
  constraint partner_messages_status_check check (status in ('sending', 'sent', 'failed')),
  constraint partner_messages_subject_check check (char_length(subject) between 1 and 200),
  constraint partner_messages_body_check check (char_length(body_html) between 1 and 20000),
  constraint partner_messages_to_check check (cardinality(to_emails) between 1 and 25)
);
create index if not exists partner_messages_partner_idx on public.partner_messages (partner_id, created_at desc);
create index if not exists partner_messages_sender_idx on public.partner_messages (sender_user_id, created_at desc);
alter table public.partner_messages enable row level security;

-- Read: the provider's owners and admins (the people who send and receive
-- these; not instructors or staff), or any login of that partner. Both sides
-- see the same list. Writes only through create_partner_message (definer) and
-- the edge function (service role).
drop policy if exists partner_messages_select on public.partner_messages;
create policy partner_messages_select on public.partner_messages
  for select to authenticated using (
    public.can_admin_org(organization_id)
    or exists (select 1 from private.current_partner_access() a
               where a.partner_id = partner_messages.partner_id
                 and a.organization_id = partner_messages.organization_id));
-- Default privileges still hand anon/authenticated more than SELECT here
-- (seen on staging 2026-11-30): take it all back, then grant exactly this.
revoke all on public.partner_messages from anon, authenticated;
grant select on public.partner_messages to authenticated;
grant all on public.partner_messages to service_role;

-- Who may send, from whom, to whom. Returns the row the edge function sends.
create or replace function public.create_partner_message(
  p_partner_id uuid, p_direction text, p_subject text, p_body_html text,
  p_contact_ids uuid[] default null, p_copy_me boolean default false)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_org uuid;
  v_partner_name text;
  v_org_name text;
  v_sender_name text;
  v_sender_email text;
  v_to text[];
  v_subject text := btrim(coalesce(p_subject, ''));
  v_body text := btrim(coalesce(p_body_html, ''));
  v_id uuid;
begin
  if auth.uid() is null then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select p.organization_id, p.partner_name into v_org, v_partner_name
  from public.partners p where p.id = p_partner_id;
  if v_org is null then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select o.name into v_org_name from public.organizations o where o.id = v_org;

  if p_direction = 'to_provider' then
    -- A login of this partner (any role, any sites) writes to the provider.
    -- Through current_partner_access(), the portal's own rule, so a login of an
    -- archived partner is refused here exactly as it is everywhere else.
    if not exists (select 1 from private.current_partner_access() a
                   where a.partner_id = p_partner_id and a.organization_id = v_org) then
      raise exception 'not allowed' using errcode = '42501';
    end if;
    select c.contact_name, lower(btrim(c.contact_email::text)) into v_sender_name, v_sender_email
    from public.partner_portal_access pa
    join public.partner_contacts c on c.id = pa.contact_id
    where pa.auth_user_id = auth.uid() and pa.partner_id = p_partner_id and pa.organization_id = v_org
      and nullif(btrim(c.contact_email::text), '') is not null
    order by pa.created_at limit 1;
    if v_sender_email is null then
      raise exception 'not allowed' using errcode = '42501';
    end if;
    -- The provider's owners and admins: the same people a flyer ask emails.
    select coalesce(array_agg(distinct lower(btrim(m.email)) order by lower(btrim(m.email))), '{}') into v_to
    from public.org_members m
    where m.organization_id = v_org and m.role in ('owner', 'admin')
      and m.accepted_at is not null and nullif(btrim(m.email), '') is not null;
    if cardinality(v_to) = 0 then
      raise exception '% has no one to receive messages yet', coalesce(v_org_name, 'This provider') using errcode = '22023';
    end if;
  elsif p_direction = 'to_partner' then
    if not public.can_admin_org(v_org) then
      raise exception 'not allowed' using errcode = '42501';
    end if;
    if exists (select 1 from public.partners p where p.id = p_partner_id and coalesce(p.inactive, false)) then
      raise exception 'this partner is archived' using errcode = '22023';
    end if;
    select m.name, lower(btrim(m.email)) into v_sender_name, v_sender_email
    from public.org_members m
    where m.organization_id = v_org and m.auth_user_id = auth.uid() and nullif(btrim(m.email), '') is not null
    limit 1;
    if v_sender_email is null then
      raise exception 'your account has no email on file' using errcode = '22023';
    end if;
    -- Only this partner's contacts, chosen by id; the browser never names an address.
    select coalesce(array_agg(distinct lower(btrim(c.contact_email::text)) order by lower(btrim(c.contact_email::text))), '{}') into v_to
    from public.partner_contacts c
    where c.id = any(coalesce(p_contact_ids, '{}')) and c.partner_id = p_partner_id and c.organization_id = v_org
      and nullif(btrim(c.contact_email::text), '') is not null;
    if cardinality(v_to) = 0 then
      raise exception 'pick at least one person with an email' using errcode = '22023';
    end if;
    if cardinality(v_to) > 25 then
      raise exception 'pick 25 people or fewer' using errcode = '22023';
    end if;
  else
    raise exception 'unknown direction' using errcode = '22023';
  end if;

  if v_subject = '' or char_length(v_subject) > 200 then
    raise exception 'add a subject (200 characters or fewer)' using errcode = '22023';
  end if;
  if v_body = '' or char_length(v_body) > 20000 then
    raise exception 'write a message' using errcode = '22023';
  end if;

  -- A person sends at most 20 messages a day: plenty for real use, and a cap
  -- on what a compromised partner login could send from enrops.
  perform pg_advisory_xact_lock(hashtext('partner_message:' || auth.uid()::text));
  if (select count(*) from public.partner_messages pm
      where pm.sender_user_id = auth.uid() and pm.created_at > now() - interval '1 day') >= 20 then
    raise exception 'that is 20 messages today; try again tomorrow or reply by email' using errcode = '22023';
  end if;

  insert into public.partner_messages
    (organization_id, partner_id, direction, sender_user_id, sender_name, sender_email, to_emails, subject, body_html, copy_me)
  values
    (v_org, p_partner_id, p_direction, auth.uid(), nullif(btrim(coalesce(v_sender_name, '')), ''), v_sender_email,
     v_to, v_subject, v_body, coalesce(p_copy_me, false))
  returning id into v_id;

  return jsonb_build_object('id', v_id, 'organization_id', v_org, 'org_name', v_org_name,
    'partner_name', v_partner_name, 'direction', p_direction, 'sender_name', v_sender_name,
    'sender_email', v_sender_email, 'to_emails', to_jsonb(v_to), 'subject', v_subject,
    'body_html', v_body, 'copy_me', coalesce(p_copy_me, false));
end;
$$;
revoke all on function public.create_partner_message(uuid, text, text, text, uuid[], boolean) from public, anon;
grant execute on function public.create_partner_message(uuid, text, text, text, uuid[], boolean) to authenticated;

commit;
