-- The free trial ends, and Pro is paid for every month.
--
-- RULES (Arielle 2026-12-31, approved by Jessica the same day):
--   - A new business has everything on until it reaches 50 paid registrations.
--   - It gets a heads-up at 40.
--   - At 50 it chooses Pro ($99/mo or $990/yr) or Free. If enrollment is open when
--     it reaches 50, the choice waits until the classes then on sale have started,
--     60 days at most (Arielle 2027-01-01).
--   - No choice = Free, never charged. Registration never stops on any plan.
--
-- HOW. organizations.platform_plan already answers "what can this business do", so
-- it gains two values and nothing reads a second column:
--   'trial'  everything on, no choice made yet
--   'pro'    everything on, paid through Stripe Billing
-- 'free' keeps its meaning: the registration tier. 'founding' and 'enterprise' are
-- agreed by hand and nothing here ever moves them. A business with the older full
-- setup (instructor_pay_model = 'legacy_own_platform') is not offered the choice.
--
-- platform_settings.plan_choice holds the numbers and a switch. With enabled=false
-- nobody is counted, emailed, shown a notice or moved.
--
-- NO EXISTING BUSINESS IS MOVED HERE. Putting current 'free' businesses on 'trial'
-- is a separate, deliberate step at go-live.
begin;

alter table public.organizations drop constraint organizations_platform_plan_check;
alter table public.organizations add constraint organizations_platform_plan_check
  check (platform_plan is not null and platform_plan = any (array[
    'pilot','free','flat_monthly','per_registration','hybrid','enterprise','founding','trial','pro']));

insert into public.platform_settings (key, value) values ('plan_choice', jsonb_build_object(
  'enabled', false,
  'choose_at', 50,
  'heads_up_at', 40,
  'days_to_choose', 14,
  'max_wait_days', 60,
  'pro_monthly_cents', 9900,
  'pro_yearly_cents', 99000))
on conflict (key) do nothing;

-- One row per business that has reached a milestone or has a Stripe customer.
create table public.organization_plan_billing (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  reached_at timestamptz,            -- first seen at choose_at; never cleared by later refunds
  choice_opens_on date,              -- fixed when reached, so new classes cannot push it back forever
  choice_deadline date,              -- set only once the "choose" email has gone out
  chosen_at timestamptz,
  chosen_by uuid,                    -- null when nobody chose and it moved to Free by itself
  stripe_customer_id text unique,
  stripe_subscription_id text unique,
  subscription_status text,
  billing_interval text check (billing_interval in ('month','year')),
  current_period_end timestamptz,
  ends_at_period_end boolean not null default false,
  past_due_since timestamptz,
  updated_at timestamptz not null default now()
);
comment on table public.organization_plan_billing is
  'Trial milestone and Stripe subscription state per business. Written only by the plan-billing edge functions; businesses read it through plan_summary().';

-- Email ledger: claimed before sending, so overlapping runs never send twice.
create table public.organization_plan_notices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  kind text not null,
  ref text not null default '',
  recipients integer not null default 0,
  created_at timestamptz not null default now(),
  unique (organization_id, kind, ref)
);

alter table public.organization_plan_billing enable row level security;
alter table public.organization_plan_notices enable row level security;
revoke all on public.organization_plan_billing, public.organization_plan_notices from public, anon, authenticated;
grant select, insert, update, delete on public.organization_plan_billing, public.organization_plan_notices to service_role;

-- A change of plan is recorded beside the other money changes.
create function public.audit_organization_plan() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.organization_money_audit
    (organization_id, column_name, old_value, new_value, changed_by, changed_by_email)
  values (new.id, 'platform_plan', old.platform_plan, new.platform_plan, auth.uid(),
          nullif(btrim(coalesce(auth.jwt() ->> 'email', '')), ''));
  return new;
end $$;
revoke all on function public.audit_organization_plan() from public, anon, authenticated;
create trigger trg_audit_organization_plan after update of platform_plan on public.organizations
  for each row when (old.platform_plan is distinct from new.platform_plan)
  execute function public.audit_organization_plan();

