// lifecycle-automations-cron — fires informational automations (Welcome,
// Mid-recap, etc.) once per day. Reads enabled automations across all orgs,
// resolves per-trigger audience, and sends via Resend with idempotency.
//
// Wired triggers (resolve a real audience and send):
//   - days_before_first_session    (welcome_camp, welcome_afterschool)
//   - event_registration_abandoned (abandoned_registration, 24h pending)
//   - days_after_first_session     (check_in)
//   - session_midpoint             (mid_recap)
//   - session_last_day             (final_recap)
//   - birthday                     (birthday — family/student audience)
//   - instructor_birthday          (instructor_birthday — active instructors, by
//                                   instructors.date_of_birth; instructor audience)
//   - contact_added                (welcome_contact)
//   - days_after_engagement        (review_request — dual anchor: N days after a
//                                   first session OR after a contact was added)
//   - days_before_no_school        (no_school_day — CALENDAR-anchored: N days
//                                   before a district closure, to the affected
//                                   afterschool families AND assigned instructor)
//
//   - notify_camps_open            (interest_camps_open — website "Get Notified"
//                                   signups told about open camps matching the
//                                   interests they ticked; see notifyCampsAudience.ts)
//
//   - partner_roster            (partner_roster — SPECIAL: invokes
//                                   email-program-roster via system-auth for
//                                   each qualifying afterschool program, 7 days
//                                   before and morning-of first session)
//
// Intentionally not fired here:
//   - event_registration_confirmed (handled by stripe-webhook, not cron)
//   - survey_pending (template stays is_v1_enabled=false until surveys ship)
//
// Idempotency: automation_run_recipients has UNIQUE(automation_id, context_key).
// Re-running this cron same day is safe — duplicates fail the insert silently.
//
// Multi-tenant: all .from() queries filter by organization_id from the
// automation row. Resume URLs use org.slug (not hardcoded). No tenant strings
// in this file.
//
// Mailing-type: informational templates (welcome, recaps, birthday) reach every
// family regardless of marketing opt-out — they're service comms. Marketing
// templates (review_request) are promotional: their resolvers filter
// marketing_suppressions, and sendOne appends a CAN-SPAM unsubscribe link via
// wrapInShell. So mailing_type drives BOTH suppression filtering (in the
// resolver) and the unsubscribe footer (at send).

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.0";
import { loadOrgBrand, formatFromAddress, renderSignatureBlock, type OrgBrand } from "../_shared/orgBrand.ts";
import { renderPlatformFooterHtml, renderPlatformFooterText, surfaceForAutomation } from "../_shared/platformFooter.ts";
import { listUnsubscribeHeaders } from "../_shared/listUnsubscribe.ts";
import {
  parseEmailAttachments,
  loadCommsAttachments,
  renderDownloadButtonsHtml,
  renderDownloadButtonsText,
  buildResendAttachments,
  type CommsAttachment,
} from "../_shared/attachments.ts";
import { cleanNoSchoolDates, toClosurePeriods, termToSchoolYear, nsdWeekdayLower, nsdDate, periodFires, formatDateList, isCampProgram } from "./noSchoolDates.ts";
import { classProgramsOnly, classRegistrationsOnly, campRegistrationsOnly } from "./campAudience.ts";
import {
  orgToday,
  orgHour,
  withinSendingHours,
  addDays,
  lateJoinFloor,
  sessionsOnOrAfter,
  welcomeVerdict,
  type WelcomeWindow,
} from "./welcomeWindow.ts";
import { claimSend, loadPriorSends, type PriorSend } from "./sendLedger.ts";
import { buildOtherParentCopies, copiesDue, copyWhyLine, type ChildRef, type OtherParent } from "./otherParentCopies.ts";
import {
  EVENING_HOUR, eveningDue, plusDays, groupReviewFamilies, reviewAskContextKey,
  reviewReminderContextKey, reminderSubject, type ReviewCandidateRow,
  REVIEW_BATCH_PER_RUN, REVIEW_BATCH_PACE_MS, batchBodyFor, batchFromAddress,
} from "./reviewAsk.ts";
import { readAllPages } from "../_shared/keysetPages.ts";
import { venueLabel } from "../_shared/roomLabel.ts";
import { runWaitlistSweep } from "./waitlistSweep.ts";
import { offeringIdOf, buildResolvedIndex, isGenuinelyAbandoned } from "./abandonedSuppression.ts";
import { rosterStudentIds, rosterChanged, shouldResendRoster } from "./rosterChange.ts";
// The membership rule itself, shared with the PDF the school receives.
import { isOnRoster } from "../_shared/rosterOrder.ts";
import { abandonedResumeUrl } from "./abandonedResumeUrl.ts";
import { formatChildNameList } from "../_shared/childNameList.ts";
import { photoDaysToNotify, classPhotoRecipients, PHOTO_LOOKBACK_DAYS, type EnrolledReg } from "./classPhotosAudience.ts";
import { finalPhotoFire, teachersOnDay, type LeadAssignment, type SettledSub } from "./finalPhotoReminder.ts";
import { commsLevelFor } from "../_shared/entitlements.ts";
import { hmacBase64Url } from "../_shared/hmac.ts";
import { assertRole, getCaller, hasCronSecret, isPlatformAdmin, isServiceRoleCaller } from "../_shared/assertRole.ts";
import {
  installmentReminderRecipients, installmentLabel, REMINDER_DAYS_AHEAD, type ReminderRow,
} from "./installmentReminderAudience.ts";
import { addDaysUtc, formatRetryDate } from "../_shared/declineRetry.ts";
import { programScheduleLabel } from "../_shared/campProgram.ts";
import {
  WEBSITE_NOTIFY_TAG, audienceLabelDeno, campKind, campKindsPhrase, familyDue, isNotifySignup,
  laterIso, minDaysBetweenFrom, notifyContextKey, pickCamps, seasonMonthsFrom, startsBeforeNextSlot,
  wantsFromTags,
  type CampKind, type ClassifiedCamp,
} from "./notifyCampsAudience.ts";
import { basePriceForProgram } from "../_shared/promoPricing.ts";

// Templates that are ON unless a provider switches them off (see
// ensure_default_on_automation, 20261012a). src/lib/entitlements.js
// isOptOutAutomation says the same thing to the Comms screen: keep the two lists
// identical.
const DEFAULT_ON_TEMPLATE_KEYS = ["class_photos", "installment_reminder", "final_class_photo"];

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!;
const PUBLIC_SITE_URL = Deno.env.get("PUBLIC_SITE_URL") ?? "https://enrops.com";
// Shared with the marketing send path — the same secret + the same
// marketing-unsubscribe endpoint verify the HMAC token, so a link generated here
// unsubscribes correctly. Empty when the secret isn't set: computeUnsubscribeUrl
// then returns "" and a marketing send proceeds WITHOUT a link but still honors
// marketing_suppressions. We never block a send on a missing secret, and never
// render a broken unsubscribe link.
const UNSUBSCRIBE_SECRET = Deno.env.get("MARKETING_UNSUBSCRIBE_SECRET") ?? "";
const UNSUBSCRIBE_ENDPOINT = `${SUPABASE_URL}/functions/v1/marketing-unsubscribe`;
// review_request's star links — see review-rate/index.ts, which verifies the
// SAME secret over the SAME `${registrationId}:${orgId}` message. Phase 2 of
// the J2S review flow (ops manual section 10): the star tap now records a
// score against the registration before redirecting, instead of going
// straight to the Squarespace landing page with no server-side record.
const REVIEW_RATE_SECRET = Deno.env.get("REVIEW_RATE_SECRET") ?? "";
const REVIEW_RATE_ENDPOINT = `${SUPABASE_URL}/functions/v1/review-rate`;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

// A send that fails is recorded (status='failed') and re-attempted on the next
// daily run — as long as the recipient is still in the automation's audience
// window. MAX_SEND_ATTEMPTS caps that cross-run retry so a hard bounce (bad
// address) isn't hammered forever; a permanent 4xx from Resend caps immediately.
// 5 gives ~5 daily chances to clear a transient provider blip, comfortably inside
// the default 7-day welcome window, before we stop and leave it for the operator.
const MAX_SEND_ATTEMPTS = 5;
// In-run retry for a single send: absorbs a momentary Resend hiccup within THIS
// run instead of waiting a full day. Only transient failures (429 / 5xx / network)
// are retried; a 4xx like an invalid address is permanent and fails fast.
const IN_RUN_MAX_TRIES = 3;

// ───────────────────────────────────────────────────────────────────────────
// Types
// ───────────────────────────────────────────────────────────────────────────

interface TemplateRow {
  id: string;
  key: string;
  display_name: string;
  trigger_type: string;
  applies_to_program_type: "camps" | "afterschool" | "both" | "all";
  mailing_type: "informational" | "marketing";
  default_subject: string;
  default_body: string;
  default_timing: Record<string, unknown>;
  time_saved_minutes_per_send: number;
  is_v1_enabled: boolean;
  // Who the automation is addressed to. Drives whether the platform
  // attribution line renders (parents/partners yes, instructors no).
  audience: string | null;
  // Copy for a withdrawn / refunded registration (review_request). NULL for
  // every template without a second wording.
  default_withdrawn_subject?: string | null;
  default_withdrawn_body?: string | null;
}

interface AutomationRow {
  id: string;
  organization_id: string;
  template_id: string;
  enabled: boolean;
  subject_override: string | null;
  body_override: string | null;
  timing_override: Record<string, unknown> | null;
  enabled_at: string | null;
  email_attachments: unknown; // jsonb: [{ id, attach }]
  // NULL = template.trigger_type. Read through effectiveTrigger(), never directly.
  trigger_override?: string | null;
  withdrawn_subject_override?: string | null;
  withdrawn_body_override?: string | null;
  // Reminder N days after a review ask to families with no click. NULL = off.
  reminder_days_after?: number | null;
  template: TemplateRow;
  // timezone drives what "today" means for this org's audience windows — a
  // sweep runs at every hour of the day, so UTC is not good enough.
  org: { id: string; slug: string; name: string; timezone: string | null };
}

interface TestSendParams {
  organization_id: string;
  template_key: string;
  test_to_email: string;
  preview_subject: string | null;
  preview_body: string | null;
  // When the operator picks a real camp/program in the editor, the test send
  // resolves REAL content (curriculum, dates, location, skills) from that row
  // instead of the hardcoded sample — a true preview. Only one is set at a time.
  test_camp_session_id: string | null;
  test_program_id: string | null;
  // For no_school_day, which role variant to render/send. "instructor" swaps in
  // the tailored instructor copy; anything else = the parent (default) copy.
  audience?: "parent" | "instructor";
  preview_attachments?: unknown; // DRAFT email_attachments jsonb, so the test send matches the editor
  variant?: "withdrawn";
  // review_request only: an existing, already-asked review_asks row whose
  // family_email IS the test recipient. The button then goes through the real
  // tracked review-go link for that row, so the whole click path can be proven
  // on an environment. Without it a test links straight to Google and records
  // nothing (a test click must never count as a family's).
  review_ask_id?: string | null;
}

interface TestSendResult {
  ok: boolean;
  error?: string;
  message_id?: string;
}

interface PreviewParams {
  organization_id: string;
  template_key: string;
  preview_subject: string | null;
  preview_body: string | null;
  test_camp_session_id: string | null;
  test_program_id: string | null;
  audience?: "parent" | "instructor";
  preview_attachments?: unknown; // DRAFT email_attachments jsonb, so the preview matches the editor
  variant?: "withdrawn";
}

interface PreviewResult {
  ok: boolean;
  error?: string;
  subject?: string;
  body_html?: string;
  used_real_data?: boolean;
}

interface AudienceEntry {
  context_key: string;
  parent_id: string | null;
  parent_email: string;
  parent_first_name: string | null;
  child_first_name: string | null;
  // The children this email is about. Set ONLY by resolvers whose email also goes
  // to the child's other parent; runAutomation adds those copies
  // (otherParentCopies.ts). Leave it out and only the account holder is emailed.
  children?: ChildRef[];
  // Set on such a copy: the context_key of the first parent's email.
  copy_of?: string;
  program_name: string;
  program_start_date: string;   // formatted, e.g. "Monday, June 17"
  program_end_date: string;     // formatted or ""
  location_name: string;
  abandoned_resume_url: string; // empty unless workflow uses it
  age_turning: string;          // empty unless birthday
  final_showcase_raw: string;   // raw curricula.final_showcase text (block HTML built in buildTokens where brand is known)
  mid_term_skills_raw: string[]; // raw curricula.mid_term_skills array — drives {{mid_term_skills_block}}
  final_recap_skills_raw: string[]; // raw curricula.final_recap_skills array — drives {{final_recap_skills_block}}
  arrival_instructions_raw: string; // raw program_locations.PARENT_arrival_instructions — drives {{arrival_dismissal_block}}. Parent-safe only — never pulled from the instructor-facing arrival_instructions column.
  dismissal_instructions_raw: string; // raw program_locations.PARENT_dismissal_instructions — drives {{arrival_dismissal_block}}
  session_dates_raw: string[];  // derive_program_session_dates output for afterschool — drives {{session_dates_block}}. Empty for camps.
  register_url: string;         // org's base registration URL
  next_term_available: boolean; // true if org has programs/camps starting >14 days out — drives {{next_term_link_block}}
  program_time?: string;        // drives {{program_time}} — a clean time range (e.g. "9:00 AM – 12:00 PM") or "" when unknown. Set by the Welcome, check-in, and recap resolvers.
  // drives {{program_day}} — the recurring class day, already plural ("Wednesdays"),
  // or "" when it doesn't apply. Afterschool only: a camp runs every weekday, so
  // naming one day would be wrong, and the token isn't offered for welcome_camp.
  program_day?: string;
  // True when the program runs on consecutive days (programs.class_days set).
  // Camps now live in `programs`, so "this row is afterschool" is no longer
  // something a resolver can assume. Drives the Schedule block's wording: a
  // camp's dates are sessions, not WEEKLY sessions.
  is_camp?: boolean;
  // ── no_school_day only ──
  // recipient_role distinguishes the two audiences of the SAME automation. When
  // set to "instructor" the resolver also sets subject_template/body_template so
  // sendOne renders the tailored instructor copy instead of the operator-editable
  // parent copy. Parent entries leave these undefined → sendOne falls back to the
  // operator's subject_override/body_override (the editable path). This keeps the
  // engine generic: any resolver can override per-entry copy without sendOne
  // knowing template specifics.
  recipient_role?: "parent" | "instructor";
  subject_template?: string;
  body_template?: string;
  no_school_dates_display?: string; // drives {{no_school_dates}} — the affected class day(s), formatted (e.g. "Monday, September 7")
  no_school_reason?: string;        // drives {{no_school_reason}} — always readable; falls back to "a no-school day"
  // ── review_request only ──
  // The registration this review ask is about — null for the contact anchor
  // (no registration exists to score). Drives the Phase-2 {{review_rate_url_N}}
  // tokens (see buildReviewRateUrls): a family with multiple matching
  // registrations (siblings) still gets only one scoring link, same "first
  // one wins" rule mergeChildNamesByEmail already applies to every other
  // non-name field on a merged entry.
  registration_id?: string | null;
  // Filled in by resolveReviewRequestAudience AFTER dedup (buildReviewRateUrls
  // is async; this type stays plain strings so buildTokens can stay sync).
  // "" for the contact anchor (no registration_id) or when REVIEW_RATE_SECRET
  // isn't configured — a template using these tokens then renders an empty
  // href rather than throwing, same degrade-gracefully posture as every other
  // optional token here.
  review_rate_url_1?: string;
  review_rate_url_2?: string;
  review_rate_url_3?: string;
  review_rate_url_4?: string;
  review_rate_url_5?: string;
  // ── review ask (days_after_last_session) only ──
  // drives {{review_link_url}}: the tracked review-go link for this family's ask.
  review_link_url?: string;
  // The review_asks rows this email covers, stamped asked_at / reminded_at by
  // sendOne after a successful send.
  review_ask_ids?: string[];
  review_ask_mark?: "asked" | "reminded";
  // ── review ask BATCH (review_ask_batches) only ──
  // A one-off letter's own sender, set by the batch. from_override is already
  // a full From on the org's sending domain (batchFromAddress); undefined =
  // the org's usual From / reply-to.
  from_override?: string;
  reply_to_override?: string;
  // The letter carries its own sign-off, so the org signature is left off.
  omit_signature?: boolean;
  // Counted against REVIEW_BATCH_PER_RUN and paced (REVIEW_BATCH_PACE_MS) by
  // runAutomation. Entries over the cap wait for the next run.
  review_batch?: boolean;
  // ── class_photos only ──
  // drives {{photos_url}}: the family's Photos tab in the parent portal. The
  // photos themselves are never in the email; the portal visit is the point.
  photos_url?: string;
  photo_count?: string;   // drives {{photo_count}}: how many were shared that day
  // ── final_class_photo only ──
  // drives {{last_class_date}}: "today" on the morning of, else "Tuesday, December 8".
  last_class_date?: string;
  // drives {{instructor_portal_url}}: /<slug>/instructor, where photos are uploaded.
  instructor_portal_url?: string;
  // ── installment_reminder only ──
  // drives {{charge_date}} ("Friday, November 6") and {{installment_label}}
  // ("second"). There is deliberately no amount token: see
  // installmentReminderAudience.ts.
  charge_date?: string;
  installment_label?: string;
  // ── interest_camps_open only ──
  // drives {{camp_kinds}} ("spring break camps") and {{camp_list_block}}.
  camp_kinds?: string;
  camp_list?: NotifyCampLine[];
  // The camps this email announces. sendOne records them in
  // notify_program_announcements after a successful send, so a later run never
  // repeats them. The context_key is a hash of this same set, which is what stops
  // a failed record from becoming a second email (see the stamp in sendOne).
  notify_program_ids?: string[];
}

// One camp line in the "Camps you asked about" email. Plain strings, escaped
// when the block is built.
interface NotifyCampLine {
  name: string;
  description: string; // programs.short_description, the provider's own pitch
  ages: string;        // "Ages 6–10" / "Grades K–5" or ""
  location: string;
  when: string;   // "Mon-Fri, March 22-26"
  time: string;   // "9:00 AM – 12:00 PM" or ""
  // "Early bird pricing ends Sunday, February 21" - only when early-bird is the
  // price checkout would charge TODAY (basePriceForProgram, the charge rule).
  early_bird: string;
  url: string;    // the camp's catalog deep link
}

// Tailored instructor copy for no_school_day. Parents get the operator-editable
// subject/body; instructors get this fixed-but-role-appropriate version. Both
// are informational (no unsubscribe). {{first_name}} = the instructor's first
// name. Kept as module constants (not seeded on the template) because the
// automations row stores only ONE editable body; per-audience editable copy is
// a scoped fast-follow once afterschool assignments (and thus instructor sends)
// actually exist.
const NO_SCHOOL_INSTRUCTOR_SUBJECT = "No class at {{location_name}} on {{no_school_dates}}";
const NO_SCHOOL_INSTRUCTOR_BODY =
  `<p style="margin:0 0 16px;">Hi {{first_name}},</p>
<p style="margin:0 0 16px;">Heads up: {{location_name}} has no school on {{no_school_dates}}, so your {{program_name}} class will not meet then. You are off that day.</p>
<p style="margin:0 0 16px;">Class picks back up as usual the following week.</p>
<p style="margin:0;">Thanks,<br>{{sender_name}}</p>`;

