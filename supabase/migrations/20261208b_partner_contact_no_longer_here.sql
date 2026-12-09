-- 20261208b: a partner contact can be marked "No longer here".
--
-- Before this, the only way to stop a person who left a partner from getting
-- rosters and partner emails was to delete them, which also lost who they were.
-- Now a contact carries inactive_at (null = still there). Marking it:
--   * turns off their portal login (the grant is deleted by the same trigger
--     that already revokes it when a contact's email or partner changes), and
--     with it every email that goes through a login: the Monday digest, class
--     wrap-ups, photo and signature notices, and sign-in links;
--   * keeps them off the automatic roster and manual roster sends (edge
--     functions filter inactive_at), and off partner messages (below).
-- Marking them back ("They're back") does NOT restore the login: the provider
-- gives a login again on purpose.
--
-- Additive: one nullable column, two functions restated. partner_contacts has
-- table-level grants, so the new column needs no grant of its own.

begin;

alter table public.partner_contacts
  add column if not exists inactive_at timestamptz;

comment on column public.partner_contacts.inactive_at is
  'When the provider marked this person "No longer here" (null = current). Excluded from every automatic email; their portal login is removed.';

create or replace function public.revoke_partner_portal_on_contact_change()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if lower(coalesce(btrim(new.contact_email), '')) is distinct from lower(coalesce(btrim(old.contact_email), ''))
     or new.partner_id is distinct from old.partner_id
     or new.organization_id is distinct from old.organization_id
     or (new.inactive_at is not null and old.inactive_at is null) then
    delete from public.partner_portal_access where contact_id = new.id;
  end if;
  return null;
end;
$function$;

revoke all on function public.revoke_partner_portal_on_contact_change() from public, anon, authenticated;

drop trigger if exists partner_contacts_revoke_portal on public.partner_contacts;
create trigger partner_contacts_revoke_portal
  after update of contact_email, partner_id, organization_id, inactive_at on public.partner_contacts
  for each row execute function public.revoke_partner_portal_on_contact_change();

create or replace function public.guard_partner_portal_access()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_org uuid;
  v_partner uuid;
  v_email text;
  v_gone boolean;
begin
  select c.organization_id, c.partner_id, nullif(btrim(c.contact_email), ''), c.inactive_at is not null
    into v_org, v_partner, v_email, v_gone
  from public.partner_contacts c where c.id = new.contact_id;
  if v_org is null or v_partner is null then
    raise exception 'partner_portal_access: contact not found or not linked to a partner'
      using errcode = '23503';
  end if;
  if v_email is null then
    raise exception 'partner_portal_access: that contact has no email address'
      using errcode = '23514';
  end if;
  if v_gone then
    raise exception 'That person is marked No longer here. Mark them back first.'
      using errcode = '23514';
  end if;
  new.organization_id := v_org;
  new.partner_id := v_partner;
  new.granted_by := auth.uid();
  new.auth_user_id := null;
  new.site_ids := private.partner_sites_checked(v_partner, new.site_ids);
  return new;
end;
$function$;

revoke all on function public.guard_partner_portal_access() from public, anon, authenticated;

-- Restated from 20261130a with one change: a contact marked No longer here is
-- never a recipient, even if a stale screen still offers them.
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
      and c.inactive_at is null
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

-- Restated from 20261105a with one change: an inviter who was marked No
-- longer here at this partner is plainly back (they just sent the invite), so
-- accepting marks them back instead of failing on the login guard above.
create or replace function public.accept_partner_invitation(p_token text, p_org uuid, p_consent boolean)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v public.partner_invitations;
  v_partner uuid;
  v_contact uuid;
  v_type text;
begin
  if not public.partner_invites_enabled() then
    raise exception 'Invitations are not open yet' using errcode = 'PI001';
  end if;
  if p_consent is not true then
    raise exception 'Tick the box to share your record' using errcode = 'PI002';
  end if;
  if p_org is null or not public.can_admin_org(p_org) then
    raise exception 'Only an owner or admin of the business can accept' using errcode = 'PI003';
  end if;
  select * into v from public.partner_invitations i
  where encode(extensions.digest(p_token, 'sha256'), 'hex') = any(i.token_hashes)
  for update;
  if v.id is null or v.state not in ('sent', 'opened') then
    raise exception 'This invitation is no longer open' using errcode = 'PI004';
  end if;
  if v.expires_at is not null and v.expires_at < now() then
    update public.partner_invitations set state = 'expired' where id = v.id;
    raise exception 'This invitation has expired' using errcode = 'PI005';
  end if;
  if p_org = v.from_organization_id then
    raise exception 'This invitation is from your own partner' using errcode = 'PI006';
  end if;

  select p.partner_type into v_type from public.partners p where p.id = v.partner_id;
  -- One partner row per name per provider (partners UNIQUE): reuse it.
  select p.id into v_partner from public.partners p where p.organization_id = p_org and p.partner_name = v.host_name;
  if v_partner is null then
    insert into public.partners (organization_id, partner_name, partner_type, source)
    values (p_org, v.host_name, v_type, 'partner_invitation')
    returning id into v_partner;
  end if;

  select c.id into v_contact from public.partner_contacts c
  where c.partner_id = v_partner and lower(btrim(c.contact_email::text)) = lower(btrim(v.inviter_email))
  order by (c.inactive_at is not null), c.created_at
  limit 1;
  if v_contact is null then
    insert into public.partner_contacts (organization_id, partner_id, contact_name, contact_email, contact_role, source)
    values (p_org, v_partner, v.inviter_name, v.inviter_email, 'operational', 'partner_invitation')
    returning id into v_contact;
  else
    update public.partner_contacts set inactive_at = null
    where id = v_contact and inactive_at is not null;
  end if;
  insert into public.partner_portal_access (organization_id, partner_id, contact_id, role)
  values (p_org, v_partner, v_contact, 'host_admin')
  on conflict (contact_id) do nothing;

  -- The inviting row's list and wording, as a starting point the provider owns.
  insert into public.partner_requirements (partner_id, organization_id, requirement_key, required, updated_at, updated_by)
  select v_partner, p_org, r.requirement_key, r.required, now(), auth.uid()
  from public.partner_requirements r where r.partner_id = v.partner_id
  on conflict (partner_id, requirement_key) do nothing;
  insert into public.partner_requirement_details (partner_id, organization_id, requirement_key, detail, source, updated_at, updated_by)
  select v_partner, p_org, x.requirement_key, x.detail, x.source, now(), auth.uid()
  from public.partner_requirement_details x where x.partner_id = v.partner_id
  on conflict (partner_id, requirement_key) do nothing;

  update public.partner_invitations
     set state = 'accepted', accepted_at = now(), accepted_organization_id = p_org, accepted_partner_id = v_partner
   where id = v.id;

  insert into public.audit_events (organization_id, partner_id, actor_user_id, actor_role, action, subject_type, subject_id, after)
  values (p_org, v_partner, auth.uid(), 'provider_admin', 'invitation_accepted', 'partner_invitation', v.id,
          jsonb_build_object('host_name', v.host_name, 'from_partner_id', v.partner_id));
  return v_partner;
end;
$$;

revoke all on function public.accept_partner_invitation(text, uuid, boolean) from public, anon;
grant execute on function public.accept_partner_invitation(text, uuid, boolean) to authenticated, service_role;

commit;
