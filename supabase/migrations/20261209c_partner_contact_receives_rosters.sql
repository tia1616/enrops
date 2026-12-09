-- 20261209c: choose which people at a school partner get class rosters.
--
-- Until now the automatic roster went to EVERY contact at the partner, so the
-- only way to stop one person getting it was "No longer here" or removing them
-- (a PTO president asked that rosters go to the front office instead,
-- 2026-10-07). Default true, so nobody stops getting rosters until a provider
-- unticks them.

alter table public.partner_contacts
  add column if not exists receives_rosters boolean not null default true;

comment on column public.partner_contacts.receives_rosters is
  'Automatic class rosters (lifecycle-automations-cron partner_roster) go to this person. Also pre-ticks them when a provider emails a roster by hand.';
