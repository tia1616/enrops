-- STAY ALL DAY (Summer 2027 Camp Model, "Stay All Day at AM + PM sites").
-- Where a site runs an AM camp and a PM camp the same week, a family can book
-- both plus a supervised lunch, 9:00 to 3:30, at the full-day price.
--
-- A PAIR links the two camps and names the price schedule its Stay All Day
-- price follows ($449 through Feb 21, $460 through Apr 15, then $475; spring
-- break: $449 through Jan 22, then $475). Booking it makes TWO ordinary
-- registrations, one per camp, each carrying program_pair_id and its share of
-- the pair price. Nothing else changes shape: a Stay All Day child takes a seat
-- in each camp and counts toward each camp's cap, minimum and second-instructor
-- trigger because they ARE a registration in each (program_seat_counts,
-- program_staffing), and partner money reads each row's amount_cents.
--
-- Inert on arrival: no pair exists until an operator makes one.

-- ---------------------------------------------------------------------------
-- 1. What makes two camps a valid pair. One rule, used by the table's trigger,
--    the operator screen and checkout (which re-checks at the moment of sale,
--    because a camp's dates or times can be edited after the pair was made).
-- ---------------------------------------------------------------------------
-- Text time "9:00 AM" / "12:30 PM" -> time. NULL when it cannot be read.
create or replace function public.camp_clock_time(p text)
returns time
language plpgsql
immutable
set search_path = public, pg_temp
as $$
begin
  if p is null or btrim(p) = '' then return null; end if;
  return to_timestamp(upper(btrim(p)), 'HH12:MI AM')::time;
exception when others then
  return null;
end;
$$;

-- NULL = the two camps make a valid Stay All Day pair; otherwise one plain
-- sentence saying why not.
create or replace function public.program_pair_problem(p_am uuid, p_pm uuid)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  a record;
  b record;
begin
  if p_am is null or p_pm is null then return 'Pick a morning camp and an afternoon camp.'; end if;
  if p_am = p_pm then return 'Pick two different camps.'; end if;
  select * into a from programs where id = p_am;
  select * into b from programs where id = p_pm;
  if a.id is null or b.id is null then return 'One of those camps no longer exists.'; end if;
  -- Answers describe a business's camps (site, dates, times, drafts), so only
  -- that business's editors - or checkout and the trigger running as the
  -- service role - may ask. Any signed-in parent could otherwise probe any
  -- two program ids across tenants.
  -- session_user, not current_user: inside SECURITY DEFINER current_user is
  -- always the owner. A direct database session (a migration, an operator's
  -- SQL) is 'postgres'; API callers arrive as 'authenticator'.
  if session_user <> 'postgres'
     and coalesce(auth.role(), '') <> 'service_role'
     and not (can_edit_org(a.organization_id) or is_platform_admin()) then
    return 'You can''t pair these camps.';
  end if;
  if a.organization_id is distinct from b.organization_id then return 'Both camps must belong to the same business.'; end if;
  if coalesce(cardinality(a.class_days), 0) = 0 or coalesce(cardinality(b.class_days), 0) = 0 then
    return 'Both have to be camps (they run on consecutive days).';
  end if;
  if a.program_location_id is distinct from b.program_location_id then return 'Both camps have to be at the same site.'; end if;
  if a.first_session_date is distinct from b.first_session_date
     or a.end_date is distinct from b.end_date
     or a.class_days::text[] is distinct from b.class_days::text[] then
    return 'Both camps have to run the same days.';
  end if;
  if coalesce(a.runs_own_registration, false) or coalesce(b.runs_own_registration, false) then
    return 'The partner runs registration for one of these camps.';
  end if;
  if camp_clock_time(a.end_time) is null or camp_clock_time(b.start_time) is null then
    return 'Set the morning camp''s end time and the afternoon camp''s start time.';
  end if;
  -- The supervised lunch: at least 30 minutes between the camps (Jessica,
  -- 11/27 "pairs need at least a 30-minute lunch gap").
  if camp_clock_time(a.end_time) + interval '30 minutes' > camp_clock_time(b.start_time) then
    return 'The afternoon camp has to start at least 30 minutes after the morning camp ends, for lunch.';
  end if;
  return null;
end;
$$;

revoke all on function public.program_pair_problem(uuid, uuid) from public, anon;
grant execute on function public.program_pair_problem(uuid, uuid) to authenticated, service_role;
revoke all on function public.camp_clock_time(text) from public, anon;
grant execute on function public.camp_clock_time(text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. The pair.
-- ---------------------------------------------------------------------------
-- A camp is in at most ONE pair (unique on each side): "add the other half"
-- and the roster badge must never have to choose between two.
create table if not exists public.program_pairs (
  id                 uuid primary key default gen_random_uuid(),
  organization_id    uuid not null references public.organizations(id) on delete cascade,
  am_program_id      uuid not null unique references public.programs(id) on delete cascade,
  pm_program_id      uuid not null unique references public.programs(id) on delete cascade,
  price_schedule_id  uuid not null references public.price_schedules(id) on delete no action,
  created_at         timestamptz not null default now(),
  check (am_program_id <> pm_program_id)
);

create index if not exists program_pairs_org_idx on public.program_pairs(organization_id);
create index if not exists program_pairs_schedule_idx on public.program_pairs(price_schedule_id);

create or replace function public.tg_program_pairs_valid()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_problem text;
begin
  if (select organization_id from programs where id = new.am_program_id) is distinct from new.organization_id
     or (select organization_id from price_schedules where id = new.price_schedule_id) is distinct from new.organization_id then
    raise exception 'pair, camps and price schedule must belong to one organization' using errcode = '42501';
  end if;
  v_problem := program_pair_problem(new.am_program_id, new.pm_program_id);
  if v_problem is not null then
    raise exception '%', v_problem using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists program_pairs_valid on public.program_pairs;
create trigger program_pairs_valid
  before insert or update on public.program_pairs
  for each row execute function public.tg_program_pairs_valid();
revoke all on function public.tg_program_pairs_valid() from public, anon, authenticated;

alter table public.program_pairs enable row level security;

-- Readable by anyone: the catalog (signed out) offers Stay All Day. A pair is
-- two program ids and a schedule id - the programs are already public.
drop policy if exists program_pairs_select on public.program_pairs;
create policy program_pairs_select on public.program_pairs
  for select to anon, authenticated using (true);
drop policy if exists program_pairs_insert on public.program_pairs;
create policy program_pairs_insert on public.program_pairs
  for insert to authenticated with check (public.can_edit_org(organization_id));
drop policy if exists program_pairs_update on public.program_pairs;
create policy program_pairs_update on public.program_pairs
  for update to authenticated
  using (public.can_edit_org(organization_id))
  with check (public.can_edit_org(organization_id));
drop policy if exists program_pairs_delete on public.program_pairs;
create policy program_pairs_delete on public.program_pairs
  for delete to authenticated using (public.can_edit_org(organization_id));

revoke all on public.program_pairs from anon, authenticated;
grant select on public.program_pairs to anon, authenticated;
grant insert, update, delete on public.program_pairs to authenticated;
grant all on public.program_pairs to service_role;

-- The catalog shows a Stay All Day price, so a schedule a PAIR uses is
-- readable signed-out. Only those: a schedule's prices are on the public
-- catalog anyway, but an unused one is nobody's business.
drop policy if exists price_schedules_select_for_pairs on public.price_schedules;
create policy price_schedules_select_for_pairs on public.price_schedules
  for select to anon, authenticated
  using (exists (select 1 from public.program_pairs pp where pp.price_schedule_id = price_schedules.id));
grant select on public.price_schedules to anon;

-- ---------------------------------------------------------------------------
-- 3. Registrations remember they are half of a Stay All Day booking.
-- ---------------------------------------------------------------------------
-- SET NULL: deleting a pair later must not delete or orphan anyone's
-- registration; the row keeps its amount and simply stops being badged.
alter table public.registrations
  add column if not exists program_pair_id uuid references public.program_pairs(id) on delete set null;
create index if not exists registrations_program_pair_idx
  on public.registrations(program_pair_id) where program_pair_id is not null;

alter table public.registrations drop constraint if exists registrations_discount_type_check;
alter table public.registrations add constraint registrations_discount_type_check
  check (discount_type = any (array['sibling', 'legacy', 'vip_returning', 'vip_new', 'promo', 'stay_all_day', null]::text[]));

-- ---------------------------------------------------------------------------
-- 4. "Is this child's OTHER half still live?" for rosters.
-- ---------------------------------------------------------------------------
-- A roster says "stays for the afternoon camp" (morning) or "comes from the
-- morning camp" (afternoon) only while the child's registration in the OTHER
-- camp is still on that camp's roster: a cancelled, refunded or moved half must
-- not hold a child at noon for a camp they're no longer in.
--
-- SECURITY DEFINER because an instructor can read only their own camp's
-- registrations (instructors_read_program_rosters), so the morning instructor -
-- the one who needs the answer most - cannot see the afternoon half. It answers
-- ONLY for registrations the caller could already read under those same policies
-- (org member / platform admin / assigned instructor / today's sub), and only a
-- yes: it returns the ids whose other half is live, nothing about that half.
-- The live test is the roster rule itself, private.registration_on_roster.
create or replace function public.stay_all_day_live_halves(p_registration_ids uuid[])
returns setof uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select r.id
    from registrations r
    join program_pairs pp on pp.id = r.program_pair_id
   where r.id = any(p_registration_ids)
     and r.program_id in (pp.am_program_id, pp.pm_program_id)
     and (
       is_org_member(r.organization_id) or is_platform_admin()
       or exists (select 1 from program_assignments pa
                   where pa.program_id = r.program_id
                     and pa.instructor_id = private.current_instructor_id()
                     and pa.status = 'confirmed')
       or r.program_id in (select sub_roster_program_ids())
     )
     and exists (
       select 1 from registrations o
        where o.program_pair_id = r.program_pair_id
          and o.student_id = r.student_id
          and o.program_id = case when r.program_id = pp.am_program_id then pp.pm_program_id else pp.am_program_id end
          and coalesce(o.status, '') not in ('cancelled', 'waitlist')
          and private.registration_on_roster(o)
     );
$$;

revoke all on function public.stay_all_day_live_halves(uuid[]) from public, anon;
grant execute on function public.stay_all_day_live_halves(uuid[]) to authenticated, service_role;
