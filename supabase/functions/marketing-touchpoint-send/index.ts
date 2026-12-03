// marketing-touchpoint-send
//
// Sends a single campaign touchpoint via Resend with per-recipient {{token}}
// replacement. The Ennie-driven counterpart to the legacy marketing-send
// (which is the J2S FA26-launch one-shot and stays for that purpose).
//
// Modes:
//   - 'test'  — fires to ONE recipient (the caller's admin record, bootstrapped
//               into marketing_recipients if needed). Suppressions respected.
//   - 'send'  — fires to a recipient_ids[] (called by the touchpoint cron
//               after operator approves a campaign).
//
// Multi-tenant safety: every load + write is scoped to the campaign's
// organization_id; recipient_ids are verified to all belong to that org
// before any send fires.
//
// Token resolution: see TOKEN_FALLBACKS + buildTokensForRecipient. Per-program
// tokens (curriculum, savings, etc.) resolve via the recipient's school's
// matching program in the campaign's picks. When the recipient's school has
// no picked program, that recipient is SKIPPED (they shouldn't have been in
// the audience).
//
// Dedup: marketing_sends row per (campaign_id, recipient_id, touchpoint_id).
// Skips if a delivered/sent/opened/clicked row already exists for the tuple.

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.0";
import { advertisedPriceLabel, advertisedPriceRangeLabel, advertisedSavingLabel, type AdvertisedFeeConfig } from "../_shared/advertisedPrice.ts";
import { resolveFeeConfig, loadPlatformFeeDefaults } from "../_shared/feeConfig.ts";
import { loadOrgBrand, formatFromAddress, renderSignatureBlock, type OrgBrand } from "../_shared/orgBrand.ts";
import { listUnsubscribeHeaders } from "../_shared/listUnsubscribe.ts";
import { assertCommsFull } from "../_shared/entitlements.ts";
import { formatChildNameList } from "../_shared/childNameList.ts";
import { APPROVED_MARKETING_TOKENS } from "../_shared/approvedMarketingTokens.ts";
import {
  TESTIMONIAL_TOKEN_KEY,
  renderTestimonialHtml,
  dropEmptyTestimonialLines,
  type TestimonialRow,
} from "../_shared/testimonialToken.ts";
import { hmacBase64Url } from "../_shared/hmac.ts";
import {
  parseEmailAttachments,
  loadCommsAttachments,
  renderDownloadButtonsHtml,
  renderDownloadButtonsText,
  type CommsAttachment,
} from "../_shared/attachments.ts";
import { isCampProgram, programScheduleLabel } from "../_shared/campProgram.ts";
import { isDeadlineReminderLabel, splitByThrottle, throttleGapHours } from "../_shared/marketingThrottle.ts";
import { withEmailAttribution } from "../_shared/emailAttribution.ts";
import { chooseBodyText } from "../_shared/plainTextHalf.ts";
import { sendableEmail } from "../_shared/sendableEmail.ts";
import { fetchWithRateLimitRetry } from "../_shared/resendRateLimit.ts";
import { earliestStartDate } from "../_shared/earliestStart.ts";
import { readAllPages, marketingReadPageSize } from "../_shared/keysetPages.ts";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const UNSUBSCRIBE_ENDPOINT = `${SUPABASE_URL}/functions/v1/marketing-unsubscribe`;
// A `!` on Deno.env.get is a COMPILE-time assertion and does nothing at runtime:
// with the secret unset, hmacToken would sign with the literal string "undefined"
// and mint a token marketing-unsubscribe rejects with 401 — a footer link that
// looks fine and fails on click, leaving "report spam" as the recipient's only
// working exit. unsubscribeConfigured() drives a FAIL-CLOSED refusal in serve()
// (no secret, no send), matching how lifecycle-automations-cron handles it.
//
// READ AT CALL TIME, never once at module load. A Supabase edge isolate is
// long-lived and is NOT restarted when a project secret changes, so a module-scope
// capture keeps whatever it saw at cold start: every send would keep being refused
// after the secret was added, while the refusal text told an admin to set a secret
// they had already set. One env read per call buys recovery on the next request.
//
// Both the guard and the signing key MUST come from these two accessors. Making
// only the boolean dynamic while hmacToken kept a stale module-scope secret would
// be WORSE than not fixing it: the guard would open once the secret was added, but
// every token would still be signed with the old value and 401 on click — the
// exact silent broken-link failure this workstream exists to remove.
function unsubscribeSecretRaw(): string {
  // RAW and untrimmed on purpose. marketing-unsubscribe/index.ts:20 verifies with
  // `Deno.env.get('MARKETING_UNSUBSCRIBE_SECRET')!` and signs the HMAC with that
  // exact string, so trimming here would change the key on a secret carrying any
  // stray whitespace and 401 every unsubscribe link we issue. The emptiness CHECK
  // below trims; the signing key never does.
  return Deno.env.get("MARKETING_UNSUBSCRIBE_SECRET") ?? "";
}
function unsubscribeConfigured(): boolean {
  return !!unsubscribeSecretRaw().trim();
}
// Public site origin for registration links in emails. Per-environment (set
// PUBLIC_SITE_URL on staging to the staging site); defaults to prod. Mirrors
// lifecycle-automations-cron — never hardcode the domain, or staging emails
// link to prod (where a staging-only tenant 404s).
const PUBLIC_SITE_URL = (Deno.env.get("PUBLIC_SITE_URL") ?? "https://enrops.com").replace(/\/+$/, "");

// Already-delivered statuses for dedup. Mirrors marketing-send.
const DELIVERED_STATUSES = ["sent", "delivered", "opened", "clicked"];

// Rows per page for the reads that can exceed PostgREST's silent 1000-row cap:
// the recipient list, the suppression list and the per-touchpoint dedup set.
// See keysetPages.ts. Read per request (not at module load) and honored only on
// the staging project, so a stray MARKETING_READ_PAGE_SIZE can never slow prod.
function readPageSize(): number {
  let isStaging = false;
  try { isStaging = new URL(SUPABASE_URL).hostname === "mumfymlapolsfdnpewci.supabase.co"; } catch { /* prod default */ }
  return marketingReadPageSize(Deno.env.get("MARKETING_READ_PAGE_SIZE"), isStaging);
}

// Stand-in personalisation for a TEST send only. An operator's own test row is
// bootstrapped with an email and nothing else, so the name tokens resolved to
// empty and they read their own email with a hole in a sentence. Module scope
// because both the token builder and the test banner name the same value - the
// banner has to tell the operator which name was invented, and two copies of
// "Nina" would drift. Jessica picked it on 2026-09-07.
const SAMPLE_CHILD_FIRST = "Nina";
const SAMPLE_CHILD_LAST = "Sample";
const SAMPLE_PARENT = "Sample Parent";

// Soft defense against test-send abuse — caps test sends per minute per user.
const TEST_SEND_THROTTLE_PER_MINUTE = 30;

// PostgREST puts .in(...) values in the URL query string. At ~37 chars per
// UUID + delimiter, ~500 UUIDs is a safe URL-length ceiling across providers.
// Above that the query silently returns empty or 414. Chunk every IN-query
// over recipient_ids through chunkedIn() before relying on its result.
// Was 500 — at that size, the URL ends up ~18KB (500 UUIDs encoded). For
// most PostgREST setups that's fine, but the Supabase edge runtime hops
// through Cloudflare (172.64.0.0/14) which trips an HTTP/2 stream protocol
// error on the long URL. 918-recipient FA26 EB campaign died here 2026-06-03
// with: "http2 error: stream error detected: unspecific protocol error
// detected". Dropping to 200 keeps each URL ~7KB which Cloudflare passes.
// IN_QUERY_CHUNK removed 2026-06-03 — chunking through PostgREST URL .in()
// clauses was a workaround for not having a server-side recipient resolver.
// Replaced by get_campaign_recipients(campaign_id) SQL function (no URL
// chunking) for recipient loading + by a touchpoint-scoped dedup query (no
// recipient_id IN-clause needed). Both are now paged by id (readAllPages,
// 2026-11-10), so each is ceil(N/1000)+1 round trips, and every recipient page
// re-runs the whole function.

// Number of recipients to send to in parallel within a single function
// invocation. Resend rate-limits at ~10 req/sec on Pro tier; 25-parallel
// keeps wall-clock fast (≈1s per batch including network) without
// triggering 429s. Tune down if Resend complains.
const SEND_PARALLEL_BATCH = 25; // legacy — only used for token-resolution parallelism now
// Resend's /emails/batch endpoint takes up to 100 emails per request. Each
// batch counts as ONE Resend API call. The limit is 10 requests/sec for the
// whole ACCOUNT (Resend's own 429 says so), not per invocation: an A/B pair of
// campaigns scheduled for the same minute shares it, and so does every other
// function that mails. 2026-11-04: campaign A lost one batch of 100 to exactly
// that. So two defences, neither sufficient alone:
//   - pace this invocation at ~2 requests/sec, leaving room for others, and
//   - retry a 429 with backoff (sendBatchViaResend -> fetchWithRateLimitRetry).
// 2 batches/sec × 100 = 200 emails/sec, still far inside the 150s budget.
const RESEND_BATCH_SIZE = 100;
const RESEND_BATCH_PACE_MS = 500;

// Soft time budget for the send loop. Supabase edge functions hard-kill at
// 150s. Leaving 20s headroom for cleanup + response serialization, we cap
// the loop at 130s of elapsed wall-clock. When budget is exceeded mid-loop:
// 1. Break out of the batch loop without firing more sends
// 2. Mark already-sent recipients in marketing_sends as 'sent' (already done)
// 3. Return ok:false with a partial-progress error so the cron sees the
//    touchpoint as failed and the operator can re-queue it
// Capacity at this budget: roughly 6,000-8,000 recipients per run at the
// 500ms batch pace (RESEND_BATCH_PACE_MS) plus render/send latency. A bigger
// audience ends as partial:true and the cron continues it next tick; dedup
// means nobody is mailed twice.
// The budget starts at the send loop, so the paged recipient read before it is
// NOT counted, only the 150s wall clock bounds it: ~0.68 ms per eligible row
// per page (EXPLAIN ANALYZE on prod, 2026-11-10), about 3.6 s for today's
// largest list (1,782). Revisit if a list nears ~8,000.
const SEND_TIME_BUDGET_MS = 130_000;

// Tokens Ennie's draft pass approved. Anything outside this set in the touchpoint
// body is a bug from earlier in the pipeline; we replace with empty string but log.
// Shared with marketing-draft-campaign — see _shared/approvedMarketingTokens.ts
// for why this used to be two independently-hand-maintained copies and what
// that cost on 2026-10-01.
const APPROVED_TOKENS = APPROVED_MARKETING_TOKENS;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Body = {
  campaign_id: string;
  touchpoint_id: string;
  // 'test'    -> one send to the caller's admin email
  // 'send'    -> mass send (cron-invoked) to recipient_ids
  // 'preview' -> render-only; returns the resolved subject+body for one
  //              location/school. No Resend call, no marketing_sends insert.
  //              Used by the per-school preview dropdown in TouchpointCard.
  mode: "test" | "send" | "preview";
  recipient_ids?: string[];
  // mode='send' only. An allowlist that can ONLY NARROW the audience: the send
  // still runs every normal gate (approved list, already-enrolled, suppression,
  // dedup, bad address) and then keeps just these recipient ids. It never adds
  // anyone, so it cannot widen a send. Used to re-send to a vetted subset (e.g.
  // the rows a 429 failed) without re-mailing the rest of the audience.
  only_recipient_ids?: string[];
  // For mode='preview' only. The program_location_id (school) to render the
  // touchpoint AS IF a parent at that school received it. Their school's
  // matching program drives the per-program tokens, and the {{vip_block}}
  // suppression hits or doesn't based on whether that location is in
  // org.vip_offering.excluded_location_ids.
  preview_location_id?: string;
};

type Campaign = {
  id: string;
  organization_id: string;
  approved_at: string | null;
  draft_inputs: Record<string, unknown> | null;
  name: string | null;
};

type Touchpoint = {
  id: string;
  campaign_id: string;
  organization_id: string;
  status: string;
  type: string;
  payload: { label?: string; subject?: string | null; body_html?: string | null; body_text?: string | null } | null;
  email_attachments?: unknown; // jsonb [{id, attach}]; campaigns render Download buttons only (link-only)
};

type Recipient = {
  id: string;
  email: string;
  parent_name: string | null;
  child_first_name: string | null;
  child_last_name: string | null;
  school_name: string | null;
  // Per-recipient program snapshot — set by auto_add_registrant_to_marketing_list
  // or written deliberately for a retroactive campaign (see
  // 20261006d_campaign_child_name_resolver.sql). Drives {{program_name}} /
  // {{program_name_url}}. Absent on the test-mode admin-recipient select (an
  // _internal_admin test row has no program), so a test of a review-style
  // touchpoint renders those tokens empty — expected, not a bug.
  program_name: string | null;
  city: string | null;
  zip: string | null;
  geo_segment: string | null;
  segments: string[] | null;
  // get_campaign_recipients() only (absent on the test-mode admin-recipient
  // select, which has no registration to resolve against). The real child(ren)
  // on a registration scoped to this campaign's program/camp picks, or to the
  // recipient's program_name snapshot — see 20261006d_campaign_child_name_resolver.sql.
  // null = "couldn't resolve, fall back to the denormalized child_first_name
  // column"; this is NEVER itself an empty array (the SQL side returns null,
  // not {}, when nothing matched).
  resolved_child_first_names?: string[] | null;
};

type VipOffering = {
  enabled: boolean;
  label?: string;
  price_cents?: number;
  description?: string;
  excluded_location_ids?: string[];
};

// Sender identity is deliberately NOT here — it comes from loadOrgBrand below.
// The raw columns were still being selected after that switch, which left a
// second, stale source of the From line sitting in scope where a later edit
// could reach for it.
// Is this weekly class's season one the public catalog shows? Mirror of
// src/lib/classSeasons.js isTermOnSale (Deno cannot import src);
// classSeasons.test.mjs pins the same season ordering (FA26 -> WI27 -> SP27).
// Season-switching org: the open season only. Date-following org: earlier
// seasons and up to three ahead (a running class stays on sale until its last
// session; the catalog applies that half, so a finished class's link simply
// lands on the full page).
const SEASON_CODES = ["WI", "SP", "SU", "FA"];
function seasonOrdinal(term: string): number | null {
  const m = /^(WI|SP|SU|FA)(\d{2})$/.exec(term.trim());
  return m ? Number(m[2]) * 4 + SEASON_CODES.indexOf(m[1]) : null;
}
function isTermOnSaleForOrg(
  org: { active_registration_term: string | null; classes_follow_dates?: boolean | null },
  term: string | null | undefined,
): boolean {
  const open = org.active_registration_term;
  if (!term || !open) return false;
  if (org.classes_follow_dates !== true) return term === open;
  const o = seasonOrdinal(open);
  const t = seasonOrdinal(term);
  if (o === null || t === null) return term === open;
  return t <= o + 3;
}

type Org = {
  id: string;
  name: string;
  slug: string;
  brand_voice: { closer?: string; phone?: string; website?: string } | null;
  logo_url: string | null;
  vip_offering: VipOffering | null;
  active_registration_term: string | null;
  classes_follow_dates?: boolean | null;
  mailing_address: string | null;
  // Days before a program's first session that this org closes registration.
  // Drives {{registration_close_date}}. NOT NULL DEFAULT 7 in the schema, but
  // typed nullable so an older cached row can't render a NaN date.
  registration_close_days_before: number | null;
  // Minimum days between marketing emails to one family, across all campaigns.
  // NOT NULL in the schema; typed nullable so an odd row falls back to the
  // default in throttleGapHours() instead of switching the throttle off.
  email_throttle_days: number | null;
  // Nested one-to-one from org_branding (PostgREST returns object or 1-elem array).
  org_branding: { primary_color: string | null } | { primary_color: string | null }[] | null;
};

