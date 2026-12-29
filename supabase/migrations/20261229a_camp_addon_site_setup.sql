-- Camp add-ons: set it up ONCE, then tick the sites (Jessica, 2026-12-29:
-- "as few steps for me the admin as possible").
--
-- camp_addon_defaults  the business's usual time and weekly price, per kind
-- camp_addon_sites     which sites offer it (a tick), with that site's own
--                      time/price only where it differs
--
-- camp_addons stays what every reader (register page, checkout, emails,
-- rosters) already reads: one row per camp per kind. It is now WRITTEN ONLY by
-- sync_camp_addons below, whenever the usual, a tick, or a camp changes - so a
-- camp added next month at a ticked site has it with nobody doing anything.
-- Skipping one week goes through set_camp_addon_week_off.
--
-- WHICH CAMP OF THE DAY. Early drop-off goes on a camp with no other camp
-- BEFORE it that day, late pickup on one with no other camp AFTER it, so camps
-- running side by side (9:00-3:00 beside 12:30-3:30) each get theirs. A camp
-- the outer time doesn't fit (wrong side of camp, or more than 3 hours from
-- it: an 8:00 drop-off is not "early" for a 12:30 camp) doesn't get one. A camp
-- whose sign-ups run somewhere else neither gets one nor counts.
-- PRICE. The typed price is for a 5-day week; a camp pays per day it really
-- runs (derive_program_session_dates). Whole weeks cost exactly the typed
-- price; a part week is rounded to the dollar.
--
-- A bought add-on is only ever switched off, never deleted, and what a family
-- paid is frozen on registration_addons - nothing here touches either.

begin;

create table if not exists public.camp_addon_defaults (
  organization_id   uuid not null references public.organizations(id) on delete cascade,
  kind              text not null check (kind in ('early_dropoff', 'late_pickup')),
  outer_time        text not null check (public.camp_clock_time(outer_time) is not null),
  week_price_cents  integer not null check (week_price_cents between 100 and 100000),
  updated_at        timestamptz not null default now(),
  primary key (organization_id, kind)
);

create table if not exists public.camp_addon_sites (
  organization_id     uuid not null references public.organizations(id) on delete cascade,
  program_location_id uuid not null references public.program_locations(id) on delete cascade,
  kind                text not null check (kind in ('early_dropoff', 'late_pickup')),
  offered             boolean not null default true,
  -- null = the business's usual
  outer_time          text check (outer_time is null or public.camp_clock_time(outer_time) is not null),
  week_price_cents    integer check (week_price_cents between 100 and 100000),
  updated_at          timestamptz not null default now(),
  primary key (program_location_id, kind)
);
create index if not exists camp_addon_sites_org_idx on public.camp_addon_sites(organization_id);

alter table public.camp_addons add column if not exists week_off boolean not null default false;
-- The weekly price is capped at $1,000 where it is typed; a camp of several
-- weeks adds up to more.
alter table public.camp_addons drop constraint if exists camp_addons_price_cents_check;
alter table public.camp_addons add constraint camp_addons_price_cents_check check (price_cents > 0 and price_cents <= 1000000);

alter table public.camp_addon_defaults enable row level security;
alter table public.camp_addon_sites enable row level security;

drop policy if exists camp_addon_defaults_select on public.camp_addon_defaults;
create policy camp_addon_defaults_select on public.camp_addon_defaults
  for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists camp_addon_defaults_write on public.camp_addon_defaults;
create policy camp_addon_defaults_write on public.camp_addon_defaults
  for all to authenticated
  using (public.can_edit_org(organization_id)) with check (public.can_edit_org(organization_id));
drop policy if exists camp_addon_sites_select on public.camp_addon_sites;
create policy camp_addon_sites_select on public.camp_addon_sites
  for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists camp_addon_sites_write on public.camp_addon_sites;
create policy camp_addon_sites_write on public.camp_addon_sites
  for all to authenticated
  using (public.can_edit_org(organization_id)) with check (public.can_edit_org(organization_id));

revoke all on public.camp_addon_defaults, public.camp_addon_sites from anon, authenticated;
grant select, insert, update on public.camp_addon_defaults, public.camp_addon_sites to authenticated;
grant all on public.camp_addon_defaults, public.camp_addon_sites to service_role;

