-- Who else gets a child's class emails: every OTHER adult on file for that child.
-- Jessica 2026-12-10: "emails should go to both parents."
--
-- Three sources, one row per (child, address):
--   guardian  the second parent or guardian the family typed in (student_contacts)
--   login     another parent the family gave their own login (student_parents)
--   owner     the child's own account holder, for a class the OTHER parent booked
-- The caller drops whichever address the email is already going to.
--
-- NEVER returned: anyone on the child's do-not-release list, a placeholder
-- import address, an address that is not an email, or a parent whose login the
-- family took away (their contact row can outlive the login).
--
-- can_sign_in = the Photos tab works for them, so an email that is only a link
-- into the portal may be sent to them.
--
-- service_role only: it returns family email addresses.
begin;

create or replace function public.other_parents_for_students(p_org_id uuid, p_student_ids uuid[])
returns table (student_id uuid, email text, first_name text, parent_id uuid, can_sign_in boolean)
language sql stable security definer set search_path to 'public', 'pg_temp'
as $$
  with kids as (
    select s.id, s.parent_id, s.added_by_guest_checkout
      from public.students s
     where s.id = any(p_student_ids) and s.organization_id = p_org_id
  ),
  adults as (
    select k.id as student_id, lower(btrim(sc.email)) as email, sc.first_name, sc.last_name,
           null::uuid as parent_id, false as can_sign_in, false as is_owner
      from kids k
      join public.student_contacts sc on sc.student_id = k.id and sc.role = 'guardian'
    union all
    select k.id, lower(btrim(p.email)), p.first_name, p.last_name, p.id, true, false
      from kids k
      join public.student_parents sp on sp.student_id = k.id
       and sp.accepted_at is not null and sp.removed_at is null
      join public.parents p on p.id = sp.parent_id
    union all
    select k.id, lower(btrim(p.email)), p.first_name, p.last_name, p.id, true, true
      from kids k
      join public.parents p on p.id = k.parent_id
     where not k.added_by_guest_checkout
  )
  select distinct on (a.student_id, a.email)
         a.student_id, a.email, btrim(a.first_name), a.parent_id, a.can_sign_in
    from adults a
   where a.email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'
     and a.email not like '%@import.local'
     and not private.on_do_not_release(a.student_id, a.first_name, a.last_name, a.email)
     and (a.is_owner or not exists (
       select 1 from public.student_parents gone
         left join public.parents gp on gp.id = gone.parent_id
        where gone.student_id = a.student_id and gone.removed_at is not null
          and (gone.invited_email = a.email or lower(btrim(gp.email)) = a.email)
          and not exists (
            select 1 from public.student_parents cur
             where cur.student_id = gone.student_id and cur.removed_at is null
               and (cur.invited_email = a.email or cur.parent_id = gone.parent_id))))
   order by a.student_id, a.email, a.can_sign_in desc, a.parent_id nulls last
$$;

revoke all on function public.other_parents_for_students(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.other_parents_for_students(uuid, uuid[]) to service_role;

commit;