// Hex color guard — only allow a real #rgb/#rrggbb so a malformed brand value
// can't inject arbitrary CSS into the button style attribute.
function safeHexColor(raw: unknown, fallback: string): string {
  return typeof raw === "string" && /^#[0-9a-fA-F]{3,8}$/.test(raw.trim()) ? raw.trim() : fallback;
}

// Pull the tenant's brand color off the nested org_branding (object or array).
function orgPrimaryColor(org: Org): string {
  const b = org.org_branding;
  const row = Array.isArray(b) ? b[0] : b;
  return safeHexColor(row?.primary_color, "#1C004F");
}

type ProgramRow = {
  id: string;
  curriculum: string;
  term: string | null;
  program_location_id: string | null;
  day_of_week: string;
  // A camp is a program row with class_days set, and its day_of_week holds only
  // its FIRST day - so these two are what stop buildProgramDetails advertising a
  // Mon-Thu camp as "Mondays". Both selects below carry them.
  class_days: string[] | null;
  end_date: string | null;
  first_session_date: string | null;
  session_count: number | null;
  price_cents: number;
  early_bird_price_cents: number | null;
  early_bird_deadline: string | null;
  vip_price_cents: number | null;
};

// A camp on a price schedule (migration 20261201a) keeps its NEXT step in
// price_cents ($265 in January), so "regular price" and "savings" read from it
// quoted "regular $265, save $15" for a camp whose full price is $275. In an
// email the regular price is the FULL price: swap it in here, once, for every
// reader in this file. Unscheduled programs (no full price) are unchanged.
function withRegularPrice(p: ProgramRow & { price_schedule_full_cents?: number | null }): ProgramRow {
  const { price_schedule_full_cents, ...rest } = p;
  return price_schedule_full_cents != null ? { ...rest, price_cents: price_schedule_full_cents } : rest;
}

