-- 20261210a: the other parent's own login.
--
-- A second parent can be invited to a child's family page. They get their OWN
-- parents row and login; student_parents says which children they may see. The
-- child still has ONE record and one owning parent (students.parent_id).
--
-- What the other parent gets: read the child, change who picks them up and how
-- they leave, register them (as their own order, on their own card), and see
-- their classes. What they never get: the first parent's payments and credits,
-- the do-not-release list, or the power to invite or remove anyone.
--
-- current_parent_id() is deliberately NOT widened: ~16 policies (money, waivers,
-- credits) hang off it. Access is added one door at a time below.
--
-- Nobody already on file is given access by this. A guardian typed at checkout
-- is a phone number, not consent: the owning parent has to invite them.

begin;

create table if not exists public.student_parents (
  id                   uuid primary key default gen_random_uuid(),
  student_id           uuid not null references public.students(id) on delete cascade,
  organization_id      uuid not null references public.organizations(id) on delete cascade,
  -- null until they sign in with the invited email
  parent_id            uuid references public.parents(id) on delete cascade,
  invited_email        text not null check (invited_email = lower(btrim(invited_email)) and invited_email <> ''),
  invited_first_name   text not null,
  invited_last_name    text not null,
  invited_by_parent_id uuid references public.parents(id) on delete set null,
  -- set when asked for at checkout: the invite is emailed only once this is paid
  registration_id      uuid references public.registrations(id) on delete set null,
  -- the invite is live only once sent_at is set (claim_parent_record ignores it before)
  sent_at              timestamptz,
  accepted_at          timestamptz,
  removed_at           timestamptz,
  removed_by           uuid,
  created_at           timestamptz not null default now()
);

create unique index if not exists student_parents_one_invite
  on public.student_parents (student_id, invited_email) where removed_at is null;
create unique index if not exists student_parents_one_link
  on public.student_parents (student_id, parent_id) where removed_at is null and parent_id is not null;
create index if not exists student_parents_parent on public.student_parents (parent_id) where removed_at is null;
create index if not exists student_parents_email on public.student_parents (invited_email) where removed_at is null;
create index if not exists student_parents_registration on public.student_parents (registration_id);

alter table public.student_parents enable row level security;
revoke all on public.student_parents from anon, authenticated;
grant select on public.student_parents to authenticated;
grant all on public.student_parents to service_role;

drop policy if exists student_parents_owner_read on public.student_parents;
create policy student_parents_owner_read on public.student_parents for select to authenticated
  using (exists (select 1 from public.students s
                  where s.id = student_parents.student_id and s.parent_id = public.current_parent_id()));
drop policy if exists student_parents_self_read on public.student_parents;
create policy student_parents_self_read on public.student_parents for select to authenticated
  using (parent_id = public.current_parent_id());
drop policy if exists student_parents_member_read on public.student_parents;
create policy student_parents_member_read on public.student_parents for select to authenticated
  using (public.is_org_member(organization_id) or public.is_platform_admin());

-- The children shared with the signed-in parent. SECURITY DEFINER so the
-- students policy below cannot recurse through student_parents' own policy.
create or replace function private.my_shared_student_ids()
returns setof uuid language sql stable security definer set search_path to 'public', 'pg_temp'
as $$
  select sp.student_id from public.student_parents sp
   where sp.parent_id = public.current_parent_id()
     and sp.accepted_at is not null and sp.removed_at is null
$$;
revoke all on function private.my_shared_student_ids() from public, anon;
grant execute on function private.my_shared_student_ids() to authenticated;

-- Owner or active other parent, for the signed-in caller.
create or replace function public.parent_can_manage_student(p_student_id uuid)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp'
as $$
  select exists (select 1 from public.students s
                  where s.id = p_student_id and s.parent_id = public.current_parent_id())
      or p_student_id in (select private.my_shared_student_ids())
$$;
revoke all on function public.parent_can_manage_student(uuid) from public, anon;
grant execute on function public.parent_can_manage_student(uuid) to authenticated, service_role;

drop policy if exists parents_see_shared_students on public.students;
create policy parents_see_shared_students on public.students for select to authenticated
  using (id in (select private.my_shared_student_ids()));

