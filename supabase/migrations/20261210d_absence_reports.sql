-- A parent says ahead of time that a child will miss a class day.
--
-- NOT attendance. attendance_records is the instructor's own record of who was in
-- the room; this is only what the family said, shown beside it. Keyed on the
-- registration, so it follows a child moved to another class or a merged record.
--
-- Written only by set_absences() (the parent, or the other parent with their own
-- login). Read by the business and by whoever is teaching that day.

begin;

create table if not exists public.absence_reports (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  registration_id uuid not null references public.registrations(id) on delete cascade,
  session_date date not null,
  note text,
  reported_by uuid references public.parents(id) on delete set null,
  reported_at timestamptz not null default now(),
  withdrawn_at timestamptz,
  changes integer not null default 1,
  unique (registration_id, session_date)
);
create index if not exists absence_reports_org_date on public.absence_reports (organization_id, session_date);
create index if not exists absence_reports_reported_by on public.absence_reports (reported_by);

alter table public.absence_reports enable row level security;
revoke all on public.absence_reports from anon, authenticated;
grant select on public.absence_reports to authenticated;
grant all on public.absence_reports to service_role;

drop policy if exists absence_member_read on public.absence_reports;
create policy absence_member_read on public.absence_reports for select to authenticated
  using (public.is_org_member(organization_id) or public.is_platform_admin());
drop policy if exists absence_instructor_read on public.absence_reports;
create policy absence_instructor_read on public.absence_reports for select to authenticated
  using (exists (select 1 from public.registrations r
                  where r.id = absence_reports.registration_id
                    and private.instructor_attendance_access(r.program_id, r.camp_session_id, absence_reports.session_date)));

comment on table public.absence_reports is
  'A family''s heads-up that a child will miss a class day. Not attendance. Live while withdrawn_at is null; written only by set_absences().';

-- Every class day this parent may still report: theirs or shared with them,
-- confirmed, not over yet (the class's own end time, in the business's timezone).
-- p_org_id null means every business (set_absences checks against it).
create or replace function public.my_absence_days(p_org_id uuid default null)
returns table (registration_id uuid, organization_id uuid, student_id uuid, first_name text, class_name text, site text,
               session_date date, start_time text, end_time text, absent boolean, note text)
language sql stable security definer set search_path to 'public', 'pg_temp'
as $$
  select r.id, r.organization_id, st.id, st.first_name, p.curriculum, pl.name,
         s.entry_date, s.session_time, s.session_end_time,
         a.id is not null, a.note
    from public.registrations r
    join public.students st on st.id = r.student_id
    join public.programs p on p.id = r.program_id
    join public.organizations o on o.id = r.organization_id
    left join public.program_locations pl on pl.id = p.program_location_id
    cross join lateral public.derive_program_session_schedule(p.id) s
    left join public.absence_reports a
      on a.registration_id = r.id and a.session_date = s.entry_date and a.withdrawn_at is null
   where public.current_parent_id() is not null
     and (p_org_id is null or r.organization_id = p_org_id)
     and r.status = 'confirmed' and r.cancelled_at is null
     -- Cancelling a class leaves its registrations confirmed until refunded.
     and p.status is distinct from 'cancelled'
     -- Whoever may change this child's pickup may report them out. NOT "whoever
     -- paid": a removed other parent keeps the classes they paid for, not this.
     and ((st.parent_id = public.current_parent_id()
           and (r.parent_id = public.current_parent_id() or not st.added_by_guest_checkout))
          or st.id in (select private.my_shared_student_ids()))
     and s.kind = 'session'
     and s.entry_date + case when s.session_end_time ~* '^\s*(0?[1-9]|1[0-2]):[0-5]\d\s*(AM|PM)\s*$'
                             then to_timestamp(s.session_end_time, 'HH12:MI AM')::time
                             else time '23:59:59' end
         > now() at time zone coalesce(o.timezone, 'America/Los_Angeles')
   order by s.entry_date, p.curriculum, st.first_name, r.id
$$;
revoke all on function public.my_absence_days(uuid) from public, anon;
grant execute on function public.my_absence_days(uuid) to authenticated;

-- Report (p_absent true) or take back (false). p_items: [{registration_id, date}].
-- All or nothing. Returns only the ids that really changed, so nothing is
-- announced twice. PF001 messages are written for a parent.
create or replace function public.set_absences(p_items jsonb, p_absent boolean, p_note text default null)
returns uuid[] language plpgsql security definer set search_path to 'public', 'pg_temp'
as $$
declare
  v_me uuid := public.current_parent_id();
  v_note text := nullif(left(btrim(coalesce(p_note, '')), 300), '');
  v_want integer;
  v_rows jsonb;
  v_out uuid[];
begin
  if v_me is null then
    raise exception 'Please sign in again.' using errcode = 'PF001';
  end if;
  if p_absent is null or jsonb_typeof(p_items) is distinct from 'array'
     or jsonb_array_length(p_items) not between 1 and 40 then
    raise exception 'Choose up to 40 class days.' using errcode = 'PF001';
  end if;

  with want as (
    select distinct i->>'registration_id' as reg, i->>'date' as day from jsonb_array_elements(p_items) i
  )
  select (select count(*) from want),
         (select jsonb_agg(jsonb_build_object('reg', d.registration_id, 'org', d.organization_id, 'day', d.session_date))
            from public.my_absence_days() d
            join want w on w.reg = d.registration_id::text and w.day = d.session_date::text)
    into v_want, v_rows;
  if v_rows is null or jsonb_array_length(v_rows) <> v_want then
    raise exception 'That class is over or has changed. Please refresh the page and try again.' using errcode = 'PF001';
  end if;

  if p_absent then
    with ins as (
      insert into public.absence_reports as a (organization_id, registration_id, session_date, note, reported_by)
      select (x->>'org')::uuid, (x->>'reg')::uuid, (x->>'day')::date, v_note, v_me from jsonb_array_elements(v_rows) x
      on conflict (registration_id, session_date) do update
         set withdrawn_at = null, note = excluded.note, reported_by = excluded.reported_by,
             reported_at = now(), changes = a.changes + 1
       where a.withdrawn_at is not null
      returning a.id
    )
    select array_agg(id) into v_out from ins;
  else
    with upd as (
      update public.absence_reports a set withdrawn_at = now(), changes = a.changes + 1
        from jsonb_array_elements(v_rows) x
       where a.registration_id = (x->>'reg')::uuid and a.session_date = (x->>'day')::date and a.withdrawn_at is null
      returning a.id
    )
    select array_agg(id) into v_out from upd;
  end if;

  -- Each change emails an instructor, so a day cannot be flipped without end.
  -- Only reporting is stopped: taking one back must always work.
  if p_absent and exists (select 1 from public.absence_reports where id = any(v_out) and changes > 9) then
    raise exception 'That day has been changed a lot already. Please email us instead.' using errcode = 'PF001';
  end if;
  return coalesce(v_out, '{}');
end
$$;
revoke all on function public.set_absences(jsonb, boolean, text) from public, anon;
grant execute on function public.set_absences(jsonb, boolean, text) to authenticated;

commit;