// Camp row + per-recipient camp resolution added 2026-06-02 so camp
// campaigns get per-area personalization (Hillsboro parents see Hillsboro
// camps, etc.). Mirrors the afterschool program flow: pickedCamps is the
// operator's full set; resolveRecipientCamps narrows to the recipient's
// area via program_locations.district === marketing_recipients.geo_segment.
// See [[project-enrops-camps-renderer-gap]] for the architectural backstory.
type CampRow = {
  id: string;
  curriculum_name: string;
  location_id: string | null;
  location_name: string;
  location_district: string | null; // resolved via program_locations join
  starts_on: string;
  ends_on: string;
  start_time: string;
  end_time: string;
  // Pricing. Nullable: partner-run camps (runs_own_registration=false where
  // the partner sets price) keep these null and the renderer omits price
  // tokens so we never quote a number we don't control.
  price_cents: number | null;
  early_bird_price_cents: number | null;
  early_bird_deadline: string | null;
};

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  // ---- Parse body (needed before auth — auth check inspects body.mode) ----
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }

  // ---- Auth ----
  const auth = await verifyCaller(req.headers.get("Authorization"), body as unknown as Record<string, unknown>);
  if (!auth.ok) return json({ error: auth.reason }, auth.status);
  if (!body.campaign_id || typeof body.campaign_id !== "string") {
    return json({ error: "campaign_id required" }, 400);
  }
  if (!body.touchpoint_id || typeof body.touchpoint_id !== "string") {
    return json({ error: "touchpoint_id required" }, 400);
  }
  if (body.mode !== "test" && body.mode !== "send" && body.mode !== "preview") {
    return json({ error: "mode must be 'test', 'send', or 'preview'" }, 400);
  }
  // recipient_ids in the body used to be required for mode='send'. It's now
  // ignored — the function reads campaign.approved_recipient_ids itself via
  // the get_campaign_recipients(campaign_id) SQL function. Stops the cron
  // having to ship up to 100k UUIDs through a fetch body + URL chunking.
  // Old callers that still pass recipient_ids: silently ignored.
  if (body.mode === "preview" && (!body.preview_location_id || typeof body.preview_location_id !== "string")) {
    return json({ error: "preview_location_id required for mode='preview'" }, 400);
  }
  // Present-but-malformed must REFUSE, never fall back to "no allowlist": the
  // fallback is the whole audience, the opposite of what the caller asked for.
  if (body.only_recipient_ids !== undefined) {
    if (body.mode !== "send") {
      return json({ error: "only_recipient_ids is only valid with mode='send'" }, 400);
    }
    if (
      !Array.isArray(body.only_recipient_ids) ||
      body.only_recipient_ids.length === 0 ||
      !body.only_recipient_ids.every((x) => typeof x === "string" && x.length > 0)
    ) {
      return json({ error: "only_recipient_ids must be a non-empty array of recipient id strings" }, 400);
    }
  }

  // FAIL CLOSED on a missing unsubscribe secret, matching lifecycle-automations-cron.
  // Campaign email is promotional by definition, so every one of these sends is
  // legally required to carry a working unsubscribe. Without the secret we can
  // only mint a token the unsubscribe endpoint rejects — previously that shipped
  // a link that looked fine and 401'd on click, leaving "report spam" as the
  // recipient's only working exit. Refusing the send is the safer failure: it is
  // loud, it is recoverable, and it never reaches a family.
  //
  // Checked BEFORE any recipient is loaded so the batch cannot half-send. Applies
  // to 'send' and 'test' (both actually deliver mail); 'preview' renders to screen
  // and never sends, so it stays available for the operator to keep working.
  if (!unsubscribeConfigured() && body.mode !== "preview") {
    console.error("[marketing-touchpoint-send] send refused — MARKETING_UNSUBSCRIBE_SECRET is not set");
    return json({
      error: "unsubscribe_not_configured",
      message: "Email can't go out right now: the unsubscribe link can't be signed. Nothing was sent. This needs an admin to set MARKETING_UNSUBSCRIBE_SECRET.",
    }, 503);
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  // ---- Load campaign + touchpoint ----
  const { data: campaign, error: cErr } = await supabase
    .from("marketing_campaigns")
    .select("id, organization_id, approved_at, draft_inputs, name")
    .eq("id", body.campaign_id)
    .single<Campaign>();
  if (cErr || !campaign) return json({ error: `campaign not found: ${cErr?.message ?? "unknown"}` }, 404);

  // Multi-tenant gate. Service-role client bypasses RLS so we enforce explicitly.
  // - 'send' mode is invoked by the cron under service-role; we trust the cron
  //   to have picked rows scoped to a real org. Auth check is the caller having
  //   admin access OR being service-role (cron).
  // - 'test' mode is invoked by an admin from the ScheduleReview UI.
  if (!auth.isServiceRole) {
    if (!auth.adminOrgIds.has(campaign.organization_id) && !auth.isPlatformAdmin) {
      return json({ error: "forbidden: caller has no admin access to this campaign's org" }, 403);
    }
  }

  // Plan gate, checked on the DELIVERY path and not only at draft time. This runs
  // for the cron too, deliberately: the org that drafted a campaign is not
  // necessarily entitled at the moment it sends, and a campaign row that already
  // exists must not keep delivering on a tier that no longer includes campaigns.
  // Draft-time checking alone would leave any already-approved campaign sending
  // forever. Reads the plan off the org row, never from the request.
  const planRefusal = await assertCommsFull(supabase, campaign.organization_id);
  if (planRefusal) return planRefusal;

  const { data: touchpoint, error: tErr } = await supabase
    .from("marketing_campaign_touchpoints")
    .select("id, campaign_id, organization_id, status, type, payload, email_attachments")
    .eq("id", body.touchpoint_id)
    .eq("campaign_id", body.campaign_id)
    .single<Touchpoint>();
  if (tErr || !touchpoint) return json({ error: `touchpoint not found for this campaign: ${tErr?.message ?? "unknown"}` }, 404);
  if (touchpoint.organization_id !== campaign.organization_id) {
    return json({ error: "touchpoint/campaign organization_id mismatch" }, 400);
  }
  if (touchpoint.type !== "email") {
    return json({ error: `touchpoint type '${touchpoint.type}' not supported (email only)` }, 400);
  }
  if (!touchpoint.payload?.subject || !touchpoint.payload?.body_html) {
    return json({ error: "touchpoint payload missing subject or body_html" }, 400);
  }

  // ---- Load org ----
  const { data: org, error: oErr } = await supabase
    .from("organizations")
    // fee columns ride along so every price token below can be the ALL-IN
    // price a family actually pays. Money layer section 4: everything enrops
    // generates - marketing emails included - quotes the price families pay.
    // platform_fee_override_until is here because the rates are only correct
    // once resolveFeeConfig has applied it; reading the raw columns would
    // advertise a rate that may have lapsed.
    .select("id, name, slug, brand_voice, logo_url, vip_offering, active_registration_term, classes_follow_dates, mailing_address, registration_close_days_before, email_throttle_days, fee_pass_through, platform_fee_card_pct, platform_fee_ach_pct, platform_fee_cap_cents, platform_fee_ach_cap_cents, platform_fee_floor_cents, platform_fee_override_until, org_branding(primary_color)")
    .eq("id", campaign.organization_id)
    .single<Org>();
  if (oErr || !org) return json({ error: `organization not found: ${oErr?.message ?? "unknown"}` }, 404);

  // Resolve the fee ONCE for the whole send, not per recipient: it is the same
  // answer for every parent on the campaign, and doing it per recipient would
  // be one settings read per email. resolveFeeConfig applies the negotiated
  // rate's end date, so what gets advertised is what a family would be quoted
  // today rather than a rate that may have lapsed.
  const feeOrg: AdvertisedFeeConfig = {
    ...resolveFeeConfig(org as unknown as Parameters<typeof resolveFeeConfig>[0], await loadPlatformFeeDefaults(supabase)),
    fee_pass_through: (org as unknown as { fee_pass_through?: boolean | null }).fee_pass_through ?? false,
  };

  // Email identity comes from the ONE shared source of truth (loadOrgBrand) —
  // the same cascade transactional email uses. Always resolves: a tenant's own
  // verified domain if set, else a per-tenant address on the verified platform
  // domain ({slug}@mail.enrops.com). No per-tenant setup required, and no tenant
  // can inherit another's identity. (Replaced the old org_not_configured gate,
  // which blocked any tenant that hadn't set default_sender_*.)
  const brand = await loadOrgBrand(supabase, campaign.organization_id);

  // ---- Resolve comms attachments (LINK mode only) ----
  // Each entry in touchpoint.email_attachments renders as a Download button
  // appended to the BOTTOM of the email. Campaigns are LINK-ONLY (no true-attach):
  // Resend's /emails/batch endpoint can't take the `attachments` field, and bulk
  // marketing with real attachments hurts deliverability regardless. The `attach`
  // flag is ignored here — the file itself only rides along in automations.
  const emailAtts = parseEmailAttachments(touchpoint.email_attachments);
  const attachmentsById = await loadCommsAttachments(supabase, campaign.organization_id, emailAtts.map((e) => e.id));
  const buttonRows = emailAtts.map((e) => attachmentsById.get(e.id)).filter((x): x is CommsAttachment => !!x);
  const downloadButtonsHtml = renderDownloadButtonsHtml(buttonRows, supabase, brand);
  const downloadButtonsText = renderDownloadButtonsText(buttonRows, supabase);

  // ---- Preview mode: render-only, no send ----
  // Builds a synthetic recipient at the requested location, runs the SAME
  // token resolution + body rendering as a real send, returns the result.
  // Reuses the real send code path so previews can never drift from what
  // parents actually receive.
  if (body.mode === "preview") {
    return await renderPreview(supabase, campaign, touchpoint, org, brand, downloadButtonsHtml, downloadButtonsText, body.preview_location_id!);
  }

  // ---- Load recipients ----
  // For mode='test', bootstrap an admin recipient (single row). For mode='send',
  // call the get_campaign_recipients SQL function which joins through
  // marketing_campaigns to enforce org match and reads from the campaign's
  // approved_recipient_ids, paged by id (readAllPages) so PostgREST's 1000-row
  // cap cannot shorten the list. No client-side chunking, no
  // URL-length cliff at 500+ UUIDs, and no need for the cron to ship the
  // full ID list through a fetch body.
  // One flag, read once, used by both the recipient bootstrap below and the
  // dedup bypass further down — rather than testing body.mode in two places and
  // letting them drift.
  const isTestSend = body.mode === "test";
  const pageSize = readPageSize();
  let recipientRows: Recipient[] = [];
  let onlyIdsReport: { requested: number; matched: number } | null = null;
  if (isTestSend) {
    if (!auth.userEmail) {
      return json({ error: "test mode requires authenticated user with email" }, 400);
    }
    const adminRecipientId = await ensureAdminRecipient(supabase, campaign.organization_id, auth.userEmail);
    if (!adminRecipientId) {
      return json({ error: "failed to bootstrap admin recipient for test send" }, 500);
    }
    const { data: adminRow, error: aErr } = await supabase
      .from("marketing_recipients")
      .select("id, email, parent_name, child_first_name, child_last_name, school_name, program_name, city, zip, geo_segment, segments")
      .eq("id", adminRecipientId)
      .single<Recipient>();
    if (aErr || !adminRow) return json({ error: `admin recipient lookup failed: ${aErr?.message ?? "unknown"}` }, 500);
    recipientRows = [adminRow];
  } else {
    // Every eligible recipient, not the first 1,000: one unpaged rpc() here was
    // silently capped by PostgREST and mailed 1,000 of 1,286 on 2026-11-10.
    const { rows, error: rErr } = await readAllPages<Recipient>(
      (afterId, limit) => {
        let q = supabase.rpc("get_campaign_recipients", { p_campaign_id: campaign.id }).order("id").limit(limit);
        if (afterId) q = q.gt("id", afterId);
        return q;
      },
      (r) => r.id,
      pageSize,
    );
    if (rErr !== null) return json({ error: `get_campaign_recipients failed: ${rErr}` }, 500);
    recipientRows = rows;
    // Narrow-only (validated above). An id that is not in the eligible set is
    // simply absent, so a typo or a since-enrolled family is skipped, not sent.
    if (body.only_recipient_ids) {
      const allow = new Set(body.only_recipient_ids);
      recipientRows = recipientRows.filter((r) => allow.has(r.id));
      // Reported back so a typo or a since-enrolled family shows up as
      // requested > matched instead of a quiet short send.
      onlyIdsReport = { requested: allow.size, matched: recipientRows.length };
    }
  }

  // ---- Load programs the campaign picked (for per-program tokens) ----
  const draftInputs = (campaign.draft_inputs ?? {}) as Record<string, unknown>;
  const what = draftInputs.what as Record<string, unknown> | undefined;
  const programIds = Array.isArray(what?.program_ids) ? (what!.program_ids as string[]) : [];
  let pickedPrograms: ProgramRow[] = [];
  if (programIds.length > 0) {
    const { data: progs, error: progsErr } = await supabase
      .from("programs")
      .select("id, curriculum, term, program_location_id, day_of_week, class_days, end_date, first_session_date, session_count, price_cents, early_bird_price_cents, early_bird_deadline, vip_price_cents, price_schedule_full_cents")
      .eq("organization_id", campaign.organization_id)
      // Exclude cancelled programs so a program cancelled after a draft was built
      // isn't advertised (parity with the camp render).
      .neq("status", "cancelled")
      .in("id", programIds);
    // A failed read is NOT "no programs": sending on would mail every family a
    // campaign with blank prices and program details. Stop instead.
    if (progsErr) throw new Error(`program lookup: ${progsErr.message}`);
    pickedPrograms = ((progs ?? []) as Array<ProgramRow & { price_schedule_full_cents?: number | null }>)
      .map(withRegularPrice);
  }

  // ---- Load camps the campaign picked (for per-area camp tokens) ----
  // Camps token model: each recipient sees the picked camps in THEIR area
  // (program_locations.district === recipient.geo_segment). Hillsboro parents
  // see the Hillsboro camps; Beaverton parents see Beaverton camps.
  // Empty when the campaign isn't a camps campaign.
  const campIds = Array.isArray(what?.camp_session_ids) ? (what!.camp_session_ids as string[]) : [];
  let pickedCamps: CampRow[] = [];
  if (campIds.length > 0) {
    const { data: camps } = await supabase
      .from("camp_sessions")
      .select("id, curriculum_name, location_id, location_name, starts_on, ends_on, start_time, end_time, price_cents, early_bird_price_cents, early_bird_deadline, program_locations(district)")
      .eq("organization_id", campaign.organization_id)
      .in("id", campIds)
      .neq("status", "cancelled");
    pickedCamps = ((camps ?? []) as Array<Record<string, unknown>>).map((c) => {
      const pl = c.program_locations as { district?: string } | { district?: string }[] | null;
      const district = Array.isArray(pl) ? (pl[0]?.district ?? null) : (pl?.district ?? null);
      return {
        id: c.id as string,
        curriculum_name: (c.curriculum_name as string) ?? "",
        location_id: (c.location_id as string | null) ?? null,
        location_name: (c.location_name as string) ?? "",
        location_district: district,
        starts_on: c.starts_on as string,
        ends_on: c.ends_on as string,
        start_time: (c.start_time as string) ?? "",
        end_time: (c.end_time as string) ?? "",
        price_cents: (c.price_cents as number | null) ?? null,
        early_bird_price_cents: (c.early_bird_price_cents as number | null) ?? null,
        early_bird_deadline: (c.early_bird_deadline as string | null) ?? null,
      };
    });
  }

  // For per-recipient program lookup, we need to map recipient.school_name to
  // a program (via program_location). Load the location names + name_aliases
  // so we can match recipients whose school_name uses a short form.
  const locationIds = [...new Set(pickedPrograms.map((p) => p.program_location_id).filter(Boolean))] as string[];
  // location_id -> [canonical, ...aliases, ...auto-derived short forms]
  // Auto-derive matches the resolveParents logic in marketing-draft-campaign:
  // strips common school suffixes ("Elementary", "Academy", etc.) so a
  // parent tagged "Alameda" matches a picked "Alameda Elementary" without
  // requiring the operator to add an explicit alias. Same uniqueness gate
  // — only add a derived variant if it's unique across the org's picked
  // locations (collision protection).
  const locationNameMap = new Map<string, string[]>();
  if (locationIds.length > 0) {
    const { data: locs } = await supabase
      .from("program_locations")
      .select("id, name, name_aliases")
      .in("id", locationIds);
    const allLocs = (locs ?? []) as Array<{ id: string; name: string; name_aliases: string[] | null }>;
    // Count how many picked locations each derived variant would map to
    const variantCount = new Map<string, number>();
    for (const l of allLocs) {
      const seen = new Set<string>();
      for (const n of [l.name, ...(l.name_aliases ?? [])]) {
        if (!n) continue;
        for (const v of expandSchoolNameVariants(n)) seen.add(v.toLowerCase());
      }
      for (const v of seen) variantCount.set(v, (variantCount.get(v) ?? 0) + 1);
    }
    for (const l of allLocs) {
      const explicit = new Set<string>();
      if (l.name) explicit.add(l.name);
      for (const a of l.name_aliases ?? []) explicit.add(a);
      const final = new Set<string>(explicit);
      // Only add auto-derived variants that are unique across picked locations
      for (const e of explicit) {
        for (const v of expandSchoolNameVariants(e)) {
          if (explicit.has(v)) continue;
          if ((variantCount.get(v.toLowerCase()) ?? 0) <= 1) final.add(v);
        }
      }
      locationNameMap.set(l.id, [...final]);
    }
  }

  // ---- Suppressions ----
  // Paged by id (readAllPages): an unbounded select hits PostgREST's 1000-row
  // cap and would email people who unsubscribed. Keyset, not OFFSET: the old
  // unordered OFFSET loop could skip a row when an unsubscribe landed between
  // pages. Fail closed on a read error (same contract as the dedup query
  // below): we can't honor unsubscribes we couldn't read, so refuse this send.
  const suppressedEmails = new Set<string>();
  {
    const { rows: sup, error: sErr } = await readAllPages<{ id: string; email: string }>(
      (afterId, limit) => {
        let q = supabase
          .from("marketing_suppressions")
          .select("id, email")
          .eq("organization_id", campaign.organization_id)
          .order("id")
          .limit(limit);
        if (afterId) q = q.gt("id", afterId);
        return q;
      },
      (r) => r.id,
      pageSize,
    );
    if (sErr !== null) return json({ error: `suppression query failed: ${sErr}` }, 500);
    for (const s of sup) {
      if (s.email) suppressedEmails.add(s.email.toLowerCase());
    }
  }

  // ---- Dedup: already-delivered marketing_sends for THIS campaign + touchpoint ----
  // Key on (campaign_id, touchpoint_id, recipient_id). Two touchpoints in the
  // same campaign don't collide with each other; each fires exactly once per
  // recipient. Legacy J2S FA26-launch sends have touchpoint_id NULL so they
  // don't false-positive against the new touchpoint sends.
  //
  // Scoped by (campaign_id, touchpoint_id) so we don't need a recipient_id
  // IN-clause — the query returns at most one row per recipient who's
  // already received this touchpoint.
  //
  // is_test-exempt: this one INCLUDES test rows on purpose. The reporting
  // surfaces exclude them because a rehearsal is not reach; here the question is
  // "has this address already been shown this exact touchpoint", and for the
  // operator's own row a test is a yes. Filtering them out would mail an
  // operator the real campaign right after they tested it. Test sends bypass
  // this set entirely (isTestSend below), so it never blocks a re-test.
  //
  // Paged like the recipient list: an unpaged read here returns at most 1,000
  // delivered rows, so re-running a bigger touchpoint (a partial re-queue, or an
  // operator re-queue after a failure) would mail everyone past the first 1,000
  // a second time. The throttle deliberately ignores this touchpoint's own sends,
  // so nothing else would catch it.
  const alreadyDelivered = new Set<string>();
  const { rows: prior, error: pErr } = await readAllPages<{ id: string; recipient_id: string }>(
    (afterId, limit) => {
      let q = supabase
        .from("marketing_sends")
        .select("id, recipient_id")
        .eq("campaign_id", campaign.id)
        .eq("touchpoint_id", touchpoint.id)
        .in("status", DELIVERED_STATUSES)
        .order("id")
        .limit(limit);
      if (afterId) q = q.gt("id", afterId);
      return q;
    },
    (r) => r.id,
    pageSize,
  );
  if (pErr !== null) return json({ error: `dedup query failed: ${pErr}` }, 500);
  for (const r of prior) alreadyDelivered.add(r.recipient_id);

  // ---- Optional per-campaign overrides from draft_inputs ----
  const registrationUrlOverride = typeof draftInputs.registration_url_override === "string"
    ? draftInputs.registration_url_override
    : null;
  // Validate scheme — defense against `javascript:` etc. if it slipped past Q4
  const safeRegistrationUrl = registrationUrlOverride && /^https?:\/\//i.test(registrationUrlOverride)
    ? registrationUrlOverride
    : null;

  // ---- Per-recipient send loop ----
  const results = {
    attempted: 0,
    sent: 0,
    skipped_suppressed: 0,
    skipped_deduped: 0,
    skipped_email_deduped: 0,
    skipped_throttled: 0,
    skipped_no_school_program: 0,
    skipped_no_email: 0,
    skipped_invalid_email: 0,
    failed: 0,
    errors: [] as string[],
  };

  // First pass: filter the recipients we'll actually send to (cheap, in-memory)
  // so the parallel send loop only sees deliverable recipients. Skip counters
  // are tallied here.
  // `recipientPrograms` is ALL picked programs at the recipient's school (for
  // multi-program schools, used to join {{curriculum}} as a list). `program`
  // is the first one (used for numeric tokens like price + savings + date).
  type ReadyRecipient = {
    r: Recipient;
    program: ProgramRow | undefined;
    recipientPrograms: ProgramRow[];
    recipientCamps: CampRow[]; // empty when not a camps campaign
  };
  const ready: ReadyRecipient[] = [];
  const invalidEmail: Recipient[] = [];
  const seenEmails = new Set<string>();
  // THE OTHER HALF OF THE SAME DEDUP, and it has to be bypassed for a test too.
  // This pre-seeds the email-level set from the SAME alreadyDelivered rows, so
  // skipping only the recipient-id check below still left a repeat test caught
  // here as skipped_email_deduped — proved by running two consecutive test sends
  // against deployed staging, where the second returned sent:0 with
  // skipped_email_deduped:1. Reading the code alone missed it.
  //
  // Both halves exist to stop a FAMILY being emailed twice for one touchpoint.
  // A test has one recipient, the caller's own address, so neither applies.
  if (!isTestSend) {
    for (const r of recipientRows) {
      if (alreadyDelivered.has(r.id) && r.email) seenEmails.add(r.email.trim().toLowerCase());
    }
  }
  for (const r of recipientRows) {
    results.attempted++;
    if (!r.email) { results.skipped_no_email++; continue; }
    const emailLc = r.email.trim().toLowerCase();
    if (suppressedEmails.has(emailLc)) { results.skipped_suppressed++; continue; }
    // Dedup is a REAL-SEND protection: it stops a family receiving the same
    // touchpoint twice. A test goes to the operator's own inbox and is the
    // thing they use to check an edit, so applying it there turns "preview my
    // change" into "you already previewed this today, make another change" —
    // which is what Jeff hit on 2026-09-07 after his first test of the morning,
    // and it is unanswerable: he could not preview the email he was trying to
    // fix. The TODO in AICampaignBuilder asked for exactly this bypass.
    //
    // Safe because a test only ever has ONE recipient row: the bootstrapped
    // _internal_admin, whose email is the caller's own (mode='test' requires an
    // authenticated user and uses auth.userEmail). It cannot re-send to a family.
    if (!isTestSend && alreadyDelivered.has(r.id)) { results.skipped_deduped++; continue; }
    // One malformed `to` makes Resend reject its whole batch of 100 (see
    // _shared/sendableEmail.ts), so a field that is not exactly one address is
    // left out HERE, before batching, and logged once below as a record of who
    // was not mailed. After suppression and dedup on purpose: an unsubscribed or
    // already-mailed family keeps that truer label. Not counted in `failed`:
    // re-queueing cannot fix it, so it must not mark a touchpoint that mailed
    // everyone else failed.
    if (!sendableEmail(r.email)) { results.skipped_invalid_email++; invalidEmail.push(r); continue; }
    if (seenEmails.has(emailLc)) { results.skipped_email_deduped++; continue; }
    seenEmails.add(emailLc);

    // Resolve afterschool program(s) for this recipient (per-program tokens).
    let recipientPrograms = resolveRecipientPrograms(r, pickedPrograms, locationNameMap);
    let program: ProgramRow | null = recipientPrograms[0] ?? null;
    // Resolve camps for this recipient (per-area camp tokens). Filters the
    // operator's full pickedCamps to those in THIS recipient's district.
    let recipientCamps = resolveRecipientCamps(r, pickedCamps);
    const isInternalAdmin = (r.segments ?? []).includes("_internal_admin");

    // Two skip cases, mode-aware:
    // - Programs campaign: no program at recipient's school → skip (no copy
    //   to send them). Admin-test recipients fall back to the first picked
    //   program so VIP block etc. renders.
    // - Camps campaign: no camp in recipient's area → skip (the audience
    //   filter should have prevented this, but defensively skip vs sending
    //   "join us on  for "). Admin-test falls back to all picked camps so
    //   the preview renders meaningfully.
    if (!program && programIds.length > 0) {
      if (isInternalAdmin) {
        const excluded = new Set<string>(org.vip_offering?.excluded_location_ids ?? []);
        program =
          pickedPrograms.find((p) => p.program_location_id && !excluded.has(p.program_location_id))
          ?? pickedPrograms[0];
        recipientPrograms = program ? [program] : [];
      } else {
        results.skipped_no_school_program++;
        continue;
      }
    }
    if (recipientCamps.length === 0 && pickedCamps.length > 0 && programIds.length === 0) {
      if (isInternalAdmin) {
        recipientCamps = pickedCamps;
      } else {
        results.skipped_no_school_program++; // reuse the no-match counter
        continue;
      }
    }
    ready.push({ r, program, recipientPrograms, recipientCamps });
  }

  // Log each unsendable address once per touchpoint, as a 'failed' row with the
  // reason in error_message. No screen shows that reason yet: the contact's
  // timeline says "Failed", and CampaignDetail counts 'failed' rows as sent
  // (an existing overcount Resend-rejected rows already cause). A re-queue
  // meets the same contact again, so read what is already logged first, paged
  // like the throttle log; if that read fails, log nothing rather than
  // duplicate (the family is already correctly not being sent to). A test has
  // one recipient, the operator's own address, and is not logged.
  if (!isTestSend && invalidEmail.length > 0) {
    const INVALID_EMAIL_REASON = "skipped: the contact's email is not a single valid address; fix it in Contacts";
    const loggedIds = new Set<string>();
    let loggedReadOk = true;
    for (let from = 0; ; from += 1000) {
      const { data: page, error: ilErr } = await supabase
        .from("marketing_sends")
        .select("recipient_id")
        .eq("touchpoint_id", touchpoint.id)
        .eq("status", "failed")
        .eq("error_message", INVALID_EMAIL_REASON)
        .range(from, from + 999);
      if (ilErr) { loggedReadOk = false; results.errors.push(`invalid-email row read failed: ${ilErr.message}`); break; }
      for (const l of (page ?? []) as Array<{ recipient_id: string }>) loggedIds.add(l.recipient_id);
      if (!page || page.length < 1000) break;
    }
    if (loggedReadOk) {
      const rows = invalidEmail.filter((r) => !loggedIds.has(r.id)).map((r) => ({
        organization_id: campaign.organization_id,
        campaign_id: campaign.id,
        touchpoint_id: touchpoint.id,
        recipient_id: r.id,
        email: r.email,
        status: "failed",
        school_name: r.school_name ?? null,
        error_message: INVALID_EMAIL_REASON,
        suppressed_by_throttle: false,
        is_test: false,
      }));
      if (rows.length > 0) {
        const { error: iwErr } = await supabase.from("marketing_sends").insert(rows);
        if (iwErr) results.errors.push(`invalid-email row log failed: ${iwErr.message}`);
      }
    }
  }

  // ---- Throttle: one family is not mailed again inside the org's minimum gap ----
  // organizations.email_throttle_days, across EVERY campaign for the org (the
  // standing rule). Real sends only: a test goes to the operator's own inbox and
  // must never be held back by what a family received yesterday.
  //
  // Fails CLOSED: if the check cannot be read, NOTHING is sent. Be honest about
  // what happens next, because the older suppression/dedup comments above claim a
  // 5-minute retry that does not exist: this returns 500, the cron marks the
  // touchpoint 'failed' (it only claims 'queued'), and the operator re-queues it.
  // Safe, not self-healing. Deploy order is a contract for the same reason: the
  // migration that creates marketing_throttled_emails MUST be on the database
  // before this function is, or every touchpoint fails. A held-back family is logged as status 'throttled' (a value the CHECK
  // already allowed), so the operator can see who was skipped and why; the rows
  // are not in DELIVERED_STATUSES, so they never count as sent anywhere.
  //
  // Deadline reminders (48h / 24h / final-call) are EXEMPT: the drafter plans them
  // a day apart on purpose, and the gap would otherwise delete the "last chance".
  const exemptFromThrottle = isDeadlineReminderLabel(touchpoint.payload?.label);
  if (!isTestSend && !exemptFromThrottle && ready.length > 0) {
    const gapHours = throttleGapHours(org.email_throttle_days);
    if (gapHours > 0) {
      const THROTTLE_QUERY_CHUNK = 500; // an RPC body, not a URL: no .in() ceiling
      const held = new Set<string>();
      const addresses = ready.map(({ r }) => r.email.trim().toLowerCase());
      for (let i = 0; i < addresses.length; i += THROTTLE_QUERY_CHUNK) {
        const { data: hit, error: thErr } = await supabase.rpc("marketing_throttled_emails", {
          p_organization_id: campaign.organization_id,
          p_emails: addresses.slice(i, i + THROTTLE_QUERY_CHUNK),
          p_touchpoint_id: touchpoint.id,
          p_gap_hours: gapHours,
        });
        if (thErr) return json({ error: `throttle check failed: ${thErr.message}` }, 500);
        for (const h of (hit ?? []) as Array<{ email: string }>) held.add(h.email);
      }
      if (held.size > 0) {
        const split = splitByThrottle(ready.map((x) => ({ x, email: x.r.email })), held);
        ready.splice(0, ready.length, ...split.send.map((s) => s.x));
        results.skipped_throttled += split.hold.length;
        // A re-run (the cron re-queues a partly-sent touchpoint) holds the same
        // families back again; log each family once per touchpoint.
        // Paged (PostgREST caps a read at 1000 rows) and error-checked: if the
        // read fails we log NOTHING rather than risk duplicate audit rows. The
        // log is only an audit trail; the family is already correctly not mailed.
        const loggedIds = new Set<string>();
        let loggedReadOk = true;
        for (let from = 0; ; from += 1000) {
          const { data: page, error: lrErr } = await supabase
            .from("marketing_sends")
            .select("recipient_id")
            .eq("touchpoint_id", touchpoint.id)
            .eq("status", "throttled")
            .eq("is_test", false)
            .range(from, from + 999);
          if (lrErr) { loggedReadOk = false; results.errors.push(`throttled-row read failed: ${lrErr.message}`); break; }
          for (const l of (page ?? []) as Array<{ recipient_id: string }>) loggedIds.add(l.recipient_id);
          if (!page || page.length < 1000) break;
        }
        const heldRows = !loggedReadOk ? [] : split.hold.filter(({ x }) => !loggedIds.has(x.r.id)).map(({ x }) => ({
          organization_id: campaign.organization_id,
          campaign_id: campaign.id,
          touchpoint_id: touchpoint.id,
          recipient_id: x.r.id,
          email: x.r.email,
          status: "throttled",
          school_name: x.r.school_name ?? null,
          suppressed_by_throttle: true,
          is_test: false,
        }));
        for (let i = 0; i < heldRows.length; i += THROTTLE_QUERY_CHUNK) {
          const { error: hrErr } = await supabase.from("marketing_sends").insert(heldRows.slice(i, i + THROTTLE_QUERY_CHUNK));
          // Logging only: the family is already correctly NOT being mailed.
          if (hrErr) results.errors.push(`throttled-row log failed: ${hrErr.message}`);
        }
      }
    }
  }

  // Second pass: send via Resend's BATCH endpoint (POST /emails/batch, up to
  // 100 per request). Each batch counts as ONE call toward Resend's 5/sec
  // rate limit but ships up to 100 emails. For 900 recipients that's ~9
  // batches taking ~2s of rate-limit budget, well inside the 150s edge
  // function timeout.
  //
  // Why this matters: the previous Promise.all(25 individual /emails calls)
  // pattern blasted 25 requests at Resend simultaneously and got 429ed on
  // the 2nd through 25th every batch. 2026-06-03 FA26 EB campaign: 40 of
  // 903 sent, 863 failed with "rate_limit_exceeded". Batch API fixes it.
  //
  // Tradeoff: if a batch call itself fails (auth, rate, malformed), ALL
  // emails in that batch get the same error. That includes ONE malformed
  // address: Resend validates the whole request first and 422s all of it
  // (2026-10-20), which is why the first pass drops addresses sendableEmail
  // refuses before they reach a batch. That check is deliberately loose and
  // catches the malformed shapes seen so far, not every string Resend could
  // refuse, so the slice of 100 still bounds the blast radius when one gets by.
  // Soft time budget for the send loop. If we run out, bail with partial
  // progress reported in the response so the cron + operator can decide
  // whether to re-queue. The dedup logic guarantees no recipient receives
  // a duplicate even after a re-queue.
  // {{testimonial_for_location}}: one quote per distinct program, fetched once
  // for the whole send (and only when the copy uses the token).
  const testimonialByProgram = await loadEmailTestimonials(
    supabase,
    touchpoint,
    ready.map((x) => x.program?.id ?? null),
  );

  const sendLoopStartedAt = Date.now();
  let timeBudgetExceeded = false;
  let timeBudgetSkipped = 0;

  for (let i = 0; i < ready.length; i += RESEND_BATCH_SIZE) {
    if (Date.now() - sendLoopStartedAt > SEND_TIME_BUDGET_MS) {
      timeBudgetExceeded = true;
      timeBudgetSkipped = ready.length - i;
      break;
    }
    const batch = ready.slice(i, i + RESEND_BATCH_SIZE);

    // Token resolution + HTML rendering — still parallel, no rate limit here.
    const rendered = await Promise.all(batch.map(async ({ r, program, recipientPrograms, recipientCamps }) => {
      const tokens = await buildTokensForRecipient({
        recipient: r,
        org,
        feeOrg,
        brand,
        program: program ?? null,
        recipientPrograms,
        pickedPrograms,
        recipientCamps,
        pickedCamps,
        draftInputs,
        safeRegistrationUrl,
        attributionTags: { campaignId: campaign.id, touchpointId: touchpoint.id },
        campaignTopics: extractTopics(what),
        locationNameMap,
        isTestSend,
        testimonialByProgram,
      });

      // A test is labelled in the SUBJECT, not only in the body: it lands in the
      // operator's own inbox next to real mail, and one that looks identical to
      // what families got is the kind of thing that gets forwarded by mistake.
      // The sample-name note rides here too, so "Nina" can never be read as a
      // real child on their roster.
      const subject = isTestSend
        ? `[TEST] ${postCleanCopy(replaceTokens(touchpoint.payload!.subject!, tokens, { html: false }))}`
        : postCleanCopy(replaceTokens(touchpoint.payload!.subject!, tokens, { html: false }));
      // Wrap Ennie's body in a minimal HTML shell: doctype, basic styling,
      // unsubscribe footer. Ennie writes the CONTENT; the shell guarantees:
      // - Consistent rendering across Outlook / Gmail / Apple Mail
      // - Mobile-friendly viewport meta
      // - CAN-SPAM unsubscribe link in every send (her draft may or may not
      //   include {{unsubscribe_url}}; the shell adds it unconditionally)
      const renderedInner = postCleanCopy(replaceTokens(touchpoint.payload!.body_html!, tokens, { html: true }));
      // Download buttons are appended to the BOTTOM of the body (they land above
      // the signature that wrapInEmailShell adds) — never a token in the body.
      // Says WHICH values were invented, so an operator checking their own test
      // knows the personalisation they are looking at is a stand-in and that a
      // real family sees their own child's name here.
      // Gated on whether a sample NAME IS ACTUALLY IN THE RENDERED OUTPUT, not
      // on isTestSend and not on the recipient row.
      //
      // Two things this has to survive. First, ensureAdminRecipient returns an
      // EXISTING contact row when the operator's own address is already on their
      // list (:988) — that row can carry a real child name, so a banner keyed off
      // isTestSend alone would tell them their own real data was invented.
      // Second — and this is the one my row-shaped version got wrong — a
      // touchpoint whose copy never uses {{child_first_name}} would still have
      // shown "Nina is shown as a sample" with no Nina anywhere in the email.
      // Reading the TEMPLATE for the token makes the claim true by construction:
      // the banner appears exactly when a child token was there to substitute.
      // Deliberately the token and not the rendered word — an operator whose copy
      // happens to name a real person "Nina" would otherwise trip a banner about
      // a substitution that never happened.
      const rawTemplate = `${touchpoint.payload!.subject!}\n${touchpoint.payload!.body_html!}\n${touchpoint.payload!.body_text ?? ""}`;
      const usedSampleChild = isTestSend &&
        !r.child_first_name?.trim() &&
        (r.segments ?? []).includes("_internal_admin") &&
        rawTemplate.includes("{{child_first_name}}");
      const testBannerHtml = usedSampleChild
        ? `<div style="background:#FBF1DC;border:1px solid #9A6A00;border-radius:6px;padding:10px 12px;margin:0 0 16px;font:13px -apple-system,BlinkMacSystemFont,sans-serif;color:#5c4000">` +
          `<strong>This is a test.</strong> Your own contact record has no child on it, so ` +
          `<strong>${SAMPLE_CHILD_FIRST}</strong> is shown as a sample. Each family receives their own child's name here.` +
          `</div>`
        : "";
      const innerHtml = testBannerHtml + renderedInner + downloadButtonsHtml;
      const bodyHtml = wrapInEmailShell(innerHtml, tokens);
      // THE PLAINTEXT HALF GETS THE SAME BANNER. bodyText is built from
      // payload.body_text or stripped from renderedInner — the PRE-banner HTML —
      // so without this line a client rendering text/plain shows "Nina" with
      // nothing saying she is invented, and the HTML-only banner is a disclosure
      // that half the readers never see.
      const testBannerText = usedSampleChild
        ? `This is a test. Your own contact record has no child on it, so ${SAMPLE_CHILD_FIRST} is shown as a sample. Each family receives their own child's name here.\n\n`
        : "";
      const bodyText = testBannerText + chooseBodyText(
        touchpoint.payload!.body_text,
        renderedInner,
        (t) => postCleanCopy(replaceTokens(t, tokens, { html: false, multiline: true })),
      ) + downloadButtonsText;

      // Read the unsubscribe URL back out of the SAME token map the footer link
      // is rendered from (wrapInEmailShell reads tokens.unsubscribe_url). One
      // value, two surfaces — the header can never point somewhere the visible
      // link doesn't.
      const unsubscribeUrl = tokens.get("unsubscribe_url") || "";

      return { r, subject, bodyHtml, bodyText, unsubscribeUrl };
    }));

    const batchPayload = rendered.map(({ r, subject, bodyHtml, bodyText, unsubscribeUrl }) => {
      // Campaign sends are bulk promotional mail by definition — every one of
      // them gets List-Unsubscribe + one-click. Derived from the URL alone: it is
      // "" exactly when the secret is missing (computeUnsubscribeUrl) and the
      // serve() guard has already refused that send, so there is no second
      // boolean here to drift out of step with the footer.
      const unsubHeaders = listUnsubscribeHeaders(unsubscribeUrl);
      return {
        from: formatFromAddress(brand),
        reply_to: brand.reply_to,
        to: [r.email.trim()],
        subject,
        html: bodyHtml,
        text: bodyText,
        ...(Object.keys(unsubHeaders).length ? { headers: unsubHeaders } : {}),
      };
    });

    let batchResp: { ok: true; ids: string[] } | { ok: false; error: string };
    try {
      batchResp = await sendBatchViaResend(batchPayload, sendLoopStartedAt + SEND_TIME_BUDGET_MS);
    } catch (e) {
      // Network errors (DNS, connection reset, abort, TLS) — catch so the
      // loop can continue with the next batch instead of dying.
      batchResp = { ok: false, error: `resend batch network error: ${e instanceof Error ? e.message : String(e)}` };
    }

    // batchResp: either { ok:true, ids: string[] } (one id per email, same order)
    //         or { ok:false, error: string } (whole batch rejected — all emails fail)
    const inserts = rendered.map((row, idx) => {
      const ok = batchResp.ok && idx < batchResp.ids.length && !!batchResp.ids[idx];
      return {
        organization_id: campaign.organization_id,
        campaign_id: campaign.id,
        touchpoint_id: touchpoint.id,
        recipient_id: row.r.id,
        email: row.r.email,
        status: ok ? "sent" : "failed",
        // `ok` already implies batchResp.ok; repeat it inline so TS narrows the union.
        resend_message_id: ok && batchResp.ok ? batchResp.ids[idx] : null,
        rendered_subject: row.subject,
        sent_at: ok ? new Date().toISOString() : null,
        school_name: row.r.school_name ?? null,
        error_message: ok ? null : (batchResp.ok ? "no id returned for this position in batch response" : batchResp.error),
        suppressed_by_throttle: false,
        // A test is logged, but it is NOT a send to a family and must not reach
        // the numbers. This mattered less while the per-touchpoint dedup capped
        // tests at one row per touchpoint forever; bypassing that dedup for
        // mode='test' the same day means an operator iterating on copy writes a
        // row per click (throttle 30/min). CampaignDetail aggregates every row
        // for the campaign, so eight tests would have overstated that
        // touchpoint's sent count by eight. Readers filter is_test = false.
        is_test: isTestSend,
      };
    });
    const { error: insertErr } = await supabase.from("marketing_sends").insert(inserts);
    if (insertErr) {
      // The emails already shipped — we just failed to log them. Surface in
      // response so the cron can flag the touchpoint, but don't double-send.
      results.errors.push(`marketing_sends bulk insert failed mid-batch (emails sent, logging lost): ${insertErr.message}`);
    }

    for (const ins of inserts) {
      if (ins.status === "sent") results.sent++;
      else {
        results.failed++;
        results.errors.push(`${ins.email}: ${ins.error_message ?? "unknown"}`);
      }
    }

    // Leave room under Resend's account-wide 10 req/sec (see RESEND_BATCH_PACE_MS).
    if (i + RESEND_BATCH_SIZE < ready.length) {
      await new Promise((resolve) => setTimeout(resolve, RESEND_BATCH_PACE_MS));
    }
  }

  // If the time budget cut us off mid-loop, signal "partial" to the cron.
  // The cron interprets partial:true by re-queueing the touchpoint (status →
  // 'queued') so the next 5-min cron tick picks it up and continues. Dedup
  // guarantees no recipient receives a duplicate. Sent + failed counters
  // reflect THIS run's progress, not cumulative.
  return json({
    ok: true,
    partial: timeBudgetExceeded,
    remaining: timeBudgetSkipped,
    campaign_id: campaign.id,
    touchpoint_id: touchpoint.id,
    mode: body.mode,
    ...(onlyIdsReport ? { only_recipient_ids: onlyIdsReport } : {}),
    ...results,
  });
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

type AuthResult =
  | { ok: true; userId: string | null; userEmail: string | null; isPlatformAdmin: boolean; isServiceRole: boolean; adminOrgIds: Set<string> }
  | { ok: false; reason: string; status: number };

async function verifyCaller(authHeader: string | null, body: Record<string, unknown>): Promise<AuthResult> {
  // mode='send' is invoked by the touchpoint cron. We can't reliably check
  // the service-role JWT via signature/role compare (Supabase project key
  // formats vary; the previous strict checks all failed against the cron's
  // bearer header). For FA26 we ship this as: 'mode=send' is trusted to be
  // the cron, with belt-and-suspenders defense being the explicit
  // verification that ALL recipient_ids belong to the campaign's org_id
  // inside the handler (so even a rogue caller can't blast a different
  // tenant's parents).
  //
  // FOLLOW-UP (task #23): set MARKETING_CRON_SECRET as a project secret,
  // have the cron pass it in the request body, have this function verify.
  // That replaces the trust-the-mode pattern with proper auth.
  if (body.mode === "send") {
    return { ok: true, userId: null, userEmail: null, isPlatformAdmin: false, isServiceRole: true, adminOrgIds: new Set() };
  }

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return { ok: false, reason: "missing bearer token", status: 401 };
  }
  const token = authHeader.slice("Bearer ".length).trim();

  // Try service-role JWT decode for completeness (some deployment configs
  // might send a JWT with role=service_role for non-cron contexts).
  const payload = decodeJwtPayload(token);
  if (payload?.role === "service_role") {
    return { ok: true, userId: null, userEmail: null, isPlatformAdmin: false, isServiceRole: true, adminOrgIds: new Set() };
  }

  // User token — resolve user + their org admin memberships.
  // getUser() needs the JWT passed explicitly; it does NOT read from the
  // global.headers.Authorization config (that header is for outgoing PostgREST
  // requests, not auth). Bug that bit us 2026-06-02 — caller saw "Edge Function
  // returned a non-2xx status code" with HTTP 401 because user was always null.
  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error } = await userClient.auth.getUser(token);
  if (error || !user) return { ok: false, reason: "invalid token", status: 401 };

  const svc = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const { data: roles } = await svc
    .from("platform_admins")
    .select("user_id")
    .eq("user_id", user.id)
    .maybeSingle();
  const isPlatformAdmin = !!roles;

  const { data: orgRows } = await svc
    .from("org_members")
    .select("organization_id, role, accepted_at")
    .eq("auth_user_id", user.id)
    .in("role", ["owner", "admin"]);
  const adminOrgIds = new Set(
    (orgRows ?? [])
      .filter((r: { accepted_at: string | null }) => r.accepted_at)
      .map((r: { organization_id: string }) => r.organization_id),
  );

  return { ok: true, userId: user.id, userEmail: user.email ?? null, isPlatformAdmin, isServiceRole: false, adminOrgIds };
}

