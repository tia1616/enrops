-- 20261203c: testimonial quote slots v1.
--
-- A provider keeps short quotes from families, schools and partners, each with
-- the permission it was given under (allowed_on) and what it is about (a school,
-- a curriculum, a kind of program). Two surfaces read them:
--   1. the public class card (registration_page), behind
--      organizations.testimonial_slot_enabled (OFF by default), and
--   2. the Comms campaign merge field {{testimonial_for_location}} (email).
--
-- Nothing else modelled this: the schema had program_reviews (a 1-5 score per
-- registration) and review_asks (who was asked for a Google review), neither of
-- which holds quote text or a permission. Checked on prod 2026-12-03.
--
-- NO CHILD NAME COLUMN, on purpose. credit_line is the only attribution and is
-- written by the operator ("Qui M., parent of a 3rd grader").
--
-- quote_text is stored and shown EXACTLY as entered: no trim in code, no
-- normalisation of curly apostrophes. The CHECK below only refuses an empty or
-- whitespace-only quote; it never rewrites one.

create table if not exists public.testimonials (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  quote_text text not null check (length(btrim(quote_text)) > 0),
  credit_line text not null check (length(btrim(credit_line)) > 0),
  audience text not null check (audience in ('parent','school_leader','pto','partner','kid')),
  program_type text not null check (program_type in ('after_school','summer_camp','break_camp','no_school_day','birthday_party','preschool')),
  theme text,
  program_location_id uuid references public.program_locations(id) on delete set null,
  curriculum_id uuid references public.curricula(id) on delete set null,
  term_label text,
  source text not null check (source in ('google_review','check_in_reply','end_of_term_reply','survey','partner_email','in_person')),
  allowed_on text[] not null default '{}'
    check (allowed_on <@ array['registration_page','email','flyer','social']::text[]),
  -- A Google review is public already; everything else needs the date the
  -- person said yes.
  permission_date date,
  strength text not null check (strength in ('A','B','C')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint testimonials_permission_required
    check (source = 'google_review' or permission_date is not null)
);

comment on table public.testimonials is
  'Quotes a provider may show. allowed_on is the permission (registration_page/email/flyer/social). Read publicly ONLY through testimonials_for_programs(); by email through testimonial_for_program(..., ''email'').';

create index if not exists testimonials_org_idx on public.testimonials (organization_id) where active;

-- A quote's school and curriculum must be the provider's own. Same shape as the
-- other *_same_org triggers: the FK proves the row exists, not whose it is.
create or replace function public.testimonials_same_org()
returns trigger
language plpgsql
-- Definer so the check sees the location/curriculum row whatever the caller's
-- RLS lets them read; it only answers "is it this org's".
security definer
set search_path = public, pg_temp
as $$
begin
  -- A DELETED SITE HIDES ITS QUOTES (Jessica 2026-12-03). The FK is
  -- ON DELETE SET NULL, and a quote with no site is one that may show at
  -- every school - so without this, deleting "Chief Joseph" would put
  -- "...classes at Chief Joseph" on every after-school card. The FK's own
  -- UPDATE arrives here with the site row already gone; an operator who
  -- clears the site on purpose leaves the site row in place, so their quote
  -- stays as they set it.
  if tg_op = 'UPDATE'
     and old.program_location_id is not null
     and new.program_location_id is null
     and not exists (select 1 from public.program_locations where id = old.program_location_id) then
    new.active := false;
  end if;
  if new.program_location_id is not null and not exists (
    select 1 from public.program_locations
     where id = new.program_location_id and organization_id = new.organization_id
  ) then
    raise exception 'testimonial location belongs to another organization' using errcode = '23514';
  end if;
  if new.curriculum_id is not null and not exists (
    select 1 from public.curricula
     where id = new.curriculum_id and organization_id = new.organization_id
  ) then
    raise exception 'testimonial curriculum belongs to another organization' using errcode = '23514';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.testimonials_same_org() from public, anon, authenticated;

drop trigger if exists testimonials_same_org on public.testimonials;
create trigger testimonials_same_org
  before insert or update on public.testimonials
  for each row execute function public.testimonials_same_org();

-- RLS: the provider's own team (owner/admin/staff, the same roles that reach
-- Comms) reads and writes its own rows. Nobody else reads the table directly;
-- the public goes through testimonials_for_programs() below.
alter table public.testimonials enable row level security;

drop policy if exists testimonials_org_select on public.testimonials;
create policy testimonials_org_select on public.testimonials
  for select to authenticated using (public.can_edit_org(organization_id));
drop policy if exists testimonials_org_insert on public.testimonials;
create policy testimonials_org_insert on public.testimonials
  for insert to authenticated with check (public.can_edit_org(organization_id));
drop policy if exists testimonials_org_update on public.testimonials;
create policy testimonials_org_update on public.testimonials
  for update to authenticated
  using (public.can_edit_org(organization_id))
  with check (public.can_edit_org(organization_id));
drop policy if exists testimonials_org_delete on public.testimonials;
create policy testimonials_org_delete on public.testimonials
  for delete to authenticated using (public.can_edit_org(organization_id));

-- Since 2025-10-30 new public tables get no automatic grants.
revoke all on public.testimonials from anon, authenticated;
grant select, insert, update, delete on public.testimonials to authenticated;
grant all on public.testimonials to service_role;

