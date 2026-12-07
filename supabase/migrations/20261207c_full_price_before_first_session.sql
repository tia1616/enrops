-- FULL PRICE STARTS BEFORE THE FIRST SESSION (2026-12-07)
--
-- Jessica's rule: a program can't be saved as Draft or Open if any of its
-- price steps, or its early bird, ends on or after its first session date.
-- Full price has to apply before the first session, for every camp, class and
-- camp-board session.
--
-- Why: "Half-day 2027 (same as summer)" (steps end Feb 21 and Apr 15) was put
-- on the Camas Feb 15 and Happy Valley Mar 22 camps, so they could never reach
-- full price. Those 4 were moved to their own schedules by hand on 2026-12-07
-- (prod data fix); this makes the mistake impossible to save again.
--
-- WHAT ENFORCES IT, AND EVERY WRITE PATH IT MEETS
--   programs       BEFORE INSERT/UPDATE trigger programs_price_steps_before_start.
--                  Named so it sorts AFTER programs_auto_price_schedule and
--                  programs_follow_price_schedule: it must see the schedule the
--                  auto-join picked and the early bird the schedule wrote.
--   price_schedules  no trigger of its own: editing a schedule's steps already
--                  re-saves every camp on it (tg_price_schedule_reprice_programs),
--                  so the programs trigger refuses the edit and names the camp.
--   auto-join      tg_programs_auto_price_schedule now only picks a schedule whose
--                  steps all end before the new camp's first session. Without
--                  this, creating a camp would fail over a schedule the operator
--                  never chose.
--   term early bird  apply_term_early_bird skips a class whose first session is on
--                  or before the term's deadline (reason 'starts_before_deadline')
--                  instead of failing the whole Apply. Like every other skip, it
--                  clears that class's early bird.
--   camp_sessions  same rule on the camp board table (non-cancelled rows).
--
-- Error code ENRPS = the publish gate's code; publishErrorMessage passes the
-- message straight to the operator. Statuses other than draft/open (cancelled,
-- closed) are not checked, nor is a program with no first session date yet, nor
-- one whose last day (end_date) has passed in the org's timezone - it sells
-- nothing more, and a reused schedule must stay editable.
--
-- Data at the time of writing: 0 programs or camp_sessions break the rule on
-- prod or staging once the 4 camps were moved (query in the closing report).

begin;

-- "$265" / "$265.50"; "Feb 15, 2027". One spelling each for both messages.
create or replace function public.fmt_price_step_cents(p_cents integer)
returns text language sql immutable set search_path to 'public', 'pg_temp' as $$
  select case when p_cents is null then ''
              when p_cents % 100 = 0 then '$' || (p_cents / 100)::text
              else '$' || to_char(p_cents / 100.0, 'FM999999990.00') end;
$$;

create or replace function public.fmt_price_step_date(p_date date)
returns text language sql stable set search_path to 'public', 'pg_temp' as $$
  select to_char(p_date, 'FMMon FMDD, YYYY');
$$;

-- The rule, in one place. Returns the sentence an operator reads, or NULL when
-- the program is fine. p_steps NULL = not on a schedule.
create or replace function public.full_price_before_start_problem(
  p_status text, p_first_session date, p_early_bird_deadline date,
  p_steps jsonb, p_schedule_name text, p_label text)
returns text
language plpgsql
stable
set search_path to 'public', 'pg_temp'
as $$
declare
  i int;
  v_end date;
begin
  if coalesce(p_status, 'open') not in ('draft', 'open', 'active') or p_first_session is null then
    return null;
  end if;
  -- Steps first, so a schedule's camp is told WHICH step, not just "early bird".
  if p_steps is not null and jsonb_typeof(p_steps) = 'array' then
    for i in 0 .. jsonb_array_length(p_steps) - 1 loop
      v_end := nullif(p_steps -> i ->> 'ends_on', '')::date;
      if v_end is not null and v_end >= p_first_session then
        return format(
          'Full price has to start before the first session. %s starts %s, but price step %s of the "%s" schedule (%s through %s) runs to or past that day. Move that step''s end date before %s, or use a schedule whose steps all end before then.',
          p_label, fmt_price_step_date(p_first_session), i + 1, p_schedule_name,
          fmt_price_step_cents((p_steps -> i ->> 'price_cents')::int),
          fmt_price_step_date(v_end), fmt_price_step_date(p_first_session));
      end if;
    end loop;
  end if;
  if p_early_bird_deadline is not null and p_early_bird_deadline >= p_first_session then
    return format(
      'Full price has to start before the first session. %s starts %s, but its early bird runs through %s. Move the early bird end date before %s, or turn the early bird off.',
      p_label, fmt_price_step_date(p_first_session), fmt_price_step_date(p_early_bird_deadline),
      fmt_price_step_date(p_first_session));
  end if;
  return null;
end;
$$;

create or replace function public.tg_programs_price_steps_before_start()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_steps jsonb;
  v_name  text;
  v_site  text;
  v_msg   text;