// ---------------------------------------------------------------------------
// Admin recipient bootstrap (test mode)
// ---------------------------------------------------------------------------

async function ensureAdminRecipient(supabase: SupabaseClient, orgId: string, email: string): Promise<string | null> {
  const lowered = email.toLowerCase();
  const { data: existing } = await supabase
    .from("marketing_recipients")
    .select("id")
    .eq("organization_id", orgId)
    .eq("email", lowered)
    .maybeSingle();
  if (existing) return existing.id;

  const { data: inserted, error } = await supabase
    .from("marketing_recipients")
    .insert({
      organization_id: orgId,
      email: lowered,
      source: "manual",
      segments: ["_internal_admin"],
    })
    .select("id")
    .single<{ id: string }>();
  if (error) {
    console.error("ensureAdminRecipient insert failed:", error.message);
    return null;
  }
  return inserted.id;
}

// ---------------------------------------------------------------------------
// Per-recipient program resolution
// ---------------------------------------------------------------------------

// Given a recipient and the campaign's picked programs, returns the program
// that should drive {{curriculum}}, {{first_session_date}}, etc. for THIS
// recipient. Logic:
//   1. Find programs whose location matches the recipient's school_name
//      (canonical or via name_aliases).
//   2. Among those, pick the one with the highest enrollment (proxied by
//      session_count if enrollment isn't loaded — earliest start date as
//      tie-breaker so we don't pick a far-future program over a near one).
//      Task #15 deferred a proper "highest enrollment" lookup; for now
//      earliest first_session_date is the practical signal.
//   3. Returns null if no match — caller should skip the recipient.
// Returns ALL picked programs at this recipient's school (was: only the
// earliest one). Per-program numeric tokens use the first; {{curriculum}}
// joins all curricula as a list. The prompt has long promised "the token
// system joins {{curriculum}} naturally as a list" — this function makes
// that true (it was a lie before; Cannady parents got only one of their
// two picked programs mentioned).
function resolveRecipientPrograms(
  r: Recipient,
  picked: ProgramRow[],
  locationNameMap: Map<string, string[]>,
): ProgramRow[] {
  if (!r.school_name || picked.length === 0) return [];
  const recipientSchool = r.school_name.trim().toLowerCase();
  const matches = picked.filter((p) => {
    if (!p.program_location_id) return false;
    const names = locationNameMap.get(p.program_location_id) ?? [];
    return names.some((n) => n.trim().toLowerCase() === recipientSchool);
  });
  // Sort: programs with a known first_session_date come first (earliest
  // first), then nulls. The first element drives per-program numeric tokens
  // (price, savings, etc.) so we prefer a program with real dates.
  return [...matches].sort((a, b) => {
    const aDate = a.first_session_date ?? "9999";
    const bDate = b.first_session_date ?? "9999";
    return aDate.localeCompare(bDate);
  });
}