// ───────────────────────────────────────────────────────────────────────────
// Entry point
// ───────────────────────────────────────────────────────────────────────────

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  // Four modes:
  //   cron mode      → POST {} (or no body) — scan all enabled automations
  //   event mode     → POST {registration_id: "UUID"} — fire eligible Welcome
  //                    for a specific registration (stripe-webhook → late
  //                    registrants who confirm inside the 7-day window; and
  //                    delivery-issue-action's retry). Both send the
  //                    service-role key, which the caller check below requires.
  //   sweep mode     → POST {sweep_welcome: true} — Welcome only, every 15
  //                    minutes. The daily run is once a day at 8am, so a parent
  //                    signing up at 10am for a 4pm class used to get nothing:
  //                    by the next run the class had started and the audience
  //                    excluded it. The sweep is also what covers registrations
  //                    that never touch Stripe (admin-added, $0, imported) and
  //                    so never fire event mode. Idempotency makes re-running
  //                    every 15 minutes a no-op for anyone already emailed.
  //   test_send mode → POST {mode: "test_send", organization_id, template_key,
  //                    test_to_email, preview_subject, preview_body} —
  //                    operator-initiated preview send from the editor drawer.
  //                    Validates test_to_email belongs to an org admin so this
  //                    can't be abused to spam non-admins. Doesn't write to
  //                    automation_run_recipients or time_saved_events.
  let eventRegistrationId: string | null = null;
  let sweepWelcome = false;
  // POST {only_template: "<key>"} runs the daily pass for ONE template and skips
  // every other automation (and the waitlist sweep). It only ever narrows what a
  // normal daily run would do. It exists so one automation can be proven on
  // staging without firing every other lifecycle email at the staging fixtures,
  // some of which are real inboxes.
  let onlyTemplateKey: string | null = null;
  let testSendParams: TestSendParams | null = null;
  let previewParams: PreviewParams | null = null;
  if (req.method === "POST") {
    try {
      const body = await req.json().catch(() => ({}));
      const parsedAudience = body?.audience === "instructor" ? "instructor" : undefined;
      const parsedVariant = body?.variant === "withdrawn" ? "withdrawn" as const : undefined;
      if (body?.mode === "test_send") {
        testSendParams = {
          organization_id: body.organization_id,
          template_key: body.template_key,
          test_to_email: body.test_to_email,
          preview_subject: typeof body.preview_subject === "string" ? body.preview_subject : null,
          preview_body: typeof body.preview_body === "string" ? body.preview_body : null,
          test_camp_session_id: typeof body.test_camp_session_id === "string" ? body.test_camp_session_id : null,
          test_program_id: typeof body.test_program_id === "string" ? body.test_program_id : null,
          audience: parsedAudience,
          preview_attachments: body.preview_attachments,
          variant: parsedVariant,
          review_ask_id: typeof body.review_ask_id === "string" ? body.review_ask_id : null,
        };
      } else if (body?.mode === "preview") {
        previewParams = {
          organization_id: body.organization_id,
          template_key: body.template_key,
          preview_subject: typeof body.preview_subject === "string" ? body.preview_subject : null,
          preview_body: typeof body.preview_body === "string" ? body.preview_body : null,
          test_camp_session_id: typeof body.test_camp_session_id === "string" ? body.test_camp_session_id : null,
          test_program_id: typeof body.test_program_id === "string" ? body.test_program_id : null,
          audience: parsedAudience,
          preview_attachments: body.preview_attachments,
          variant: parsedVariant,
        };
      } else if (typeof body?.registration_id === "string") {
        eventRegistrationId = body.registration_id;
      } else if (body?.sweep_welcome === true) {
        sweepWelcome = true;
      } else if (typeof body?.only_template === "string" && body.only_template) {
        onlyTemplateKey = body.only_template;
      }
    } catch { /* empty body — cron mode */ }
  }

  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

  // ── Who may call ─────────────────────────────────────────────────────────
  // verify_jwt is false here, so Supabase's gateway lets ANY caller with the
  // public anon key through. Before 2026-12-08 nothing else checked, so a
  // stranger could fire the daily run, a welcome for any registration id, or a
  // test send. Now every request must prove who it is:
  //   - pg_cron (daily, sweep): X-Cron-Secret = CRON_SECRET (vault enrops_cron_secret)
  //   - another edge function (event mode from delivery-issue-action): the
  //     service-role key as its bearer
  //   - the automation editor (preview, test_send): a signed-in user who can
  //     edit that provider's automations - the same rule as the automations
  //     table's own write policy (can_edit_org OR platform admin)
  const machineCaller = isServiceRoleCaller(req) || hasCronSecret(req);
  if (!machineCaller) {
    const editorParams = testSendParams ?? previewParams;
    if (!editorParams) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (typeof editorParams.organization_id !== "string" || !editorParams.organization_id) {
      return new Response(JSON.stringify({ ok: false, error: "organization_id required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const who = await getCaller(req, supabase);
    if ("error" in who) return who.error;
    if (!(await isPlatformAdmin(supabase, who.caller.authUserId))) {
      const role = await assertRole(supabase, who.caller.authUserId, editorParams.organization_id, "edit");
      if ("error" in role) return role.error;
    }
  }

  // Test send shortcut — different shape (single recipient, no audit log,
  // no idempotency tracking) so handled before the cron-mode automation loop.
  if (testSendParams) {
    const result = await runTestSend(supabase, testSendParams);
    return new Response(JSON.stringify(result), {
      status: result.ok ? 200 : 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // On-screen preview — render only, nothing sent.
  if (previewParams) {
    const result = await runPreview(supabase, previewParams);
    return new Response(JSON.stringify(result), {
      status: result.ok ? 200 : 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  const summary: {
    mode: string; automations: unknown[]; errors: unknown[]; waitlist?: unknown;
  } = {
    mode: eventRegistrationId ? "event" : sweepWelcome ? "sweep" : onlyTemplateKey ? `only:${onlyTemplateKey}` : "cron",
    automations: [],
    errors: [],
  };

  // ── Waiting lists ────────────────────────────────────────────────────────
  // Expire lapsed holds, then offer any genuinely free seat to the next family.
  //
  // Runs on the frequent sweep as well as the daily run, and that is the point: a
  // 24-hour hold checked once a day could sit lapsed for another 24 hours before the
  // seat moved, and a seat freed by a refund at 9am would wait until tomorrow to be
  // offered. It is skipped only in EVENT mode, which exists to handle one named
  // registration and should not do platform-wide work as a side effect.
  //
  // Deliberately NOT inside the automations loop below: that loop is per-org, driven by
  // rows an operator can switch off. A waiting list that stops moving because someone
  // disabled an automation would strand families holding places forever.
  if (!eventRegistrationId && !onlyTemplateKey) {
    try {
      const wl = await runWaitlistSweep(supabase, { baseUrl: PUBLIC_SITE_URL, now: new Date() });
      summary.waitlist = wl;
      if (wl.errors.length) console.error("[lifecycle-automations-cron] waitlist sweep errors", wl.errors);
    } catch (e) {
      // A waitlist failure must not stop the automations that follow it.
      summary.errors.push({ waitlist_sweep: (e as Error).message });
      console.error("[lifecycle-automations-cron] waitlist sweep threw:", e);
    }
  }

  // OPT-OUT AUTOMATIONS GET THEIR ROW. The loop below only runs rows with
  // enabled = true, but "New class photos" is on unless a provider switches it off
  // (20261012a). Give every active provider without a row an enabled one before
  // loading. A provider who switched it off has enabled = false and is untouched.
  // Daily run only: the sweep and event mode never run this template anyway.
  // Not in an only_template run aimed at some OTHER template: that mode promises
  // to narrow a daily run, never to do extra work.
  if (!eventRegistrationId && !sweepWelcome) {
    for (const templateKey of DEFAULT_ON_TEMPLATE_KEYS) {
      if (onlyTemplateKey && onlyTemplateKey !== templateKey) continue;
      const { error: ensureErr } = await supabase.rpc("ensure_default_on_automation", { p_template_key: templateKey });
      if (ensureErr) {
        // Not fatal to the other automations; a provider without a row simply gets
        // no email from this template today and is retried tomorrow.
        summary.errors.push({ ensure_default_on_automation: ensureErr.message, template_key: templateKey });
        console.error(`[lifecycle-automations-cron] ensure_default_on_automation(${templateKey}) failed:`, ensureErr);
      }
    }
  }

  // Load all enabled automations whose template is v1-enabled. In event mode
  // we filter again per-org inside the audience resolver, so loading globally
  // is fine — typically one row per (org, template_key) and we have few orgs.
  const { data: automations, error: loadErr } = await supabase
    .from("automations")
    .select(`
      id, organization_id, template_id, enabled, subject_override, body_override, timing_override, enabled_at, email_attachments,
      trigger_override, withdrawn_subject_override, withdrawn_body_override, reminder_days_after,
      template:automation_templates!inner (
        id, key, display_name, trigger_type, applies_to_program_type, mailing_type,
        default_subject, default_body, default_timing, time_saved_minutes_per_send, is_v1_enabled,
        audience, default_withdrawn_subject, default_withdrawn_body
      ),
      org:organizations!inner ( id, slug, name, timezone )
    `)
    .eq("enabled", true)
    .eq("template.is_v1_enabled", true);

  if (loadErr) {
    return new Response(JSON.stringify({ ok: false, error: loadErr.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const sweepNow = new Date();
  for (const a of (automations ?? []) as AutomationRow[]) {
    // In event mode, only run Welcome workflows — other triggers are time-based.
    if (eventRegistrationId && a.template.trigger_type !== "days_before_first_session") continue;
    if (onlyTemplateKey && a.template.key !== onlyTemplateKey) continue;
    if (sweepWelcome) {
      // Welcome is the only trigger that needs to react within minutes. Every
      // other one is anchored to a date, so the daily run is the right cadence
      // and re-evaluating them 96 times a day would buy nothing.
      // THE EXCEPTION is an EVENING send (review ask, camp day-1 check-in):
      // it is due at 6 pm org-local, which the once-a-day 7 am run can never
      // hit. Those run on the sweep, but only in the 6-8 pm local window, so
      // the 96-a-day cost is 8 sweeps and the rest of the day is untouched.
      if (isEveningAutomation(a)) {
        const h = orgHour(a.org.timezone, sweepNow);
        if (h < EVENING_HOUR || h >= EVENING_HOUR + 2) continue;
      } else if (a.template.trigger_type !== "days_before_first_session") continue;
      // Never a 3am email. Anything found outside the org's waking hours simply
      // waits for the 7am sweep, which is still far sooner than the daily run.
      if (!withinSendingHours(orgHour(a.org.timezone, sweepNow))) {
        summary.automations.push({ automation_id: a.id, key: a.template.key, org_slug: a.org.slug, skipped: "quiet_hours" });
        continue;
      }
    }
    try {
      const result = await runAutomation(supabase, a, eventRegistrationId, {
        suppressEmptyRun: sweepWelcome,
        deferRetries: sweepWelcome,
      });
      summary.automations.push({ automation_id: a.id, key: a.template.key, org_slug: a.org.slug, ...result });
    } catch (e) {
      summary.errors.push({ automation_id: a.id, error: (e as Error).message });
      console.error(`[lifecycle-automations-cron] automation ${a.id} failed:`, e);
    }
  }

  return new Response(JSON.stringify({ ok: true, summary }), {
    status: 200,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Per-automation runner
// ───────────────────────────────────────────────────────────────────────────

// The trigger this automation actually runs on. An org can move review_request
// off the template's trigger (automations.trigger_override) without changing it
// for every other org. Everything that branches on trigger reads this.
function effectiveTrigger(a: AutomationRow): string {
  return a.trigger_override || a.template.trigger_type;
}

// Sent at 6 pm org-local, so they run on the evening sweeps (see the sweep
// gate). A camp-only template on days_after_first_session is the camp day-1
// check-in; the class check-in (afterschool, 14 days) is not evening-timed.
function isEveningAutomation(a: AutomationRow): boolean {
  const t = effectiveTrigger(a);
  if (t === "days_after_last_session") return true;
  return t === "days_after_first_session" && a.template.applies_to_program_type === "camps";
}

const OTHER_PARENT_CHUNK = 200;

// The same email for each child's other parent. Who that is, and who it must
// never be, is decided in SQL (other_parents_for_students, 20261210c).
async function otherParentCopies(
  supabase: SupabaseClient,
  a: AutomationRow,
  audience: AudienceEntry[],
): Promise<AudienceEntry[]> {
  const studentIds = [...new Set(audience.flatMap((e) => (e.children ?? []).map((c) => c.id)).filter(Boolean))];
  if (studentIds.length === 0) return [];
  // Chunked for PostgREST's silent 1000-row cap: a child has a few adults at most.
  const others: OtherParent[] = [];
  for (let i = 0; i < studentIds.length; i += OTHER_PARENT_CHUNK) {
    const { data, error } = await supabase.rpc("other_parents_for_students", {
      p_org_id: a.organization_id,
      p_student_ids: studentIds.slice(i, i + OTHER_PARENT_CHUNK),
    });
    if (error) throw error;
    others.push(...((data ?? []) as OtherParent[]));
  }
  const copies = await buildOtherParentCopies(audience, others, {
    // This email is only a link into the portal: no login, nothing to see.
    signInOnly: effectiveTrigger(a) === "class_photos_uploaded",
  });
  if (copies.length === 0) return [];
  const keys = [...new Set(copies.flatMap((c) => [c.context_key, c.copy_of!]))];
  return copiesDue(copies, await loadPriorSends(supabase, a.id, keys));
}

async function runAutomation(
  supabase: SupabaseClient,
  a: AutomationRow,
  eventRegistrationId: string | null = null,
  opts: { suppressEmptyRun?: boolean; deferRetries?: boolean } = {},
) {
  // 1. Resolve audience by trigger type
  let audience: AudienceEntry[] = [];
  switch (effectiveTrigger(a)) {
    case "days_before_first_session":
      audience = await resolveWelcomeAudience(supabase, a, eventRegistrationId);
      break;
    case "event_registration_abandoned":
      audience = await resolveAbandonedAudience(supabase, a);
      break;
    case "days_after_first_session":
      audience = a.template.applies_to_program_type === "camps"
        ? await resolveCampDayOneAudience(supabase, a)
        : await resolveCheckInAudience(supabase, a);
      break;
    case "session_midpoint":
      audience = await resolveMidRecapAudience(supabase, a);
      break;
    case "session_last_day":
      audience = await resolveFinalRecapAudience(supabase, a);
      break;
    case "birthday":
      audience = await resolveBirthdayAudience(supabase, a);
      break;
    case "instructor_birthday":
      audience = await resolveInstructorBirthdayAudience(supabase, a);
      break;
    case "contact_added":
      audience = await resolveContactAddedAudience(supabase, a);
      break;
    case "days_after_engagement":
      audience = await resolveReviewRequestAudience(supabase, a);
      break;
    case "days_after_last_session":
      audience = await resolveReviewLastSessionAudience(supabase, a);
      break;
    case "days_before_no_school":
      audience = await resolveNoSchoolDayAudience(supabase, a);
      break;
    case "partner_roster":
      return await runPartnerRosterAutomation(supabase, a);
    case "class_photos_uploaded":
      audience = await resolveClassPhotosAudience(supabase, a);
      break;
    case "final_class_photo":
      audience = await resolveFinalClassPhotoAudience(supabase, a);
      break;
    case "installment_reminder":
      audience = await resolveInstallmentReminderAudience(supabase, a);
      break;
    case "notify_camps_open":
      audience = await resolveNotifyCampsAudience(supabase, a);
      break;
    case "event_registration_confirmed":
      // Handled by stripe-webhook (registration table → confirmation email).
      // Cron isn't the right trigger here — checkout completion is event-driven.
      return { skipped: "handled_by_stripe_webhook" };
    case "survey_pending":
      // Survey feature not built yet — template stays is_v1_enabled=false.
      return { skipped: "template_disabled_v1" };
    default:
      return { skipped: "unknown_trigger", trigger: effectiveTrigger(a) };
  }

  // 1b. The children's other parents. LAST in the list, so a run that is cut off
  // has already mailed the first parents. A failure here costs only the copies,
  // never the first parents' email.
  try {
    audience = [...audience, ...await otherParentCopies(supabase, a, audience)];
  } catch (e) {
    console.error(`[lifecycle-automations-cron] other parents skipped for automation ${a.id}:`, e);
  }

  // 2. Create automation_runs row. The sweep runs 96 times a day and almost
  // always finds nobody, so it does NOT log an empty run — that would bury the
  // real history under ~100k no-op rows a year. A sweep that actually sends
  // still gets its row, and the daily cron keeps logging both ways.
  if (opts.suppressEmptyRun && audience.length === 0) {
    return { audience: 0, sent: 0, failed: 0, skipped: 0, run_id: null };
  }
  const { data: runRow, error: runErr } = await supabase
    .from("automation_runs")
    .insert({
      automation_id: a.id,
      organization_id: a.organization_id,
      audience_size: audience.length,
      status: audience.length === 0 ? "skipped_no_audience" : "sending",
    })
    .select("id")
    .single();

  if (runErr || !runRow) {
    throw new Error(`Failed to create automation_runs row: ${runErr?.message}`);
  }

  if (audience.length === 0) {
    return { audience: 0, sent: 0, failed: 0, skipped: 0, run_id: runRow.id };
  }

  // 3. Load brand once per org
  const brand = await loadOrgBrand(supabase, a.organization_id);

  // 4. Pre-check prior recipient rows (one query, not N). A row is "done" — and
  // therefore skipped — only when it already SENT, or when it has FAILED enough
  // times to exhaust MAX_SEND_ATTEMPTS. A failed row under the cap is NOT done:
  // it stays eligible so this and future runs retry it. (Previously ANY existing
  // row counted as done, but failures wrote no row at all, so this set only ever
  // held successes; now that failures are recorded, the status filter is what
  // keeps them retryable instead of being mistaken for "already handled".)
  //
  // CHUNKED, AND IT THROWS ON ERROR. Both halves of that sentence are load-
  // bearing, and 2026-09-22 is why. A single `.in("context_key", [102 keys])`
  // builds a ~14KB GET; past ~101 keys of this shape the request line overflows
  // the HTTP header buffer and dies BEFORE reaching PostgREST ("Headers Overflow
  // Error"). The old code destructured only `data`, so that failure read as
  // "no prior rows exist" — every family looked new, and the welcome went out
  // again on every 15-minute sweep. 93 J2S families got 8 copies each.
  // The same shape had already burned marketing-draft-campaign once (see its
  // `.in("id", [778 uuids])` note); the lifecycle cron was never swept for it.
  // A pre-check we cannot trust must STOP the run, never wave it through: the
  // failure mode of sending blind is mailing the whole audience again.
  // DELIBERATELY NOT CALLING reclaimStaleClaims HERE. The code review on
  // 2026-09-22 established that handing the retry back is the DANGEROUS half of
  // that idea, and the module keeps it only as the starting point for a redesign.
  //
  // A row still holding CLAIM_MARKER is not evidence the email was never sent.
  // sendOne writes the claim before Resend and records the outcome after, and
  // its own comment on the failure path says "The email may already have gone
  // out." So undoing the attempt in that case removes the ONLY termination
  // guarantee this file has - attempts reaching MAX_SEND_ATTEMPTS - and because
  // claimSend re-writes CLAIM_MARKER on the next retry, attempts can oscillate
  // instead of climbing. A family whose outcome write keeps failing would then be
  // mailed every day forever rather than five times and stopping, and one who is
  // genuinely stuck would never surface to the operator at all.
  //
  // Counting an interrupted claim as an attempt is the FAIL-SAFE choice: we
  // cannot prove the family was not mailed, so we must not assume they were not.
  // The real defect the review raised is the operator-facing WORDING - telling
  // her "we couldn't reach their inbox" about an address never submitted - and
  // that is fixed on the reading side, not by rewriting the ledger.

  const contextKeys = audience.map((e) => e.context_key);
  let priorByKey: Map<string, PriorSend>;
  try {
    priorByKey = await loadPriorSends(supabase, a.id, contextKeys);
  } catch (e) {
    // Leave an honest run row behind rather than one stuck on 'sending', then
    // re-throw so the per-automation catch in serve() records it and NOTHING
    // is sent for this automation on this run.
    await supabase.from("automation_runs")
      .update({ status: "failed", error_message: (e as Error).message })
      .eq("id", runRow.id);
    throw e;
  }
  const isDone = (contextKey: string): boolean => {
    const p = priorByKey.get(contextKey);
    if (!p) return false;
    if (p.status === "sent") return true;
    if (p.status === "failed" && p.attempts >= MAX_SEND_ATTEMPTS) return true; // exhausted — leave for operator
    // The sweep NEVER retries. MAX_SEND_ATTEMPTS is 5 because that is ~5 daily
    // chances to outlast a provider blip, spread across the welcome window. A
    // 15-minute sweep would spend all 5 inside a single 75-minute Resend
    // outage and then treat the family as exhausted forever, which is the
    // opposite of what this cadence is for. The sweep exists to reach NEW
    // people quickly; retrying a failure stays the daily run's job, at the
    // one-per-day pace the cap was sized for.
    if (opts.deferRetries) return true;
    return false;
  };

  // 5. Per-recipient: send, then UPSERT the outcome (status='sent' or 'failed').
  // Recording failures (not writing nothing) makes silent misses visible AND
  // keeps them retryable via the status-aware pre-check above. Batch of 5
  // concurrent sends to stay within the edge function 150s timeout at
  // scale-target audience sizes.
  let sent = 0, failed = 0, skipped = 0;
  // Of those sent, how many were the other parent's copy: an email, but not
  // another family and not another few minutes the provider was saved.
  let sentCopies = 0;
  const BATCH_SIZE = 5;
  const notDone = audience.filter((e) => !isDone(e.context_key));
  skipped = audience.length - notDone.length;
  // Review ask batches: at most REVIEW_BATCH_PER_RUN this run, counted AFTER
  // the done-filter so an already-sent family never takes a slot. The rest are
  // left for the next run (deferred, not skipped: they are still due).
  let batchSlots = REVIEW_BATCH_PER_RUN;
  const toSend = notDone.filter((e) => !e.review_batch || batchSlots-- > 0);
  const deferred = notDone.length - toSend.length;
  const paced = toSend.some((e) => e.review_batch);

  // Resolve this automation's comms attachments ONCE (shared across recipients).
  // Every entry -> a Download button appended to the bottom of the email; entries
  // flagged attach:true also ride the raw file along (base64). Org-scoped load.
  const emailAtts = parseEmailAttachments(a.email_attachments);
  const attachmentsById = await loadCommsAttachments(supabase, a.organization_id, emailAtts.map((e) => e.id));
  const buttonRows = emailAtts.map((e) => attachmentsById.get(e.id)).filter((x): x is CommsAttachment => !!x);
  const attachRows = emailAtts.filter((e) => e.attach).map((e) => attachmentsById.get(e.id)).filter((x): x is CommsAttachment => !!x);
  const { attachments: resendAttachments, skipped: skippedAttachments } =
    await buildResendAttachments(supabase, attachRows);
  if (skippedAttachments.length) {
    console.warn(`[lifecycle-automations-cron] attachments skipped (too large/unavailable): ${skippedAttachments.join(", ")}`);
  }
  const downloadButtonsHtml = renderDownloadButtonsHtml(buttonRows, supabase, brand);
  const downloadButtonsText = renderDownloadButtonsText(buttonRows, supabase);

  for (let i = 0; i < toSend.length; i += BATCH_SIZE) {
    const batch = toSend.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(batch.map((entry) =>
      sendOne(supabase, a, brand, runRow.id, entry, downloadButtonsHtml, downloadButtonsText, resendAttachments,
        priorByKey.get(entry.context_key)?.attempts ?? 0),
    ));
    for (const [n, r] of results.entries()) {
      if (r.status !== "fulfilled") { failed += 1; continue; }
      if (r.value === "sent" && batch[n].copy_of) sentCopies += 1;
      // "skipped" is a concurrent run holding the claim — that run mails this
      // family, so it is neither a send of ours nor a delivery failure. Counting
      // it as failed would put a healthy family in the "Didn't send" panel and
      // write "N of M sends failed" onto a run that lost a harmless race.
      if (r.value === "sent") sent += 1;
      else if (r.value === "skipped") skipped += 1;
      else failed += 1;
    }
    // A big review batch is paced under Resend's account-wide rate limit;
    // every other run keeps its old speed.
    if (paced && i + BATCH_SIZE < toSend.length) {
      await new Promise((resolve) => setTimeout(resolve, REVIEW_BATCH_PACE_MS));
    }
  }

  // 5. Finalize run row
  const finalStatus = failed > 0 && sent === 0 ? "failed" : "sent";
  const familiesSent = sent - sentCopies;
  const timeSavedMinutes = familiesSent * a.template.time_saved_minutes_per_send;
  // Families held for a later run (review ask batch cap) are not this run's
  // audience: count only who this run was responsible for.
  const runAudience = audience.length - deferred;
  await supabase.from("automation_runs")
    .update({
      status: finalStatus,
      time_saved_minutes: timeSavedMinutes,
      ...(deferred > 0 ? { audience_size: runAudience } : {}),
      error_message: failed > 0 ? `${failed} of ${runAudience} sends failed` : null,
    })
    .eq("id", runRow.id);

  // 6. Contribute to the org's lifetime time-saved tally (read by the
  // AdminLayout sidebar pill). Per project_enrops_time_saved memory rule:
  // every action that fires a time-saved pill also INSERTs here. CHECK
  // constraint requires hours_saved > 0, so skip when 0 sends.
  if (familiesSent > 0) {
    const hoursSaved = timeSavedMinutes / 60;
    const familyWord = familiesSent === 1 ? "family" : "families";
    const { error: tseErr } = await supabase.from("time_saved_events").insert({
      organization_id: a.organization_id,
      action_type: "automation_fired",
      action_label: `Sent ${a.template.display_name} to ${familiesSent} ${familyWord}`,
      hours_saved: hoursSaved,
      related_entity_type: "automation",
      related_entity_id: a.id,
    });
    if (tseErr) {
      // Non-fatal — log but don't fail the run. The main delivery happened.
      console.error("[lifecycle-automations-cron] time_saved_events insert failed:", tseErr);
    }
  }

  return {
    audience: runAudience, sent, failed, skipped, run_id: runRow.id, time_saved_minutes: timeSavedMinutes,
    ...(deferred > 0 ? { deferred_to_next_run: deferred } : {}),
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Per-recipient send + log
// ───────────────────────────────────────────────────────────────────────────

async function sendOne(
  supabase: SupabaseClient,
  a: AutomationRow,
  brand: OrgBrand,
  runId: string,
  entry: AudienceEntry,
  downloadButtonsHtml: string,
  downloadButtonsText: string,
  resendAttachments: { filename: string; content: string }[],
  priorAttempts: number,
): Promise<"sent" | "failed" | "skipped"> {
  const tokens = buildTokens(entry, brand);
  // A resolver may attach per-entry copy (entry.subject_template/body_template)
  // to tailor a message by recipient role — no_school_day uses this to send
  // instructor-specific copy. When unset (every other automation, and the parent
  // half of no_school_day) we fall back to the operator's editable override, then
  // the template default. Generic: sendOne stays template-agnostic.
  const subject = renderSubject(entry.subject_template ?? a.subject_override ?? a.template.default_subject, tokens);
  const bodySrc = entry.body_template ?? a.body_override ?? a.template.default_body;
  const renderedHtml = renderTokens(bodySrc, tokens);
  // Download buttons are appended to the BOTTOM of the body (they land above the
  // signature, which wrapInShell adds) — not placed inline by the operator.
  const innerBody = renderedHtml + downloadButtonsHtml;
  // Promotional templates (mailing_type='marketing', e.g. review_request) carry a
  // CAN-SPAM unsubscribe link keyed to this recipient; informational sends pass
  // "" so their HTML + text stay byte-for-byte unchanged.
  const unsubscribeUrl = a.template.mailing_type === "marketing"
    ? await computeUnsubscribeUrl(entry.parent_email, a.organization_id)
    : "";
  // Fail-closed compliance: never send a promotional email without a working
  // unsubscribe link. If the secret is unset, computeUnsubscribeUrl returns "" —
  // skip (don't record) so it retries once configured, rather than permanently
  // recording a CAN-SPAM-noncompliant send under an idempotency key.
  if (a.template.mailing_type === "marketing" && !unsubscribeUrl) {
    console.error("[lifecycle-automations-cron] marketing send skipped — no unsubscribe URL (MARKETING_UNSUBSCRIBE_SECRET unset)");
    return "failed";
  }
  // Derived from the SAME unsubscribeUrl the footer link uses, so the header and
  // the visible link can never point at different places. {} for informational.
  const unsubHeaders = listUnsubscribeHeaders(unsubscribeUrl);
  // entry.recipient_role is what actually decides this: no_school_day is stored
  // with a families-level audience but sends an instructor copy too, and that
  // copy must not carry the acquisition line.
  const platformSurface = surfaceForAutomation(
    a.template?.key,
    a.template?.audience,
    entry.recipient_role,
  );
  const whyLine = copyWhyLine(entry);
  const fullHtml = wrapInShell(innerBody, brand, unsubscribeUrl, platformSurface, !entry.omit_signature, whyLine);
  const platformFooterText = renderPlatformFooterText(platformSurface);
  const plainBody = htmlToPlainText(renderedHtml) + downloadButtonsText
    + (whyLine ? `\n\n${whyLine}` : "")
    + (platformFooterText ? `\n\n${platformFooterText}` : "");
  const plainText = unsubscribeUrl
    ? `${plainBody}\n\nUnsubscribe: ${unsubscribeUrl}`
    : plainBody;

  // CLAIM THE SEND BEFORE MAILING IT. The pre-check above is a READ, so two runs
  // can both pass it for a family neither has mailed yet. That overlap is real
  // on prod, not theoretical: the daily cron (0 15 * * *) and the 15-minute
  // welcome sweep both fire at 15:00 UTC, and the run rows show them landing
  // ~30 seconds apart on both 2026-09-21 and -22. It did NOT duplicate on the
  // 21st — the pre-check was still working at 88 keys, so both runs correctly
  // saw every row as sent and mailed nobody. The race only bites on a genuinely
  // new family, which is exactly who this automation exists to reach.
  // Writing the ledger row FIRST turns UNIQUE(automation_id, context_key) into
  // the guard the table was built to be ("the cron uses the conflict to dedupe"
  // — see the 20260603 migration): whoever writes wins, the loser skips WITHOUT
  // sending.
  const claimed = await claimSend(supabase, {
    automationId: a.id,
    organizationId: a.organization_id,
    runId,
    parentId: entry.parent_id,
    contextKey: entry.context_key,
    email: entry.parent_email,
  }, priorAttempts);
  if (!claimed) return "skipped";

  // Send with a short in-run retry: a transient Resend failure (429 rate-limit,
  // 5xx, or a network blip) is retried a few times with exponential backoff so a
  // provider hiccup no longer costs a whole day. A 4xx (e.g. invalid address) is
  // permanent — fail fast, don't burn retries.
  const send = await sendResendEmail({
    from: entry.from_override ?? formatFromAddress(brand),
    to: entry.parent_email,
    reply_to: entry.reply_to_override ?? brand.reply_to,
    subject,
    html: fullHtml,
    text: plainText,
    tags: [
      { name: "type", value: "lifecycle" },
      { name: "automation", value: a.template.key },
    ],
    // List-Unsubscribe / one-click headers, but ONLY for promotional sends.
    // unsubHeaders is {} for every informational template (welcome, recaps,
    // birthday), so those payloads are byte-for-byte what they were before — a
    // family must not be able to one-click out of the email telling them where
    // camp is. See _shared/listUnsubscribe.ts for why the header matters.
    ...(Object.keys(unsubHeaders).length ? { headers: unsubHeaders } : {}),
    ...(resendAttachments.length ? { attachments: resendAttachments } : {}),
  });

  const nowIso = new Date().toISOString();
  const status: "sent" | "failed" = send.ok ? "sent" : "failed";
  // A permanent (4xx) failure will never succeed on retry, so cap its attempts
  // immediately (won't be re-tried). A transient failure just increments, so it
  // retries on the next daily run until it clears or exhausts MAX_SEND_ATTEMPTS.
  const attempts = send.ok
    ? priorAttempts + 1
    : (send.permanent ? MAX_SEND_ATTEMPTS : priorAttempts + 1);

  // UPSERT on the (automation_id, context_key) unique key. This records EVERY
  // outcome — success or failure — instead of the old "write nothing on failure"
  // (which made misses invisible and unretriable-by-tracking). A prior 'failed'
  // row flips to 'sent' on success, or refreshes its error/attempts on another
  // failure. Upsert (not insert) also sidesteps the 23505 race a concurrent run
  // could hit.
  const row: Record<string, unknown> = {
    automation_run_id: runId,
    automation_id: a.id,
    organization_id: a.organization_id,
    parent_id: entry.parent_id,
    context_key: entry.context_key,
    email: entry.parent_email,
    resend_message_id: send.ok ? send.id : null,
    status,
    error_message: send.ok ? null : send.error,
    attempts,
    last_attempt_at: nowIso,
    // Delivery state describes ONE message id. This upsert is also the retry
    // path, so it can replace resend_message_id on an existing row — and
    // ON CONFLICT DO UPDATE only touches the columns listed here. Without this
    // reset, the previous message's verdict would survive onto the new send and
    // a row could read "bounced" while its current message id was delivered
    // fine. Not reachable today (the cron and the Phase 2 resend both act only
    // on status='failed' rows, and a failed row never has a delivery verdict),
    // but it becomes reachable the moment a bounced send gets a resend control —
    // which is the next thing we want to build on top of this.
    delivery_status: null,
    delivered_at: null,
    bounced_at: null,
    complained_at: null,
    bounce_detail: null,
  };
  // sent_at is NOT NULL (defaults now()). Stamp it only on success so it means
  // "when it actually sent"; last_attempt_at carries the honest last touch for a
  // still-failing row.
  if (send.ok) row.sent_at = nowIso;

  const { error: recErr } = await supabase
    .from("automation_run_recipients")
    .upsert(row, { onConflict: "automation_id,context_key" });
  if (recErr) {
    // The email may already have gone out; log but return the true send result so
    // the run tally is honest. A missing row just means the next cron re-attempts.
    console.error("[lifecycle-automations-cron] recipient upsert failed:", recErr);
  }
  // Review asks: stamp the review_asks rows this email covered, so the admin
  // view counts it and the reminder pass can find it. The SEND LEDGER above is
  // what stops a second ask (its context_key is per term + family); this stamp
  // is the reporting/reminder record, so a failure here is logged loudly but
  // cannot cause a duplicate email.
  if (send.ok && entry.review_ask_ids?.length && entry.review_ask_mark) {
    const col = entry.review_ask_mark === "reminded" ? "reminded_at" : "asked_at";
    const { error: askErr } = await supabase
      .from("review_asks")
      .update({ [col]: nowIso })
      .in("id", entry.review_ask_ids)
      .is(col, null);
    if (askErr) {
      console.error(`[lifecycle-automations-cron] review_asks ${col} stamp failed for ${entry.review_ask_ids.join(",")}:`, askErr);
    }
  }
  // "Camps you asked about": record which camps this family has now been told
  // about, so the next run leaves them out. Same shape as the review-ask stamp
  // above: the SEND LEDGER is what stops a duplicate (this email's context_key
  // is a hash of exactly this set of camps, so an identical set next run is
  // already 'sent'), and this record is what lets a LATER, different set leave
  // these camps out. A failure here is logged loudly; its worst case is that a
  // later email repeats these camps alongside new ones, never a second copy of
  // this one. DO NOTHING on conflict: INSERT is the only verb granted.
  if (send.ok && entry.notify_program_ids?.length) {
    const email = entry.parent_email.trim().toLowerCase();
    const { error: annErr } = await supabase
      .from("notify_program_announcements")
      .upsert(
        entry.notify_program_ids.map((programId) => ({
          organization_id: a.organization_id,
          email,
          program_id: programId,
          automation_id: a.id,
          context_key: entry.context_key,
          announced_at: nowIso,
        })),
        { onConflict: "organization_id,email,program_id", ignoreDuplicates: true },
      );
    if (annErr) {
      console.error(`[lifecycle-automations-cron] notify_program_announcements stamp failed for ${entry.context_key}:`, annErr);
    }
  }
  return status;
}

// ── Resend send with in-run retry ───────────────────────────────────────────
type ResendSendResult =
  | { ok: true; id: string | null }
  | { ok: false; error: string; permanent: boolean };

// POSTs one email to Resend, retrying transient failures with exponential
// backoff. `permanent` on failure means a non-retryable 4xx (e.g. invalid
// address); transient (429/5xx/network) exhausted its in-run tries and should be
// retried on the next daily run.
async function sendResendEmail(payload: Record<string, unknown>): Promise<ResendSendResult> {
  let lastError = "unknown send error";
  for (let attempt = 1; attempt <= IN_RUN_MAX_TRIES; attempt++) {
    try {
      const resp = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${RESEND_API_KEY}`,
        },
        body: JSON.stringify(payload),
      });
      if (resp.ok) {
        const json = await resp.json() as { id?: string };
        return { ok: true, id: json.id ?? null };
      }
      const errText = await resp.text();
      lastError = `Resend ${resp.status}: ${errText.slice(0, 400)}`;
      // 429 (rate limit) and 5xx are transient → retry; other 4xx are permanent.
      const transient = resp.status === 429 || resp.status >= 500;
      if (!transient) {
        console.error(`[lifecycle-automations-cron] ${lastError}`);
        return { ok: false, error: lastError, permanent: true };
      }
      if (attempt === IN_RUN_MAX_TRIES) {
        console.error(`[lifecycle-automations-cron] ${lastError} (gave up after ${attempt} tries)`);
        return { ok: false, error: lastError, permanent: false };
      }
      await sleep(backoffMs(attempt, resp.headers.get("retry-after")));
    } catch (e) {
      lastError = (e as Error).message.slice(0, 500);
      if (attempt === IN_RUN_MAX_TRIES) {
        console.error(`[lifecycle-automations-cron] send network error: ${lastError} (gave up after ${attempt} tries)`);
        return { ok: false, error: lastError, permanent: false };
      }
      await sleep(backoffMs(attempt, null));
    }
  }
  return { ok: false, error: lastError, permanent: false };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Exponential backoff — 0.5s, 1s, 2s… capped at 5s. Honors a Resend Retry-After
// header (seconds) on a 429 when present.
function backoffMs(attempt: number, retryAfter: string | null): number {
  const ra = retryAfter ? Number(retryAfter) : NaN;
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, 5000);
  return Math.min(500 * 2 ** (attempt - 1), 5000);
}

// ───────────────────────────────────────────────────────────────────────────
// Test send (operator-initiated preview from the editor drawer)
// ───────────────────────────────────────────────────────────────────────────

// Shared render — the SINGLE place that turns (org, template, chosen
// camp/program, draft subject/body) into a finished subject + full HTML email.
// Used by BOTH the test send AND the live on-screen preview so the preview pane,
// the test email, and a real send all come out of the exact same pipeline
// (buildTokens → renderTokens → wrapInShell). Mirrors marketing-touchpoint-send's
// shared preview/send render. When a camp/program is chosen, real content is
// resolved; otherwise a sample entry fills the blocks so operators still see a
// styled email. Family names are always sample (a preview isn't one real family).
interface RenderInput {
  organization_id: string;
  template_key: string;
  preview_subject: string | null;
  preview_body: string | null;
  test_camp_session_id: string | null;
  test_program_id: string | null;
  to_email?: string; // only used to seed entry.parent_email for a test send
  audience?: "parent" | "instructor"; // no_school_day: which role variant to render
  preview_attachments?: unknown; // the DRAFT email_attachments jsonb ([{id,attach}]) so the preview/test reflects unsaved changes
  variant?: "withdrawn"; // review_request: render the withdrawn / refunded wording
  review_link_url?: string; // review_request test send: a tracked review-go link (see TestSendParams.review_ask_id)
}
interface RenderOutput {
  ok: boolean;
  error?: string;
  subject?: string;
  html?: string;
  brand?: OrgBrand;
  template_key?: string;
  used_real_data?: boolean;
  resend_attachments?: { filename: string; content: string }[]; // for test send only
}

async function renderLifecycleEmail(supabase: SupabaseClient, input: RenderInput): Promise<RenderOutput> {
  if (!input.organization_id || !input.template_key) {
    return { ok: false, error: "missing_required_params" };
  }

  const { data: template, error: tErr } = await supabase
    .from("automation_templates")
    .select("*")
    .eq("key", input.template_key)
    .maybeSingle();
  if (tErr || !template) {
    return { ok: false, error: "template_not_found" };
  }

  const { data: org, error: oErr } = await supabase
    .from("organizations")
    .select("id, slug, name, google_review_url")
    .eq("id", input.organization_id)
    .maybeSingle();
  if (oErr || !org) {
    return { ok: false, error: "org_not_found" };
  }

  const brand = await loadOrgBrand(supabase, input.organization_id);

  // Sample entry — exercises the real pipeline and fills blocks when no real
  // camp/program is chosen (or for templates that aren't program-based).
  const entry: AudienceEntry = {
    context_key: "test:preview",
    parent_id: null,
    parent_email: input.to_email ?? "preview@example.com",
    parent_first_name: "Sarah",
    child_first_name: "Mia",
    program_name: "Mini Robotics",
    program_start_date: "Monday, June 17",
    program_end_date: "Friday, June 21",
    program_time: "9:00 AM – 12:00 PM",
    // Matches program_start_date above — a sample that starts on a Monday must
    // not claim to meet Wednesdays, or the preview shows an impossible program.
    program_day: "Mondays",
    location_name: "Beaverton STEAM Hub",
    abandoned_resume_url: "#",
    age_turning: "8",
    arrival_instructions_raw: "Doors open at 8:45am. Drop off at the lobby — instructors will check kids in and walk them to the room. Please park in the visitor lot, not the loading zone.",
    dismissal_instructions_raw: "Pickup is at the lobby at 12:30pm sharp. Please be on time — instructors need to leave for the afternoon session.",
    session_dates_raw: ["2026-09-07", "2026-09-14", "2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-12-07"],
    final_showcase_raw: "Campers host a Playtest Arcade where every kid loads their finished platformer onto a Chromebook and the whole group rotates through playing each other's games.",
    mid_term_skills_raw: [
      "Physics simulation: coding velocity, gravity, and friction with variables",
      "Collision detection: triggering game events when sprites touch",
      "Platformer level design: sketching and building jumpable layouts",
      "Game logic with conditional statements and loops",
    ],
    final_recap_skills_raw: [
      "Physics simulation: velocity, gravity, and friction using variables",
      "Event-driven programming with broadcasts and receivers across multiple sprites",
      "Variable management for score, lives, and game state",
      "Multi-scene architecture: warp pipes and backdrop switching for multiple levels",
      "Game design process: sketch, build, playtest, and iterate",
    ],
    register_url: `${PUBLIC_SITE_URL}/${org.slug}/register`,
    next_term_available: true,
    // no_school_day sample content so its preview reads naturally.
    no_school_dates_display: "Monday, September 7",
    no_school_reason: "Labor Day",
    // class_photos sample: the REAL portal link, so a test send's button works.
    photos_url: `${PUBLIC_SITE_URL}/${org.slug}/dashboard?tab=photos`,
    photo_count: "6",
    // final_class_photo sample: the REAL instructor portal, so a test send's button works.
    last_class_date: "Tuesday, December 8",
    instructor_portal_url: `${PUBLIC_SITE_URL}/${org.slug}/instructor`,
    // installment_reminder sample, so a test send reads like the real thing.
    charge_date: "Friday, November 6",
    installment_label: "second",
    // interest_camps_open sample. The links are the org's REAL catalog, so a test
    // send's buttons land somewhere that works.
    camp_kinds: "spring break camps",
    camp_list: [
      { name: "Mini Robotics Camp", description: "Kids build and code their own robots, then show them off on the last day.", ages: "Ages 6–10", location: "Beaverton STEAM Hub", when: "Mon-Fri, March 22-26", time: "9:00 AM – 12:00 PM", early_bird: "Early bird pricing ends Sunday, February 21", url: `${PUBLIC_SITE_URL}/${org.slug}` },
      { name: "Game Design Camp", description: "Campers design and code a video game of their own. No experience needed.", ages: "Ages 7–12", location: "Beaverton STEAM Hub", when: "Mon-Fri, March 22-26", time: "1:00 PM – 4:00 PM", early_bird: "", url: `${PUBLIC_SITE_URL}/${org.slug}` },
    ],
    // Review ask: a test/preview goes STRAIGHT to the org's Google review page
    // (no ask row exists to track, and a test click must not count as a family's).
    review_link_url: org.google_review_url ?? "",
  };

  // True preview: when the operator picked a real camp/program, overwrite the
  // sample CONTENT fields with real data resolved by the same logic the live
  // cron uses — so the preview pane and a real send can't drift. Empty real
  // values are kept: an honest preview of what parents would actually get.
  let usedRealData = false;
  if (input.test_camp_session_id || input.test_program_id) {
    const real = await resolveTestEntryContent(
      supabase,
      input.organization_id,
      org.slug,
      input.test_camp_session_id,
      input.test_program_id,
      template.key,
    );
    if (real) { Object.assign(entry, real); usedRealData = true; }
  }
  if (input.review_link_url) entry.review_link_url = input.review_link_url;

  const tokens = buildTokens(entry, brand);
  // stripe-webhook fills the real registration table on a live send; show a
  // clear placeholder here so operators know where it lands.
  tokens["registration_summary_block"] =
    '<div style="background:#f5f4ee;padding:16px;margin:16px 0;border-radius:6px;color:#6b6880;font-style:italic;">[Auto-generated registration details would appear here on a real send.]</div>';

  // Editor passes the current draft; fall back to template defaults so the
  // unmodified template can also be previewed/tested.
  // No draft passed (a direct call, not the editor) = what a REAL send would
  // use: this org's saved wording first, then the template default. Falling
  // straight to the template default sent a test that was not the real email.
  const wantWithdrawn = input.variant === "withdrawn";
  // deno-lint-ignore no-explicit-any
  let saved: Record<string, any> = {};
  {
    const { data: savedRow, error: savedErr } = await supabase
      .from("automations")
      .select("subject_override, body_override, withdrawn_subject_override, withdrawn_body_override")
      .eq("organization_id", input.organization_id)
      .eq("template_id", template.id)
      .maybeSingle();
    if (savedErr) return { ok: false, error: `saved wording lookup failed: ${savedErr.message}` };
    saved = savedRow ?? {};
  }
  let subjectTpl = input.preview_subject
    ?? (wantWithdrawn ? (saved.withdrawn_subject_override ?? template.default_withdrawn_subject) : saved.subject_override)
    ?? template.default_subject;
  let bodyTpl = input.preview_body
    ?? (wantWithdrawn ? (saved.withdrawn_body_override ?? template.default_withdrawn_body) : saved.body_override)
    ?? template.default_body;
  // no_school_day instructor variant: swap in the fixed instructor copy (not the
  // operator's parent draft) and render {{first_name}} as an instructor. Lets the
  // editor preview + test-send BOTH role variants of a two-audience automation.
  if (template.key === "no_school_day" && input.audience === "instructor") {
    subjectTpl = NO_SCHOOL_INSTRUCTOR_SUBJECT;
    bodyTpl = NO_SCHOOL_INSTRUCTOR_BODY;
    tokens["first_name"] = "Alex"; // sample instructor first name (parent sample is "Sarah")
  }

  const subject = renderSubject(subjectTpl, tokens);
  // Render the Download-buttons block from the DRAFT's attachment list so the
  // preview + test send show exactly what a real send will — the buttons land at
  // the bottom of the email, never as a token in the body.
  const emailAtts = parseEmailAttachments(input.preview_attachments);
  const attachmentsById = await loadCommsAttachments(supabase, org.id, emailAtts.map((e) => e.id));
  const buttonRows = emailAtts.map((e) => attachmentsById.get(e.id)).filter((x): x is CommsAttachment => !!x);
  const attachRows = emailAtts.filter((e) => e.attach).map((e) => attachmentsById.get(e.id)).filter((x): x is CommsAttachment => !!x);
  const { attachments: resendAttachments } = await buildResendAttachments(supabase, attachRows);
  const innerBody = renderTokens(bodyTpl, tokens) + renderDownloadButtonsHtml(buttonRows, supabase, brand);
  // Marketing templates show the unsubscribe footer in preview/test too. Real
  // link for a test send (to_email present); a visible "#" placeholder for the
  // on-screen preview so the operator sees the footer without minting a working
  // token for a sample address.
  const unsubscribeUrl = template.mailing_type === "marketing"
    ? (input.to_email ? await computeUnsubscribeUrl(input.to_email, org.id) : "#")
    : "";
  const fullHtml = wrapInShell(
    innerBody,
    brand,
    unsubscribeUrl,
    // input.audience is the preview/test-send audience toggle, so the operator
    // previewing the instructor half of no_school_day sees no line either.
    surfaceForAutomation(template?.key, template?.audience, input.audience),
  );

  return { ok: true, subject, html: fullHtml, brand, template_key: template.key, used_real_data: usedRealData, resend_attachments: resendAttachments };
}

async function runTestSend(supabase: SupabaseClient, params: TestSendParams): Promise<TestSendResult> {
  if (!params.organization_id || !params.template_key || !params.test_to_email) {
    return { ok: false, error: "missing_required_params" };
  }
  if (!params.test_to_email.includes("@")) {
    return { ok: false, error: "invalid_test_email" };
  }

  // Anti-spam: the test recipient must be an admin on this org. Service-role
  // bypass exists for delivery, but the check is enforced in code so the
  // endpoint can't be used to spam arbitrary addresses.
  const { data: member } = await supabase
    .from("org_members")
    .select("email")
    .eq("organization_id", params.organization_id)
    .ilike("email", params.test_to_email)
    .maybeSingle();
  if (!member) {
    return { ok: false, error: "test_email_not_an_org_admin" };
  }

  // Tracked review link: only for a row in THIS org, already asked (the click
  // recorder ignores unasked rows), whose family IS the admin receiving the test.
  let trackedReviewLink: string | undefined;
  if (params.review_ask_id) {
    if (params.template_key !== "review_request") return { ok: false, error: "review_ask_id_only_for_review_request" };
    if (!REVIEW_RATE_SECRET) return { ok: false, error: "review_link_secret_unset" };
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.review_ask_id)) {
      return { ok: false, error: "review_ask_not_found" };
    }
    const { data: ask, error: askErr } = await supabase
      .from("review_asks").select("id, organization_id, family_email, asked_at, batch_id")
      .eq("id", params.review_ask_id).maybeSingle();
    if (askErr) return { ok: false, error: `review ask lookup failed: ${askErr.message}` };
    if (!ask || ask.organization_id !== params.organization_id) return { ok: false, error: "review_ask_not_found" };
    // A batch letter has its own copy and sender, which this editor send does
    // not render: refuse rather than show the operator the wrong email.
    if (ask.batch_id) return { ok: false, error: "review_ask_is_batch_letter" };
    if (!ask.asked_at) return { ok: false, error: "review_ask_not_asked" };
    if (String(ask.family_email).trim().toLowerCase() !== params.test_to_email.trim().toLowerCase()) {
      return { ok: false, error: "review_ask_not_for_test_email" };
    }
    trackedReviewLink = await reviewGoUrl(ask.id);
  }

  const rendered = await renderLifecycleEmail(supabase, {
    organization_id: params.organization_id,
    template_key: params.template_key,
    preview_subject: params.preview_subject,
    preview_body: params.preview_body,
    test_camp_session_id: params.test_camp_session_id,
    test_program_id: params.test_program_id,
    to_email: params.test_to_email,
    audience: params.audience,
    preview_attachments: params.preview_attachments,
    variant: params.variant,
    review_link_url: trackedReviewLink,
  });
  if (!rendered.ok) return { ok: false, error: rendered.error };

  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: formatFromAddress(rendered.brand!),
        to: params.test_to_email,
        reply_to: rendered.brand!.reply_to,
        subject: `[TEST] ${rendered.subject}`,
        html: rendered.html,
        tags: [
          { name: "type", value: "lifecycle_test" },
          { name: "automation", value: rendered.template_key! },
        ],
        ...(rendered.resend_attachments?.length ? { attachments: rendered.resend_attachments } : {}),
      }),
    });
    if (resp.ok) {
      const json = await resp.json() as { id?: string };
      return { ok: true, message_id: json.id };
    }
    const errText = await resp.text();
    return { ok: false, error: `Resend ${resp.status}: ${errText.slice(0, 240)}` };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// On-screen preview — same render as a test/real send, returned as HTML for the
// editor's iframe instead of emailed. No email sent, no Resend call, no admin
// check (nothing leaves the system). Mirrors marketing-touchpoint-send mode:"preview".
async function runPreview(supabase: SupabaseClient, params: PreviewParams): Promise<PreviewResult> {
  const rendered = await renderLifecycleEmail(supabase, {
    organization_id: params.organization_id,
    template_key: params.template_key,
    preview_subject: params.preview_subject,
    preview_body: params.preview_body,
    test_camp_session_id: params.test_camp_session_id,
    test_program_id: params.test_program_id,
    audience: params.audience,
    preview_attachments: params.preview_attachments,
    variant: params.variant,
  });
  if (!rendered.ok) return { ok: false, error: rendered.error };
  return { ok: true, subject: rendered.subject, body_html: rendered.html, used_real_data: rendered.used_real_data };
}

// The welcome mails, and only these, put the room on the venue line. Named once
// so the preview and the live resolvers cannot drift apart again by one of them
// listing a template key the other forgot.
const WELCOME_TEMPLATE_KEYS = new Set(["welcome_afterschool", "welcome_camp"]);

// Resolve the REAL content fields for a test send from one chosen camp/program.
// Mirrors the field mappings in resolveWelcomeAudience exactly so the preview
// matches a live send. Returns only the content fields (family names + resume
// URL stay sample); null if the row isn't found or doesn't belong to the org.
async function resolveTestEntryContent(
  supabase: SupabaseClient,
  organizationId: string,
  orgSlug: string,
  campSessionId: string | null,
  programId: string | null,
  // Which template is being previewed. Only the welcome mail carries the room,
  // so the preview must carry it for exactly that one or the pane and the real
  // send drift - the drift this resolver exists to prevent.
  templateKey: string | null,
): Promise<Partial<AudienceEntry> | null> {
  const nextTermAvailable = await hasFutureProgramsForOrg(supabase, organizationId);

  if (campSessionId) {
    const { data: c, error } = await supabase
      .from("camp_sessions")
      .select(`id, curriculum_name, starts_on, ends_on, start_time, end_time, location_name, curriculum_id,
        curricula ( final_showcase, mid_term_skills, final_recap_skills ),
        program_locations ( parent_arrival_instructions, parent_dismissal_instructions )`)
      .eq("id", campSessionId)
      .eq("organization_id", organizationId)
      .maybeSingle();
    if (error || !c) return null;
    const camp = c as any;
    return {
      program_name: camp.curriculum_name ?? "your camp",
      program_start_date: camp.starts_on ? formatDate(camp.starts_on) : "",
      program_end_date: camp.ends_on ? formatDate(camp.ends_on) : "",
      program_time: timeClause(camp.start_time, camp.end_time, false),
      location_name: camp.location_name ?? "",
      final_showcase_raw: camp.curricula?.final_showcase ?? "",
      mid_term_skills_raw: (camp.curricula?.mid_term_skills as string[] | null) ?? [],
      final_recap_skills_raw: (camp.curricula?.final_recap_skills as string[] | null) ?? [],
      arrival_instructions_raw: camp.program_locations?.parent_arrival_instructions ?? "",
      dismissal_instructions_raw: camp.program_locations?.parent_dismissal_instructions ?? "",
      session_dates_raw: [],
      register_url: `${PUBLIC_SITE_URL}/${orgSlug}/register`,
      next_term_available: nextTermAvailable,
    };
  }

  if (programId) {
    const { data: p, error } = await supabase
      .from("programs")
      .select(`id, curriculum, day_of_week, class_days, first_session_date, end_date, start_time, end_time, program_location_id, curriculum_id, room,
        program_locations ( name, parent_arrival_instructions, parent_dismissal_instructions, room_number ),
        curricula ( final_showcase, mid_term_skills, final_recap_skills )`)
      .eq("id", programId)
      .eq("organization_id", organizationId)
      .maybeSingle();
    if (error || !p) return null;
    const prog = p as any;
    let sessions: string[] = [];
    try {
      const { data: s } = await supabase.rpc("derive_program_session_dates", { p_program_id: prog.id });
      sessions = (s as string[] | null) ?? [];
    } catch { sessions = []; }
    return {
      program_name: prog.curriculum ?? "your program",
      program_start_date: prog.first_session_date ? formatDate(prog.first_session_date) : "",
      // A camp's real send reads programs.end_date (resolveCampProgramWelcome),
      // so the preview must too — otherwise a site closure that drops the last
      // session makes the previewed end date differ from the one that ships.
      program_end_date: isCampProgram(prog)
        ? (prog.end_date ? formatDate(prog.end_date) : "")
        : (sessions.length > 0 ? formatDate(sessions[sessions.length - 1]) : ""),
      program_time: timeClause(prog.start_time, prog.end_time, true),
      // A camp has day_of_week set (it is NOT NULL and holds the FIRST day), so
      // the label has to be suppressed here rather than by recurringDayLabel's
      // empty-in-empty-out guard: a Mon-Fri camp would otherwise read "Mondays".
      program_day: isCampProgram(prog) ? "" : recurringDayLabel(prog.day_of_week),
      is_camp: isCampProgram(prog),
      // Room only for the WELCOME mails, matching resolveWelcomeAudience — both
      // of them. welcome_camp was missing here, so a camp previewed as "Capitol
      // Library" and shipped as "Capitol Library, Room 12": the exact preview/send
      // drift this resolver exists to prevent. The check-in and recap sends do
      // not carry the room (Jessica, 2026-09-09), and the no-school notice cannot:
      // its one vars object feeds the instructor copy.
      location_name: (WELCOME_TEMPLATE_KEYS.has(templateKey ?? "")
        ? venueLabel(prog.program_locations?.name, prog.room, prog.program_locations?.room_number)
        : prog.program_locations?.name) ?? "",
      final_showcase_raw: prog.curricula?.final_showcase ?? "",
      mid_term_skills_raw: (prog.curricula?.mid_term_skills as string[] | null) ?? [],
      final_recap_skills_raw: (prog.curricula?.final_recap_skills as string[] | null) ?? [],
      arrival_instructions_raw: prog.program_locations?.parent_arrival_instructions ?? "",
      dismissal_instructions_raw: prog.program_locations?.parent_dismissal_instructions ?? "",
      session_dates_raw: sessions,
      register_url: `${PUBLIC_SITE_URL}/${orgSlug}/register`,
      next_term_available: nextTermAvailable,
    };
  }

  return null;
}

// ───────────────────────────────────────────────────────────────────────────
// Audience resolvers
// ───────────────────────────────────────────────────────────────────────────

async function resolveWelcomeAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
  eventRegistrationId: string | null = null,
): Promise<AudienceEntry[]> {
  const days = pickNumber(a.timing_override?.days_before, a.template.default_timing?.days_before, 7);
  const now = new Date();
  // The ORG's calendar day, not the server's: at 8pm in New York it is already
  // tomorrow in UTC, and a UTC "today" would file a class starting that evening
  // as already past. Matters now that this runs all day, not just at 8am.
  const today = orgToday(a.org.timezone, now);
  const windowEnd = addDays(today, days);
  const win: WelcomeWindow = { today, windowEnd, enabledAt: a.enabled_at, now };
  // null when enabled_at is unknown — the late path is then refused outright
  // rather than falling back to a 30-day window (see lateJoinFloor).
  const lateFloorMs = lateJoinFloor(a.enabled_at, now);
  const lateFloorIso = lateFloorMs === null ? null : new Date(lateFloorMs).toISOString();
  const nextTermAvailable = await hasFutureProgramsForOrg(supabase, a.organization_id);

  // Two disjoint windows, unioned (see welcomeWindow.ts for the full rules):
  //   ON TIME — starts between today and today + days_before. Unchanged.
  //   LATE    — already started, not yet finished, and the registration is newer
  //             than the day this automation was switched on. This is the parent
  //             who signs up the morning of day one, or joins in week 6; before,
  //             first_session_date >= today excluded them and they got nothing.
  // Idempotency (UNIQUE on context_key) is what keeps the union duplicate-free.
  //
  // Context key includes student_id — siblings in the SAME program get
  // separate emails, each personalized to their kid. Same parent might
  // receive 2 welcomes for 2 enrolled kids, which is the right behavior.

  if (a.template.applies_to_program_type === "afterschool") {
    const afterschoolSelect = `
        id, parent_id, registered_at,
        students!inner ( id, first_name ),
        parents!inner ( id, first_name, email ),
        programs!inner ( id, curriculum, runs_own_registration, day_of_week, class_days, first_session_date, start_time, end_time, program_location_id, curriculum_id, room, program_locations ( name, parent_arrival_instructions, parent_dismissal_instructions, room_number ), curricula ( final_showcase, mid_term_skills, final_recap_skills ) )
      `;
    const afterschoolBase = () => supabase
      .from("registrations")
      .select(afterschoolSelect)
      .eq("organization_id", a.organization_id)
      .eq("status", "confirmed")
      .not("program_id", "is", null);
    // CLASSES ONLY, enforced in JS by isCampProgram below — NOT by a SQL filter.
    // Since a camp became a program with class_days set, every camp registration
    // also satisfies `program_id is not null` and landed here, so a camp family
    // got welcome_afterschool ("Mia's first CLASS is Monday...") while
    // welcome_camp, which at the time looked only at camp_sessions, matched
    // nothing and stayed silent.
    //
    // `class_days IS NULL` looks like the obvious SQL test and is NOT equivalent:
    // programs_class_days_valid does not reject an empty array (array_length of
    // '{}' is NULL, and a CHECK passes on NULL), so '{}' is storable and means
    // CLASS to isCampProgram and to the SQL session walk, but would have meant
    // CAMP to that filter. One rule, one spelling: isCampProgram decides.

    let onTimeQ = afterschoolBase()
      .gte("programs.first_session_date", today)
      .lte("programs.first_session_date", windowEnd);
    // Already started. registered_at is the fence, not the program date: this
    // can only ever reach signups newer than lateFloorIso, so it stays small
    // and can never sweep up a term's worth of existing families.
    let lateQ = lateFloorIso === null ? null : afterschoolBase()
      .lt("programs.first_session_date", today)
      .gte("registered_at", lateFloorIso);
    if (eventRegistrationId) {
      onTimeQ = onTimeQ.eq("id", eventRegistrationId);
      if (lateQ) lateQ = lateQ.eq("id", eventRegistrationId);
    }
    const [onTimeRes, lateRes] = await Promise.all([
      onTimeQ,
      lateQ ?? Promise.resolve({ data: [], error: null }),
    ]);
    if (onTimeRes.error) throw onTimeRes.error;
    if (lateRes.error) throw lateRes.error;
    // Merge on registration id. The two windows are disjoint by construction;
    // keying by id makes that a guarantee rather than an assumption.
    const mergedById = new Map<string, any>();
    for (const r of [...(onTimeRes.data ?? []), ...(lateRes.data ?? [])]) mergedById.set(r.id, r);
    const data = Array.from(mergedById.values());

    // Batch-fetch session dates for every unique program in the audience —
    // {{session_dates_block}} renders "12 weekly sessions, starting Sep 9..."
    // for afterschool programs. derive_program_session_dates honors location
    // + district closures, so no per-row math here.
    // Narrowed FIRST, so a partner-run roster costs neither an email nor a
    // derive_program_session_dates call below - same order as the recap
    // resolver. Doing it after would still suppress the email but would keep
    // paying one RPC per excluded program.
    const mailable = classRegistrationsOnly(data)
      .filter((r: any) => r.parents?.email && r.students?.id && !isPartnerRun(r.programs));

    const sessionsByProgram = new Map<string, string[]>();
    const uniqueProgramIds = Array.from(new Set(mailable.map((r: any) => r.programs?.id).filter(Boolean)));
    for (const pid of uniqueProgramIds) {
      try {
        const { data: sessions } = await supabase.rpc("derive_program_session_dates", { p_program_id: pid });
        sessionsByProgram.set(pid, (sessions as string[] | null) ?? []);
      } catch {
        sessionsByProgram.set(pid, []);
      }
    }

    return mailable
      .map((r: any) => ({
        r,
        sessions: sessionsByProgram.get(r.programs.id) ?? [],
      }))
      .map(({ r, sessions }) => ({
        r,
        sessions,
        verdict: welcomeVerdict(
          { startsOn: r.programs.first_session_date, sessionDates: sessions, registeredAt: r.registered_at },
          win,
        ),
      }))
      .filter(({ verdict }) => verdict.eligible)
      .map(({ r, sessions, verdict }) => ({
        context_key: `program:${r.programs.id}:parent:${r.parents.id}:student:${r.students.id}`,
        parent_id: r.parents.id,
        parent_email: r.parents.email,
        parent_first_name: r.parents.first_name,
        child_first_name: r.students?.first_name ?? null,
        children: [r.students],
        program_name: r.programs.curriculum ?? "your program",
        // The day THIS family should be told about. Identical to the program's
        // start for an on-time signup; a late joiner is pointed at their next
        // real session so the copy never announces a date that has passed.
        program_start_date: formatDate(verdict.firstDay ?? r.programs.first_session_date),
        program_end_date: "",
        // programs.start_time/end_time are already human text ("3:25 PM"); use as-is.
        program_time: timeClause(r.programs.start_time, r.programs.end_time, true),
        // See the welcome resolver: a camp's day_of_week holds its FIRST day, so
        // the suppression has to happen here, not inside recurringDayLabel.
        program_day: isCampProgram(r.programs) ? "" : recurringDayLabel(r.programs.day_of_week),
        is_camp: isCampProgram(r.programs),
        location_name: venueLabel(r.programs.program_locations?.name, r.programs.room, r.programs.program_locations?.room_number) ?? "",
        abandoned_resume_url: "",
        age_turning: "",
        final_showcase_raw: r.programs.curricula?.final_showcase ?? "",
        mid_term_skills_raw: (r.programs.curricula?.mid_term_skills as string[] | null) ?? [],
        final_recap_skills_raw: (r.programs.curricula?.final_recap_skills as string[] | null) ?? [],
        arrival_instructions_raw: r.programs.program_locations?.parent_arrival_instructions ?? "",
        dismissal_instructions_raw: r.programs.program_locations?.parent_dismissal_instructions ?? "",
        // Only the sessions this family actually gets. A no-op on time (the
        // program hasn't started, so every session is still ahead); for a late
        // join it drops the ones they were never enrolled for, so the Schedule
        // block can't advertise a date they missed or count a session they
        // don't have. The headline date alone was not enough.
        session_dates_raw: sessionsOnOrAfter(sessions, today),
        register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
        next_term_available: nextTermAvailable,
      }));
  }

  if (a.template.applies_to_program_type === "camps") {
    // A camp reaches a family in two shapes now, and this ONE template has to
    // serve both.
    //   LEGACY  — a camp_sessions row. The 51 SU26 camps and anything historical.
    //   CURRENT — a PROGRAM with class_days set. It has no camp_sessions row at
    //             all, and CHECK registrations_one_program_or_camp_session
    //             (validated on both databases) guarantees its camp_session_id
    //             is NULL — so the legacy query can NEVER match it.
    // That last fact is the whole bug: every camp-as-program family fell through
    // to welcome_afterschool and was told about their first "class", while
    // welcome_camp — the one carrying her "first day of camp" and what-to-bring
    // copy — matched nothing and stayed silent.
    const [sessionEntries, programEntries] = await Promise.all([
      resolveCampSessionWelcome(supabase, a, win, today, windowEnd, lateFloorIso, eventRegistrationId, nextTermAvailable),
      resolveCampProgramWelcome(supabase, a, win, today, windowEnd, lateFloorIso, eventRegistrationId, nextTermAvailable),
    ]);
    return [...sessionEntries, ...programEntries];
  }

  // applies_to='both' — currently no template uses this for Welcome, but
  // handle gracefully by running both queries and concatenating.
  return [];
}

// ─── Welcome: the LEGACY camp_sessions shape ────────────────────────────────
// Body unchanged from when it was inline in resolveWelcomeAudience. The camp-run
// grouping below (venueKey/runKey/keeper) exists because a multi-week camp is N
// weekly camp_sessions rows; it is specific to that shape and deliberately has
// no counterpart in the camp-as-program path, where one camp is one row.
async function resolveCampSessionWelcome(
  supabase: SupabaseClient,
  a: AutomationRow,
  win: WelcomeWindow,
  today: string,
  windowEnd: string,
  lateFloorIso: string | null,
  eventRegistrationId: string | null,
  nextTermAvailable: boolean,
): Promise<AudienceEntry[]> {
    const campSelect = `
        id, parent_id, registered_at,
        students!inner ( id, first_name ),
        parents!inner ( id, first_name, email ),
        camp_sessions!inner ( id, curriculum_name, starts_on, ends_on, start_time, end_time, location_id, location_name, curriculum_id, curricula ( final_showcase, mid_term_skills, final_recap_skills ), program_locations ( parent_arrival_instructions, parent_dismissal_instructions ) )
      `;
    const campBase = () => supabase
      .from("registrations")
      .select(campSelect)
      .eq("organization_id", a.organization_id)
      .eq("status", "confirmed")
      .not("camp_session_id", "is", null);

    let onTimeQ = campBase()
      .gte("camp_sessions.starts_on", today)
      .lte("camp_sessions.starts_on", windowEnd);
    // Mid-camp join: running right now (started, ends today or later) and a
    // genuinely new registration. A camp with no ends_on is excluded by the
    // .gte — we never mail about something whose end we can't establish.
    let lateQ = lateFloorIso === null ? null : campBase()
      .lt("camp_sessions.starts_on", today)
      .gte("camp_sessions.ends_on", today)
      .gte("registered_at", lateFloorIso);
    if (eventRegistrationId) {
      onTimeQ = onTimeQ.eq("id", eventRegistrationId);
      if (lateQ) lateQ = lateQ.eq("id", eventRegistrationId);
    }
    const [onTimeRes, lateRes] = await Promise.all([
      onTimeQ,
      lateQ ?? Promise.resolve({ data: [], error: null }),
    ]);
    if (onTimeRes.error) throw onTimeRes.error;
    if (lateRes.error) throw lateRes.error;
    const mergedById = new Map<string, any>();
    for (const r of [...(onTimeRes.data ?? []), ...(lateRes.data ?? [])]) mergedById.set(r.id, r);

    const rows = Array.from(mergedById.values()).filter((r: any) => r.parents?.email && r.students?.id);
    if (rows.length === 0) return [];

    // One welcome per child per camp — where a "camp" is a curriculum at a venue.
    // A multi-week camp is stored as N weekly camp_sessions rows sharing the same
    // (curriculum, location); without this a family gets a fresh welcome as EACH
    // week enters the window (a child in a 4-week camp got 4 welcomes). Collapse
    // each (parent, student, camp) to the child's EARLIEST session — that single
    // session is the one welcome. Grouping is by curriculum + venue, NOT venue
    // alone: a child doing two DIFFERENT camps at the same venue (different
    // curricula, e.g. LEGO one week and Robotics another) still gets a heads-up
    // for each. Earlier weeks may already be past today's window, so we look at
    // ALL of the child's confirmed camp sessions — not just the windowed ones —
    // so a later week whose earlier week already fired is correctly skipped.
    const venueKey = (locId: string | null, locName: string | null) =>
      locId ? `loc:${locId}` : `name:${(locName ?? "").trim().toLowerCase()}`;
    // A camp run = a curriculum at a venue. Prefer curriculum_id; fall back to
    // curriculum_name so rows missing the id still group by the named camp.
    const runKey = (locId: string | null, locName: string | null, currId: string | null, currName: string | null) =>
      `${venueKey(locId, locName)}|${currId ? `c:${currId}` : `cn:${(currName ?? "").trim().toLowerCase()}`}`;
    const studentIds = Array.from(new Set(rows.map((r: any) => r.students.id)));
    const { data: allCampRegs, error: allErr } = await supabase
      .from("registrations")
      .select("parent_id, student_id, camp_sessions!inner ( id, starts_on, location_id, location_name, curriculum_id, curriculum_name )")
      .eq("organization_id", a.organization_id)
      .eq("status", "confirmed")
      .not("camp_session_id", "is", null)
      .in("student_id", studentIds);
    if (allErr) throw allErr;

    // keeper = the (earliest starts_on, then lowest id) session per (parent, student, camp)
    const keeper = new Map<string, { starts_on: string; id: string }>();
    for (const cr of (allCampRegs ?? []) as any[]) {
      const cs = cr.camp_sessions;
      if (!cs?.id || !cs.starts_on) continue;
      const k = `${cr.parent_id}|${cr.student_id}|${runKey(cs.location_id, cs.location_name, cs.curriculum_id, cs.curriculum_name)}`;
      const cur = keeper.get(k);
      if (!cur || cs.starts_on < cur.starts_on || (cs.starts_on === cur.starts_on && cs.id < cur.id)) {
        keeper.set(k, { starts_on: cs.starts_on, id: cs.id });
      }
    }

    return rows
      .filter((r: any) => {
        const cs = r.camp_sessions;
        const k = `${r.parents.id}|${r.students.id}|${runKey(cs.location_id, cs.location_name, cs.curriculum_id, cs.curriculum_name)}`;
        return keeper.get(k)?.id === cs.id;
      })
      .map((r: any) => ({
        r,
        verdict: welcomeVerdict(
          {
            startsOn: r.camp_sessions.starts_on,
            endsOn: r.camp_sessions.ends_on,
            registeredAt: r.registered_at,
          },
          win,
        ),
      }))
      .filter(({ verdict }) => verdict.eligible)
      .map(({ r, verdict }) => ({
        context_key: `camp:${r.camp_sessions.id}:parent:${r.parents.id}:student:${r.students.id}`,
        parent_id: r.parents.id,
        parent_email: r.parents.email,
        parent_first_name: r.parents.first_name,
        child_first_name: r.students?.first_name ?? null,
        children: [r.students],
        program_name: r.camp_sessions.curriculum_name ?? "your camp",
        // On time: the camp's own start. Mid-camp join: today, never a past date.
        program_start_date: formatDate(verdict.firstDay ?? r.camp_sessions.starts_on),
        program_end_date: r.camp_sessions.ends_on ? formatDate(r.camp_sessions.ends_on) : "",
        // camp_sessions.start_time/end_time are Postgres `time` values → format.
        program_time: timeClause(r.camp_sessions.start_time, r.camp_sessions.end_time, false),
        location_name: r.camp_sessions.location_name ?? "",
        abandoned_resume_url: "",
        age_turning: "",
        final_showcase_raw: r.camp_sessions.curricula?.final_showcase ?? "",
        mid_term_skills_raw: (r.camp_sessions.curricula?.mid_term_skills as string[] | null) ?? [],
        final_recap_skills_raw: (r.camp_sessions.curricula?.final_recap_skills as string[] | null) ?? [],
        arrival_instructions_raw: r.camp_sessions.program_locations?.parent_arrival_instructions ?? "",
        dismissal_instructions_raw: r.camp_sessions.program_locations?.parent_dismissal_instructions ?? "",
        session_dates_raw: [],
        register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
        next_term_available: nextTermAvailable,
      }));
}

// ─── Welcome: the CURRENT camp-as-program shape ─────────────────────────────
// Deliberately the afterschool query path with the camp/class test inverted, NOT
// a port of the legacy camp resolver above. A camp-as-program is ONE row, so the
// camp-run grouping has nothing to collapse, and standing up a second resolver
// for it would be the parallel-path mistake the camps build spent days undoing.
// STAY ALL DAY in the camp welcome (20261202a). Only while THIS child's other
// half is still live and has a place (the roster rule) - a cancelled half must
// not tell a family their child stays all day. Both strings empty otherwise.
// deno-lint-ignore no-explicit-any
function stayAllDayNotes(r: any): { arrival: string; dismissal: string } {
  const pp = r?.program_pair;
  const pid = r?.programs?.id;
  const sid = r?.students?.id;
  if (!r?.program_pair_id || !pp || !pid || !sid) return { arrival: "", dismissal: "" };
  const isAm = pid === pp.am_program_id;
  const isPm = pid === pp.pm_program_id;
  if (!isAm && !isPm) return { arrival: "", dismissal: "" };
  const other = isAm ? pp.pm_program_id : pp.am_program_id;
  // deno-lint-ignore no-explicit-any
  const live = (pp.registrations ?? []).some((o: any) => o.student_id === sid && o.program_id === other
    && !o.cancelled_at && o.status !== "cancelled" && o.status !== "waitlist"
    && (o.payment_status === "paid" || o.status === "confirmed" || o.ach_payment_state === "processing"));
  if (!live) return { arrival: "", dismissal: "" };
  const child = r.students?.first_name || "Your child";
  if (isAm) {
    const pm = pp.pm?.curriculum || "the afternoon camp";
    const end = pp.pm?.end_time ? ` at ${pp.pm.end_time}` : "";
    return {
      arrival: `Stay All Day: please pack a lunch for ${child}.`,
      dismissal: `Stay All Day: ${child} stays for a supervised lunch and the afternoon camp (${pm}). Pick up from the afternoon camp${end}, not at the end of this one.`,
    };
  }
  const am = pp.am?.curriculum || "the morning camp";
  return {
    arrival: `Stay All Day: ${child} comes straight from the morning camp (${am}) after lunch. No separate drop-off.`,
    dismissal: "",
  };
}

function joinNotes(note: string, site: string): string {
  return [note, site].map((s) => (s ?? "").trim()).filter(Boolean).join(" ");
}

async function resolveCampProgramWelcome(
  supabase: SupabaseClient,
  a: AutomationRow,
  win: WelcomeWindow,
  today: string,
  windowEnd: string,
  lateFloorIso: string | null,
  eventRegistrationId: string | null,
  nextTermAvailable: boolean,
): Promise<AudienceEntry[]> {
  // FAIL SAFE on a database without 20261202a: probe the Stay All Day column
  // once, and if it isn't there, read without it. A missing column must cost
  // only the Stay All Day lines, never every camp welcome in the run.
  const { error: sadProbeErr } = await supabase.from("registrations").select("program_pair_id").limit(1);
  if (sadProbeErr) console.error("[camp welcome] Stay All Day columns unreadable, sending without them:", sadProbeErr.message);
  const sadCols = sadProbeErr ? "" : `,
      program_pair_id,
      program_pair:program_pairs ( am_program_id, pm_program_id, am:programs!program_pairs_am_program_id_fkey ( curriculum, start_time ), pm:programs!program_pairs_pm_program_id_fkey ( curriculum, end_time ), registrations ( student_id, program_id, status, payment_status, ach_payment_state, cancelled_at ) )`;
  const campProgramSelect = `
      id, parent_id, registered_at,
      students!inner ( id, first_name ),
      parents!inner ( id, first_name, email ),
      programs!inner ( id, curriculum, runs_own_registration, day_of_week, class_days, first_session_date, end_date, start_time, end_time, program_location_id, curriculum_id, room, program_locations ( name, parent_arrival_instructions, parent_dismissal_instructions, room_number ), curricula ( final_showcase, mid_term_skills, final_recap_skills ) )${sadCols}
    `;
  const base = () => supabase
    .from("registrations")
    .select(campProgramSelect)
    .eq("organization_id", a.organization_id)
    .eq("status", "confirmed")
    .not("program_id", "is", null)
    // A cheap PRE-NARROW to a superset of camps, never the decider: '{}' passes
    // this filter but is a CLASS, and isCampProgram in the mailable filter below
    // is what actually decides. Keeping it means the common case does not drag
    // every class registration in the window across the wire.
    .not("programs.class_days", "is", null);

  let onTimeQ = base()
    .gte("programs.first_session_date", today)
    .lte("programs.first_session_date", windowEnd);
  // Mid-camp join, matching the afterschool late window: already started, and a
  // registration newer than the day this automation was switched on.
  let lateQ = lateFloorIso === null ? null : base()
    .lt("programs.first_session_date", today)
    .gte("registered_at", lateFloorIso);
  if (eventRegistrationId) {
    onTimeQ = onTimeQ.eq("id", eventRegistrationId);
    if (lateQ) lateQ = lateQ.eq("id", eventRegistrationId);
  }
  const [onTimeRes, lateRes] = await Promise.all([
    onTimeQ,
    lateQ ?? Promise.resolve({ data: [], error: null }),
  ]);
  if (onTimeRes.error) throw onTimeRes.error;
  if (lateRes.error) throw lateRes.error;
  const mergedById = new Map<string, any>();
  // `any`: the select string is assembled at run time (the Stay All Day
  // columns are optional), so the client can't type the rows from it.
  // deno-lint-ignore no-explicit-any
  for (const r of [...(onTimeRes.data ?? []), ...(lateRes.data ?? [])] as any[]) mergedById.set(r.id, r);

  // Narrowed BEFORE the per-program RPC, same order as the afterschool branch,
  // so a partner-run camp costs neither an email nor a derive call.
  const mailable = campRegistrationsOnly(Array.from(mergedById.values()))
    .filter((r: any) => r.parents?.email && r.students?.id && !isPartnerRun(r.programs));
  if (mailable.length === 0) return [];

  // derive_program_session_dates is camp-aware: it walks class_days between
  // first_session_date and end_date, ignores the district calendar (school being
  // closed is WHY the camp runs) and still honors site closures. So a Mon-Wed
  // camp resolves to its three real dates, which is what {{session_dates_block}}
  // renders as "3 sessions: Feb 15, Feb 16, Feb 17".
  const sessionsByProgram = new Map<string, string[]>();
  for (const pid of Array.from(new Set(mailable.map((r: any) => r.programs?.id).filter(Boolean)))) {
    try {
      const { data: sessions } = await supabase.rpc("derive_program_session_dates", { p_program_id: pid });
      sessionsByProgram.set(pid as string, (sessions as string[] | null) ?? []);
    } catch {
      sessionsByProgram.set(pid as string, []);
    }
  }

  return mailable
    .map((r: any) => {
      const sessions = sessionsByProgram.get(r.programs.id) ?? [];
      return {
        r,
        sessions,
        verdict: welcomeVerdict(
          {
            startsOn: r.programs.first_session_date,
            sessionDates: sessions,
            // end_date is REQUIRED for a camp (CHECK programs_class_days_need_end_date),
            // so unlike a class this always has an honest last day even when the
            // session walk comes back empty.
            endsOn: r.programs.end_date,
            registeredAt: r.registered_at,
          },
          win,
        ),
      };
    })
    .filter(({ verdict }) => verdict.eligible)
    .map(({ r, sessions, verdict }) => ({
      // Same shape as the afterschool key. No collision: idempotency is UNIQUE
      // (automation_id, context_key), and this is a different automation.
      context_key: `program:${r.programs.id}:parent:${r.parents.id}:student:${r.students.id}`,
      parent_id: r.parents.id,
      parent_email: r.parents.email,
      parent_first_name: r.parents.first_name,
      child_first_name: r.students?.first_name ?? null,
      children: [r.students],
      program_name: r.programs.curriculum ?? "your camp",
      program_start_date: formatDate(verdict.firstDay ?? r.programs.first_session_date),
      // A camp has a real last day and the copy uses it; a class does not.
      program_end_date: r.programs.end_date ? formatDate(r.programs.end_date) : "",
      // programs.start_time/end_time are already human text ("9:00 AM").
      program_time: timeClause(r.programs.start_time, r.programs.end_time, true),
      // THE TRAP: a camp's day_of_week holds its FIRST day, not a recurring
      // weekday. Rendering it would tell a Mon-Wed camp family "on Mondays".
      program_day: "",
      is_camp: true,
      location_name: venueLabel(r.programs.program_locations?.name, r.programs.room, r.programs.program_locations?.room_number) ?? "",
      abandoned_resume_url: "",
      age_turning: "",
      final_showcase_raw: r.programs.curricula?.final_showcase ?? "",
      mid_term_skills_raw: (r.programs.curricula?.mid_term_skills as string[] | null) ?? [],
      final_recap_skills_raw: (r.programs.curricula?.final_recap_skills as string[] | null) ?? [],
      // Stay All Day (20261202a): the morning camp's email says lunch + pick up
      // from the afternoon camp; the afternoon camp's says no separate drop-off.
      // Ahead of the site's own instructions, which still follow.
      arrival_instructions_raw: joinNotes(stayAllDayNotes(r).arrival, r.programs.program_locations?.parent_arrival_instructions ?? ""),
      dismissal_instructions_raw: joinNotes(stayAllDayNotes(r).dismissal, r.programs.program_locations?.parent_dismissal_instructions ?? ""),
      // Only the days this family still gets — a mid-camp joiner is never shown
      // a date that has passed.
      session_dates_raw: sessionsOnOrAfter(sessions, today),
      register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
      next_term_available: nextTermAvailable,
    }));
}

// ─── Check-in (afterschool only, fires N days after first session) ──────────
async function resolveCheckInAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  const days = pickNumber(a.timing_override?.days_after, a.template.default_timing?.days_after, 14);
  // 3-day grace window so a slightly-delayed cron still catches recent starts.
  // Idempotency UNIQUE constraint handles dedup across days.
  const earliest = new Date(Date.now() - (days + 3) * 86400000).toISOString().slice(0, 10);
  const latest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const nextTermAvailable = await hasFutureProgramsForOrg(supabase, a.organization_id);

  const { data, error } = await supabase
    .from("registrations")
    .select(`
      id, parent_id,
      students!inner ( id, first_name ),
      parents!inner ( id, first_name, email ),
      programs!inner ( id, curriculum, runs_own_registration, class_days, first_session_date, start_time, end_time, program_location_id, curriculum_id, program_locations ( name, parent_arrival_instructions, parent_dismissal_instructions ), curricula ( final_showcase, mid_term_skills, final_recap_skills ) )
    `)
    .eq("organization_id", a.organization_id)
    .eq("status", "confirmed")
    .not("program_id", "is", null)
    .gte("programs.first_session_date", earliest)
    .lte("programs.first_session_date", latest);
  if (error) throw error;

  // CLASSES ONLY — Jessica's call, 2026-09-29. This fires N days (default 14)
  // AFTER the first session, which is worth asking a family six weeks into a
  // term and meaningless to a camp family: a 3-day camp ended 11 days before
  // this would land. Camps inherited it silently when a camp became a program;
  // nobody chose it. class_days is selected above so the rule has a value to read.
  return classRegistrationsOnly(data)
    .filter((r: any) => r.parents?.email && r.students?.id && !isPartnerRun(r.programs))
    .map((r: any) => ({
      context_key: `program:${r.programs.id}:parent:${r.parents.id}:student:${r.students.id}:check_in`,
      parent_id: r.parents.id,
      parent_email: r.parents.email,
      parent_first_name: r.parents.first_name,
      child_first_name: r.students?.first_name ?? null,
      children: [r.students],
      program_name: r.programs.curriculum ?? "your program",
      program_start_date: formatDate(r.programs.first_session_date),
      program_end_date: "",
      // programs.start_time/end_time are already human text ("3:25 PM").
      program_time: timeClause(r.programs.start_time, r.programs.end_time, true),
      // No room here on purpose. Jessica, 2026-09-09: only the WELCOME mail
      // needs it. A check-in is about how the term is going, not where to go.
      location_name: r.programs.program_locations?.name ?? "",
      abandoned_resume_url: "",
      age_turning: "",
      final_showcase_raw: r.programs.curricula?.final_showcase ?? "",
      mid_term_skills_raw: (r.programs.curricula?.mid_term_skills as string[] | null) ?? [],
      final_recap_skills_raw: (r.programs.curricula?.final_recap_skills as string[] | null) ?? [],
      arrival_instructions_raw: r.programs.program_locations?.parent_arrival_instructions ?? "",
      dismissal_instructions_raw: r.programs.program_locations?.parent_dismissal_instructions ?? "",
      session_dates_raw: [],
      register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
      next_term_available: nextTermAvailable,
    }));
}

// ─── New class photos (classes and camps-as-programs) ───────────────────────
// One email per family per class per UPLOAD day, the morning after, and only for
// days photos were actually shared. The day/grouping rules live in
// classPhotosAudience.ts (tested); this function only loads the rows.
//
// Audience = families with a CONFIRMED, uncancelled registration in the class.
// Deliberately the narrower of two rules: the Photos tab's RLS
// (private.parent_enrolled_in_program) also admits paid-but-not-confirmed, but
// the portal only builds a family's classes from status = 'confirmed', so a
// paid-pending family would be emailed a link to a tab they cannot see.
// Every family this reaches can open what it links to.
const PAGE_SIZE = 1000;

async function resolveClassPhotosAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  // The provider's own switch for the whole feature. Off means the family has no
  // Photos tab to land on, so there is nothing to email about.
  // A SEPARATE read, deliberately not a column added to the automations load
  // above: that select feeds EVERY automation, and on an environment without
  // class_photos_enabled (prod before 20261009b) it would 42703 and stop all of
  // them. Here, a missing column fails only this one.
  const { data: org, error: orgErr } = await supabase
    .from("organizations").select("class_photos_enabled").eq("id", a.organization_id).maybeSingle();
  if (orgErr) throw orgErr;
  if (!org?.class_photos_enabled) return [];

  const today = orgToday(a.org.timezone, new Date());
  // A UTC window one day wider than the look-back; the exact org-local day
  // filter happens in photoDaysToNotify.
  const since = new Date(Date.now() - (PHOTO_LOOKBACK_DAYS + 2) * 86400000).toISOString();
  // PAGED. PostgREST caps a response (1000 rows by default) WITHOUT an error, so
  // an unpaged read of a busy week would silently drop class-days and the
  // families in them would simply never hear. Ordered so the pages are stable.
  const photos: { program_id: string; created_at: string }[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("class_photos")
      .select("id, program_id, created_at")
      .eq("organization_id", a.organization_id)
      .gte("created_at", since)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    photos.push(...((data ?? []) as { program_id: string; created_at: string }[]));
    if (!data || data.length < PAGE_SIZE) break;
  }

  // Days before the email was switched on (for this provider, most recently) are
  // never emailed about. enabled_at is stamped by the Comms toggle and by
  // ensure_default_on_automation.
  const enabledDay = a.enabled_at ? orgToday(a.org.timezone, new Date(a.enabled_at)) : null;
  const days = photoDaysToNotify(photos, a.org.timezone, today, PHOTO_LOOKBACK_DAYS, enabledDay);
  if (days.length === 0) return [];

  // Chunked: a long .in() list overflows the request line and dies before
  // PostgREST, and a discarded error there reads as "nobody enrolled". And paged
  // within each chunk, for the same silent row cap as above.
  const programIds = [...new Set(days.map((d) => d.programId))];
  const regs: EnrolledReg[] = [];
  for (let i = 0; i < programIds.length; i += 50) {
    const rows: any[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from("registrations")
        .select(`
          id, program_id, parent_id, status, cancelled_at,
          students!inner ( id, first_name ),
          parents!inner ( id, first_name, email ),
          programs!inner ( id, curriculum, runs_own_registration )
        `)
        .eq("organization_id", a.organization_id)
        .in("program_id", programIds.slice(i, i + 50))
        .is("cancelled_at", null)
        .eq("status", "confirmed")
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      rows.push(...(data ?? []));
      if (!data || data.length < PAGE_SIZE) break;
    }
    for (const r of rows) {
      // A partner-run class: the school talks to its own families.
      if (isPartnerRun(r.programs)) continue;
      regs.push({
        program_id: r.program_id,
        student_id: r.students?.id,
        parent_id: r.parents.id,
        parent_email: r.parents.email ?? null,
        parent_first_name: r.parents.first_name ?? null,
        child_first_name: r.students?.first_name ?? null,
        program_name: r.programs?.curriculum ?? null,
      });
    }
  }

  const photosUrl = `${PUBLIC_SITE_URL}/${a.org.slug}/dashboard?tab=photos`;
  return classPhotoRecipients(days, regs).map((rec) => ({
    context_key: rec.context_key,
    parent_id: rec.parent_id,
    parent_email: rec.parent_email,
    parent_first_name: rec.parent_first_name,
    child_first_name: formatChildNameList(rec.child_first_names) || null,
    children: rec.children,
    program_name: rec.program_name,
    program_start_date: "",
    program_end_date: "",
    location_name: "",
    abandoned_resume_url: "",
    age_turning: "",
    final_showcase_raw: "",
    mid_term_skills_raw: [],
    final_recap_skills_raw: [],
    arrival_instructions_raw: "",
    dismissal_instructions_raw: "",
    session_dates_raw: [],
    register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
    next_term_available: false,
    photos_url: photosUrl,
    photo_count: String(rec.photo_count),
  }));
}

// ─── Payment coming up (installment_reminder) ───────────────────────────────
// Families with a payment-plan charge landing in the next REMINDER_DAYS_AHEAD days.
// READ-ONLY on installments: process-installments stays the only thing that
// charges a card. Who is reminded and about which date lives in
// installmentReminderAudience.ts (tested); this function only loads the rows.
//
// THE CALENDAR IS THE CHARGER'S: UTC dates, the same `today` process-installments
// compares due_date against, so "charged on Friday" names the day it is charged.
//
// FAIL DIRECTION: a failed read throws, so the run records the failure and sends
// nothing today (LESS email, never more); tomorrow's run covers the same window.
// A discarded error here would read as "no charge is coming" and families would
// silently never be warned, which is the thing this email exists to prevent.
async function resolveInstallmentReminderAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  const today = new Date().toISOString().slice(0, 10);
  const horizon = addDaysUtc(today, REMINDER_DAYS_AHEAD);

  // PAGED, for the same silent 1000-row cap as the class photos read: a dropped
  // page would drop whole families without an error. Rows already due are loaded
  // too (no lower bound): they are what tells a group it is being charged today.
  const rows: ReminderRow[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("installments")
      .select(`
        id, organization_id, stripe_customer_id, stripe_payment_method_id,
        installment_number, due_date, status, registration_id,
        registrations!inner (
          status, parent_id, stripe_checkout_session_id,
          students ( first_name ),
          programs ( curriculum, status ),
          parents ( id, first_name, email )
        )
      `)
      .eq("organization_id", a.organization_id)
      .eq("status", "pending")
      .lte("due_date", horizon)
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    for (const r of (data ?? []) as any[]) {
      rows.push({
        id: r.id,
        organization_id: r.organization_id,
        stripe_customer_id: r.stripe_customer_id ?? null,
        stripe_payment_method_id: r.stripe_payment_method_id ?? null,
        installment_number: r.installment_number,
        due_date: r.due_date,
        status: r.status,
        registration_id: r.registration_id,
        stripe_checkout_session_id: r.registrations?.stripe_checkout_session_id ?? null,
        registration_status: r.registrations?.status ?? null,
        program_status: r.registrations?.programs?.status ?? null,
        parent_id: r.registrations?.parents?.id ?? r.registrations?.parent_id ?? null,
        parent_email: r.registrations?.parents?.email ?? null,
        parent_first_name: r.registrations?.parents?.first_name ?? null,
        child_first_name: r.registrations?.students?.first_name ?? null,
        program_name: r.registrations?.programs?.curriculum ?? null,
      });
    }
    if (!data || data.length < PAGE_SIZE) break;
  }

  return installmentReminderRecipients(rows, today).map((rec) => ({
    context_key: rec.context_key,
    parent_id: rec.parent_id,
    parent_email: rec.parent_email,
    parent_first_name: rec.parent_first_name,
    child_first_name: rec.child_first_name,
    program_name: rec.program_name,
    program_start_date: "",
    program_end_date: "",
    location_name: "",
    abandoned_resume_url: "",
    age_turning: "",
    final_showcase_raw: "",
    mid_term_skills_raw: [],
    final_recap_skills_raw: [],
    arrival_instructions_raw: "",
    dismissal_instructions_raw: "",
    session_dates_raw: [],
    register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
    next_term_available: false,
    charge_date: formatRetryDate(rec.charge_date),
    installment_label: installmentLabel(rec.installment_number),
  }));
}

// ─── Camps you asked about (interest_camps_open) ────────────────────────────
// Contact-based like welcome_contact: the audience is marketing_recipients
// tagged 'website-notify' (website-lead-intake), because these families asked
// to hear from us and have usually bought nothing. Each family gets ONE email
// per run listing every open, upcoming camp that matches an interest they
// ticked, minus camps they were already told about (notify_program_announcements),
// camps they are already registered for, and camps that are full (told about
// later if a seat frees up). The matching rule is
// notifyCampsAudience.ts.
//
// NOT forward-only, on purpose, and unlike welcome_contact/review_request: a
// family who signs up today for spring break wants to hear about the spring
// break camps published LAST week. The bound on that is the interest itself
// (only camps they asked about), the open + upcoming filter, and one email per
// family per set of camps.
//
// PROMOTIONAL: filters marketing_suppressions (fail-closed) and carries the
// unsubscribe link. Partner-run camps are never offered (isPartnerRun): the
// partner owns that registration. Every read FAILS CLOSED (throws, nothing sent),
// because each one that came back empty would widen what we send: no
// announcements = repeat every camp, no registrations = offer a family the camp
// they already booked, no suppressions = mail someone who unsubscribed.
async function resolveNotifyCampsAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  const orgId = a.organization_id;
  const today = orgToday(a.org.timezone, new Date());
  const months = seasonMonthsFrom(a.timing_override);

  // deno-lint-ignore no-explicit-any
  async function paged(build: () => any): Promise<any[]> {
    // deno-lint-ignore no-explicit-any
    const rows: any[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await build().order("id", { ascending: true }).range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      rows.push(...(data ?? []));
      if (!data || data.length < PAGE_SIZE) break;
    }
    return rows;
  }

  // 1. Open camps that have not started yet. Status 'open' is what the public
  // catalog shows (a draft is invisible there); a camp's link works the moment
  // it is open, whatever term is on sale (ShareProgram.jsx). class_days NOT NULL
  // is only a pre-narrow - campKind (isCampProgram) decides, because '{}' is a class.
  const progRows = await paged(() => supabase
    .from("programs")
    .select("id, curriculum, short_description, class_days, day_of_week, first_session_date, end_date, start_time, end_time, runs_own_registration, age_format, age_min, age_max, grade_min, grade_max, price_cents, early_bird_price_cents, early_bird_deadline, price_schedule_step, program_locations ( name )")
    .eq("organization_id", orgId)
    .eq("status", "open")
    .not("class_days", "is", null)
    .gt("first_session_date", today));
  const camps: ClassifiedCamp[] = [];
  // deno-lint-ignore no-explicit-any
  const campById = new Map<string, any>();
  for (const p of progRows) {
    if (isPartnerRun(p)) continue;
    const kind = campKind(p, months);
    if (!kind) continue;
    camps.push({ id: p.id, kind, startsOn: p.first_session_date });
    campById.set(p.id, p);
  }
  if (camps.length === 0) return [];

  // A FULL camp is not "open now", and "sign up soon" would land the family on a
  // waitlist. program_seat_counts is the canonical seat rule (the one checkout
  // enforces; service_role only). FAILS CLOSED: an unread count would announce
  // full camps, so it throws and nothing is sent this run. A full camp is NOT
  // recorded as told, so if a seat frees up it is announced on a later run.
  const fullIds = new Set<string>();
  {
    const ids = camps.map((c) => c.id);
    for (let i = 0; i < ids.length; i += 50) {
      const { data: seats, error: seatErr } = await supabase.rpc("program_seat_counts", { p_program_ids: ids.slice(i, i + 50) });
      if (seatErr) throw seatErr;
      for (const s of (seats ?? []) as Array<{ program_id: string; is_full: boolean | null }>) {
        if (s.is_full === true) fullIds.add(s.program_id);
      }
    }
  }
  for (let i = camps.length - 1; i >= 0; i--) {
    if (fullIds.has(camps[i].id)) camps.splice(i, 1);
  }
  if (camps.length === 0) return [];

  // 2. Website "Get Notified" signups with at least one camp interest.
  const contacts = (await paged(() => supabase
    .from("marketing_recipients")
    .select("id, email, parent_name, tags")
    .eq("organization_id", orgId)
    .contains("tags", [WEBSITE_NOTIFY_TAG])))
    .filter((r) => r.email && isNotifySignup(r.tags) && wantsFromTags(r.tags).length > 0);
  if (contacts.length === 0) return [];

  // 3. Suppressions, what each family was already told, what they booked.
  const suppressed = new Set(
    (await paged(() => supabase.from("marketing_suppressions").select("id, email").eq("organization_id", orgId)))
      .map((s) => String(s.email ?? "").trim().toLowerCase()),
  );
  const told = new Map<string, Set<string>>();
  const lastSent = new Map<string, string>(); // newest announced_at per address (weekly cap)
  for (const r of await paged(() => supabase
    .from("notify_program_announcements")
    .select("id, email, program_id, announced_at")
    .eq("organization_id", orgId))) {
    const k = String(r.email);
    if (!told.has(k)) told.set(k, new Set());
    told.get(k)!.add(r.program_id);
    const prev = lastSent.get(k);
    const newer = laterIso(prev, r.announced_at);
    if (newer) lastSent.set(k, newer);
  }
  // The SEND LEDGER is the second source for "last emailed": the announcements
  // stamp above is written after the send and is allowed to fail, and a cap that
  // trusted it alone would let a failed stamp turn into a second email inside the
  // week. Only this automation's sent rows count.
  for (const r of await paged(() => supabase
    .from("automation_run_recipients")
    .select("id, email, sent_at")
    .eq("organization_id", orgId)
    .eq("automation_id", a.id)
    .eq("status", "sent"))) {
    const k = String(r.email ?? "").trim().toLowerCase();
    if (!k) continue;
    const newer = laterIso(lastSent.get(k), r.sent_at);
    if (newer) lastSent.set(k, newer);
  }
  const minDays = minDaysBetweenFrom(a.timing_override);
  const now = new Date();
  const booked = new Map<string, Set<string>>();
  const campIds = camps.map((c) => c.id);
  // Chunked at 50 like every other id-list read in this file: a long .in()
  // overflows the request line and dies before PostgREST.
  for (let i = 0; i < campIds.length; i += 50) {
    const chunk = campIds.slice(i, i + 50);
    for (const r of await paged(() => supabase
      .from("registrations")
      .select("id, program_id, parents!inner ( email )")
      .eq("organization_id", orgId)
      .eq("status", "confirmed")
      .in("program_id", chunk))) {
      const email = String(r.parents?.email ?? "").trim().toLowerCase();
      if (!email) continue;
      if (!booked.has(email)) booked.set(email, new Set());
      booked.get(email)!.add(r.program_id);
    }
  }

  // 4. One entry per family (one address, however many contact rows it has).
  const catalogBase = `${PUBLIC_SITE_URL}/${a.org.slug}`;
  const byEmail = new Map<string, { names: (string | null)[]; tags: string[] }>();
  for (const c of contacts) {
    const email = String(c.email).trim().toLowerCase();
    if (suppressed.has(email)) continue;
    const prev = byEmail.get(email) ?? { names: [], tags: [] };
    prev.names.push(firstNameFromFull(c.parent_name));
    prev.tags.push(...(c.tags as string[]));
    byEmail.set(email, prev);
  }

  const entries: AudienceEntry[] = [];
  for (const [email, fam] of byEmail) {
    const picked = pickCamps({
      wants: wantsFromTags(fam.tags),
      camps,
      alreadyTold: told.get(email) ?? new Set(),
      alreadyBooked: booked.get(email) ?? new Set(),
    });
    if (picked.length === 0) continue;
    // At most one email per family per week (familyDue). Camps published in
    // between are not lost: they are not recorded as told, so they ride in the
    // next email - UNLESS one starts before that next email would go, in which
    // case waiting would mean never announcing it (startsBeforeNextSlot).
    const last = lastSent.get(email);
    if (!familyDue(last, now, minDays) && !startsBeforeNextSlot(picked, last, minDays, a.org.timezone)) continue;
    const ids = picked.map((c) => c.id);
    entries.push({
      context_key: await notifyContextKey(email, ids),
      parent_id: null,
      parent_email: email,
      parent_first_name: fam.names.find((n) => n) ?? null,
      child_first_name: null,
      program_name: "",
      program_start_date: "",
      program_end_date: "",
      location_name: "",
      abandoned_resume_url: "",
      age_turning: "",
      final_showcase_raw: "",
      mid_term_skills_raw: [],
      final_recap_skills_raw: [],
      arrival_instructions_raw: "",
      dismissal_instructions_raw: "",
      session_dates_raw: [],
      register_url: catalogBase,
      next_term_available: false,
      camp_kinds: campKindsPhrase(picked.map((c) => c.kind as CampKind)),
      camp_list: picked.map((c) => notifyCampLine(campById.get(c.id), catalogBase, now, a.org.timezone)),
      notify_program_ids: ids,
    });
  }
  return entries;
}

// deno-lint-ignore no-explicit-any
function notifyCampLine(p: any, catalogBase: string, now: Date, timeZone: string | null): NotifyCampLine {
  // Early bird is advertised ONLY when it is the price checkout would charge right
  // now - the same function the charge uses (create-registration priceCart ->
  // promoPricing basePriceForProgram: eb set, below standard, deadline
  // not passed in the business's timezone). No amounts in the email: the charge
  // also carries a fee share, so a number here could disagree with checkout.
  const standard = Number(p?.price_cents ?? 0);
  const earlyBirdLive = p?.early_bird_price_cents != null && p?.early_bird_deadline
    && basePriceForProgram({ ...p, sessions_left: null, sessions_total: null }, now, timeZone || "UTC") < standard;
  return {
    name: String(p?.curriculum ?? "").trim() || "Camp",
    description: String(p?.short_description ?? "").trim(),
    ages: audienceLabelDeno(p),
    location: String(p?.program_locations?.name ?? "").trim(),
    when: programScheduleLabel(p),
    time: timeClause(p?.start_time, p?.end_time, true),
    // A camp past its price schedule's FIRST step (20261201a) is not on an
    // early bird: $265 from Feb 22 is the price until it goes up. Same sentence
    // as the catalog card (src/lib/pricing.js price_note); this email's dates
    // carry the weekday ("Friday, April 16"), as every date in it does.
    early_bird: !earlyBirdLive ? ""
      : Number(p?.price_schedule_step) >= 2
        ? `Prices go up ${formatDate(dayAfterIso(String(p.early_bird_deadline).slice(0, 10)))}`
        : `Early bird pricing ends ${formatDate(String(p.early_bird_deadline).slice(0, 10))}`,
    // The catalog deep link: the same URL ShareProgram.jsx hands out for a camp.
    url: `${catalogBase}?program=${encodeURIComponent(p.id)}`,
  };
}

// ─── Final class photo (instructor reminder, classes only) ──────────────────
// Reminds whoever teaches a class's LAST session to take a class photo and share
// it in enrops: once 2-7 days before (see finalPhotoReminder.ts for the window)
// and again the morning of. Recipient = each confirmed assignment's instructor,
// or the settled substitute covering that assignment on that day (a confirmed
// sub can upload photos for the day they cover, 20261009b).
// Skipped: provider has class photos off (nowhere to upload), partner-run classes
// (photos are hidden from instructors there), camps (a "week before" a 5-day camp
// is before it starts), and classes with no confirmed family (no one to share with).
async function resolveFinalClassPhotoAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  // Separate read for the same reason as resolveClassPhotosAudience.
  const { data: org, error: orgErr } = await supabase
    .from("organizations").select("class_photos_enabled, instructor_pay_model, platform_plan")
    .eq("id", a.organization_id).maybeSingle();
  if (orgErr) throw orgErr;
  if (!org?.class_photos_enabled) return [];
  // This template is default-on and lives under the Instructors audience on the
  // Comms screen. commsAudiencesFor (src/lib/entitlements.js) shows that audience
  // exactly when the org's Comms level is full, so an org below it could not see
  // or switch off the send. Never send what the sender cannot find.
  if (commsLevelFor(org) !== "full") return [];

  const today = orgToday(a.org.timezone, new Date());
  const horizon = addDays(today, 7);
  const { data: programs, error: pErr } = await supabase
    .from("programs")
    .select("id, curriculum, runs_own_registration, class_days, first_session_date, end_date, program_locations ( name )")
    .eq("organization_id", a.organization_id)
    .eq("status", "open");
  if (pErr) throw pErr;

  // Due classes: their derived last session (honors closures) puts a send today.
  const due = new Map<string, { lastDay: string; fire: "week_before" | "day_of"; name: string; location: string }>();
  for (const p of classProgramsOnly((programs ?? []) as any[])) {
    if (isPartnerRun(p)) continue;
    // Cheap bounds before the per-program RPC: already over, or not ending within a week.
    if (p.end_date && p.end_date < today) continue;
    if (p.first_session_date && p.first_session_date > horizon) continue;
    const { data: sessions, error: dErr } = await supabase
      .rpc("derive_program_session_dates", { p_program_id: p.id });
    if (dErr) {
      console.error(`[lifecycle-automations-cron] derive_program_session_dates failed for program ${p.id}:`, dErr);
      continue;
    }
    const list = (sessions ?? []) as string[];
    const lastDay = list.length > 0 ? list[list.length - 1] : null;
    const fire = finalPhotoFire(lastDay, today);
    if (!fire || !lastDay) continue;
    due.set(p.id, {
      lastDay,
      fire,
      name: p.curriculum ?? "your class",
      location: p.program_locations?.name ?? "",
    });
  }
  if (due.size === 0) return [];
  const dueIds = [...due.keys()];

  // Every id-list read below is CHUNKED (a long .in() overflows the request line
  // and dies before PostgREST) and PAGED (PostgREST silently caps a response at
  // 1000 rows). The week-before window keeps a whole end-of-term week "due" at
  // once, so both limits are reachable here.
  const readInChunks = async (
    ids: string[],
    build: (chunk: string[]) => any,
  ): Promise<any[]> => {
    const out: any[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await build(chunk).order("id", { ascending: true }).range(from, from + PAGE_SIZE - 1);
        if (error) throw error;
        out.push(...(data ?? []));
        if (!data || data.length < PAGE_SIZE) break;
      }
    }
    return out;
  };

  // Only classes with at least one confirmed, uncancelled family.
  const regs = await readInChunks(dueIds, (chunk) => supabase
    .from("registrations")
    .select("id, program_id")
    .eq("organization_id", a.organization_id)
    .eq("status", "confirmed")
    .is("cancelled_at", null)
    .in("program_id", chunk));
  const withFamilies = new Set(regs.map((r) => r.program_id));

  const assigns = await readInChunks(dueIds, (chunk) => supabase
    .from("program_assignments")
    .select("id, program_id, instructor_id")
    .eq("organization_id", a.organization_id)
    .eq("status", "confirmed")
    .in("program_id", chunk));
  const assignRows = assigns.filter((r) => withFamilies.has(r.program_id));
  if (assignRows.length === 0) return [];

  const subRows = await readInChunks(assignRows.map((r) => r.id), (chunk) => supabase
    .from("assignment_substitutions")
    .select("id, parent_assignment_id, sub_instructor_id, date")
    .eq("organization_id", a.organization_id)
    .eq("parent_assignment_type", "program")
    .in("status", ["confirmed", "taught"])
    .in("parent_assignment_id", chunk));

  const teachersByProgram = new Map<string, string[]>();
  for (const pid of new Set(assignRows.map((r) => r.program_id as string))) {
    const lastDay = due.get(pid)!.lastDay;
    const leads: LeadAssignment[] = assignRows
      .filter((r) => r.program_id === pid)
      .map((r) => ({ assignmentId: r.id, instructorId: r.instructor_id }));
    const leadIds = new Set(leads.map((l) => l.assignmentId));
    const subs: SettledSub[] = ((subRows ?? []) as any[])
      .filter((s) => leadIds.has(s.parent_assignment_id) && s.date === lastDay)
      .map((s) => ({ assignmentId: s.parent_assignment_id, subInstructorId: s.sub_instructor_id }));
    teachersByProgram.set(pid, teachersOnDay(leads, subs));
  }

  const instructorIds = [...new Set([...teachersByProgram.values()].flat())];
  const instructors = await readInChunks(instructorIds, (chunk) => supabase
    .from("instructors")
    .select("id, first_name, preferred_name, email")
    .eq("organization_id", a.organization_id)
    .eq("is_active", true)
    .in("id", chunk));
  const instructorById = new Map(instructors.map((i) => [i.id, i]));

  const portalUrl = `${PUBLIC_SITE_URL}/${a.org.slug}/instructor`;
  const entries: AudienceEntry[] = [];
  for (const [pid, teacherIds] of teachersByProgram) {
    const d = due.get(pid)!;
    for (const iid of teacherIds) {
      const ins = instructorById.get(iid);
      if (!ins?.email) continue;
      entries.push({
        // Keyed on the last day too: if a closure moves the last class, the
        // reminder follows the new date rather than counting as already sent.
        context_key: `final_photo:program:${pid}:last:${d.lastDay}:${d.fire}:instructor:${iid}`,
        parent_id: null,
        parent_email: ins.email,
        parent_first_name: ins.preferred_name?.trim() || ins.first_name,
        child_first_name: null,
        program_name: d.name,
        program_start_date: "",
        program_end_date: formatDate(d.lastDay),
        location_name: d.location,
        abandoned_resume_url: "",
        age_turning: "",
        final_showcase_raw: "",
        mid_term_skills_raw: [],
        final_recap_skills_raw: [],
        arrival_instructions_raw: "",
        dismissal_instructions_raw: "",
        session_dates_raw: [],
        register_url: "",
        next_term_available: false,
        recipient_role: "instructor",
        last_class_date: d.fire === "day_of" ? "today" : formatDate(d.lastDay),
        instructor_portal_url: portalUrl,
      });
    }
  }
  return entries;
}

// ─── Mid recap (camps + afterschool) ────────────────────────────────────────
// For camps: midpoint = (starts_on + ends_on) / 2.
// For afterschool: calls derive_program_session_dates(program_id) and picks
//   the middle index — honors district + location closures per the
//   feedback-session-date-function memory rule.
async function resolveMidRecapAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  const todayStr = new Date().toISOString().slice(0, 10);
  return resolveRecapAudience(supabase, a, todayStr, "mid_recap", (sessions) => {
    if (!sessions || sessions.length === 0) return null;
    return sessions[Math.floor(sessions.length / 2)] ?? null;
  }, (startsOn, endsOn) => {
    const startMs = new Date(startsOn + "T00:00:00").getTime();
    const endMs = new Date(endsOn + "T00:00:00").getTime();
    return new Date(startMs + (endMs - startMs) / 2).toISOString().slice(0, 10);
  });
}

// ─── Final recap (camps + afterschool) ──────────────────────────────────────
// For camps: last day = ends_on.
// For afterschool: last element of derive_program_session_dates.
async function resolveFinalRecapAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  const todayStr = new Date().toISOString().slice(0, 10);
  return resolveRecapAudience(supabase, a, todayStr, "final_recap",
    (sessions) => (sessions && sessions.length > 0 ? sessions[sessions.length - 1] : null),
    (_startsOn, endsOn) => endsOn,
  );
}

// Shared resolver for mid_recap + final_recap. Different from Welcome because
// the date we care about is COMPUTED from the program/camp, not stored on
// programs.first_session_date directly.
async function resolveRecapAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
  todayStr: string,
  contextSuffix: string,
  pickProgramDate: (sessions: string[] | null) => string | null,
  pickCampDate: (startsOn: string, endsOn: string) => string,
): Promise<AudienceEntry[]> {
  const entries: AudienceEntry[] = [];
  const includeCamps = a.template.applies_to_program_type === "camps" || a.template.applies_to_program_type === "both";
  const includeAfterschool = a.template.applies_to_program_type === "afterschool" || a.template.applies_to_program_type === "both";
  const nextTermAvailable = await hasFutureProgramsForOrg(supabase, a.organization_id);

  // 1. Camps — recap dates are computed at the CAMP-RUN level, not per weekly
  // session. A multi-week camp is stored as N weekly camp_sessions sharing
  // (cycle_id, location_name, curriculum_name); a family enrolls in a span of
  // those weeks. Both recaps fire ONCE for the whole run, on the child's actual
  // span — not once per week:
  //   - final_recap: run's last day  = max(ends_on) over the child's weeks
  //   - mid_recap:   run's midpoint   = halfway between first start & last end
  // A single-week camp is just a one-week run (window == that session), so its
  // dates and idempotency key are unchanged from the per-session behavior.
  if (includeCamps) {
    const { data: camps, error: cErr } = await supabase
      .from("camp_sessions")
      .select("id, cycle_id, starts_on, ends_on, start_time, end_time, curriculum_name, location_name, curriculum_id, curricula ( final_showcase, mid_term_skills, final_recap_skills )")
      .eq("organization_id", a.organization_id)
      .not("starts_on", "is", null)
      .not("ends_on", "is", null);
    if (cErr) throw cErr;

    if ((camps ?? []).length > 0) {
      const campById = new Map<string, any>((camps ?? []).map((c: any) => [c.id, c]));
      const { data: regs, error: rErr } = await supabase
        .from("registrations")
        .select(`
          id, parent_id, camp_session_id,
          students!inner ( id, first_name ),
          parents!inner ( id, first_name, email )
        `)
        .eq("organization_id", a.organization_id)
        .eq("status", "confirmed")
        .in("camp_session_id", (camps ?? []).map((c: any) => c.id));
      if (rErr) throw rErr;

      // Group each family's confirmed weeks into camp-runs, one entry per
      // (student, run). Two families in the same run can have different spans,
      // so the run window is computed per-student from their own weeks.
      const runKeyOf = (c: any) => `${c.cycle_id ?? ""}|${c.location_name ?? ""}|${c.curriculum_name ?? ""}`;
      const runs = new Map<string, { parent: any; student: any; sessions: any[] }>();
      for (const r of (regs ?? []) as any[]) {
        if (!r.parents?.email || !r.students?.id) continue;
        const camp = campById.get(r.camp_session_id);
        if (!camp) continue;
        const key = `${r.students.id}::${runKeyOf(camp)}`;
        let agg = runs.get(key);
        if (!agg) { agg = { parent: r.parents, student: r.students, sessions: [] }; runs.set(key, agg); }
        agg.sessions.push(camp);
      }

      for (const agg of runs.values()) {
        const sorted = agg.sessions.slice().sort((x, y) => (x.starts_on < y.starts_on ? -1 : x.starts_on > y.starts_on ? 1 : 0));
        const first = sorted[0];
        const runStart = sorted.reduce((m, s) => (s.starts_on < m ? s.starts_on : m), first.starts_on);
        const runEnd = sorted.reduce((m, s) => (s.ends_on > m ? s.ends_on : m), first.ends_on);
        if (pickCampDate(runStart, runEnd) !== todayStr) continue;
        // Idempotency anchor: final keys on the LAST week, mid on the FIRST.
        // Single-week runs are unaffected (first == last == the one session).
        // For a multi-week run it lets the true final still send even if an
        // earlier week already sent one under the old per-session logic, and
        // dedups a mid against a mid already sent for an earlier week.
        const anchor = contextSuffix === "final_recap" ? sorted[sorted.length - 1] : first;
        entries.push({
          context_key: `camp:${anchor.id}:parent:${agg.parent.id}:student:${agg.student.id}:${contextSuffix}`,
          parent_id: agg.parent.id,
          parent_email: agg.parent.email,
          parent_first_name: agg.parent.first_name,
          child_first_name: agg.student.first_name,
          children: [agg.student],
          program_name: first.curriculum_name ?? "your camp",
          program_start_date: formatDate(runStart),
          program_end_date: formatDate(runEnd),
          // Weekly sessions in a run share a daily time; the first week is the anchor.
          program_time: timeClause(first.start_time, first.end_time, false),
          location_name: first.location_name ?? "",
          abandoned_resume_url: "",
          age_turning: "",
          final_showcase_raw: first.curricula?.final_showcase ?? "",
          mid_term_skills_raw: (first.curricula?.mid_term_skills as string[] | null) ?? [],
          final_recap_skills_raw: (first.curricula?.final_recap_skills as string[] | null) ?? [],
          arrival_instructions_raw: first.program_locations?.parent_arrival_instructions ?? "",
          dismissal_instructions_raw: first.program_locations?.parent_dismissal_instructions ?? "",
          session_dates_raw: [],
          register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
          next_term_available: nextTermAvailable,
        });
      }
    }
  }

  // 2. Afterschool — derive_program_session_dates per program
  if (includeAfterschool) {
      const { data: programs, error: pErr } = await supabase
      .from("programs")
      .select("id, curriculum, runs_own_registration, first_session_date, start_time, end_time, program_location_id, curriculum_id, program_locations ( name, parent_arrival_instructions, parent_dismissal_instructions ), curricula ( final_showcase, mid_term_skills, final_recap_skills )")
      .eq("organization_id", a.organization_id);
    if (pErr) throw pErr;

    const matchingProgramIds: string[] = [];
    const programMeta = new Map<string, any>();
    for (const p of (programs ?? []) as any[]) {
      // Skipped BEFORE the per-program RPC, so a partner-run roster costs no
      // derive_program_session_dates call either.
      if (isPartnerRun(p)) continue;
      const { data: sessions, error: dErr } = await supabase
        .rpc("derive_program_session_dates", { p_program_id: p.id });
      if (dErr || !sessions) continue;
      const targetDate = pickProgramDate(sessions as string[]);
      if (targetDate !== todayStr) continue;
      matchingProgramIds.push(p.id);
      programMeta.set(p.id, {
        curriculum: p.curriculum,
        // Recap looks back at the term; no room needed (same call as check-in).
        location_name: p.program_locations?.name ?? "",
        program_time: timeClause(p.start_time, p.end_time, true),
        first_session_date: p.first_session_date,
        last_session_date: (sessions as string[])[sessions.length - 1] ?? null,
        final_showcase: p.curricula?.final_showcase ?? "",
        mid_term_skills: (p.curricula?.mid_term_skills as string[] | null) ?? [],
        final_recap_skills: (p.curricula?.final_recap_skills as string[] | null) ?? [],
        arrival_instructions: p.program_locations?.parent_arrival_instructions ?? "",
        dismissal_instructions: p.program_locations?.parent_dismissal_instructions ?? "",
        session_dates: (sessions as string[]) ?? [],
      });
    }

    if (matchingProgramIds.length > 0) {
      const { data: regs, error: rErr } = await supabase
        .from("registrations")
        .select(`
          id, parent_id, program_id,
          students!inner ( id, first_name ),
          parents!inner ( id, first_name, email )
        `)
        .eq("organization_id", a.organization_id)
        .eq("status", "confirmed")
        .in("program_id", matchingProgramIds);
      if (rErr) throw rErr;

      for (const r of (regs ?? []) as any[]) {
        if (!r.parents?.email || !r.students?.id) continue;
        const meta = programMeta.get(r.program_id);
        if (!meta) continue;
        entries.push({
          context_key: `program:${r.program_id}:parent:${r.parents.id}:student:${r.students.id}:${contextSuffix}`,
          parent_id: r.parents.id,
          parent_email: r.parents.email,
          parent_first_name: r.parents.first_name,
          child_first_name: r.students.first_name,
          children: [r.students],
          program_name: meta.curriculum ?? "your program",
          program_start_date: meta.first_session_date ? formatDate(meta.first_session_date) : "",
          program_end_date: meta.last_session_date ? formatDate(meta.last_session_date) : "",
          program_time: meta.program_time ?? "",
          location_name: meta.location_name,
          abandoned_resume_url: "",
          age_turning: "",
          final_showcase_raw: meta.final_showcase ?? "",
          mid_term_skills_raw: meta.mid_term_skills ?? [],
          final_recap_skills_raw: meta.final_recap_skills ?? [],
          arrival_instructions_raw: meta.arrival_instructions ?? "",
          dismissal_instructions_raw: meta.dismissal_instructions ?? "",
          session_dates_raw: meta.session_dates ?? [],
          register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
          next_term_available: nextTermAvailable,
        });
      }
    }
  }

  return entries;
}

// ─── Birthday (camps + afterschool, fires when student DOB matches today) ───
// ─── Instructor birthday (fires on an active instructor's birthday) ──────────
// The instructor-audience sibling of resolveBirthdayAudience. Reads
// instructors.date_of_birth (not students), and messages only ACTIVE instructors
// who have an email. Single-audience automation: the operator-editable body IS
// the instructor copy, so it sets NO per-entry subject_template/body_template
// (unlike no_school_day's two-audience split) — sendOne falls back to the
// override/default, which is what we want. {{first_name}} = the instructor's
// first name; no age is referenced. Org-scoped; no hardcoded tenant. Idempotent
// per instructor per year via the context_key.
async function resolveInstructorBirthdayAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  const now = new Date();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const year = now.getFullYear();

  // PostgREST can't easily filter on EXTRACT(month/day FROM date_of_birth), so
  // fetch active instructors with a birthdate in this org and match month/day in
  // TS (mirrors resolveBirthdayAudience). At tenant scale this is a small list.
  const { data: instructors, error } = await supabase
    .from("instructors")
    .select("id, first_name, preferred_name, email, date_of_birth")
    .eq("organization_id", a.organization_id)
    .eq("is_active", true)
    .not("date_of_birth", "is", null)
    .not("email", "is", null);
  if (error) throw error;

  return (instructors ?? [])
    .filter((i: any) => {
      if (!i.date_of_birth || !i.email) return false;
      const parts = String(i.date_of_birth).split("-").map(Number);
      return parts[1] === month && parts[2] === day;
    })
    .map((i: any) => ({
      // parent_* are the engine's GENERIC recipient fields (just named "parent").
      // parent_id stays null: automation_run_recipients.parent_id has no FK, and
      // an instructor id is not a parent id — writing one would be a lie.
      context_key: `instructor:${i.id}:year:${year}`,
      parent_id: null,
      parent_email: i.email,
      // Prefer the name the instructor goes by — a birthday note is the most
      // personal send there is, so "Bo" must not get "Happy birthday, Rebecca!"
      // (mirrors the roster/contacts display rule: preferred_name ?? first_name).
      parent_first_name: i.preferred_name?.trim() || i.first_name,
      child_first_name: null,
      program_name: "",
      program_start_date: "",
      program_end_date: "",
      location_name: "",
      abandoned_resume_url: "",
      age_turning: "",
      final_showcase_raw: "",
      mid_term_skills_raw: [],
      final_recap_skills_raw: [],
      arrival_instructions_raw: "",
      dismissal_instructions_raw: "",
      session_dates_raw: [],
      register_url: "",
      next_term_available: false,
    }));
}

// ─── Partner roster (afterschool only, we-run-registration, to partner sites) ─
// This automation is SPECIAL: it doesn't use the normal audience→sendOne pipeline.
// Instead it finds qualifying programs and invokes email-program-roster (which
// builds a branded PDF and sends it). Two fires per program: 7 days before
// first_session_date (snapshot) + morning of the first day (final). Idempotent
// per program per day via roster_email_sends. Records in automation_runs for the
// Automations UI stats, and in roster_email_sends for per-send tracking.
async function runPartnerRosterAutomation(
  supabase: SupabaseClient,
  a: AutomationRow,
) {
  const now = new Date();
  const todayStr = now.toISOString().split("T")[0];

  const sevenOut = new Date(now);
  sevenOut.setDate(sevenOut.getDate() + 7);
  const sevenDayStr = sevenOut.toISOString().split("T")[0];

  // Find CLASSES starting in 7 days OR today, where WE run registration (not
  // partner-run) and the location has a partner.
  // NOTE: there is no program_type='afterschool' filter — that column is the
  // subject category ('standard'|'coding_robotics') and filtering on
  // 'afterschool' matched zero rows, silently sending nothing. The `programs`
  // table used to BE the afterschool table, with camps in camp_sessions; that
  // stopped being true on 2026-09-25, when a camp became a program with
  // class_days set, which is why the camp rows have to be dropped in JS below.
  const { data: programs, error: pErr } = await supabase
    .from("programs")
    .select(`
      id, organization_id, program_location_id, curriculum,
      first_session_date, runs_own_registration, class_days,
      program_locations!inner ( id, partner_id, contact_email )
    `)
    .eq("organization_id", a.organization_id)
    // PUBLISHED ONLY. Without this a DRAFT whose first session lands exactly seven
    // days out emails a roster to the SCHOOL for a class the operator has not
    // published — an outbound email to a third party about something that does not
    // exist yet. The quick builder writes runs_own_registration:false on every row,
    // so every draft it creates matched this query, and from 2026-08-08 that
    // builder can save drafts (Jeff's flow is ~25 a term, at school sites).
    // Consistent with DEAD_STATUSES further down this file, which already lists
    // 'draft' as not-live.
    .eq("status", "open")
    .eq("runs_own_registration", false)
    .not("program_locations.partner_id", "is", null)
    .or(`first_session_date.eq.${sevenDayStr},first_session_date.eq.${todayStr}`);

  if (pErr) throw pErr;

  // NO EARLY RETURN HERE. It used to return the moment no class started today or
  // in seven days, which is most days of a term - and phase 2 (the roster-changed
  // re-send, below) would then never run on exactly the days it exists for. The
  // two phases have independent candidate sets, so phase 1 having nothing to do
  // says nothing about phase 2.
  // CLASSES ONLY — Jessica's call, 2026-09-29. This emails a roster to the
  // SCHOOL PARTNER, and a camp is not school-bound: it commonly runs at a park
  // or community centre, and a winter camp runs precisely BECAUSE school is
  // closed. Camps inherited this silently when a camp became a program.
  // isCampProgram is the one definition of "is a camp"; a SQL test on class_days
  // is not the same question, because '{}' passes the CHECK and means class.
  const dayOnePrograms: any[] = classProgramsOnly(programs);

  // Idempotency: check which programs already had a roster sent today
  const programIds = dayOnePrograms.map((p: any) => p.id);
  const alreadySent = new Set<string>();
  if (programIds.length > 0) {
    const { data: sentToday, error: sentErr } = await supabase
      .from("roster_email_sends")
      .select("program_id")
      .in("program_id", programIds)
      .gte("sent_at", `${todayStr}T00:00:00+00:00`)
      .eq("status", "sent");
    // SAME SHAPE AS THE 2026-09-22 DUPLICATE WELCOME, and it was failing OPEN.
    // This read is the only thing stopping a school being emailed its day-one
    // roster twice, and discarding the error made a failed read indistinguishable
    // from "nothing has gone yet" — so a blip here would re-send every day-one
    // roster to every school partner. Stop instead: the per-automation catch in
    // serve() records it and the next run re-evaluates with a working read.
    if (sentErr || !sentToday) {
      throw new Error(
        `roster already-sent check failed, refusing to send day-one rosters: ${sentErr?.message ?? "no rows returned"}`,
      );
    }
    for (const r of sentToday) alreadySent.add(r.program_id);
  }

  let sent = 0;
  let failed = 0;
  let skippedCount = 0;

  // Who this school's roster goes to. Pulled out so the day-one phase and the
  // roster-changed phase below resolve recipients exactly the same way - two
  // spellings of "who gets the roster" is the divergence this file keeps paying
  // for. Returns null when there is nobody to send to.
  async function resolveRosterRecipients(prog: any): Promise<string[] | null> {
    const partnerId = prog.program_locations?.partner_id;
    if (!partnerId) return null;
    // Only contacts ticked "Gets class rosters", and never one marked "No longer
    // here" (inactive_at set). If nobody is ticked, only the site's own contact
    // gets it; with no site contact either, nobody does (the contacts screen
    // says so).
    // A failed read throws rather than reading as "no contacts" and sending to
    // the site address alone. BOTH callers catch it per class and count that
    // class as failed, so one bad read never costs every other class its roster.
    const { data: contacts, error: contactsErr } = await supabase
      .from("partner_contacts")
      .select("id")
      .eq("partner_id", partnerId)
      .eq("organization_id", a.organization_id)
      .eq("receives_rosters", true)
      .is("inactive_at", null);
    if (contactsErr) throw new Error(`roster recipients read failed: ${contactsErr.message}`);
    const contactIds = (contacts ?? []).map((c: any) => c.id);
    if (contactIds.length === 0 && !prog.program_locations?.contact_email) return null;
    return contactIds;
  }

  // Invoke email-program-roster with service-role auth. That function is the one
  // place a roster is built and sent, and it is what records roster_student_ids,
  // so the change check below stays armed no matter which phase sent it.
  async function sendRoster(prog: any, contactIds: string[]): Promise<boolean> {
    try {
      const resp = await fetch(`${SUPABASE_URL}/functions/v1/email-program-roster`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${SERVICE_KEY}`,
        },
        body: JSON.stringify({
          program_id: prog.id,
          recipient_contact_ids: contactIds,
          include_location_contact: true,
          mode: "send",
        }),
      });
      if (resp.ok) return true;
      const errBody = await resp.text().catch(() => "");
      console.error(`[partner-roster] send failed for program ${prog.id}: ${errBody.slice(0, 300)}`);
      return false;
    } catch (err) {
      console.error(`[partner-roster] invoke failed for program ${prog.id}:`, err);
      return false;
    }
  }

  for (const prog of dayOnePrograms) {
    if (alreadySent.has(prog.id)) {
      skippedCount++;
      continue;
    }

    let contactIds: string[] | null;
    try {
      contactIds = await resolveRosterRecipients(prog);
    } catch (e) {
      console.error(`[partner_roster] program ${prog.id}:`, (e as Error).message);
      failed++;
      continue;
    }
    if (contactIds === null) { skippedCount++; continue; }

    if (await sendRoster(prog, contactIds)) sent++; else failed++;
  }

  // ─── Phase 2: the school's copy has gone stale ────────────────────────────
  // Jessica, 2026-09-14: "we only need the automation that sends them after
  // start date when sth changes", and "only dropped or added students trigger
  // sends". Phase 1 above covers the two fixed dates; after day one nothing used
  // to reach the school again, so a child who enrolled in week two never
  // appeared on the list the school takes attendance from.
  const changeResult = await runRosterChangeResends(supabase, a, todayStr, resolveRosterRecipients, sendRoster);
  sent += changeResult.sent;
  failed += changeResult.failed;
  skippedCount += changeResult.skipped;

  // Track the automation run
  const totalAudience = sent + failed;
  const timeSavedMinutes = sent * a.template.time_saved_minutes_per_send;
  const finalStatus = totalAudience === 0 ? "skipped_no_audience" : (failed > 0 && sent === 0 ? "failed" : "sent");
  await supabase.from("automation_runs").insert({
    automation_id: a.id,
    organization_id: a.organization_id,
    audience_size: totalAudience,
    status: finalStatus,
    time_saved_minutes: timeSavedMinutes,
    error_message: failed > 0 ? `${failed} roster send${failed === 1 ? "" : "s"} failed` : null,
  });

  if (sent > 0) {
    const siteWord = sent === 1 ? "site" : "sites";
    await supabase.from("time_saved_events").insert({
      organization_id: a.organization_id,
      action_type: "automation_fired",
      action_label: `Sent roster to ${sent} partner ${siteWord}`,
      hours_saved: timeSavedMinutes / 60,
      related_entity_type: "automation",
      related_entity_id: a.id,
    });
  }

  return { programs_found: dayOnePrograms.length, sent, failed, skipped: skippedCount, time_saved_minutes: timeSavedMinutes };
}

// ─── Phase 2 of partner_roster: re-send when the roster itself has changed ───
// Runs for classes that have ALREADY STARTED (phase 1 owns the two fixed dates)
// and are still running. Sends only when the set of children has changed since
// the last roster that school was actually sent.
//
// THE ORDER OF THE CHECKS IS DELIBERATE. The membership comparison is cheap and
// the session-date resolution is not - derive_program_session_dates is the
// function behind the 4-second /admin/programs page, about 190ms per class - so
// dates are resolved ONLY for the handful of classes that changed that day,
// never for all of them.
//
// AND IT MUST BE THE SINGLE-PROGRAM FUNCTION. derive_program_session_dates_bulk
// looks like the right tool and is a trap here: it is SECURITY DEFINER gated on
// `is_org_member(...) OR is_platform_admin()`, both of which are FALSE for this
// cron's service-role connection, so it returns zero rows silently and every
// class would read as "no dates" and go quiet. Verified on prod 2026-09-14: the
// bulk function returns 0 rows for a program id the single-argument function
// resolves 13 session dates for.
async function runRosterChangeResends(
  supabase: SupabaseClient,
  a: AutomationRow,
  todayStr: string,
  resolveRosterRecipients: (prog: any) => Promise<string[] | null>,
  sendRoster: (prog: any, contactIds: string[]) => Promise<boolean>,
): Promise<{ sent: number; failed: number; skipped: number }> {
  const out = { sent: 0, failed: 0, skipped: 0 };

  // Same shape as phase 1's query, with the date window inverted: started
  // already. `status = 'open'` keeps drafts and cancelled classes out, exactly
  // as phase 1 does.
  const { data: programs, error: pErr } = await supabase
    .from("programs")
    .select(`id, organization_id, first_session_date, class_days, program_locations!inner ( id, partner_id, contact_email )`)
    .eq("organization_id", a.organization_id)
    .eq("status", "open")
    .eq("runs_own_registration", false)
    .not("program_locations.partner_id", "is", null)
    .lt("first_session_date", todayStr);
  if (pErr) { console.error("[partner-roster] change-resend program query failed:", pErr); return out; }
  if (!programs || programs.length === 0) return out;

  // CLASSES ONLY — same rule as phase 1. A re-send is still a roster to a school
  // partner, so excluding camps from phase 1 alone would have let a camp reach
  // the school by the back door the moment its roster changed.
  const classPrograms = classProgramsOnly(programs as any[]);
  if (classPrograms.length === 0) return out;

  const programIds = classPrograms.map((p: any) => p.id);

  // What each school was last actually told, and whether anything went today.
  // Ordered newest-first so the first row seen per program is the latest send.
  // Only the newest send per program is read, so the cap is bounded by the
  // number of candidate classes rather than by their whole send history: a class
  // whose baseline fell off the end would read as unarmed and go quiet, which is
  // safe but silently stops the feature. Ordered newest-first and capped well
  // above the realistic number of candidate classes.
  const { data: sends, error: sendsErr } = await supabase
    .from("roster_email_sends")
    .select("program_id, sent_at, roster_student_ids")
    .in("program_id", programIds)
    .eq("status", "sent")
    .order("sent_at", { ascending: false })
    .limit(5000);
  // Unlike the day-one check above, this one already fails CLOSED: an empty
  // result leaves previousIds undefined, shouldResendRoster answers "no baseline
  // yet", and nothing is sent. The error was still being discarded though, so a
  // database problem looked exactly like a healthy quiet day. Log it rather than
  // throw — going quiet is the safe outcome here, being silent about WHY is not.
  if (sendsErr) {
    console.error("[lifecycle-automations-cron] roster baseline read failed; no change re-sends this run:", sendsErr);
  }
  const lastSend = new Map<string, any>();
  const sentToday = new Set<string>();
  // Compared as INSTANTS, not as strings. A lexicographic compare against
  // `${todayStr}T00:00:00` silently yields nothing the moment the serialization
  // uses a space separator instead of "T", because " " sorts below "T" - and a
  // guard that quietly never matches is worse than no guard. Phase 1 dodges this
  // by filtering server-side; this loop cannot, so it parses.
  const startOfTodayMs = Date.parse(`${todayStr}T00:00:00Z`);
  for (const s of sends ?? []) {
    if (!s.program_id) continue;
    if (!lastSend.has(s.program_id)) lastSend.set(s.program_id, s);
    const sentMs = s.sent_at ? Date.parse(s.sent_at) : NaN;
    if (!Number.isNaN(sentMs) && sentMs >= startOfTodayMs) sentToday.add(s.program_id);
  }

  // The current roster for every candidate, in ONE query rather than one per
  // class. `cancelled_at is null` mirrors email-program-roster's own roster
  // query, so this compares like with like; membership itself is decided by the
  // shared isOnRoster, never re-spelled here.
  //
  // PAGED, because an unbounded select is capped at 1000 rows and the truncation
  // is silent. Losing rows here does not fail loudly: the missing children read
  // as having been DROPPED, so the school would be emailed a roster that is
  // short of real pupils and that wrong set would be stored as the new baseline.
  // Under the cap today (80 active registrations across J2S's 7 candidate
  // classes, 24 across Ukulele's 2) but the artefact of getting it wrong is a
  // third party holding an incorrect list of children.
  const byProgram = new Map<string, any[]>();
  const REG_PAGE = 1000;
  for (let from = 0; ; from += REG_PAGE) {
    const { data: regs, error: rErr } = await supabase
      .from("registrations")
      .select("program_id, status, payment_status, ach_payment_state, student:students ( id )")
      .in("program_id", programIds)
      .is("cancelled_at", null)
      .order("id", { ascending: true })
      .range(from, from + REG_PAGE - 1);
    if (rErr) {
      // Fail CLOSED: a partial roster must never be mailed to a school.
      console.error("[partner-roster] registration page failed, abandoning change-resend:", rErr);
      return out;
    }
    for (const r of regs ?? []) {
      if (!r.program_id) continue;
      const list = byProgram.get(r.program_id) ?? [];
      list.push(r);
      byProgram.set(r.program_id, list);
    }
    if (!regs || regs.length < REG_PAGE) break;
  }

  for (const prog of classPrograms) {
    const currentIds = rosterStudentIds(byProgram.get(prog.id) ?? [], isOnRoster);
    const previousIds = lastSend.get(prog.id)?.roster_student_ids ?? null;

    // Cheap refusals first, so nothing expensive runs for a class that cannot
    // send anyway. A class with no baseline or no change stops here.
    if (sentToday.has(prog.id) || !Array.isArray(previousIds) || !rosterChanged(previousIds, currentIds)) {
      out.skipped++;
      continue;
    }

    let contactIds: string[] | null;
    try {
      contactIds = await resolveRosterRecipients(prog);
    } catch (e) {
      console.error(`[partner_roster] resend for program ${prog.id}:`, (e as Error).message);
      out.failed++;
      continue;
    }
    if (contactIds === null) { out.skipped++; continue; }

    // Only now, for a class that genuinely changed, is it worth resolving dates.
    let lastSessionDate: string | null = null;
    const { data: dates, error: dErr } = await supabase.rpc("derive_program_session_dates", { p_program_id: prog.id });
    if (dErr) {
      console.error(`[partner-roster] session dates failed for program ${prog.id}:`, dErr);
    } else if (Array.isArray(dates) && dates.length > 0) {
      lastSessionDate = dates[dates.length - 1];
    }

    const verdict = shouldResendRoster({
      alreadySentToday: sentToday.has(prog.id),
      previousIds,
      currentIds,
      lastSessionDate,
      today: todayStr,
      hasRecipients: true,
      });
    if (!verdict.send) {
      console.log(`[partner-roster] no re-send for program ${prog.id}: ${verdict.reason}`);
      out.skipped++;
      continue;
    }

    console.log(`[partner-roster] roster changed for program ${prog.id}: ${previousIds.length} -> ${currentIds.length} children`);
    if (await sendRoster(prog, contactIds)) out.sent++; else out.failed++;
  }

  return out;
}

async function resolveBirthdayAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  const now = new Date();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const year = now.getFullYear();
  const nextTermAvailable = await hasFutureProgramsForOrg(supabase, a.organization_id);

  // PostgREST doesn't easily filter on EXTRACT(month/day FROM birthdate), so
  // fetch all students with a birthdate in this org and filter month/day in TS.
  // At J2S scale (~200 students) this is fine; larger orgs may want an RPC.
  const { data: studentsAll, error: sErr } = await supabase
    .from("students")
    .select(`
      id, first_name, birthdate, parent_id,
      parents!inner ( id, first_name, email )
    `)
    .eq("organization_id", a.organization_id)
    .not("birthdate", "is", null);
  if (sErr) throw sErr;

  const birthdayStudents = (studentsAll ?? []).filter((s: any) => {
    if (!s.birthdate) return false;
    const parts = s.birthdate.split("-").map(Number);
    return parts[1] === month && parts[2] === day;
  });

  // ── Enrolled students (reg-gated) — behavior UNCHANGED for reg tenants (J2S).
  // Only message families with at least one confirmed registration — avoids
  // sending happy-birthday to a student record that never registered for anything.
  let studentEntries: AudienceEntry[] = [];
  if (birthdayStudents.length > 0) {
    const studentIds = birthdayStudents.map((s: any) => s.id);
    const { data: regs, error: rErr } = await supabase
      .from("registrations")
      .select("student_id, programs ( runs_own_registration )")
      .eq("organization_id", a.organization_id)
      .eq("status", "confirmed")
      .in("student_id", studentIds);
    if (rErr) throw rErr;
    // A registration to a PARTNER-RUN program does not make the family ours to
    // email. It still counts if the same child also has a normal registration,
    // which is why this filters the qualifying rows rather than the students:
    // the child stays eligible on the strength of any non-partner-run signup.
    // Camp registrations (no program row) count exactly as before.
    const registeredStudentIds = new Set(
      (regs ?? [])
        .filter((r: any) => !r.programs || !isPartnerRun(r.programs))
        .map((r: any) => r.student_id),
    );
    studentEntries = birthdayStudents
      .filter((s: any) => registeredStudentIds.has(s.id) && s.parents?.email)
      .map((s: any) => {
        const birthYear = Number(s.birthdate.split("-")[0]);
        return {
          context_key: `student:${s.id}:year:${year}`,
          parent_id: s.parents.id,
          parent_email: s.parents.email,
          parent_first_name: s.parents.first_name,
          child_first_name: s.first_name,
          program_name: "",
          program_start_date: "",
          program_end_date: "",
          location_name: "",
          abandoned_resume_url: "",
          age_turning: String(year - birthYear),
          final_showcase_raw: "",
          mid_term_skills_raw: [],
          final_recap_skills_raw: [],
          arrival_instructions_raw: "",
          dismissal_instructions_raw: "",
          session_dates_raw: [],
          register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
          // ⓘ default-zero defaults for resolvers that don't carry per-program
          // arrival/dismissal/session data (birthday, abandoned).
          next_term_available: nextTermAvailable,
        };
      });
  }

  // ── Contacts (marketing_recipients) — relationship automation, NO registration
  // required, so subscription/non-reg tenants (Richelle, Demetrius) get birthdays
  // off their uploaded list. ADDITIVE to the student path above. Deduped by child
  // first name + email (seeded from the student entries), so a family present as
  // both a student and a contact under the SAME email is emailed once. Cross-email
  // dedup is best-effort: a HYBRID tenant that runs registration AND uploads the
  // same family as a contact under a DIFFERENT email could get two — no current
  // tenant does (reg tenants have no contact birthdates; non-reg tenants have no
  // students). Matching on child-name-only is deliberately avoided: it would wrongly
  // merge two different families with a same-named child and drop one's birthday.
  // Honors marketing_suppressions (deliverability). Does NOT honor suppress_welcome
  // — that flag is welcome-specific; a family skipped from the welcome should still
  // get a birthday note. Runs even when there are 0 birthday students (Richelle).
  const { data: contactsAll, error: cErr } = await supabase
    .from("marketing_recipients")
    .select("id, email, parent_name, child_first_name, child_birthdate")
    .eq("organization_id", a.organization_id)
    .not("child_birthdate", "is", null);
  if (cErr) throw cErr;
  const birthdayContacts = (contactsAll ?? []).filter((c: any) => {
    if (!c.child_birthdate || !c.email) return false;
    const p = String(c.child_birthdate).split("-").map(Number);
    return p[1] === month && p[2] === day;
  });

  let contactEntries: AudienceEntry[] = [];
  if (birthdayContacts.length > 0) {
    // Deliverability suppression (org-scoped). Fail-closed: throw so the run is
    // skipped + retried rather than send blind and re-hit a hard bounce/complaint.
    const { data: supp, error: suppErr } = await supabase
      .from("marketing_suppressions")
      .select("email")
      .eq("organization_id", a.organization_id);
    if (suppErr) throw suppErr;
    const suppressed = new Set(((supp ?? []) as Array<{ email: string }>).map((s) => (s.email || "").toLowerCase()));
    // Dedup key = child first name + recipient email, seeded with the student
    // entries so a student-and-contact family is only emailed once.
    const dedupKey = (child: string | null, email: string) =>
      `${(child || "").toLowerCase().trim()}|${email.toLowerCase().trim()}`;
    const seen = new Set(studentEntries.map((e) => dedupKey(e.child_first_name, e.parent_email)));
    contactEntries = birthdayContacts
      .filter((c: any) => {
        const email = String(c.email);
        if (suppressed.has(email.toLowerCase())) return false;
        const key = dedupKey(c.child_first_name, email);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((c: any) => {
        const birthYear = Number(String(c.child_birthdate).split("-")[0]);
        return {
          context_key: `contact:${c.id}:birthday:year:${year}`,
          parent_id: null,
          parent_email: String(c.email),
          parent_first_name: firstNameFromFull(c.parent_name),
          child_first_name: c.child_first_name ?? null,
          program_name: "",
          program_start_date: "",
          program_end_date: "",
          location_name: "",
          abandoned_resume_url: "",
          age_turning: String(year - birthYear),
          final_showcase_raw: "",
          mid_term_skills_raw: [],
          final_recap_skills_raw: [],
          arrival_instructions_raw: "",
          dismissal_instructions_raw: "",
          session_dates_raw: [],
          register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
          next_term_available: nextTermAvailable,
        };
      });
  }

  return [...studentEntries, ...contactEntries];
}

// ─── Contact added (welcome_contact) ────────────────────────────────────────
// Contact-based, NOT enrollment-based: fires off marketing_recipients so it
// reaches every family a tenant loads (CRM contacts), not just those who
// registered through Enrops. Two guardrails against a blast:
//   - suppress_welcome = true  → set by the "existing families" import choice,
//     so importing an existing roster never welcomes the whole list.
//   - a short created-at window (days_window, default 2) → enabling the
//     automation only touches very recently added contacts, never months of
//     history. Idempotency (context_key) makes re-runs safe.
// Deliverability: welcome is 'informational' (exempt from the promotional
// unsubscribe filter), but we still skip anyone on marketing_suppressions so a
// hard bounce / complaint can't be re-hit and hurt the sending domain.
async function resolveContactAddedAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  // Only welcome contacts added AFTER this automation was turned on — never the
  // existing back-catalog. FAIL-CLOSED: if enabled_at is somehow unset (an enable
  // that bypassed the UI — a seed or manual SQL), skip entirely rather than fall
  // back to a time window, so we can never blast a fresh bulk import. The UI
  // always stamps enabled_at on toggle-on; idempotency keeps re-runs single-send.
  if (!a.enabled_at) return [];
  const since = a.enabled_at;

  const { data, error } = await supabase
    .from("marketing_recipients")
    .select("id, email, parent_name, child_first_name, created_at")
    .eq("organization_id", a.organization_id)
    .eq("suppress_welcome", false)
    .gte("created_at", since);
  if (error) throw error;
  if (!data || data.length === 0) return [];

  // Org-scoped suppression list (deliverability guard — see header note).
  // Fail-closed: if we can't load it, throw so this run is skipped and retried —
  // never send blind and risk re-hitting a hard bounce / complaint.
  const { data: supp, error: suppErr } = await supabase
    .from("marketing_suppressions")
    .select("email")
    .eq("organization_id", a.organization_id);
  if (suppErr) throw suppErr;
  const suppressed = new Set(((supp ?? []) as Array<{ email: string }>).map((s) => (s.email || "").toLowerCase()));

  return (data as Array<{ id: string; email: string | null; parent_name: string | null; child_first_name: string | null }>)
    .filter((r) => r.email && !suppressed.has(r.email.toLowerCase()))
    .map((r) => ({
      context_key: `contact:${r.id}:welcome`,
      parent_id: null,
      parent_email: r.email as string,
      parent_first_name: firstNameFromFull(r.parent_name),
      child_first_name: r.child_first_name ?? null,
      program_name: "",
      program_start_date: "",
      program_end_date: "",
      location_name: "",
      abandoned_resume_url: "",
      age_turning: "",
      final_showcase_raw: "",
      mid_term_skills_raw: [],
      final_recap_skills_raw: [],
      arrival_instructions_raw: "",
      dismissal_instructions_raw: "",
      session_dates_raw: [],
      register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
      next_term_available: false,
    }));
}

// ─── Review request (dual anchor: registrations + contacts) ─────────────────
// Fires ~N days (default 42) after a family's relationship started, asking for
// a review. TWO anchors, unioned — so it works for BOTH tenant shapes:
//   - Registration anchor: N days after the first session (afterschool program
//     first_session_date; camps earliest session of a camp-run). Serves reg
//     tenants (J2S).
//   - Contact anchor: N days after a marketing_recipients contact was added.
//     Serves contact-only tenants (Richelle's Kumon families — 0 registrations).
// Mirrors the birthday resolver's student+contact union.
//
// PROMOTIONAL (mailing_type='marketing'): both anchors filter
// marketing_suppressions (fail-closed), and sendOne appends an unsubscribe link.
//
// Dedup: ONE review ask per family (email) per CALENDAR YEAR — context_key is
// keyed on email+year, so a multi-kid family, a re-imported contact, or a family
// that's both a registrant and a contact gets a single ask, and it may recur in a
// later year. Idempotency (UNIQUE automation_id+context_key) enforces it.
//
// FORWARD-ONLY (fail-closed, mirrors resolveContactAddedAudience): fires only for
// anchors on/after the automation was enabled, so toggling it on never blasts the
// back-catalog of families who joined weeks ago. Reaching existing families needs
// a deliberate count-and-confirm send (not built). If enabled_at is unset (a seed
// or manual enable that bypassed the UI), skip entirely rather than risk a blast.
async function resolveReviewRequestAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  if (!a.enabled_at) return [];
  const days = Math.max(1, pickNumber(a.timing_override?.days_after, a.template.default_timing?.days_after, 30));
  // 3-day grace window so a slightly-delayed cron still catches the anchor date.
  const windowStart = new Date(Date.now() - (days + 3) * 86400000).toISOString().slice(0, 10);
  const latest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  // Forward-only: never anchor before the automation was enabled. Until `days`
  // days after enabling, earliest > latest so every anchor filters out (0 sends) —
  // exactly what prevents the on-enable back-catalog blast.
  const enabledDay = a.enabled_at.slice(0, 10);
  const earliest = windowStart > enabledDay ? windowStart : enabledDay;
  const year = new Date().getUTCFullYear();
  const nextTermAvailable = await hasFutureProgramsForOrg(supabase, a.organization_id);

  let regEntries: AudienceEntry[] = [];

  // ── Registration anchor, afterschool: one per (parent, student, program).
  {
    const { data, error } = await supabase
      .from("registrations")
      .select(`
        id, parent_id,
        students!inner ( id, first_name ),
        parents!inner ( id, first_name, email ),
        programs!inner ( id, curriculum, runs_own_registration, first_session_date )
      `)
      .eq("organization_id", a.organization_id)
      .eq("status", "confirmed")
      .not("program_id", "is", null)
      .gte("programs.first_session_date", earliest)
      .lte("programs.first_session_date", latest);
    if (error) throw error;
    for (const r of (data ?? []) as any[]) {
      if (!r.parents?.email || !r.students?.id) continue;
      if (isPartnerRun(r.programs)) continue;
      regEntries.push(makeReviewEntry({
        year,
        parentId: r.parents.id,
        email: r.parents.email,
        parentFirstName: r.parents.first_name,
        childFirstName: r.students.first_name ?? null,
        programName: r.programs.curriculum ?? "",
        orgSlug: a.org.slug,
        nextTermAvailable,
        registrationId: r.id,
      }));
    }
  }

  // ── Registration anchor, camps: anchor to the EARLIEST session of each
  // camp-run (a curriculum at a venue), so a multi-week camp stored as N weekly
  // sessions produces ONE review ask, timed off week 1 — mirrors the welcome
  // resolver's keeper logic. We look at ALL of the child's confirmed camp
  // sessions (not just windowed ones) to find the true earliest week.
  {
    const { data, error } = await supabase
      .from("registrations")
      .select(`
        id, parent_id,
        students!inner ( id, first_name ),
        parents!inner ( id, first_name, email ),
        camp_sessions!inner ( id, curriculum_name, starts_on, location_id, location_name, curriculum_id )
      `)
      .eq("organization_id", a.organization_id)
      .eq("status", "confirmed")
      .not("camp_session_id", "is", null);
    if (error) throw error;

    const venueKey = (locId: string | null, locName: string | null) =>
      locId ? `loc:${locId}` : `name:${(locName ?? "").trim().toLowerCase()}`;
    const runKey = (locId: string | null, locName: string | null, currId: string | null, currName: string | null) =>
      `${venueKey(locId, locName)}|${currId ? `c:${currId}` : `cn:${(currName ?? "").trim().toLowerCase()}`}`;
    // keeper = earliest (starts_on, then lowest id) session per (parent, student, camp-run)
    const keeper = new Map<string, any>();
    for (const r of (data ?? []) as any[]) {
      const cs = r.camp_sessions;
      if (!r.parents?.email || !r.students?.id || !cs?.id || !cs.starts_on) continue;
      const k = `${r.parents.id}|${r.students.id}|${runKey(cs.location_id, cs.location_name, cs.curriculum_id, cs.curriculum_name)}`;
      const cur = keeper.get(k);
      if (!cur || cs.starts_on < cur.cs.starts_on || (cs.starts_on === cur.cs.starts_on && cs.id < cur.cs.id)) {
        keeper.set(k, { r, cs });
      }
    }
    for (const { r, cs } of keeper.values()) {
      // Only fire when the camp-run's FIRST week lands in the anchor window.
      if (cs.starts_on < earliest || cs.starts_on > latest) continue;
      regEntries.push(makeReviewEntry({
        year,
        parentId: r.parents.id,
        email: r.parents.email,
        parentFirstName: r.parents.first_name,
        childFirstName: r.students.first_name ?? null,
        programName: cs.curriculum_name ?? "",
        orgSlug: a.org.slug,
        nextTermAvailable,
        registrationId: r.id,
      }));
    }
  }

  // ── Contact anchor: marketing_recipients added N days ago.
  //
  // A CONTACT ROW IS NOT EVIDENCE THAT ANYTHING HAPPENED. This anchor asks "how
  // did it go?", so it may only fire for someone whose relationship actually
  // started — and being on a mailing list is not that. Two gates, because they
  // fail for different reasons:
  //
  // 1. IF THE BUSINESS RUNS REGISTRATIONS, REVIEWS COME FROM REGISTRATIONS.
  //    This anchor exists for the opposite shape: a tenant that keeps no
  //    registrations and imports its families by hand (Kumon — 19 contacts, 0
  //    registrations). The test is the tenant's DATA SHAPE, never its identity.
  //
  //    WHAT THIS GIVES UP, stated plainly rather than waved away: a tenant that
  //    runs registrations AND has imported real past customers who have no
  //    registration row loses the review ask for those people. That is a real
  //    trade, not a tautology — an earlier draft of this comment claimed such a
  //    contact was "by definition" a non-customer, which is false. J2S has 1,972
  //    such contacts (the am_afterschool import).
  //
  //    It is still the right trade, for two reasons that are about the EMAIL,
  //    not about who the person is. The contact anchor dates off when the row
  //    was ADDED, which for a bulk import is one day for the whole list and
  //    bears no relation to when anyone attended; and it passes no program name,
  //    so a tenant whose review copy names the program sends a subject line that
  //    stops mid-sentence. Asking those 1,972 people on the 42nd day after an
  //    import would be one mass blast about nothing nameable.
  //
  //    In practice it takes nothing from them today either: the forward-only
  //    rule above already excludes every contact added before enabled_at, and
  //    all 1,972 were imported 2026-05-06 against an automation enabled
  //    2026-09-23.
  //
  //    The skip is LOGGED with its count below, so this never becomes a silent
  //    behaviour change the way it would be if it just returned nothing.
  //
  // 2. A WEBSITE LEAD NEVER QUALIFIES, even for a contact-only tenant. Someone
  //    who filled in a "Get Notified" form (source='website_notify', written by
  //    website-lead-intake) has asked to hear from us and bought nothing.
  //    Gate 1 already covers every tenant that runs registrations; this covers
  //    the contact-only tenant that later adds a website form.
  //
  // Both FAIL CLOSED. The registration count below throws on a read error
  // rather than assuming zero — assuming zero would turn a slow database into a
  // review request sent to an entire mailing list.
  const contactEntries: AudienceEntry[] = [];
  {
    const { count: regCount, error: regCountErr } = await supabase
      .from("registrations")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", a.organization_id);
    if (regCountErr) throw regCountErr;
    // `?? 0` WOULD FAIL IN THE DANGEROUS DIRECTION. A null count with no error
    // is not "this tenant has no registrations", it is "we do not know" — and
    // reading it as zero is exactly what re-opens the contact anchor and mails
    // an entire list. There is no safe default here, so refuse the tick; the
    // cron retries tomorrow and nothing was sent in the meantime.
    if (regCount === null || regCount === undefined) {
      throw new Error("review_request: registration count unavailable, refusing to run the contact anchor");
    }
    const tenantRunsRegistrations = regCount > 0;

    if (tenantRunsRegistrations) {
      // Say what was skipped and how many it would have been. A gate that
      // silently returns nothing is indistinguishable from an empty window, and
      // the one thing this change must not become is an invisible behaviour
      // change nobody can audit later.
      const { count: skippedCount } = await supabase
        .from("marketing_recipients")
        .select("id", { count: "exact", head: true })
        .eq("organization_id", a.organization_id)
        .neq("source", "website_notify")
        .gte("created_at", earliest);
      console.log(
        `review_request: contact anchor skipped for org ${a.organization_id} — it runs registrations (${regCount}), so reviews come from registrations. ${skippedCount ?? "unknown"} contact(s) in the window were not asked.`,
      );
    }

    const { data, error } = tenantRunsRegistrations
      ? { data: [] as any[], error: null }
      : await supabase
        .from("marketing_recipients")
        .select("id, email, parent_name, child_first_name, created_at")
        .eq("organization_id", a.organization_id)
        .neq("source", "website_notify")
        .gte("created_at", earliest);
    if (error) throw error;
    for (const c of (data ?? []) as any[]) {
      if (!c.email || !c.created_at) continue;
      const added = String(c.created_at).slice(0, 10);
      if (added < earliest || added > latest) continue;
      contactEntries.push(makeReviewEntry({
        year,
        parentId: null,
        email: c.email,
        parentFirstName: firstNameFromFull(c.parent_name),
        childFirstName: c.child_first_name ?? null,
        programName: "",
        orgSlug: a.org.slug,
        nextTermAvailable,
      }));
    }
  }

  // ── Suppression (promotional — filter BOTH anchors). Org-scoped. Fail-closed:
  // if the list can't load, throw so this run is skipped + retried rather than
  // sending a promotional email to someone who opted out.
  const { data: supp, error: suppErr } = await supabase
    .from("marketing_suppressions")
    .select("email")
    .eq("organization_id", a.organization_id);
  if (suppErr) throw suppErr;
  const suppressed = new Set(((supp ?? []) as Array<{ email: string }>).map((s) => (s.email || "").toLowerCase()));

  // ── Merge siblings within the registration anchor BEFORE the email dedup
  // below picks a winner. Same resolver rule as the marketing-campaign fix
  // (get_campaign_recipients.resolved_child_first_names /
  // _shared/childNameList.ts): a family with more than one confirmed
  // registration in the window is not "one child, arbitrarily chosen" — it's
  // every matching child, listed ("Ava and Liam"). Without this, a two-kid
  // family's review ask named whichever child's registration query returned
  // first, which is an accident of row order, not a decision anyone made.
  regEntries = mergeChildNamesByEmail(regEntries);

  // ── Merge + dedup by email: one entry per family per run, registration
  // preferred over contact (processed first). context_key is email+year, so a
  // family is asked once per year regardless of which anchor or child surfaced
  // them — the in-run dedup just avoids sending twice within a single run.
  const out: AudienceEntry[] = [];
  const seenEmail = new Set<string>();
  const take = (e: AudienceEntry) => {
    const email = e.parent_email.toLowerCase();
    if (suppressed.has(email)) return;
    if (seenEmail.has(email)) return;
    seenEmail.add(email);
    out.push(e);
  };
  regEntries.forEach(take);
  contactEntries.forEach(take);

  // The one-button wording ({{review_link_url}}, the template default since
  // 2026-11-24) needs a link on THIS path too. There is no review_asks row to
  // track here, so it is the org's Google link directly. A body that uses the
  // token with no link set would send a dead button: fail closed instead.
  const bodyNeedsLink = /\{\{review_link_url\}\}/.test(a.body_override ?? a.template.default_body ?? "");
  if (bodyNeedsLink && out.length > 0) {
    const { data: orgRow, error: orgErr } = await supabase
      .from("organizations").select("google_review_url").eq("id", a.organization_id).maybeSingle();
    if (orgErr) throw orgErr;
    if (!orgRow?.google_review_url) {
      console.error(`[lifecycle-automations-cron] review ask (engagement) skipped for org ${a.organization_id}: no google_review_url set`);
      return [];
    }
    for (const entry of out) entry.review_link_url = orgRow.google_review_url;
  }

  // Mint the 5 scoring links AFTER dedup, only for the entries that will
  // actually be sent — not once per candidate registration, which for a
  // family with several matching regs would sign tokens for siblings whose
  // entry never survives the email dedup above.
  for (const entry of out) {
    const urls = await buildReviewRateUrls(entry.registration_id ?? null, a.organization_id);
    entry.review_rate_url_1 = urls[1];
    entry.review_rate_url_2 = urls[2];
    entry.review_rate_url_3 = urls[3];
    entry.review_rate_url_4 = urls[4];
    entry.review_rate_url_5 = urls[5];
  }
  return out;
}

// One entry per email, carrying every matching child's name joined into one
// phrase. Other fields (program_name, etc.) come from whichever entry
// appeared first for that email — same "first wins" rule the final
// dedup-by-email loop already applies to everything else; only the NAME
// stops being an arbitrary pick.
function mergeChildNamesByEmail(entries: AudienceEntry[]): AudienceEntry[] {
  const order: string[] = [];
  const groups = new Map<string, AudienceEntry[]>();
  for (const e of entries) {
    const key = e.parent_email.toLowerCase();
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key)!.push(e);
  }
  return order.map((key) => {
    const group = groups.get(key)!;
    const joined = formatChildNameList(group.map((e) => e.child_first_name));
    return { ...group[0], child_first_name: joined || group[0].child_first_name };
  });
}

// Build a review-request AudienceEntry with the program-specific blocks empty
// (a review ask carries none). Keeps the resolver terse + consistent.
function makeReviewEntry(p: {
  year: number;
  parentId: string | null;
  email: string;
  parentFirstName: string | null;
  childFirstName: string | null;
  programName: string;
  orgSlug: string;
  nextTermAvailable: boolean;
  registrationId?: string | null;
}): AudienceEntry {
  return {
    // Email+year → one review ask per family per calendar year, whichever anchor
    // (registration or contact) or child surfaced them.
    context_key: `review:${p.email.toLowerCase()}:${p.year}`,
    parent_id: p.parentId,
    parent_email: p.email,
    parent_first_name: p.parentFirstName,
    child_first_name: p.childFirstName,
    program_name: p.programName,
    program_start_date: "",
    program_end_date: "",
    location_name: "",
    abandoned_resume_url: "",
    age_turning: "",
    final_showcase_raw: "",
    mid_term_skills_raw: [],
    final_recap_skills_raw: [],
    arrival_instructions_raw: "",
    dismissal_instructions_raw: "",
    session_dates_raw: [],
    register_url: `${PUBLIC_SITE_URL}/${p.orgSlug}/register`,
    next_term_available: p.nextTermAvailable,
    registration_id: p.registrationId ?? null,
  };
}

// ─── Review ask off the LAST session (days_after_last_session) ──────────────
// The rules are in ./reviewAsk.ts (tested). This function does the reads.
//
// Fails CLOSED at every gate that could widen the audience: no Google link, no
// signing secret, the staff/instructor exclusion list unreadable, the opt-out
// list unreadable. Each throws or returns [] with a log, never "send anyway".
// Never filtered by score, complaint or refund: nothing below reads one.
const REVIEW_GO_ENDPOINT = `${SUPABASE_URL}/functions/v1/review-go`;
const PROGRAM_STATUSES_NOT_RUN = ["draft", "cancelled"];

async function reviewGoUrl(askId: string): Promise<string> {
  const t = await hmacBase64Url(REVIEW_RATE_SECRET, `go:${askId}`);
  return `${REVIEW_GO_ENDPOINT}?${new URLSearchParams({ a: askId, t }).toString()}`;
}

function reviewCopyFor(a: AutomationRow, variant: "standard" | "withdrawn"): { subject: string | null; body: string | null } {
  if (variant === "withdrawn") {
    return {
      subject: a.withdrawn_subject_override ?? a.template.default_withdrawn_subject ?? null,
      body: a.withdrawn_body_override ?? a.template.default_withdrawn_body ?? null,
    };
  }
  return { subject: a.subject_override ?? a.template.default_subject, body: a.body_override ?? a.template.default_body };
}

interface ReviewBatchRow {
  id: string;
  label: string;
  send_after: string;
  subject: string;
  body: string;
  body_multi_child: string | null;
  sender_name: string | null;
  sender_local_part: string | null;
  reply_to: string | null;
  include_signature: boolean;
}

// The From a batch sends under, or "invalid". An override is only built on the
// org's OWN verified sender (sender_source 'tenant'): on a platform fallback it
// would put a tenant person's name on the platform's domain.
function batchFrom(batch: ReviewBatchRow, orgSender: Pick<OrgBrand, "sender_email" | "sender_source">): string | null | "invalid" {
  return batchFromAddress(batch.sender_name, batch.sender_local_part, orgSender.sender_email, orgSender.sender_source);
}

// A batch whose sender cannot be built sends NOTHING (a letter signed by one
// person must never go out under another's name), and says so where the
// operator looks: a failed automation_runs row, once per batch per run.
async function reportBadBatchSender(supabase: SupabaseClient, a: AutomationRow, batch: ReviewBatchRow, families: number) {
  const msg = `Review letter "${batch.label}" did not send to ${families} ${families === 1 ? "family" : "families"}: its sender could not be set up on your sending address.`;
  console.error(`[lifecycle-automations-cron] ${msg}`);
  const { error } = await supabase.from("automation_runs").insert({
    automation_id: a.id, organization_id: a.organization_id, audience_size: families, status: "failed", error_message: msg,
  });
  if (error) console.error("[lifecycle-automations-cron] could not record the bad batch sender run:", error);
}

// One family's email for a review ask batch: the ask, or its one reminder.
// `from` comes from batchFrom (never "invalid" here: the caller skips those).
async function makeBatchReviewEntry(
  a: AutomationRow,
  batch: ReviewBatchRow,
  row: { id: string; term: string; family_email: string; parent_first_name: string | null; child_first_names: string[] | null },
  mark: "asked" | "reminded",
  now: Date,
  nextTermAvailable: boolean,
  from: string | null,
): Promise<AudienceEntry> {
  const names = row.child_first_names ?? [];
  const entry = makeReviewEntry({
    year: now.getUTCFullYear(), parentId: null, email: row.family_email,
    parentFirstName: row.parent_first_name, childFirstName: formatChildNameList(names) || null,
    programName: "", orgSlug: a.org.slug, nextTermAvailable,
  });
  entry.context_key = mark === "asked"
    ? reviewAskContextKey(row.term, row.family_email)
    : reviewReminderContextKey(row.term, row.family_email);
  entry.subject_template = mark === "asked" ? batch.subject : reminderSubject(batch.subject);
  entry.body_template = batchBodyFor(batch, names);
  entry.review_link_url = await reviewGoUrl(row.id);
  entry.review_ask_ids = [row.id];
  entry.review_ask_mark = mark;
  if (from) entry.from_override = from;
  if (batch.reply_to) entry.reply_to_override = batch.reply_to;
  entry.omit_signature = !batch.include_signature;
  entry.review_batch = true;
  return entry;
}

// Exclusions shared by the ask and the reminder: staff / instructor / owner
// households and marketing opt-outs. Both reads THROW on error.
async function loadReviewSkipSet(supabase: SupabaseClient, orgId: string): Promise<Set<string>> {
  const { data: excl, error: exErr } = await supabase.rpc("review_ask_excluded_emails", { p_org: orgId });
  if (exErr) throw new Error(`review ask: staff/instructor exclusion list unavailable, refusing to send: ${exErr.message}`);
  const { data: supp, error: suppErr } = await supabase
    .from("marketing_suppressions").select("email").eq("organization_id", orgId);
  if (suppErr) throw suppErr;
  const skip = new Set<string>();
  for (const r of (excl ?? []) as Array<{ email: string | null }>) if (r.email) skip.add(r.email.trim().toLowerCase());
  for (const r of (supp ?? []) as Array<{ email: string | null }>) if (r.email) skip.add(r.email.trim().toLowerCase());
  return skip;
}

async function resolveReviewLastSessionAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  if (!a.enabled_at) return [];
  const { data: orgRow, error: orgErr } = await supabase
    .from("organizations").select("google_review_url").eq("id", a.organization_id).maybeSingle();
  if (orgErr) throw orgErr;
  if (!orgRow?.google_review_url) {
    console.error(`[lifecycle-automations-cron] review ask skipped for org ${a.organization_id}: no google_review_url set`);
    return [];
  }
  if (!REVIEW_RATE_SECRET) {
    console.error("[lifecycle-automations-cron] review ask skipped: REVIEW_RATE_SECRET unset, cannot sign the review link");
    return [];
  }

  const now = new Date();
  const today = orgToday(a.org.timezone, now);
  const hour = orgHour(a.org.timezone, now);
  const days = Math.max(0, pickNumber(a.timing_override?.days_after_last_session, a.template.default_timing?.days_after_last_session, 0));
  const reviewEnabledDay = orgToday(a.org.timezone, new Date(a.enabled_at));
  const kind = a.template.applies_to_program_type;
  const skip = await loadReviewSkipSet(supabase, a.organization_id);
  const nextTermAvailable = await hasFutureProgramsForOrg(supabase, a.organization_id);
  const out: AudienceEntry[] = [];

  // ── 1. The ask: programs whose last session + N lands now (6 pm local).
  const { data: programs, error: pErr } = await supabase
    .from("programs")
    .select("id, curriculum, term, status, runs_own_registration, class_days, first_session_date")
    .eq("organization_id", a.organization_id)
    .lte("first_session_date", today)
    .gte("first_session_date", plusDays(today, -400));
  if (pErr) throw pErr;
  const due = new Map<string, { name: string; term: string; target: string }>();
  for (const p of (programs ?? []) as any[]) {
    if (PROGRAM_STATUSES_NOT_RUN.includes(p.status)) continue;
    if (isPartnerRun(p)) continue;
    if (!p.term) continue; // the per-term limit needs a term
    const camp = isCampProgram(p);
    if (kind === "camps" && !camp) continue;
    if (kind === "afterschool" && camp) continue;
    const { data: sessions, error: dErr } = await supabase.rpc("derive_program_session_dates", { p_program_id: p.id });
    if (dErr) {
      console.error(`[lifecycle-automations-cron] review ask: derive_program_session_dates failed for program ${p.id}:`, dErr);
      continue;
    }
    const list = ((sessions ?? []) as string[]).slice().sort();
    if (list.length === 0) continue;
    const target = plusDays(list[list.length - 1], days);
    // Forward-only: the grace window catches a missed evening, never a class
    // that ended before this automation was on.
    if (target < reviewEnabledDay) continue;
    if (!eveningDue(target, today, hour)) continue;
    due.set(p.id, { name: p.curriculum ?? "", term: p.term, target });
  }

  if (due.size > 0) {
    // (rows can still come back empty: a class that ends with nobody in it.
    // The guard below keeps that from sending .in("term", []).)
    const { data: regs, error: rErr } = await supabase
      .from("registrations")
      .select("id, program_id, status, payment_status, parent_id, students ( first_name ), parents!inner ( id, first_name, email )")
      .eq("organization_id", a.organization_id)
      .in("program_id", [...due.keys()]);
    if (rErr) throw rErr;
    const rows: ReviewCandidateRow[] = [];
    for (const r of (regs ?? []) as any[]) {
      const meta = due.get(r.program_id);
      if (!meta || !r.parents?.email) continue;
      rows.push({
        registration_id: r.id, program_id: r.program_id, program_name: meta.name, term: meta.term,
        status: r.status, payment_status: r.payment_status, parent_id: r.parents.id,
        parent_email: r.parents.email, parent_first_name: r.parents.first_name ?? null,
        child_first_name: r.students?.first_name ?? null, target_date: meta.target,
      });
    }
    // Earliest-ending program first, so a family's ask names the class that
    // ended first; ties by program id for a stable pick.
    rows.sort((x, y) => (x.target_date < y.target_date ? -1 : x.target_date > y.target_date ? 1 : x.program_id < y.program_id ? -1 : 1));

    // Already asked this term (any program) = skip. The ledger key would stop
    // the send anyway; this also keeps us from creating ask rows for them.
    const terms = [...new Set(rows.map((r) => r.term))];
    if (terms.length > 0) {
    const { data: prior, error: priorErr } = await supabase
      .from("review_asks").select("term, family_email")
      .eq("automation_id", a.id).in("term", terms).not("asked_at", "is", null);
    if (priorErr) throw priorErr;
    const asked = new Set(((prior ?? []) as any[]).map((r) => `${r.term}|${r.family_email}`));

    const families = groupReviewFamilies(rows, (k) => skip.has(k))
      .filter((f) => !asked.has(`${f.term}|${f.key}`));

    for (const fam of families) {
      const copy = reviewCopyFor(a, fam.variant);
      if (!copy.subject || !copy.body) {
        console.error(`[lifecycle-automations-cron] review ask: no ${fam.variant} copy for automation ${a.id}, family skipped`);
        continue;
      }
      const { error: upErr } = await supabase.from("review_asks").upsert(
        fam.registrations.map((r) => ({
          organization_id: a.organization_id, automation_id: a.id, registration_id: r.registration_id,
          program_id: r.program_id, term: fam.term, family_email: fam.key, variant: r.variant,
        })),
        { onConflict: "automation_id,registration_id,term", ignoreDuplicates: true },
      );
      if (upErr) throw upErr;
      const { data: askRows, error: askErr } = await supabase
        .from("review_asks").select("id, registration_id")
        .eq("automation_id", a.id).eq("term", fam.term)
        .in("registration_id", fam.registrations.map((r) => r.registration_id));
      if (askErr) throw askErr;
      const ids = fam.registrations
        .map((r) => ((askRows ?? []) as any[]).find((x) => x.registration_id === r.registration_id)?.id as string | undefined)
        .filter((x): x is string => !!x);
      if (ids.length === 0) continue;
      const entry = makeReviewEntry({
        year: now.getUTCFullYear(), parentId: fam.parent_id, email: fam.email,
        parentFirstName: fam.parent_first_name, childFirstName: formatChildNameList(fam.child_first_names) || null,
        programName: fam.program_name, orgSlug: a.org.slug, nextTermAvailable,
        registrationId: fam.registrations[0].registration_id,
      });
      entry.context_key = reviewAskContextKey(fam.term, fam.email);
      entry.subject_template = copy.subject;
      entry.body_template = copy.body;
      entry.review_link_url = await reviewGoUrl(ids[0]);
      entry.review_ask_ids = ids;
      entry.review_ask_mark = "asked";
      out.push(entry);
    }
    } // terms.length > 0
  }

  // ── 1b. Review ask BATCHES (review_ask_batches): a one-off letter to a list
  // of families, each row one family with no registration. Due once the
  // batch's send_after has passed; runAutomation caps and paces these.
  const { data: batches, error: bErr } = await supabase
    .from("review_ask_batches")
    .select("id, label, send_after, subject, body, body_multi_child, sender_name, sender_local_part, reply_to, include_signature")
    .eq("automation_id", a.id)
    .eq("organization_id", a.organization_id)
    .lte("send_after", now.toISOString());
  if (bErr) throw bErr;
  const batchById = new Map<string, ReviewBatchRow>();
  for (const b of (batches ?? []) as ReviewBatchRow[]) batchById.set(b.id, b);
  // Read once, only when a batch email is built (asks here, reminders below).
  let orgSenderP: Promise<OrgBrand> | null = null;
  const orgSender = () => (orgSenderP ??= loadOrgBrand(supabase, a.organization_id));
  // Families held back this run because their batch's sender is unusable,
  // reported once per batch after both passes.
  const badSender = new Map<string, { batch: ReviewBatchRow; families: number }>();
  const fromFor = async (batch: ReviewBatchRow): Promise<string | null | "invalid"> => {
    const f = batchFrom(batch, await orgSender());
    if (f === "invalid") {
      const cur = badSender.get(batch.id) ?? { batch, families: 0 };
      cur.families += 1;
      badSender.set(batch.id, cur);
    }
    return f;
  };
  if (batchById.size > 0) {
    const { rows: pending, error: pendErr } = await readAllPages<any>(
      (after, limit) => {
        let q = supabase.from("review_asks")
          .select("id, term, family_email, parent_first_name, child_first_names, batch_id")
          .eq("automation_id", a.id)
          .in("batch_id", [...batchById.keys()])
          .is("asked_at", null);
        if (after) q = q.gt("id", after);
        return q.order("id", { ascending: true }).limit(limit);
      },
      (r) => r.id,
    );
    if (pendErr) throw new Error(`review ask batch: pending read failed: ${pendErr}`);
    for (const r of pending) {
      if (skip.has(r.family_email)) continue;
      const batch = batchById.get(r.batch_id)!;
      const from = await fromFor(batch);
      if (from === "invalid") continue;
      out.push(await makeBatchReviewEntry(a, batch, r, "asked", now, nextTermAvailable, from));
    }
  }

  // ── 2. The one reminder, N days after the ask, to families with no click.
  // Clicks only: nothing about how the family felt is read here.
  const remDays = a.reminder_days_after ?? 0;
  if (remDays >= 1) {
    const since = new Date(now.getTime() - (remDays + 5) * 86400000).toISOString();
    // Paged: a review ask batch puts a thousand-plus families in this window,
    // past PostgREST's 1000-row cap. Re-sorted by asked_at below, which is the
    // order the grouping relies on (a family's first row is its first ask).
    const { rows: openRows, error: oErr } = await readAllPages<any>(
      (after, limit) => {
        let q = supabase.from("review_asks")
          .select("id, term, family_email, variant, asked_at, reminded_at, first_clicked_at, program_id, registration_id, batch_id, parent_first_name, child_first_names, registrations ( parent_id, students ( first_name ), parents ( id, first_name, email ) ), programs ( curriculum ), review_ask_batches ( id, automation_id, label, send_after, subject, body, body_multi_child, sender_name, sender_local_part, reply_to, include_signature )")
          .eq("automation_id", a.id)
          .not("asked_at", "is", null)
          .gte("asked_at", since);
        if (after) q = q.gt("id", after);
        return q.order("id", { ascending: true }).limit(limit);
      },
      (r) => r.id,
    );
    if (oErr) throw new Error(`review ask reminder: read failed: ${oErr}`);
    const open = openRows.slice().sort((x, y) =>
      x.asked_at < y.asked_at ? -1 : x.asked_at > y.asked_at ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
    const byFamily = new Map<string, any[]>();
    for (const r of open) {
      const k = `${r.term}|${r.family_email}`;
      if (!byFamily.has(k)) byFamily.set(k, []);
      byFamily.get(k)!.push(r);
    }
    for (const rows of byFamily.values()) {
      if (rows.some((r) => r.first_clicked_at || r.reminded_at)) continue;
      const first = rows[0];
      if (skip.has(first.family_email)) continue;
      const target = plusDays(orgToday(a.org.timezone, new Date(first.asked_at)), remDays);
      if (!eveningDue(target, today, hour)) continue;
      // A batch ask (one row per family, no registration): the batch's copy and
      // sender, names from the row.
      if (first.batch_id) {
        const batch = first.review_ask_batches as (ReviewBatchRow & { automation_id: string }) | null;
        // The DB ties a row to its own automation's batch (composite FK); this
        // re-check keeps another automation's copy out even if that ever slips.
        if (!batch || batch.automation_id !== a.id) continue;
        const from = await fromFor(batch);
        if (from === "invalid") continue;
        out.push(await makeBatchReviewEntry(a, batch, first, "reminded", now, nextTermAvailable, from));
        continue;
      }
      const parent = first.registrations?.parents;
      if (!parent?.email) continue;
      const variant = rows.some((r) => r.variant === "standard") ? "standard" : "withdrawn";
      const copy = reviewCopyFor(a, variant);
      if (!copy.subject || !copy.body) continue;
      const names = [...new Set(rows.map((r) => r.registrations?.students?.first_name).filter(Boolean))] as string[];
      const entry = makeReviewEntry({
        year: now.getUTCFullYear(), parentId: parent.id, email: parent.email,
        parentFirstName: parent.first_name ?? null, childFirstName: formatChildNameList(names) || null,
        programName: first.programs?.curriculum ?? "", orgSlug: a.org.slug, nextTermAvailable,
        registrationId: first.registration_id,
      });
      entry.context_key = reviewReminderContextKey(first.term, first.family_email);
      entry.subject_template = reminderSubject(copy.subject);
      entry.body_template = copy.body;
      entry.review_link_url = await reviewGoUrl(first.id);
      entry.review_ask_ids = rows.map((r) => r.id);
      entry.review_ask_mark = "reminded";
      out.push(entry);
    }
  }
  for (const { batch, families } of badSender.values()) await reportBadBatchSender(supabase, a, batch, families);
  return out;
}

// ─── Camp day-one check-in (camps only, evening of the first camp day) ──────
// Template check_in_camp: days_after_first_session + applies 'camps'. N = 0 is
// 6 pm org-local on the camp's first date (derive_program_session_dates), sent
// that evening only (no next-morning catch-up: the copy says "reply tonight").
// One email per family per camp; siblings are named together.
async function resolveCampDayOneAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  if (!a.enabled_at) return [];
  const now = new Date();
  const today = orgToday(a.org.timezone, now);
  const hour = orgHour(a.org.timezone, now);
  const enabledDay = orgToday(a.org.timezone, new Date(a.enabled_at));
  const days = Math.max(0, pickNumber(a.timing_override?.days_after, a.template.default_timing?.days_after, 0));
  const nextTermAvailable = await hasFutureProgramsForOrg(supabase, a.organization_id);

  const { data: programs, error: pErr } = await supabase
    .from("programs")
    .select("id, curriculum, status, runs_own_registration, class_days, first_session_date, start_time, end_time, program_locations ( name )")
    .eq("organization_id", a.organization_id)
    .lte("first_session_date", today)
    .gte("first_session_date", plusDays(today, -(days + 14)));
  if (pErr) throw pErr;
  const due = new Map<string, any>();
  for (const p of (programs ?? []) as any[]) {
    if (PROGRAM_STATUSES_NOT_RUN.includes(p.status) || isPartnerRun(p) || !isCampProgram(p)) continue;
    const { data: sessions, error: dErr } = await supabase.rpc("derive_program_session_dates", { p_program_id: p.id });
    if (dErr) {
      console.error(`[lifecycle-automations-cron] camp day-one: derive_program_session_dates failed for program ${p.id}:`, dErr);
      continue;
    }
    const list = ((sessions ?? []) as string[]).slice().sort();
    if (list.length === 0) continue;
    const target = plusDays(list[0], days);
    if (target < enabledDay) continue; // forward-only: never a back-catalog blast on enable
    if (!eveningDue(target, today, hour, 0)) continue;
    due.set(p.id, { ...p, first_day: list[0] });
  }
  if (due.size === 0) return [];

  const { data: regs, error: rErr } = await supabase
    .from("registrations")
    .select("id, program_id, students!inner ( id, first_name ), parents!inner ( id, first_name, email )")
    .eq("organization_id", a.organization_id)
    .eq("status", "confirmed")
    .in("program_id", [...due.keys()]);
  if (rErr) throw rErr;

  const fams = new Map<string, { p: any; parent: any; names: string[]; kids: ChildRef[] }>();
  for (const r of (regs ?? []) as any[]) {
    if (!r.parents?.email) continue;
    const k = `${r.program_id}|${r.parents.id}`;
    let f = fams.get(k);
    if (!f) { f = { p: due.get(r.program_id), parent: r.parents, names: [], kids: [] }; fams.set(k, f); }
    if (r.students?.first_name && !f.names.includes(r.students.first_name)) f.names.push(r.students.first_name);
    f.kids.push(r.students);
  }
  return [...fams.values()].map(({ p, parent, names, kids }) => ({
    context_key: `program:${p.id}:parent:${parent.id}:check_in_camp`,
    parent_id: parent.id,
    parent_email: parent.email,
    parent_first_name: parent.first_name,
    child_first_name: formatChildNameList(names) || null,
    children: kids,
    program_name: p.curriculum ?? "camp",
    program_start_date: formatDate(p.first_day),
    program_end_date: "",
    program_time: timeClause(p.start_time, p.end_time, true),
    program_day: "",
    is_camp: true,
    location_name: p.program_locations?.name ?? "",
    abandoned_resume_url: "",
    age_turning: "",
    final_showcase_raw: "",
    mid_term_skills_raw: [],
    final_recap_skills_raw: [],
    arrival_instructions_raw: "",
    dismissal_instructions_raw: "",
    session_dates_raw: [],
    register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
    next_term_available: nextTermAvailable,
  }));
}

// ─── Abandoned registration ─────────────────────────────────────────────────
//
// A stale `pending` row is not proof of an abandoned signup: a parent who drops
// off at checkout and then comes back and registers properly leaves the first
// attempt behind forever, and this resolver used to mail those parents "you
// almost signed up" after they had already paid. The rule for telling a real
// abandonment from that leftover — and the reasoning behind matching per child
// on a normalised name rather than on student_id — lives in
// ./abandonedSuppression.ts, which is unit-tested there.
//
// Verified against prod before shipping: of 12 pending rows, 8 are leftovers
// this suppresses and 4 are genuine abandonments that still get the nudge.
async function resolveAbandonedAudience(supabase: SupabaseClient, a: AutomationRow): Promise<AudienceEntry[]> {
  const hours = pickNumber(a.timing_override?.hours_after_pending, a.template.default_timing?.hours_after_pending, 24);
  const cutoff = new Date(Date.now() - hours * 3600000).toISOString();
  const oldestAcceptable = new Date(Date.now() - 7 * 24 * 3600000).toISOString();

  // Don't chase pending registrations older than 7 days — those are rotten leads.
  const { data, error } = await supabase
    .from("registrations")
    .select(`
      id, parent_id, registered_at,
      students ( first_name ),
      parents ( id, first_name, email ),
      programs ( id, curriculum, program_locations ( name, parent_arrival_instructions, parent_dismissal_instructions ) ),
      camp_sessions ( id, curriculum_name, location_name )
    `)
    .eq("organization_id", a.organization_id)
    .eq("status", "pending")
    .lt("registered_at", cutoff)
    .gt("registered_at", oldestAcceptable);

  if (error) throw error;

  // Needs a reachable parent AND an offering to compare against. The offering
  // check drops nothing today (prod and staging both hold zero registrations
  // attached to neither a program nor a camp session) — it is here so that a
  // row we cannot match is never mailed on the assumption it is unfinished.
  const pending = (data ?? []).filter((r: any) => r.parents?.email && offeringIdOf(r));

  // Dormant-safe: no stale pending rows means no further queries. Most ticks
  // land here — every enabled org runs this daily and the window is usually
  // empty — so nothing below may execute before this return.
  if (pending.length === 0) return [];

  // Only needed to render the cross-sell block on an entry we are actually
  // going to build, so it sits below the dormant return rather than above it.
  const nextTermAvailable = await hasFutureProgramsForOrg(supabase, a.organization_id);

  // Which of these parents already resolved this offering? Scoped to the
  // parents actually in play (a handful) rather than the org's whole
  // registration history, so this stays cheap as a tenant grows.
  const parentIds = Array.from(new Set(pending.map((r: any) => r.parents.id)));
  const { data: resolvedRows, error: resolvedErr } = await supabase
    .from("registrations")
    .select("parent_id, program_id, camp_session_id, students ( first_name )")
    .eq("organization_id", a.organization_id)
    .in("parent_id", parentIds)
    .neq("status", "pending");

  // Fail CLOSED. If we cannot prove who already converted we must not guess:
  // sending is the irreversible half, and a wrongly-sent "you never finished"
  // to a family that paid is exactly the damage this resolver exists to avoid.
  // Throwing skips this automation for the tick and the cron retries.
  if (resolvedErr) throw resolvedErr;

  const resolvedIndex = buildResolvedIndex(resolvedRows ?? []);

  return pending
    .filter((r: any) => isGenuinelyAbandoned(r, resolvedIndex))
    .map((r: any) => ({
      context_key: `registration:${r.id}`,
      parent_id: r.parents.id,
      parent_email: r.parents.email,
      parent_first_name: r.parents.first_name,
      child_first_name: r.students?.first_name ?? null,
      program_name: r.programs?.curriculum ?? r.camp_sessions?.curriculum_name ?? "your program",
      program_start_date: "",
      program_end_date: "",
      location_name: r.programs?.program_locations?.name ?? r.camp_sessions?.location_name ?? "",
      // "FINISH REGISTERING →" HAS TO LAND SOMEWHERE. Until 2026-09-09 this was
      // `/register?resume_reg=<registration id>`, and:
      //
      //   * NOTHING in the codebase reads `resume_reg`. The resume route the old
      //     comment here was waiting on ("when the resume route ships, the URL
      //     pattern doesn't change") was never built.
      //   * Register.jsx bounces any visit without `?program=` straight back to
      //     the catalog - deliberately, because browser-back from Stripe strips
      //     the query string.
      //
      // So the recovery email - the one mechanism whose entire job is bringing a
      // family back to the checkout they abandoned - dropped them at the top of
      // the class list with nothing filled in and no clue which class they had
      // been signing up for. 36 of these went out between 2026-06-07 and
      // 2026-09-01 before anyone opened the link.
      //
      // A REGISTRATION ID MUST NOT BE THE CREDENTIAL. Resuming properly means
      // rehydrating a child's name, birth date, allergies and emergency contacts,
      // and a bare row id in an email link would hand all of that to anyone who
      // has the URL. That is why the waitlist flow mints waitlist_invite_token
      // rather than passing its row id. Real resume is a token feature; it is not
      // this fix, and the id is dropped here rather than left implying otherwise.
      //
      // Program vs camp, and every not-a-usable-id case, live in
      // ./abandonedResumeUrl.ts so they have tests rather than a hope - same
      // arrangement as abandonedSuppression beside it.
      abandoned_resume_url: abandonedResumeUrl(PUBLIC_SITE_URL, a.org.slug, r),
      age_turning: "",
      final_showcase_raw: "",
      mid_term_skills_raw: [],
      final_recap_skills_raw: [],
      arrival_instructions_raw: "",
      dismissal_instructions_raw: "",
      session_dates_raw: [],
      register_url: `${PUBLIC_SITE_URL}/${a.org.slug}/register`,
      next_term_available: nextTermAvailable,
    }));
}

// ───────────────────────────────────────────────────────────────────────────
// Token rendering + HTML shell
// ───────────────────────────────────────────────────────────────────────────

// ─── No-school day heads-up (afterschool; parents + assigned instructor) ─────
//
// CALENDAR-anchored, unlike the other resolvers. Reads the org's
// district_calendars, groups each district's no_school_dates into "closure
// periods" (consecutive dates, bridging weekends so a whole winter break is one
// period), and fires `days_before` a period's first day. It iterates the org's
// afterschool programs and, for each, resolves the applicable closures through
// the SAME canonical matcher derive_program_session_dates uses —
// matching_district_calendars (structured district_id + districts.calendar_key +
// legacy free-text, unioned) — so a closure can never be subtracted from a
// program's sessions yet miss this reminder. A program is in scope when its term
// maps to a school_year, it meets on a real weekday, and it isn't draft/cancelled.
// Its confirmed families + confirmed instructor get the heads-up.
//
// FORWARD-ONLY (no on-enable back-catalog blast): a period fires only when its
// natural send day (start − days_before) is on/after the automation's enabled_at
// AND on/before today. So toggling the automation on can never retroactively
// email families about a closure whose send window already opened — mirrors the
// review_request enabled_at gate. Without enabled_at we send nothing.
//
// Idempotency + stability: context_key embeds the period's TRUE start (grouped
// over the full calendar, NOT a today-truncated slice), so a multi-day break
// keeps ONE stable key across the whole send window and is emailed exactly once —
// never re-sent each day the break is in progress. The firing window stays open
// from (start − days) through the period end, so a delayed/missed cron still
// catches up (and dedup prevents a double-send).
//
// Dormant-safe: on a day with no closure in a send window, this returns [] after
// cheap reads. Instructor sends stay silent until program_assignments has
// confirmed rows (out of term it is empty).
//
// Pure date logic (junk-date guarding, weekend-bridging grouping, term mapping,
// date formatting) lives in ./noSchoolDates.ts and is unit-tested there.

const NSD_WEEKDAY_SET = new Set(["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]);

async function resolveNoSchoolDayAudience(
  supabase: SupabaseClient,
  a: AutomationRow,
): Promise<AudienceEntry[]> {
  const days = pickNumber(a.timing_override?.days_before, a.template.default_timing?.days_before, 7);
  const today = new Date().toISOString().slice(0, 10);
  // Forward-only gate: no enabled_at ⇒ never fire (prevents any send the instant
  // the automation is first toggled on). enabled_at is stamped on OFF→ON.
  const enabledDay = a.enabled_at ? a.enabled_at.slice(0, 10) : null;
  if (!enabledDay) return [];

  // All AFTERSCHOOL programs for the org. This used to be every row in the table,
  // on the reasoning that camps lived in camp_sessions - no longer true since
  // 2026-09-25, when a camp became a program with class_days set. A camp must be
  // excluded here: it IGNORES the district calendar by design (school being out
  // is the reason a winter camp runs), so its days are real sessions. Without
  // this filter a WI27 camp is in scope - termToSchoolYear("WI27") is non-null -
  // and the break dates landing on its day_of_week would tell confirmed families
  // "your class will not meet then" on days camp is running, and tell the
  // assigned instructor "You are off that day" for a day they are being paid for.
  const { data: progs, error: progErr } = await supabase
    .from("programs")
    .select("id, curriculum, term, day_of_week, class_days, first_session_date, program_location_id, status, runs_own_registration, program_locations!inner ( name )")
    .eq("organization_id", a.organization_id);
  if (progErr) throw progErr;

  const DEAD_STATUSES = new Set(["draft", "cancelled", "canceled", "archived", "deleted"]);
  const relevantProgs = (progs ?? []).filter((p: any) =>
    !isCampProgram(p) &&
    termToSchoolYear(p.term) !== null &&
    !DEAD_STATUSES.has((p.status ?? "").toLowerCase()) &&
    p.first_session_date &&
    NSD_WEEKDAY_SET.has(String(p.day_of_week ?? "").toLowerCase()),
  );
  if (relevantProgs.length === 0) return [];

  const entries: AudienceEntry[] = [];

  // Calendars per (location, term) via the canonical matcher, cached so N
  // programs that share a school+term cost ONE RPC (structured district_id +
  // calendar_key + free-text, unioned — usually one calendar). Cached as the
  // RAW rows (not pre-merged dates) because early-release exceptions are
  // weekday-specific per program, so that filtering happens per-program below
  // while the RPC itself still only runs once per location+term.
  const calendarsCache = new Map<string, any[]>();
  async function calendarsFor(locationId: string, term: string): Promise<any[]> {
    const key = `${locationId}|${term}`;
    const cached = calendarsCache.get(key);
    if (cached) return cached;
    let rows: any[] = [];
    try {
      const { data: cals } = await supabase.rpc("matching_district_calendars", {
        p_org_id: a.organization_id, p_location_id: locationId, p_term: term,
      });
      rows = (cals ?? []) as any[];
    } catch (e) {
      console.error(`[lifecycle-automations-cron] matching_district_calendars failed for location ${locationId} term ${term}:`, e);
    }
    calendarsCache.set(key, rows);
    return rows;
  }

  // Merges no_school_dates (unconditional) + early-release EXCEPTIONS for this
  // program's weekday (skipping any weekday that's consistently early-release
  // all year for a calendar — district_calendars.consistent_early_release_weekdays,
  // the same cached classification derive_program_session_dates reads via
  // resolve_district_early_release_exceptions — that's the location's normal
  // schedule, not a closure). Keeps this reminder from disagreeing with what
  // derive actually skipped. Then validates/de-junks/sorts/dedupes as before.
  // Floor 2000-01-01 keeps past dates so an in-progress break still groups to
  // its TRUE start (guards the real "0027-01-12" prod typo).
  function closuresForProgram(calendars: any[], firstSessionDate: string): { iso: string; reason: string }[] {
    const weekday = nsdWeekdayLower(firstSessionDate); // programs meet on one fixed weekday
    const weekdayNum = nsdDate(firstSessionDate).getUTCDay();
    const merged: unknown[] = [];
    for (const c of calendars) {
      if (Array.isArray(c.no_school_dates)) merged.push(...c.no_school_dates);
      const consistentWeekdays: number[] = Array.isArray(c.consistent_early_release_weekdays)
        ? c.consistent_early_release_weekdays
        : [];
      if (consistentWeekdays.includes(weekdayNum)) continue; // normal schedule here, not a closure
      if (Array.isArray(c.early_release_dates)) {
        for (const er of c.early_release_dates) {
          if (typeof er?.date === "string" && nsdWeekdayLower(er.date) === weekday) {
            merged.push({ date: er.date, reason: (typeof er?.reason === "string" && er.reason.trim()) || "Early release" });
          }
        }
      }
    }
    return cleanNoSchoolDates(merged, "2000-01-01");
  }

  // Run bounds (derive already skips closures) computed once per program. A derive
  // failure skips that program (fail-safe: never email without knowing the run).
  const sessionsByProg = new Map<string, string[]>();

  for (const p of relevantProgs as any[]) {
    const calendars = await calendarsFor(p.program_location_id, p.term);
    const clean = closuresForProgram(calendars, p.first_session_date);
    if (clean.length === 0) continue;
    const periods = toClosurePeriods(clean);

    // A period fires while today is in [start − days, end] AND its send day is on/
    // after enabled_at (forward-only). Stable key + this window ⇒ exactly one send
    // per closure, with catch-up if the cron was delayed. (periodFires is unit-tested.)
    const firing = periods.filter((pd) => periodFires(pd.startIso, pd.endIso, today, days, enabledDay));
    if (firing.length === 0) continue;

    if (!sessionsByProg.has(p.id)) {
      try {
        const { data: s } = await supabase.rpc("derive_program_session_dates", { p_program_id: p.id });
        sessionsByProg.set(p.id, (s as string[] | null) ?? []);
      } catch (e) {
        console.error(`[lifecycle-automations-cron] derive_program_session_dates failed for program ${p.id}:`, e);
        sessionsByProg.set(p.id, []);
      }
    }
    const sessions = sessionsByProg.get(p.id) ?? [];
    if (sessions.length === 0) continue;
    const lastMeeting = sessions[sessions.length - 1];
    const dow = String(p.day_of_week).toLowerCase();
    // derive IS the schedule, so a date it still returns as a meeting is a day
    // this class RUNS, and the reminder must never call it a closure. Two real
    // cases the calendar alone cannot see: a class with an early-release time set
    // still meets (shorter) on an occasional early-release day, and a camp does
    // not follow the school calendar at all. Deferring to derive keeps ONE answer
    // to "does this class meet on this date" rather than leaving the reminder a
    // second opinion of its own to drift from the schedule families are shown.
    const meetingDays = new Set(sessions);

    for (const period of firing) {
      // The closure dates that would have been THIS program's class days — only
      // ones still in the future (never list a day that has already passed) and
      // inside the program's run. Lower bound is the program's INTENDED start
      // (first_session_date), not derive's first meeting: a closure landing on the
      // very first session is skipped BY derive, so anchoring on derive[0] would
      // drop exactly the case that matters most (a cancelled week-1 class).
      const affected = period.dates.filter((d) =>
        nsdWeekdayLower(d.iso) === dow && d.iso >= today && d.iso >= p.first_session_date && d.iso <= lastMeeting &&
        !meetingDays.has(d.iso),
      );
      if (affected.length === 0) continue;

        const datesDisplay = formatDateList(affected.map((d) => d.iso));
        const reasons = Array.from(new Set(affected.map((d) => d.reason).filter(Boolean)));
        const reasonDisplay = reasons.length > 0 ? reasons.join(" / ") : undefined;
        const programName = p.curriculum ?? "your program";
        const locationName = p.program_locations?.name ?? "";

        const base = {
          program_name: programName,
          program_start_date: "",
          program_end_date: "",
          location_name: locationName,
          abandoned_resume_url: "",
          age_turning: "",
          final_showcase_raw: "",
          mid_term_skills_raw: [] as string[],
          final_recap_skills_raw: [] as string[],
          arrival_instructions_raw: "",
          dismissal_instructions_raw: "",
          session_dates_raw: [] as string[],
          register_url: "",
          next_term_available: false,
          no_school_dates_display: datesDisplay,
          no_school_reason: reasonDisplay,
        };

        // Parents — confirmed registrations for this program. One heads-up per
        // parent per program per closure (program-centric copy, no child name),
        // so a parent with two kids in the same class isn't emailed twice.
        //
        // Partner-run rosters skip the PARENT half only, and skip it before the
        // query rather than after: the partner tells its own families about a
        // closure. The instructor half below still runs, because our instructor
        // is ours either way and still needs to know the school is closed.
        if (!isPartnerRun(p)) {
          const { data: regs, error: regErr } = await supabase
            .from("registrations")
            .select("students!inner ( id, first_name ), parents!inner ( id, first_name, email )")
            .eq("organization_id", a.organization_id)
            .eq("program_id", p.id)
            .eq("status", "confirmed");
          if (regErr) throw regErr;
          const kidsByParent = new Map<string, ChildRef[]>();
          for (const r of (regs ?? []) as any[]) {
            const par = r.parents;
            if (!par?.email) continue;
            const known = kidsByParent.get(par.id);
            if (known) { known.push(r.students); continue; }
            const kids: ChildRef[] = [r.students];
            kidsByParent.set(par.id, kids);
            entries.push({
              ...base,
              context_key: `noschool:${period.startIso}:program:${p.id}:parent:${par.id}`,
              parent_id: par.id,
              parent_email: par.email,
              parent_first_name: par.first_name ?? null,
              child_first_name: null,
              children: kids,
              recipient_role: "parent",
            });
          }
        }

        // Instructor(s) — assigned + locked in via program_assignments, the single
        // source of truth. 'confirmed' = the instructor accepted the offer
        // (respond-to-assignment sets it); a still-'published' offer might yet be
        // declined, so we don't pre-notify those. instructors.email is NOT NULL, so
        // no null-email path. Armed-but-silent for J2S until FA26 scheduling writes
        // confirmed assignments. (No denormalized programs.instructor_email fallback:
        // it's empty in every environment and the legacy path risks a cross-day
        // double-send under a different context_key.)
        const { data: assigns, error: asgErr } = await supabase
          .from("program_assignments")
          .select("instructor:instructors ( id, first_name, email )")
          .eq("program_id", p.id)
          .in("status", ["confirmed"]);
        if (asgErr) throw asgErr;
        const seenInstr = new Set<string>();
        for (const asg of (assigns ?? []) as any[]) {
          const ins = asg.instructor;
          if (!ins?.email || seenInstr.has(ins.id)) continue;
          seenInstr.add(ins.id);
          entries.push({
            ...base,
            context_key: `noschool:${period.startIso}:program:${p.id}:instructor:${ins.id}`,
            parent_id: null,
            parent_email: ins.email,
            parent_first_name: ins.first_name ?? null,
            child_first_name: null,
            recipient_role: "instructor",
            subject_template: NO_SCHOOL_INSTRUCTOR_SUBJECT,
            body_template: NO_SCHOOL_INSTRUCTOR_BODY,
          });
        }
      }
    }

  return entries;
}

function buildTokens(entry: AudienceEntry, brand: OrgBrand): Record<string, string> {
  return {
    first_name: (entry.parent_first_name?.trim() || "there"),
    child_first_name: (entry.child_first_name?.trim() || "your child"),
    org_name: brand.org_name,
    // In body context, strip the " @ Org" suffix that the From header uses.
    // "Jessica @ Journey to STEAM" → "Jessica" — natural in a sign-off.
    // Mirrors the convention in marketing-touchpoint-send/index.ts.
    sender_name: senderNameForBody(brand.sender_name) || brand.org_name,
    program_name: entry.program_name,
    program_start_date: entry.program_start_date,
    program_end_date: entry.program_end_date,
    // Clean time range ("9:00 AM – 12:00 PM"), empty when unknown. The welcome
    // copy wraps it — "starts {{program_start_date}} ({{program_time}})" — and
    // renderTokens strips the bare " ()" left when it's empty.
    program_time: entry.program_time ?? "",
    // Recurring class day, already plural ("Wednesdays"). "" for camps, which
    // run every weekday — renderTokens collapses a wrapped empty token.
    program_day: entry.program_day ?? "",
    location_name: entry.location_name,
    age_turning: entry.age_turning,
    abandoned_resume_url: entry.abandoned_resume_url,
    final_showcase_block: buildShowcaseBlock(entry.final_showcase_raw, brand),
    mid_term_skills_block: buildSkillsBlock(entry.mid_term_skills_raw, brand, "What they have been working on"),
    final_recap_skills_block: buildSkillsBlock(entry.final_recap_skills_raw, brand, "What they covered"),
    arrival_dismissal_block: buildArrivalDismissalBlock(entry.arrival_instructions_raw, entry.dismissal_instructions_raw, brand),
    session_dates_block: buildSessionDatesBlock(entry.session_dates_raw, brand, entry.program_day ?? "", !entry.is_camp),
    register_url: entry.register_url,
    next_term_link_block: buildNextTermLinkBlock(entry.next_term_available, entry.register_url, brand),
    // no_school_day tokens — "" for every other template (they never set these),
    // so including them here is harmless for existing automations.
    no_school_dates: entry.no_school_dates_display ?? "",
    no_school_reason: entry.no_school_reason?.trim() || "a no-school day",
    // review_request's star links (Phase 2, ops manual section 10) — "" for
    // every other template, same as the no_school_day tokens above.
    review_rate_url_1: entry.review_rate_url_1 ?? "",
    review_rate_url_2: entry.review_rate_url_2 ?? "",
    review_rate_url_3: entry.review_rate_url_3 ?? "",
    review_rate_url_4: entry.review_rate_url_4 ?? "",
    review_rate_url_5: entry.review_rate_url_5 ?? "",
    // The review ask's one Google button (tracked). "" elsewhere.
    review_link_url: entry.review_link_url ?? "",
    // class_photos - "" for every other template.
    photos_url: entry.photos_url ?? "",
    photo_count: entry.photo_count ?? "",
    // final_class_photo - "" for every other template.
    last_class_date: entry.last_class_date ?? "",
    instructor_portal_url: entry.instructor_portal_url ?? "",
    // installment_reminder - "" for every other template.
    charge_date: entry.charge_date ?? "",
    installment_label: entry.installment_label ?? "",
    // interest_camps_open - "" for every other template.
    camp_kinds: entry.camp_kinds ?? "",
    camp_list_block: buildCampListBlock(entry.camp_list, brand),
  };
}

// The camps in a "Camps you asked about" email: one card per camp with its name,
// where, which days, what time, and its own sign-up link. "" when there are no
// camps (every other template), so the token can never leave an empty box.
function buildCampListBlock(camps: NotifyCampLine[] | null | undefined, brand: OrgBrand): string {
  if (!camps || camps.length === 0) return "";
  const join = (parts: (string | undefined)[]) =>
    parts.filter((s): s is string => !!s && !!s.trim()).map((s) => escapeHtml(s.trim())).join(" &middot; ");
  const cards = camps.map((c) => {
    const who = join([c.ages, c.location]);
    const when = join([c.when, c.time]);
    const desc = c.description?.trim()
      ? `<p style="margin:10px 0 0;color:#1A1530;font-size:14px;line-height:1.6;">${escapeHtml(c.description.trim())}</p>`
      : "";
    const early = c.early_bird?.trim()
      ? `<p style="margin:12px 0 0;font-size:13px;font-weight:700;color:${brand.primary_color};">★ ${escapeHtml(c.early_bird.trim())}</p>`
      : "";
    const button = c.url
      ? `<p style="margin:14px 0 0;"><a href="${escapeHtml(c.url)}" style="display:inline-block;padding:11px 22px;border-radius:8px;background:${brand.primary_color};color:#ffffff;font-weight:600;text-decoration:none;">Save my spot</a></p>`
      : "";
    return `<div style="background:#f5f4ee;padding:18px 20px;margin:0 0 14px;border-radius:8px;border-left:4px solid ${brand.primary_color};">`
      + `<p style="margin:0 0 4px;font-weight:700;color:#1A1530;font-size:17px;line-height:1.3;">${escapeHtml(c.name)}</p>`
      + (who ? `<p style="margin:0;color:#4a4560;font-size:14px;line-height:1.5;">${who}</p>` : "")
      + (when ? `<p style="margin:0;color:#4a4560;font-size:14px;line-height:1.5;">${when}</p>` : "")
      + desc + early + button + `</div>`;
  }).join("");
  return `<div style="margin:18px 0;">${cards}</div>`;
}

// Build a "What they have been working on" / "What they covered" block from
// curricula.mid_term_skills or curricula.final_recap_skills. Returns empty
// string when the curriculum hasn't been uploaded or has no skills set, so
// templates can include the token unconditionally without producing an
// awkward empty header. Uses brand.primary_color for the left border.
function buildSkillsBlock(skills: string[] | null | undefined, brand: OrgBrand, headerText: string): string {
  if (!skills || skills.length === 0) return "";
  const items = skills
    .filter((s) => typeof s === "string" && s.trim().length > 0)
    .map((s) => `<li style="margin-bottom:4px;">${escapeHtml(s.trim())}</li>`)
    .join("");
  if (!items) return "";
  return `<div style="background:#f5f4ee;padding:16px 20px;margin:16px 0;border-radius:6px;border-left:3px solid ${brand.primary_color};"><p style="margin:0 0 10px;font-weight:700;color:#1A1530;">${escapeHtml(headerText)}:</p><ul style="margin:0;padding-left:20px;color:#1A1530;line-height:1.6;">${items}</ul></div>`;
}

// Auto-detect cross-sell link block. Renders only when the org has at least one
// future program/camp starting more than 14 days out (caught at audience-resolve
// time via hasFutureProgramsForOrg). Empty string otherwise — tenants without
// upcoming programs don't get a dead link. Multi-tenant safe — uses brand.primary_color.
function buildNextTermLinkBlock(available: boolean, registerUrl: string, brand: OrgBrand): string {
  if (!available || !registerUrl) return "";
  return `<p style="margin-top:24px;padding-top:16px;border-top:1px solid #ede9fe;font-size:14px;color:#1A1530;">Looking ahead? <a href="${registerUrl}" style="color:${brand.primary_color};font-weight:600;text-decoration:none;">See what&apos;s coming next &rarr;</a></p>`;
}

function senderNameForBody(senderName: string): string {
  if (!senderName) return "";
  return senderName.split(" @ ")[0].trim();
}

// Tokens whose values are already valid HTML — must NOT be re-escaped during
// substitution (otherwise <p> renders as &lt;p&gt; in the parent's email).
// Mirrors the pattern in marketing-touchpoint-send/index.ts.
const PRE_RENDERED_HTML_TOKENS = new Set(["final_showcase_block", "mid_term_skills_block", "final_recap_skills_block", "arrival_dismissal_block", "session_dates_block", "next_term_link_block", "registration_summary_block", "camp_list_block"]);

// Build the upcoming-session-dates block from derive_program_session_dates
// output. Renders the program's session count + first/last dates as a tight
// summary parents can scan. Empty when there are no dates (camps, or
// afterschool programs whose session list hasn't been derived yet).
function buildSessionDatesBlock(sessions: string[] | null | undefined, brand: OrgBrand, dayLabel = "", weekly = true): string {
  if (!sessions || sessions.length === 0) return "";
  const valid = sessions.filter((s) => typeof s === "string" && s.trim().length > 0);
  if (valid.length === 0) return "";
  const count = valid.length;
  const labelStyle = `margin:0 0 4px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:${brand.primary_color};`;
  const textStyle = "margin:0;color:#1A1530;font-size:14px;line-height:1.55;";
  if (count === 1) {
    const only = escapeHtml(`One session, on ${formatDate(valid[0])}.`);
    return `<div style="background:#f5f4ee;padding:14px 18px;margin:16px 0;border-radius:6px;border-left:3px solid ${brand.primary_color};"><p style="${labelStyle}">Schedule</p><p style="${textStyle}">${only}</p></div>`;
  }
  // List every session date so parents see exactly which days their child has
  // class (derive_program_session_dates already honors district/location
  // closures, so gaps are real). Count line + the dates — no "starting X ending
  // Y" summary, which would just repeat the first and last dates in the list.
  // Name the recurring day when we know it ("12 weekly sessions, on Wednesdays:").
  // It is the one thing a parent joining mid-term can't infer from a date list,
  // and the block already handles being empty, so an unknown day degrades to the
  // original wording instead of leaving a dangling word in the sentence.
  // "weekly" is a claim about cadence, and a camp's ten days are not weekly. A
  // camp also has no single recurring day to name, so it takes the bare count.
  const cadence = weekly ? "weekly sessions" : "sessions";
  const header = escapeHtml(dayLabel ? `${count} ${cadence}, on ${dayLabel}:` : `${count} ${cadence}:`);
  const dates = escapeHtml(valid.map(formatDateShort).join(", "));
  return `<div style="background:#f5f4ee;padding:14px 18px;margin:16px 0;border-radius:6px;border-left:3px solid ${brand.primary_color};"><p style="${labelStyle}">Schedule</p><p style="${textStyle}margin-bottom:4px;font-weight:700;">${header}</p><p style="${textStyle}">${dates}</p></div>`;
}

// Build the "Arrival" / "Dismissal" location-instructions block. Renders
// either or both labeled sections when populated, empty string when both
// are null/empty. Source: program_locations.arrival_instructions and
// dismissal_instructions — pulled in welcome_camp + welcome_afterschool
// resolvers via the location join.
function buildArrivalDismissalBlock(arrival: string | null | undefined, dismissal: string | null | undefined, brand: OrgBrand): string {
  const a = typeof arrival === "string" ? arrival.trim() : "";
  const d = typeof dismissal === "string" ? dismissal.trim() : "";
  if (!a && !d) return "";
  const labelStyle = `margin:0 0 4px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:${brand.primary_color};`;
  const textStyle = "margin:0;color:#1A1530;font-size:14px;line-height:1.55;";
  const arrivalSection = a ? `<p style="${labelStyle}">Arrival</p><p style="${textStyle}${d ? "margin-bottom:12px;" : ""}">${escapeHtml(a)}</p>` : "";
  const dismissalSection = d ? `<p style="${labelStyle}">Dismissal</p><p style="${textStyle}">${escapeHtml(d)}</p>` : "";
  return `<div style="background:#f5f4ee;padding:14px 18px;margin:16px 0;border-radius:6px;border-left:3px solid ${brand.primary_color};">${arrivalSection}${dismissalSection}</div>`;
}

// THE one rule for "enrops must not email this program's FAMILIES".
//
// A partner-run program (programs.runs_own_registration = true) is a roster we
// hold for attendance and payroll only. The PARTNER owns registration and owns
// parent communication - OES reaches its families through SchoolBuddy, Camas
// Community Education emails its own families the week before a class starts.
// Because those rosters are IMPORTED rather than booked through checkout, the
// parent rows carry placeholder `@import.local` addresses.
//
// The flag was NOT new to the backend - three edge paths already honored it,
// and this helper deliberately matches the spelling they use:
//   - create-registration and join-waitlist both guard with
//     `x.runs_own_registration === true` on a row already in hand (same shape
//     as here, which is why this is `=== true` and not a truthiness check)
//   - the partner_roster resolver in THIS file filters query-side with
//     `.eq("runs_own_registration", false)` because it queries `programs`
//     directly
// Query-side is the better spelling when you own the query, but it cannot serve
// the birthday resolver: there the embed is deliberately NOT `!inner` so CAMP
// registrations (programs = null) still count, and an `.eq()` on the embedded
// column would silently drop them. One JS predicate across all six family
// resolvers beats a mix, so the rule is named once here.
//
// What was missing was any check in the LIFECYCLE resolvers, so the cron mailed
// these families anyway: 22 welcome emails to OES families nobody intended to
// contact, all bounced, on the same Resend domain that mails real families.
// Zellerbach was a near-miss only because it has 0 registrations, not because
// it was protected.
//
// NOT applied to INSTRUCTOR sends. A partner running its own registration
// changes nothing about our instructor still teaching the class and still
// needing to hear that the school is closed on a given day.
//
// Camps are the untouched twin: camp_sessions has its own
// runs_own_registration and the camp resolvers do not check it yet. Dormant
// while camps are out of season - fix it when camps come back.
function isPartnerRun(program: { runs_own_registration?: boolean | null } | null | undefined): boolean {
  return program?.runs_own_registration === true;
}

// Auto-detect helper. Returns true when the org has at least one program OR
// camp_session starting more than 14 days from today — i.e. a real "next term"
// to point at. The 14-day cutoff filters out the very camp/program a Welcome
// is currently announcing, so welcome_camp for a camp starting in 7 days
// doesn't promote that same camp as "what's next."
async function hasFutureProgramsForOrg(supabase: SupabaseClient, orgId: string): Promise<boolean> {
  const futureCutoff = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const { data: futureProgram } = await supabase
    .from("programs")
    .select("id")
    .eq("organization_id", orgId)
    // Published only. A DRAFT is invisible on the public catalog (Home.jsx filters
    // status='open'), so counting one here promises families a "next term" whose
    // only class they cannot see or book. Newly reachable in volume from
    // 2026-08-08: the lean quick builder can now save drafts, and the intended
    // use is ~25 of them up front before any are published.
    .eq("status", "open")
    .gt("first_session_date", futureCutoff)
    .limit(1)
    .maybeSingle();
  if (futureProgram) return true;
  const { data: futureCamp } = await supabase
    .from("camp_sessions")
    .select("id")
    .eq("organization_id", orgId)
    .gt("starts_on", futureCutoff)
    .limit(1)
    .maybeSingle();
  return !!futureCamp;
}

// Render {{tokens}} in a template string. Plain-text tokens get HTML-escaped
// so <, >, " stay safe in body text + href attribute context. HTML-pre-rendered
// tokens (e.g. {{final_showcase_block}}) are passed through verbatim.
// A SUBJECT is a plain-text mail header, not HTML: nothing decodes entities in
// it, so escaping put a literal "&amp;" in the inbox for any class named "A & B".
// Same token rules as the body, minus the escaping.
function renderSubject(template: string, tokens: Record<string, string>): string {
  return renderTokens(template, tokens, { plainText: true });
}

function renderTokens(template: string, tokens: Record<string, string>, opts: { plainText?: boolean } = {}): string {
  // First, collapse a token wrapped in parens for optional display — e.g. the
  // welcome "starts {{program_start_date}} ({{program_time}})" — when that token
  // is known-but-empty (a camp/program with no start/end time): drop the whole
  // " (…)" group so the sentence reads cleanly. This is keyed to the {{token}}
  // PLACEHOLDER in the template, so it never touches a literal "()" that a token
  // VALUE might contain — e.g. a curriculum showcase mentioning setup()/loop().
  // Unknown tokens (undefined) are left alone so they stay visible below.
  const collapsed = template.replace(/ ?\(\s*\{\{(\w+)\}\}\s*\)/g, (whole, key) => {
    return tokens[key] === "" ? "" : whole;
  });
  return collapsed.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    const v = tokens[key];
    if (v == null) return match; // leave unknown tokens in place for visibility
    if (PRE_RENDERED_HTML_TOKENS.has(key)) return v;
    return opts.plainText ? v : htmlEscapeSafe(v);
  });
}

// Build the optional "On the final day:" showcase block from curricula.final_showcase.
// Returns empty string when the curriculum doesn't define one — operators
// can keep {{final_showcase_block}} in the body for ALL camps; it just
// silently vanishes for the ones that don't have a showcase.
function buildShowcaseBlock(finalShowcase: string | null | undefined, brand: OrgBrand): string {
  if (!finalShowcase || !finalShowcase.trim()) return "";
  const safe = escapeHtml(finalShowcase.trim());
  return `<div style="background:#f5f4ee;border-left:3px solid ${brand.primary_color};padding:12px 16px;margin:16px 0;border-radius:0 6px 6px 0;"><strong>On the final day:</strong> ${safe}</div>`;
}

// Escape characters that can break HTML in either text or attribute context.
// Single quote left alone — modern HTML allows it raw in double-quoted attrs.
function htmlEscapeSafe(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Builds the per-recipient unsubscribe URL with an HMAC-signed token, verified
// by the shared marketing-unsubscribe edge function before it inserts a
// suppression row (a leaked URL pattern can't unsubscribe arbitrary addresses).
// Ported verbatim from marketing-send so the same secret + endpoint verify it.
// Returns "" when the secret isn't configured — the caller then omits the link
// rather than rendering a broken one.
async function computeUnsubscribeUrl(email: string, orgId: string): Promise<string> {
  if (!UNSUBSCRIBE_SECRET) return "";
  const lowered = email.toLowerCase();
  const token = await hmacToken(lowered, orgId);
  const params = new URLSearchParams({ email: lowered, org: orgId, t: token });
  return `${UNSUBSCRIBE_ENDPOINT}?${params.toString()}`;
}

async function hmacToken(email: string, orgId: string): Promise<string> {
  return hmacBase64Url(UNSUBSCRIBE_SECRET, `${email}:${orgId}`);
}

// Five "how did we do" star links for ONE registration — review-rate verifies
// the same HMAC over the same `${registrationId}:${orgId}:${score}` message
// (see its index.ts). A SEPARATE token per score, not one token shared across
// all 5: the score is part of the signed message specifically so that editing
// `score=` in a URL (or forwarding one star's link) can't submit a different,
// still-"valid" rating for this registration — the signature only verifies
// for the exact score it was minted for. Empty strings (not thrown) when
// either the secret isn't configured or there's no registration to score
// against — the contact anchor of this same automation has no registration_id
// at all (see resolveReviewRequestAudience), and a template that doesn't
// reference these tokens is completely unaffected either way.
async function buildReviewRateUrls(registrationId: string | null, orgId: string): Promise<Record<1 | 2 | 3 | 4 | 5, string>> {
  const empty = { 1: "", 2: "", 3: "", 4: "", 5: "" } as Record<1 | 2 | 3 | 4 | 5, string>;
  if (!registrationId || !REVIEW_RATE_SECRET) return empty;
  const out = { ...empty };
  for (const score of [1, 2, 3, 4, 5] as const) {
    const token = await hmacBase64Url(REVIEW_RATE_SECRET, `${registrationId}:${orgId}:${score}`);
    const params = new URLSearchParams({ r: registrationId, org: orgId, t: token, score: String(score) });
    out[score] = `${REVIEW_RATE_ENDPOINT}?${params.toString()}`;
  }
  return out;
}

// unsubscribeUrl is "" for informational sends (welcome/recaps/birthday) — the
// footer then renders EXACTLY as before, so those emails are byte-for-byte
// unchanged. It's non-empty only for promotional (marketing) sends, adding a
// CAN-SPAM unsubscribe line under the footer credit.
// `surface` is the platform-attribution surface for this send (see
// _shared/platformFooter.ts). null renders NO line, which is what instructor
// automations get — the checklist scopes the line to parents and partners — so
// those emails stay byte-for-byte unchanged.
function wrapInShell(innerBody: string, brand: OrgBrand, unsubscribeUrl = "", surface: string | null = null, includeSignature = true, whyLine = ""): string {
  // White-background shell with the tenant logo on top — no generic gradient
  // banner. Every provider will brand differently and a hardcoded purple
  // bleeds platform color into their identity. Wordmark fallback only when
  // an org hasn't set a logo yet (rare in practice).
  const logoBlock = brand.logo_url
    ? `<img src="${brand.logo_url}" alt="${escapeHtml(brand.org_name)}" style="max-height:56px;display:block;margin:0 auto;" />`
    : `<div style="color:${brand.primary_color};font-size:18px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;text-align:center;">${escapeHtml(brand.org_name)}</div>`;

  // Promotional sends only: the tenant's physical postal address (CAN-SPAM
  // requires it in commercial email) followed by a plain unsubscribe line. Both
  // gate on unsubscribeUrl so INFORMATIONAL sends keep their footer identical to
  // before this change. Address renders only when the org has set one (empty for
  // tenants who haven't — best-effort, matching the campaign path). Newlines in
  // the stored address become <br> after escaping.
  const addr = (brand.mailing_address ?? "").trim();
  const addressBlock = unsubscribeUrl && addr
    ? `<br>${escapeHtml(addr).replace(/\n/g, "<br>")}`
    : "";
  const unsubBlock = unsubscribeUrl
    ? `<br><a href="${escapeHtml(unsubscribeUrl)}" style="color:#888;text-decoration:underline;">Unsubscribe</a>`
    : "";

  // color-scheme meta tags tell Gmail/Apple Mail not to auto-invert the
  // white background in dark mode. Outlook ignores but most major clients
  // respect it — prevents the brand-color border from clashing against a
  // mail-client-inverted dark background.
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>${escapeHtml(brand.org_name)}</title></head>
<body style="margin:0;padding:0;background:${brand.page_bg_color};font-family:${brand.font_family};color-scheme:light only;supported-color-schemes:light;">
<div style="max-width:600px;margin:0 auto;background:#fff;">
<div style="padding:32px 30px 8px;text-align:center;">${logoBlock}</div>
<div style="padding:16px 30px 32px;color:#1A1530;font-size:16px;line-height:1.6;">
${innerBody}
${includeSignature ? renderSignatureBlock(brand) : ""}
</div>
<div style="padding:18px 30px;text-align:center;color:#888;font-size:11px;border-top:1px solid #eee;">
${escapeHtml(brand.org_name)} · ${new Date().getFullYear()}${addressBlock}${unsubBlock}${whyLine ? `<br>${escapeHtml(whyLine)}` : ""}
${renderPlatformFooterHtml(surface)}
</div>
</div>
</body></html>`;
}

// Strip HTML to plain text for the multipart text/plain MIME fallback.
// Accessibility tools, plain-text-only mail readers, and Outlook in some
// configurations prefer the text version. Resend handles MIME packaging
// when both `html` and `text` are present.
function htmlToPlainText(html: string): string {
  if (!html) return "";
  return html
    // Render <br>, </p>, </div>, </li> as a newline before stripping tags
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "• ")
    .replace(/<a\s+[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => `${text} (${href})`)
    // Strip remaining tags
    .replace(/<[^>]+>/g, "")
    // Decode common entities
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&rarr;/g, "→")
    .replace(/&middot;/g, "·")
    .replace(/&hellip;/g, "…")
    .replace(/&nbsp;/g, " ")
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, "\"")
    .replace(/&amp;/g, "&")
    // Collapse 3+ newlines to 2 (paragraph breaks)
    .replace(/\n{3,}/g, "\n\n")
    // Collapse runs of inline whitespace within a line
    .replace(/[ \t]+/g, " ")
    .trim();
}

// ───────────────────────────────────────────────────────────────────────────
// Small utils
// ───────────────────────────────────────────────────────────────────────────

function pickNumber(...candidates: unknown[]): number {
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c)) return c;
  }
  // Last argument is the default — guaranteed number by caller convention.
  const last = candidates[candidates.length - 1];
  return typeof last === "number" ? last : 0;
}

// programs.day_of_week holds a single capitalized weekday ("Wednesday"). Emails
// talk about the recurring class, so render it plural. Empty in, empty out —
// camps have no single day and must not get one invented.
function recurringDayLabel(day: string | null | undefined): string {
  const d = (day ?? "").trim();
  if (!d) return "";
  return d.endsWith("s") ? d : `${d}s`;
}

// 'YYYY-MM-DD' -> the next calendar day. A price's deadline is its LAST day, so
// the price changes the day after. Twin of src/lib/pricing.js dayAfter.
function dayAfterIso(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

function formatDate(iso: string): string {
  return new Date(iso + "T00:00:00").toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

// Compact date for inline lists, e.g. "2026-09-02" → "Sep 2". Used by the
// Schedule block so 10–12 session dates fit on a scannable line.
function formatDateShort(iso: string): string {
  return new Date(iso + "T00:00:00").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

// Format a camp_sessions clock value ("HH:MM:SS", a Postgres `time`) as a
// human 12-hour string: "09:00:00" → "9:00 AM", "15:30:00" → "3:30 PM".
// Returns "" for null/unparseable so the caller can omit the time cleanly.
function formatClockTime(t: string | null | undefined): string {
  if (!t) return "";
  const parts = String(t).split(":");
  let h = parseInt(parts[0], 10);
  const m = parseInt(parts[1] ?? "0", 10);
  if (Number.isNaN(h)) return "";
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12; if (h === 0) h = 12;
  const mm = String(Number.isNaN(m) ? 0 : m).padStart(2, "0");
  return `${h}:${mm} ${ampm}`;
}

// Build the clean {{program_time}} range from a start/end pair, e.g.
// "9:00 AM – 12:00 PM". No surrounding punctuation, so the token is safe to drop
// standalone into any template AND to wrap in the welcome copy as
// "starts {{program_start_date}} ({{program_time}})" — an empty value there
// leaves a bare " ()" that renderTokens strips.
// Renders only when BOTH ends are present, so we never show a half-open range.
// `preformatted` = true for afterschool (programs.start_time/end_time are
// already human text like "3:25 PM"); false for camps (Postgres time values
// that need formatClockTime). Empty string when either end is missing. En dash (–).
function timeClause(start: string | null | undefined, end: string | null | undefined, preformatted: boolean): string {
  const s = preformatted ? (start ?? "").trim() : formatClockTime(start);
  const e = preformatted ? (end ?? "").trim() : formatClockTime(end);
  if (!s || !e) return "";
  return `${s} – ${e}`;
}

// Pull a first name from a contact's stored full name for {{first_name}}.
// Contacts are normalized to "First Last" on import, but tolerate a stray
// "Last, First" too. Null when there's no usable name — buildTokens then falls
// back to "there".
function firstNameFromFull(full: string | null | undefined): string | null {
  if (!full) return null;
  const t = full.trim();
  if (!t) return null;
  if (t.includes(",")) {
    const after = t.split(",")[1]?.trim();
    if (after) return after.split(/\s+/)[0];
  }
  return t.split(/\s+/)[0];
}
