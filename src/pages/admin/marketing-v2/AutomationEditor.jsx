// AutomationEditor — per-template editor drawer.
//
// Opens from the right side. Operator can:
//   - Edit subject (default = template.default_subject, override = automations.subject_override)
//   - Edit body  (HTML textarea — operators see the same markup the engine renders)
//   - See live preview with sample tokens substituted, in a sandboxed iframe
//   - Send a test email to themselves (uses POST {mode:"test_send"} on lifecycle cron)
//   - Reset overrides → revert to template defaults
//
// Token chip row is informational (read-only) for v1 — clickable insertion is
// a v2 polish if operators ask for it. The displayed token list is per-template
// since different workflows have different tokens available.
//
// Preview iframe uses sandbox="allow-popups allow-popups-to-escape-sandbox" +
// server-injected <base target="_blank"> per guardrails section 6C — keeps
// clicks safe AND opens links in a new tab instead of blanking the iframe.

import { useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "../../../lib/supabase.js";
import { PURPLE, BRIGHT, INK, MUTED, RULE, OK, WARN } from "../marketing/tokens.jsx";
import { editableToHtml, highlightTokens, htmlToEditable } from "./bodyEditorUtils.js";
import AttachmentPicker from "./AttachmentPicker.jsx";
import { isOptOutAutomation } from "../../../lib/entitlements.js";
import { buildRegUrl, PUBLIC_SITE } from "../../../lib/regLinks.js";
import { buildTestSources } from "../../../lib/automationTestSources.js";
import { PLATFORM_FOOTER_TEXT, platformFooterUrl, surfaceForAutomation } from "../../../components/PlatformFooterLine.jsx";
import { ReviewAskSettings, ReviewAskResults, reviewSettingsFrom } from "./ReviewAskPanel.jsx";

// Decode the common HTML entities operators might type or paste into a
// plain-text input. The big one is &mdash; in subjects — subjects don't
// render HTML, so the literal 7-char string would land in parents' inboxes.
// Catches the same bug Jessica caught 2026-06-03.
function decodeCommonEntities(s) {
  if (typeof s !== "string" || !s) return s;
  return s
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&rarr;/g, "→")
    .replace(/&larr;/g, "←")
    .replace(/&middot;/g, "·")
    .replace(/&hellip;/g, "…")
    .replace(/&nbsp;/g, " ")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, "\"")
    // &amp; last — otherwise we'd un-double-escape any literal &amp; the
    // operator put in deliberately (e.g. inside a real URL query string).
    .replace(/&amp;/g, "&");
}

// Per-template token availability. Mirrors what the cron's buildTokens emits
// for each trigger type. Keep in sync with lifecycle-automations-cron/index.ts.
// {{sender_name}} = the person who sends (stripped of " @ Org" suffix);
// useful in sign-offs for a personal touch.
const TOKENS_BY_TEMPLATE_KEY = {
  thank_you:              ["first_name", "child_first_name", "org_name", "sender_name", "registration_summary_block"],
  welcome_camp:           ["first_name", "child_first_name", "org_name", "sender_name", "program_name", "program_start_date", "program_time", "location_name", "arrival_dismissal_block", "final_showcase_block", "next_term_link_block", "register_url"],
  // program_day = the recurring class day, already plural ("Wednesdays"). Not
  // offered for camps: a camp runs every weekday, so it has no single day.
  welcome_afterschool:    ["first_name", "child_first_name", "org_name", "sender_name", "program_name", "program_start_date", "program_day", "program_time", "location_name", "arrival_dismissal_block", "session_dates_block", "next_term_link_block", "register_url"],
  check_in:               ["first_name", "child_first_name", "org_name", "sender_name", "program_name", "program_time", "register_url"],
  mid_recap:              ["first_name", "child_first_name", "org_name", "sender_name", "program_name", "program_time", "mid_term_skills_block", "register_url"],
  final_recap:            ["first_name", "child_first_name", "org_name", "sender_name", "program_name", "program_start_date", "program_time", "program_end_date", "final_showcase_block", "final_recap_skills_block", "next_term_link_block", "register_url"],
  birthday:               ["first_name", "child_first_name", "org_name", "sender_name", "age_turning"],
  // instructor_birthday: recipient is the INSTRUCTOR, so no child/program/age
  // tokens — only their name + org identity. {{first_name}} = the instructor's.
  instructor_birthday:    ["first_name", "org_name", "sender_name"],
  abandoned_registration: ["first_name", "child_first_name", "org_name", "sender_name", "program_name", "abandoned_resume_url"],
  survey_nudge:           ["first_name", "child_first_name", "org_name", "sender_name", "program_name"],
  // review_request reaches enrolled families AND bare contacts, so it only
  // exposes tokens that resolve for both. Program-specific tokens are omitted:
  // a contact has no program, so {{program_name}} would render empty.
  // review_rate_url_1..5 (Phase 2, ops manual section 10): per-recipient,
  // signed star-rating links the cron mints per registration — "" for the
  // contact anchor (no registration to score). Added alongside the single
  // pasted "Your review link" field below rather than replacing it, since a
  // contact-only tenant (no registrations at all) can't use these and still
  // needs a plain link.
  // 2026-11-24: the star links are retired from the picker (the ask is one
  // Google button now). The cron still renders {{review_rate_url_N}} so an old
  // body keeps working. {{review_link_url}} = the tracked Google button;
  // {{program_name}} resolves when the ask is sent off the last session.
  review_request:         ["first_name", "child_first_name", "program_name", "org_name", "sender_name", "review_link_url"],
  // check_in_camp: the evening of camp day one. Siblings named together.
  check_in_camp:          ["first_name", "child_first_name", "program_name", "location_name", "org_name", "sender_name"],
  // no_school_day: program-centric (no child name — a parent may have several
  // kids in one class). {{no_school_dates}} = the affected class day(s);
  // {{no_school_reason}} = why (falls back to "a no-school day" if blank).
  no_school_day:          ["first_name", "no_school_dates", "no_school_reason", "program_name", "location_name", "org_name", "sender_name"],
  // class_photos: {{photos_url}} = the family's Photos tab in their portal (the
  // photos are never in the email); {{photo_count}} = how many were shared that day.
  // child_first_name joins siblings in the same class ("Ada and Ben").
  class_photos:           ["first_name", "child_first_name", "program_name", "photos_url", "photo_count", "org_name", "sender_name"],
  // final_class_photo: recipient is the INSTRUCTOR teaching the last class.
  // {{last_class_date}} = "today" on the morning of, else "Tuesday, December 8";
  // {{instructor_portal_url}} = their portal, where photos are uploaded.
  final_class_photo:      ["first_name", "program_name", "location_name", "last_class_date", "instructor_portal_url", "org_name", "sender_name"],
  // installment_reminder: {{charge_date}} = the day the card is charged ("Friday,
  // November 6"); {{installment_label}} = "first"/"second"/"third". No amount token
  // on purpose: the charge includes a fee share only the charger can work out.
  installment_reminder:   ["first_name", "child_first_name", "program_name", "charge_date", "installment_label", "org_name", "sender_name"],
  // interest_camps_open: a website "Get Notified" signup, usually with no
  // registration, so no child or program tokens. {{camp_kinds}} = "spring break
  // camps" (what they asked about); {{camp_list_block}} = one card per camp with
  // its own sign-up link.
  interest_camps_open:    ["first_name", "camp_kinds", "camp_list_block", "org_name", "sender_name"],
  // Board sends (operator_initiated): the operator edits the INTRO paragraph
  // ONLY, and the edge fn renders that intro as ESCAPED PLAIN TEXT with no token
  // substitution — the greeting ("Hi <name>,"), assignment details, response
  // buttons, and deadline are all system-generated. So NO merge tokens here:
  // advertising {{first_name}} would email instructors the literal "{{first_name}}".
  availability_survey:    [],
  assignment_offer:       [],
  sub_offer:              [],
};

// HTML-pre-rendered tokens — preview passes their sample HTML through verbatim.
const PRE_RENDERED_HTML_TOKENS = new Set(["final_showcase_block", "mid_term_skills_block", "final_recap_skills_block", "arrival_dismissal_block", "session_dates_block", "registration_summary_block", "next_term_link_block", "camp_list_block"]);

// Which templates support a real-data test send, and which source(s) to offer
// in the picker. These pull real curriculum/dates/location/skills so the test
// email is a true preview. The other templates (thank_you, birthday,
// abandoned_registration) don't key off a single program — their tests use
// sample data. Keep in sync with applies_to_program_type in the cron.
const TEST_SOURCE_BY_TEMPLATE_KEY = {
  welcome_camp: "camps",
  welcome_afterschool: "afterschool",
  check_in: "afterschool",
  check_in_camp: "camps",
  mid_recap: "both",
  final_recap: "both",
};

