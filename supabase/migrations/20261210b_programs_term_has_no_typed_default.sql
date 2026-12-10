-- programs.term defaulted to a typed 'FA26'. Anything that created a class
-- without naming its term would have filed it under Fall 2026 forever, in
-- silence. Every writer names the term today (QuickProgramBuilder,
-- ProgramWizardNew, duplicate_program), and the column is NOT NULL, so without
-- the default a writer that forgets fails loudly instead.
--
-- Safe alone and in either order with the app: nothing relies on the default.
alter table public.programs alter column term drop default;
