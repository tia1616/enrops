-- CAMP PRICE SCHEDULES (Summer 2027 Camp Model, "Prices" + "Registration dates
-- and discounts"): one named list of dated price steps, assigned to many camps.
--   e.g. "Half-day summer 2027": $250 through Feb 21, $265 through Apr 15, $275.
--
-- A SCHEDULE DOES NOT ADD A SECOND PRICING ENGINE. It drives the three columns
-- checkout, the catalog and every email already read:
--   early_bird_price_cents / early_bird_deadline = the CURRENT step + its last day
--   price_cents                                  = the NEXT step's price
-- e.g. on Jan 10: early bird $250 through Feb 21, price $265.
--      on Mar 1 : early bird $265 through Apr 15, price $275.
--      on Apr 20: no early bird,                  price $275.
-- Putting the NEXT step in price_cents is what makes a step change exact at
-- midnight in the business's timezone without waiting for anything: the
-- existing rule "early bird until its deadline, then price_cents" already lands
-- on the next step. The daily roll below only moves the window forward; if it
-- runs late, nobody is charged the wrong price, the catalog just keeps showing
-- the old "ends Feb 21" line for those minutes.
--
-- (This is the shape the Happy Valley AM camp was already set up in by hand:
-- $265, early bird $250 through Feb 21.)
--
-- ONE DISCOUNT PER CAMP WEEK (doc): "The early bird or spring price is the
-- discount." A schedule with discounts_wait_for_full_price stamps its camps with
-- programs.discounts_wait_through = the last day of its last earlier step (Apr 15).
-- Checkout (promoPricing.ts priceCart + src/lib/pricing.js) gives no sibling
-- discount and no code on that camp through that day, in the business's
-- timezone. A DATE, not a flag, so it is exact at midnight without waiting for
-- the daily roll. Promo codes also have their own start date (starts_at).
--
-- Scope: org-scoped table, RLS, explicit grants (post-10/30 rule: a new table
-- gets NO automatic grants). Nothing changes for any program until someone
-- assigns it a schedule, so this is inert for every tenant on arrival.

-- ---------------------------------------------------------------------------
-- 1. The schedule.
-- ---------------------------------------------------------------------------
-- steps: ordered JSON array of {"price_cents": int, "ends_on": "YYYY-MM-DD"|null}.
-- Every step but the last has an ends_on, strictly increasing; the last has
-- none (it is the full price and runs forever). Prices are whole cents, above
-- zero, fit an int, and go UP step by step (an "early bird" dearer than the
-- price after it would be charged while it runs). Same rule as the form's
-- src/lib/priceSchedule.js scheduleStepsProblem.
create or replace function public.price_schedule_steps_valid(p_steps jsonb)
returns boolean
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  n int;
  i int;
  prev date := null;
  prev_price int := null;
  prev_sad int := null;
  has_sad boolean;
  s jsonb;
begin
  if p_steps is null or jsonb_typeof(p_steps) <> 'array' then return false; end if;
  n := jsonb_array_length(p_steps);
  if n < 1 or n > 6 then return false; end if;
  -- STAY ALL DAY PRICE (20261202a): a step may also carry stay_all_day_cents,
  -- the price of that week's AM + PM camps together at that step. All steps or
  -- none; same whole-cent, rising rule as the camp price.
  has_sad := (p_steps -> 0) ? 'stay_all_day_cents';
  for i in 0 .. n - 1 loop
    s := p_steps -> i;
    if coalesce(jsonb_typeof(s), '') <> 'object' then return false; end if;
    if (s ? 'stay_all_day_cents') <> has_sad then return false; end if;
    if has_sad then
      if coalesce(jsonb_typeof(s -> 'stay_all_day_cents'), '') <> 'number'
         or (s ->> 'stay_all_day_cents') !~ '^[0-9]{1,9}$'
         or (s ->> 'stay_all_day_cents')::int <= 0
         or (prev_sad is not null and (s ->> 'stay_all_day_cents')::int <= prev_sad) then
        return false;
      end if;
      prev_sad := (s ->> 'stay_all_day_cents')::int;
    end if;
  end loop;
  for i in 0 .. n - 1 loop
    s := p_steps -> i;
    if coalesce(jsonb_typeof(s), '') <> 'object' then return false; end if;
    -- coalesce: a MISSING key gives jsonb_typeof(NULL) = NULL, and NULL <> x is
    -- NULL, which an IF treats as false - so without it a step with no price
    -- passed. The digits-only test also refuses 250.0 and anything that would
    -- fail the ::int cast the trigger makes.
    if coalesce(jsonb_typeof(s -> 'price_cents'), '') <> 'number'
       or (s ->> 'price_cents') !~ '^[0-9]{1,9}$'
       or (s ->> 'price_cents')::int <= 0
       or (prev_price is not null and (s ->> 'price_cents')::int <= prev_price) then
      return false;
    end if;
    prev_price := (s ->> 'price_cents')::int;
    if i < n - 1 then
      if coalesce(jsonb_typeof(s -> 'ends_on'), '') <> 'string' then return false; end if;
      begin
        if prev is not null and (s ->> 'ends_on')::date <= prev then return false; end if;
        prev := (s ->> 'ends_on')::date;
      exception when others then
        return false;
      end;
    elsif s ? 'ends_on' and jsonb_typeof(s -> 'ends_on') <> 'null' then
      return false;
    end if;
  end loop;
  return true;
end;
$$;

create table if not exists public.price_schedules (
  id                             uuid primary key default gen_random_uuid(),
  organization_id                uuid not null references public.organizations(id) on delete cascade,
  name                           text not null check (btrim(name) <> ''),
  steps                          jsonb not null check (public.price_schedule_steps_valid(steps)),
  discounts_wait_for_full_price  boolean not null default true,
  created_at                     timestamptz not null default now(),
  updated_at                     timestamptz not null default now(),
  unique (organization_id, name)
);

create index if not exists price_schedules_org_idx on public.price_schedules(organization_id);

alter table public.price_schedules enable row level security;

drop policy if exists price_schedules_select on public.price_schedules;
create policy price_schedules_select on public.price_schedules
  for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists price_schedules_insert on public.price_schedules;
create policy price_schedules_insert on public.price_schedules
  for insert to authenticated with check (public.can_edit_org(organization_id));
drop policy if exists price_schedules_update on public.price_schedules;
create policy price_schedules_update on public.price_schedules
  for update to authenticated
  using (public.can_edit_org(organization_id))
  with check (public.can_edit_org(organization_id));
drop policy if exists price_schedules_delete on public.price_schedules;
create policy price_schedules_delete on public.price_schedules
  for delete to authenticated using (public.can_edit_org(organization_id));

revoke all on public.price_schedules from anon, authenticated;
grant select, insert, update, delete on public.price_schedules to authenticated;
grant all on public.price_schedules to service_role;

-- ---------------------------------------------------------------------------
-- 2. Programs point at a schedule.
-- ---------------------------------------------------------------------------
-- ON DELETE NO ACTION: deleting a schedule its camps still use would leave them
-- on whatever step happened to be materialized last, so it is refused - take
-- the camps off first. NO ACTION rather than RESTRICT because NO ACTION is
-- checked at the END of the statement: deleting a whole organization cascades
-- to its programs and its schedules in one statement, and RESTRICT could refuse
-- that depending on which cascade ran first.
alter table public.programs
  add column if not exists price_schedule_id uuid
    references public.price_schedules(id) on delete no action,
  add column if not exists discounts_wait_through date,
  -- So families and emails are told what the price IS. Step 1 of a schedule is
  -- the early bird; a later step ($265 Feb 22 - Apr 15) is not, and the doc
  -- words it "Prices go up April 16". NULL when the camp is at full price or
  -- not on a schedule (an ordinary early bird keeps its wording).
  add column if not exists price_schedule_step smallint,
  -- The schedule's FULL price. price_cents holds the NEXT step, so an email
  -- saying "regular $X, save $Y" must read this, not price_cents.
  add column if not exists price_schedule_full_cents integer;

create index if not exists programs_price_schedule_idx
  on public.programs(price_schedule_id) where price_schedule_id is not null;

-- ---------------------------------------------------------------------------
-- 3. The one rule: which step is current on a given day.
-- ---------------------------------------------------------------------------
-- Returns the three columns as they should be on p_today. The current step is
-- the first whose ends_on >= p_today (the deadline is the LAST day of the step,
-- same as early_bird_deadline everywhere else), or the last step.
create or replace function public.price_schedule_fields(p_steps jsonb, p_today date)
returns table (price_cents int, early_bird_price_cents int, early_bird_deadline date)
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  n int := jsonb_array_length(p_steps);
  i int;
begin
  for i in 0 .. n - 2 loop
    if (p_steps -> i ->> 'ends_on')::date >= p_today then
      price_cents            := (p_steps -> (i + 1) ->> 'price_cents')::int;
      early_bird_price_cents := (p_steps -> i ->> 'price_cents')::int;
      early_bird_deadline    := (p_steps -> i ->> 'ends_on')::date;
      return next;
      return;
    end if;
  end loop;
  price_cents            := (p_steps -> (n - 1) ->> 'price_cents')::int;
  early_bird_price_cents := null;
  early_bird_deadline    := null;
  return next;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Programs follow their schedule on every write.
-- ---------------------------------------------------------------------------
-- BEFORE trigger, so whatever a form, the wizard or a copy writes into the three
-- price columns of a scheduled camp is replaced by the schedule's values. The
-- program form also locks those fields; this is what makes the lock true.
-- Taking a camp OFF its schedule leaves it at the schedule's full price with no
-- early bird, rather than frozen on whatever step it was on that day.
create or replace function public.tg_programs_follow_price_schedule()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_steps jsonb;
  v_wait  boolean;
  v_org   uuid;
  v_tz    text;
  f       record;
begin
  if new.price_schedule_id is not null then
    select s.steps, s.discounts_wait_for_full_price, s.organization_id
      into v_steps, v_wait, v_org
      from price_schedules s where s.id = new.price_schedule_id;
    if v_org is distinct from new.organization_id then
      raise exception 'price schedule belongs to another organization' using errcode = '42501';
    end if;
    select coalesce(o.timezone, 'UTC') into v_tz from organizations o where o.id = new.organization_id;
    select * into f from price_schedule_fields(v_steps, (now() at time zone v_tz)::date);
    new.price_cents                   := f.price_cents;
    new.early_bird_price_cents        := f.early_bird_price_cents;
    new.early_bird_deadline           := f.early_bird_deadline;
    new.early_bird_opt_out            := false;
    new.discounts_wait_through := case
      when v_wait and jsonb_array_length(v_steps) > 1
        then (v_steps -> (jsonb_array_length(v_steps) - 2) ->> 'ends_on')::date
    end;
    new.price_schedule_full_cents := (v_steps -> (jsonb_array_length(v_steps) - 1) ->> 'price_cents')::int;
    -- 1-based number of the step being sold (the one whose last day is the
    -- early-bird deadline just set); NULL at full price.
    new.price_schedule_step := (
      select (e.ord)::smallint
        from jsonb_array_elements(v_steps) with ordinality as e(step, ord)
       where f.early_bird_deadline is not null
         and (e.step ->> 'ends_on')::date = f.early_bird_deadline
       limit 1);
  elsif tg_op = 'UPDATE' and old.price_schedule_id is not null then
    select s.steps into v_steps from price_schedules s where s.id = old.price_schedule_id;
    if v_steps is not null then
      new.price_cents := (v_steps -> (jsonb_array_length(v_steps) - 1) ->> 'price_cents')::int;
    end if;
    new.early_bird_price_cents        := null;
    new.early_bird_deadline           := null;
    new.discounts_wait_through        := null;
    new.price_schedule_step           := null;
    new.price_schedule_full_cents     := null;
  else
    -- Not on a schedule, never was in this write: these can only have come
    -- from a stale whole-row save or a direct write, and the date would
    -- silently hold back every sibling discount and code. Only a schedule sets them.
    new.discounts_wait_through        := null;
    new.price_schedule_step           := null;
    new.price_schedule_full_cents     := null;
  end if;
  return new;
end;
$$;

drop trigger if exists programs_follow_price_schedule on public.programs;
-- organization_id is in the list so moving a program to another organization
-- re-runs the ownership check: a program must never keep a schedule its new
-- organization does not own.
create trigger programs_follow_price_schedule
  before insert or update of price_schedule_id, price_cents, early_bird_price_cents,
                             early_bird_deadline, early_bird_opt_out,
                             discounts_wait_through, organization_id,
                             price_schedule_step, price_schedule_full_cents
  on public.programs
  for each row execute function public.tg_programs_follow_price_schedule();

revoke all on function public.tg_programs_follow_price_schedule() from public, anon, authenticated;

-- An edited schedule re-prices its camps at once. Re-assigning the same id fires
-- the BEFORE trigger above, which recomputes from the new steps.
create or replace function public.tg_price_schedule_reprice_programs()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update programs p
     set price_schedule_id = p.price_schedule_id
   where p.price_schedule_id = new.id;
  return null;
end;
$$;

drop trigger if exists price_schedule_reprice_programs on public.price_schedules;
create trigger price_schedule_reprice_programs
  after update of steps, discounts_wait_for_full_price on public.price_schedules
  for each row execute function public.tg_price_schedule_reprice_programs();

revoke all on function public.tg_price_schedule_reprice_programs() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. The daily roll: move each scheduled camp onto today's step.
-- ---------------------------------------------------------------------------
-- Touches only rows whose values would change, so most days it writes nothing.
-- ONE CAMP AT A TIME, each in its own sub-transaction: one bad row (a schedule
-- of another organization, a broken timezone) is logged and skipped, never
-- allowed to roll back every other business's camps. A missed night is only
-- cosmetic for one step change, but two in a row would charge the wrong step.
create or replace function public.roll_price_schedules()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count int := 0;
  r record;
begin
  for r in
    select p.id
      from programs p
      join price_schedules s on s.id = p.price_schedule_id
      join organizations o on o.id = p.organization_id
      cross join lateral price_schedule_fields(
        s.steps, (now() at time zone coalesce(o.timezone, 'UTC'))::date) f
     where p.price_cents is distinct from f.price_cents
        or p.early_bird_price_cents is distinct from f.early_bird_price_cents
        or p.early_bird_deadline is distinct from f.early_bird_deadline
        -- Self-healing: a camp whose prices are right but whose step or full
        -- price is missing (written before those columns existed) is redone.
        or p.price_schedule_full_cents is null
        or (f.early_bird_deadline is not null and p.price_schedule_step is null)
  loop
    begin
      update programs p set price_schedule_id = p.price_schedule_id where p.id = r.id;
      v_count := v_count + 1;
    exception when others then
      raise warning 'roll_price_schedules: program % skipped: % %', r.id, sqlstate, sqlerrm;
    end;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.roll_price_schedules() from public, anon, authenticated;
grant execute on function public.roll_price_schedules() to service_role;

-- 08:05 UTC = 00:05 Pacific in winter, 01:05 in summer. Hourly would also be
-- fine; once a day is enough because the price itself never waits on this.
do $$
begin
  perform cron.unschedule('roll-price-schedules')
    where exists (select 1 from cron.job where jobname = 'roll-price-schedules');
  perform cron.schedule('roll-price-schedules', '5 8 * * *',
    $job$ select public.roll_price_schedules() $job$);
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. The term early-bird action leaves scheduled camps alone.
-- ---------------------------------------------------------------------------
-- apply_term_early_bird writes early_bird_* for every program in a term, and a
-- camp term also holds after-school classes (SP27 does). Without this, applying
-- a class early bird would overwrite a camp's schedule step and "Turn off" would
-- clear it, and term_early_bird_offer would read a camp's step as the term's
-- class discount. Scheduled camps are simply not part of the term early bird:
-- filtered out of both functions (one added line each). The bodies are otherwise
-- copied verbatim from 20261012a (apply) and 20261006b (offer); same signatures
-- and return types, so CREATE OR REPLACE keeps the grants.
create or replace function apply_term_early_bird(
  p_org            uuid,
  p_term           text,
  p_discount_type  text,    -- 'percent' | 'fixed'
  p_discount_value numeric, -- percent (whole) or dollars; NULL turns the term off
  p_deadline       date,
  p_dry_run        boolean default false
) returns table (
  program_id          uuid,
  curriculum          text,
  site_name           text,    -- the venue, so one name at five sites is five rows
  price_cents         integer,
  early_bird_cents    integer, -- what the program ends up with; NULL = none
  skip_reason         text,    -- NULL = the discount was applied
  cleared             boolean  -- it HAD an early bird and this run removed it
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- Authorisation before anything is read. A dry run returns program names,
  -- sites and prices, so it is an access surface in its own right and gets the
  -- same gate as the write.
  if not (can_edit_org(p_org) or is_platform_admin()) then
    raise exception 'not authorized for org %', p_org using errcode = '42501';
  end if;

  if p_discount_value is not null then
    if p_discount_type not in ('percent', 'fixed') then
      raise exception 'invalid discount type %', p_discount_type;
    end if;
    if p_discount_value < 0 or (p_discount_type = 'percent' and p_discount_value > 100) then
      raise exception 'invalid discount value %', p_discount_value;
    end if;
    if p_deadline is null then
      raise exception 'an early bird needs an end date';
    end if;
  end if;

  return query
  with target as (
    select
      p.id,
      p.curriculum             as name,
      -- LEFT join: a class with no site still has to appear in the list. Losing
      -- a row from the count is worse than showing it without a venue.
      pl.name                  as site,
      p.price_cents            as price,
      p.early_bird_price_cents as had_price,
      p.early_bird_deadline    as had_deadline,
      case
        when p_discount_value is null then null
        when p_discount_type = 'percent'
          then round(p.price_cents * (1 - p_discount_value / 100.0))::int
        else p.price_cents - round(p_discount_value * 100)::int
      end                      as proposed,
      p.status,
      p.runs_own_registration,
      p.price_tier,
      p.early_bird_opt_out
    from programs p
    left join program_locations pl on pl.id = p.program_location_id
    where p.organization_id = p_org
      and p.term = p_term
      and p.price_schedule_id is null   -- 20261201a: a scheduled camp is not in the term early bird
  ),
  decided as (
    select
      t.*,
      case
        when p_discount_value is null then null
        else early_bird_skip_reason(
               t.status, t.runs_own_registration, t.price_tier,
               t.price, t.early_bird_opt_out, t.proposed)
      end as reason
    from target t
  ),
  outcome as (
    select
      d.id, d.name, d.site, d.price,
      case when d.reason is null and p_discount_value is not null
           then d.proposed end as new_price,
      case when d.reason is null and p_discount_value is not null
           then p_deadline end as new_deadline,
      d.reason,
      (d.had_price is not null or d.had_deadline is not null)
        and (d.reason is not null or p_discount_value is null) as will_clear
    from decided d
  ),
  written as (
    update programs p
       set early_bird_price_cents = o.new_price,
           early_bird_deadline    = o.new_deadline
      from outcome o
     where p.id = o.id
       and not p_dry_run
       and (p.early_bird_price_cents is distinct from o.new_price
            or p.early_bird_deadline is distinct from o.new_deadline)
    returning p.id
  )
  select o.id, o.name, o.site, o.price, o.new_price, o.reason, o.will_clear
    from outcome o
   -- Site first within a reason: an operator scanning the skipped list is
   -- looking for a place, and five rows sharing a name sort meaninglessly.
   order by o.reason nulls first, o.site nulls last, o.name;
end;
$$;

create or replace function term_early_bird_offer(p_org uuid, p_term text)
returns table (
  deadline        date,
  discount_type   text,
  discount_value  numeric,
  program_count   integer
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not (can_edit_org(p_org) or is_platform_admin()) then
    raise exception 'not authorized for org %', p_org using errcode = '42501';
  end if;

  return query
  with eb_rows as (
    select
      p.early_bird_deadline                      as dl,
      p.price_cents                              as price,
      p.early_bird_price_cents                   as eb,
      p.price_cents - p.early_bird_price_cents   as off_cents
    from programs p
    where p.organization_id = p_org
      and p.term = p_term
      and p.early_bird_price_cents is not null
      and p.early_bird_deadline is not null
      and p.price_cents > 0
      and p.price_schedule_id is null   -- 20261201a: a camp's schedule step is not the term's offer
      -- Only programs ALLOWED to carry it get a vote. A leftover discount on a
      -- cancelled class must not define what the term is offering.
      and early_bird_skip_reason(p.status, p.runs_own_registration, p.price_tier,
                                 p.price_cents, p.early_bird_opt_out, null) is null
  ),
  agg as (
    select count(*)::int as n, count(distinct dl) as n_dl,
           count(distinct off_cents) as n_fixed,
           max(dl) as dl, max(off_cents) as off_cents
    from eb_rows
  ),
  -- A PERCENT CANNOT BE RECOVERED BY DIVISION. Each early-bird price was already
  -- rounded to the cent, so dividing the difference back out gives a slightly
  -- different percentage per program: 10% off $19.99 recovers as 10.01 and 10%
  -- off $25.00 as 10.00. Counting those distinct values reported a term that had
  -- been discounted perfectly uniformly as "varies" -- which blanked the operator's
  -- discount boxes right after a successful Apply, and left every program form
  -- refusing to show a price.
  --
  -- So: don't recover it, TEST it. Take each program's percentage as a candidate
  -- and keep one that REPRODUCES every program's stored price exactly, through
  -- the same expression apply_term_early_bird writes with. A candidate that
  -- reproduces all of them IS the term's discount, whatever the rounding did.
  fitted as (
    select c.pct
    from (select distinct round(r.off_cents::numeric * 100 / r.price, 2) as pct from eb_rows r) c
    where not exists (
      select 1 from eb_rows r
      where round(r.price * (1 - c.pct / 100.0))::int is distinct from r.eb
    )
    order by c.pct
    limit 1
  )
  select
    case when a.n > 0 and a.n_dl = 1 then a.dl end,
    -- A single dollar amount is the plainer description, so it wins when both fit
    -- (they only both fit when every program in the term costs the same).
    case when a.n > 0 and a.n_dl = 1 and a.n_fixed = 1 then 'fixed'
         when a.n > 0 and a.n_dl = 1 and f.pct is not null then 'percent' end,
    case when a.n > 0 and a.n_dl = 1 and a.n_fixed = 1 then (a.off_cents / 100.0)::numeric
         when a.n > 0 and a.n_dl = 1 and f.pct is not null then f.pct end,
    a.n
  from agg a
  left join fitted f on true;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. Copying a scheduled camp starts the copy at the schedule's FULL price.
-- ---------------------------------------------------------------------------
-- A copy goes to another term and does not carry the schedule (its dates
-- belong to one season, the same reason 20261105b stopped copying the early
-- bird). But a scheduled camp's price_cents holds the NEXT step ($265 in
-- January), so copying it verbatim made a draft that would sell at $265 for
-- good. The copy takes the schedule's last step instead. Unscheduled programs
-- copy exactly as before. Otherwise identical to the live definition
-- (20261105b, read back from staging 2026-12-01); same signature, so CREATE OR
-- REPLACE keeps its grants.
create or replace function public.duplicate_program(p_program_id uuid, p_target_term text)
returns uuid
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_new_id uuid;
begin
  if p_target_term is null or btrim(p_target_term) = '' then
    raise exception 'p_target_term is required';
  end if;

  insert into programs (
    program_location_id, term, curriculum, day_of_week, start_time, end_time,
    early_release_start_time, early_release_end_time,
    first_session_date, end_date, schedule_mode, grade_min, grade_max, max_capacity,
    price_cents, early_bird_price_cents, early_bird_deadline, vip_price_cents, status,
    instructor_name, instructor_email, room, notes, price_tier, legacy_price_cents,
    legacy_deadline, vip_returning_price_cents, vip_new_price_cents, organization_id,
    session_count, program_type, age_format, age_min, age_max, short_description,
    instructor_guide_url, curriculum_id, runs_own_registration,
    external_registration_url, list_in_public_catalog, photo_url,
    instructors_needed, second_instructor_after_registrations
  )
  select
    p.program_location_id, p_target_term, p.curriculum, p.day_of_week, p.start_time, p.end_time,
    p.early_release_start_time, p.early_release_end_time,
    null, null, p.schedule_mode, p.grade_min, p.grade_max, p.max_capacity,
    coalesce(
      (select (s.steps -> (jsonb_array_length(s.steps) - 1) ->> 'price_cents')::int
         from price_schedules s where s.id = p.price_schedule_id),
      p.price_cents),
    null, null, p.vip_price_cents, 'draft',
    p.instructor_name, p.instructor_email, p.room, p.notes, p.price_tier, p.legacy_price_cents,
    p.legacy_deadline, p.vip_returning_price_cents, p.vip_new_price_cents, p.organization_id,
    p.session_count, p.program_type, p.age_format, p.age_min, p.age_max, p.short_description,
    p.instructor_guide_url, p.curriculum_id, p.runs_own_registration,
    p.external_registration_url, p.list_in_public_catalog, p.photo_url,
    p.instructors_needed, p.second_instructor_after_registrations
  from programs p
  where p.id = p_program_id
  returning id into v_new_id;

  if v_new_id is null then
    raise exception 'Source program not found or not visible to this user';
  end if;

  return v_new_id;
end;
$function$;
