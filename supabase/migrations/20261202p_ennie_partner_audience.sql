-- 20261202p: Ask Ennie for partners (Jessica 2026-12-02, "just build").
--
-- A partner login (a park, a school) can now ask Ennie from the partner portal.
-- Ennie answers a partner ONLY from the partner guides (src/content/partner-guides)
-- and a provider ONLY from the provider guides. Each row records which one, set
-- by ennie-help after it has checked the caller, never by the browser.
--
-- organization_id stays the provider the partner works with (NOT NULL, FK): the
-- partner was checked to hold a live partner_portal_access grant at that
-- organization. Reads are unchanged: ennie_questions_own_read lets a person
-- read their OWN rows (and platform admins all), so a provider never sees a
-- partner's questions, and a partner never sees anyone else's.
--
-- Additive: existing rows are all provider questions (the default). Grants are
-- unchanged (authenticated keeps SELECT on the table and UPDATE on rating only;
-- inserts stay service-role only, from ennie-help).
--
-- PROD ORDER: this migration BEFORE ennie-help is deployed (the function writes
-- and filters on the column) AND before the frontend (the platform Ennie
-- questions page selects it).

alter table public.ennie_questions
  add column if not exists audience text not null default 'provider';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ennie_questions_audience_check'
                   and conrelid = 'public.ennie_questions'::regclass) then
    alter table public.ennie_questions
      add constraint ennie_questions_audience_check check (audience in ('provider', 'partner'));
  end if;
end $$;

comment on column public.ennie_questions.audience is
  'Who asked: provider (an org member, answered from the provider guides) or partner (a partner portal login, answered from the partner guides). Set by ennie-help after its access check.';