-- One writer: nobody writes camp_addons directly any more.
revoke insert, update, delete on public.camp_addons from authenticated;
revoke update (week_off) on public.camp_addons from authenticated;
drop policy if exists camp_addons_insert on public.camp_addons;
drop policy if exists camp_addons_update on public.camp_addons;
drop policy if exists camp_addons_delete on public.camp_addons;

-- ---------------------------------------------------------------------------
-- camp_addons_valid, plus: switching OFF is always allowed. A camp that lost
-- its hours or became a class must still be able to drop its add-on, and the
-- sync runs inside the camp's own save, which must never fail because of it.
-- ---------------------------------------------------------------------------
create or replace function public.tg_camp_addons_valid()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  p       record;
  v_start time;
  v_end   time;
begin
  if tg_op = 'UPDATE' then
    if new.program_id is distinct from old.program_id
       or new.organization_id is distinct from old.organization_id
       or new.kind is distinct from old.kind then
      raise exception 'an add-on''s camp and kind can''t be changed' using errcode = '42501';
    end if;
    if new.week_off then
      new.enabled := false;
    end if;
    if not new.enabled then
      new.updated_at := now();
      return new;
    end if;
  end if;

  select organization_id, class_days, start_time, end_time
    into p from programs where id = new.program_id;
  if p.organization_id is distinct from new.organization_id then
    raise exception 'add-on and camp must belong to one organization' using errcode = '42501';
  end if;
  if coalesce(cardinality(p.class_days), 0) = 0 then
    raise exception 'early drop-off and late pickup are for camps only' using errcode = '23514';
  end if;

  -- The camp's own time is the inner edge, always: early drop-off runs up to
  -- the moment camp starts, late pickup from the moment it ends.
  if camp_clock_time(p.start_time) is null or camp_clock_time(p.end_time) is null then
    raise exception 'give the camp a start and end time first' using errcode = '23514';
  end if;
  if new.kind = 'early_dropoff' then
    new.end_time := p.start_time;
  else
    new.start_time := p.end_time;
  end if;
  v_start := camp_clock_time(new.start_time);
  v_end   := camp_clock_time(new.end_time);
  if v_start is null or v_end is null or v_end <= v_start then
    raise exception '%', case when new.kind = 'early_dropoff'
      then format('early drop-off has to start before camp does (%s)', p.start_time)
      else format('late pickup has to end after camp does (%s)', p.end_time) end
      using errcode = '23514';
  end if;

  new.updated_at := now();
  return new;
end;
$$;
revoke all on function public.tg_camp_addons_valid() from public, anon, authenticated;

-- A site's tick belongs to that site's business.
create or replace function public.tg_camp_addon_sites_valid()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not exists (select 1 from program_locations l
                  where l.id = new.program_location_id and l.organization_id = new.organization_id) then
    raise exception 'site and business must match' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and (new.program_location_id is distinct from old.program_location_id
                           or new.organization_id is distinct from old.organization_id
                           or new.kind is distinct from old.kind) then
    raise exception 'a site tick can''t be moved' using errcode = '42501';
  end if;
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function public.tg_camp_addon_sites_valid() from public, anon, authenticated;
drop trigger if exists camp_addon_sites_valid on public.camp_addon_sites;
create trigger camp_addon_sites_valid before insert or update on public.camp_addon_sites
  for each row execute function public.tg_camp_addon_sites_valid();

