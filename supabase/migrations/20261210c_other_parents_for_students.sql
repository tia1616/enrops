-- Who else gets a child's class emails: every OTHER adult on file for that child.
-- Jessica 2026-12-10: "emails should go to both parents."
--
-- Three sources, one row per (child, address):
--   guardian  the second parent or guardian the family typed in (student_contacts)
--   login     another parent the family gave their own login (student_parents)
--   owner     the child's own account holder, for a class the OTHER parent booked
-- The caller drops whichever address the email is already going to.
--
-- These emails say where a child is and when, so every doubt ends in NO EMAIL.
-- Never returned:
--   1. Any typed contact, when this child or a sibling has ANYONE on a
--      do-not-release list. Names cannot settle who is who: lists hold "Mike" or
--      "biological father" while the contact says "Michael Smith". Siblings
--      count because a guest checkout files the same child twice and only one
--      copy has the list. Such a family's second parent needs a login, which is
--      the family saying yes to that person by name. A login parent is still
--      dropped if any word of their name is on a list. The account holder, only
--      on an exact match: relatives share their surname.
--   2. A parent whose login the family took away or turned down, for this child
--      or a sibling, by address or by name: their typed contact can carry a
--      different address. A login given again for THIS child clears it.
--   3. Anyone who marked one of these emails as spam.
--   4. A placeholder import address, or one that is not an address.
--   5. A typed contact who is the account holder or login parent again, at a
--      second address. They already get it once.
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
      left join public.parents own on own.id = k.parent_id
     -- not the account holder typing themselves in: they are judged as the owner
     where lower(btrim(sc.email)) is distinct from lower(btrim(own.email))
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
  ),
  -- One row per (child, do-not-release person), siblings' lists included.
  listed as (
    select k.id as student_id, lower(btrim(dn.email)) as email,
           array_remove(regexp_split_to_array(
             lower(coalesce(dn.first_name, '') || ' ' || coalesce(dn.last_name, '')), '[^[:alnum:]]+'), '') as words
      from kids k
      join public.students sib
        on sib.id = k.id
        or (sib.parent_id = k.parent_id and sib.organization_id = p_org_id)
      join public.student_contacts dn on dn.student_id = sib.id and dn.role = 'do_not_release'
  ),
  -- By ADDRESS: one person can be on file under two names. If any of them looks
  -- like someone listed, that address gets nothing.
  blocked as (
    select a.student_id, a.email
      from adults a
      join listed l on l.student_id = a.student_id
       -- (a typed contact who is also the login parent is judged as one)
       and (not exists (select 1 from adults me
                         where me.student_id = a.student_id and me.email = a.email and me.can_sign_in)
            or l.email = a.email
            or l.words && array_remove(regexp_split_to_array(
                 lower(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')), '[^[:alnum:]]+'), ''))
     where not a.is_owner
    union
    select a.student_id, a.email
      from adults a
      join public.students sib on sib.parent_id = a.parent_id and sib.organization_id = p_org_id
     where a.is_owner
       and private.on_do_not_release(sib.id, a.first_name, a.last_name, a.email)
    union
    -- The login the family ended or turned down, and has not given again.
    select a.student_id, a.email
      from adults a
      join kids k on k.id = a.student_id
      join public.students sib
        on sib.id = k.id
        or (sib.parent_id = k.parent_id and sib.organization_id = p_org_id)
      join public.student_parents gone on gone.student_id = sib.id and gone.removed_at is not null
      left join public.parents gp on gp.id = gone.parent_id
     where not a.is_owner
       and (lower(btrim(gone.invited_email)) = a.email
            or lower(btrim(gp.email)) = a.email
            or (private.norm_person_name(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')) <> ''
                and private.norm_person_name(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')) in (
                  private.norm_person_name(coalesce(gone.invited_first_name, '') || ' ' || coalesce(gone.invited_last_name, '')),
                  private.norm_person_name(coalesce(gp.first_name, '') || ' ' || coalesce(gp.last_name, '')))))
       and not exists (
         select 1 from public.student_parents cur
          where cur.student_id = a.student_id and cur.removed_at is null
            and (lower(btrim(cur.invited_email)) = a.email or cur.parent_id in (gone.parent_id, a.parent_id)))
    union
    select a.student_id, a.email
      from adults a
      join public.automation_run_recipients rr
        on rr.organization_id = p_org_id and lower(btrim(rr.email)) = a.email and rr.complained_at is not null
     where not a.is_owner
  )
  select distinct on (a.student_id, a.email)
         a.student_id, a.email, btrim(a.first_name), a.parent_id, a.can_sign_in
    from adults a
   where a.email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'
     and a.email not like '%@import.local'
     and not exists (select 1 from blocked b where b.student_id = a.student_id and b.email = a.email)
     and (a.can_sign_in or not exists (
       -- the same person, already in the list under their own account
       select 1
         from (select k.id as student_id, k.parent_id from kids k
               union all
               select sp.student_id, sp.parent_id from public.student_parents sp
                where sp.student_id = a.student_id and sp.accepted_at is not null and sp.removed_at is null) acct
         join public.parents ap on ap.id = acct.parent_id
        where acct.student_id = a.student_id
          and lower(btrim(ap.email)) <> a.email
          and ap.email not ilike '%@import.local'
          and nullif(btrim(a.first_name), '') is not null and nullif(btrim(a.last_name), '') is not null
          and private.norm_person_name(coalesce(ap.first_name, '') || ' ' || coalesce(ap.last_name, ''))
            = private.norm_person_name(a.first_name || ' ' || a.last_name)))
   order by a.student_id, a.email, a.can_sign_in desc, a.parent_id nulls last
$$;

revoke all on function public.other_parents_for_students(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.other_parents_for_students(uuid, uuid[]) to service_role;

commit;
