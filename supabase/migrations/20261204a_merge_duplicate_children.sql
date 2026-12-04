-- Merge duplicate children (operator tool).
--
-- WHY. Checkout (create-registration) inserts a NEW students row on every
-- registration, so a returning child piles up copies: prod 2026-12-04 had 149
-- groups / 184 extra rows out of 1,290 (grouped by org + parent + name). This
-- migration gives operators the norm every comparable platform has (CampSite,
-- Playground, Sandbox, Planning Center, ASQ): a list of likely duplicates, a
-- side-by-side choice of the values to keep, one merge, and "not the same child".
-- Stopping NEW copies at checkout is a separate, later change.
--
-- WHAT A MERGE MOVES (every reference to a child id on the live schema,
-- enumerated 2026-12-04 from pg_constraint + a column-name sweep of every schema):
--   registrations.student_id               FK, no cascade      -> moved
--   student_contacts.student_id            FK, cascade         -> moved, de-duplicated
--   attendance_records.student_id          FK, cascade         -> moved
--   attendance_records.released_to_contact_id (-> student_contacts, SET NULL)
--                                          -> repointed to the kept contact
--   intelligence.enrollment_events.student_id  no FK (history) -> moved
--   roster_email_sends.roster_student_ids  uuid[], no FK       -> rewritten
--     The roster auto-resend (lifecycle-automations-cron/rosterChange.ts) compares
--     the last-sent id list to today's, ORDERED and DE-DUPLICATED. Leaving the old
--     id in it would read as "roster changed" and re-email the school. So the
--     stored list is rewritten with the same shape: distinct ids, sorted the way
--     JS [].sort() sorts strings (collate "C").
--
-- ORDER INSIDE THE MERGE matters because of two triggers:
--   * set_attendance_records_org_and_timestamp re-validates on every UPDATE that
--     the row's registration belongs to NEW.student_id and that
--     released_to_contact_id is a contact of NEW.student_id. So registrations and
--     contacts move FIRST, attendance after.
--   * Deleting a contact an attendance row points at SETs it NULL, which re-runs
--     that trigger and can raise (the 2026-09-03 Seth Ring bug, see 20260903a).
--     So duplicate contacts are deleted only AFTER attendance is repointed off them.
--   * student_contacts_no_pickup_dnr_overlap raises if one copy lists a person as
--     pickup and the other as do-not-release. That is a real custody question, so
--     the merge REFUSES with a plain message rather than choosing.
--
-- Unique indexes a merge can hit (measured on prod 2026-12-04: zero groups hit
-- any of them today, but the merge must still fail cleanly if one does):
--   uniq_registrations_camp_student, uniq_registrations_waitlist_student,
--   attendance_records_student_class_date_uidx.
--
-- Person identity for contacts uses private.norm_person_name, the exact spelling
-- the attendance trigger and replace_student_pickup_dnr_guardian use.

-- ---------------------------------------------------------------------------
-- 1. The log. One row per merged-away child, with a full copy of what was
--    removed, so a wrong merge can be reconstructed by hand.
-- ---------------------------------------------------------------------------
create table if not exists public.student_merges (
  id               uuid primary key default gen_random_uuid(),
  organization_id  uuid not null references public.organizations(id) on delete cascade,
  -- No FK: if the kept child is itself merged later, a cascade would delete the
  -- very snapshot this table exists to keep.
  kept_student_id  uuid not null,
  merged_student_id uuid not null,            -- the row is deleted; no FK on purpose
  merged_student   jsonb not null,            -- the deleted students row, whole
  merged_contacts  jsonb not null default '[]'::jsonb,  -- contacts that were dropped as duplicates
  moved_registration_ids uuid[] not null default '{}',
  moved_attendance_ids   uuid[] not null default '{}',
  kept_before      jsonb not null,            -- the kept row before its values changed
  choices          jsonb not null default '{}'::jsonb,
  merged_by        uuid,
  merged_at        timestamptz not null default now()
);
create index if not exists student_merges_org_idx on public.student_merges (organization_id, merged_at desc);