// Back-compat shim — used by admin-fallback path which still wants a single
// program for "show the operator one program in the test email".
function resolveRecipientProgram(
  r: Recipient,
  picked: ProgramRow[],
  locationNameMap: Map<string, string[]>,
): ProgramRow | null {
  const all = resolveRecipientPrograms(r, picked, locationNameMap);
  return all[0] ?? null;
}

// Shared with marketing-draft-campaign — KEEP IN SYNC. Auto-derives common
// school-name short forms by stripping " Elementary", " Academy", etc.
// Used by locationNameMap construction so a recipient tagged with a short
// form still matches a picked location whose canonical name has the suffix.
const SCHOOL_SUFFIX_PATTERNS: RegExp[] = [
  / Elementary School$/i,
  / Elementary$/i,
  / Middle School$/i,
  / Middle$/i,
  / High School$/i,
  / Charter School$/i,
  / Charter$/i,
  / Magnet School$/i,
  / Magnet$/i,
  / Academy$/i,
  / School$/i,
];
function expandSchoolNameVariants(name: string): string[] {
  const trimmed = name.trim();
  if (!trimmed) return [];
  const variants = new Set<string>([trimmed]);
  for (const re of SCHOOL_SUFFIX_PATTERNS) {
    const stripped = trimmed.replace(re, "").trim();
    if (stripped && stripped !== trimmed) variants.add(stripped);
  }
  return [...variants];
}

// Per-area camp resolution. Matches recipient.geo_segment to the camp's
// location.district. Sort by start date so the earliest camp's date powers
// {{first_session_date}}. Returns ALL matching camps in the recipient's
// area — {{curriculum}} will join them as a list, mirroring the multi-
// program-school pattern for afterschool.
function resolveRecipientCamps(r: Recipient, picked: CampRow[]): CampRow[] {
  if (!r.geo_segment || picked.length === 0) return [];
  const target = r.geo_segment.trim().toLowerCase();
  const matches = picked.filter((c) => (c.location_district ?? "").trim().toLowerCase() === target);
  return [...matches].sort((a, b) => (a.starts_on ?? "").localeCompare(b.starts_on ?? ""));
}

// ---------------------------------------------------------------------------
// Token resolution
// ---------------------------------------------------------------------------

// TokensInput shape — camps fields added 2026-06-02.
// When recipientCamps is non-empty AND program is null, buildTokensForRecipient
// resolves per-program tokens ({{curriculum}}, {{first_session_date}}) from
// the camps instead of an afterschool program. Both can be present in mixed
// campaigns (operator picked programs + camps via the manual picker) — the
// afterschool path takes precedence when present.
type TokensInput = {
  recipient: Recipient;
  org: Org;
  /**
   * The org's fee config with its end date already applied, resolved ONCE per
   * send rather than per recipient. Every advertised price token is built from
   * this, so a campaign quotes the price a family actually pays. null, or
   * fee_pass_through false, means the advertised price is the base price -
   * which is what an operator who absorbs the fee shows.
   */
  feeOrg: AdvertisedFeeConfig | null;
  program: ProgramRow | null;
  // All picked programs at THIS recipient's school. Drives the {{curriculum}}
  // list-join for multi-program schools. Single-program schools: length 1.
  // Empty when recipient has no school match (admin fallback path supplies
  // the single `program` directly instead).
  recipientPrograms?: ProgramRow[];
  pickedPrograms: ProgramRow[];
  // Camps in THIS recipient's area (matched by program_locations.district
  // === marketing_recipients.geo_segment). When set + program is null,
  // {{curriculum}} and {{first_session_date}} resolve from the camps.
  recipientCamps?: CampRow[];
  pickedCamps?: CampRow[];
  draftInputs: Record<string, unknown>;
  safeRegistrationUrl: string | null;
  // Ids stamped on the register link as utm_campaign / utm_content so a
  // registration can be traced back to the email that brought the family. Only
  // links to our own site are tagged (see _shared/emailAttribution.ts).
  attributionTags?: { campaignId: string; touchpointId: string };
  campaignTopics: string[];
  // Resolved tenant email identity (shared loadOrgBrand cascade) — drives the
  // {{sender_name}}, {{sender_email}}, {{reply_to}} body tokens.
  brand: OrgBrand;
  // TRUE only for mode='test'. The sample child name below is gated on this AND
  // the _internal_admin segment, never on the segment alone — see the note at
  // child_first_name. Defaults false, so any caller that forgets it gets the
  // real-send behaviour, which is the safe direction.
  isTestSend?: boolean;
  // program id -> its 'email' testimonial (loadEmailTestimonials). Absent or
  // missing a key = no quote, so the token's line is removed.
  testimonialByProgram?: Map<string, TestimonialRow>;
};

// One testimonial per distinct program, for the place 'email'. Skipped entirely
// (empty map) when the copy never uses the token, so campaigns that do not use
// it make no extra calls.
//
// FAILURE DIRECTION: a failed lookup means no quote, and the token's line is
// removed from that family's email. The email still sends and says nothing
// untrue; a missing quote is the safe answer, so this does not stop the send.
async function loadEmailTestimonials(
  supabase: SupabaseClient,
  touchpoint: Touchpoint,
  programIds: (string | null | undefined)[],
): Promise<Map<string, TestimonialRow>> {
  const map = new Map<string, TestimonialRow>();
  const tpl = `${touchpoint.payload?.subject ?? ""}\n${touchpoint.payload?.body_html ?? ""}\n${touchpoint.payload?.body_text ?? ""}`;
  if (!tpl.includes(`{{${TESTIMONIAL_TOKEN_KEY}}}`)) return map;
  const ids = [...new Set(programIds.filter((x): x is string => !!x))];
  await Promise.all(ids.map(async (id) => {
    const { data, error } = await supabase.rpc("testimonial_for_program", { p_program_id: id, p_place: "email" });
    if (error) {
      console.warn(`marketing-touchpoint-send: testimonial lookup failed for program ${id}; line removed`, error.message);
      return;
    }
    const row = Array.isArray(data) ? data[0] : null;
    if (row?.quote_text) map.set(id, { quote_text: row.quote_text, credit_line: row.credit_line ?? null });
  }));
  return map;
}

