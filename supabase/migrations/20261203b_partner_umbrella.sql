-- 20261203b: a partner can be PART OF another (Jessica 2026-12-03: "each
-- school belongs to an umbrella org of the districts. umbrella orgs need the
-- docs like agreements and insurance").
--
-- partners.parent_partner_id: Hiteon Elementary is part of Beaverton School
-- District. One level only: an umbrella is never itself part of something,
-- and a school never has schools under it. Same provider only.
--
-- What changes for a partner that is part of an umbrella (one place:
-- private.partner_requirements_list, which every screen, count, digest,
-- decision and invitation already reads):
--   * business items (insurance, partner agreement, business license) are
--     NOT required by default: the umbrella holds them. The school can still
--     tick one for itself.
--   * instructor items follow the umbrella's own choices where the school has
--     not made one (so a district-wide check, like a district volunteer form,
--     is set once on the district), else the usual default. The umbrella's
--     wording comes along with its choice.
-- A partner with no umbrella (parks and rec, a private school, the district
-- itself) is unchanged: same defaults, same list.
--
-- partner_umbrella(p_partner_id): the umbrella's id and name, for the
-- provider's page and the partner's own page ("Beaverton School District
-- handles agreements and insurance"). Same readers as partner_requirements_for.

-- 1. The link ----------------------------------------------------------------
alter table public.partners
  add column if not exists parent_partner_id uuid references public.partners(id) on delete set null;

alter table public.partners drop constraint if exists partners_parent_not_self;
alter table public.partners add constraint partners_parent_not_self check (parent_partner_id is distinct from id);

create index if not exists partners_parent_partner_id on public.partners (parent_partner_id) where parent_partner_id is not null;

comment on column public.partners.parent_partner_id is
  'The umbrella this partner is part of (a school''s district), 20261203b. One level, same provider. The umbrella holds business documents; instructor requirements follow it unless the partner sets its own.';

create or replace function private.guard_partner_parent()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_parent public.partners;
begin
  if new.parent_partner_id is null then
    -- Becoming nobody's school is always fine.
    return new;
  end if;
  if tg_op = 'UPDATE' and new.parent_partner_id is not distinct from old.parent_partner_id
     and new.organization_id is not distinct from old.organization_id then
    return new;
  end if;
  select * into v_parent from public.partners p where p.id = new.parent_partner_id;
  if v_parent.id is null or v_parent.organization_id is distinct from new.organization_id then
    raise exception 'That umbrella is not one of your partners' using errcode = '22023';
  end if;
  if v_parent.parent_partner_id is not null then
    raise exception '% is itself part of another partner, so it can''t be an umbrella', v_parent.partner_name using errcode = '22023';
  end if;
  if exists (select 1 from public.partners c where c.parent_partner_id = new.id) then
    raise exception '% has partners under it, so it can''t be part of another', new.partner_name using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function private.guard_partner_parent() from public, anon, authenticated;

drop trigger if exists partners_parent_guard on public.partners;
create trigger partners_parent_guard
  before insert or update of parent_partner_id, organization_id on public.partners
  for each row execute function private.guard_partner_parent();

-- 2. What a partner requires, with the umbrella (EXTENDS 20261026a) ---------
-- Same columns, same order, same defaults; only the fallback changes for a
-- partner that has an umbrella.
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
    select p.parent_partner_id as umbrella from public.partners p where p.id = p_partner_id
  )
  select d.requirement_key,
         case
           when d.business then coalesce(r.required, case when me.umbrella is not null then false else d.required end)
           else coalesce(r.required, ur.required, d.required)
         end,
         case when r.required is null and not d.business and ur.required is not null then ux.detail else x.detail end,
         case when r.required is null and not d.business and ur.required is not null then ux.source else x.source end
  from defaults d
  left join me on true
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

-- 3. Who the umbrella is -----------------------------------------------------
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
    from public.partners c
    join public.partners u on u.id = c.parent_partner_id
    where c.id = p_partner_id;
end;
$$;
revoke all on function public.partner_umbrella(uuid) from public, anon;
grant execute on function public.partner_umbrella(uuid) to authenticated, service_role;