-- The pickup list ONLY, because that is the list they edit. Not do-not-release
-- (it can name the other parent's own family) and not the second guardian (it can
-- be the first parent's new partner, with their phone and email).
drop policy if exists student_contacts_shared_parent_read on public.student_contacts;
create policy student_contacts_shared_parent_read on public.student_contacts for select to authenticated
  using (role = 'authorized_pickup' and student_id in (select private.my_shared_student_ids()));

-- Is this person (by name) on the child's do-not-release list?
create or replace function private.on_do_not_release(p_student_id uuid, p_first text, p_last text, p_email text default null)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp'
as $$
  select exists (
    select 1 from public.student_contacts sc
     where sc.student_id = p_student_id and sc.role = 'do_not_release'
       and ((private.norm_person_name(coalesce(sc.first_name,'') || ' ' || coalesce(sc.last_name,'')) <> ''
             and private.norm_person_name(coalesce(sc.first_name,'') || ' ' || coalesce(sc.last_name,''))
               = private.norm_person_name(coalesce(p_first,'') || ' ' || coalesce(p_last,'')))
         or (nullif(btrim(p_email), '') is not null and lower(btrim(sc.email)) = lower(btrim(p_email)))))
$$;
revoke all on function private.on_do_not_release(uuid, text, text, text) from public, anon, authenticated;
grant execute on function private.on_do_not_release(uuid, text, text, text) to service_role;

-- ---- inviting -------------------------------------------------------------
-- Owning parent only. Called by the family-access edge function AS the parent;
-- it then sends the email and stamps sent_at. Returns the invite's id.
-- PF0xx sentences are written to a parent and shown as they are.
create or replace function public.invite_student_parent(p_student_id uuid, p_first_name text, p_last_name text, p_email text)
returns uuid language plpgsql security definer set search_path to 'public', 'pg_temp'
as $$
declare
  v_me    uuid := public.current_parent_id();
  v_kid   public.students%rowtype;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_first text := btrim(coalesce(p_first_name, ''));
  v_last  text := btrim(coalesce(p_last_name, ''));
  v_id    uuid;
begin
  select * into v_kid from public.students where id = p_student_id;
  if v_me is null or not found or v_kid.parent_id is distinct from v_me or v_kid.organization_id is null then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  -- A parent can add a child at any business; only one really enrolled there may
  -- send email in that business's name.
  if not exists (select 1 from public.registrations r
                  where r.student_id = p_student_id and r.organization_id = v_kid.organization_id
                    and r.status = 'confirmed') then
    raise exception 'You can give someone a login once your child is registered for a class.' using errcode = 'PF001';
  end if;
  -- And one login cannot send them without end (removing an invite and adding it
  -- again makes a new row).
  if (select count(*) from public.student_parents sp
       where sp.invited_by_parent_id = v_me and sp.sent_at is not null and sp.created_at > now() - interval '1 day') >= 10 then
    raise exception 'That is a lot of invites for one day. Please try again tomorrow.' using errcode = 'PF001';
  end if;
  if v_first = '' or v_last = '' then
    raise exception 'Add their first and last name.' using errcode = 'PF001';
  end if;
  if v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then
    raise exception 'That email address does not look right. Please check it, for example name@gmail.com.' using errcode = 'PF001';
  end if;
  if exists (select 1 from public.parents p where p.id = v_me and lower(btrim(p.email)) = v_email)
     or exists (select 1 from auth.users u where u.id = auth.uid() and lower(u.email) = v_email) then
    raise exception 'That is your own email. Use the other parent''s email.' using errcode = 'PF001';
  end if;
  if private.on_do_not_release(p_student_id, v_first, v_last, v_email) then
    raise exception 'That person is on the do-not-release list, so they can''t have a login.' using errcode = 'PF001';
  end if;

  insert into public.student_parents
    (student_id, organization_id, invited_email, invited_first_name, invited_last_name, invited_by_parent_id)
  values (p_student_id, v_kid.organization_id, v_email, v_first, v_last, v_me)
  on conflict (student_id, invited_email) where removed_at is null
  do update set invited_first_name = excluded.invited_first_name,
                invited_last_name  = excluded.invited_last_name
        where student_parents.accepted_at is null
  returning id into v_id;
  if v_id is null then
    raise exception 'They already have a login for this child.' using errcode = 'PF001';
  end if;
  -- A child a guest filed under this family is hidden at checkout because the
  -- guest may not have been them. The family, signed in, has just said this child
  -- is theirs; left marked, the other parent would end up making a second record.
  update public.students set added_by_guest_checkout = false
   where id = p_student_id and added_by_guest_checkout;
  return v_id;
end $$;
revoke all on function public.invite_student_parent(uuid, text, text, text) from public, anon;
grant execute on function public.invite_student_parent(uuid, text, text, text) to authenticated;

-- The owning parent, or the provider's owner/admin/staff.
create or replace function public.remove_student_parent(p_id uuid)
returns void language plpgsql security definer set search_path to 'public', 'pg_temp'
as $$
declare
  v_row public.student_parents%rowtype;
begin
  select * into v_row from public.student_parents where id = p_id;
  if not found or not (
    public.can_edit_org(v_row.organization_id) or public.is_platform_admin()
    or exists (select 1 from public.students s
                where s.id = v_row.student_id and s.parent_id = public.current_parent_id())
  ) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  update public.student_parents set removed_at = now(), removed_by = auth.uid()
   where id = p_id and removed_at is null;
end $$;
revoke all on function public.remove_student_parent(uuid) from public, anon;
grant execute on function public.remove_student_parent(uuid) to authenticated;

-- Added to the do-not-release list: their access to that child ends at once.
create or replace function public.student_parents_end_on_do_not_release()
returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp'
as $$
begin
  if new.role = 'do_not_release' then
    update public.student_parents sp set removed_at = now(), removed_by = auth.uid()
     where sp.student_id = new.student_id and sp.removed_at is null
       and (private.on_do_not_release(sp.student_id, sp.invited_first_name, sp.invited_last_name, sp.invited_email)
            or exists (select 1 from public.parents p where p.id = sp.parent_id
                        and private.on_do_not_release(sp.student_id, p.first_name, p.last_name, p.email)));
  end if;
  return null;
end $$;
revoke all on function public.student_parents_end_on_do_not_release() from public, anon, authenticated;
drop trigger if exists student_contacts_end_other_parent on public.student_contacts;
create trigger student_contacts_end_other_parent
  after insert or update on public.student_contacts
  for each row execute function public.student_parents_end_on_do_not_release();

-- Merging duplicate children logs a student_merges row just before the copy is
-- deleted. Carry the other parent's access across, or the delete would drop it.
create or replace function public.student_parents_follow_merge()
returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp'
as $$
begin
  -- An unanswered invite on the kept record gives way to a login already in use
  -- on the copy for the same email, or the delete would take the login with it.
  update public.student_parents k set removed_at = now()
   where k.student_id = new.kept_student_id and k.removed_at is null and k.accepted_at is null
     and exists (select 1 from public.student_parents sp
                  where sp.student_id = new.merged_student_id and sp.removed_at is null
                    and sp.accepted_at is not null and sp.invited_email = k.invited_email);
  update public.student_parents sp set student_id = new.kept_student_id
   where sp.student_id = new.merged_student_id
     and not exists (
       select 1 from public.student_parents k
        where k.student_id = new.kept_student_id and k.removed_at is null and sp.removed_at is null
          and (k.invited_email = sp.invited_email or k.parent_id = sp.parent_id));
  update public.student_parents sp set removed_at = now()
   where sp.student_id = new.kept_student_id and sp.removed_at is null
     and (private.on_do_not_release(sp.student_id, sp.invited_first_name, sp.invited_last_name, sp.invited_email)
          or exists (select 1 from public.parents p where p.id = sp.parent_id
                      and private.on_do_not_release(sp.student_id, p.first_name, p.last_name, p.email)));
  return null;
end $$;
revoke all on function public.student_parents_follow_merge() from public, anon, authenticated;
drop trigger if exists student_merges_carry_other_parent on public.student_merges;
create trigger student_merges_carry_other_parent
  after insert on public.student_merges
  for each row execute function public.student_parents_follow_merge();

-- ---- signing in -----------------------------------------------------------
-- Same sign-in link as before, plus: an invite waiting for this PROVEN email is
-- accepted, and an invited person with no family record gets one.
create or replace function public.claim_parent_record()
returns uuid language plpgsql security definer set search_path to 'public'
as $$
declare
  v_uid       uuid := auth.uid();
  v_email     text;
  v_confirmed boolean;
  v_parent_id uuid;
begin
  if v_uid is null then
    return null;
  end if;

  select lower(btrim(u.email)), u.email_confirmed_at is not null into v_email, v_confirmed
    from auth.users u where u.id = v_uid;

  select id into v_parent_id from public.parents where auth_id = v_uid limit 1;

  if v_parent_id is null then
    if v_email is null or v_email = '' then
      return null;
    end if;
    update public.parents p
       set auth_id = v_uid
     where p.id = (
       select p2.id
         from public.parents p2
        where lower(btrim(p2.email)) = v_email
          and p2.auth_id is null
        order by p2.created_at nulls last, p2.id
        limit 1
     )
    returning p.id into v_parent_id;
  end if;

  if v_confirmed and v_email <> '' then
    if v_parent_id is null then
      insert into public.parents (first_name, last_name, email, auth_id)
      select sp.invited_first_name, sp.invited_last_name, v_email, v_uid
        from public.student_parents sp
       where sp.invited_email = v_email and sp.sent_at is not null
         and sp.removed_at is null and sp.accepted_at is null
       order by sp.created_at limit 1
      on conflict do nothing
      returning id into v_parent_id;
    end if;
    if v_parent_id is not null then
      update public.student_parents sp
         set parent_id = v_parent_id, accepted_at = now()
       where sp.invited_email = v_email and sp.sent_at is not null
         and sp.removed_at is null and sp.accepted_at is null
         and not exists (select 1 from public.students s where s.id = sp.student_id and s.parent_id = v_parent_id)
         -- The invite's own name was checked when it was made. This is the person
         -- actually signing in, whose record may carry a different one.
         and not exists (select 1 from public.parents me where me.id = v_parent_id
                          and private.on_do_not_release(sp.student_id, me.first_name, me.last_name, v_email))
         and not exists (select 1 from public.student_parents o
                          where o.student_id = sp.student_id and o.parent_id = v_parent_id and o.removed_at is null);
    end if;
  end if;

  return v_parent_id;
end $$;
revoke all on function public.claim_parent_record() from public, anon;
grant execute on function public.claim_parent_record() to authenticated, service_role;

-- A typed-in name matches a child shared with this parent too, so registering
-- them never makes a second record.
create or replace function public.find_family_child(p_parent_id uuid, p_org_id uuid, p_first text, p_last text)
returns uuid language sql stable security definer set search_path to 'public', 'pg_temp'
as $$
  select s.id
    from public.students s
   where p_parent_id is not null
     and p_org_id is not null
     and (s.parent_id = p_parent_id
          or exists (select 1 from public.student_parents sp
                      where sp.student_id = s.id and sp.parent_id = p_parent_id
                        and sp.accepted_at is not null and sp.removed_at is null))
     and s.organization_id = p_org_id
     and not s.added_by_guest_checkout
     and private.student_dup_key(p_first, p_last) <> ''
     and private.student_dup_key(s.first_name, s.last_name)
         = private.student_dup_key(p_first, p_last)
   order by (s.parent_id = p_parent_id) desc,
            exists (
              select 1 from public.registrations r
               where r.student_id = s.id and r.status = 'confirmed'
            ) desc,
            s.created_at desc,
            s.id
   limit 1
$$;
revoke all on function public.find_family_child(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.find_family_child(uuid, uuid, text, text) to service_role;

-- Class photos: any parent with access to an enrolled child, whoever registered them.
create or replace function private.parent_enrolled_in_program(p_program_id uuid)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp'
as $$
  select exists (
    select 1
    from public.registrations r
    left join public.students s on s.id = r.student_id
    where (r.parent_id = public.current_parent_id()
           or s.parent_id = public.current_parent_id()
           or r.student_id in (select private.my_shared_student_ids()))
      and r.program_id = p_program_id
      and r.cancelled_at is null
      and r.status <> 'cancelled'
      and r.status <> 'waitlist'
      and (r.payment_status = 'paid' or r.status = 'confirmed')
  );
$$;

-- The dashboard's classes that someone ELSE registered, for children this parent
-- may see. Same shape as the dashboard's own two queries; NO amounts, NO payer.
create or replace function public.my_shared_enrollments(p_org_id uuid)
returns jsonb language sql stable security definer set search_path to 'public', 'pg_temp'
as $$
  with regs as (
    select r.id, r.status, r.registered_at, r.program_id, r.camp_session_id, r.program_pair_id,
           st.id as student_id, st.first_name, st.last_name, st.dismissal_method, st.aftercare_provider
      from public.registrations r
      join public.students st on st.id = r.student_id
     where r.organization_id = p_org_id
       and r.status = 'confirmed'
       and public.current_parent_id() is not null
       and r.parent_id is distinct from public.current_parent_id()
       and ((st.parent_id = public.current_parent_id() and not st.added_by_guest_checkout)
            or st.id in (select private.my_shared_student_ids()))
  ),
  cur as (
    select c.id, jsonb_build_object('id', c.id, 'name', c.name, 'skills_overall', c.skills_overall,
             'curriculum_sessions', (select coalesce(jsonb_agg(jsonb_build_object(
                 'session_number', x.session_number, 'title', x.title, 'description', x.description,
                 'skills_practiced', x.skills_practiced, 'parent_engagement_question', x.parent_engagement_question)
                 order by x.session_number), '[]'::jsonb)
               from public.curriculum_sessions x where x.curriculum_id = c.id)) as j
      from public.curricula c
     where c.id in (select p.curriculum_id from regs join public.programs p on p.id = regs.program_id
                    union select cs.curriculum_id from regs join public.camp_sessions cs on cs.id = regs.camp_session_id)
  )
  select jsonb_build_object(
    'programs', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', g.id, 'status', g.status, 'registered_at', g.registered_at, 'program_id', g.program_id,
        'program_pair_id', g.program_pair_id,
        'students', jsonb_build_object('id', g.student_id, 'first_name', g.first_name, 'last_name', g.last_name,
                     'dismissal_method', g.dismissal_method, 'aftercare_provider', g.aftercare_provider),
        'programs', jsonb_build_object('id', p.id, 'curriculum', p.curriculum, 'curriculum_id', p.curriculum_id,
          'day_of_week', p.day_of_week, 'start_time', p.start_time, 'end_time', p.end_time,
          'first_session_date', p.first_session_date, 'term', p.term, 'session_count', p.session_count, 'room', p.room,
          'program_locations', case when pl.id is null then null else jsonb_build_object('name', pl.name,
             'parent_arrival_instructions', pl.parent_arrival_instructions,
             'parent_dismissal_instructions', pl.parent_dismissal_instructions, 'room_number', pl.room_number) end,
          'curricula', cur.j)) order by g.registered_at), '[]'::jsonb)
      from regs g join public.programs p on p.id = g.program_id
      left join public.program_locations pl on pl.id = p.program_location_id
      left join cur on cur.id = p.curriculum_id),
    'camps', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', g.id, 'status', g.status, 'registered_at', g.registered_at, 'camp_session_id', g.camp_session_id,
        'students', jsonb_build_object('first_name', g.first_name, 'last_name', g.last_name),
        'camp_sessions', jsonb_build_object('id', cs.id, 'curriculum_name', cs.curriculum_name,
          'curriculum_id', cs.curriculum_id, 'location_name', cs.location_name, 'starts_on', cs.starts_on,
          'ends_on', cs.ends_on, 'start_time', cs.start_time, 'end_time', cs.end_time,
          'session_type', cs.session_type, 'week_num', cs.week_num,
          'program_locations', case when pl.id is null then null else jsonb_build_object('room_number', pl.room_number) end,
          'curricula', cur.j)) order by g.registered_at), '[]'::jsonb)
      from regs g join public.camp_sessions cs on cs.id = g.camp_session_id
      left join public.program_locations pl on pl.id = cs.location_id
      left join cur on cur.id = cs.curriculum_id))