-- ---------------------------------------------------------------------------
-- The one writer: make a site's upcoming camps match its ticks. Never raises
-- for a camp that doesn't fit; it just doesn't get the add-on.
-- ---------------------------------------------------------------------------
create or replace function public.camp_addons_wanted(p_org uuid, p_location uuid)
returns table (program_id uuid, kind text, start_time text, end_time text, price_cents integer)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with ticks as (
    select k.kind,
           coalesce(s.outer_time, d.outer_time)             as outer_time,
           coalesce(s.week_price_cents, d.week_price_cents) as week_cents
      from (values ('early_dropoff'), ('late_pickup')) k(kind)
      join camp_addon_sites s on s.program_location_id = p_location
                             and s.organization_id = p_org and s.kind = k.kind and s.offered
      left join camp_addon_defaults d on d.organization_id = p_org and d.kind = k.kind
  ), camps as (
    select p.id, p.first_session_date as f, coalesce(p.end_date, p.first_session_date) as e,
           p.start_time, p.end_time, p.class_days,
           camp_clock_time(p.start_time) as s_at, camp_clock_time(p.end_time) as e_at,
           cardinality(derive_program_session_dates(p.id)) as days
      from programs p
     where p.organization_id = p_org and p.program_location_id = p_location
       and coalesce(cardinality(p.class_days), 0) > 0
       and p.status is distinct from 'cancelled'
       and not coalesce(p.runs_own_registration, false)
       and p.first_session_date is not null
       and coalesce(p.end_date, p.first_session_date) >= current_date
  )
  select c.id, t.kind,
         case when t.kind = 'early_dropoff' then t.outer_time else c.end_time end,
         case when t.kind = 'early_dropoff' then c.start_time else t.outer_time end,
         least(1000000, case when c.days % 5 = 0 then t.week_cents * (c.days / 5)
                             else greatest(100, round(t.week_cents * c.days / 5.0 / 100.0)::integer * 100) end)
    from ticks t
    join camps c on t.outer_time is not null and t.week_cents is not null
                and c.s_at is not null and c.e_at is not null
                and coalesce(c.days, 0) > 0
   where case when t.kind = 'early_dropoff'
           then camp_clock_time(t.outer_time) < c.s_at
            and c.s_at - camp_clock_time(t.outer_time) <= interval '3 hours'
            and not exists (select 1 from camps o where o.f <= c.e and o.e >= c.f and o.class_days && c.class_days and o.e_at <= c.s_at)
           else camp_clock_time(t.outer_time) > c.e_at
            and camp_clock_time(t.outer_time) - c.e_at <= interval '3 hours'
            and not exists (select 1 from camps o where o.f <= c.e and o.e >= c.f and o.class_days && c.class_days and o.s_at >= c.e_at)
         end;
$$;
revoke all on function public.camp_addons_wanted(uuid, uuid) from public, anon, authenticated;
grant execute on function public.camp_addons_wanted(uuid, uuid) to service_role;

create or replace function public.sync_camp_addons(p_org uuid, p_location uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_org is null or p_location is null then return; end if;
  -- One sync per business at a time, so two saves can't undo each other. One
  -- lock for the whole business, always taken BEFORE any camp_addons row, so
  -- two saves can't each hold what the other needs.
  perform pg_advisory_xact_lock(hashtext('camp_addon_sync:' || p_org::text));

  insert into camp_addons (organization_id, program_id, kind, start_time, end_time, price_cents)
  select p_org, w.program_id, w.kind, w.start_time, w.end_time, w.price_cents
    from camp_addons_wanted(p_org, p_location) w
  on conflict (program_id, kind) do update
     set start_time = excluded.start_time, end_time = excluded.end_time,
         price_cents = excluded.price_cents, enabled = not camp_addons.week_off
   where (camp_addons.start_time, camp_addons.end_time, camp_addons.price_cents, camp_addons.enabled)
         is distinct from (excluded.start_time, excluded.end_time, excluded.price_cents, not camp_addons.week_off);

  update camp_addons a set enabled = false
    from programs p
   where p.id = a.program_id and a.enabled
     and p.organization_id = p_org and p.program_location_id = p_location
     and coalesce(p.end_date, p.first_session_date, current_date) >= current_date
     and not exists (select 1 from camp_addons_wanted(p_org, p_location) w where w.program_id = a.program_id and w.kind = a.kind);
end;
$$;
revoke all on function public.sync_camp_addons(uuid, uuid) from public, anon, authenticated;
grant execute on function public.sync_camp_addons(uuid, uuid) to service_role;

create or replace function public.tg_camp_addon_defaults_sync()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_loc uuid;
begin
  -- Before reading the list: a site being ticked right now must be in it.
  perform pg_advisory_xact_lock(hashtext('camp_addon_sync:' || new.organization_id::text));
  for v_loc in select distinct program_location_id from camp_addon_sites
                where organization_id = new.organization_id and offered order by 1 loop
    perform sync_camp_addons(new.organization_id, v_loc);
  end loop;
  return null;
end;
$$;
create or replace function public.tg_camp_addon_sites_sync()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform sync_camp_addons(new.organization_id, new.program_location_id);
  return null;
end;
$$;
-- Skip one week, or put it back. Returns whether the week is on afterwards:
-- putting it back runs the full check, so a camp that no longer fits stays off.
create or replace function public.set_camp_addon_week_off(p_addon uuid, p_off boolean)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_org uuid;
  v_loc uuid;
  v_on  boolean;
begin
  select a.organization_id, p.program_location_id into v_org, v_loc
    from camp_addons a join programs p on p.id = a.program_id where a.id = p_addon;
  if v_org is null or not public.can_edit_org(v_org) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtext('camp_addon_sync:' || v_org::text));
  update camp_addons set week_off = coalesce(p_off, false) where id = p_addon;
  perform sync_camp_addons(v_org, v_loc);
  select enabled into v_on from camp_addons where id = p_addon;
  return v_on;