alter table public.student_merges enable row level security;
drop policy if exists student_merges_org_read on public.student_merges;
create policy student_merges_org_read on public.student_merges
  for select to authenticated
  using (is_org_member(organization_id) or is_platform_admin());
revoke all on public.student_merges from public, anon, authenticated;
grant select on public.student_merges to authenticated;
grant all on public.student_merges to service_role;

-- ---------------------------------------------------------------------------
-- 2. "Not the same child". One row per pair, smaller id first, so a pair is
--    stored once. A group reappears only if a NEW copy joins it.
-- ---------------------------------------------------------------------------
create table if not exists public.student_duplicate_dismissals (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  student_a       uuid not null references public.students(id) on delete cascade,
  student_b       uuid not null references public.students(id) on delete cascade,
  dismissed_by    uuid,
  dismissed_at    timestamptz not null default now(),
  primary key (student_a, student_b),
  check (student_a < student_b)
);

alter table public.student_duplicate_dismissals enable row level security;
drop policy if exists student_duplicate_dismissals_org_read on public.student_duplicate_dismissals;
create policy student_duplicate_dismissals_org_read on public.student_duplicate_dismissals
  for select to authenticated
  using (is_org_member(organization_id) or is_platform_admin());
revoke all on public.student_duplicate_dismissals from public, anon, authenticated;
grant select on public.student_duplicate_dismissals to authenticated;
grant all on public.student_duplicate_dismissals to service_role;

-- ---------------------------------------------------------------------------
-- 3. The match rule, written once. Same org, same account parent, same name
--    (case and spacing ignored). Different parents are a duplicate-PARENT problem
--    and out of scope here.
-- ---------------------------------------------------------------------------
create or replace function private.student_dup_key(p_first text, p_last text)
returns text language sql immutable
as $$ select private.norm_person_name(coalesce(p_first,'') || ' ' || coalesce(p_last,'')) $$;

