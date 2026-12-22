-- Camp add-ons, review fixes (chunk 2).
--
-- 1. NO CROSS-TENANT CENSUS. camp_addon_seat_counts returned exact counts for
--    any id, signed out - the hole 20260819a closed for camps. Counts are now
--    service-role only (create-registration); the register page gets
--    camp_addon_full_flags: (id, is_full) for SWITCHED-ON add-ons only, the
--    program_full_flags shape.
-- 2. NO OVERBOOKING RACE. create-registration counts long before it inserts;
--    two checkouts could both see 11 of 12. The insert itself now takes a lock
--    per add-on, recounts the same way, and refuses with 'addon_full'.
-- 3. A CHILD WITH A LIVE ADD-ON CAN'T BE MOVED to another camp
--    (move_registration rewrites program_id; the add-on would stay pinned to
--    the old camp). Refused with 'registration_has_addons' until the add-on is
--    dealt with.

begin;

revoke execute on function public.camp_addon_seat_counts(uuid[]) from anon, authenticated;

create or replace function public.camp_addon_full_flags(p_addon_ids uuid[])
returns table (camp_addon_id uuid, is_full boolean)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select s.camp_addon_id, s.seats_taken >= s.capacity
    from public.camp_addon_seat_counts(p_addon_ids) s
    join public.camp_addons a on a.id = s.camp_addon_id
   where a.enabled;
$$;
revoke all on function public.camp_addon_full_flags(uuid[]) from public;
grant execute on function public.camp_addon_full_flags(uuid[]) to anon, authenticated, service_role;

create or replace function public.tg_registration_addons_capacity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_cap integer;
  v_taken integer;
begin
  if new.status not in ('pending', 'confirmed') then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtext('camp_addon:' || new.camp_addon_id::text));
  select capacity, seats_taken into v_cap, v_taken
    from public.camp_addon_seat_counts(array[new.camp_addon_id]);
  if v_cap is not null and v_taken >= v_cap then
    raise exception 'addon_full' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.tg_registration_addons_capacity() from public, anon, authenticated;

drop trigger if exists registration_addons_capacity on public.registration_addons;
create trigger registration_addons_capacity
  before insert on public.registration_addons
  for each row execute function public.tg_registration_addons_capacity();

create or replace function public.tg_registrations_addon_move_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.program_id is distinct from old.program_id
     and exists (select 1 from public.registration_addons ra
                  where ra.registration_id = new.id
                    and ra.status in ('pending', 'confirmed')) then
    raise exception 'registration_has_addons' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.tg_registrations_addon_move_guard() from public, anon, authenticated;

drop trigger if exists registrations_addon_move_guard on public.registrations;
create trigger registrations_addon_move_guard
  before update of program_id on public.registrations
  for each row execute function public.tg_registrations_addon_move_guard();

commit;
