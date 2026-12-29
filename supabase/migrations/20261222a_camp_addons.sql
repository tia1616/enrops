-- Camp add-ons: early drop-off and late pickup, sold per child per camp week.
-- Spec: docs/specs/camp-addons.md. Chunk 1 = schema + operator setup; inert
-- until a camp has an enabled camp_addons row AND checkout (chunk 2) reads it.
--
-- camp_addons          what a camp offers (one row per camp per kind)
-- registration_addons  what a family bought (frozen price, run/refund status)
--
-- The add-on's money is folded into registrations.amount_cents by
-- create-registration (chunk 2), so every money reader stays correct; this
-- table only says WHICH part of that amount was an add-on.
-- Nothing here touches organizations columns (money guard).

begin;

-- ---------------------------------------------------------------------------
-- 1. What a camp offers
-- ---------------------------------------------------------------------------
create table if not exists public.camp_addons (
  id               uuid primary key default gen_random_uuid(),
  organization_id  uuid not null references public.organizations(id) on delete cascade,
  program_id       uuid not null references public.programs(id) on delete cascade,
  kind             text not null check (kind in ('early_dropoff', 'late_pickup')),
  -- Same text clock format as programs.start_time ("8:00 AM"); read through
  -- camp_clock_time() wherever a time is compared.
  start_time       text not null,
  end_time         text not null,
  price_cents      integer not null check (price_cents > 0 and price_cents <= 100000),
  capacity         integer not null default 12 check (capacity between 1 and 100),
  min_to_run       integer not null default 4 check (min_to_run >= 1),
  enabled          boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (program_id, kind),
  check (min_to_run <= capacity)
);

create index if not exists camp_addons_org_idx on public.camp_addons(organization_id);

-- A camp add-on belongs to its camp's business, is only for camps (not
-- classes), and its hours sit on the right side of the camp day. Once made,
-- its camp, business and kind never change (families may have bought it);
-- the operator changes price, hours, cap and on/off.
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
  -- the moment camp starts, late pickup from the moment it ends. The operator
  -- only chooses the outer edge, so an 8 AM drop-off can never be put on an
  -- afternoon camp. Readers still take the inner edge from the camp itself
  -- (a later change to the camp's hours moves it).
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

drop trigger if exists camp_addons_valid on public.camp_addons;
create trigger camp_addons_valid
  before insert or update on public.camp_addons
  for each row execute function public.tg_camp_addons_valid();
revoke all on function public.tg_camp_addons_valid() from public, anon, authenticated;

alter table public.camp_addons enable row level security;

-- The catalog (signed out) offers the add-ons of a camp, so an ENABLED add-on
-- is readable by anyone - it is a price and an hour range, like the camp.
-- Members see their own business's, on or off.
drop policy if exists camp_addons_select on public.camp_addons;
create policy camp_addons_select on public.camp_addons
  for select to anon, authenticated
  using (enabled or public.is_org_member(organization_id));
drop policy if exists camp_addons_insert on public.camp_addons;
create policy camp_addons_insert on public.camp_addons
  for insert to authenticated with check (public.can_edit_org(organization_id));
drop policy if exists camp_addons_update on public.camp_addons;
create policy camp_addons_update on public.camp_addons
  for update to authenticated
  using (public.can_edit_org(organization_id))
  with check (public.can_edit_org(organization_id));
drop policy if exists camp_addons_delete on public.camp_addons;
create policy camp_addons_delete on public.camp_addons
  for delete to authenticated using (public.can_edit_org(organization_id));

revoke all on public.camp_addons from anon, authenticated;
grant select on public.camp_addons to anon, authenticated;
grant insert, update, delete on public.camp_addons to authenticated;
grant all on public.camp_addons to service_role;

-- ---------------------------------------------------------------------------
-- 2. What a family bought
-- ---------------------------------------------------------------------------
create table if not exists public.registration_addons (
  id                 uuid primary key default gen_random_uuid(),
  organization_id    uuid not null references public.organizations(id) on delete cascade,
  registration_id    uuid not null references public.registrations(id) on delete cascade,
  -- restrict: an add-on a family bought can be switched off, never deleted.
  camp_addon_id      uuid not null references public.camp_addons(id) on delete restrict,
  -- What the family paid for it, frozen at checkout. Included in
  -- registrations.amount_cents; this is the part to refund if it doesn't run.
  price_cents        integer not null check (price_cents >= 0),
  status             text not null default 'pending'
                       check (status in ('pending', 'confirmed', 'not_running', 'cancelled')),
  status_changed_at  timestamptz,
  refund_id          uuid references public.refunds(id) on delete set null,
  created_at         timestamptz not null default now(),
  unique (registration_id, camp_addon_id)
);

create index if not exists registration_addons_org_idx on public.registration_addons(organization_id);
create index if not exists registration_addons_addon_idx on public.registration_addons(camp_addon_id);

create or replace function public.tg_registration_addons_valid()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_reg_org  uuid;
  v_reg_prog uuid;
  v_add_org  uuid;
  v_add_prog uuid;
begin
  if tg_op = 'UPDATE' then
    if new.registration_id is distinct from old.registration_id
       or new.camp_addon_id is distinct from old.camp_addon_id
       or new.organization_id is distinct from old.organization_id
       or new.price_cents is distinct from old.price_cents then
      raise exception 'a bought add-on''s registration, add-on and price can''t be changed' using errcode = '42501';
    end if;
    if new.status is distinct from old.status then
      new.status_changed_at := now();
    end if;
    return new;
  end if;

  select organization_id, program_id into v_reg_org, v_reg_prog
    from registrations where id = new.registration_id;
  select organization_id, program_id into v_add_org, v_add_prog
    from camp_addons where id = new.camp_addon_id;
  if v_reg_org is distinct from new.organization_id or v_add_org is distinct from new.organization_id then
    raise exception 'add-on, registration and business must match' using errcode = '42501';
  end if;
  if v_reg_prog is distinct from v_add_prog then
    raise exception 'an add-on can only be bought with its own camp' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists registration_addons_valid on public.registration_addons;
create trigger registration_addons_valid
  before insert or update on public.registration_addons
  for each row execute function public.tg_registration_addons_valid();
revoke all on function public.tg_registration_addons_valid() from public, anon, authenticated;

alter table public.registration_addons enable row level security;

-- Visible exactly when its registration is visible to the reader (parents,
-- members, assigned instructors and subs - registrations' own policies decide).
-- Written only by the server (checkout, the 14-day run, refunds).
drop policy if exists registration_addons_select on public.registration_addons;
create policy registration_addons_select on public.registration_addons
  for select to authenticated
  using (exists (select 1 from public.registrations r where r.id = registration_addons.registration_id));

revoke all on public.registration_addons from anon, authenticated;
grant select on public.registration_addons to authenticated;
grant all on public.registration_addons to service_role;

-- An instructor (not a member) still sees an add-on switched off after
-- families bought it, for the children on their roster: visible whenever one
-- of its purchases is (registration_addons' own policy, which defers to
-- registrations'). Separate policy so anon's never runs the subquery.
drop policy if exists camp_addons_select_bought on public.camp_addons;
create policy camp_addons_select_bought on public.camp_addons
  for select to authenticated
  using (exists (select 1 from public.registration_addons ra where ra.camp_addon_id = camp_addons.id));

commit;