async function buildTokensForRecipient(input: TokensInput & { locationNameMap?: Map<string, string[]> }): Promise<Map<string, string>> {
  const feeOrg = input.feeOrg;
  const { recipient: r, org, brand, program, recipientPrograms, recipientCamps, draftInputs, safeRegistrationUrl, campaignTopics, locationNameMap } = input;
  const isTestSend = input.isTestSend === true;
  const tokens = new Map<string, string>();
  const isInternalAdmin = (r.segments ?? []).includes("_internal_admin");

  // Per-recipient. For internal admin test recipients (no school by design),
  // fall back to the program's school name so the test preview shows real
  // location context instead of "your school".
  const adminSchoolFallback = isInternalAdmin && program?.program_location_id
    ? (locationNameMap?.get(program.program_location_id)?.[0] ?? null)
    : null;

  // SAMPLE VALUES FOR A TEST SEND ONLY.
  //
  // ensureAdminRecipient inserts an email and the _internal_admin segment and
  // nothing else, so an operator's own test row has no parent name and no child.
  // {{child_first_name}} then rendered as NOTHING and the operator read their
  // own email with a hole in the middle of a sentence, with no way to tell
  // whether their families would see the same. Jeff asked exactly that on
  // 2026-09-07. {{school}} already had an admin fallback for this reason
  // (adminSchoolFallback above); the name tokens never got the same treatment.
  //
  // Gated on isTestSend AND isInternalAdmin. The segment ALONE is not enough,
  // and my first version got this wrong: resolveParents with
  // filter.type='master_list' selects every marketing_recipients row in the org
  // with no segment exclusion (marketing-draft-campaign:480), so the operator's
  // own bootstrapped _internal_admin row is inside approved_recipient_ids on a
  // real campaign. On any touchpoint they never test-sent — so dedup does not
  // cover it — the scheduled cron send would have rendered "Nina" as a child's
  // name in a real, unlabelled email: the banner below is gated on isTestSend,
  // so nothing would have said it was invented. Jeff's campaign is master_list.
  // Jessica picked "Nina" on 2026-09-07; the test email says these are samples
  // so nobody mistakes one for a real child on their roster.
  // The PARENT tokens are deliberately NOT seeded, and that is a reversal of my
  // own first attempt. {{first_name}} already falls back to "there", which is
  // exactly what a real family with no parent name on file receives — so the
  // test is accurate as-is. Seeding it read "Hi Sample," instead of "Hi there,"
  // on 36 of the 38 touchpoints that use this token, which is LESS
  // representative, not more. The complaint was the missing CHILD name; only
  // that is seeded.
  tokens.set("first_name", splitFirstName(r.parent_name) || "there");
  tokens.set("parent_name", r.parent_name?.trim() || "");
  // REAL SENDS GET A FALLBACK TOO, and that is a separate fix in the same line.
  // {{first_name}} has always fallen back to "there"; {{child_first_name}} fell
  // back to empty, so a family with no child name on file received the sentence
  // with a gap in it. One of Jeff's 127 contacts is in that state today.
  // Jessica's wording, 2026-09-07: "your child".
  //
  // PREFER THE RESOLVED REGISTRATION OVER THE DENORMALIZED FIELD. r.child_first_name
  // is ONE value per contact, set once at a family's first registration and never
  // corrected for a later one — wrong for any multi-child family once the campaign
  // is scoped to a specific program/term (the 2026-10-01 J2S "Summer 2026 review
  // catch-up" send: 76 blank + 2 stale-placeholder of 229, see
  // project_enrops_su26_review_campaign). resolved_child_first_names comes from
  // get_campaign_recipients() reading the ACTUAL confirmed registration(s) that
  // match this campaign's scope; multiple siblings are listed ("Ava and Liam")
  // rather than one being picked arbitrarily. null (not just absent — see the
  // Recipient type) means "couldn't resolve", so the old field is still the
  // right fallback for a plain master-list send or a contact with no registration
  // at all (e.g. the squarespace_summer import — see the same memory).
  const resolvedChildName = formatChildNameList(r.resolved_child_first_names ?? []);
  tokens.set(
    "child_first_name",
    resolvedChildName || r.child_first_name?.trim() || (isTestSend && isInternalAdmin ? SAMPLE_CHILD_FIRST : "your child"),
  );
  // Last name has no safe generic ("your child Smith" reads wrong), so a real
  // send with no last name still resolves to empty. Seeded for the test only for
  // symmetry with the first name — measured as unused by all 38 touchpoints
  // today, so this is defensive rather than load-bearing.
  tokens.set(
    "child_last_name",
    r.child_last_name?.trim() || (isTestSend && isInternalAdmin ? SAMPLE_CHILD_LAST : ""),
  );
  tokens.set("school", r.school_name?.trim() || adminSchoolFallback || "your school");
  // {{program_name}} / {{program_name_url}} — see APPROVED_TOKENS above for the
  // 2026-10-01 bug this closes (every occurrence of both rendered empty; the
  // star links in the "how did we do" review email all read "...&p=" with
  // nothing after it). No generic fallback text here, deliberately: unlike
  // {{child_first_name}}'s "your child", there is no honest placeholder for a
  // program name — "program_name_url" feeding an empty string into the href
  // is the same failure this fix exists to close, so leaving it blank when
  // r.program_name is unset is the correct behavior for THIS token; the new
  // pre-send check (ScheduleReview) is what catches that case before a send,
  // not a fallback string here.
  const programNameRaw = r.program_name?.trim() || "";
  tokens.set("program_name", programNameRaw);
  tokens.set("program_name_url", programNameRaw ? encodeURIComponent(programNameRaw) : "");
  tokens.set("city", r.city?.trim() || "");
  tokens.set("zip", r.zip?.trim() || "");
  tokens.set("geo_segment", r.geo_segment?.trim() || "");
  tokens.set("unsubscribe_url", await computeUnsubscribeUrl(r.email, org.id));

  // Per-org
  tokens.set("org_name", org.name || "");
  // {{sender_name}} in body context strips a " @ Org" suffix if the operator
  // packed both into default_sender_name (the right shape for an email From
  // header e.g. "Jessica @ Journey to STEAM" — but in a body sign-off that
  // reads like an email address: "— Jessica @ Journey to STEAM"). Stripping
  // gives the natural body version ("— Jessica") without forcing operators
  // to choose between a friendly From header and a clean sign-off.
  // No split for senders without " @ " (e.g. "Sarah Lopez") — used as-is.
  const senderRaw = (brand.sender_name || org.name || "").trim();
  const atIdx = senderRaw.indexOf(" @ ");
  const senderForBody = atIdx > 0 ? senderRaw.slice(0, atIdx).trim() : senderRaw;
  tokens.set("sender_name", senderForBody);
  tokens.set("sender_email", brand.sender_email || "");
  tokens.set("reply_to", brand.reply_to || "");
  // Use the email-safe logo from the shared brand loader (logo_email_url PNG),
  // NOT org.logo_url which may be an SVG that email clients won't render.
  tokens.set("logo_url", brand.logo_url || "");
  // Per-tenant signature (image + text), rendered by the shared helper so it's
  // identical to lifecycle automation email. Empty string when unset → no block.
  tokens.set("signature_block", renderSignatureBlock(brand));
  tokens.set("mailing_address", org.mailing_address || "");
  tokens.set("closer", org.brand_voice?.closer || "");
  tokens.set("phone", org.brand_voice?.phone || "");
  tokens.set("website", org.brand_voice?.website || "");

  // Registration URL — precedence:
  //   1. per-campaign override (operator typed an explicit URL)
  //   2. per-recipient program deep link — lands the family on THIS class at
  //      THEIR school (the public catalog auto-selects the school and highlights
  //      the class). Mirrors buildProgramShareUrl on the frontend. `program` is
  //      already resolved to the picked program at this recipient's school.
  //   3. the org's full catalog (all open classes), when there's no per-recipient
  //      program match (e.g. camps campaigns or a recipient at a non-picked school)
  // Only deep-link programs the public catalog can actually show — the org's
  // active_registration_term (the SAME per-org DB value the public catalog reads
  // via public_org_directory). Single source of truth; no hardcoded term. A deep
  // link for any other term would land on a catalog that can't show that class,
  // so fall back to the full catalog.
  // Same rule as src/lib/classSeasons.js isTermOnSale (see isTermOnSaleForOrg).
  const inCatalogTerm = isTermOnSaleForOrg(org, program?.term);
  const programDeepLink = program?.id && inCatalogTerm ? `${PUBLIC_SITE_URL}/${org.slug}?program=${program.id}` : "";
  const defaultRegisterUrl = `${PUBLIC_SITE_URL}/${org.slug}`;
  const untaggedRegisterUrl = safeRegistrationUrl || programDeepLink || defaultRegisterUrl;
  const registerUrlValue = input.attributionTags
    ? withEmailAttribution(untaggedRegisterUrl, PUBLIC_SITE_URL, input.attributionTags)
    : untaggedRegisterUrl;
  tokens.set("register_url", registerUrlValue);
  // Branded button version of the registration CTA. Ennie places {{register_button}}
  // on its own line for the primary "register" call-to-action so it renders as a
  // button instead of a raw URL. Uses the tenant's own brand color
  // (org_branding.primary_color), validated, with a platform fallback.
  const btnColor = orgPrimaryColor(org);
  tokens.set(
    "register_button",
    registerUrlValue
      ? `<div style="text-align:center;margin:28px 0;"><a href="${escapeHtml(registerUrlValue)}" style="display:inline-block;background:${btnColor};color:#ffffff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Register now &rarr;</a></div>`
      : "",
  );

  // Per-program (from THIS recipient's school's matching program)
  if (program) {
    // {{curriculum}} is HTML in body context — each program wrapped in its OWN
    // <strong>...</strong>, separated by plain " and " / oxford-comma form.
    // Multi-program Cannady parent gets:
    //   <strong>LEGO Brickopolis Architects: Engineering & Design</strong> and <strong>Robotics Builders: Carnival Games & Challenges</strong>
    // Each program is bolded; the "and" between them is NOT bolded — fixes
    // the "looks like one class name" problem Jessica caught.
    // Subject lines (plaintext) strip the tags at replaceTokens time, so
    // subjects read naturally: "LEGO X and Robotics Y".
    // The other per-program tokens (price, savings, dates) intentionally use
    // ONLY the first program — they don't have a clean "list-of-prices"
    // shape, and Ennie's body usually phrases them singularly. For
    // multi-program schools where prices differ, the body shows the price
    // for the first program only.
    const allPrograms = (recipientPrograms && recipientPrograms.length > 0) ? recipientPrograms : [program];
    const curriculumNames = allPrograms.map((p) => p.curriculum).filter((s) => typeof s === "string" && s.trim().length > 0);
    const bolded = curriculumNames.map((n) => `<strong>${escapeHtml(n)}</strong>`);
    let curriculumHtml = "";
    if (bolded.length === 0) curriculumHtml = "";
    else if (bolded.length === 1) curriculumHtml = bolded[0];
    else if (bolded.length === 2) curriculumHtml = `${bolded[0]} and ${bolded[1]}`;
    else curriculumHtml = `${bolded.slice(0, -1).join(", ")}, and ${bolded[bolded.length - 1]}`;
    tokens.set("curriculum", curriculumHtml);
    tokens.set("day_of_week", program.day_of_week || "");
    tokens.set("first_session_date", program.first_session_date ? formatHumanDate(program.first_session_date) : "");
    // The deadline THIS parent is working against.
    //
    // The deadline THIS parent is working against: counted back from the EARLIEST
    // start date among the classes this recipient is being told about. {{curriculum}}
    // names ALL of a school's picked programs, so one date has to be safe for every
    // name in the sentence; the earliest is. (This used to render EMPTY when the
    // classes started on different days, which left "Register by  to be sure of your
    // spot" in the Dec 15 subject and body - see _shared/earliestStart.ts.) Each
    // class's own date still prints in {{program_details}}.
    //
    // Empty only when there is nothing safe to count back from: a class with no
    // start date. Never guess a deadline. The close window is org-wide.
    tokens.set(
      "registration_close_date",
      registrationCloseDate(
        earliestStartDate(allPrograms.map((p) => p.first_session_date)),
        org.registration_close_days_before,
      ),
    );

    // {{program_details}} — one <li> per program at this recipient's school,
    // each with its OWN deadline. Sorted by start date so the soonest class,
    // and the soonest deadline, is read first.
    tokens.set(
      "program_details",
      buildProgramDetails(allPrograms, org.registration_close_days_before, feeOrg),
    );
    tokens.set("session_count", program.session_count != null ? String(program.session_count) : "");
    // ALL-IN. These tokens are the only way a price reaches a marketing email -
    // the copywriter is forbidden from writing dollar amounts inline - so this
    // is the one place that decides what a family is quoted.
    //
    // ONE PRICE FOR ONE PROGRAM, A RANGE FOR SEVERAL AT DIFFERENT PRICES. A
    // school running a $285 and a $299 class used to quote every family the first
    // one's price. Same prices (the usual case) are unchanged.
    const distinctRegular = new Set(allPrograms.map((p) => p.price_cents).filter((c) => c > 0));
    const distinctEarly = new Set(allPrograms.map((p) => p.early_bird_price_cents).filter((c): c is number => c != null && c > 0));
    // Mixed = different regular OR early-bird prices across this school's programs.
    // Then the early bird is quoted only if EVERY program has one (a range that
    // skips a class would promise it a discount it does not have), and the saving
    // only if it is the same for all (else "" and the copy omits it).
    const mixedPrices = distinctRegular.size > 1 || distinctEarly.size > 1;
    const everyEarly = allPrograms.every((p) => (p.early_bird_price_cents ?? 0) > 0);
    const savingLabels = new Set(allPrograms.map((p) => advertisedSavingLabel(p.price_cents, p.early_bird_price_cents, feeOrg)));
    tokens.set("regular_price", mixedPrices ? advertisedPriceRangeLabel(allPrograms.map((p) => p.price_cents), feeOrg) : advertisedPriceLabel(program.price_cents, feeOrg));
    tokens.set("early_bird_price", mixedPrices ? (everyEarly ? advertisedPriceRangeLabel(allPrograms.map((p) => p.early_bird_price_cents), feeOrg) : "") : advertisedPriceLabel(program.early_bird_price_cents, feeOrg));
    tokens.set("early_bird_deadline", program.early_bird_deadline ? formatHumanDate(program.early_bird_deadline) : "");
    // Like for like: both sides all-in, or the advertised saving moves by the
    // difference between two fees and states a discount nobody gets.
    tokens.set("savings", mixedPrices ? (savingLabels.size === 1 ? [...savingLabels][0] : "") : advertisedSavingLabel(program.price_cents, program.early_bird_price_cents, feeOrg));
    // vip_price is left BARE on purpose. A VIP bundle is three registrations
    // and therefore three fees, and this column holds only the full-year
    // total - the per-term figure it would have to be split into is not here,
    // and inventing one would advertise a price no cart produces. No program
    // in production has this column set (checked 21 Sept), so nothing is
    // quoted from it today; it needs the per-term price before it can be
    // advertised all-in.
    tokens.set("vip_price", program.vip_price_cents ? `$${(program.vip_price_cents / 100).toFixed(0)}` : "");
  } else if ((recipientCamps?.length ?? 0) > 0) {
    // Camps mode — per-area camp tokens.
    // {{curriculum}}    = bolded list of camp names in THIS recipient's area
    // {{first_session_date}} = earliest start date among those camps
    // {{camp_details}}  = an HTML <ul> with each camp's name + venue + date
    //                     range, scoped to this recipient's area. Use this
    //                     instead of {{curriculum}} when the operator wants
    //                     parents to see specific dates + venues per camp
    //                     (almost always — that's what helps parents register).
    // Camps don't have per-program early_bird / session_count / day_of_week
    // (multi-day, multi-week) — leave those tokens empty so Ennie's body
    // (per the CAMPS MODE prompt rule) doesn't emit them.
    const camps = recipientCamps!;
    const names = camps.map((c) => c.curriculum_name).filter((s) => typeof s === "string" && s.trim().length > 0);
    const bolded = names.map((n) => `<strong>${escapeHtml(n)}</strong>`);
    let curriculumHtml = "";
    if (bolded.length === 0) curriculumHtml = "";
    else if (bolded.length === 1) curriculumHtml = bolded[0];
    else if (bolded.length === 2) curriculumHtml = `${bolded[0]} and ${bolded[1]}`;
    else curriculumHtml = `${bolded.slice(0, -1).join(", ")}, and ${bolded[bolded.length - 1]}`;
    tokens.set("curriculum", curriculumHtml);
    tokens.set("first_session_date", camps[0]?.starts_on ? formatHumanDate(camps[0].starts_on) : "");

    // {{camp_details}} — per-area camp list with venue + dates. Inline so
    // operator can wrap in <p> or nothing. Sorted by start date.
    const sortedForDetails = [...camps].sort((a, b) => (a.starts_on ?? "").localeCompare(b.starts_on ?? ""));
    const detailItems = sortedForDetails.map((c) => {
      const name = escapeHtml(c.curriculum_name ?? "");
      const venue = escapeHtml(c.location_name ?? "");
      const start = c.starts_on ? formatHumanDate(c.starts_on) : "";
      const end = c.ends_on ? formatHumanDate(c.ends_on) : "";
      const dateRange = start && end && start !== end ? `${start}–${end}` : (start || end || "");
      const parts = [`<strong>${name}</strong>`];
      if (venue) parts.push(`at ${venue}`);
      if (dateRange) parts.push(`(${dateRange})`);
      return `<li>${parts.join(" ")}</li>`;
    });
    tokens.set("camp_details", detailItems.length > 0 ? `<ul>${detailItems.join("")}</ul>` : "");

    // Per-area camp price tokens. Only emit when ALL camps in the recipient's
    // area share the same price — otherwise quoting one camp's price for the
    // batch would mislead parents (e.g., $275 half-day mentioned in an email
    // that also features a $450 full-day camp). Mixed or any-null → empty so
    // Ennie's body omits the price line. Partner-run camps keep price_cents
    // null on purpose (we don't set their prices) which correctly suppresses.
    // ALL-IN, exactly like the programs branch above. These were left bare when
    // blocker 3 converted the programs branch, while the savings token below
    // WAS converted - so a camp email quoted two bare prices and an all-in
    // saving, and the three numbers did not agree with each other. Found by the
    // code review of blockers 1-3 on 2026-09-21.
    //
    // It was inert at the time only because J2S is the one org with camp
    // sessions and J2S absorbs the fee, which renders every number bare and
    // self-consistent. It would have started quoting families the wrong price
    // on the first camp campaign after the pricing flip.
    //
    // advertisedPriceLabel returns '' for a null or non-positive price, which
    // is the same suppression the `!= null` checks used to do by hand; the
    // samePrice / sameEb guards stay because they answer a different question -
    // whether one price can speak for the whole batch.
    const campPrices = camps.map((c) => c.price_cents);
    const allPriced = campPrices.length > 0 && campPrices.every((p) => p != null);
    const samePrice = allPriced && campPrices.every((p) => p === campPrices[0]);
    tokens.set("regular_price", samePrice ? advertisedPriceLabel(campPrices[0], feeOrg) : "");

    const ebPrices = camps.map((c) => c.early_bird_price_cents);
    const allEb = ebPrices.length > 0 && ebPrices.every((p) => p != null);
    const sameEb = allEb && ebPrices.every((p) => p === ebPrices[0]);
    tokens.set("early_bird_price", sameEb ? advertisedPriceLabel(ebPrices[0], feeOrg) : "");

    tokens.set("savings",
      samePrice && sameEb ? advertisedSavingLabel(campPrices[0], ebPrices[0], feeOrg) : "");

    const deadlines = camps.map((c) => c.early_bird_deadline);
    const allDeadlined = deadlines.length > 0 && deadlines.every((d) => d != null);
    const sameDeadline = allDeadlined && deadlines.every((d) => d === deadlines[0]);
    tokens.set("early_bird_deadline", sameDeadline && deadlines[0] != null ? formatHumanDate(deadlines[0]) : "");

    // Camps still don't have per-program session_count, day_of_week, or vip_price.
    // registration_close_date is deliberately empty too: the org's close window
    // is an afterschool-term practice, and a recipient's area can hold camps with
    // several different start dates, so there is no single honest deadline to
    // print. Camp copy states dates inline from KNOWN PROGRAM DETAILS instead.
    for (const k of ["day_of_week", "session_count", "vip_price", "registration_close_date", "program_details"]) {
      tokens.set(k, "");
    }
  } else {
    // No matching program AND no matching camps — leave per-program tokens empty
    for (const k of ["curriculum", "day_of_week", "first_session_date", "session_count", "regular_price", "early_bird_price", "early_bird_deadline", "savings", "vip_price", "camp_details", "registration_close_date", "program_details"]) {
      tokens.set(k, "");
    }
  }
  // For the afterschool path, camp_details doesn't apply — set empty so the
  // token still resolves (empty replacement) if Ennie ever emits it.
  if (program && !tokens.has("camp_details")) tokens.set("camp_details", "");

  // Per-campaign
  tokens.set("topic", campaignTopics[0] || "");
  tokens.set("topics_list", campaignTopics.join(", "));
  const promo = (draftInputs.promo as { code?: string } | undefined);
  tokens.set("promo_code", promo?.code || "");
  tokens.set("promo_amount", ""); // task #6 wires this when promo step ships

  // VIP/annual-pass block. Resolves to an HTML paragraph for recipients whose
  // school offers it, or an empty string for excluded schools (so Ennie can
  // safely place {{vip_block}} in the body once and the resolver handles
  // per-school suppression). Cases that resolve to empty string:
  //   1. Org has no vip_offering or it's disabled
  //   2. Recipient's school is in vip_offering.excluded_location_ids
  //   3. Recipient has no matching program (no signal to know if VIP applies)
  // For admin test recipients: render the block as if their fallback program's
  // school offers VIP, so the operator sees realistic preview output.
  tokens.set("vip_block", buildVipBlock(org.vip_offering, program?.program_location_id ?? null));

  // {{testimonial_for_location}}: this recipient's program's quote, or "" (and
  // replaceTokens then removes the line it sits on). No program = no quote.
  tokens.set(
    TESTIMONIAL_TOKEN_KEY,
    renderTestimonialHtml(program?.id ? input.testimonialByProgram?.get(program.id) : null),
  );

  return tokens;
}

