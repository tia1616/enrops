-- 20261208a: the lifecycle email jobs prove who they are.
--
-- lifecycle-automations-cron (verify_jwt = false) now refuses any caller that is
-- not the scheduler (X-Cron-Secret), another edge function (service key), or a
-- signed-in editor previewing. Its two pg_cron jobs used to call it with only the
-- public anon key, which is exactly what it now refuses. This restates both jobs
-- to send X-Cron-Secret from the vault entry enrops_cron_secret - the same
-- pattern process-installments-daily and session-confirmation-daily already use.
-- The function reads the same value from its CRON_SECRET env var.
--
-- ORDER (fail-safe first): apply THIS before deploying the new function. The
-- old function ignores the extra header, so this step alone changes nothing;
-- the new function without this step would stop every welcome and daily email.
--
-- Staging has neither job, so this is a no-op there. Each job keeps its own URL
-- (read from the job as it stands) and its schedule; only the headers change,
-- and the anon bearer is dropped (the function's gateway check is off, so it
-- was never needed, and it now proves nothing).

do $$
declare
  j record;
  v_url text;
  v_body text;
begin
  if not exists (select 1 from vault.secrets where name = 'enrops_cron_secret') then
    raise exception 'vault secret enrops_cron_secret is missing; the jobs would send an empty header';
  end if;

  for j in
    select jobid, jobname, command
    from cron.job
    where jobname in ('lifecycle-automations-daily', 'lifecycle-welcome-sweep')
  loop
    v_url := substring(j.command from 'url := ''([^'']+)''');
    if v_url is null or v_url not like '%/functions/v1/lifecycle-automations-cron' then
      raise exception 'job % has an unexpected command; not restating it', j.jobname;
    end if;
    v_body := case j.jobname
      when 'lifecycle-welcome-sweep' then '{"sweep_welcome": true}'
      else '{}'
    end;

    perform cron.alter_job(
      j.jobid,
      command := format($cmd$
  SELECT net.http_post(
    url := %L,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Cron-Secret', (select decrypted_secret from vault.decrypted_secrets where name = 'enrops_cron_secret')
    ),
    body := %L::jsonb,
    timeout_milliseconds := 140000
  );
$cmd$, v_url, v_body)
    );
  end loop;
end $$;