-- The switch for the class-card slot. OFF for everyone until the provider
-- turns it on. (The email merge field needs no switch: it only renders where
-- the operator typed it.)
alter table public.organizations
  add column if not exists testimonial_slot_enabled boolean not null default false;
comment on column public.organizations.testimonial_slot_enabled is
  'Show one matching testimonial on each public class card. Default FALSE. Read server-side by testimonials_for_programs().';

-- What kind of program this is, in testimonial vocabulary.
--   camp (class_days non-empty, the one camp test: isCampProgram) in a summer
--     term (SU..) -> summer_camp
--   any other camp                                    -> break_camp
--   a weekly class                                    -> after_school
-- no_school_day, birthday_party and preschool are never derived: no program
-- column says so today, so quotes tagged with them match only by school or
-- curriculum.
create or replace function public.testimonial_program_type(p_class_days text[], p_term text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_class_days is not null and cardinality(p_class_days) > 0 then
      case when upper(coalesce(p_term, '')) like 'SU%' then 'summer_camp' else 'break_camp' end
    else 'after_school'
  end
$$;

-- THE matcher. One quote (or none) for one program and one place.
--   Only active rows of the program's own org whose allowed_on holds p_place.
--   Tier 1 same school, tier 2 same curriculum, tier 3 same program_type.
--   A quote tied to a school is tier 1 at that school and nowhere else.
--   Inside the best tier, strength A before B before C; among the rows that
--   tie on both, pick by a hash of the program id so one quote is not on
--   every card, and the same card shows the same quote on every visit.
--   No match -> no row. Never a filler.
create or replace function public.testimonial_for_program(p_program_id uuid, p_place text)
returns table(id uuid, quote_text text, credit_line text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with p as (
    select pr.id, pr.organization_id, pr.program_location_id, pr.curriculum_id,
           public.testimonial_program_type(pr.class_days, pr.term) as ptype
      from public.programs pr
     where pr.id = p_program_id
  ),
  cand as (
    select t.id, t.quote_text, t.credit_line,
           -- A quote tied to a site shows ONLY at that site (Jessica 2026-12-03,
           -- "keep to schools"): its credit line names the school, so on another
           -- school's card it reads as a review of a different program. Tiers 2
           -- and 3 therefore draw only from quotes tied to no site.
           case
             when t.program_location_id is not null and t.program_location_id = p.program_location_id then 1
             when t.program_location_id is null and t.curriculum_id is not null and t.curriculum_id = p.curriculum_id then 2
             when t.program_location_id is null and t.program_type = p.ptype then 3
           end as tier,
           case t.strength when 'A' then 1 when 'B' then 2 else 3 end as srank,
           p.id as pid
      from p
      join public.testimonials t on t.organization_id = p.organization_id
     where t.active
       and p_place = any(t.allowed_on)
  ),
  best as (
    -- Ordered by the quote itself (then id), not by id alone: the pick then
    -- depends only on what the provider wrote, so it can be predicted before a
    -- row exists and is the same on every environment.
    select c.*, row_number() over (order by c.quote_text, c.id) as rn, count(*) over () as n
      from cand c
     where c.tier is not null
       and (c.tier, c.srank) = (
         select c2.tier, c2.srank from cand c2
          where c2.tier is not null
          order by c2.tier, c2.srank
          limit 1)
  )
  select b.id, b.quote_text, b.credit_line
    from best b
   where b.rn = (abs(hashtext(b.pid::text)::bigint) % b.n) + 1
$$;

comment on function public.testimonial_for_program(uuid, text) is
  'One testimonial for a program at a place (registration_page|email): same school, then curriculum, then program type; A>B>C; rotated by program id. Empty when nothing matches. Service role only; the public reads via testimonials_for_programs().';

revoke all on function public.testimonial_for_program(uuid, text) from public, anon, authenticated;
grant execute on function public.testimonial_for_program(uuid, text) to service_role;

-- The public class-card reader. ONE call per catalog load.
--   The org is REQUIRED and every program must be that org's and published:
--   ids alone would let anon enumerate other providers (see 20260819o).
--   Returns nothing at all unless the org is active and has the slot ON.
--   Returns only the two strings a card shows.
create or replace function public.testimonials_for_programs(p_org_id uuid, p_program_ids uuid[])
returns table(program_id uuid, quote_text text, credit_line text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select pr.id, t.quote_text, t.credit_line
    from public.organizations o
    join public.programs pr
      on pr.organization_id = o.id
     and pr.status = 'open'
     and pr.id = any(p_program_ids)
    cross join lateral public.testimonial_for_program(pr.id, 'registration_page') t
   where o.id = p_org_id
     and o.status = 'active'
     and o.testimonial_slot_enabled
     and cardinality(p_program_ids) <= 500
$$;

comment on function public.testimonials_for_programs(uuid, uuid[]) is
  'Public (family page): per published program of an active org with testimonial_slot_enabled, its registration_page testimonial (quote_text, credit_line). Nothing when the switch is off.';

revoke all on function public.testimonials_for_programs(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.testimonials_for_programs(uuid, uuid[]) to anon, authenticated, service_role;

revoke all on function public.testimonial_program_type(text[], text) from public, anon, authenticated;
grant execute on function public.testimonial_program_type(text[], text) to authenticated, service_role;