// Sample values for the live preview. Tenant-aware — pre-rendered blocks
// use the org's actual primary_color so what operators see matches what
// parents receive. {{sender_name}} sample is intentionally just a first name
// to demonstrate the stripped form that lands in sign-offs.
function sampleTokens(orgName, senderName, primaryColor, orgSlug) {
  const color = primaryColor || "#1C004F";
  // Real tenant registration URL so the preview matches the live send. Cron
  // builds the same `${site}/${slug}/register` from the org's slug.
  // Absolute prod URL (PUBLIC_SITE) — this lands in an email sent later by the
  // cron, so it must never inherit a staging origin. Same string the cron builds.
  const registerUrl = orgSlug ? buildRegUrl(orgSlug, null, PUBLIC_SITE) : `${PUBLIC_SITE}/your-org`;
  return {
    first_name: "Sarah",
    child_first_name: "Mia",
    org_name: orgName || "Your organization",
    sender_name: (senderName?.split(" @ ")[0]?.trim()) || "You",
    program_name: "Mini Robotics",
    program_start_date: "Monday, June 17",
    // Must agree with program_start_date above ("Monday, June 17") — a sample
    // program cannot start on a Monday and meet Wednesdays.
    program_day: "Mondays",
    program_time: "9:00 AM – 12:00 PM",
    program_end_date: "Friday, June 21",
    location_name: "Beaverton STEAM Hub",
    age_turning: "8",
    abandoned_resume_url: "#",
    no_school_dates: "Monday, September 7",
    no_school_reason: "Labor Day",
    // The same portal link the cron builds, so a preview's button goes somewhere real.
    photos_url: orgSlug ? `${PUBLIC_SITE}/${orgSlug}/dashboard?tab=photos` : "#",
    photo_count: "6",
    charge_date: "Friday, November 6",
    installment_label: "second",
    camp_kinds: "spring break camps",
    // Same card markup the cron's buildCampListBlock renders (keep in step).
    camp_list_block: `<div style="margin:18px 0;">${[
      { name: "Mini Robotics Camp", ages: "Ages 6–10", time: "9:00 AM – 12:00 PM", desc: "Kids build and code their own robots, then show them off on the last day.", early: "Early bird pricing ends Sunday, February 21" },
      { name: "Game Design Camp", ages: "Ages 7–12", time: "1:00 PM – 4:00 PM", desc: "Campers design and code a video game of their own. No experience needed.", early: "" },
    ].map((c) =>
      `<div style="background:#f5f4ee;padding:18px 20px;margin:0 0 14px;border-radius:8px;border-left:4px solid ${color};">`
      + `<p style="margin:0 0 4px;font-weight:700;color:#1A1530;font-size:17px;line-height:1.3;">${c.name}</p>`
      + `<p style="margin:0;color:#4a4560;font-size:14px;line-height:1.5;">${c.ages} &middot; Beaverton STEAM Hub</p>`
      + `<p style="margin:0;color:#4a4560;font-size:14px;line-height:1.5;">Mon-Fri, March 22-26 &middot; ${c.time}</p>`
      + `<p style="margin:10px 0 0;color:#1A1530;font-size:14px;line-height:1.6;">${c.desc}</p>`
      + (c.early ? `<p style="margin:12px 0 0;font-size:13px;font-weight:700;color:${color};">★ ${c.early}</p>` : "")
      + `<p style="margin:14px 0 0;"><a href="${orgSlug ? `${PUBLIC_SITE}/${orgSlug}` : "#"}" style="display:inline-block;padding:11px 22px;border-radius:8px;background:${color};color:#ffffff;font-weight:600;text-decoration:none;">Save my spot</a></p></div>`
    ).join("")}</div>`,
    register_url: registerUrl,
    final_showcase_block:
      `<div style="background:#f5f4ee;border-left:3px solid ${color};padding:12px 16px;margin:16px 0;border-radius:0 6px 6px 0;"><strong>On the final day:</strong> Campers host a Playtest Arcade where every kid loads their finished platformer onto a Chromebook and the whole group rotates through playing each other's games.</div>`,
    registration_summary_block:
      '<div style="background:#f5f4ee;padding:16px;margin:16px 0;border-radius:6px;color:#6b6880;font-style:italic;">[Auto-generated registration details will appear here in the real send — program rows, location, day/time, payment summary.]</div>',
    next_term_link_block:
      `<p style="margin-top:24px;padding-top:16px;border-top:1px solid #ede9fe;font-size:14px;color:#1A1530;">Looking ahead? <a href="${registerUrl}" style="color:${color};font-weight:600;text-decoration:none;">See what's coming next &rarr;</a></p>`,
    mid_term_skills_block:
      `<div style="background:#f5f4ee;padding:16px 20px;margin:16px 0;border-radius:6px;border-left:3px solid ${color};"><p style="margin:0 0 10px;font-weight:700;color:#1A1530;">What they have been working on:</p><ul style="margin:0;padding-left:20px;color:#1A1530;line-height:1.6;"><li>Physics simulation: coding velocity, gravity, and friction with variables</li><li>Collision detection: triggering game events when sprites touch</li><li>Platformer level design: sketching and building jumpable layouts</li><li>Game logic with conditional statements and loops</li></ul></div>`,
    final_recap_skills_block:
      `<div style="background:#f5f4ee;padding:16px 20px;margin:16px 0;border-radius:6px;border-left:3px solid ${color};"><p style="margin:0 0 10px;font-weight:700;color:#1A1530;">What they covered:</p><ul style="margin:0;padding-left:20px;color:#1A1530;line-height:1.6;"><li>Physics simulation: velocity, gravity, and friction using variables</li><li>Event-driven programming with broadcasts and receivers across multiple sprites</li><li>Variable management for score, lives, and game state</li><li>Multi-scene architecture: warp pipes and backdrop switching for multiple levels</li><li>Game design process: sketch, build, playtest, and iterate</li></ul></div>`,
    arrival_dismissal_block:
      `<div style="background:#f5f4ee;padding:14px 18px;margin:16px 0;border-radius:6px;border-left:3px solid ${color};"><p style="margin:0 0 4px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:${color};">Arrival</p><p style="margin:0;color:#1A1530;font-size:14px;line-height:1.55;margin-bottom:12px;">Doors open at 8:45am. Drop off at the lobby — instructors will check kids in and walk them to the room. Please park in the visitor lot, not the loading zone.</p><p style="margin:0 0 4px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:${color};">Dismissal</p><p style="margin:0;color:#1A1530;font-size:14px;line-height:1.55;">Pickup is at the lobby at 12:30pm sharp. Please be on time — instructors need to leave for the afternoon session.</p></div>`,
    session_dates_block:
      `<div style="background:#f5f4ee;padding:14px 18px;margin:16px 0;border-radius:6px;border-left:3px solid ${color};"><p style="margin:0 0 4px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:${color};">Schedule</p><p style="margin:0;color:#1A1530;font-size:14px;line-height:1.55;">12 weekly sessions, starting Monday, September 7 and ending Monday, December 7.</p></div>`,
  };
}

function escapeHtmlSafe(s) {
  if (s == null) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// opts.plainText mirrors the cron's renderSubject: a subject is a plain-text
// header, so token values are NOT HTML-escaped there (display escapes it once).
function renderTokens(template, tokens, opts = {}) {
  // Mirror the cron's renderTokens: collapse a token wrapped in parens for
  // optional display — "starts {{program_start_date}} ({{program_time}})" —
  // only when that token is known-but-empty. Keyed to the {{token}} placeholder
  // so it never strips a literal "()" inside a token value (e.g. setup()).
  const collapsed = template.replace(/ ?\(\s*\{\{(\w+)\}\}\s*\)/g, (whole, key) => {
    return tokens[key] === "" ? "" : whole;
  });
  return collapsed.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    const v = tokens[key];
    if (v == null) return match;
    if (PRE_RENDERED_HTML_TOKENS.has(key) || opts.plainText) return v;
    return escapeHtmlSafe(v);
  });
}

// `platformSurface` mirrors what the cron's wrapInShell will actually render:
// the attribution line for parent/partner sends, nothing for instructor ones.
// Passing it through keeps this preview a TRUE preview instead of drifting from
// the real email.
function buildPreviewHtml(subject, body, orgName, senderName, logoUrl, primaryColor, orgSlug, isMarketing = false, platformSurface = null) {
  const tokens = sampleTokens(orgName, senderName, primaryColor, orgSlug);
  const renderedSubject = renderTokens(subject, tokens, { plainText: true });
  const renderedBody = renderTokens(body, tokens);
  // Shell matches the cron's wrapInShell — tenant logo on white, no generic
  // platform gradient. Wordmark fallback when no logo is set.
  const safeName = escapeHtmlSafe(orgName || "Your organization");
  const color = primaryColor || "#1C004F";
  const logoBlock = logoUrl
    ? `<img src="${escapeHtmlSafe(logoUrl)}" alt="${safeName}" style="max-height:56px;display:block;margin:0 auto;" />`
    : `<div style="color:${color};font-size:18px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;text-align:center;">${safeName}</div>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><base target="_blank"><title>${escapeHtmlSafe(renderedSubject)}</title></head>
<body style="margin:0;padding:0;background:#fbfaf6;font-family:'Nunito Sans',Arial,sans-serif;">
<div style="max-width:600px;margin:0 auto;background:#fff;">
  <div style="padding:8px 30px 12px;color:#6b6880;font-size:12px;background:#fbfaf6;"><strong>Subject:</strong> ${escapeHtmlSafe(renderedSubject)}</div>
  <div style="padding:32px 30px 8px;text-align:center;">${logoBlock}</div>
  <div style="padding:16px 30px 32px;color:#1A1530;font-size:16px;line-height:1.6;">${renderedBody}</div>
  <div style="padding:18px 30px;text-align:center;color:#888;font-size:11px;border-top:1px solid #eee;">${safeName} &middot; ${new Date().getFullYear()}${isMarketing ? '<br><a href="#" style="color:#888;text-decoration:underline;">Unsubscribe</a>' : ''}${platformSurface ? `<div style="margin-top:10px;"><a href="${platformFooterUrl(platformSurface)}" style="color:#8C88FF;text-decoration:none;">${PLATFORM_FOOTER_TEXT} &rarr;</a></div>` : ''}</div>
</div>
</body></html>`;
}

