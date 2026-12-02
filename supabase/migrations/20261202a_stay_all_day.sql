-- STAY ALL DAY (Summer 2027 Camp Model, "Stay All Day at AM + PM sites").
-- Where a site runs an AM camp and a PM camp the same week, a family can book
-- both plus a supervised lunch, 9:00 to 3:30, at the full-day price.
--
-- PAIRS ARE FOUND, NOT MADE (Jessica 12/2: "the system should just know which
-- sites have morning and afternoon"). A morning camp and an afternoon camp at
-- the same site, on the same days, at least 30 minutes apart for lunch, are a
-- pair - sync_program_pairs keeps program_pairs current whenever a camp is
-- added or its dates, times, site or status change. The operator only turns a
-- week off.
--
-- THE PRICE LIVES ON THE CAMP PRICE SCHEDULE ("why is stay all day a separate
-- setting?"): each step of the morning camp's schedule may carry
-- stay_all_day_cents beside its camp price ($250 / Stay All Day $449 through
-- Feb 21, ...). A pair is offered only when that price is set.
--
-- Booking it makes TWO ordinary registrations, one per camp, each carrying
-- program_pair_id and its share of the pair price. Nothing else changes shape:
-- a Stay All Day child takes a seat in each camp and counts toward each camp's
-- cap, minimum and second-instructor trigger because they ARE a registration in
-- each (program_seat_counts, program_staffing), and partner money reads each
-- row's amount_cents.
--
-- Inert for any business that hasn't put a Stay All Day price on a schedule:
-- pairs may be found, but nothing is offered without a price.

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
  if a.organization_id is distinct from b.organization_id then return 'Both camps must belong to the same business.'; end if;
  if coalesce(a.status, 'open') = 'cancelled' or coalesce(b.status, 'open') = 'cancelled' then
    return 'One of these camps is cancelled.';
  end if;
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

-- WHO MAY ASK: only checkout (the service role) and the database itself (the
-- pair trigger and sync_program_pairs, which run as the owner). Its answers
-- describe a business's camps - site, dates, times, drafts - so no signed-in
-- user may call it: any parent could otherwise probe any two program ids
-- across tenants. There is deliberately NO per-user test inside it: the
-- automatic matching runs inside whoever edited a camp, and a test there would
-- make a non-editor's edit wrongly drop valid pairs.
revoke all on function public.program_pair_problem(uuid, uuid) from public, anon, authenticated;
grant execute on function public.program_pair_problem(uuid, uuid) to service_role;
revoke all on function public.camp_clock_time(text) from public, anon;
grant execute on function public.camp_clock_time(text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. The pair.
-- ---------------------------------------------------------------------------
-- A camp is in at most ONE pair (unique on each side): "add the other half"
-- and the roster badge must never have to choose between two.
-- `enabled`: the operator's off switch for one week (found pairs default on).
create table if not exists public.program_pairs (
  id                 uuid primary key default gen_random_uuid(),
  organization_id    uuid not null references public.organizations(id) on delete cascade,
  am_program_id      uuid not null unique references public.programs(id) on delete cascade,
  pm_program_id      uuid not null unique references public.programs(id) on delete cascade,
  enabled            boolean not null default true,
  -- NULL = a valid pair today; otherwise why not (program_pair_problem),
  -- kept current by sync_program_pairs. The catalog and the operator screen
  -- read it (they may not call program_pair_problem); checkout re-checks live.
  problem            text,
  created_at         timestamptz not null default now(),
  check (am_program_id <> pm_program_id)
);

create index if not exists program_pairs_org_idx on public.program_pairs(organization_id);

-- A pair's camps never change after it is found: an operator may only switch
-- it on or off (the RLS update policy would otherwise let an editor repoint a
-- pair that families already booked).
create or replace function public.tg_program_pairs_valid()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_problem text;
begin
  if tg_op = 'UPDATE' then
    if new.am_program_id is distinct from old.am_program_id
       or new.pm_program_id is distinct from old.pm_program_id
       or new.organization_id is distinct from old.organization_id then
      raise exception 'a Stay All Day pair''s camps can''t be changed' using errcode = '42501';
    end if;
    return new;
  end if;
  if (select organization_id from programs where id = new.am_program_id) is distinct from new.organization_id then
    raise exception 'pair and camps must belong to one organization' using errcode = '42501';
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

-- The catalog shows a Stay All Day price, so the schedule of a PAIRED morning
-- camp is readable signed-out. Only those: a schedule's prices are on the
-- public catalog anyway, but an unused one is nobody's business.
drop policy if exists price_schedules_select_for_pairs on public.price_schedules;
create policy price_schedules_select_for_pairs on public.price_schedules
  for select to anon, authenticated
  using (exists (select 1 from public.program_pairs pp
                   join public.programs p on p.id = pp.am_program_id
                  where p.price_schedule_id = price_schedules.id));
grant select on public.price_schedules to anon;

-- ---------------------------------------------------------------------------
-- 2b. Finding pairs.
-- ---------------------------------------------------------------------------
-- Adds a pair for every morning/afternoon camp couple program_pair_problem
-- accepts (same business, site, days, 30-minute lunch, not partner-run, not
-- cancelled), the earliest-starting afternoon camp first, skipping any camp
-- already paired. Repeats until nothing new pairs, so two morning + two
-- afternoon camps at one site all pair in one go.
--
-- A pair that stops being valid is REMOVED only when all three hold:
--   - it is switched ON (an operator's "off" is a decision - removing it and
--     re-finding the pair later would silently switch the week back on);
--   - nobody holds a live booking on it (cancelled / waitlist rows don't count);
--   - it is invalid now.
-- Otherwise it stays, and `problem` says why it isn't valid: the catalog and the
-- operator screen don't offer it, and checkout re-checks at the moment of sale.
-- Run as the definer, so any camp edit brings the pairs along.
create or replace function public.sync_program_pairs(p_org uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_round int := 0;
  v_added int;
begin
  delete from program_pairs pp
   where pp.organization_id = p_org
     and pp.enabled
     and program_pair_problem(pp.am_program_id, pp.pm_program_id) is not null
     and not exists (select 1 from registrations r
                      where r.program_pair_id = pp.id
                        and coalesce(r.status, '') not in ('cancelled', 'waitlist')
                        and r.cancelled_at is null);

  loop
    v_round := v_round + 1;
  insert into program_pairs (organization_id, am_program_id, pm_program_id)
  select distinct on (a.id) a.organization_id, a.id, b.id
    from programs a
    join programs b
      on b.organization_id = a.organization_id
     and b.program_location_id = a.program_location_id
     and b.first_session_date = a.first_session_date
     and b.id <> a.id
   where a.organization_id = p_org
     and coalesce(a.status, 'open') <> 'cancelled'
     and coalesce(b.status, 'open') <> 'cancelled'
     and camp_clock_time(a.end_time) is not null
     and camp_clock_time(b.start_time) is not null
     and camp_clock_time(a.end_time) + interval '30 minutes' <= camp_clock_time(b.start_time)
     and not exists (select 1 from program_pairs pp
                      where pp.am_program_id in (a.id, b.id) or pp.pm_program_id in (a.id, b.id))
     -- A camp with an earlier camp before it that day is an AFTERNOON, never a
     -- morning - so in a three-camp day the middle camp can't land in two pairs.
     and not exists (select 1 from programs z
                      where z.organization_id = a.organization_id
                        and z.program_location_id = a.program_location_id
                        and z.first_session_date = a.first_session_date
                        and z.id <> a.id
                        and coalesce(z.status, 'open') <> 'cancelled'
                        and not coalesce(z.runs_own_registration, false)
                        and z.end_date is not distinct from a.end_date
                        and z.class_days::text[] is not distinct from a.class_days::text[]
                        and camp_clock_time(z.end_time) + interval '30 minutes' <= camp_clock_time(a.start_time))
     and program_pair_problem(a.id, b.id) is null
   order by a.id, camp_clock_time(b.start_time)
  on conflict do nothing;
    get diagnostics v_added = row_count;
    exit when v_added = 0 or v_round >= 5;
  end loop;

  update program_pairs pp
     set problem = program_pair_problem(pp.am_program_id, pp.pm_program_id)
   where pp.organization_id = p_org
     and pp.problem is distinct from program_pair_problem(pp.am_program_id, pp.pm_program_id);
end;
$$;

revoke all on function public.sync_program_pairs(uuid) from public, anon, authenticated;
grant execute on function public.sync_program_pairs(uuid) to service_role;

create or replace function public.tg_programs_sync_pairs()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- A deleted camp frees its partner to pair again; a camp moved to another
  -- business leaves its old business's pairs to be re-found too.
  -- Nested IFs, never one OR-chain: OLD doesn't exist on INSERT and NEW doesn't
  -- on DELETE, and plpgsql doesn't promise to short-circuit.
  if tg_op = 'INSERT' then
    if coalesce(cardinality(new.class_days), 0) > 0 then
      perform sync_program_pairs(new.organization_id);
    end if;
  elsif tg_op = 'DELETE' then
    if coalesce(cardinality(old.class_days), 0) > 0 then
      perform sync_program_pairs(old.organization_id);
    end if;
  else
    if coalesce(cardinality(old.class_days), 0) > 0 then
      perform sync_program_pairs(old.organization_id);
    end if;
    if coalesce(cardinality(new.class_days), 0) > 0
       and (new.organization_id is distinct from old.organization_id
            or coalesce(cardinality(old.class_days), 0) = 0) then
      perform sync_program_pairs(new.organization_id);
    end if;
  end if;
  return null;
end;
$$;

drop trigger if exists programs_sync_pairs on public.programs;
create trigger programs_sync_pairs
  after insert or delete or update of first_session_date, end_date, class_days, start_time, end_time,
                             program_location_id, status, runs_own_registration, organization_id
  on public.programs
  for each row execute function public.tg_programs_sync_pairs();
revoke all on function public.tg_programs_sync_pairs() from public, anon, authenticated;

-- (The one-time "find the pairs that already exist" pass runs at the end of
-- section 3: sync_program_pairs reads registrations.program_pair_id, which
-- section 3 adds. Staging got this file in pieces so never hit the order;
-- prod, applying it whole on 12/2, did.)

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

-- Find the pairs that already exist in every business's camps.
do $$
declare o uuid;
begin
  for o in select distinct organization_id from programs where coalesce(cardinality(class_days), 0) > 0 loop
    perform sync_program_pairs(o);
  end loop;
end;
$$;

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
