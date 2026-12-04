-- Checkout recognizes a returning child (2026-12-04).
--
-- create-registration used to insert a NEW students row on every checkout, so a
-- family who came back made a second record for the same child (the merge tool,
-- 20261204a, cleans those up). This is the other half: before inserting, the
-- checkout asks "does this family already have a child with this name here?"
-- and reuses that record.
--
-- "Same child" is the merge tool's rule, private.student_dup_key: same business,
-- same family record, same first + last name with case and spacing ignored. One
-- definition, so the checkout never treats as "the same child" a pair the merge
-- screen would call different, or the reverse. Jessica, 2026-12-04: a family
-- does not give two children the same full name, so a name match IS the child.
--
-- If the family already has more than one record for that name (made before this
-- existed, not merged yet), the one reused is the one the checkout's "your
-- children" picker shows for that child (src/lib/savedFamily.js
-- pickSavedChildren): a record with a confirmed registration first, then the
-- newest. Two different answers would put a typed child and a picked child on
-- different records, and the "already in this class" check would look at the
-- wrong one. The merge screen still offers the rest.
--
-- Server-only, and only for a SIGNED-IN family: create-registration calls it
-- with the service role for the record that login owns. A guest's child is
-- never matched (a stranger can know an email and a child's name). Browsers
-- cannot call it: it would answer "does this family have a child called X".
--
-- A RECORD A GUEST ADDED TO SOMEONE ELSE'S FAMILY IS NEVER REUSED AUTOMATICALLY.
-- A guest checkout files its child under the family record carrying the typed
-- email - which may not be the guest's. A stranger who knows a parent's email and
-- their child's name can therefore create "Maya Smith" under that family, with
-- themselves as pickup. If that record were then matched here, or offered in the
-- signed-in family's "your children" picker, the real parent's paid registration
-- would land on a child whose pickup list the stranger wrote. So such a record is
-- marked (create-registration sets added_by_guest_checkout when a guest's child
-- is filed under a family record that ALREADY existed) and is skipped here and by
-- the picker. It stays where it is - nothing is erased - for a person to look at
-- on the merge screen. A family's own first checkout (a new family record made in
-- the same request) is not marked: nobody else's record was involved.
--
-- Existing rows default to false: before this branch there was no "your
-- children" picker or name matching, so no record could have been planted to be
-- reused.

alter table public.students
  add column if not exists added_by_guest_checkout boolean not null default false;

comment on column public.students.added_by_guest_checkout is
  'True when a guest (not signed in) checkout filed this child under a family record that already existed. Never auto-matched or offered as a saved child; see 20261204b.';

create or replace function public.find_family_child(
  p_parent_id uuid,
  p_org_id uuid,
  p_first text,
  p_last text
)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select s.id
    from public.students s
   where p_parent_id is not null
     and p_org_id is not null
     and s.parent_id = p_parent_id
     and s.organization_id = p_org_id
     and not s.added_by_guest_checkout
     and private.student_dup_key(p_first, p_last) <> ''
     and private.student_dup_key(s.first_name, s.last_name)
         = private.student_dup_key(p_first, p_last)
   order by exists (
              select 1 from public.registrations r
               where r.student_id = s.id and r.status = 'confirmed'
            ) desc,
            s.created_at desc,
            s.id
   limit 1
$$;

revoke all on function public.find_family_child(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.find_family_child(uuid, uuid, text, text) to service_role;
