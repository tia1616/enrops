-- The other parent's own login also sees early drop-off / late pickup booked with
-- a shared child's camp (times and status only, never the price). Restates
-- my_shared_enrollments from 20261210a with that one key added. Needs 20261222a.
begin;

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
        'registration_addons', (select coalesce(jsonb_agg(jsonb_build_object('status', ra.status,
            'camp_addons', jsonb_build_object('kind', ca.kind, 'start_time', ca.start_time, 'end_time', ca.end_time))), '[]'::jsonb)
          from public.registration_addons ra join public.camp_addons ca on ca.id = ra.camp_addon_id
         where ra.registration_id = g.id),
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

commit;