// Board sends (operator_initiated) only let the operator write the INTRO
// paragraph; at send time the edge fn adds a greeting above it and the system
// content below (a sample schedule + review button + deadline for offers; a
// form link + deadline for the survey). The editor preview composes that full
// shape around the operator's live intro with SEEDED sample data, so they see
// where their words land — real recipients and dates come from the Schedule
// board when they actually send.
function boardSendExampleBody(templateKey, introHtml, primaryColor) {
  const color = primaryColor || "#1C004F";
  const button = (label) =>
    `<div style="margin:20px 0;"><span style="display:inline-block;background:${color};color:#fff;padding:12px 24px;border-radius:6px;font-size:15px;font-weight:700;">${label}</span></div>`;
  const autoBlock = (inner) =>
    `<div style="margin-top:18px;padding-top:14px;border-top:1px dashed #d9d6e2;"><div style="font-size:10px;color:#9a97ab;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:10px;">Added automatically</div>${inner}</div>`;
  const greeting = `<p style="margin:0 0 14px;">Hi Jordan,</p>`;
  const intro = introHtml || "";
  if (templateKey === "sub_offer") {
    // Fully system-generated (create-assignment-substitution). No operator intro —
    // the whole email is the example, keyed to the day being covered.
    const details = `<table role="presentation" width="100%" style="border-collapse:collapse;font-size:14px;margin:4px 0 16px;border:1px solid #eee;border-radius:8px;">`
      + `<tr><td style="padding:9px 14px;color:#6b6880;">Program</td><td style="padding:9px 14px;"><strong>LEGO Robotics</strong></td></tr>`
      + `<tr><td style="padding:9px 14px;color:#6b6880;border-top:1px solid #f0f0f0;">Date</td><td style="padding:9px 14px;border-top:1px solid #f0f0f0;">Mon, Jul 14</td></tr>`
      + `<tr><td style="padding:9px 14px;color:#6b6880;border-top:1px solid #f0f0f0;">Time</td><td style="padding:9px 14px;border-top:1px solid #f0f0f0;">3:00pm&ndash;4:00pm</td></tr>`
      + `<tr><td style="padding:9px 14px;color:#6b6880;border-top:1px solid #f0f0f0;">Where</td><td style="padding:9px 14px;border-top:1px solid #f0f0f0;">Lincoln Elementary</td></tr>`
      + `<tr><td style="padding:9px 14px;color:#6b6880;border-top:1px solid #f0f0f0;">Role</td><td style="padding:9px 14px;border-top:1px solid #f0f0f0;">Lead</td></tr>`
      + `</table>`;
    return `${greeting}`
      + `<p style="margin:0 0 14px;">Looking for a sub for <strong>LEGO Robotics</strong> on <strong>Mon, Jul 14</strong> — would you be able to take it?</p>`
      + details
      + `<p style="margin:0 0 4px;">Open your portal to accept or decline — once you accept, you'll see the lesson plan and the day's roster.</p>`
      + button("Open your portal &rarr;")
      + `<p style="margin:0;color:#6b6880;font-size:14px;">If this day doesn't work, just decline and we'll find someone else — no harm done.</p>`;
  }
  if (templateKey === "availability_survey") {
    const sys = `${button("Share your availability &rarr;")}<p style="margin:0;color:#6b6880;font-size:14px;">Please reply by <strong>Fri, Aug 8</strong>.</p>`;
    return `${greeting}${intro}${autoBlock(sys)}`;
  }
  // assignment_offer (offer-style): sample schedule + one CTA + deadline.
  const rows = `<table role="presentation" width="100%" style="border-collapse:collapse;font-size:14px;margin:4px 0 0;">`
    + `<tr><td style="padding:9px 0;border-bottom:1px solid #eee;"><strong>LEGO Robotics</strong> &middot; Lincoln Elementary<br><span style="color:#6b6880;">Mon&ndash;Fri, Jul 14&ndash;18 &middot; 9:00am</span></td></tr>`
    + `<tr><td style="padding:9px 0;border-bottom:1px solid #eee;"><strong>Stop-Motion Studio</strong> &middot; Lincoln Elementary<br><span style="color:#6b6880;">Mon&ndash;Fri, Jul 21&ndash;25 &middot; 1:00pm</span></td></tr>`
    + `</table>`;
  const sys = `${rows}${button("Review and respond &rarr;")}<p style="margin:0;color:#6b6880;font-size:14px;">Please respond by <strong>Fri, Aug 8</strong>.</p>`;
  return `${greeting}${intro}${autoBlock(sys)}`;
}

// review_request ships with a placeholder review link the operator must replace.
// Rather than make a non-dev hand-edit HTML/markdown, review_request shows a
// dedicated "Your review link" field that reads/writes the single <a> in the body.
// (The unsubscribe link is added by the email shell at send, never in the body,
// so the body's only <a> is always the review link.)
const REVIEW_LINK_PLACEHOLDER_HREF = "your-review-link-here";

