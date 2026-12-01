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
-- none (it is the full price and runs forever). Prices are > 0.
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
  s jsonb;
begin
  if p_steps is null or jsonb_typeof(p_steps) <> 'array' then return false; end if;
  n := jsonb_array_length(p_steps);
  if n < 1 or n > 6 then return false; end if;
  for i in 0 .. n - 1 loop
    s := p_steps -> i;
    if jsonb_typeof(s) <> 'object' then return false; end if;
    if jsonb_typeof(s -> 'price_cents') <> 'number'
       or (s ->> 'price_cents')::numeric <> floor((s ->> 'price_cents')::numeric)
       or (s ->> 'price_cents')::numeric <= 0 then
      return false;
    end if;
    if i < n - 1 then
      if s ->> 'ends_on' is null then return false; end if;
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
-- ON DELETE RESTRICT: deleting a schedule its camps still use would leave them
-- on whatever step happened to be materialized last. Take the camps off first.
alter table public.programs
  add column if not exists price_schedule_id uuid
    references public.price_schedules(id) on delete restrict,
  add column if not exists discounts_wait_through date;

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
  elsif tg_op = 'UPDATE' and old.price_schedule_id is not null then
    select s.steps into v_steps from price_schedules s where s.id = old.price_schedule_id;
    if v_steps is not null then
      new.price_cents := (v_steps -> (jsonb_array_length(v_steps) - 1) ->> 'price_cents')::int;
    end if;
    new.early_bird_price_cents        := null;
    new.early_bird_deadline           := null;
    new.discounts_wait_through        := null;
  elsif tg_op = 'INSERT' then
    new.discounts_wait_through        := null;
  end if;
  return new;
end;
$$;

drop trigger if exists programs_follow_price_schedule on public.programs;
create trigger programs_follow_price_schedule
  before insert or update of price_schedule_id, price_cents, early_bird_price_cents,
                             early_bird_deadline, early_bird_opt_out,
                             discounts_wait_through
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
create or replace function public.roll_price_schedules()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count int;
begin
  with due as (
    select p.id
      from programs p
      join price_schedules s on s.id = p.price_schedule_id
      join organizations o on o.id = p.organization_id
      cross join lateral price_schedule_fields(
        s.steps, (now() at time zone coalesce(o.timezone, 'UTC'))::date) f
     where p.price_cents is distinct from f.price_cents
        or p.early_bird_price_cents is distinct from f.early_bird_price_cents
        or p.early_bird_deadline is distinct from f.early_bird_deadline
  )
  update programs p
     set price_schedule_id = p.price_schedule_id
    from due
   where p.id = due.id;
  get diagnostics v_count = row_count;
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
