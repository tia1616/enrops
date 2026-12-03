-- 20261203b: a school's district holds the business paperwork (Jessica
-- 2026-12-03: "each school belongs to an umbrella org of the districts.
-- umbrella orgs need the docs like agreements and insurance" ... "schools are
-- already linked to districts in enrops, under the locations").
--
-- WHAT ALREADY EXISTS, AND IS REUSED: program_locations.district_id ->
-- districts says which district each site is in (Hiteon -> Beaverton School
-- District). What was missing is one link from that district to the PARTNER
-- record that holds its agreement and insurance (partner type school_district).
--
-- partners.district_id: on a district's partner record, which district it IS.
-- It lives on partners (provider-only RLS), not on districts, because districts
-- rows are publicly readable for the registration picker.
--
-- A school's district partner (its "umbrella") is derived, never stored twice:
-- a public or charter school partner whose active sites are all in ONE real
-- district (district_type 'district'), where that district has a partner.
-- Parks and rec, community and private-school partners never get one, even
-- when their site sits inside a district.
--
-- What changes for a school with a district partner (one place,
-- private.partner_requirements_list, which every screen, count, digest,
-- decision and invitation already reads):
--   * business items (insurance, partner agreement, business license) are NOT
--     required by default: the district holds them. The school can still tick
--     one for itself.
--   * instructor items follow the district's own choices where the school has
--     not made one (a district-wide check, like a district volunteer form, is
--     set once on the district), else the usual default, with the district's
--     wording.
-- Every other partner is unchanged: same defaults, same list.

-- 1. The link ----------------------------------------------------------------
alter table public.partners
  add column if not exists district_id uuid references public.districts(id) on delete set null;

comment on column public.partners.district_id is
  'For a district''s partner record: which district it is (20261203b). Schools whose sites are in that district treat this partner as their umbrella.';

-- One partner record per district.
create unique index if not exists partners_district_id_uniq
  on public.partners (district_id) where district_id is not null;

create or replace function private.guard_partner_district()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_district public.districts;
begin
  if new.district_id is null then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.district_id is not distinct from old.district_id
     and new.organization_id is not distinct from old.organization_id then
    return new;
  end if;
  select * into v_district from public.districts d where d.id = new.district_id;
  if v_district.id is null or v_district.organization_id is distinct from new.organization_id then
    raise exception 'That district is not one of yours' using errcode = '22023';
  end if;
  if v_district.district_type is distinct from 'district' then
    raise exception '% is a school with its own calendar, not a district', v_district.name using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function private.guard_partner_district() from public, anon, authenticated;

drop trigger if exists partners_district_guard on public.partners;
create trigger partners_district_guard
  before insert or update of district_id, organization_id on public.partners
  for each row execute function private.guard_partner_district();

-- 2. A school's district partner, derived from its sites -----------------------
create or replace function private.partner_umbrella_id(p_partner_id uuid)
returns uuid
language sql
stable security definer
set search_path = ''
as $$
  select case when count(distinct u.id) = 1 then (array_agg(u.id))[1] end
  from public.partners c
  join public.program_locations pl
    on pl.partner_id = c.id and coalesce(pl.archived, false) = false
  join public.districts d
    on d.id = pl.district_id and d.district_type = 'district'
  join public.partners u
    on u.district_id = d.id and u.organization_id = c.organization_id and u.id <> c.id
   -- Recategorised away from a district, it stops holding anyone's paperwork.
   and u.partner_type = 'school_district'
  where c.id = p_partner_id
    and c.partner_type in ('public_school', 'charter_school')
    -- Every active site with a district must be in the same one.
    and not exists (
      select 1
      from public.program_locations pl2
      join public.districts d2 on d2.id = pl2.district_id and d2.district_type = 'district'
      where pl2.partner_id = c.id and coalesce(pl2.archived, false) = false
        and pl2.district_id is distinct from pl.district_id
    );
$$;
revoke all on function private.partner_umbrella_id(uuid) from public, anon, authenticated;