-- ---------------------------------------------------------------------------
-- 4. Finder. Returns one element per group that still has an undismissed pair,
--    each child with the fields an operator compares and the classes on it.
-- ---------------------------------------------------------------------------
create or replace function public.find_duplicate_students(p_organization_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_out jsonb;
begin
  if p_organization_id is null
     or not (is_org_owner_or_admin(p_organization_id) or is_platform_admin()) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  with s as (
    select st.*, private.student_dup_key(st.first_name, st.last_name) as k
    from students st
    where st.organization_id = p_organization_id
      and st.parent_id is not null
      and private.student_dup_key(st.first_name, st.last_name) <> ''
  ),
  grp as (
    select parent_id, k, array_agg(id order by created_at, id) as ids
    from s group by parent_id, k having count(*) > 1
  ),
  open_grp as (
    select g.* from grp g
    where exists (
      select 1 from unnest(g.ids) a(id), unnest(g.ids) b(id)
      where a.id < b.id
        and not exists (select 1 from student_duplicate_dismissals d
                        where d.student_a = a.id and d.student_b = b.id)
    )
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'parent_id', og.parent_id,
           -- A new copy can reopen a group that holds a pair an operator called
           -- "Not the same child". merge_students refuses such a group (it can't
           -- know which copy is which child), so the screen says so instead of
           -- offering a Merge that will fail, and the Rosters nudge skips it.
           'has_dismissed_pair', exists (
             select 1 from student_duplicate_dismissals d
             where d.student_a = any(og.ids) and d.student_b = any(og.ids)),
           'parent_name', nullif(btrim(coalesce(pa.first_name,'') || ' ' || coalesce(pa.last_name,'')), ''),
           'parent_email', pa.email,
           'children', (
             select jsonb_agg(
                      to_jsonb(st) - 'organization_id' - 'parent_id'
                      || jsonb_build_object(
                           'school_name', pl.name,
                           'registrations', (
                             select coalesce(jsonb_agg(jsonb_build_object(
                                      'id', r.id,
                                      'status', r.status,
                                      'cancelled', r.cancelled_at is not null,
                                      'payment_status', r.payment_status,
                                      'registered_at', r.registered_at,
                                      'label', coalesce(
                                        nullif(btrim(coalesce(pr.curriculum,'') ||
                                          case when ppl.name is not null then ' at ' || ppl.name else '' end ||
                                          case when pr.term is not null then ' (' || pr.term || ')' else '' end), ''),
                                        nullif(btrim(coalesce(cs.curriculum_name,'') ||
                                          case when cs.location_name is not null then ' at ' || cs.location_name else '' end ||
                                          case when cs.week_num is not null then ' (week ' || cs.week_num || ')' else '' end), ''),
                                        'Class')
                                    ) order by r.registered_at), '[]'::jsonb)
                             from registrations r
                             left join programs pr on pr.id = r.program_id
                             left join program_locations ppl on ppl.id = pr.program_location_id
                             left join camp_sessions cs on cs.id = r.camp_session_id
                             where r.student_id = st.id
                           ),
                           'contacts', (
                             select coalesce(jsonb_agg(jsonb_build_object(
                                      'role', sc.role, 'first_name', sc.first_name,
                                      'last_name', sc.last_name, 'phone', sc.phone)
                                    order by sc.role, sc.sort_order), '[]'::jsonb)
                             from student_contacts sc where sc.student_id = st.id
                           ),
                           'attendance_count', (select count(*) from attendance_records a where a.student_id = st.id)
                         )
                      order by st.created_at, st.id)
             from students st
             left join program_locations pl on pl.id = st.program_location_id
             where st.id = any(og.ids)
           )
         ) order by lower(coalesce(pa.last_name,'')), og.k), '[]'::jsonb)
    into v_out
  from open_grp og
  left join parents pa on pa.id = og.parent_id;

  return v_out;
end;
$fn$;