// Renders the VIP block for one recipient. Returns "" for the three suppression
// cases above. Output is INLINE content (no outer <p>) — Ennie typically wraps
// the {{vip_block}} token in a <p>...</p> in the body, so emitting our own <p>
// here would produce nested <p><p>...</p></p> (invalid HTML; Outlook in
// particular adds awkward spacing). The caller's <p> wraps our inline content
// cleanly. When the block resolves to empty string (suppressed schools),
// postCleanCopy collapses the resulting empty <p></p>.
function buildVipBlock(
  offering: VipOffering | null,
  recipientLocationId: string | null,
): string {
  if (!offering || !offering.enabled) return "";
  if (!recipientLocationId) return ""; // unknown school -> don't gamble
  const excluded = offering.excluded_location_ids ?? [];
  if (excluded.includes(recipientLocationId)) return "";

  const label = escapeHtml(offering.label ?? "Annual pass");
  const desc = escapeHtml(offering.description ?? "");
  const priceStr = offering.price_cents
    ? ` for $${(offering.price_cents / 100).toFixed(0)}/year`
    : "";
  // The phrasing keeps the operator's `description` verbatim (their voice) and
  // wraps it in a checkout-CTA frame. Matches the PURCHASABLE-ADD-ONS rule —
  // it's selectable at registration, not a sales call.
  return `🔑 <strong>Want the full year?</strong> Look for the ${label} option at checkout${priceStr}. ${desc}`;
}

// ---------------------------------------------------------------------------
// Token replacement + post-pass cleanup
// ---------------------------------------------------------------------------

// Replaces {{token}} placeholders. `html=true` escapes the value before insert
// (defends against malicious / weird recipient data like '<script>' in name).
//
// PRE_RENDERED_HTML_TOKENS bypass escaping because they're built by THIS
// function with known-safe content (operator's brand_voice strings already
// passed through escapeHtml inside the builder). Escaping them again would
// turn <strong> into &lt;strong&gt; and the operator's apostrophes into
// &#39;, both rendering as literal text in the email — bug surfaced
// 2026-06-02 when Cascadia-excluded vs Cascadia-included previews showed
// raw HTML tags. All OTHER tokens still get escaped: they come from
// recipient data (parent_name, school) which could contain <script> etc.
// program_details belongs here for the same reason camp_details does: it is a
// <ul> this function builds, with every interpolated value already passed
// through escapeHtml inside the builder. Escaping it again would ship literal
// "&lt;li&gt;" to parents.
// testimonial_for_location too: renderTestimonialHtml escapes the quote and
// credit itself and adds only <em> and <br>.
const PRE_RENDERED_HTML_TOKENS = new Set(["vip_block", "curriculum", "camp_details", "program_details", "register_button", TESTIMONIAL_TOKEN_KEY]);

