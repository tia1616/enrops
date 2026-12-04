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
-- existed, not merged yet), the OLDEST is reused: it is the one most likely to
-- carry the history, and the merge screen still offers the rest.
--
-- Server-only. create-registration calls it with the service role after it has
-- decided which family record the checkout belongs to. Browsers cannot call it:
-- it would answer "does this family have a child called X", which is not theirs
-- to ask.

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
     and private.student_dup_key(p_first, p_last) <> ''
     and private.student_dup_key(s.first_name, s.last_name)
         = private.student_dup_key(p_first, p_last)
   order by s.created_at, s.id
   limit 1
$$;

revoke all on function public.find_family_child(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.find_family_child(uuid, uuid, text, text) to service_role;