end;
$$;
revoke all on function public.set_camp_addon_week_off(uuid, boolean) from public, anon;
grant execute on function public.set_camp_addon_week_off(uuid, boolean) to authenticated;

create or replace function public.tg_programs_sync_camp_addons()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op <> 'INSERT' and coalesce(cardinality(old.class_days), 0) > 0 then
    perform sync_camp_addons(old.organization_id, old.program_location_id);
  end if;
  if tg_op = 'INSERT' and coalesce(cardinality(new.class_days), 0) > 0 then
    perform sync_camp_addons(new.organization_id, new.program_location_id);
  elsif tg_op = 'UPDATE' and coalesce(cardinality(new.class_days), 0) > 0
    and (new.program_location_id is distinct from old.program_location_id
         or new.organization_id is distinct from old.organization_id
         or coalesce(cardinality(old.class_days), 0) = 0) then
    perform sync_camp_addons(new.organization_id, new.program_location_id);
  end if;
  -- A camp moved to no site at all: nothing covers it any more.
  if tg_op = 'UPDATE' and new.program_location_id is null and old.program_location_id is not null then
    update camp_addons set enabled = false where program_id = new.id and enabled;
  end if;
  return null;
end;
$$;
-- Deleting a camp takes its add-on rows with it, so take the lock first here too.
create or replace function public.tg_programs_delete_camp_addon_lock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(cardinality(old.class_days), 0) > 0 then
    perform pg_advisory_xact_lock(hashtext('camp_addon_sync:' || old.organization_id::text));
  end if;
  return old;
end;
$$;
-- A closed day at the site shortens the camp, so it changes the price.
create or replace function public.tg_program_locations_sync_camp_addons()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.closure_dates is distinct from old.closure_dates then
    perform sync_camp_addons(new.organization_id, new.id);
  end if;
  return null;
end;
$$;
revoke all on function public.tg_camp_addon_defaults_sync(), public.tg_camp_addon_sites_sync(),
  public.tg_programs_sync_camp_addons(), public.tg_programs_delete_camp_addon_lock(),
  public.tg_program_locations_sync_camp_addons() from public, anon, authenticated;

drop trigger if exists camp_addon_defaults_sync on public.camp_addon_defaults;
create trigger camp_addon_defaults_sync after insert or update on public.camp_addon_defaults
  for each row execute function public.tg_camp_addon_defaults_sync();
drop trigger if exists camp_addon_sites_sync on public.camp_addon_sites;
create trigger camp_addon_sites_sync after insert or update on public.camp_addon_sites
  for each row execute function public.tg_camp_addon_sites_sync();
drop trigger if exists programs_sync_camp_addons on public.programs;
create trigger programs_sync_camp_addons
  after insert or delete or update of first_session_date, end_date, session_count, class_days, start_time,
    end_time, program_location_id, status, runs_own_registration, organization_id
  on public.programs for each row execute function public.tg_programs_sync_camp_addons();
drop trigger if exists programs_delete_camp_addon_lock on public.programs;
create trigger programs_delete_camp_addon_lock before delete on public.programs
  for each row execute function public.tg_programs_delete_camp_addon_lock();
drop trigger if exists program_locations_sync_camp_addons on public.program_locations;
create trigger program_locations_sync_camp_addons after update of closure_dates on public.program_locations
  for each row execute function public.tg_program_locations_sync_camp_addons();

-- Add-ons switched on camp by camp before this existed have no tick behind
-- them: bring every such site in line now, so nothing sells that the screen
-- shows as off.
do $$
declare r record;
begin
  for r in select distinct p.organization_id, p.program_location_id
             from public.camp_addons a join public.programs p on p.id = a.program_id
            where p.program_location_id is not null loop
    perform public.sync_camp_addons(r.organization_id, r.program_location_id);
  end loop;
end $$;

commit;