$$;
revoke all on function public.my_shared_enrollments(uuid) from public, anon;
grant execute on function public.my_shared_enrollments(uuid) to authenticated;

-- ---- pickup and dismissal -------------------------------------------------
-- Restated from 20260807b's lineage. The only change: the other parent may save
-- too, but ONLY the pickup list and how the child leaves. For them the
-- do-not-release and guardian rows are left exactly as they are, and whatever
-- the request says about those lists is ignored (they cannot see them).
CREATE OR REPLACE FUNCTION public.replace_student_pickup_dnr_guardian(p_student_id uuid, p_organization_id uuid, p_pickup jsonb, p_do_not_release jsonb, p_guardian jsonb, p_dismissal_method text, p_aftercare_provider text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_in jsonb;
  v_shared boolean := false;
  v_roles text[] := array['authorized_pickup','do_not_release','guardian'];
BEGIN
  -- ---- guards, carried over verbatim -------------------------------------
  IF NULLIF(p_dismissal_method, '') = 'aftercare'
     AND btrim(COALESCE(p_aftercare_provider, '')) = '' THEN
    RAISE EXCEPTION 'Please tell us which aftercare program this child goes to.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.students s
    WHERE s.id = p_student_id AND s.organization_id = p_organization_id
  ) THEN
    RAISE EXCEPTION 'student % not in organization %', p_student_id, p_organization_id;
  END IF;

  IF NOT (
    can_edit_org(p_organization_id)
    OR EXISTS (
      SELECT 1 FROM public.students s
      JOIN public.parents pa ON pa.id = s.parent_id
      WHERE s.id = p_student_id AND pa.auth_id = auth.uid()
    )
  ) THEN
    v_shared := public.parent_can_manage_student(p_student_id);
    IF NOT coalesce(v_shared, false) THEN
      RAISE EXCEPTION 'not authorized to edit contacts for student %', p_student_id;
    END IF;
    v_roles := array['authorized_pickup'];
    -- The trigger that refuses this names the do-not-release list. Say only
    -- what the other parent may know.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(COALESCE(p_pickup, '[]'::jsonb)) e(c)
       WHERE private.on_do_not_release(p_student_id, e.c->>'first_name', e.c->>'last_name')
    ) THEN
      RAISE EXCEPTION 'One of these people can''t be added here. Please contact your provider about pickup.'
        USING ERRCODE = 'PF001';
    END IF;
  END IF;

  -- ---- the incoming list, flattened once ---------------------------------
  -- WITH ORDINALITY, not the array index: it is the payload's own order, which
  -- is what sort_order has always meant here.
  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) INTO v_in
  FROM (
    SELECT jsonb_build_object(
             'role',         r.role,
             'first_name',   e.c->>'first_name',
             'last_name',    e.c->>'last_name',
             'phone',        e.c->>'phone',
             'email',        e.c->>'email',
             'relationship', e.c->>'relationship',
             'notes',        e.c->>'notes',
             'sort_order',   (row_number() OVER (PARTITION BY r.role ORDER BY e.ord) - 1),
             'nm',           private.norm_person_name(
                               coalesce(e.c->>'first_name','') || ' ' || coalesce(e.c->>'last_name','')),
             'dup',          (row_number() OVER (
                               PARTITION BY r.role, private.norm_person_name(
                                 coalesce(e.c->>'first_name','') || ' ' || coalesce(e.c->>'last_name',''))
                               ORDER BY e.ord) - 1)
           ) AS x
    FROM (VALUES
            ('authorized_pickup', COALESCE(p_pickup,         '[]'::jsonb)),
            ('do_not_release',    COALESCE(p_do_not_release, '[]'::jsonb)),
            ('guardian',          COALESCE(p_guardian,       '[]'::jsonb))
         ) AS r(role, arr)
    CROSS JOIN LATERAL jsonb_array_elements(r.arr) WITH ORDINALITY AS e(c, ord)
    WHERE r.role = ANY(v_roles)
  ) s;

  -- ---- 1. genuine removals only ------------------------------------------
  -- Ordered by sort_order/created_at/id so the rank is stable across calls
  -- rather than depending on whatever order the heap returns.
  WITH existing AS (
    SELECT sc.id, sc.role,
           private.norm_person_name(
             coalesce(sc.first_name,'') || ' ' || coalesce(sc.last_name,'')) AS nm,
           row_number() OVER (
             PARTITION BY sc.role, private.norm_person_name(
               coalesce(sc.first_name,'') || ' ' || coalesce(sc.last_name,''))
             ORDER BY sc.sort_order, sc.created_at, sc.id) - 1 AS dup
      FROM public.student_contacts sc
     WHERE sc.student_id = p_student_id
       AND sc.role = ANY(v_roles)
  ), incoming AS (
    SELECT x->>'role' AS role, x->>'nm' AS nm, (x->>'dup')::int AS dup
      FROM jsonb_array_elements(v_in) AS t(x)
  )
  DELETE FROM public.student_contacts sc
   USING existing ex
   WHERE sc.id = ex.id
     AND NOT EXISTS (
       SELECT 1 FROM incoming i
        WHERE i.role = ex.role AND i.nm = ex.nm AND i.dup = ex.dup);

  -- ---- 2. survivors updated IN PLACE, so their ids live ------------------
  -- This is the whole point of the change: no DELETE means no ON DELETE SET
  -- NULL cascade onto attendance_records, means the attendance trigger is
  -- never re-run for a contact that did not go anywhere.
  WITH existing AS (
    SELECT sc.id, sc.role,
           private.norm_person_name(
             coalesce(sc.first_name,'') || ' ' || coalesce(sc.last_name,'')) AS nm,
           row_number() OVER (
             PARTITION BY sc.role, private.norm_person_name(
               coalesce(sc.first_name,'') || ' ' || coalesce(sc.last_name,''))
             ORDER BY sc.sort_order, sc.created_at, sc.id) - 1 AS dup
      FROM public.student_contacts sc
     WHERE sc.student_id = p_student_id
       AND sc.role = ANY(v_roles)
  ), incoming AS (
    SELECT x->>'role' AS role, x->>'nm' AS nm, (x->>'dup')::int AS dup,
           x->>'first_name' AS first_name, x->>'last_name' AS last_name,
           x->>'phone' AS phone, x->>'email' AS email,
           x->>'relationship' AS relationship, x->>'notes' AS notes,
           (x->>'sort_order')::int AS sort_order
      FROM jsonb_array_elements(v_in) AS t(x)
  )
  UPDATE public.student_contacts sc
     SET first_name   = i.first_name,
         last_name    = i.last_name,
         phone        = i.phone,
         email        = i.email,
         relationship = i.relationship,
         notes        = i.notes,
         sort_order   = i.sort_order,
         updated_at   = now()
    FROM existing ex
    JOIN incoming i
      ON i.role = ex.role AND i.nm = ex.nm AND i.dup = ex.dup
   WHERE sc.id = ex.id;

  -- ---- 3. genuinely new rows only ----------------------------------------
  WITH existing AS (
    SELECT sc.role,
           private.norm_person_name(
             coalesce(sc.first_name,'') || ' ' || coalesce(sc.last_name,'')) AS nm,
           row_number() OVER (
             PARTITION BY sc.role, private.norm_person_name(
               coalesce(sc.first_name,'') || ' ' || coalesce(sc.last_name,''))
             ORDER BY sc.sort_order, sc.created_at, sc.id) - 1 AS dup
      FROM public.student_contacts sc
     WHERE sc.student_id = p_student_id
       AND sc.role = ANY(v_roles)
  ), incoming AS (
    SELECT x->>'role' AS role, x->>'nm' AS nm, (x->>'dup')::int AS dup,
           x->>'first_name' AS first_name, x->>'last_name' AS last_name,
           x->>'phone' AS phone, x->>'email' AS email,
           x->>'relationship' AS relationship, x->>'notes' AS notes,
           (x->>'sort_order')::int AS sort_order
      FROM jsonb_array_elements(v_in) AS t(x)
  )
  INSERT INTO public.student_contacts
    (student_id, organization_id, role, first_name, last_name, phone, email,
     relationship, notes, sort_order)
  SELECT p_student_id, p_organization_id, i.role, i.first_name, i.last_name,
         i.phone, i.email, i.relationship, i.notes, i.sort_order
    FROM incoming i
   WHERE NOT EXISTS (
     SELECT 1 FROM existing ex
      WHERE ex.role = i.role AND ex.nm = i.nm AND ex.dup = i.dup);

  -- ---- the student's own dismissal fields, carried over verbatim ---------
  UPDATE public.students
     SET dismissal_method   = NULLIF(p_dismissal_method, ''),
         aftercare_provider = CASE
           WHEN NULLIF(p_dismissal_method, '') = 'aftercare'
             THEN NULLIF(btrim(COALESCE(p_aftercare_provider, '')), '')
           ELSE NULL
         END
   WHERE id = p_student_id;
END;
$function$;

commit;
