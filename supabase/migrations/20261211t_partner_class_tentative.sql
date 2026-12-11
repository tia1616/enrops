-- 20261211t: a partner sees which classes are still TENTATIVE.
--
-- Kacy Cullen (Happy Valley, 2026-12-11): "for anything in enrops that has not
-- been reserved and/or there isn't a scope of work in place yet can those be
-- marked as TENTATIVE somehow?" Jessica 2026-12-11: the PROVIDER marks it, with
-- the date it already keeps: programs.facility_approved_at (20260601, set in
-- Programs > the facility pill). That date now means "confirmed with the
-- partner": room booked AND paperwork done. No new column; one fact, one field.
--
-- Change: partner_portal_classes gains ONE column at the end, `confirmation`:
--   'confirmed'  a class with facility_approved_at set
--   'tentative'  a class without it
--   null         a camp (camp_sessions has no such date; no claim either way)
-- Whether the tag is SHOWN (not for a class already running, cancelled or
-- finished) is decided once, in src/lib/partnerClasses.js confirmationBadge.
--
-- RETURNS TABLE changes, so the function is dropped and recreated (as
-- 20261119q did). The body is otherwise byte-identical to 20261125t (the live
-- body on staging AND prod, md5 2df0689abb178329e06c599c1594c011 on
-- 2026-12-11). Grants restored to exactly what is live: authenticated +
-- service_role (+ owner); no anon, no public.
--
-- Readers: src/lib/partnerPortal.js listPartnerClasses (ClassesTable, partner
-- home, flyers, settings), partner_class_wrapups_due (selects columns BY NAME,
-- so an added column is invisible to it), scripts/partner-isolation-probe.mjs.

begin;

drop function if exists public.partner_portal_classes(uuid);

create function public.partner_portal_classes(p_partner_id uuid)
 returns table(kind text, class_id uuid, title text, term text, site text, day_of_week text, class_days text[], start_time text, end_time text, first_date date, last_date date, status text, max_capacity integer, count_source text, enrolled integer, reported_on date, instructors text[], confirmation text)
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_org uuid;
  v_sites uuid[];
  v_ok boolean;
  v_today date;
  v_tz text;
  v_enrops boolean;
begin
  select s.organization_id, s.site_ids, s.allowed into v_org, v_sites, v_ok
  from private.partner_portal_scope(p_partner_id) s;
  if not coalesce(v_ok, false) then
    return;
  end if;
  -- Same timezone fallback as partner_portal_instructors.
  select coalesce(o.uses_enrops_registration, true), coalesce(o.timezone, 'America/Los_Angeles')
    into v_enrops, v_tz
  from public.organizations o where o.id = v_org;
  v_today := (now() at time zone v_tz)::date;

  return query
  with progs as (
    select pr.*, pl.name as site_name,
      (select array_agg(d order by d) from unnest(public.derive_program_session_dates(pr.id)) d) as dates
    from public.programs pr
    join public.program_locations pl on pl.id = pr.program_location_id
    where pl.partner_id = p_partner_id
      and (v_sites is null or pl.id = any(v_sites))
      and pr.organization_id = v_org
      -- Drafts too: the Instructors list already names who is assigned to a
      -- draft class at these sites, so the class it belongs to is shown, as
      -- 'draft' ("Not open yet"), rather than an instructor with no class.
      and pr.status in ('open', 'cancelled', 'draft')
  )
  select
    'class'::text,
    pr.id,
    pr.curriculum,
    pr.term,
    pr.site_name,
    pr.day_of_week,
    pr.class_days::text[],
    pr.start_time,
    pr.end_time,
    coalesce(pr.dates[1], pr.first_session_date),
    coalesce(pr.dates[array_length(pr.dates, 1)], pr.end_date, pr.first_session_date),
    case when pr.status in ('cancelled', 'draft') then pr.status
         -- NEW (20261125t): past its last date = finished, kept for invoicing.
         when coalesce(pr.dates[array_length(pr.dates, 1)], pr.end_date, pr.first_session_date, v_today) < v_today then 'finished'
         else 'open' end,
    pr.max_capacity,
    case when pr.runs_own_registration then 'partner'
         when not v_enrops then 'provider'
         else 'enrops' end,
    case when pr.runs_own_registration then null
         when not v_enrops then (select re.enrolled from public.reported_enrollments re where re.program_id = pr.id)
         else (select count(*)::integer from public.registrations r
               where r.program_id = pr.id and r.student_id is not null and private.registration_on_roster(r)) end,
    case when not pr.runs_own_registration and not v_enrops
         then (select (re.reported_at at time zone v_tz)::date from public.reported_enrollments re where re.program_id = pr.id) end,
    (select array_agg(i.first_name || ' ' || i.last_name order by i.first_name, i.last_name)
       from public.program_assignments pa
       join public.instructors i on i.id = pa.instructor_id and i.organization_id = v_org and i.is_active
      where pa.program_id = pr.id and pa.organization_id = v_org and pa.status = 'confirmed'),
    -- NEW (20261211t): confirmed with the partner, or still tentative.
    case when pr.facility_approved_at is not null then 'confirmed' else 'tentative' end
  from progs pr
  -- NEW (20261125t): finished classes stay listed for 60 days (was: not ended).
  where coalesce(pr.dates[array_length(pr.dates, 1)], pr.end_date, pr.first_session_date, v_today) >= v_today - 60

  union all

  select
    'camp'::text,
    cs.id,
    cs.curriculum_name,
    null::text,
    pl.name,
    null::text,
    cs.class_days::text[],
    to_char(cs.start_time, 'FMHH12:MI AM'),
    to_char(cs.end_time, 'FMHH12:MI AM'),
    cs.starts_on,
    cs.ends_on,
    case when cs.status = 'cancelled' then 'cancelled'
         -- NEW (20261125t)
         when coalesce(cs.ends_on, v_today) < v_today then 'finished'
         else 'open' end,
    cs.max_capacity,
    case when cs.runs_own_registration then 'partner'
         when not v_enrops then 'provider'
         else 'enrops' end,
    case when cs.runs_own_registration then null
         when not v_enrops then (select re.enrolled from public.reported_enrollments re where re.camp_session_id = cs.id)
         else (select count(*)::integer from public.registrations r
               where r.camp_session_id = cs.id and r.student_id is not null and private.registration_on_roster(r)) end,
    case when not cs.runs_own_registration and not v_enrops
         then (select (re.reported_at at time zone v_tz)::date from public.reported_enrollments re where re.camp_session_id = cs.id) end,
    (select array_agg(i.first_name || ' ' || i.last_name order by i.first_name, i.last_name)
       from public.camp_assignments ca
       join public.instructors i on i.id = ca.instructor_id and i.organization_id = v_org and i.is_active
      where ca.camp_session_id = cs.id and ca.organization_id = v_org and ca.status = 'confirmed'),
    -- NEW (20261211t): camps carry no confirmation date; no claim.
    null::text
  from public.camp_sessions cs
  join public.program_locations pl on pl.id = cs.location_id
  where pl.partner_id = p_partner_id
    and (v_sites is null or pl.id = any(v_sites))
    and cs.organization_id = v_org
    and cs.status in ('active', 'cancelled')
    -- NEW (20261125t): finished camps stay listed for 60 days.
    and coalesce(cs.ends_on, v_today) >= v_today - 60;
end;
$function$;

revoke all on function public.partner_portal_classes(uuid) from public, anon;
grant execute on function public.partner_portal_classes(uuid) to authenticated, service_role;

commit;
