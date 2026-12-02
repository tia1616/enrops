-- 20261202r: a partner enters a check it ran itself ("Host-run"), partner
-- portal build list step 5 (Jessica 2026-12-02, "start partner uploads").
--
-- Happy Valley runs its own background checks on outside instructors (Choice
-- Screening). Spec v3 (Arielle, Oct 19) names the case: "Fingerprinting
-- completed at the host | Host | 'Host-run: completed {date}, entered by
-- {host}' | Host-run (grey)". Until now a partner could only look; this is the
-- first thing a partner writes onto a provider's instructor record.
--
-- EXTENDS instructor_clearances (20261103a), the table a provider already uses
-- for checks from another source, so the record, the grid and the provider's
-- instructor page read one list. A host-run row is clearance_body 'host_run'
-- with partner_id = the partner that ran it.
--
-- STATUS ONLY, never a report (the table's rule since 20261103a; a screening
-- report carries address and SSN digits). No file.
--
-- WHO SEES IT. The provider's own team (existing member policy: it is their
-- instructor). Partners read through partner_portal_clearances, which now
-- returns a host-run row ONLY to the partner that entered it: Happy Valley's
-- own check is not Vancouver's business, and it is not a check the provider
-- holds.
--
-- WHO WRITES IT. add_host_check: a host_admin login of that partner (viewers
-- only look, as everywhere else), for an instructor that login's portal
-- already shows as SHARED (partner_portal_instructors applies the instructor's
-- consent and the login's sites). remove_host_check: a host_admin of the same
-- partner. The provider cannot remove a partner's entry
-- (remove_instructor_clearance now refuses host-run rows). Every write appends
-- to audit_events. Grants explicit (Supabase 2026-10-30 change).
--
-- PROD ORDER: this migration BEFORE the frontend (the grid reads host_name and
-- partner_id from partner_portal_clearances, and the partner page calls
-- partner_can_add_checks).

-- 1. Columns and constraints ------------------------------------------------
alter table public.instructor_clearances
  add column if not exists partner_id uuid references public.partners(id) on delete cascade;

alter table public.instructor_clearances drop constraint if exists instructor_clearances_body_check;
alter table public.instructor_clearances add constraint instructor_clearances_body_check check (clearance_body in (
  'district_fingerprint', 'oregon_cbr', 'wa_dcyf', 'screening_company', 'other', 'host_run'
));

-- A host-run row names its partner and is a background check or fingerprinting
-- (training a partner assigns comes with custom requirement items, step 4b).
alter table public.instructor_clearances drop constraint if exists instructor_clearances_host_run_check;
alter table public.instructor_clearances add constraint instructor_clearances_host_run_check check (
  (clearance_body = 'host_run' and partner_id is not null
     and check_type in ('background_check', 'fingerprint_clearance'))
  or (clearance_body <> 'host_run' and partner_id is null)
);

create index if not exists instructor_clearances_partner on public.instructor_clearances (partner_id)
  where partner_id is not null;

comment on column public.instructor_clearances.partner_id is
  'Host-run rows only: the partner that ran the check and entered it (add_host_check). Shown to that partner and to the provider, never to another partner.';

-- 2. The host_admin gate, ONE place -----------------------------------------
-- Same rule as record_partner_decision: a host_admin grant of this login at
-- this partner, partner not archived. Returns the provider org, or null.
create or replace function private.host_admin_org(p_partner_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select a.organization_id
  from public.partner_portal_access a
  join public.partners p on p.id = a.partner_id
  where a.partner_id = p_partner_id
    and a.auth_user_id = auth.uid()
    and auth.uid() is not null
    and a.role = 'host_admin'
    and coalesce(p.inactive, false) = false
  limit 1;
$$;
-- Called only from the SECURITY DEFINER functions below (they run as the
-- owner), so no client role needs it.
revoke all on function private.host_admin_org(uuid) from public, anon, authenticated;
grant execute on function private.host_admin_org(uuid) to service_role;

-- Whether the partner page draws "Add a check you ran". The database decides
-- again on every write.
create or replace function public.partner_can_add_checks(p_partner_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.host_admin_org(p_partner_id) is not null;
$$;
revoke all on function public.partner_can_add_checks(uuid) from public, anon;
grant execute on function public.partner_can_add_checks(uuid) to authenticated, service_role;

-- 3. Writes -----------------------------------------------------------------
-- add_host_check: only an instructor this login's portal shows, and only one
-- who agreed to share (the same list the grid draws).
create or replace function public.add_host_check(
  p_partner_id uuid,
  p_instructor_id uuid,
  p_check_type text,
  p_completed_on date,
  p_expires_on date
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := private.host_admin_org(p_partner_id);
  v_id uuid;
begin
  if v_org is null then
    raise exception 'Only an admin at this partner can add a check' using errcode = 'HC001';
  end if;
  if not exists (
    select 1 from public.partner_portal_instructors(p_partner_id) i
    where i.instructor_id = p_instructor_id and i.shared
  ) then
    raise exception 'This instructor is not on your record' using errcode = 'HC002';
  end if;
  if p_check_type not in ('background_check', 'fingerprint_clearance') then
    raise exception 'Choose background check or fingerprinting' using errcode = 'HC003';
  end if;
  if p_completed_on is null or p_completed_on > current_date then
    raise exception 'Enter the date the check was completed' using errcode = 'HC004';
  end if;
  if p_expires_on is not null and p_expires_on < p_completed_on then
    raise exception 'The good-until date is before the completed date' using errcode = 'HC005';
  end if;

  insert into public.instructor_clearances (
    organization_id, instructor_id, check_type, clearance_body, partner_id,
    completed_on, expires_on, entered_by
  ) values (
    v_org, p_instructor_id, p_check_type, 'host_run', p_partner_id,
    p_completed_on, p_expires_on, auth.uid()
  )
  returning id into v_id;

  insert into public.audit_events (organization_id, actor_user_id, actor_role, action, subject_type, subject_id, after)
  values (v_org, auth.uid(), 'host_admin', 'host_check_added', 'instructor_clearance', v_id,
          jsonb_build_object('partner_id', p_partner_id, 'instructor_id', p_instructor_id,
                             'check_type', p_check_type, 'completed_on', p_completed_on, 'expires_on', p_expires_on));
  return v_id;
end;
$$;
revoke all on function public.add_host_check(uuid, uuid, text, date, date) from public, anon;
grant execute on function public.add_host_check(uuid, uuid, text, date, date) to authenticated, service_role;

create or replace function public.remove_host_check(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.instructor_clearances;
begin
  select * into v_row from public.instructor_clearances c where c.id = p_id and c.clearance_body = 'host_run';
  if v_row.id is null or private.host_admin_org(v_row.partner_id) is distinct from v_row.organization_id then
    return false;
  end if;
  delete from public.instructor_clearances c where c.id = p_id;
  insert into public.audit_events (organization_id, actor_user_id, actor_role, action, subject_type, subject_id, before)
  values (v_row.organization_id, auth.uid(), 'host_admin', 'host_check_removed', 'instructor_clearance', p_id,
          jsonb_build_object('partner_id', v_row.partner_id, 'instructor_id', v_row.instructor_id,
                             'check_type', v_row.check_type, 'completed_on', v_row.completed_on, 'expires_on', v_row.expires_on));
  return true;
end;
$$;
revoke all on function public.remove_host_check(uuid) from public, anon;
grant execute on function public.remove_host_check(uuid) to authenticated, service_role;

-- The provider removes its own entries only, never a partner's check.
create or replace function public.remove_instructor_clearance(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.instructor_clearances;
begin
  select * into v_row from public.instructor_clearances c where c.id = p_id;
  if v_row.id is null or v_row.clearance_body = 'host_run' or not public.can_admin_org(v_row.organization_id) then
    return false;
  end if;
  delete from public.instructor_clearances c where c.id = p_id;
  insert into public.audit_events (organization_id, actor_user_id, actor_role, action, subject_type, subject_id, before)
  values (v_row.organization_id, auth.uid(), 'provider_admin', 'clearance_removed', 'instructor_clearance', p_id,
          jsonb_build_object('instructor_id', v_row.instructor_id, 'check_type', v_row.check_type,
                             'clearance_body', v_row.clearance_body, 'completed_on', v_row.completed_on, 'expires_on', v_row.expires_on));
  return true;
end;
$$;
revoke all on function public.remove_instructor_clearance(uuid) from public, anon;
grant execute on function public.remove_instructor_clearance(uuid) to authenticated, service_role;

-- 4. What a partner (or the provider on that partner's page) reads ----------
-- Adds partner_id + host_name. A host-run row goes only to the partner that
-- entered it.
drop function if exists public.partner_portal_clearances(uuid);
create function public.partner_portal_clearances(p_partner_id uuid)
returns table (
  id uuid,
  instructor_id uuid,
  check_type text,
  clearance_body text,
  clearance_body_other text,
  item_name text,
  scope text,
  completed_on date,
  expires_on date,
  entered_at timestamptz,
  status text,
  partner_id uuid,
  host_name text
)
language sql
stable
security definer
set search_path = ''
as $$
  select c.id, c.instructor_id, c.check_type, c.clearance_body, c.clearance_body_other,
         c.item_name, c.scope, c.completed_on, c.expires_on, c.entered_at,
         private.document_expiry_status(c.expires_on, c.organization_id),
         c.partner_id, hp.partner_name
  from public.partner_portal_instructors(p_partner_id) i
  join public.instructor_clearances c on c.instructor_id = i.instructor_id
  left join public.partners hp on hp.id = c.partner_id
  where i.shared
    and (c.partner_id is null or c.partner_id = p_partner_id)
  order by c.completed_on desc;
$$;
revoke all on function public.partner_portal_clearances(uuid) from public, anon;
grant execute on function public.partner_portal_clearances(uuid) to authenticated, service_role;