begin
  if coalesce(new.status, 'open') not in ('draft', 'open') or new.first_session_date is null then
    return new;
  end if;
  -- A program whose last day has passed sells nothing more. Without this, a
  -- schedule reused next year could never be edited while last year's camps
  -- are still Open: the edit re-saves every camp on it.
  if new.end_date is not null and new.end_date < (
       select (now() at time zone coalesce(o.timezone, 'UTC'))::date
         from organizations o where o.id = new.organization_id) then
    return new;
  end if;
  if new.price_schedule_id is not null then
    select s.steps, s.name into v_steps, v_name
      from price_schedules s where s.id = new.price_schedule_id;
  end if;
  select pl.name into v_site from program_locations pl where pl.id = new.program_location_id;
  v_msg := full_price_before_start_problem(
    new.status, new.first_session_date, new.early_bird_deadline, v_steps, v_name,
    '"' || coalesce(nullif(btrim(new.curriculum), ''), 'This program') || '"'
      || coalesce(' at ' || v_site, ''));
  if v_msg is not null then
    raise exception '%', v_msg using errcode = 'ENRPS';
  end if;
  return new;
end;
$$;

drop trigger if exists programs_price_steps_before_start on public.programs;
create trigger programs_price_steps_before_start
  before insert or update on public.programs
  for each row execute function public.tg_programs_price_steps_before_start();

create or replace function public.tg_camp_sessions_price_before_start()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_msg text;
begin
  if coalesce(new.status, 'active') = 'cancelled' then
    return new;
  end if;
  -- Already over: nothing left to sell (same reason as the programs trigger).
  if new.ends_on is not null and new.ends_on < (
       select (now() at time zone coalesce(o.timezone, 'UTC'))::date
         from organizations o where o.id = new.organization_id) then
    return new;
  end if;
  v_msg := full_price_before_start_problem(
    'active', new.starts_on, new.early_bird_deadline, null, null,
    '"' || coalesce(nullif(btrim(new.curriculum_name), ''), 'This camp') || '"'
      || coalesce(' at ' || new.location_name, ''));
  if v_msg is not null then
    raise exception '%', v_msg using errcode = 'ENRPS';
  end if;
  return new;
end;
$$;

drop trigger if exists camp_sessions_price_before_start on public.camp_sessions;
create trigger camp_sessions_price_before_start
  before insert or update on public.camp_sessions
  for each row execute function public.tg_camp_sessions_price_before_start();

-- Auto-join: same body as 20261202t plus the fit test.
create or replace function public.tg_programs_auto_price_schedule()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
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
  -- 20261207c: never a schedule that would leave this camp short of full price
  -- on its first day (programs_price_steps_before_start would refuse the save).
  select s.id into new.price_schedule_id
    from price_schedules s
   where s.organization_id = new.organization_id
     and s.auto_term = new.term
     and (s.auto_camp_length = 'any' or s.auto_camp_length = v_kind)
     and (new.first_session_date is null
          or not exists (
            select 1 from jsonb_array_elements(s.steps) e
             where nullif(e ->> 'ends_on', '') is not null
               and (e ->> 'ends_on')::date >= new.first_session_date))
   order by (s.auto_camp_length = 'any') asc
   limit 1;
  return new;
end;
$$;

-- Term early bird: same body as live (md5 17e52ad2... on both envs 2026-12-07)
-- plus first_session_date in target and the starts_before_deadline reason.
create or replace function public.apply_term_early_bird(p_org uuid, p_term text, p_discount_type text, p_discount_value numeric, p_deadline date, p_dry_run boolean default false)
 returns table(program_id uuid, curriculum text, site_name text, price_cents integer, early_bird_cents integer, skip_reason text, cleared boolean)
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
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
      p.early_bird_opt_out,
      p.first_session_date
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
        else coalesce(
               early_bird_skip_reason(
                 t.status, t.runs_own_registration, t.price_tier,
                 t.price, t.early_bird_opt_out, t.proposed),
               -- 20261207c: full price has to start before the first session
               -- (programs_price_steps_before_start would refuse the write).
               case when t.first_session_date is not null
                     and t.first_session_date <= p_deadline
                    then 'starts_before_deadline' end)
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
$function$;

-- Trigger functions and helpers are not an API surface.
revoke all on function public.tg_programs_price_steps_before_start() from public, anon, authenticated;
revoke all on function public.tg_camp_sessions_price_before_start() from public, anon, authenticated;
-- The rule itself is safe to call (pure, no table reads) and the CampPricing
-- screen does not call it; keep it off the anon API all the same.
revoke all on function public.full_price_before_start_problem(text, date, date, jsonb, text, text) from public, anon;
grant execute on function public.full_price_before_start_problem(text, date, date, jsonb, text, text) to authenticated, service_role;
revoke all on function public.fmt_price_step_cents(integer) from public, anon;
revoke all on function public.fmt_price_step_date(date) from public, anon;
grant execute on function public.fmt_price_step_cents(integer) to authenticated, service_role;
grant execute on function public.fmt_price_step_date(date) to authenticated, service_role;

commit;
