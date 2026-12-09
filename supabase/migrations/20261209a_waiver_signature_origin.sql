-- 20261209a: waiver signatures record where they were signed from.
--
-- waiver_signatures has had ip_address and user_agent since the beginning and
-- nothing ever wrote them (2,522 prod rows, 0 filled, 2026-12-09). A typed
-- signature with neither is weak evidence in a card dispute.
--
-- Two writers:
--   * checkout (create-registration edge function, service role) fills both
--     itself: the database would only see the function's own connection.
--   * the parent portal's WaiverGate inserts straight from the browser as
--     `authenticated`. For that path the DATABASE fills them, from the request
--     headers, and ignores anything the browser put there.
--
-- SECURITY INVOKER on purpose: current_user is then the real caller's role.
-- Evidence must never cost a family their signature, so any failure reading the
-- headers leaves the two columns empty and the row still saves.

begin;

create or replace function public.stamp_waiver_signature_origin()
returns trigger
language plpgsql
set search_path to ''
as $function$
declare
  v_headers jsonb;
begin
  if current_user::text in ('anon', 'authenticated') then
    new.ip_address := null;
    new.user_agent := null;
    begin
      v_headers := nullif(current_setting('request.headers', true), '')::jsonb;
      new.ip_address := left(coalesce(
        nullif(btrim(v_headers ->> 'cf-connecting-ip'), ''),
        nullif(btrim(split_part(coalesce(v_headers ->> 'x-forwarded-for', ''), ',', 1)), '')
      ), 100);
      new.user_agent := left(nullif(btrim(v_headers ->> 'user-agent'), ''), 500);
    exception when others then
      new.ip_address := null;
      new.user_agent := null;
    end;
  end if;
  return new;
end;
$function$;

revoke all on function public.stamp_waiver_signature_origin() from public, anon, authenticated;

drop trigger if exists waiver_signatures_stamp_origin on public.waiver_signatures;
create trigger waiver_signatures_stamp_origin
  before insert on public.waiver_signatures
  for each row execute function public.stamp_waiver_signature_origin();

commit;
