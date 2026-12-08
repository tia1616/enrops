-- Review ask batches: a one-off review letter to a list of past families,
-- sent through the existing review ask (lifecycle-automations-cron
-- review_request, days_after_last_session) so it keeps the tracked review-go
-- link, the 3-day reminder to non-clickers, the staff / opt-out exclusions and
-- the results panel.
--
-- Until now every review_asks row was one REGISTRATION. A past family on the
-- mailing list (marketing_recipients) often has none: 1,932 of the 2,659 J2S
-- families in am_afterschool / enrops_registration / squarespace_summer have no
-- enrops registration. A batch row is one FAMILY instead: registration_id NULL,
-- recipient_id -> marketing_recipients, names stored on the row.
--
-- The batch holds what is specific to the letter: when it may send, its copy
-- (one-child body + 0-or-2+-children body), and the sender. Sender is a display
-- name + LOCAL PART only: the cron puts it on the org's own verified sending
-- domain, so a batch can never send from a domain Resend has not verified.
--
-- Rows are created by Claude in SQL at arm time (no UI). Written only by the
-- service role; admins read their own org.

begin;

create table if not exists public.review_ask_batches (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  automation_id uuid not null references public.automations(id) on delete cascade,
  label text not null,
  -- review_asks.term for every row of the batch: the reminder and the results
  -- panel group by (term, family_email). Not a program term.
  term text not null,
  send_after timestamptz not null,
  subject text not null check (length(trim(subject)) > 0),
  body text not null check (length(trim(body)) > 0),
  -- Used when the family has 0 or 2+ child names on file. NULL = use body.
  body_multi_child text,
  sender_name text,
  sender_local_part text check (sender_local_part is null or sender_local_part ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  reply_to text check (reply_to is null or reply_to ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  -- false when the letter carries its own sign-off (the org signature would
  -- sign it a second time).
  include_signature boolean not null default true,
  created_at timestamptz not null default now()
);
comment on table public.review_ask_batches is
  'One-off review letter to a list of families (review_asks rows with batch_id). Sent by lifecycle-automations-cron on the evening sweep once send_after passes, capped per run. Sends ONLY while its automation (review_request) is enabled on trigger days_after_last_session: check both before arming. Written by service role only.';
-- Lets review_asks tie a row to a batch OF ITS OWN automation (composite FK below).
alter table public.review_ask_batches add constraint review_ask_batches_id_automation_key unique (id, automation_id);

alter table public.review_ask_batches enable row level security;
create policy review_ask_batches_read on public.review_ask_batches
  for select to authenticated using (check_org_access(organization_id));
revoke all on public.review_ask_batches from anon, authenticated;
grant select on public.review_ask_batches to authenticated;
grant all on public.review_ask_batches to service_role;

alter table public.review_asks
  alter column registration_id drop not null,
  -- No single-column FK here: review_asks_batch_same_automation (below) is the
  -- ONLY link to review_ask_batches. A second one makes PostgREST refuse the
  -- cron's review_ask_batches embed ("more than one relationship"), which fails
  -- the whole review automation, registration asks included.
  add column if not exists batch_id uuid,
  add column if not exists recipient_id uuid references public.marketing_recipients(id) on delete set null,
  add column if not exists parent_first_name text,
  add column if not exists child_first_names text[] not null default '{}';

alter table public.review_asks drop constraint if exists review_asks_variant_check;
alter table public.review_asks add constraint review_asks_variant_check
  check (variant in ('standard', 'withdrawn', 'past_family'));

-- A row is a registration ask XOR a batch ask.
alter table public.review_asks add constraint review_asks_registration_or_batch
  check ((registration_id is not null and batch_id is null)
      or (registration_id is null and batch_id is not null and variant = 'past_family'));

-- A row's batch must belong to the row's own automation (and so its org).
alter table public.review_asks add constraint review_asks_batch_same_automation
  foreign key (batch_id, automation_id) references public.review_ask_batches (id, automation_id) on delete cascade;

-- family_email is the dedup key everywhere (cron, click record, the index
-- below): it must already be lower(trim()).
alter table public.review_asks add constraint review_asks_family_email_normalized
  check (family_email = lower(trim(family_email)));

-- One past-family letter per family per org, across every batch.
create unique index if not exists review_asks_past_family_once
  on public.review_asks (organization_id, family_email) where batch_id is not null;

-- The cron's "what is due" read.
create index if not exists review_asks_batch_due_idx
  on public.review_asks (batch_id) where batch_id is not null and asked_at is null;

-- Results panel: batch rows have no program, so label them by the batch.
create or replace function public.review_ask_stats(p_org uuid)
returns table (program_id uuid, program_name text, term text, families_asked bigint,
               withdrawn_asked bigint, clicked bigint, reminded bigint, clicked_after_reminder bigint,
               last_asked_at timestamptz)
language sql stable security definer set search_path = public as $$
  -- One row per FAMILY first, then count families. "Withdrawn" = the family got
  -- the withdrawn wording, i.e. EVERY covered registration was withdrawn (the
  -- same rule groupReviewFamilies uses); a family with one active and one
  -- refunded child got the standard email and is not counted as withdrawn.
  with fam as (
    select ra.program_id, ra.term, ra.family_email,
           min(b.label) as batch_label,
           bool_or(ra.asked_at is not null) as asked,
           bool_and(ra.variant = 'withdrawn') as withdrawn,
           bool_or(ra.first_clicked_at is not null) as clicked,
           bool_or(ra.reminded_at is not null) as reminded,
           bool_or(ra.reminded_at is not null and ra.first_clicked_at > ra.reminded_at) as clicked_after,
           max(ra.asked_at) as last_asked
      from review_asks ra
      left join review_ask_batches b on b.id = ra.batch_id
     where ra.organization_id = p_org and check_org_access(p_org)
     group by ra.program_id, ra.term, ra.family_email
  )
  select fam.program_id,
         coalesce(p.curriculum, min(fam.batch_label), '(deleted class)'),
         fam.term,
         count(*) filter (where asked),
         count(*) filter (where asked and withdrawn),
         count(*) filter (where clicked),
         count(*) filter (where reminded),
         count(*) filter (where clicked_after),
         max(last_asked)
    from fam left join programs p on p.id = fam.program_id
   group by fam.program_id, p.curriculum, fam.term;
$$;
revoke all on function public.review_ask_stats(uuid) from public, anon;
grant execute on function public.review_ask_stats(uuid) to authenticated, service_role;

commit;
