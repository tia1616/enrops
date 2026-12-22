-- Camp add-ons, chunk 2: how many places an early drop-off / late pickup week
-- has taken, counted the SAME way a camp's seats are (registration_holds_seat:
-- paid, a bank transfer clearing, or a checkout still in flight). A bought
-- add-on that was cancelled or didn't run holds nothing.
--
-- create-registration refuses a cart that would go over camp_addons.capacity;
-- the register page reads it to say "full" before a family gets that far.
-- Counts only, no names: readable signed-out, like program_full_flags.

begin;

create or replace function public.camp_addon_seat_counts(p_addon_ids uuid[])
returns table (camp_addon_id uuid, capacity integer, seats_taken integer)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select a.id,
         a.capacity,
         (count(ra.id) filter (where ra.status in ('pending', 'confirmed') and registration_holds_seat(r)))::integer
    from camp_addons a
    left join registration_addons ra on ra.camp_addon_id = a.id
    left join registrations r on r.id = ra.registration_id
   where a.id = any (p_addon_ids)
   group by a.id, a.capacity;
$$;

revoke all on function public.camp_addon_seat_counts(uuid[]) from public;
grant execute on function public.camp_addon_seat_counts(uuid[]) to anon, authenticated, service_role;

commit;