-- THE count. Money collected and not fully refunded, price above zero. Every
-- screen, email and decision reads this one function.
create function public.org_paid_registration_count(p_org uuid) returns integer
language sql stable security definer set search_path = public, pg_temp as $$
  select count(*)::int from registrations
   where organization_id = p_org and payment_status in ('paid','partial') and coalesce(amount_cents, 0) > 0
$$;
revoke all on function public.org_paid_registration_count(uuid) from public, anon, authenticated;
grant execute on function public.org_paid_registration_count(uuid) to service_role;

create function public.plan_choice_setting(p_key text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  select value -> p_key into v from platform_settings where key = 'plan_choice';
  if v is null then raise exception 'platform_settings.plan_choice has no %', p_key; end if;
  return v;
end $$;
revoke all on function public.plan_choice_setting(text) from public, anon, authenticated;
grant execute on function public.plan_choice_setting(text) to service_role;

-- Today for a business. organizations.timezone has no CHECK, and one bad value must
-- not stop the nightly job for everybody else.
create function public.plan_today(p_timezone text) returns date
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return (now() at time zone coalesce(p_timezone, 'America/Los_Angeles'))::date;
exception when invalid_parameter_value then
  return (now() at time zone 'America/Los_Angeles')::date;
end $$;
revoke all on function public.plan_today(text) from public, anon, authenticated;
grant execute on function public.plan_today(text) to service_role;

-- Where a trial business stands today. Shared by the screen and the nightly job,
-- so a notice can never disagree with an email. 'reached' lasts only until the next
-- nightly run, which works out when the choice opens.
--   none | heads_up | reached | waiting | choose | overdue
create function public.plan_trial_phase(p_count int, p_reached timestamptz, p_opens date, p_deadline date, p_today date)
returns text language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when p_reached is null and p_count < (plan_choice_setting('heads_up_at'))::int then 'none'
    when p_reached is null and p_count >= (plan_choice_setting('choose_at'))::int then 'reached'
    when p_reached is null then 'heads_up'
    when p_today < p_opens then 'waiting'
    when p_deadline is null or p_today <= p_deadline then 'choose'  -- the deadline day is theirs
    else 'overdue' end
$$;
revoke all on function public.plan_trial_phase(int, timestamptz, date, date, date) from public, anon, authenticated;
grant execute on function public.plan_trial_phase(int, timestamptz, date, date, date) to service_role;

-- Nightly: note who has reached the number, and say which email each trial
-- business is due. Sends nothing and moves nobody.
create function public.plan_choice_due(p_org uuid default null, p_today date default null)
returns table (organization_id uuid, kind text, paid_count int, opens_on date, deadline date, clock_started boolean)
language plpgsql security definer set search_path = public, pg_temp as $$
declare o record; b organization_plan_billing; v_count int; v_today date; v_phase text;
begin
  if not (plan_choice_setting('enabled'))::boolean then return; end if;
  for o in
    select org.id, org.timezone from organizations org
     where org.platform_plan = 'trial' and org.status = 'active'
       and org.instructor_pay_model = 'enrops_platform' and not coalesce(org.is_internal, false)
       and (p_org is null or org.id = p_org)
  loop
    v_today := coalesce(p_today, plan_today(o.timezone));
    v_count := org_paid_registration_count(o.id);
    b := null;
    select * into b from organization_plan_billing x where x.organization_id = o.id;
    if b.reached_at is null and v_count >= (plan_choice_setting('choose_at'))::int then
      insert into organization_plan_billing as t (organization_id, reached_at, choice_opens_on)
      values (o.id, now(), least(v_today + (plan_choice_setting('max_wait_days'))::int, coalesce((
        select max(p.first_session_date) from programs p
         where p.organization_id = o.id and p.status = 'open' and p.first_session_date > v_today
           and not coalesce(p.runs_own_registration, false)), v_today)))
      on conflict on constraint organization_plan_billing_pkey do update
        set reached_at = excluded.reached_at, choice_opens_on = excluded.choice_opens_on, updated_at = now()
        where t.reached_at is null;
      select * into b from organization_plan_billing x where x.organization_id = o.id;
    end if;
    v_phase := plan_trial_phase(v_count, b.reached_at, b.choice_opens_on, b.choice_deadline, v_today);
    if v_phase = 'none' then continue; end if;
    -- Three days out, the reminder replaces the first "choose" email.
    if v_phase = 'choose' and b.choice_deadline is not null and v_today >= b.choice_deadline - 3 then
      v_phase := 'last_days';
    end if;
    organization_id := o.id; kind := v_phase; paid_count := v_count;
    opens_on := b.choice_opens_on;
    -- The email names a deadline, so the one it will get is worked out here. It is
    -- stored only once the email has gone out (start_plan_choice_clock).
    clock_started := b.choice_deadline is not null;
    deadline := coalesce(b.choice_deadline, v_today + (plan_choice_setting('days_to_choose'))::int);
    return next;
  end loop;
end $$;
revoke all on function public.plan_choice_due(uuid, date) from public, anon, authenticated;
grant execute on function public.plan_choice_due(uuid, date) to service_role;

-- The "choose" email went out, so the clock starts. Only the first one counts.
create function public.start_plan_choice_clock(p_org uuid, p_today date default null) returns date
language plpgsql security definer set search_path = public, pg_temp as $$
declare v date;
begin
  update organization_plan_billing b
     set choice_deadline = coalesce(p_today, plan_today(o.timezone)) + (plan_choice_setting('days_to_choose'))::int,
         updated_at = now()
    from organizations o
   where b.organization_id = p_org and o.id = p_org and b.choice_deadline is null;
  select choice_deadline into v from organization_plan_billing where organization_id = p_org;
  return v;
end $$;
revoke all on function public.start_plan_choice_clock(uuid, date) from public, anon, authenticated;
grant execute on function public.start_plan_choice_clock(uuid, date) to service_role;

-- Trial to Free: chosen (p_by set), or the time ran out (p_by null). Returns
-- false if the business is no longer on trial, so a Pro payment landing at the
-- same moment wins. When nobody chose, the deadline is re-checked here.
create function public.end_trial_on_free(p_org uuid, p_by uuid default null, p_today date default null) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_plan text; v_tz text; v_deadline date;
begin
  select platform_plan, timezone into v_plan, v_tz
    from organizations where id = p_org for update;
  if v_plan is distinct from 'trial' then return false; end if;
  if p_by is null then
    select choice_deadline into v_deadline from organization_plan_billing where organization_id = p_org;
    if v_deadline is null or coalesce(p_today, plan_today(v_tz)) <= v_deadline then return false; end if;
  end if;
  update organizations set platform_plan = 'free' where id = p_org;
  insert into organization_plan_billing as t (organization_id, chosen_at, chosen_by) values (p_org, now(), p_by)
  on conflict on constraint organization_plan_billing_pkey do update
    set chosen_at = excluded.chosen_at, chosen_by = excluded.chosen_by, updated_at = now();
  return true;
end $$;
revoke all on function public.end_trial_on_free(uuid, uuid, date) from public, anon, authenticated;
grant execute on function public.end_trial_on_free(uuid, uuid, date) to service_role;

-- Stripe's current answer about one subscription, applied in one step. The caller
-- always re-reads the subscription from Stripe first, so late or repeated events
-- are harmless. Returns the plan before and after.
create function public.apply_plan_subscription(
  p_org uuid, p_customer text, p_subscription text, p_status text, p_interval text,
  p_amount_cents int, p_period_end timestamptz, p_ends_at_period_end boolean)
returns table (plan_before text, plan_after text, ignored boolean)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_plan text; b organization_plan_billing;
  v_on boolean := p_status in ('active','trialing','past_due');
begin
  select platform_plan into v_plan from organizations where id = p_org for update;
  if v_plan is null then raise exception 'no such business %', p_org; end if;
  select * into b from organization_plan_billing where organization_id = p_org;
  plan_before := v_plan; plan_after := v_plan; ignored := false;

  -- An old subscription ending must not switch off a newer one that is running.
  if b.stripe_subscription_id is distinct from p_subscription and not v_on
     and b.stripe_subscription_id is not null then
    ignored := true; return next; return;
  end if;

  insert into organization_plan_billing as t
    (organization_id, stripe_customer_id, stripe_subscription_id, subscription_status, billing_interval,
     current_period_end, ends_at_period_end, past_due_since, chosen_at)
  values (p_org, p_customer, p_subscription, p_status, p_interval, p_period_end, coalesce(p_ends_at_period_end, false),
          case when p_status = 'past_due' then now() end, case when v_on then now() end)
  on conflict on constraint organization_plan_billing_pkey do update set
    stripe_customer_id = excluded.stripe_customer_id,
    stripe_subscription_id = excluded.stripe_subscription_id,
    subscription_status = excluded.subscription_status,
    billing_interval = excluded.billing_interval,
    current_period_end = excluded.current_period_end,
    ends_at_period_end = excluded.ends_at_period_end,
    past_due_since = case when p_status = 'past_due' then coalesce(t.past_due_since, now()) end,
    chosen_at = coalesce(t.chosen_at, excluded.chosen_at),
    updated_at = now();

  -- Agreed by hand: the payment is recorded, the plan never moves.
  if v_plan not in ('founding','enterprise') then
    if v_on then plan_after := 'pro';
    elsif v_plan = 'pro' then plan_after := 'free';
    end if;
  end if;
  -- An ended subscription clears the price only as Pro ends. It is re-read every
  -- night, and must not wipe a price somebody agreed by hand afterwards.
  update organizations
     set platform_plan = plan_after,
         platform_monthly_cents = case
           when v_on and p_interval = 'year' then round(p_amount_cents / 12.0)::int
           when v_on then p_amount_cents
           when v_plan = 'pro' then 0
           else platform_monthly_cents end
   where id = p_org;
  return next;
end $$;
revoke all on function public.apply_plan_subscription(uuid, text, text, text, text, int, timestamptz, boolean) from public, anon, authenticated;
grant execute on function public.apply_plan_subscription(uuid, text, text, text, text, int, timestamptz, boolean) to service_role;

-- What the Plan page and the notice show. Owners and admins of that business only.
create function public.plan_summary(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare o record; b organization_plan_billing; v_count int; v_today date; v_offered boolean;
begin
  if not can_admin_org(p_org) then raise exception 'not allowed' using errcode = '42501'; end if;
  select platform_plan, instructor_pay_model, timezone, status, is_internal into o from organizations where id = p_org;
  select * into b from organization_plan_billing where organization_id = p_org;
  v_offered := (plan_choice_setting('enabled'))::boolean
    and o.instructor_pay_model = 'enrops_platform' and o.platform_plan not in ('founding','enterprise')
    and o.status = 'active' and not coalesce(o.is_internal, false);
  v_count := org_paid_registration_count(p_org);
  v_today := plan_today(o.timezone);
  return jsonb_build_object(
    'plan', o.platform_plan,
    'offered', v_offered,
    'phase', case when v_offered and o.platform_plan = 'trial'
      then plan_trial_phase(v_count, b.reached_at, b.choice_opens_on, b.choice_deadline, v_today) else 'none' end,
    'paid_count', v_count,
    'choose_at', plan_choice_setting('choose_at'),
    'days_to_choose', plan_choice_setting('days_to_choose'),
    'opens_on', b.choice_opens_on,
    'deadline', b.choice_deadline,
    'pro_monthly_cents', plan_choice_setting('pro_monthly_cents'),
    'pro_yearly_cents', plan_choice_setting('pro_yearly_cents'),
    'has_customer', b.stripe_customer_id is not null,
    'subscription_status', b.subscription_status,
    'billing_interval', b.billing_interval,
    'current_period_end', b.current_period_end,
    'ends_at_period_end', coalesce(b.ends_at_period_end, false));
end $$;
revoke all on function public.plan_summary(uuid) from public, anon;
grant execute on function public.plan_summary(uuid) to authenticated, service_role;

-- New businesses start on 'trial'. One word changes in provision_operator_org, so
-- it is changed in place rather than restated; a body that is not the expected one
-- stops the migration.
do $$
declare
  v_def text := pg_get_functiondef('public.provision_operator_org(text,text)'::regprocedure);
  v_old text := 'VALUES (v_name, v_slug, v_email, ''free'', true,';
begin
  if (length(v_def) - length(replace(v_def, v_old, ''))) <> length(v_old) then
    raise exception 'provision_operator_org is not the version this expects';
  end if;
  execute replace(v_def, v_old, 'VALUES (v_name, v_slug, v_email, ''trial'', true,');
end $$;

commit;