revoke all on function public.find_duplicate_students(uuid) from public, anon, authenticated;
grant execute on function public.find_duplicate_students(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. "Not the same child" for a whole group.
-- ---------------------------------------------------------------------------
create or replace function public.dismiss_duplicate_students(p_student_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_org uuid;
  v_n   integer;
  v_k   text;
begin
  if p_student_ids is null or cardinality(p_student_ids) < 2 then
    raise exception 'Pick at least two children.' using errcode = 'MG001';
  end if;
  -- Every id must exist, and all in ONE organization; otherwise v_org stays null.
  select min(organization_id::text)::uuid into v_org
    from students where id = any(p_student_ids)
    having count(distinct organization_id) = 1
       and count(*) = (select count(distinct x) from unnest(p_student_ids) x);
  if v_org is null then
    raise exception 'One of these records was merged or removed. Refresh the page and try again.' using errcode = 'MG001';
  end if;
  if not (is_org_owner_or_admin(v_org) or is_platform_admin()) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  -- Take merge_students' per-family lock, then re-check under it: a merge of
  -- this family running now would otherwise delete a copy mid-insert and fail
  -- here with a raw foreign-key error. Sorted, so two callers lock in one order.
  for v_k in select distinct coalesce(parent_id::text, id::text)
               from students where id = any(p_student_ids) order by 1 loop
    perform pg_advisory_xact_lock(hashtext('student_merge:' || v_k));
  end loop;
  if (select count(*) from students where id = any(p_student_ids))
     <> (select count(distinct x) from unnest(p_student_ids) x) then
    raise exception 'One of these records was merged or removed. Refresh the page and try again.' using errcode = 'MG001';
  end if;

  insert into student_duplicate_dismissals (organization_id, student_a, student_b, dismissed_by)
  select v_org, a.id, b.id, auth.uid()
  from unnest(p_student_ids) a(id), unnest(p_student_ids) b(id)
  where a.id < b.id
  on conflict do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end;
$fn$;

revoke all on function public.dismiss_duplicate_students(uuid[]) from public, anon, authenticated;
grant execute on function public.dismiss_duplicate_students(uuid[]) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6. The merge. One transaction: everything moves or nothing does.
--
--   p_keep_id   the record that survives (its id is what every reference ends on)
--   p_merge_ids the copies that fold into it and are then deleted
--   p_choices   { "<column>": "<student id it comes from>" | "both" }
--               Columns not named keep the kept record's value. The VALUE is
--               always read from the database, never taken from the caller.
--               "both" is allowed only on the free-text care fields, where
--               dropping one copy's text could drop an allergy.
-- ---------------------------------------------------------------------------
create or replace function public.merge_students(
  p_keep_id   uuid,
  p_merge_ids uuid[],
  p_choices   jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  -- Every students column an operator may choose. id/org/parent/created_at are
  -- identity, never chosen.
  c_fields constant text[] := array[
    'first_name','last_name','grade','homeroom_teacher','program_location_id','birthdate',
    'notes','emergency_contact_name','emergency_contact_phone','allergies','medical_notes',
    'pronouns','medical_conditions','epipen_required','medications_at_program',
    'dietary_restrictions','photo_url','special_needs_accommodations','school_records_name',
    'dismissal_method','aftercare_provider'];
  c_both_ok constant text[] := array[
    'notes','allergies','medical_notes','medical_conditions','medications_at_program',
    'dietary_restrictions','special_needs_accommodations'];
  v_keep      students%rowtype;
  v_all       uuid[];
  v_n         integer;
  v_key       text;
  v_val       text;
  v_src       uuid;
  v_sets      text[] := '{}';
  v_reg_ids   uuid[];
  v_att_ids   uuid[];
  v_regs_by   jsonb;   -- { merged student id: [registration ids] } before the move
  v_att_by    jsonb;   -- { merged student id: [attendance ids] } before the move
  v_dup_contacts jsonb;
  m           record;
begin
  -- ---- shape -------------------------------------------------------------
  if p_keep_id is null or p_merge_ids is null or cardinality(p_merge_ids) = 0 then
    raise exception 'Pick the record to keep and at least one copy to merge into it.' using errcode = 'MG001';
  end if;
  if p_keep_id = any(p_merge_ids) then
    raise exception 'The record to keep cannot also be merged away.' using errcode = 'MG001';
  end if;
  if (select count(distinct x) from unnest(p_merge_ids) x) <> cardinality(p_merge_ids) then
    raise exception 'The same copy was picked twice.' using errcode = 'MG001';
  end if;
  if jsonb_typeof(coalesce(p_choices, '{}'::jsonb)) <> 'object' then
    raise exception 'choices must be an object' using errcode = 'MG001';
  end if;
  v_all := array_append(p_merge_ids, p_keep_id);

  -- ---- authorize BEFORE taking any lock ----------------------------------
  -- A caller with no authority over these rows must not be able to hold locks
  -- on them, even briefly.
  select * into v_keep from students where id = p_keep_id;
  if not found then
    raise exception 'That child record no longer exists. Refresh and try again.' using errcode = 'MG002';
  end if;
  if not (is_org_owner_or_admin(v_keep.organization_id) or is_platform_admin()) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  -- ---- lock, then read (the read must happen under the lock) -------------
  perform pg_advisory_xact_lock(hashtext('student_merge:' || coalesce(v_keep.parent_id::text, p_keep_id::text)));
  select * into v_keep from students where id = p_keep_id for update;
  if not found then
    raise exception 'That child record no longer exists. Refresh and try again.' using errcode = 'MG002';
  end if;

  perform 1 from students where id = any(p_merge_ids) for update;
  select count(*) into v_n from students where id = any(p_merge_ids);
  if v_n <> cardinality(p_merge_ids) then
    raise exception 'One of those records was already merged or removed. Refresh and try again.' using errcode = 'MG002';
  end if;

  -- ---- tenancy + the same rule the finder uses ---------------------------
  -- Same org, same (non-null) account parent, same name. Without the name and
  -- non-null parent checks a direct call could fold two siblings, or two
  -- parentless children, into one record with both medical and pickup lists.
  if v_keep.parent_id is null or exists (
    select 1 from students s where s.id = any(p_merge_ids)
      and (s.organization_id is distinct from v_keep.organization_id
           or s.parent_id is distinct from v_keep.parent_id
           or private.student_dup_key(s.first_name, s.last_name)
              is distinct from private.student_dup_key(v_keep.first_name, v_keep.last_name))
  ) then
    raise exception 'Only copies of the same child, under the same family, can be merged.' using errcode = 'MG001';
  end if;

  -- An operator said two of these are DIFFERENT children. A later copy can
  -- reopen the group, and merging the whole group would fold that child in.
  select string_agg(distinct btrim(coalesce(s.first_name,'') || ' ' || coalesce(s.last_name,'')), ', ')
    into v_val
    from student_duplicate_dismissals d
    join students s on s.id = d.student_a
   where d.student_a = any(v_all) and d.student_b = any(v_all);
  if v_val is not null then
    raise exception 'Two of these records were marked "Not the same child" earlier (%). Email hello@enrops.com and we''ll merge the right ones.', v_val
      using errcode = 'MG003';
  end if;

  -- One copy says do-not-release and another says the same person may pick up
  -- or is a guardian. That is a custody question for a person, not the merge.
  -- Checked here with the same name rule the merge matches people by; the
  -- per-record trigger compares first and last separately and misses
  -- "Mary Ann | Smith" vs "Mary | Ann Smith", and does not cover guardians.
  select string_agg(distinct btrim(coalesce(d.first_name,'') || ' ' || coalesce(d.last_name,'')), ', ')
    into v_val
    from student_contacts d
    join student_contacts p
      on p.student_id = any(v_all)
     and p.student_id <> d.student_id
     and p.role in ('authorized_pickup', 'guardian')
     and private.norm_person_name(coalesce(p.first_name,'') || ' ' || coalesce(p.last_name,''))
       = private.norm_person_name(coalesce(d.first_name,'') || ' ' || coalesce(d.last_name,''))
   where d.student_id = any(v_all)
     and d.role = 'do_not_release'
     and private.norm_person_name(coalesce(d.first_name,'') || ' ' || coalesce(d.last_name,'')) <> '';
  if v_val is not null then
    raise exception 'One copy lists % as do-not-release and another lists them as allowed to pick up or as a guardian. Take them off one list from the child''s View / Edit on Rosters, then merge.', v_val
      using errcode = 'MG003';
  end if;

  -- ---- the chosen values -------------------------------------------------
  -- How a child goes home and which aftercare program takes them are ONE fact
  -- (the Student care screen and replace_student_pickup_dnr_guardian treat them
  -- together). Choosing "walks home" from one copy must not leave the other
  -- copy's aftercare provider behind, so they always come from the same copy.
  p_choices := coalesce(p_choices, '{}'::jsonb);
  if p_choices ? 'dismissal_method' or p_choices ? 'aftercare_provider' then
    if p_choices ? 'dismissal_method' and p_choices ? 'aftercare_provider'
       and p_choices->'dismissal_method' is distinct from p_choices->'aftercare_provider' then
      raise exception 'How the child goes home and their aftercare program must come from the same copy.'
        using errcode = 'MG001';
    end if;
    p_choices := p_choices
      || jsonb_build_object('dismissal_method',   coalesce(p_choices->'dismissal_method',   p_choices->'aftercare_provider'))
      || jsonb_build_object('aftercare_provider', coalesce(p_choices->'aftercare_provider', p_choices->'dismissal_method'));
  end if;

  for v_key, v_val in select key, value #>> '{}' from jsonb_each(coalesce(p_choices, '{}'::jsonb)) loop
    if not (v_key = any(c_fields)) then
      raise exception 'Unknown field %', v_key using errcode = 'MG001';
    end if;
    if v_val = 'both' then
      if not (v_key = any(c_both_ok)) then
        raise exception '"Keep both" is not available for %', v_key using errcode = 'MG001';
      end if;
      -- Every distinct non-empty value across the copies, oldest first.
      v_sets := v_sets || format(
        '%1$I = (select nullif(string_agg(v, ''; '' order by o), '''') from (
            select distinct on (lower(btrim(s.%1$I::text))) btrim(s.%1$I::text) v, s.created_at o
            from students s where s.id = any($1) and nullif(btrim(s.%1$I::text), '''') is not null
            order by lower(btrim(s.%1$I::text)), s.created_at) z)', v_key);
    else
      begin
        v_src := v_val::uuid;
      exception when others then
        raise exception 'Bad choice for %', v_key using errcode = 'MG001';
      end;
      if not (v_src = any(v_all)) then
        raise exception 'Choice for % is not one of these copies', v_key using errcode = 'MG001';
      end if;
      if v_src <> p_keep_id then
        v_sets := v_sets || format('%1$I = (select s.%1$I from students s where s.id = %2$L)', v_key, v_src);
      end if;
    end if;
  end loop;

  -- ---- snapshot BEFORE anything changes ----------------------------------
  select coalesce(array_agg(id), '{}') into v_reg_ids from registrations where student_id = any(p_merge_ids);
  select coalesce(array_agg(id), '{}') into v_att_ids from attendance_records where student_id = any(p_merge_ids);
  select coalesce(jsonb_object_agg(sid, ids), '{}'::jsonb) into v_regs_by
    from (select student_id sid, jsonb_agg(id) ids from registrations
          where student_id = any(p_merge_ids) group by student_id) z;
  select coalesce(jsonb_object_agg(sid, ids), '{}'::jsonb) into v_att_by
    from (select student_id sid, jsonb_agg(id) ids from attendance_records
          where student_id = any(p_merge_ids) group by student_id) z;

  if cardinality(v_sets) > 0 then
    execute format('update students set %s where id = $2', array_to_string(v_sets, ', '))
      using v_all, p_keep_id;
  end if;

  -- ---- 1. registrations --------------------------------------------------
  begin
    update registrations set student_id = p_keep_id where student_id = any(p_merge_ids);
  exception when unique_violation then
    -- The camp index counts cancelled and unfinished registrations too, so
    -- "cancel one first" would not help. Say what blocks it and hand it on.
    raise exception 'Both copies have a registration for the same camp week (even a cancelled or unfinished one), or are on the same waiting list. Email hello@enrops.com and we''ll merge these.'
      using errcode = 'MG003';
  end;

  -- ---- 2. contacts -------------------------------------------------------
  -- A merged contact that matches a kept one (same role + same name) is a
  -- duplicate: its blanks are filled from it, attendance is repointed to the kept
  -- one (step 3), and it is deleted (step 4). Anything else moves across.
  create temp table if not exists pg_temp._merge_contact_map (dup_id uuid primary key, keep_id uuid not null) on commit drop;
  truncate pg_temp._merge_contact_map;

  insert into pg_temp._merge_contact_map (dup_id, keep_id)
  select distinct on (d.id) d.id, k.id
  from student_contacts d
  join student_contacts k
    on k.student_id = p_keep_id
   and k.role = d.role
   and private.norm_person_name(coalesce(k.first_name,'') || ' ' || coalesce(k.last_name,''))
     = private.norm_person_name(coalesce(d.first_name,'') || ' ' || coalesce(d.last_name,''))
  where d.student_id = any(p_merge_ids)
  order by d.id, k.sort_order, k.created_at, k.id;

  -- Three or more copies: the same person can sit on two of the copies being
  -- merged away and not on the kept one (prod 2026-12-04: 16 groups of 3+, and
  -- 97 groups with one contact repeated across copies). Fold each such contact
  -- into the EARLIEST of its matches, which then moves across in the step below,
  -- so the kept list never carries one person twice. The SELECT reads the map as
  -- it stood before this INSERT, so the earliest match is never itself mapped.
  insert into pg_temp._merge_contact_map (dup_id, keep_id)
  select distinct on (d.id) d.id, e.id
  from student_contacts d
  join student_contacts e
    on e.student_id = any(p_merge_ids)
   and e.id <> d.id
   and e.role = d.role
   and private.norm_person_name(coalesce(e.first_name,'') || ' ' || coalesce(e.last_name,''))
     = private.norm_person_name(coalesce(d.first_name,'') || ' ' || coalesce(d.last_name,''))
   and (e.created_at, e.id) < (d.created_at, d.id)
  where d.student_id = any(p_merge_ids)
    and not exists (select 1 from pg_temp._merge_contact_map mp where mp.dup_id = d.id)
    and not exists (select 1 from pg_temp._merge_contact_map mp where mp.dup_id = e.id)
  order by d.id, e.created_at, e.id;

  -- Fill the surviving contact from its duplicates. Aggregated per surviving
  -- contact: with 3+ copies several duplicates map to one, and UPDATE ... FROM
  -- over several rows uses an arbitrary one. Blank phone / email / relationship
  -- take the NEWEST duplicate's non-blank value. Notes are never dropped: every
  -- distinct note is kept (a do-not-release note can be a court order).
  update student_contacts k set
    phone        = coalesce(nullif(btrim(k.phone), ''), f.phone),
    email        = coalesce(nullif(btrim(k.email), ''), f.email),
    relationship = coalesce(nullif(btrim(k.relationship), ''), f.relationship),
    notes        = (select nullif(string_agg(n, '; ' order by o), '')
                      from (select distinct on (lower(btrim(x.notes))) btrim(x.notes) n, x.created_at o
                              from student_contacts x
                             where (x.id = k.id or x.id in (select mp2.dup_id from pg_temp._merge_contact_map mp2
                                                             where mp2.keep_id = k.id))
                               and nullif(btrim(x.notes), '') is not null
                             order by lower(btrim(x.notes)), x.created_at) z),
    updated_at   = now()
  from (
    select mp.keep_id,
           (array_agg(nullif(btrim(d.phone), '')        order by d.created_at desc) filter (where nullif(btrim(d.phone), '') is not null))[1]        as phone,
           (array_agg(nullif(btrim(d.email), '')        order by d.created_at desc) filter (where nullif(btrim(d.email), '') is not null))[1]        as email,
           (array_agg(nullif(btrim(d.relationship), '') order by d.created_at desc) filter (where nullif(btrim(d.relationship), '') is not null))[1] as relationship
    from pg_temp._merge_contact_map mp
    join student_contacts d on d.id = mp.dup_id
    group by mp.keep_id
  ) f
  where k.id = f.keep_id;

  begin
    update student_contacts c
       set student_id = p_keep_id,
           sort_order = c.sort_order + 1000,   -- after the kept list, order preserved
           updated_at = now()
     where c.student_id = any(p_merge_ids)
       and not exists (select 1 from pg_temp._merge_contact_map mp where mp.dup_id = c.id);
  exception when check_violation then
    raise exception 'One copy lists a person as allowed to pick up and the other lists the same person as do-not-release. Take them off one list from the child''s View / Edit on Rosters, then merge.'
      using errcode = 'MG003';
  end;

  -- ---- 3. attendance -----------------------------------------------------
  begin
    update attendance_records a
       set student_id = p_keep_id,
           released_to_contact_id = coalesce(
             (select mp.keep_id from pg_temp._merge_contact_map mp where mp.dup_id = a.released_to_contact_id),
             a.released_to_contact_id)
     where a.student_id = any(p_merge_ids);
  exception
    when unique_violation then
      raise exception 'Both copies have attendance taken for the same class on the same day. Email hello@enrops.com and we''ll merge these.'
        using errcode = 'MG003';
    when raise_exception then
      -- set_attendance_records_org_and_timestamp re-checks each moved row, e.g. a
      -- past release to someone the merged record lists as do-not-release.
      raise exception 'One copy''s attendance history does not fit the merged record (for example, a past pickup by someone now on the do-not-release list). Email hello@enrops.com and we''ll merge these.'
        using errcode = 'MG003';
  end;

  -- ---- 4. drop the duplicate contacts, keeping a copy in the log --------
  select coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) into v_dup_contacts
    from student_contacts c join pg_temp._merge_contact_map mp on mp.dup_id = c.id;
  delete from student_contacts c using pg_temp._merge_contact_map mp where c.id = mp.dup_id;

  -- ---- 5. history + the school's last-sent roster ------------------------
  update intelligence.enrollment_events set student_id = p_keep_id where student_id = any(p_merge_ids);

  update roster_email_sends r
     set roster_student_ids = (
       select array_agg(x order by x::text collate "C")
       from (select distinct case when e = any(p_merge_ids) then p_keep_id else e end as x
             from unnest(r.roster_student_ids) e) z)
   where r.roster_student_ids && p_merge_ids;

  -- ---- 6. log, then delete the copies ------------------------------------
  for m in select * from students where id = any(p_merge_ids) loop
    insert into student_merges (
      organization_id, kept_student_id, merged_student_id, merged_student, merged_contacts,
      moved_registration_ids, moved_attendance_ids, kept_before, choices, merged_by)
    values (
      v_keep.organization_id, p_keep_id, m.id, to_jsonb(m),
      coalesce((select jsonb_agg(x) from jsonb_array_elements(v_dup_contacts) x
                where (x->>'student_id')::uuid = m.id), '[]'::jsonb),
      coalesce((select array_agg(x::uuid) from jsonb_array_elements_text(v_regs_by -> m.id::text) x), '{}'),
      coalesce((select array_agg(x::uuid) from jsonb_array_elements_text(v_att_by -> m.id::text) x), '{}'),
      to_jsonb(v_keep), coalesce(p_choices, '{}'::jsonb), auth.uid());
  end loop;

  -- A copy marked "Not the same child" against some OTHER child keeps that
  -- answer: the pair moves onto the kept record instead of vanishing (which
  -- would re-suggest a pair an operator already said no to).
  insert into student_duplicate_dismissals (organization_id, student_a, student_b, dismissed_by, dismissed_at)
  select organization_id, least(na, nb), greatest(na, nb), dismissed_by, dismissed_at
  from (select d.organization_id, d.dismissed_by, d.dismissed_at,
               case when d.student_a = any(p_merge_ids) then p_keep_id else d.student_a end na,
               case when d.student_b = any(p_merge_ids) then p_keep_id else d.student_b end nb
          from student_duplicate_dismissals d
         where d.student_a = any(p_merge_ids) or d.student_b = any(p_merge_ids)) z
  where na <> nb
  on conflict do nothing;
  delete from student_duplicate_dismissals
   where student_a = any(p_merge_ids) or student_b = any(p_merge_ids);
  delete from students where id = any(p_merge_ids);

  return jsonb_build_object(
    'kept_student_id', p_keep_id,
    'merged', cardinality(p_merge_ids),
    'registrations_moved', cardinality(v_reg_ids),
    'attendance_moved', cardinality(v_att_ids),
    'contacts_combined', jsonb_array_length(v_dup_contacts));
end;
$fn$;

revoke all on function public.merge_students(uuid, uuid[], jsonb) from public, anon, authenticated;
grant execute on function public.merge_students(uuid, uuid[], jsonb) to authenticated, service_role;
