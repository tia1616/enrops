-- "Camps you asked about" (template interest_camps_open): emails each family who
-- filled in the provider's website "Get Notified" form (marketing_recipients
-- tagged 'website-notify' by website-lead-intake) the open camps that match the
-- interests they ticked - spring break, winter break, summer, no-school days.
-- The audience and the season rule live in lifecycle-automations-cron
-- (notifyCampsAudience.ts); this file adds the template and the ledger.
--
-- AT MOST ONE EMAIL A WEEK PER FAMILY (timing_override.min_days_between,
-- default 7): the cron looks daily, but a family emailed in the last week waits,
-- and camps published meanwhile go out together in their next email.
--
-- OPT-IN like every automation that is not in DEFAULT_ON_TEMPLATE_KEYS: no
-- automations row = nothing sends. Promotional (mailing_type 'marketing'), so it
-- honours marketing_suppressions and carries the unsubscribe link.
--
-- Provider-neutral: any provider whose website form feeds website-lead-intake
-- gets it. Nothing here names a tenant.
--
-- Staging first, then prod in its release pass.

begin;

alter table public.automation_templates
  drop constraint if exists automation_templates_trigger_type_check;
alter table public.automation_templates
  add constraint automation_templates_trigger_type_check
  check (trigger_type = any (array[
    'event_registration_confirmed','days_before_first_session','days_after_first_session',
    'session_midpoint','session_last_day','birthday','event_registration_abandoned',
    'survey_pending','contact_added','contact_dormant','days_after_engagement',
    'days_before_no_school','instructor_birthday','operator_initiated','partner_roster',
    'class_photos_uploaded','installment_reminder','final_class_photo',
    'days_after_last_session','notify_camps_open'
  ]));

-- Which family has been told about which camp. The send ledger
-- (automation_run_recipients) records EMAILS; this records the CAMPS in them, so
-- a camp published next month goes out without repeating this month's. Keyed on
-- the lower-cased address, not the marketing_recipients id, so a contact deleted
-- and re-added (or imported twice) is still the same family.
create table if not exists public.notify_program_announcements (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  email text not null check (email = lower(btrim(email)) and email <> ''),
  program_id uuid not null references public.programs(id) on delete cascade,
  automation_id uuid references public.automations(id) on delete set null,
  context_key text not null,
  announced_at timestamptz not null default now(),
  unique (organization_id, email, program_id)
);

-- Written and read only by the cron (service role). No family, operator or
-- anonymous caller has any business here: RLS on with no policies, and the
-- grants say the same thing (from 10/30 new tables get no automatic grants).
alter table public.notify_program_announcements enable row level security;
revoke all on public.notify_program_announcements from public, anon, authenticated;
grant select, insert on public.notify_program_announcements to service_role;

insert into public.automation_templates
  (key, display_name, description, trigger_type, applies_to_program_type, mailing_type,
   default_subject, default_body, default_timing, time_saved_minutes_per_send,
   push_to_parent_portal, is_v1_enabled, sort_order, audience, audiences, lifecycle_stage)
values (
  'interest_camps_open', 'Camps you asked about',
  'When you publish camps, tells every family who signed up on your website to hear about them. A family who ticked spring break hears about your spring break camps, and the same for winter break, summer and no-school days. The first email goes out the morning after camps go live, then at most one a week per family, so camps you add in between are bundled together (a camp starting before a family''s next weekly email goes out right away so they don''t miss it). Nobody hears about the same camp twice. Camps that are full, and camps a family already registered for with the same email, are left out.',
  'notify_camps_open', 'camps', 'marketing',
  'Good news: {{camp_kinds}} are open!',
  '<p style="margin:0 0 16px;">Hi {{first_name}},</p>' ||
  '<p style="margin:0 0 16px;">You asked us to let you know when our {{camp_kinds}} opened, and we''re so excited to share them with you. Registration is open now!</p>' ||
  '<p style="margin:0 0 16px;">Here''s what your camper can look forward to:</p>' ||
  '{{camp_list_block}}' ||
  '<p style="margin:0 0 16px;"><strong>Spots are limited</strong>, so save your child''s place today while there''s still room.</p>' ||
  '<p style="margin:0 0 16px;">We can''t wait to see your camper there! Questions? Just reply to this email.</p>',
  '{}'::jsonb,
  5, false, true, 25, 'families', array['families']::text[], 'anytime')
on conflict (key) do update set
  display_name = excluded.display_name, description = excluded.description,
  trigger_type = excluded.trigger_type, applies_to_program_type = excluded.applies_to_program_type,
  mailing_type = excluded.mailing_type, default_subject = excluded.default_subject,
  default_body = excluded.default_body, default_timing = excluded.default_timing,
  time_saved_minutes_per_send = excluded.time_saved_minutes_per_send,
  push_to_parent_portal = excluded.push_to_parent_portal, is_v1_enabled = excluded.is_v1_enabled,
  sort_order = excluded.sort_order, audience = excluded.audience, audiences = excluded.audiences,
  lifecycle_stage = excluded.lifecycle_stage;

commit;
