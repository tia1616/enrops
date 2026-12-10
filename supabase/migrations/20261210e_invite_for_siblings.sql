-- One login invite for several of a family's children.
--
-- All or nothing: somebody on ONE child's do-not-release list gets no email about
-- the others either, until the parent unticks that child themselves. Every rule
-- is invite_student_parent's own; a child the person already has is skipped.
begin;

create or replace function public.invite_student_parents(
  p_student_ids uuid[], p_first_name text, p_last_name text, p_email text)
returns table (id uuid, student_id uuid)
language plpgsql set search_path to 'public', 'pg_temp'
as $$
declare
  v_kid uuid;
  v_kids uuid[] := array(select distinct k from unnest(p_student_ids) k where k is not null);
  v_any boolean := false;
begin
  if cardinality(v_kids) not between 1 and 10 then
    raise exception 'Choose at least one child.' using errcode = 'PF001';
  end if;
  foreach v_kid in array v_kids loop
    continue when exists (select 1 from public.student_parents sp
                           where sp.student_id = v_kid and sp.removed_at is null and sp.accepted_at is not null
                             and sp.invited_email = lower(btrim(coalesce(p_email, ''))));
    begin
      id := public.invite_student_parent(v_kid, p_first_name, p_last_name, p_email);
    exception when sqlstate 'PF001' then
      -- Say which child, when there is more than one to choose from.
      if cardinality(v_kids) > 1 and (sqlerrm like '%do-not-release%' or sqlerrm like '%registered for a class%') then
        raise exception '%: % No email was sent.',
          coalesce((select s.first_name from public.students s where s.id = v_kid), 'One child'), sqlerrm using errcode = 'PF001';
      end if;
      raise;
    end;
    student_id := v_kid;
    v_any := true;
    return next;
  end loop;
  if not v_any then
    raise exception 'They already have a login for this child.' using errcode = 'PF001';
  end if;
end
$$;
revoke all on function public.invite_student_parents(uuid[], text, text, text) from public, anon;
grant execute on function public.invite_student_parents(uuid[], text, text, text) to authenticated;

commit;