-- 3. What a partner requires, with the district (EXTENDS 20261026a) ----------
-- Same columns, same order, same defaults; only the fallback changes for a
-- school that has a district partner.
create or replace function private.partner_requirements_list(p_partner_id uuid)
returns table(requirement_key text, required boolean, detail text, source text)
language sql
stable security definer
set search_path to ''
as $function$
  with defaults(requirement_key, required, sort, business) as (
    values
      ('insurance', true, 1, true),
      ('partner_agreement', true, 2, true),
      ('business_license', false, 3, true),
      ('background_check', true, 4, false),
      ('training', true, 5, false),
      ('code_of_conduct', true, 6, false),
      ('mandatory_reporter', true, 7, false),
      ('contractor_agreement', true, 8, false)
  ),
  me as (
    select private.partner_umbrella_id(p_partner_id) as umbrella
  )
  select d.requirement_key,
         case
           when d.business then coalesce(r.required, case when me.umbrella is not null then false else d.required end)
           else coalesce(r.required, ur.required, d.required)
         end,
         case when r.required is null and not d.business and ur.required is not null then ux.detail else x.detail end,
         case when r.required is null and not d.business and ur.required is not null then ux.source else x.source end
  from defaults d
  cross join me
  left join public.partner_requirements r
    on r.partner_id = p_partner_id and r.requirement_key = d.requirement_key
  left join public.partner_requirement_details x
    on x.partner_id = p_partner_id and x.requirement_key = d.requirement_key
  left join public.partner_requirements ur
    on ur.partner_id = me.umbrella and ur.requirement_key = d.requirement_key
  left join public.partner_requirement_details ux
    on ux.partner_id = me.umbrella and ux.requirement_key = d.requirement_key
  order by d.sort;
$function$;
revoke all on function private.partner_requirements_list(uuid) from public, anon, authenticated;

-- 4. Who the district partner is, for the provider's page and the school's own
-- page ("Beaverton School District handles agreements and insurance").
create or replace function public.partner_umbrella(p_partner_id uuid)
returns table(umbrella_id uuid, umbrella_name text)
language plpgsql
stable security definer
set search_path = ''
as $$
declare
  v_org uuid;
begin
  select p.organization_id into v_org from public.partners p where p.id = p_partner_id;
  if v_org is null then
    return;
  end if;
  if not (
    public.is_org_member(v_org)
    or exists (select 1 from private.current_partner_access() a where a.partner_id = p_partner_id)
  ) then
    return;
  end if;
  return query
    select u.id, u.partner_name
    from public.partners u
    where u.id = private.partner_umbrella_id(p_partner_id);
end;
$$;
revoke all on function public.partner_umbrella(uuid) from public, anon;
grant execute on function public.partner_umbrella(uuid) to authenticated, service_role;

-- 4b. The schools a district partner holds the paperwork for, by the SAME rule
-- (partner_umbrella_id), so the district's page never lists a school that is
-- still asked for its own. The provider's members only.
create or replace function public.partner_district_schools(p_partner_id uuid)
returns table(partner_id uuid, partner_name text)
language plpgsql
stable security definer
set search_path = ''
as $$
declare
  v_org uuid;
begin
  select p.organization_id into v_org from public.partners p where p.id = p_partner_id;
  if v_org is null or not public.is_org_member(v_org) then
    return;
  end if;
  return query
    select c.id, c.partner_name
    from public.partners c
    where c.organization_id = v_org
      and c.partner_type in ('public_school', 'charter_school')
      and coalesce(c.inactive, false) = false
      and private.partner_umbrella_id(c.id) = p_partner_id
    order by c.partner_name;
end;
$$;
revoke all on function public.partner_district_schools(uuid) from public, anon;
grant execute on function public.partner_district_schools(uuid) to authenticated, service_role;

-- 5. Link the districts whose partner record has exactly the same name --------
-- Unambiguous only: same provider, a school_district partner, a real district,
-- names equal ignoring case and spaces, exactly one candidate each way.
with pairs as (
  select p.id as partner_id, d.id as district_id
  from public.partners p
  join public.districts d
    on d.organization_id = p.organization_id
   and d.district_type = 'district'
   and lower(btrim(d.name)) = lower(btrim(p.partner_name))
  where p.partner_type = 'school_district'
    and p.district_id is null
    and not exists (select 1 from public.partners q where q.district_id = d.id)
),
unique_pairs as (
  select partner_id, district_id from pairs
  where partner_id in (select partner_id from pairs group by partner_id having count(*) = 1)
    and district_id in (select district_id from pairs group by district_id having count(*) = 1)
)
update public.partners p
   set district_id = up.district_id
  from unique_pairs up
 where p.id = up.partner_id;