// opts.multiline says whether the destination can hold line breaks. The
// text/plain body can; a subject line cannot (a newline in a Resend subject is
// at best stripped, at worst rejected), so the two plaintext destinations need
// DIFFERENT separators, not the same one.
function replaceTokens(
  text: string,
  tokens: Map<string, string>,
  opts: { html: boolean; multiline?: boolean },
): string {
  // No quote for this recipient: the LINE holding the token goes, not just the
  // token, so a lead-in like "Here is what one family said:" never ends in
  // nothing. Done here because every subject/body/text render passes through.
  if (!(tokens.get(TESTIMONIAL_TOKEN_KEY) ?? "")) {
    text = dropEmptyTestimonialLines(text, opts);
  }
  return text.replace(/\{\{(\w+)\}\}/g, (full, key) => {
    if (!APPROVED_TOKENS.has(key)) {
      console.warn(`marketing-touchpoint-send: unknown token {{${key}}} in body — replacing with empty`);
      return "";
    }
    const value = tokens.get(key) ?? "";
    if (PRE_RENDERED_HTML_TOKENS.has(key)) {
      // Body context: emit the HTML as-is (token already contains the right tags).
      if (opts.html) return value;
      // Plaintext context. Block-level tags have to become a SEPARATOR, not
      // nothing: stripping them bare ran every row of a list together, e.g.
      // "...close Wednesday, September 2.Robotics Builders: Carnival Games..."
      // in the text/plain part of a real send (caught 2026-08-10 off a staging
      // capture of body_text). Affects program_details and camp_details alike.
      const sep = opts.multiline ? "\n" : " ";
      return value
        .replace(/<\/li>|<\/p>|<\/div>|<br\s*\/?>/gi, sep)
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'")
        .replace(/&#39;/g, "'")
        // Named entities our own builders emit. register_button ships
        // "Register now &rarr;", which reached recipients as that literal text
        // in every plaintext part until now.
        .replace(/&rarr;/g, "->")
        .replace(/&nbsp;/g, " ")
        // Collapse whatever the separator over-produced: a <ul> wrapping <li>s
        // yields a leading break, and </p><p> yields two.
        .replace(opts.multiline ? /\n{3,}/g : /\s{2,}/g, opts.multiline ? "\n\n" : " ")
        .trim();
    }
    return opts.html ? escapeHtml(value) : value;
  });
}

// Cleans up common patterns that result from empty token substitution.
// "save  off" -> "save", "Starts: " on its own line -> remove the line, etc.
// Conservative — we'd rather leave a small artifact than mangle real copy.
function postCleanCopy(text: string): string {
  return text
    // "save  off" / "save  off the regular" -> "save off the regular" (avoid double space)
    .replace(/save\s+off/gi, "save off")
    // Empty "Starts:" / "Sessions:" / similar bullets — strip the line.
    //
    // Only a SHORT label qualifies. The rule used to match any line ending in a
    // colon, which quietly deleted the operator's lead-in sentence from the
    // text/plain part: "Here is what is running at Beatrice Morrow Cannady this
    // fall:" vanished while surviving in the HTML (caught 2026-08-10). That is
    // the exact sentence shape the drafting guidance now asks for above a
    // {{program_details}} list, so the old rule ate the recommended copy.
    //
    // A label whose value went empty is short and contains no sentence
    // ("Starts:", "Sessions:", "Early bird deadline:" = 20 chars). A lead-in is
    // a sentence, and the ones that caused this bug run 45+ characters.
    //
    // KNOWN LIMIT, measured not assumed: a SHORT lead-in is still eaten.
    // "What you get:" is 13 characters and gets stripped exactly as before.
    // The length test is a proxy - the real signal is whether the label's value
    // resolved to empty, which is only knowable at substitution time, not from
    // the finished string. Fixing it properly means having replaceTokens record
    // which tokens came back empty and cleaning those lines specifically.
    // Until then: keep a list lead-in longer than 30 characters, or end it
    // without a colon.
    //
    // \r is in the trailing class so a CRLF body still matches. Dropping it
    // regressed "Starts: \r\n" - the old `\s*` absorbed the \r and this one
    // must too. Caught by diffing the two regexes over both line endings.
    .replace(/^([^\n.!?]{0,29}:[ \t\r]*)$\n/gm, "")
    // Empty <p></p> left behind when a token (e.g. {{vip_block}}) resolves to
    // empty string for an excluded school. Without this cleanup, the operator
    // would see a blank vertical gap where the suppressed block used to live.
    // Tolerates whitespace + optional <br> inside the empty paragraph.
    .replace(/<p>\s*(?:<br\s*\/?>)?\s*<\/p>/gi, "")
    // Collapse 2+ spaces to 1 (keeps line breaks)
    .replace(/[ \t]{2,}/g, " ")
    // Trim trailing whitespace on each line
    .replace(/[ \t]+$/gm, "");
}

// Wraps Ennie's body in a minimal email shell. Provides:
// - doctype + mobile viewport
// - max-width container with light card styling
// - footer with unsubscribe link (CAN-SPAM compliance) and explanation
// Tokens in the shell (org_name, unsubscribe_url, sender_name) are already
// resolved at this point — they're pre-replaced by replaceTokens before
// being passed in.
function wrapInEmailShell(innerHtml: string, tokens: Map<string, string>): string {
  const orgName = tokens.get("org_name") || "";
  const senderName = tokens.get("sender_name") || orgName;
  const unsubscribeUrl = tokens.get("unsubscribe_url") || "";
  const logoUrl = tokens.get("logo_url") || "";
  const mailingAddress = (tokens.get("mailing_address") || "").trim();
  // Pre-rendered by renderSignatureBlock(brand). "" ONLY when the org has neither
  // a signature nor a reply address of its own — since 2026-09-22 it also carries
  // a contact line, so an org that set no signature still gets a block.
  const signatureBlock = tokens.get("signature_block") || "";

  // Defensive: if for some reason unsubscribe_url didn't resolve, don't render
  // an empty <a href=""> — Resend would still send but the link would be broken.
  // Better to omit and let CAN-SPAM compliance fail loudly (we'd notice in QA)
  // than to ship a broken unsubscribe.
  const unsubBlock = unsubscribeUrl
    ? `<a href="${escapeHtml(unsubscribeUrl)}" style="color:#6b7280;text-decoration:underline;">Unsubscribe</a>`
    : "";

  const logoBlock = logoUrl
    ? `<div style="text-align:center;margin-bottom:16px;"><img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(orgName)}" style="max-width:160px;height:auto;"></div>`
    : "";

  // Physical postal address (CAN-SPAM). Rendered under the unsubscribe line
  // only when the org has set one — J2S has none yet and must keep sending.
  const addressBlock = mailingAddress
    ? `<br><div style="margin-top:4px;">${escapeHtml(mailingAddress)}</div>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(orgName)}</title>
</head>
<body style="margin:0;padding:0;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;line-height:1.55;">
<div style="max-width:600px;margin:0 auto;padding:24px 16px;">
<div style="background:#ffffff;border-radius:10px;padding:32px 28px;box-shadow:0 1px 3px rgba(0,0,0,0.05);">
${logoBlock}
${innerHtml}
${signatureBlock}
</div>
<div style="margin-top:16px;padding:0 12px;font-size:11px;color:#6b7280;line-height:1.6;text-align:center;">
You're receiving this because your family is on ${escapeHtml(senderName || orgName || "our")}'s mailing list.
${unsubBlock ? `<br>${unsubBlock}` : ""}${addressBlock}
</div>
</div>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function splitFirstName(parentName: string | null): string {
  if (!parentName) return "";
  const t = parentName.trim().split(/\s+/);
  return t[0] || "";
}

// Joins an array of strings with natural-language conjunctions:
//   []                    -> ""
//   ["a"]                 -> "a"
//   ["a", "b"]            -> "a and b"
//   ["a", "b", "c"]       -> "a, b, and c"
// Used for {{curriculum}} in multi-program-school recipients (e.g. a Cannady
// parent enrolled in two of the picked programs gets a body that reads
// "LEGO Brickopolis Architects and Robotics Builders" instead of just one).
function joinNaturally(items: string[]): string {
  const xs = items.filter((s) => typeof s === "string" && s.trim().length > 0);
  if (xs.length === 0) return "";
  if (xs.length === 1) return xs[0];
  if (xs.length === 2) return `${xs[0]} and ${xs[1]}`;
  return `${xs.slice(0, -1).join(", ")}, and ${xs[xs.length - 1]}`;
}

function formatHumanDate(iso: string): string {
  try {
    const d = new Date(iso + "T00:00:00");
    return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  } catch {
    return iso;
  }
}

// {{registration_close_date}} — the day registration closes for one program,
// formatted the same way as every other date token ("Monday, August 24").
//
// Date-only arithmetic, deliberately: the "+T00:00:00" parse makes this a LOCAL
// midnight, so subtracting whole days can never roll across a boundary the way a
// UTC parse of a bare "YYYY-MM-DD" would (that lands at 00:00Z, and in any
// western timezone the previous calendar day). Parents in Portland got the wrong
// day out of exactly that mistake elsewhere.
//
// Returns "" for a missing start date, an unparseable one, or a null/negative
// window — an empty token drops the deadline sentence, which is the safe
// failure. Never guess a deadline: a wrong date in a marketing email is a
// promise the operator has to honor.
function registrationCloseDate(
  firstSessionDate: string | null,
  daysBefore: number | null,
): string {
  if (!firstSessionDate) return "";
  const days = typeof daysBefore === "number" && Number.isFinite(daysBefore) && daysBefore >= 0
    ? Math.floor(daysBefore)
    : null;
  if (days === null) return "";
  const d = new Date(firstSessionDate + "T00:00:00");
  if (Number.isNaN(d.getTime())) return "";
  d.setDate(d.getDate() - days);
  return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
}

// {{program_details}} — the afterschool sibling of {{camp_details}}. One <li>
// per program at this recipient's school, each carrying its own day, start
// date, session count and sign-up deadline.
//
// Why a list and not a sentence: {{curriculum}} names every program a school
// runs, but the inline tokens beside it ({{first_session_date}},
// {{registration_close_date}}, {{regular_price}}) describe only ONE of them.
// At Beatrice Morrow Cannady, which runs three fall classes on three different
// dates, no single sentence can be true about all three. A row each is.
//
// Renders "" for an empty list, so postCleanCopy's empty-paragraph rule strips
// the wrapper the operator put it in. That is the whole advantage over an
// inline token: nothing can be left dangling mid-sentence.
//
// Every interpolated value is escaped here, which is why the token is listed in
// PRE_RENDERED_HTML_TOKENS and skips escaping at substitution time.
function buildProgramDetails(
  programs: ProgramRow[],
  daysBefore: number | null,
  feeOrg?: AdvertisedFeeConfig | null,
): string {
  // Each row names its OWN price, but only when the programs here are priced
  // differently - the inline {{regular_price}} then reads "low to high" and a
  // family needs to see which class costs what. Same price everywhere: unchanged.
  const showPrices = new Set(programs.map((p) => p.price_cents).filter((c) => c > 0)).size > 1;
  const sorted = [...programs].sort((a, b) =>
    (a.first_session_date ?? "9999").localeCompare(b.first_session_date ?? "9999")
  );
  const items = sorted.map((p) => {
    const name = escapeHtml(p.curriculum ?? "");
    if (!name) return "";
    // Each fragment is added only when we actually have the value, so a program
    // missing a start date degrades to just its name rather than emitting
    // "starting ." — the same failure the inline token was suppressed for.
    const bits: string[] = [];
    // A CAMP IS NOT "MONDAYS". Its day_of_week holds only its first day, so this
    // line advertised a Mon-Thu winter camp to families as "Mondays, starting
    // December 21". programScheduleLabel is the one Deno spelling of when a
    // program runs - the same one behind the Stripe checkout line, the roster a
    // school gets and the instructor offer emails.
    //
    // The camp label already names its dates, so "starting <first day>" is
    // dropped for one: it would say December 21 twice in the same sentence.
    //
    // A WEEKLY CLASS IS UNCHANGED. It keeps pluralDay, which deliberately
    // ECHOES anything that is not a plain weekday ("Mon/Wed" typed by an
    // operator) rather than guessing - a rule programScheduleLabel does not
    // have, so the class branch is left exactly as it was.
    if (isCampProgram(p)) {
      const when = programScheduleLabel(p);
      if (when) bits.push(escapeHtml(when));
    } else {
      const day = (p.day_of_week ?? "").trim();
      if (day) bits.push(escapeHtml(pluralDay(day)));
      if (p.first_session_date) bits.push(`starting ${escapeHtml(formatHumanDate(p.first_session_date))}`);
    }
    const close = registrationCloseDate(p.first_session_date, daysBefore);
    // "Register by", NOT "Sign-ups close". The platform never closes registration:
    // nothing in create-registration, create-checkout or the registration page
    // reads registration_close_days_before, so a family can still register after
    // this date (16% of fall registrations did). The date is the operator's own
    // decision day - the day she checks minimum enrollment and runs or holds the
    // class - so it is asked of the family, not promised as a wall. Saying
    // "close" taught families to ignore the date the first time it did not.
    const closeSentence = close ? ` Register by ${escapeHtml(close)}.` : "";
    // Name on its own line, not "Name: Mondays, ...". Curriculum names carry
    // their own colon ("Pokemon Game Makers: LEGO Game Design"), so a colon
    // separator here produces two in one breath and the eye stops reading.
    // "(1 sessions)" is a real row, not a hypothetical: LEGO Game Makers Camp at
    // Multnomah County Library runs a single session (2026-10-01). The existing
    // {{session_count}} token emits a bare number and leaves the noun to the
    // operator's copy, so this is the first place the platform has to agree with
    // itself about the plural.
    const sessions = p.session_count != null
      ? ` (${p.session_count} ${p.session_count === 1 ? "session" : "sessions"})`
      : "";
    const schedule = bits.length > 0 ? `${bits.join(", ")}${sessions}.` : "";
    // Assembled from whichever halves exist rather than hanging the deadline off
    // the schedule being present. Today a deadline implies a start date implies
    // a schedule, so the coupling would hold - but it would hold by accident,
    // and the next person to add a field here should not have to notice that.
    const priceLabel = showPrices ? advertisedPriceLabel(p.price_cents, feeOrg) : "";
    const priceSentence = priceLabel ? ` ${escapeHtml(priceLabel)}.` : "";
    const detail = (schedule || closeSentence || priceSentence) ? `<br>${schedule}${priceSentence}${closeSentence}` : "";
    return `<li><strong>${name}</strong>${detail}</li>`;
  }).filter((s) => s.length > 0);
  return items.length > 0 ? `<ul>${items.join("")}</ul>` : "";
}

// "Monday" -> "Mondays", so a recurring class reads as recurring. Left alone if
// the operator already pluralized it or entered something with punctuation
// ("Mon/Wed"), because guessing at those produces worse copy than echoing what
// they typed.
function pluralDay(day: string): string {
  if (/^(monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i.test(day)) return `${day}s`;
  return day;
}

function extractTopics(what: Record<string, unknown> | undefined): string[] {
  if (!what) return [];
  if (Array.isArray((what as { topics?: unknown }).topics)) return ((what as { topics: unknown[] }).topics).filter((x) => typeof x === "string") as string[];
  return [];
}

// ---------------------------------------------------------------------------
// Resend send
// ---------------------------------------------------------------------------

// DELETED 2026-08-01: a single-send sendViaResend() with zero callers. Its
// comment claimed it was "kept in sync" with the live batch path, but it had
// already drifted — it built the From from raw fromName/fromEmail args and set
// reply_to to the From address, which is exactly the pattern this pass removes.
// A dead copy of the old shape is a landmine, not a spare.
//
// Resend batch endpoint: POST /emails/batch with an array of email objects
// (up to 100). Returns { data: [{id}, ...] } on success — one id per email
// in the SAME ORDER as the request. On rate-limit / auth / validation
// failure, the entire batch is rejected with a single error.
async function sendBatchViaResend(
  emails: Array<{
    from: string;
    reply_to: string;
    to: string[];
    subject: string;
    html: string;
    text: string | null;
    // RFC 2369/8058 unsubscribe headers. Absent on any email whose unsubscribe
    // URL failed to build; Resend passes whatever is here straight through.
    headers?: Record<string, string>;
  }>,
  // Epoch ms after which a 429 is no longer retried (the send loop's budget).
  deadlineAt: number,
): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> {
  // ONLY a 429 is retried: Resend refused the whole request before processing,
  // so nothing went out. See _shared/resendRateLimit.ts for why 5xx/network
  // errors are not.
  const { res, retries } = await fetchWithRateLimitRetry(
    () => fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(emails),
    }),
    { deadlineAt },
  );
  if (!res.ok) {
    const body = await res.text();
    const tried = retries > 0 ? ` (after ${retries} ${retries === 1 ? "retry" : "retries"})` : "";
    return { ok: false, error: `resend batch ${res.status}${tried}: ${body.slice(0, 300)}` };
  }
  const data = await res.json();
  // Resend batch response shape: { data: [{ id: "..." }, ...] }. Defensive
  // about variants: handle either { data: [...] } or a top-level array.
  const arr = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : null);
  if (!arr) {
    return { ok: false, error: `resend batch returned unexpected shape: ${JSON.stringify(data).slice(0, 200)}` };
  }
  return { ok: true, ids: arr.map((it: { id?: string }) => it?.id ?? "") };
}

// ---------------------------------------------------------------------------
// Unsubscribe URL signing (mirrors marketing-send/index.ts)
// ---------------------------------------------------------------------------

async function computeUnsubscribeUrl(email: string, orgId: string): Promise<string> {
  // Mirrors lifecycle-automations-cron: with no secret, return "" rather than a
  // URL signed with the literal string "undefined". "" makes wrapInEmailShell
  // omit the footer block and listUnsubscribeHeaders return {}, so nothing
  // renders a link that cannot work. The serve() guard above already refuses the
  // send outright; this is the second line of defence for any future caller.
  if (!unsubscribeConfigured()) return "";
  const lowered = email.toLowerCase();
  const token = await hmacToken(lowered, orgId);
  const params = new URLSearchParams({ email: lowered, org: orgId, t: token });
  return `${UNSUBSCRIBE_ENDPOINT}?${params.toString()}`;
}

async function hmacToken(email: string, orgId: string): Promise<string> {
  // unsubscribeSecretRaw() is READ HERE, at call time — not cached — same
  // reasoning as its own doc comment: a long-lived isolate must pick up a
  // secret added after cold start on the very next request.
  return hmacBase64Url(unsubscribeSecretRaw(), `${email}:${orgId}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Decode a JWT payload (base64url-decoded middle segment). Does NOT verify
// the signature — Supabase's middleware already did that before this function
// ran. We just need to read claims (role, sub, etc.) to route auth.
function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = atob(padded);
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Preview rendering (no send, no DB writes)
// ---------------------------------------------------------------------------
//
// Returns the rendered subject + body for a single school. Used by the
// per-school preview dropdown in TouchpointCard so the operator can flip
// through schools and confirm each rendering before approve. Mirrors the
// real send code path: same program lookup, same token resolution, same
// HTML shell wrapper, same post-clean. The only difference is no Resend
// call and no marketing_sends insert.
//
// Inputs:
//   - campaign, touchpoint, org: already loaded by the main handler
//   - locationId: program_location_id (a school) to render for
//
// Output: { subject, body_html, body_text, used_school_name, vip_block_shown }
async function renderPreview(
  supabase: SupabaseClient,
  campaign: Campaign,
  touchpoint: Touchpoint,
  org: Org,
  brand: OrgBrand,
  downloadButtonsHtml: string,
  downloadButtonsText: string,
  locationId: string,
): Promise<Response> {
  // The preview prices exactly as the send does. Resolved here rather than
  // passed in because renderPreview is reached by its own route - but it is
  // the SAME function and the same org row, so an operator approving copy sees
  // the number their families will receive. Two different answers here would
  // be the worst kind of bug: invisible until after the send.
  const feeOrg: AdvertisedFeeConfig = {
    ...resolveFeeConfig(org as unknown as Parameters<typeof resolveFeeConfig>[0], await loadPlatformFeeDefaults(supabase)),
    fee_pass_through: (org as unknown as { fee_pass_through?: boolean | null }).fee_pass_through ?? false,
  };

  // Load the picked programs (campaign-wide) so per-school token resolution
  // can find the program at this location.
  const draftInputs = (campaign.draft_inputs ?? {}) as Record<string, unknown>;
  const what = draftInputs.what as Record<string, unknown> | undefined;
  const programIds = Array.isArray(what?.program_ids) ? (what!.program_ids as string[]) : [];

  let pickedPrograms: ProgramRow[] = [];
  if (programIds.length > 0) {
    const { data: progs, error: progsErr } = await supabase
      .from("programs")
      .select("id, curriculum, term, program_location_id, day_of_week, class_days, end_date, first_session_date, session_count, price_cents, early_bird_price_cents, early_bird_deadline, vip_price_cents, price_schedule_full_cents")
      .eq("organization_id", campaign.organization_id)
      // Exclude cancelled programs so a program cancelled after a draft was built
      // isn't advertised (parity with the camp render).
      .neq("status", "cancelled")
      .in("id", programIds);
    // A failed read is NOT "no programs": sending on would mail every family a
    // campaign with blank prices and program details. Stop instead.
    if (progsErr) throw new Error(`program lookup: ${progsErr.message}`);
    pickedPrograms = ((progs ?? []) as Array<ProgramRow & { price_schedule_full_cents?: number | null }>)
      .map(withRegularPrice);
  }

  // Load picked camps too — for camps campaigns, per-recipient resolution
  // filters by the recipient's geo_segment / district.
  const campIds = Array.isArray(what?.camp_session_ids) ? (what!.camp_session_ids as string[]) : [];
  let pickedCamps: CampRow[] = [];
  if (campIds.length > 0) {
    const { data: camps } = await supabase
      .from("camp_sessions")
      .select("id, curriculum_name, location_id, location_name, starts_on, ends_on, start_time, end_time, price_cents, early_bird_price_cents, early_bird_deadline, program_locations(district)")
      .eq("organization_id", campaign.organization_id)
      .in("id", campIds)
      .neq("status", "cancelled");
    pickedCamps = ((camps ?? []) as Array<Record<string, unknown>>).map((c) => {
      const pl = c.program_locations as { district?: string } | { district?: string }[] | null;
      const district = Array.isArray(pl) ? (pl[0]?.district ?? null) : (pl?.district ?? null);
      return {
        id: c.id as string,
        curriculum_name: (c.curriculum_name as string) ?? "",
        location_id: (c.location_id as string | null) ?? null,
        location_name: (c.location_name as string) ?? "",
        location_district: district,
        starts_on: c.starts_on as string,
        ends_on: c.ends_on as string,
        start_time: (c.start_time as string) ?? "",
        end_time: (c.end_time as string) ?? "",
        price_cents: (c.price_cents as number | null) ?? null,
        early_bird_price_cents: (c.early_bird_price_cents as number | null) ?? null,
        early_bird_deadline: (c.early_bird_deadline as string | null) ?? null,
      };
    });
  }

  // Find the program at the requested location, plus the location name.
  // ALL picked programs at the preview location — used to join {{curriculum}}
  // as a list for multi-program schools. Mirrors the real-send behavior so
  // preview shows what parents at this school will actually see.
  // Sorted the SAME way resolveRecipientPrograms sorts for a real send
  // (earliest first_session_date first, undated last). This filter used to
  // return whatever order Postgres handed back, so at a multi-program school
  // the preview picked a different "first" program than the send did and the
  // operator approved copy showing one program's date, day and price while
  // parents received another's. The comment here claimed it mirrored the send;
  // it did not. Caught 2026-08-10 on a Cannady preview whose subject listed
  // three programs out of date order.
  const programsAtLocation = pickedPrograms
    .filter((p) => p.program_location_id === locationId)
    .sort((a, b) => (a.first_session_date ?? "9999").localeCompare(b.first_session_date ?? "9999"));
  const programAtLocation = programsAtLocation[0];
  // Also load district (added 2026-06-02) so camps preview synthesizes a
  // parent in this location's area and {{curriculum}} resolves to the camps
  // in that district.
  const { data: loc } = await supabase
    .from("program_locations")
    .select("id, name, name_aliases, district")
    .eq("id", locationId)
    .eq("organization_id", campaign.organization_id)
    .single();
  if (!loc) {
    return json({ error: "preview location not found or not in this org" }, 404);
  }

  // Build the locationNameMap so buildTokensForRecipient's admin-fallback path
  // works the same as in test mode.
  const locationNameMap = new Map<string, string[]>();
  locationNameMap.set(loc.id, [loc.name, ...((loc.name_aliases ?? []) as string[])]);

  // Synthetic recipient at this school + in this district. Realistic enough
  // that the operator sees how the email reads. {{first_name}} and
  // {{parent_name}} render as placeholders so the operator can tell they'll
  // vary per parent. geo_segment = location's district so camps resolution
  // pulls the camps in this area for camps campaigns. school_name = the
  // location name so afterschool resolution works as before.
  const syntheticRecipient: Recipient = {
    id: "preview",
    email: "preview@example.com",
    // The SAME sample identity the test email uses. These were hardcoded here as
    // "Sam" while the test send seeded nothing at all; once the test send got
    // sample values too, two hardcoded names meant one operator could preview the
    // same campaign two ways and meet two different children. One constant, one
    // place - the test email's banner names it out loud, so it has to match.
    parent_name: SAMPLE_PARENT,
    child_first_name: SAMPLE_CHILD_FIRST,
    child_last_name: SAMPLE_CHILD_LAST,
    school_name: loc.name,
    // {{program_name}}/{{program_name_url}} preview value — the SAME program
    // {{curriculum}} already resolves to at this location below, so a review-
    // style touchpoint's star links preview with a real-looking program
    // instead of rendering blank (which would look like the bug this was
    // added to fix, not a preview artifact).
    program_name: programAtLocation?.curriculum ?? null,
    city: null,
    zip: null,
    geo_segment: (loc as { district?: string | null }).district ?? null,
    segments: null, // not an internal admin — VIP suppression behaves real
  };
  // Resolve camps in this preview area (mirrors per-recipient resolution).
  // Empty for afterschool-only campaigns or for areas with no picked camps.
  const previewRecipientCamps = resolveRecipientCamps(syntheticRecipient, pickedCamps);

  const registrationUrlOverride = typeof draftInputs.registration_url_override === "string"
    ? draftInputs.registration_url_override
    : null;
  const safeRegistrationUrl = registrationUrlOverride && /^https?:\/\//i.test(registrationUrlOverride)
    ? registrationUrlOverride
    : null;

  const tokens = await buildTokensForRecipient({
    recipient: syntheticRecipient,
    org,
    // The PREVIEW must price exactly as the send does, or an operator approves
    // copy quoting one number and families receive another.
    feeOrg,
    brand,
    program: programAtLocation ?? null,
    recipientPrograms: programsAtLocation,
    pickedPrograms,
    recipientCamps: previewRecipientCamps,
    pickedCamps,
    draftInputs,
    safeRegistrationUrl,
    attributionTags: { campaignId: campaign.id, touchpointId: touchpoint.id },
    campaignTopics: extractTopics(what),
    locationNameMap,
    // Same loader as the send, so the preview shows the quote this school's
    // families will get (or shows the line gone when there is none).
    testimonialByProgram: await loadEmailTestimonials(supabase, touchpoint, [programAtLocation?.id ?? null]),
  });

  const subject = postCleanCopy(replaceTokens(touchpoint.payload!.subject!, tokens, { html: false }));
  const renderedInner = postCleanCopy(replaceTokens(touchpoint.payload!.body_html!, tokens, { html: true }));
  const innerHtml = renderedInner + downloadButtonsHtml;
  const bodyHtml = wrapInEmailShell(innerHtml, tokens);
  const bodyText = chooseBodyText(
    touchpoint.payload!.body_text,
    renderedInner,
    (t) => postCleanCopy(replaceTokens(t, tokens, { html: false, multiline: true })),
  ) + downloadButtonsText;

  // Tell the operator whether the VIP block fired for this school so the
  // dropdown UI can show a chip. Three states:
  //   true  — VIP block rendered (chip: "VIP block shown")
  //   false — VIP block suppressed for this school (chip: "VIP block suppressed here")
  //   null  — VIP doesn't apply to this campaign at all (no chip)
  // null fires when: org has no vip_offering enabled OR this campaign isn't
  // afterschool (camps + one-offs don't use VIP). Without the null state the
  // suppression chip incorrectly fires on every camps preview.
  const vipApplicable = !!org.vip_offering?.enabled && pickedPrograms.length > 0;
  const vipBlockShown = vipApplicable
    ? (tokens.get("vip_block") ?? "").length > 0
    : null;

  // Inject <base target="_blank"> into the preview-only HTML so any link the
  // operator clicks inside the iframe opens in a new tab instead of trying
  // to navigate the iframe itself (which goes blank because the iframe is
  // sandboxed). NOT included in the real-send body — email clients open links
  // externally by default, so the <base> tag is preview-specific noise.
  const previewHtml = bodyHtml.replace(
    /<head>/i,
    '<head>\n<base target="_blank">',
  );

  return json({
    ok: true,
    mode: "preview",
    campaign_id: campaign.id,
    touchpoint_id: touchpoint.id,
    preview_location_id: locationId,
    used_school_name: loc.name,
    subject,
    body_html: previewHtml,
    body_text: bodyText,
    vip_block_shown: vipBlockShown,
    program_matched: !!programAtLocation || previewRecipientCamps.length > 0,
  });
}
