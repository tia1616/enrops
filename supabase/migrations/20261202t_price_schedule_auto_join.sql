-- 20261202t: a camp price schedule can say which NEW camps it applies to.
--
-- Jessica, 12/2 eyeball: "set the pricing as standard for all camps like this
-- so I don't have to go one by one". A schedule may carry a rule: a term plus
-- a camp length (half-day, full-day or any). Every camp CREATED afterwards in
-- that term, running 2+ days, at that length, with no schedule of its own,
-- starts on the schedule. It is a database rule so every way a camp is
-- created gets it. One exception: duplicate_program ("copy to another term")
-- does not copy class_days, so a copy arrives as a class and is skipped; it
-- keeps the price it was copied at until she puts it on a schedule.
--
-- What it never does:
--   * touch an existing camp (INSERT only; the editor ticks the existing ones
--     on screen, where she can see and untick them before saving);
--   * catch a one-day camp. No-school days are one-day camps (prod 12/2: every
--     no-school day camp has one class day) and Jessica, 12/1: summer prices
--     must never touch spring break or no-school days;
--   * cross organizations (the schedule must be the camp's own business).
--
-- Half-day = under 5 hours a day. Prod 12/2: J2S half-days run 2-3 hours,
-- full days 6.
--
-- Deploy order: after 20261201a (table) and 20261202a (camp_clock_time).
-- Additive and inert until a schedule has a rule.

alter table public.price_schedules
  add column if not exists auto_term text,
  add column if not exists auto_camp_length text;

alter table public.price_schedules
  drop constraint if exists price_schedules_auto_rule_valid;
alter table public.price_schedules
  add constraint price_schedules_auto_rule_valid check (
    (auto_term is null and auto_camp_length is null)
    or (btrim(auto_term) <> '' and auto_camp_length in ('half_day', 'full_day', 'any'))
  );

-- One rule per term and length, so a new camp never has two equal claims.
create unique index if not exists price_schedules_auto_rule_uniq
  on public.price_schedules (organization_id, auto_term, auto_camp_length)
  where auto_term is not null;

-- 'half_day' / 'full_day', or NULL when the times can't be read.
create or replace function public.camp_length_kind(p_start text, p_end text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when camp_clock_time(p_start) is null or camp_clock_time(p_end) is null
      or camp_clock_time(p_end) <= camp_clock_time(p_start) then null
    when camp_clock_time(p_end) - camp_clock_time(p_start) < interval '5 hours' then 'half_day'
    else 'full_day'
  end;
$$;

create or replace function public.tg_programs_auto_price_schedule()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_kind text;
begin
  if new.price_schedule_id is not null
     or new.term is null
     or new.class_days is null
     or cardinality(new.class_days) < 2 then
    return new;
  end if;
  v_kind := camp_length_kind(new.start_time, new.end_time);
  -- A specific length beats 'any'; the unique index makes each pick single.
  select s.id into new.price_schedule_id
    from price_schedules s
   where s.organization_id = new.organization_id
     and s.auto_term = new.term
     and (s.auto_camp_length = 'any' or s.auto_camp_length = v_kind)
   order by (s.auto_camp_length = 'any') asc
   limit 1;
  return new;
end;
$$;

revoke all on function public.tg_programs_auto_price_schedule() from public, anon, authenticated;

-- Name sorts BEFORE programs_follow_price_schedule, and Postgres runs BEFORE
-- triggers in name order: the schedule is set first, then followed in the
-- same insert.
drop trigger if exists programs_auto_price_schedule on public.programs;
create trigger programs_auto_price_schedule
  before insert on public.programs
  for each row execute function public.tg_programs_auto_price_schedule();