// Normalize a pasted review URL into a safe https link. We STRIP characters that
// can't legitimately be in a URL and that would break out of the href attribute
// (", ', <, >, backtick, whitespace, backslash) — we can't rely on HTML-escaping
// them because the save path (decodeCommonEntities) would undo the escaping. Any
// non-http(s) scheme (javascript:, data:, mailto:, …) is stripped and forced to
// https://, yielding an inert web link rather than a live dangerous scheme. A
// bare domain also gets https://.
function normalizeReviewUrl(raw) {
  const s = (raw || "").trim().replace(/["'<>`\s\\]/g, "");
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  return `https://${s.replace(/^[a-z][a-z0-9+.-]*:\/*/i, "").replace(/^\/+/, "")}`;
}

// Phase 2 (ops manual section 10): a review_request body built around the 5
// per-recipient {{review_rate_url_N}} star-rating tokens has no SINGLE review
// link to extract — the whole point is 5 different, per-registration,
// per-score links the cron mints, never a URL the operator pastes. Detecting
// this by the literal token text (present in the STORED template, before
// substitution) rather than counting <a> tags: it's the one unambiguous
// signal that doesn't depend on how many anchors happen to be in the body.
function usesStarLinkTokens(body) {
  return /\{\{review_rate_url_[1-5]\}\}/.test(body || "");
}

// Pull the review URL out of the body's anchor — "" when it's still the
// placeholder or there is no anchor.
function extractReviewUrl(body) {
  const m = (body || "").match(/<a\s+[^>]*href="([^"]*)"/i);
  if (!m) return "";
  return m[1].includes(REVIEW_LINK_PLACEHOLDER_HREF) ? "" : m[1];
}

// Write the operator's URL into the body's review anchor (rebuilding the whole
// <a>…</a> so the visible text is always sensible). Empty url restores the
// placeholder anchor, so the enable-guard re-blocks and no dead link can ship.
function setReviewUrlInBody(body, url) {
  const clean = normalizeReviewUrl(url);
  const anchor = clean
    ? `<a href="${escapeHtmlSafe(clean)}" style="color:#674EE8;font-weight:600;">Leave a quick review</a>`
    : `<a href="https://${REVIEW_LINK_PLACEHOLDER_HREF}" style="color:#674EE8;font-weight:600;">Add your review link here</a>`;
  const src = body || "";
  if (/<a\s+[^>]*>.*?<\/a>/is.test(src)) {
    // Function replacer (not a string) so a URL containing "$" isn't mangled by
    // String.replace's $-substitution ($&, $1, $$ …).
    return src.replace(/<a\s+[^>]*>.*?<\/a>/is, () => anchor);
  }
  // Operator deleted the anchor entirely — append a paragraph with the link back.
  return `${src}\n<p style="margin:0 0 16px;">${anchor}</p>`;
}

// A formatting-bar button. Real <button> with a visible focus ring and a 28px
// tap target — an icon-only <span onClick> is not a control (that was one of the
// five defects found on a phone on 2026-07-27).
function FormatButton({ label, onClick, children }) {
  return (
    <button
      type="button"
      // onMouseDown + preventDefault so clicking the button does not blur the
      // body box first — losing the selection is what makes "highlight, then
      // press Link" quietly fail.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      title={label}
      aria-label={label}
      style={{
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        minHeight: 28, padding: "4px 9px", background: "#fff",
        border: `1px solid ${RULE}`, borderRadius: 5, color: INK,
        fontSize: 13, fontFamily: "inherit", lineHeight: 1, cursor: "pointer",
      }}
    >
      {children}
    </button>
  );
}

const linkInputStyle = {
  display: "block", width: "100%", marginTop: 4, padding: "7px 10px",
  fontSize: 13, fontFamily: "inherit", color: INK,
  border: `1px solid ${RULE}`, borderRadius: 6, outline: "none",
  boxSizing: "border-box", background: "#fff",
};

export default function AutomationEditor({ template, automation, orgId, orgName, orgSlug, orgLogoUrl, orgSenderName, orgPrimaryColor, userEmail, onClose, onSaved }) {
  const isBoardSend = template.trigger_type === "operator_initiated";
  // sub_offer copy is fully system-generated (create-assignment-substitution
  // builds it per send and never reads an override), so its editor is
  // PREVIEW-ONLY: show the example email, no editable fields, no Save.
  const isPreviewOnly = template.key === "sub_offer";
  const [subject, setSubject] = useState(automation?.subject_override ?? template.default_subject);
  const [body, setBody] = useState(automation?.body_override ?? template.default_body);
  // Toggle: false = render the HTML with token pills; true = textarea with
  // markdown-ish editable text. body stays canonical HTML throughout.
  const [editingBody, setEditingBody] = useState(false);
  const [editableText, setEditableText] = useState("");
  // Files on this email: [{ id, attach }]. Each renders as a Download button at
  // the bottom of the email; `attach` also rides the raw file along.
  const [emailAttachments, setEmailAttachments] = useState(
    Array.isArray(automation?.email_attachments) ? automation.email_attachments : [],
  );
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [testEmail, setTestEmail] = useState(userEmail || "");
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);

  // Operator-editable send timing. EXPLICIT per-template allowlist — which
  // templates expose the control, which key it writes, and what the delay is
  // measured from. Explicit (not "any template with a numeric timing key") so
  // generalizing the control never silently pulls another template into scope:
  // welcome_camp/welcome_afterschool also carry default_timing.days_before, but
  // their send-timing was never operator-editable and this PR keeps it that way.
  // The value writes automations.timing_override[timingKey]; equal-to-default
  // clears the override. Held as a string so the input can be transiently empty.
  const TIMING_CONTROLS = {
    check_in:       { key: "days_after",  anchor: "the first session" },
    review_request: { key: "days_after",  anchor: "a family joins" },
    no_school_day:  { key: "days_before", anchor: "the no-school day" },
  };
  const timingCfg = TIMING_CONTROLS[template.key] ?? null;
  const timingKey = timingCfg?.key ?? null;
  const hasTiming = !!timingCfg && typeof template?.default_timing?.[timingKey] === "number";
  const timingIsBefore = timingKey === "days_before";
  const defaultTiming = hasTiming ? template.default_timing[timingKey] : null;
  const savedTiming = hasTiming ? (automation?.timing_override?.[timingKey] ?? defaultTiming) : null;
  const [timingValue, setTimingValue] = useState(savedTiming != null ? String(savedTiming) : "");
  const timingAnchorLabel = timingCfg?.anchor ?? "";

  // review_request: a dedicated "Your review link" field so the operator never
  // hand-edits HTML to set the link. It reads/writes the single <a> in the
  // body — which only makes sense for the single-link design (a contact-only
  // tenant with no registrations to score). Gated OFF for a body already
  // using the Phase-2 {{review_rate_url_N}} star-rating tokens: that design
  // has 5 anchors, not 1, and this field's single-anchor replace would
  // silently clobber one of them the moment an operator touched it.
  const currentReviewBody = automation?.body_override ?? template.default_body;
  // Also OFF for the one-button design: {{review_link_url}} is filled per family
  // by the cron, and the Google link itself lives in Review ask settings below.
  const isReviewLink = template.key === "review_request"
    && !usesStarLinkTokens(currentReviewBody)
    && !/\{\{review_link_url\}\}/.test(currentReviewBody || "");

  // ── Review ask (review_request) ──────────────────────────────────────────
  // Two wordings: families who finished, and withdrawn/refunded. subject/body
  // always hold the variant ON SCREEN; the other one waits in otherCopy, and
  // switching swaps them. Save reads each from wherever it is right now.
  const isReviewAsk = template.key === "review_request";
  const hasWithdrawnCopy = isReviewAsk && template.default_withdrawn_body != null;
  const [variant, setVariant] = useState("standard"); // "standard" | "withdrawn"
  const [otherCopy, setOtherCopy] = useState({
    subject: automation?.withdrawn_subject_override ?? template.default_withdrawn_subject ?? "",
    body: automation?.withdrawn_body_override ?? template.default_withdrawn_body ?? "",
  });
  function switchVariant(next) {
    if (next === variant) return;
    const showing = { subject, body };
    setSubject(otherCopy.subject);
    setBody(otherCopy.body);
    setOtherCopy(showing);
    setEditingBody(false);
    setVariant(next);
  }
  // After a reset the families wording is back on screen, so the parked copy
  // is the withdrawn default.
  function resetWithdrawnCopyState() {
    setVariant("standard");
    setOtherCopy({ subject: template.default_withdrawn_subject ?? "", body: template.default_withdrawn_body ?? "" });
  }
  const stdSubject = variant === "standard" ? subject : otherCopy.subject;
  const stdBody = variant === "standard" ? body : otherCopy.body;
  const wdSubject = variant === "withdrawn" ? subject : otherCopy.subject;
  const wdBody = variant === "withdrawn" ? body : otherCopy.body;
  const variantParam = isReviewAsk && variant === "withdrawn" ? "withdrawn" : undefined;

  // Settings that are not the wording. The Google link is an ORG field
  // (organizations.google_review_url); loaded here, saved with the editor.
  const [reviewSettings, setReviewSettings] = useState(() => reviewSettingsFrom(automation, ""));
  const [savedReviewSettings, setSavedReviewSettings] = useState(() => reviewSettingsFrom(automation, ""));
  useEffect(() => {
    if (!isReviewAsk || !orgId) return;
    let alive = true;
    (async () => {
      const { data } = await supabase.from("organizations").select("google_review_url").eq("id", orgId).maybeSingle();
      if (!alive) return;
      const url = data?.google_review_url ?? "";
      // Never overwrite a link the operator typed while this was loading.
      setReviewSettings((s) => (s.googleUrl.trim() ? s : { ...s, googleUrl: url }));
      setSavedReviewSettings((s) => ({ ...s, googleUrl: url }));
    })();
    return () => { alive = false; };
  }, [isReviewAsk, orgId]);
  const reviewOffLastSession = isReviewAsk && reviewSettings.trigger === "days_after_last_session";
  const [reviewLink, setReviewLink] = useState(
    isReviewLink ? extractReviewUrl(currentReviewBody) : "",
  );
  function handleReviewLinkChange(value) {
    setReviewLink(value);
    setBody((prev) => setReviewUrlInBody(prev, value));
  }

  // Real-data test picker. testSources holds the org's camps/programs eligible
  // for this template; selectedSource is "camp:<id>" / "program:<id>" / "" (sample).
  const sourceType = TEST_SOURCE_BY_TEMPLATE_KEY[template.key] ?? null;
  const [testSources, setTestSources] = useState([]);
  const [loadingSources, setLoadingSources] = useState(false);
  const [selectedSource, setSelectedSource] = useState("");

  // Server-rendered real-data preview (mirrors marketing's mode:"preview").
  // When a real camp/program is selected, the preview pane shows the SAME HTML
  // a real send produces — not local sample tokens. null = fall back to sample.
  const [serverPreview, setServerPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(null);
  const realSourceSelected = !!sourceType && !!selectedSource;

  // no_school_day is a two-audience automation: the editable subject/body is the
  // PARENT email; the instructor gets fixed tailored copy. This toggle previews +
  // test-sends either variant. For no_school_day we always use the server preview
  // (it renders sample data through the real pipeline, and knows the instructor
  // copy) so the pane switches with the toggle. Other templates ignore audience.
  const isTwoAudience = template.key === "no_school_day";
  const [audience, setAudience] = useState("parent"); // "parent" | "instructor"
  const audienceParam = audience === "instructor" ? "instructor" : undefined;
  // Also render server-side (which draws the Download buttons) whenever the email
  // has attachments, so the preview shows exactly where the button lands.
  // The review ask always renders server-side too: the button's link and the
  // withdrawn wording only exist in the real pipeline.
  const wantsServerPreview = realSourceSelected || isTwoAudience || isReviewAsk || (emailAttachments?.length > 0);

  useEffect(() => {
    if (!sourceType || !orgId) return;
    let cancelled = false;
    setLoadingSources(true);
    (async () => {
      let sources = [];
      try {
        // Legacy camps still live in camp_sessions; only fetch them when the
        // template can use them.
        const campsP = (sourceType === "camps" || sourceType === "both")
          ? supabase
            .from("camp_sessions")
            .select("id, curriculum_name, location_name, starts_on")
            .eq("organization_id", orgId)
            .order("starts_on", { ascending: false })
          : Promise.resolve({ data: [] });
        // ONE programs query for both kinds. Since 2026-09-25 the programs table
        // holds classes AND camps (a camp is a program with class_days set), so
        // this is the same query the after-school picker always used, now also
        // run for "camps". buildTestSources does the split, by isCampProgram.
        const progsP = supabase
          .from("programs")
          .select("id, curriculum, class_days, first_session_date, program_locations ( name )")
          .eq("organization_id", orgId)
          .order("first_session_date", { ascending: false });
        const [{ data: camps }, { data: progs }] = await Promise.all([campsP, progsP]);
        sources = buildTestSources(sourceType, camps, progs);
      } catch {
        // Non-fatal — picker just falls back to sample data.
      }
      if (cancelled) return;
      setTestSources(sources);
      // Default to the first real source so the test is a true preview by
      // default; if the org has none, stay on sample data.
      setSelectedSource(sources.length > 0 ? sources[0].value : "");
      setLoadingSources(false);
    })();
    return () => { cancelled = true; };
  }, [sourceType, orgId]);

  // Server-rendered preview. When a real camp/program is picked, ask the cron to
  // render the SAME pipeline a real send uses (mode:"preview" — no email leaves
  // the system) so the pane shows true resolved content, not sample tokens.
  // Debounced so every keystroke in subject/body doesn't hammer the function.
  useEffect(() => {
    if (!wantsServerPreview) {
      setServerPreview(null);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }
    const [srcType, srcId] = (selectedSource || "").split(":");
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    const t = setTimeout(async () => {
      try {
        const { data, error: fnErr } = await supabase.functions.invoke(
          "lifecycle-automations-cron",
          {
            body: {
              mode: "preview",
              organization_id: orgId,
              template_key: template.key,
              preview_subject: subject,
              preview_body: body,
              preview_attachments: emailAttachments,
              test_camp_session_id: srcType === "camp" ? srcId : null,
              test_program_id: srcType === "program" ? srcId : null,
              audience: audienceParam,
              variant: variantParam,
            },
          },
        );
        if (cancelled) return;
        if (fnErr) throw fnErr;
        if (data?.ok === false) throw new Error(data?.error ?? "Preview failed");
        setServerPreview({ body_html: data?.body_html ?? "", subject: data?.subject ?? "", used_real_data: !!data?.used_real_data });
      } catch (e) {
        if (cancelled) return;
        setServerPreview(null);
        setPreviewError(e?.message ?? "Couldn't load real-data preview");
      } finally {
        if (!cancelled) setPreviewLoading(false);
      }
    }, 500);
    return () => { cancelled = true; clearTimeout(t); };
  }, [wantsServerPreview, realSourceSelected, selectedSource, subject, body, emailAttachments, orgId, template.key, audienceParam, variantParam]);

  function toggleBodyEdit() {
    if (editingBody) {
      // Done editing — already pushed each keystroke into body via editableToHtml.
      setEditingBody(false);
    } else {
      setEditableText(htmlToEditable(body));
      setEditingBody(true);
    }
  }

  function handleEditableChange(newText) {
    setEditableText(newText);
    setBody(editableToHtml(newText));
  }

  // ── Formatting controls ───────────────────────────────────────────────────
  // The body is stored as a markdown-ish string, but an operator must never be
  // asked to TYPE that. Jessica went looking for "the link option" on the
  // confirmation email and found only a line of syntax; her note was "no one
  // will know what those words mean - think how other CRMs make it easy."
  //
  // So this mirrors what every one of them does (checked Mailchimp, HubSpot,
  // MailerSend): select your words, press a button, a small box asks for the
  // web address. Bold and italic sit beside it as one group, which is the same
  // arrangement those toolbars use. Nothing here exposes the markers.
  const bodyRef = useRef(null);

  /** Current selection in the body box, defaulting to the caret. */
  function bodySelection() {
    const el = bodyRef.current;
    if (!el) return { start: editableText.length, end: editableText.length };
    return { start: el.selectionStart ?? 0, end: el.selectionEnd ?? 0 };
  }

  /** Replace the current selection with `next`, then put the caret after it. */
  function replaceSelection(next, selectInsteadFrom) {
    const { start, end } = bodySelection();
    const updated = editableText.slice(0, start) + next + editableText.slice(end);
    handleEditableChange(updated);
    // Restore focus after React re-renders, so the operator keeps typing where
    // they were instead of being dumped at the end of the box.
    requestAnimationFrame(() => {
      const el = bodyRef.current;
      if (!el) return;
      el.focus();
      const caret = selectInsteadFrom == null ? start + next.length : start + selectInsteadFrom;
      const caretEnd = selectInsteadFrom == null ? start + next.length : start + next.length;
      el.setSelectionRange(caret, caretEnd);
    });
  }

  /** Wrap the selection in `marker` (bold/italic). Empty selection = placeholder. */
  function wrapSelection(marker, placeholder) {
    const { start, end } = bodySelection();
    const selected = editableText.slice(start, end);
    const inner = selected || placeholder;
    replaceSelection(`${marker}${inner}${marker}`, selected ? null : marker.length);
  }

  const [linkPanel, setLinkPanel] = useState(null); // null | { text, url }

  function openLinkPanel() {
    const { start, end } = bodySelection();
    // Pre-fill the words from whatever they highlighted, exactly like Mailchimp
    // pre-fills from the selected text.
    setLinkPanel({ text: editableText.slice(start, end), url: "", start, end });
  }

  function insertLink() {
    const words = (linkPanel?.text || "").trim();
    let url = (linkPanel?.url || "").trim();
    if (!words || !url) return;
    // Operators paste "mysite.com" far more often than they type a scheme. The
    // sanitizer only accepts http/https/mailto and would silently turn anything
    // else into a dead "#", so assume https rather than hand them a broken link.
    if (!/^(https?:|mailto:)/i.test(url)) url = `https://${url}`;
    const { start, end } = linkPanel;
    const updated = `${editableText.slice(0, start)}[${words}](${url})${editableText.slice(end)}`;
    handleEditableChange(updated);
    setLinkPanel(null);
  }


  // Reset success/error after a few seconds
  useEffect(() => {
    if (!success && !error) return;
    const t = setTimeout(() => { setSuccess(null); setError(null); }, 6000);
    return () => clearTimeout(t);
  }, [success, error]);

  const previewHtml = useMemo(
    () => buildPreviewHtml(
      subject,
      isBoardSend ? boardSendExampleBody(template.key, body, orgPrimaryColor) : body,
      orgName, orgSenderName, orgLogoUrl, orgPrimaryColor, orgSlug, template.mailing_type === "marketing",
      // Same mapping the cron uses, so the preview shows the SAME ?src= the
      // real send emits (welcome_camp -> welcome, not reminder) and renders no
      // line at all for the instructor half of a two-audience automation.
      surfaceForAutomation(template.key, template.audience, audience),
    ),
    [subject, body, isBoardSend, template.key, orgName, orgSenderName, orgLogoUrl, orgPrimaryColor, orgSlug, template.mailing_type, template.audience, audience],
  );

  // What the iframe actually shows. When a real source is picked AND the server
  // returned HTML, render that (true resolved content). The cron's wrapInShell
  // doc has no <base target="_blank">, so inject one — keeps in-iframe link
  // clicks opening a new tab instead of blanking the sandbox. Otherwise fall
  // back to the local sample render (also used while the server call is loading).
  const showingServerPreview = wantsServerPreview && !!serverPreview?.body_html;
  const displayedPreviewHtml = useMemo(() => {
    if (!showingServerPreview) return previewHtml;
    const html = serverPreview.body_html;
    return /<head[^>]*>/i.test(html)
      ? html.replace(/<head([^>]*)>/i, '<head$1><base target="_blank">')
      : `<base target="_blank">${html}`;
  }, [showingServerPreview, serverPreview, previewHtml]);

  const tokens = TOKENS_BY_TEMPLATE_KEY[template.key] ?? [];
  const hasOverride = (automation?.subject_override != null) || (automation?.body_override != null) || (automation?.timing_override != null) ||
    (automation?.withdrawn_subject_override != null) || (automation?.withdrawn_body_override != null) || ((Array.isArray(automation?.email_attachments) ? automation.email_attachments.length : 0) > 0);
  // stdSubject/stdBody = the families-who-finished wording wherever it is right
  // now (on screen, or parked while the withdrawn wording is shown). For every
  // other template they are simply subject/body.
  const subjectDirty = stdSubject !== (automation?.subject_override ?? template.default_subject);
  const bodyDirty = stdBody !== (automation?.body_override ?? template.default_body);
  const withdrawnDirty = hasWithdrawnCopy && (
    wdSubject !== (automation?.withdrawn_subject_override ?? template.default_withdrawn_subject ?? "")
    || wdBody !== (automation?.withdrawn_body_override ?? template.default_withdrawn_body ?? "")
  );
  const reviewSettingsDirty = isReviewAsk && JSON.stringify(reviewSettings) !== JSON.stringify(savedReviewSettings);
  const googleUrlClean = reviewSettings.googleUrl.trim();
  const googleUrlInvalid = isReviewAsk && googleUrlClean !== "" && !/^https:\/\/\S+$/i.test(googleUrlClean);
  // Clamp ≥1; empty/invalid falls back to the template default. Mirrors the cron.
  const parsedTiming = hasTiming
    ? Math.max(1, parseInt(timingValue, 10) || defaultTiming || 1)
    : null;
  const timingDirty = hasTiming && parsedTiming !== savedTiming;
  const normAtt = (arr) =>
    JSON.stringify(
      (Array.isArray(arr) ? arr : [])
        .map((e) => ({ id: e.id, attach: !!e.attach }))
        .sort((a, b) => String(a.id).localeCompare(String(b.id))),
    );
  const attachmentsDirty = normAtt(emailAttachments) !== normAtt(automation?.email_attachments);
  const dirty = subjectDirty || bodyDirty || timingDirty || attachmentsDirty || withdrawnDirty || reviewSettingsDirty;

  async function handleSave() {
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      // Decode any HTML entities the operator pasted in. Subjects are
      // plain text — &mdash; would render as 7 literal chars. Bodies are
      // HTML and entities render correctly there, but decoded chars look
      // cleaner in the editor next time they open it.
      if (googleUrlInvalid) throw new Error("The Google review link must start with https://");
      const cleanedSubject = decodeCommonEntities(stdSubject);
      const cleanedBody = decodeCommonEntities(stdBody);
      // Only set overrides for fields that actually differ from defaults —
      // keeps the table clean and makes "Reset" semantically simple.
      // Board sends never read subject_override (their subject is system-generated),
      // so never persist one — otherwise a stale default would sit in the table as
      // a dead value. Only non-board templates store a subject override.
      const subjectOverride = isBoardSend ? null : (cleanedSubject !== template.default_subject ? cleanedSubject : null);
      const bodyOverride = cleanedBody !== template.default_body ? cleanedBody : null;
      // Timing override: only for templates with the control, and only when it
      // differs from the default (equal-to-default clears it, like subject/body).
      const patch = { subject_override: subjectOverride, body_override: bodyOverride, email_attachments: emailAttachments ?? [] };
      if (hasTiming) {
        // Remove only THIS control's key when it equals the default; any other
        // key in the jsonb (the review ask's days_after_last_session) survives.
        const rest = { ...(automation?.timing_override ?? {}) };
        delete rest[timingKey];
        const next = parsedTiming !== defaultTiming ? { ...rest, [timingKey]: parsedTiming } : rest;
        patch.timing_override = Object.keys(next).length ? next : null;
      }
      if (isReviewAsk) {
        const lastDays = Math.max(0, Math.min(30, parseInt(reviewSettings.lastSessionDays, 10) || 0));
        const remDays = Math.max(1, Math.min(14, parseInt(reviewSettings.reminderDays, 10) || 3));
        const base = { ...((patch.timing_override !== undefined ? patch.timing_override : automation?.timing_override) ?? {}) };
        base.days_after_last_session = lastDays;
        patch.timing_override = base;
        patch.trigger_override = reviewSettings.trigger === "days_after_last_session" ? "days_after_last_session" : null;
        patch.reminder_days_after = reviewSettings.reminderOn ? remDays : null;
        if (hasWithdrawnCopy) {
          const ws = decodeCommonEntities(wdSubject);
          const wb = decodeCommonEntities(wdBody);
          patch.withdrawn_subject_override = ws !== (template.default_withdrawn_subject ?? "") ? ws : null;
          patch.withdrawn_body_override = wb !== (template.default_withdrawn_body ?? "") ? wb : null;
        }
      }
      // Capture prior values BEFORE the upsert so we can append edit history.
      const prevSubject = automation?.subject_override ?? null;
      const prevBody = automation?.body_override ?? null;
      let result;
      if (automation?.id) {
        const { data, error: upErr } = await supabase
          .from("automations")
          .update(patch)
          .eq("id", automation.id)
          .select()
          .single();
        if (upErr) throw upErr;
        result = data;
      } else {
        const { data, error: insErr } = await supabase
          .from("automations")
          .insert({
            organization_id: orgId,
            template_id: template.id,
            // Creating the row must not CHANGE whether the automation fires --
            // this insert exists to store an override, and the operator only
            // asked to reword the email. thank_you is opt-OUT (stripe-webhook
            // sends when no row exists), so a hardcoded false here silently
            // switched off the confirmation email for any org that edited its
            // wording, with no error and nothing in the UI to show it. Everything
            // else is opt-in and correctly starts false.
            enabled: isOptOutAutomation(template.key),
            // An opt-out row is created ENABLED, so stamp when it went on:
            // class_photos never emails about days before enabled_at, and a
            // null here would let the first run reach back over the whole
            // look-back.
            ...(isOptOutAutomation(template.key) ? { enabled_at: new Date().toISOString() } : {}),
            ...patch,
          })
          .select()
          .single();
        if (insErr) throw insErr;
        result = data;
      }
      // The Google link is the ORG's (one link, wherever a review is asked for).
      // Written only when it changed, and checked back: a write RLS silently
      // filters returns no row, and "Saved" must not claim a link that isn't.
      if (isReviewAsk && googleUrlClean !== savedReviewSettings.googleUrl.trim()) {
        const { data: orgRow, error: orgErr } = await supabase
          .from("organizations")
          .update({ google_review_url: googleUrlClean || null })
          .eq("id", orgId)
          .select("google_review_url")
          .maybeSingle();
        if (orgErr) throw orgErr;
        if (!orgRow) throw new Error("The email saved, but the Google review link did not. You may not have permission to change it.");
      }
      if (isReviewAsk) setSavedReviewSettings({ ...reviewSettings, googleUrl: googleUrlClean });
      // Append voice-signal rows for any field that actually changed. Foundation
      // for Ennie learning operator voice over time — phrases added/dropped,
      // structural changes per save. Failure here is non-fatal (the save
      // already succeeded); just log so the editor doesn't roll back a real save.
      await appendEditHistory({
        orgId,
        templateId: template.id,
        userId: result?.last_edited_by ?? null,
        deltas: [
          subjectOverride !== prevSubject
            ? { field: "subject_override", previous_value: prevSubject, new_value: subjectOverride }
            : null,
          bodyOverride !== prevBody
            ? { field: "body_override", previous_value: prevBody, new_value: bodyOverride }
            : null,
        ].filter(Boolean),
      });
      setSuccess("Saved.");
      if (onSaved) onSaved(result);
    } catch (e) {
      setError(e?.message ?? "Save failed — try again");
    } finally {
      setSaving(false);
    }
  }

  // Foundation for Ennie voice-learning. Appends a row to automation_edits
  // per changed field. RLS allows org members to INSERT; nothing reads this
  // table today — turned on when Ennie integration ships for lifecycle
  // drafts or when marketing-draft-campaign reads lifecycle edits as voice
  // signal. Non-fatal: a failed history write doesn't fail the user's save.
  async function appendEditHistory({ orgId: oid, templateId, userId, deltas }) {
    if (!Array.isArray(deltas) || deltas.length === 0) return;
    try {
      const rows = deltas.map((d) => ({
        organization_id: oid,
        template_id: templateId,
        field: d.field,
        previous_value: d.previous_value,
        new_value: d.new_value,
        edited_by: userId,
      }));
      const { error: histErr } = await supabase.from("automation_edits").insert(rows);
      if (histErr) {
        // eslint-disable-next-line no-console
        console.warn("[AutomationEditor] history append failed:", histErr.message);
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[AutomationEditor] history append threw:", e?.message);
    }
  }

  async function handleReset() {
    if (!automation?.id) {
      // No row to reset — just revert local editor state.
      setSubject(template.default_subject);
      setBody(template.default_body);
      resetWithdrawnCopyState();
      setEmailAttachments([]);
      if (hasTiming) setTimingValue(String(defaultTiming));
      if (isReviewLink) setReviewLink("");
      return;
    }
    setResetting(true);
    setError(null);
    setSuccess(null);
    try {
      const prevSubject = automation?.subject_override ?? null;
      const prevBody = automation?.body_override ?? null;
      const resetPatch = { subject_override: null, body_override: null, email_attachments: [] };
      // Reset is about the WORDING. The review ask's send settings (when, the
      // reminder, reply-to) are left alone: resetting copy must not silently
      // move or stop the send.
      if (hasTiming) {
        const keep = { ...(automation?.timing_override ?? {}) };
        delete keep[timingKey];
        resetPatch.timing_override = Object.keys(keep).length ? keep : null;
      }
      if (hasWithdrawnCopy) {
        resetPatch.withdrawn_subject_override = null;
        resetPatch.withdrawn_body_override = null;
      }
      const { data, error: upErr } = await supabase
        .from("automations")
        .update(resetPatch)
        .eq("id", automation.id)
        .select()
        .single();
      if (upErr) throw upErr;
      setSubject(template.default_subject);
      setBody(template.default_body);
      resetWithdrawnCopyState();
      setEmailAttachments([]);
      if (hasTiming) setTimingValue(String(defaultTiming));
      if (isReviewLink) setReviewLink("");
      // Reset is ALSO a voice signal — operator decided their custom version
      // wasn't right. Append rows for any field that had a non-null override.
      await appendEditHistory({
        orgId,
        templateId: template.id,
        userId: null,
        deltas: [
          prevSubject !== null ? { field: "subject_override", previous_value: prevSubject, new_value: null } : null,
          prevBody !== null ? { field: "body_override", previous_value: prevBody, new_value: null } : null,
        ].filter(Boolean),
      });
      setSuccess("Reset to template defaults.");
      if (onSaved) onSaved(data);
    } catch (e) {
      setError(e?.message ?? "Reset failed — try again");
    } finally {
      setResetting(false);
    }
  }

  async function handleSendTest() {
    if (!testEmail || !testEmail.includes("@")) {
      setError("Enter a valid email to send a test.");
      return;
    }
    setSendingTest(true);
    setError(null);
    setSuccess(null);
    try {
      // When a real camp/program is selected, send its id so the test resolves
      // real content. "" = sample data (or templates without a picker).
      const [srcType, srcId] = selectedSource ? selectedSource.split(":") : ["", ""];
      const { data, error: fnErr } = await supabase.functions.invoke(
        "lifecycle-automations-cron",
        {
          body: {
            mode: "test_send",
            organization_id: orgId,
            template_key: template.key,
            test_to_email: testEmail,
            // Use current editor state (not saved values) so the operator
            // tests what they're looking at right now.
            preview_subject: subject,
            preview_body: body,
            preview_attachments: emailAttachments,
            test_camp_session_id: srcType === "camp" ? srcId : null,
            test_program_id: srcType === "program" ? srcId : null,
            audience: audienceParam,
            variant: variantParam,
          },
        },
      );
      if (fnErr) throw fnErr;
      if (data?.ok === false) {
        throw new Error(data?.error ?? "Send failed");
      }
      setSuccess(`Test sent to ${testEmail}${isTwoAudience ? ` (${audience === "instructor" ? "instructor" : "families"} version)` : ""}${isReviewAsk ? ` (${variant === "withdrawn" ? "withdrawn or refunded" : "families who finished"} version)` : ""}. Check your inbox.`);
    } catch (e) {
      setError(e?.message ?? "Test send failed — try again");
    } finally {
      setSendingTest(false);
    }
  }

  return (
    <div
      role="region"
      aria-label={`Edit ${template.display_name}`}
      style={{
        marginTop: 12, borderTop: `1px dashed ${RULE}`, paddingTop: 16,
      }}
    >
      {/* Body — inline expansion within the parent row. No drawer, no
          backdrop. The Edit button on the row owns the open/close toggle. */}
      <div style={{ padding: 0 }}>
          {/* Two-audience toggle (no_school_day) — preview + test either the
              family or the instructor version. Editable fields below are always
              the family copy; the instructor copy is a fixed tailored template. */}
          {isTwoAudience && (
            <div style={{ marginBottom: 16 }}>
              <span style={{ display: "block", fontSize: 12, fontWeight: 700, color: INK, textTransform: "uppercase", letterSpacing: 1, marginBottom: 6 }}>
                Preview &amp; test as
              </span>
              <div style={{ display: "inline-flex", border: `1px solid ${RULE}`, borderRadius: 8, overflow: "hidden" }}>
                {[["parent", "Families"], ["instructor", "Instructor"]].map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setAudience(val)}
                    style={{
                      padding: "8px 16px", fontSize: 13, fontWeight: 600, border: "none",
                      cursor: "pointer", background: audience === val ? PURPLE : "#fff",
                      color: audience === val ? "#fff" : MUTED,
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <p style={{ margin: "6px 0 0", fontSize: 11, color: MUTED, lineHeight: 1.4 }}>
                {audience === "instructor"
                  ? "Instructors get a fixed, tailored heads-up (not editable here). The preview and test below show that version."
                  : "The subject and message below are the family version. Instructors get a matching heads-up — flip the toggle to preview it."}
              </p>
            </div>
          )}
          {isReviewAsk && <ReviewAskResults orgId={orgId} />}
          {isReviewAsk && <ReviewAskSettings value={reviewSettings} onChange={setReviewSettings} />}
          {hasWithdrawnCopy && (
            <div style={{ marginBottom: 16 }}>
              <span style={{ display: "block", fontSize: 12, fontWeight: 700, color: INK, textTransform: "uppercase", letterSpacing: 1, marginBottom: 6 }}>
                Wording for
              </span>
              <div style={{ display: "inline-flex", border: `1px solid ${RULE}`, borderRadius: 8, overflow: "hidden" }}>
                {[["standard", "Families who finished"], ["withdrawn", "Withdrawn or refunded"]].map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => switchVariant(val)}
                    style={{
                      padding: "8px 16px", fontSize: 13, fontWeight: 600, border: "none",
                      cursor: "pointer", background: variant === val ? PURPLE : "#fff",
                      color: variant === val ? "#fff" : MUTED,
                    }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <p style={{ margin: "6px 0 0", fontSize: 11, color: MUTED, lineHeight: 1.4 }}>
                {variant === "withdrawn"
                  ? "Families who withdrew or were refunded get this version. Same button, same reply line."
                  : "Every family who was in the class gets this. Withdrawn and refunded families get their own version: switch to see it."}
              </p>
            </div>
          )}
          {/* Subject — hidden for board sends: their subject line is system-
              generated by the edge fn (subject_override is never read), so an
              editable field here would be a dead control. */}
          {!isBoardSend && (
          <div style={{ marginBottom: 16 }}>
            <span style={{ display: "block", fontSize: 12, fontWeight: 700, color: INK, textTransform: "uppercase", letterSpacing: 1, marginBottom: 6 }}>
              Subject
            </span>
            <input
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              style={{
                width: "100%", padding: "10px 12px", fontSize: 14, color: INK,
                border: `1px solid ${(subject || "").length > 78 ? WARN : RULE}`,
                borderRadius: 6, outline: "none", background: "#fff",
              }}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4, fontSize: 11, color: MUTED, lineHeight: 1.4 }}>
              <span style={{ flexShrink: 0, color: (subject || "").length > 78 ? WARN : (subject || "").length > 60 ? "#b8770b" : MUTED, fontWeight: (subject || "").length > 60 ? 600 : 400 }}>
                {(subject || "").length}{(subject || "").length > 78 ? " characters, most clients truncate at 78" : (subject || "").length > 60 ? " characters, Gmail truncates at ~60" : " characters"}
              </span>
            </div>
          </div>
          )}

          {/* Your review link — review_request only. The operator pastes their
              review URL here; we splice it into the body's link so they never
              touch HTML. Empty = the automation stays blocked from turning on. */}
          {isReviewLink && (
            <div style={{ marginBottom: 16 }}>
              <span style={{ display: "block", fontSize: 12, fontWeight: 700, color: INK, textTransform: "uppercase", letterSpacing: 1, marginBottom: 6 }}>
                Your review link
              </span>
              <input
                type="url"
                value={reviewLink}
                onChange={(e) => handleReviewLinkChange(e.target.value)}
                placeholder="Paste your Google, Yelp, or Facebook review link"
                style={{
                  width: "100%", padding: "10px 12px", fontSize: 14, color: INK,
                  border: `1px solid ${reviewLink.trim() ? RULE : WARN}`,
                  borderRadius: 6, outline: "none", background: "#fff", boxSizing: "border-box",
                }}
              />
              <p style={{ margin: "4px 0 0", fontSize: 11, color: MUTED, lineHeight: 1.4 }}>
                {reviewLink.trim()
                  ? <>We drop this into the message as a clickable link. Click <strong>Save</strong> below, then you can turn the automation on.</>
                  : <>Paste the link where families leave you a review. Until you add it, this automation can&apos;t be turned on.</>}
              </p>
            </div>
          )}

          {isPreviewOnly ? (
            <p style={{ margin: "0 0 16px", fontSize: 13, color: MUTED, lineHeight: 1.6 }}>
              This email is sent automatically when you assign a sub or cover on the Schedule tab. Its wording is set by the system — here's an example of what the instructor receives:
            </p>
          ) : (
          <>
          {/* Body — toggle between rendered display (default) and markdown-ish
              edit mode. Operators never see raw HTML tags. Pattern mirrors
              the campaign BodyEditor in TouchpointCard.jsx. */}
          <div style={{ marginBottom: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: INK, textTransform: "uppercase", letterSpacing: 1 }}>
                Body
              </span>
              <button
                type="button"
                onClick={toggleBodyEdit}
                style={{
                  background: "transparent", border: "none", color: PURPLE,
                  cursor: "pointer", fontSize: 13, fontWeight: 600,
                }}
              >
                {editingBody ? "Done editing" : "Edit"}
              </button>
            </div>
            {editingBody ? (
              <>
                {/* Formatting bar. Board sends are plain text end to end, so they
                    get no controls — offering bold on an email that strips it
                    would be a dead button. */}
                {!isBoardSend && (
                  <div style={{
                    display: "flex", alignItems: "center", gap: 4, marginBottom: 6,
                    border: `1px solid ${RULE}`, borderBottom: "none",
                    borderRadius: "6px 6px 0 0", padding: "5px 6px", background: "#FBFBFB",
                  }}>
                    <FormatButton label="Bold" onClick={() => wrapSelection("**", "bold text")}>
                      <span style={{ fontWeight: 800 }}>B</span>
                    </FormatButton>
                    <FormatButton label="Italic" onClick={() => wrapSelection("_", "italic text")}>
                      <span style={{ fontStyle: "italic", fontFamily: "Georgia, serif" }}>I</span>
                    </FormatButton>
                    <span style={{ width: 1, height: 18, background: RULE, margin: "0 4px" }} />
                    <FormatButton label="Add a link" onClick={openLinkPanel}>
                      {/* Chain glyph — the icon every email tool uses for this. */}
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                        <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.5 1.5" />
                        <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.5-1.5" />
                      </svg>
                      <span style={{ marginLeft: 5 }}>Link</span>
                    </FormatButton>
                  </div>
                )}
                <textarea
                  ref={bodyRef}
                  value={editableText}
                  onChange={(e) => handleEditableChange(e.target.value)}
                  rows={14}
                  style={{
                    width: "100%", padding: "12px 14px", fontSize: 14, color: INK,
                    border: `1px solid ${RULE}`,
                    borderRadius: isBoardSend ? 6 : "0 0 6px 6px",
                    outline: "none",
                    background: "#fff", resize: "vertical", lineHeight: 1.55,
                    fontFamily: "inherit", boxSizing: "border-box",
                  }}
                />

                {/* The link box. Inline rather than a browser prompt: this file's
                    house rule is no alert()/confirm(), and an inline panel can
                    pre-fill the highlighted words the way Mailchimp's does. */}
                {linkPanel && (
                  <div style={{
                    border: `1px solid ${PURPLE}`, borderRadius: 8, padding: 12,
                    marginTop: 8, background: `${PURPLE}08`,
                  }}>
                    <div style={{ fontSize: 12.5, fontWeight: 700, color: PURPLE, marginBottom: 8 }}>
                      Add a link
                    </div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <label style={{ flex: "1 1 180px", fontSize: 12, color: MUTED }}>
                        Words families will see
                        <input
                          value={linkPanel.text}
                          onChange={(e) => setLinkPanel((p) => ({ ...p, text: e.target.value }))}
                          /* Tenant-NEUTRAL. This named one real provider's shop, and
                             their actual domain sat in the field below, so every OTHER
                             operator was shown one tenant's business as the platform's
                             own suggestion. Same rule as the referral list: never write
                             a tenant into shared UI. Pinned by
                             src/lib/placeholderTenantWords.test.mjs. */
                          placeholder="Our shop"
                          style={linkInputStyle}
                        />
                      </label>
                      <label style={{ flex: "1 1 180px", fontSize: 12, color: MUTED }}>
                        Web address
                        <input
                          value={linkPanel.url}
                          onChange={(e) => setLinkPanel((p) => ({ ...p, url: e.target.value }))}
                          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); insertLink(); } }}
                          placeholder="yoursite.com/shop"
                          style={linkInputStyle}
                        />
                      </label>
                    </div>
                    <div style={{ display: "flex", gap: 8, marginTop: 10, alignItems: "center" }}>
                      <button
                        type="button"
                        onClick={insertLink}
                        disabled={!linkPanel.text.trim() || !linkPanel.url.trim()}
                        style={{
                          padding: "6px 14px", background: PURPLE, color: "#fff", border: "none",
                          borderRadius: 6, fontSize: 13, fontWeight: 700, fontFamily: "inherit",
                          cursor: (!linkPanel.text.trim() || !linkPanel.url.trim()) ? "not-allowed" : "pointer",
                          opacity: (!linkPanel.text.trim() || !linkPanel.url.trim()) ? 0.5 : 1,
                        }}
                      >Add link</button>
                      <button
                        type="button"
                        onClick={() => setLinkPanel(null)}
                        style={{
                          padding: "6px 12px", background: "transparent", color: INK,
                          border: `1px solid ${RULE}`, borderRadius: 6, fontSize: 13,
                          fontFamily: "inherit", cursor: "pointer",
                        }}
                      >Cancel</button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div
                onClick={toggleBodyEdit}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); toggleBodyEdit(); } }}
                style={{
                  padding: "14px 16px", border: `1px solid ${RULE}`, borderRadius: 6,
                  background: "#fff", fontSize: 14, color: INK, lineHeight: 1.55,
                  cursor: "text",
                }}
                dangerouslySetInnerHTML={{ __html: highlightTokens(body) }}
              />
            )}

            {/* The syntax cheat-sheet that used to live here is GONE. It read
                "**text** = bold, [link text](url) = clickable link", which is
                developer notation an operator has no reason to recognise -
                Jessica: "no one will know what those words mean." The buttons
                above do the job instead. What stays is a plain sentence, and only
                the two facts a person still needs: how to start editing, and that
                a blank line starts a new paragraph. */}
            <p style={{ margin: "6px 0 0", fontSize: 11.5, color: MUTED, lineHeight: 1.5 }}>
              {isBoardSend ? (
                <>This is the opening paragraph. The greeting, schedule details, response buttons and deadline are added for you.</>
              ) : editingBody ? (
                <>Highlight any words and press <strong>Link</strong> to turn them into a link. Leave a blank line to start a new paragraph.</>
              ) : (
                <>Press <strong>Edit</strong> to change the wording or add a link.</>
              )}
            </p>
          </div>

          {/* Board sends: the operator edits the INTRO paragraph only; the edge
              function adds the greeting + assignment details + response buttons +
              deadline automatically. Attachments aren't supported on board sends. */}
          {isBoardSend && (
            <p style={{ margin: "0 0 16px", fontSize: 12, color: MUTED, lineHeight: 1.5, fontStyle: "italic" }}>
              This is the default intro paragraph. The greeting, assignment details, response buttons, and deadline are added automatically when you send from the Schedule tab.
            </p>
          )}
          </>
          )}

          {/* Attachments — add files that appear as a Download button at the email bottom */}
          {!isBoardSend && (
          <div style={{ marginBottom: 16 }}>
            <AttachmentPicker
              orgId={orgId}
              emailAttachments={emailAttachments}
              onChange={setEmailAttachments}
              allowAttach
              primaryColor={orgPrimaryColor || PURPLE}
            />
          </div>
          )}

          {/* Available tokens — omitted entirely when the message has none
              (e.g. board sends, whose intro is plain text with no merge fields). */}
          {tokens.length > 0 && (
          <div style={{ marginBottom: 24 }}>
            <span style={{ display: "block", fontSize: 11, fontWeight: 700, color: MUTED, textTransform: "uppercase", letterSpacing: 1, marginBottom: 8 }}>
              Available tokens
            </span>
              <>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {tokens.map((t) => (
                    <code
                      key={t}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData("text/plain", `{{${t}}}`);
                        e.dataTransfer.effectAllowed = "copy";
                      }}
                      onClick={() => {
                        // Click fallback: copy to clipboard so operators on touch
                        // devices or who don't realize chips drag can still grab
                        // the token.
                        if (typeof navigator !== "undefined" && navigator.clipboard) {
                          navigator.clipboard.writeText(`{{${t}}}`).catch(() => {});
                        }
                      }}
                      style={{
                        background: "#f5f4ee", color: PURPLE, padding: "3px 8px", borderRadius: 4,
                        fontSize: 12, fontFamily: "monospace", cursor: "grab",
                        userSelect: "none",
                      }}
                      title={`${PRE_RENDERED_HTML_TOKENS.has(t) ? "Pre-rendered HTML — drop into body where you want the block." : "Plain text — safe in body or attributes."} Drag into the body, or click to copy.`}
                    >
                      {`{{${t}}}`}
                    </code>
                  ))}
                </div>
                <p style={{ margin: "6px 0 0", fontSize: 11, color: MUTED }}>
                  Drag any token into the body where you want it, or click to copy.
                </p>
              </>
          </div>
          )}

          {/* Timing — for templates with an editable days_after or days_before offset */}
          {hasTiming && !reviewOffLastSession && (
            <div style={{ marginBottom: 24 }}>
              <span style={{ display: "block", fontSize: 12, fontWeight: 700, color: INK, textTransform: "uppercase", letterSpacing: 1, marginBottom: 6 }}>
                Timing
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 14, color: INK }}>Send this</span>
                <input
                  type="number"
                  min={1}
                  value={timingValue}
                  onChange={(e) => setTimingValue(e.target.value)}
                  onBlur={() => { if (timingValue === "" || Number(timingValue) < 1) setTimingValue(String(defaultTiming)); }}
                  style={{
                    width: 72, padding: "8px 10px", fontSize: 14, color: INK,
                    border: `1px solid ${RULE}`, borderRadius: 6, outline: "none",
                    background: "#fff", textAlign: "center",
                  }}
                />
                <span style={{ fontSize: 14, color: INK }}>days {timingIsBefore ? "before" : "after"} {timingAnchorLabel}.</span>
              </div>
              <p style={{ margin: "6px 0 0", fontSize: 11, color: MUTED }}>
                {timingIsBefore
                  ? <>Default is {defaultTiming} days. Enough notice for families to plan, without being so early they forget.</>
                  : <>Default is {defaultTiming} days. Pick the point where families have felt the value but it&apos;s still fresh.</>}
              </p>
            </div>
          )}

          {/* Live preview */}
          <div style={{ marginBottom: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: MUTED, textTransform: "uppercase", letterSpacing: 1 }}>
                Live preview · {showingServerPreview ? "real data" : "sample data"}
              </span>
              {previewLoading && (
                <span style={{ fontSize: 11, color: MUTED }}>Loading real data…</span>
              )}
              {previewError && !previewLoading && (
                <span style={{ fontSize: 11, color: WARN }}>Showing sample — {previewError}</span>
              )}
            </div>
            <iframe
              title="email preview"
              srcDoc={displayedPreviewHtml}
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              style={{
                width: "100%", height: 480, border: `1px solid ${RULE}`, borderRadius: 12,
                background: "#fff",
              }}
            />
          </div>

          {/* Status banner */}
          {(error || success) && (
            <div
              role="alert"
              style={{
                marginTop: 12,
                padding: "10px 14px",
                borderRadius: 6,
                fontSize: 13,
                background: error ? "#fef2f2" : "#ecf6ec",
                color: error ? "#7c2d12" : OK,
                border: `1px solid ${error ? WARN : OK}`,
              }}
            >
              {error || success}
            </div>
          )}
        </div>

        {/* Action bar — sits below the editor content, no longer a fixed footer */}
        <div style={{ marginTop: 16, padding: "16px", borderTop: `1px solid ${RULE}`, background: "#fbfaf6", borderRadius: 12, display: "flex", flexDirection: "column", gap: 12 }}>
          {/* Board sends: no test-send here — testing happens from the Schedule
              board where you pick real recipients. Show a note instead. */}
          {isBoardSend ? (
            <div style={{ fontSize: 12, color: MUTED, lineHeight: 1.5 }}>
              {isPreviewOnly
                ? "The preview above shows an example of this email. It's sent automatically when you assign a sub or cover on the Schedule tab — its wording isn't editable."
                : "The preview above shows an example of the full email with sample details. Save the default message here; you send the real one (with actual instructors and dates) from the Schedule tab."}
            </div>
          ) : (
          <>
          {/* Real-data test source picker — only for program-based templates */}
          {sourceType && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: MUTED }}>
                Preview with real data from
              </label>
              {loadingSources ? (
                <span style={{ fontSize: 13, color: MUTED }}>Loading your camps & programs…</span>
              ) : testSources.length === 0 ? (
                <span style={{ fontSize: 13, color: MUTED }}>
                  No camps or programs yet — the test will use sample data.
                </span>
              ) : (
                <select
                  value={selectedSource}
                  onChange={(e) => setSelectedSource(e.target.value)}
                  style={{
                    padding: "8px 12px", fontSize: 13, border: `1px solid ${RULE}`,
                    borderRadius: 6, outline: "none", background: "#fff", color: INK,
                  }}
                >
                  {testSources.map((s) => (
                    <option key={s.value} value={s.value}>{s.label}</option>
                  ))}
                  <option value="">Sample data (placeholder)</option>
                </select>
              )}
            </div>
          )}
          {!sourceType && (
            <div style={{ fontSize: 12, color: MUTED }}>
              This test uses sample data — its content isn't tied to one camp or program.
            </div>
          )}
          {/* Send test row */}
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              type="email"
              value={testEmail}
              onChange={(e) => setTestEmail(e.target.value)}
              placeholder="test@example.com"
              style={{
                flex: 1, padding: "8px 12px", fontSize: 13,
                border: `1px solid ${RULE}`, borderRadius: 6, outline: "none",
                background: "#fff", color: INK,
              }}
            />
            <button
              type="button"
              onClick={handleSendTest}
              disabled={sendingTest || !testEmail}
              style={{
                background: "#fff", color: BRIGHT, border: `1px solid ${BRIGHT}`,
                padding: "8px 16px", borderRadius: 6, fontSize: 13, fontWeight: 600,
                cursor: sendingTest || !testEmail ? "not-allowed" : "pointer",
                opacity: sendingTest || !testEmail ? 0.5 : 1,
                whiteSpace: "nowrap",
              }}
            >
              {sendingTest ? "Sending…" : "Send test"}
            </button>
          </div>
          </>
          )}
          {/* Save / Reset row — hidden for preview-only sends (nothing to save) */}
          {!isPreviewOnly && (
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button
              type="button"
              onClick={handleReset}
              disabled={resetting || saving || !hasOverride}
              style={{
                background: "transparent", color: MUTED, border: "none",
                padding: "8px 12px", fontSize: 13, cursor: resetting || saving || !hasOverride ? "not-allowed" : "pointer",
                opacity: resetting || saving || !hasOverride ? 0.4 : 1,
              }}
              title={!hasOverride ? "No overrides to reset" : "Revert to template defaults"}
            >
              {resetting ? "Resetting…" : "Reset to default"}
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving || !dirty}
              style={{
                background: dirty ? PURPLE : "#d6d3c8",
                color: "#fff", border: "none",
                padding: "8px 20px", borderRadius: 6, fontSize: 13, fontWeight: 700,
                cursor: saving || !dirty ? "not-allowed" : "pointer",
                opacity: saving ? 0.7 : 1,
              }}
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
          )}
        </div>
    </div>
  );
}
