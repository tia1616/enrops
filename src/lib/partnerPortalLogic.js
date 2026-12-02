// Pure wording for partner portal access, testable without Supabase.

import { formatDate, EXPIRY_STATUS, EXPIRED_OR_MISSING } from "./providerDocumentLogic.js";

function dateOnly(ts) {
  return ts ? String(ts).slice(0, 10) : null;
}

/**
 * Where a person stands, in words, from their partner_portal_access row.
 * Keys off the timestamps the database writes, never off a guess:
 * last_signed_in_at is stamped by partner_portal_memberships() on every portal
 * load, last_link_sent_at by the sign-in email function after a send.
 */
export function accessStatus(row) {
  if (row?.last_signed_in_at) {
    return { tone: "good", label: `Signed in ${formatDate(dateOnly(row.last_signed_in_at))}` };
  }
  if (row?.last_link_sent_at) {
    return { tone: "warn", label: `Link sent ${formatDate(dateOnly(row.last_link_sent_at))}, not signed in yet` };
  }
  return { tone: "neutral", label: "No sign-in link sent yet" };
}

/**
 * Which sites a login sees, in words. `siteIds` null = every site
 * (partner_portal_access.site_ids, 20261030a); `sites` = the partner's sites.
 * A saved site the list no longer has still counts, under a neutral name.
 */
export function siteScopeLabel(siteIds, sites) {
  if (!Array.isArray(siteIds)) return "All sites";
  const names = new Map((sites || []).map((s) => [s.id, s.name]));
  return siteIds.map((id) => names.get(id) ?? "A site no longer listed").join(", ");
}

/**
 * The site_ids to save from the picker. "Every site" is an explicit choice
 * (null, which also covers a site added later), never inferred from ticking
 * every box: a site manager given both of today's sites must not silently gain
 * the next one. Otherwise the ticked ids; empty = not savable.
 */
export function siteIdsToSave(everySite, picked) {
  if (everySite) return null;
  return [...new Set(picked || [])].sort();
}

/** Contacts that can still be given access: not already granted. */
export function contactsWithoutAccess(contacts, grants) {
  const granted = new Set((grants || []).map((g) => g.contact_id));
  return (contacts || []).filter((c) => !granted.has(c.id));
}

// --- Instructor checklist (partner_portal_instructors) ----------------------

// Spec v3's six chip words, used exactly (see EXPIRY_STATUS in
// providerDocumentLogic.js). Keyed by every value
// public.partner_portal_instructors() returns: the first four come from
// private.document_expiry_status(), the same rule documents use. "missing"
// covers a check never started AND a result that is not clear, so both read
// "Expired or Missing" and a failed check never gets its own word.
export const CHECK_STATUS = {
  ...EXPIRY_STATUS,
  missing: EXPIRED_OR_MISSING,
  in_review: { label: "In review", tone: "review" },
  // Cleared, but the completed date is not entered yet: same chip, own reason.
  awaiting_date: { label: "In review", tone: "review" },
};

const CURRENT = EXPIRY_STATUS.current;

// Spec v3's fifth chip word: the partner ran this check itself (20261202r).
// Grey, and it MEETS the item: the partner is satisfied by its own check, so
// it is never a gap, never on a to-do list, never red.
export const HOST_RUN = { label: "Host-run", tone: "neutral", met: true };

/**
 * Whether a chip meets its item: Current, Expiring in 30 days (still valid),
 * or Host-run. ONE rule for the grid, the counts and the stand-in, so a
 * Host-run chip can never be counted as a gap in one place and met in another.
 */
export function isMet(badge) {
  return badge?.tone === "good" || badge?.tone === "warn" || badge?.met === true;
}

/** The line under every chip (spec v3: every chip carries "as of" and its source). */
function provenance(asOf, source) {
  return [asOf ? `as of ${formatDate(asOf)}` : null, source ? `Source: ${source}` : null].filter(Boolean).join(" · ");
}

/**
 * The checklist lines for one instructor, in display order. Each line is
 * { key, title, badge: {label, tone}, detail, meta }. `meta` is the "as of"
 * and source line. An instructor who has not given permission gets one line:
 * In review, waiting on their consent (spec v3, P3).
 * `today` (YYYY-MM-DD) dates an "Expired or Missing" chip with nothing behind it.
 * Never says "cleared", "safe" or that enrops checked or verified anything.
 */
export function instructorChecklist(row, orgName, today) {
  if (!row) return [];
  const byProvider = `entered by ${(orgName || "").trim() || "the provider"}`;
  if (!row.shared) {
    return [{
      key: "consent",
      title: "Status",
      badge: CHECK_STATUS.in_review,
      detail: "Waiting on this instructor's consent",
      meta: "",
    }];
  }

  const status = CHECK_STATUS[row.background_check_status] ?? CHECK_STATUS.in_review;
  const checkDetail = [];
  if (row.background_check_completed_on) checkDetail.push(`Completed ${formatDate(row.background_check_completed_on)}`);
  if (row.background_check_expires_on) {
    checkDetail.push(
      `${row.background_check_status === "expired" ? "Expired" : "Renews"} ${formatDate(row.background_check_expires_on)}`,
    );
  }
  if (row.background_check_status === "awaiting_date") checkDetail.push("Completed date not on file yet");
  else if (row.background_check_status === "in_review") checkDetail.push("Check in progress");
  // Never the screening company's NAME (Arielle 2026-10-29: providers may switch
  // vendors, so the record only says the result came from a screening partner).
  // The vendor field still decides WHETHER to say so.
  const vendor = (row.background_check_vendor || "").trim();
  const checkSource = vendor && row.background_check_completed_on ? `${byProvider} · from the provider's screening partner` : byProvider;
  const nothingOnFile = row.background_check_status === "missing";

  // Statuses from another source (20261103a). A current background check from
  // another source stands in for an enrops one that is missing, expired or
  // still in review, so a provider on any screening company can reach green
  // (spec v3 Nov 6 check 10). Every other one is its own line.
  // A partner's own check (Host-run, 20261202r) stands in the same way: that
  // partner is satisfied by the check it ran.
  const others = (row.clearances || []).map((c) => clearanceLine(c, byProvider));
  const standIn = isMet(status) ? null
    : others.find((l) => l.checkType === "background_check" && isMet(l.badge)) ?? null;

  const signed = (key, title, date, verb) => ({
    key,
    title,
    badge: date ? CURRENT : EXPIRED_OR_MISSING,
    detail: date ? `${verb} ${formatDate(date)}` : "",
    meta: date ? provenance(date, "signed by the instructor in enrops") : provenance(today, null),
  });

  return [
    standIn ? {
      key: "background_check",
      title: "Background check",
      badge: standIn.badge,
      detail: [standIn.title, standIn.detail].filter(Boolean).join(" · "),
      meta: standIn.meta,
      date: standIn.expiresOn,
      // The stand-in is not repeated as an "Also:" line, so the cell itself
      // must carry what lets the partner that entered it remove it.
      id: standIn.id,
      hostPartnerId: standIn.hostPartnerId,
    } : {
      key: "background_check",
      title: "Background check",
      badge: status,
      detail: checkDetail.join(" · "),
      meta: nothingOnFile ? provenance(today, null) : provenance(row.background_check_as_of, checkSource),
    },
    {
      key: "training",
      title: "Training",
      badge: row.training_completed_on ? CURRENT : EXPIRED_OR_MISSING,
      detail: row.training_completed_on ? `Completed ${formatDate(row.training_completed_on)}` : "",
      meta: row.training_completed_on ? provenance(row.training_as_of, byProvider) : provenance(today, null),
    },
    signed("code_of_conduct", "Code of conduct", row.code_of_conduct_on, "Signed"),
    signed("mandatory_reporter", "Mandatory reporter", row.mandatory_reporter_on, "Acknowledged"),
    signed("contractor_agreement", "Contractor agreement", row.agreement_signed_on, "Signed"),
    ...others.filter((l) => l !== standIn),
  ];
}

// --- Statuses from another source (instructor_clearances, 20261103a) --------

// Who cleared the instructor. `label` is what the provider picks from;
// `shown` is what a partner reads. Public clearance bodies are named; a
// screening COMPANY never is (Jessica 2026-11-03, on Arielle's 10/28 rule
// "Keep the screening vendor's name off every screen and email"), so it has
// no name field at all. `type` is the check type the form starts on.
export const CLEARANCE_BODIES = [
  { key: "district_fingerprint", label: "District fingerprint clearance (Oregon ODE)", shown: "District clearance (ODE fingerprint)", type: "fingerprint_clearance" },
  { key: "oregon_cbr", label: "Oregon Central Background Registry (DELC)", shown: "Oregon CBR", type: "registry_check" },
  { key: "wa_dcyf", label: "Washington DCYF portable background check", shown: "DCYF portable check", type: "background_check" },
  { key: "screening_company", label: "A screening company (its name is not shown to partners)", shown: null, type: "background_check" },
  { key: "other", label: "Another agency", shown: null, type: "other" },
];

export const CHECK_TYPES = [
  { key: "background_check", label: "Background check" },
  { key: "fingerprint_clearance", label: "Fingerprint clearance" },
  { key: "registry_check", label: "Registry check" },
  // Spec v3 P5: training from another organization, e.g. a partner's own.
  { key: "training", label: "Training" },
  { key: "other", label: "Other check" },
];

/** Who gave it, for a training: the agency typed, or the named body. */
function bodyName(c) {
  if (c?.clearance_body === "other") return (c.clearance_body_other || "").trim() || null;
  return CLEARANCE_BODIES.find((b) => b.key === c?.clearance_body)?.shown ?? null;
}

/** What a partner reads for who cleared an instructor. */
export function clearanceLabel(c) {
  // A partner's own check (20261202r): "Background check run by Happy Valley".
  if (c?.clearance_body === "host_run") {
    const type = CHECK_TYPES.find((t) => t.key === c.check_type)?.label ?? "Check";
    return `${type} run by ${(c.host_name || "").trim() || "the partner"}`;
  }
  // Spec v3 label: "{Training name} from {organization}".
  if (c?.check_type === "training") {
    const name = (c.item_name || "").trim() || "Training";
    const from = bodyName(c);
    return from ? `${name} from ${from}` : name;
  }
  const body = CLEARANCE_BODIES.find((b) => b.key === c?.clearance_body);
  if (body?.shown) return body.shown;
  const type = CHECK_TYPES.find((t) => t.key === c?.check_type)?.label ?? "Check";
  if (c?.clearance_body === "other" && (c.clearance_body_other || "").trim()) return c.clearance_body_other.trim();
  return `${type} from the provider's screening company`;
}

/** One checklist line for a status entered from another source. */
export function clearanceLine(c, byProvider) {
  const hostRun = c.clearance_body === "host_run";
  const expiry = EXPIRY_STATUS[c.status] ?? CHECK_STATUS.in_review;
  // A partner's own check reads Host-run while it is in date; once past its
  // good-until date it is Expired or Missing like anything else.
  const badge = hostRun && isMet(expiry) ? HOST_RUN : expiry;
  const detail = [
    c.completed_on ? `Completed ${formatDate(c.completed_on)}` : null,
    c.expires_on ? `${c.status === "expired" ? "Expired" : "Renews"} ${formatDate(c.expires_on)}` : null,
    (c.scope || "").trim() ? `Scope: ${c.scope.trim()}` : null,
  ].filter(Boolean).join(" · ");
  return {
    key: `clearance:${c.id}`,
    title: clearanceLabel(c),
    badge,
    detail,
    // The viewer's own date for when it was entered, not UTC's. Spec v3:
    // "Source: entered by {host name} on {date}" for a partner's own check.
    meta: provenance(localDateOf(c.entered_at), hostRun ? `entered by ${(c.host_name || "").trim() || "the partner"}` : byProvider),
    checkType: c.check_type,
    expiresOn: c.expires_on ?? null,
    // The partner that ran it (its own logins may remove it), or null.
    hostPartnerId: hostRun ? c.partner_id ?? null : null,
    id: c.id,
  };
}

/** Attach each instructor's clearances (partner_portal_clearances rows) to its row. */
export function withClearances(instructors, clearances) {
  const by = new Map();
  for (const c of clearances || []) {
    if (!by.has(c.instructor_id)) by.set(c.instructor_id, []);
    by.get(c.instructor_id).push(c);
  }
  return (instructors || []).map((r) => ({ ...r, clearances: by.get(r.instructor_id) ?? [] }));
}

// Where a provider registers families (provider_record_settings, 20261103a).
export const REGISTRATION_SYSTEMS = [
  { key: "enrops", label: "enrops" },
  { key: "jackrabbit", label: "Jackrabbit" },
  { key: "sawyer", label: "Sawyer" },
  { key: "active", label: "ACTIVE Network" },
  { key: "amilia", label: "Amilia" },
  { key: "facilitron", label: "Facilitron" },
  { key: "jumbula", label: "Jumbula" },
  { key: "coursestorm", label: "CourseStorm" },
  { key: "own_website", label: "Its own website" },
  { key: "paper", label: "Paper forms" },
  { key: "other", label: "Other" },
];

/** "Jackrabbit", or the typed name for Other; null when not set. */
export function registrationLabel(settings) {
  if (!settings?.registration_system) return null;
  if (settings.registration_system === "other") return (settings.registration_system_other || "").trim() || null;
  return REGISTRATION_SYSTEMS.find((s) => s.key === settings.registration_system)?.label ?? null;
}

// --- What a partner requires (partner_requirements_for, 20261026a) ---------

// Every requirement, in display order. `doc` is the provider_documents type
// that satisfies a business-level requirement; instructor requirements match a
// checklist line key above. The DEFAULTS are not here: they live in the
// database function, the one place that decides them.
export const REQUIREMENTS = [
  { key: "insurance", label: "Insurance certificate", kind: "business", doc: "insurance" },
  { key: "partner_agreement", label: "Partner agreement", kind: "business", doc: "agreement" },
  { key: "business_license", label: "Business license", kind: "business", doc: "business_license" },
  { key: "background_check", label: "Background check", kind: "instructor" },
  { key: "training", label: "Training", kind: "instructor" },
  { key: "code_of_conduct", label: "Code of conduct", kind: "instructor" },
  { key: "mandatory_reporter", label: "Mandatory reporter", kind: "instructor" },
  { key: "contractor_agreement", label: "Contractor agreement", kind: "instructor" },
];

/**
 * The set of required keys from partner_requirements_for() rows. When the
 * list could not be loaded (null), EVERY item counts as required: a host is
 * shown too much rather than having a real gap hidden from it. An EMPTY list
 * means the same: the function always returns every key to anyone allowed to
 * read it, and returns nothing (not an error) to anyone who isn't, so empty is
 * "could not tell", never "requires nothing".
 */
export function requiredKeys(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return new Set(REQUIREMENTS.map((r) => r.key));
  return new Set(rows.filter((r) => r.required).map((r) => r.requirement_key));
}

/** "as of" and source for a provider document (spec v3 display rules). */
export function documentProvenance(doc, orgName) {
  const by = `entered by ${(orgName || "").trim() || "the provider"}`;
  return provenance(doc?.updated_at ? String(doc.updated_at).slice(0, 10) : null, by);
}

// --- The instructor grid (Jessica 2026-10-26: "a table") --------------------

// The date each instructor column shows, and the word under its header saying
// what that date means, so one column never mixes "renews" with "completed".
export const GRID_DATE = {
  background_check: "renews",
  training: "completed",
  code_of_conduct: "signed",
  mandatory_reporter: "acknowledged",
  contractor_agreement: "signed",
};

/** The date behind an instructor cell, by requirement key. */
export function instructorCellDate(row, key) {
  return {
    background_check: row?.background_check_expires_on,
    training: row?.training_completed_on,
    code_of_conduct: row?.code_of_conduct_on,
    mandatory_reporter: row?.mandatory_reporter_on,
    contractor_agreement: row?.agreement_signed_on,
  }[key] ?? null;
}

/**
 * The text in one grid cell. A current item shows a check and its date (the
 * header says what the date means); anything needing attention shows the
 * spec v3 chip word itself, so status is never carried by colour alone.
 */
export function gridCellText(badge, date) {
  if (!badge) return "";
  if (badge.tone === "good") return date ? `✓ ${formatDate(date)}` : "✓ On file";
  if (badge.tone === "warn") return date ? `Expiring ${formatDate(date)}` : badge.label;
  return badge.label;
}

// --- The provider's Partner portal screen: one row per partner --------------

/**
 * The partners the provider has started a portal record for: any partner with
 * a document filed for it alone, or a login. A document shown to EVERY partner
 * doesn't count, or all of a provider's partners (J2S has 94, mostly schools)
 * would be listed. An archived partner stays listed while it still has a
 * document or a login, so nothing on file is hidden. Sorted by name; the rest are
 * reached from the "open another partner" picker.
 */
export function partnersInUse(partners, docs, grants) {
  const used = new Set([
    ...(docs || []).map((d) => d.partner_id).filter(Boolean),
    ...(grants || []).map((g) => g.partner_id).filter(Boolean),
  ]);
  return (partners || [])
    .filter((p) => used.has(p.id))
    .sort((a, b) => (a.partner_name || "").localeCompare(b.partner_name || ""));
}

// --- Partner home (spec v3 H1): one row per provider ------------------------

// Worst first. A row or a cell takes its worst chip, so a partner reads red
// before anything else (spec v3: "Lapsed rows sort first").
const TONE_RANK = { bad: 0, review: 1, warn: 2, good: 3, neutral: 4 };

/** The worst of a list of chips, or null when there are none. */
export function worstBadge(badges) {
  const list = (badges || []).filter(Boolean);
  if (!list.length) return null;
  return list.reduce((a, b) => ((TONE_RANK[b.tone] ?? 4) < (TONE_RANK[a.tone] ?? 4) ? b : a));
}

function docsFor(docs, partnerId, type) {
  return (docs || []).filter((d) => d.doc_type === type && (!d.partner_id || d.partner_id === partnerId));
}

/**
 * One provider as one partner sees it, measured ONLY against what that partner
 * requires (`required`, a Set from requiredKeys()). Used by the partner home
 * row and the provider detail page, so the two can never disagree.
 *
 *   business:    one entry per REQUIRED business item: { key, label, badge, docs }
 *   alsoOnFile:  documents shown to this partner that no requirement asks for
 *                (listed quietly, never counted, never red)
 *   met / total: required business items that are Current or expiring
 *   instructors: { total, current, badge, columns } - columns are the required
 *                instructor items, in order; "current" means every one of them
 *   overall, rank, lastChange, sites
 */
export function providerSummary({ docs, instructors, partnerId, orgName, today, required }) {
  const need = required instanceof Set ? required : requiredKeys(null);
  const chipOf = (d) => EXPIRY_STATUS[d.expiry_status] ?? CHECK_STATUS.in_review;
  // Every insurance certificate must be current (a lapsed umbrella is a gap
  // even when the general liability is fine), so insurance takes the WORST.
  // One valid agreement or license is enough, so those take the BEST.
  const bestBadge = (list) => {
    const b = list.map(chipOf);
    if (!b.length) return null;
    return b.reduce((a, c) => ((TONE_RANK[c.tone] ?? 4) > (TONE_RANK[a.tone] ?? 4) ? c : a));
  };

  const business = REQUIREMENTS.filter((r) => r.kind === "business" && need.has(r.key)).map((r) => {
    const list = docsFor(docs, partnerId, r.doc);
    const badge = !list.length
      ? EXPIRED_OR_MISSING
      : r.key === "insurance" ? worstBadge(list.map(chipOf)) : bestBadge(list);
    return { key: r.key, label: r.label, badge, docs: list };
  });
  const countedTypes = new Set(business.map((b) => REQUIREMENTS.find((r) => r.key === b.key).doc));
  const alsoOnFile = (docs || []).filter(
    (d) => (!d.partner_id || d.partner_id === partnerId) && !countedTypes.has(d.doc_type),
  );
  const isOk = isMet;
  const met = business.filter((b) => isOk(b.badge)).length;

  const columns = REQUIREMENTS.filter((r) => r.kind === "instructor" && need.has(r.key)).map((r) => r.key);
  const people = (instructors || []).map((row) => {
    const lines = instructorChecklist(row, orgName, today);
    // An instructor who has not given permission has one line (consent); it
    // stands for every column.
    return row.shared ? lines.filter((l) => columns.includes(l.key)) : lines;
  });
  const isCurrent = (lines) => lines.every((l) => isOk(l.badge));
  const currentCount = people.filter(isCurrent).length;
  const instructorBadge = people.length ? worstBadge(people.flat().map((l) => l.badge)) : null;

  const dates = [
    ...(docs || []).filter((d) => !d.partner_id || d.partner_id === partnerId).map((d) => d.updated_at && String(d.updated_at).slice(0, 10)),
    ...(instructors || []).flatMap((r) => [r.background_check_as_of, r.training_as_of, r.code_of_conduct_on, r.mandatory_reporter_on, r.agreement_signed_on]),
    ...(instructors || []).flatMap((r) => (r.shared ? (r.clearances || []).map((c) => localDateOf(c.entered_at)) : [])),
  ].filter(Boolean).sort();
  const lastChange = dates.length ? dates[dates.length - 1] : null;

  const overall = worstBadge([...business.map((b) => b.badge), instructorBadge]);
  return {
    business,
    alsoOnFile,
    met,
    total: business.length,
    instructors: { total: people.length, current: currentCount, badge: instructorBadge, columns },
    overall,
    lastChange,
    rank: TONE_RANK[overall?.tone] ?? 4,
    sites: [...new Set((instructors || []).flatMap((r) => r.sites || []))].sort(),
  };
}

// --- A partner's decision (partner_acceptances, 20261102b) ------------------

// Spec v3 H2 section 7, words exactly. `choice` is the radio text; {N} is the
// partner's current requirements version.
export const DECISIONS = {
  accepted: { label: "Accepted", tone: "good", choice: "Accepted: this record meets our requirements (version {N}) as of today." },
  accepted_alongside_own_form: { label: "Accepted alongside our own form", tone: "good", choice: "Accepted alongside our own form: we will review this record with our usual paperwork." },
  not_accepted: { label: "Not accepted", tone: "bad", choice: "Not accepted: tell the provider what is missing." },
  withdrawn: { label: "Withdrawn", tone: "neutral" },
};
export const DECISION_CHOICES = ["accepted", "accepted_alongside_own_form", "not_accepted"];

/** The YYYY-MM-DD of a timestamp in the viewer's own timezone (not UTC). */
export function localDateOf(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * "Recorded Nov 2, 2026 by Kacy Cullen, Recreation Coordinator, against your
 * requirements version 1." The partner reads "your requirements"; the provider
 * reads the partner's name.
 */
export function decisionRecordedLine(d, partnerName = null) {
  const who = [d?.decided_by_name, d?.decided_by_title].map((x) => (x || "").trim()).filter(Boolean).join(", ");
  const whose = partnerName ? `${partnerName}'s` : "your";
  return `Recorded ${formatDate(localDateOf(d?.decided_at))}${who ? ` by ${who}` : ""}, against ${whose} requirements version ${d?.requirements_version}.`;
}

/** What a decision form may send, or the reason it may not. */
export function decisionProblem({ decision, note, title }) {
  if (!DECISION_CHOICES.includes(decision)) return "Choose a decision.";
  if (!(title || "").trim()) return "Add your title.";
  if ((title || "").trim().length > 100) return "Keep your title under 100 characters.";
  if (decision === "not_accepted" && !(note || "").trim()) return "Tell the provider what is missing.";
  if ((note || "").length > 500) return "Keep the note under 500 characters.";
  return null;
}

/**
 * Who at a partner is actually using the portal (Jessica 2026-11-25: the
 * adoption view). `list` = that partner's partner_portal_access rows.
 *   signedIn   - has signed in at least once
 *   waiting    - a link was sent, never signed in
 *   notInvited - has a login, no link sent yet (nothing reaches them until you send one)
 *   lastVisit  - most recent sign-in (ISO), or null
 */
export function loginAdoption(list) {
  const rows = list ?? [];
  const signedIn = rows.filter((g) => g.last_signed_in_at);
  const lastVisit = signedIn.map((g) => g.last_signed_in_at).sort().pop() ?? null;
  return {
    total: rows.length,
    signedIn: signedIn.length,
    waiting: rows.filter((g) => !g.last_signed_in_at && g.last_link_sent_at).length,
    notInvited: rows.filter((g) => !g.last_signed_in_at && !g.last_link_sent_at).length,
    lastVisit,
  };
}

/** "2 of 3 signed in · last visit Nov 20, 2026 · 1 invite not sent". */
export function adoptionText(a) {
  if (!a || !a.total) return "No logins yet";
  const parts = [`${a.signedIn} of ${a.total} signed in`];
  if (a.lastVisit) parts.push(`last visit ${formatDate(String(a.lastVisit).slice(0, 10))}`);
  if (a.waiting) parts.push(`${a.waiting} sent a link, not in yet`);
  if (a.notInvited) parts.push(`${a.notInvited} ${a.notInvited === 1 ? "invite" : "invites"} not sent`);
  return parts.join(" · ");
}

/**
 * Every automatic email a partner's people get, and who exactly gets it
 * (Jessica 2026-11-25: "emails they get"). Pure; the page passes what it read.
 *   contacts      [{ contact_name, contact_email }] - every contact of the partner
 *   siteEmails    [string]                          - the partner's sites' day-of contact emails
 *   logins        partner_portal_access rows with contact { contact_name, contact_email }
 *   rosterOn      boolean | null (null = couldn't read the Automations setting)
 *   sharesPaid    boolean - partners.show_family_payments
 * Returns [{ key, title, when, to: [names], note }]. Each sentence is true for
 * what the senders do today (lifecycle-automations-cron partner_roster,
 * partner-marketing-notify-cron, partner-digest-cron).
 */
export function emailsTheyGet({ contacts = [], siteEmails = [], logins = [], rosterOn = null, sharesPaid = false } = {}) {
  const name = (c) => (c?.contact_name || c?.contact_email || "").trim();
  const uniq = (xs) => [...new Set(xs.filter(Boolean))];
  const withEmail = contacts.filter((c) => (c.contact_email || "").trim());
  const signedIn = logins.filter((g) => g.last_signed_in_at);
  const signedInNames = uniq(signedIn.map((g) => name(g.contact)));
  // partner_digest_due: every signed-in host_admin, whatever sites they see (checked on prod 2026-11-25).
  const admins = uniq(signedIn.filter((g) => g.role === "host_admin").map((g) => name(g.contact)));
  const nobodyYet = "No one yet (only people who have signed in get this)";
  return [
    {
      key: "roster",
      title: "Class rosters",
      when: "7 days before a class starts, on its first day, and when its roster changes. Only classes families sign up for through enrops. A site's day-of contact gets only that site's rosters.",
      to: uniq([...withEmail.map(name), ...siteEmails]),
      note: rosterOn === false ? "Off for your business (Automations)." : rosterOn === null ? "Couldn't read whether this is on." : "",
    },
    {
      key: "wrapup",
      title: "End-of-class summary",
      when: "A couple of days after each class ends: sessions held and the roster count" + (sharesPaid ? ", plus what families paid." : "."),
      to: signedInNames,
      note: signedInNames.length ? "You get a copy." : nobodyYet,
    },
    {
      key: "flyers",
      title: "New flyers and graphics",
      when: "When you add or replace a flyer, social graphic or image on one of their classes. A login limited to some sites hears only about those.",
      to: signedInNames,
      note: signedInNames.length ? "" : nobodyYet,
    },
    {
      key: "digest",
      title: "Monday safety-record digest",
      when: "Mondays, only when something they require is expiring or has expired, or an instructor stopped sharing their status.",
      to: admins,
      note: admins.length ? "Signed-in Admin logins (not Viewers)." : "No one yet (signed-in Admin logins get this)",
    },
    {
      key: "signin",
      title: "Sign-in links",
      when: "Only when you send one (People & emails, Logins), or they ask for one on the sign-in page.",
      to: uniq(logins.map((g) => name(g.contact))),
      note: "",
    },
  ];
}

/**
 * Where a partner's sign-in link should land: the partner page they were
 * opening (an email's "See them" link), on THIS site and under /partner, or
 * null for "the partner home". Path only, never the #anchor: the sign-in link
 * puts its own tokens in the # part, and two would break signing in.
 */
export function partnerReturnUrlFor(returnTo, origin) {
  if (!returnTo || !origin) return null;
  try {
    const u = new URL(returnTo, origin);
    if (u.origin !== origin) return null;
    if (u.pathname !== "/partner" && !u.pathname.startsWith("/partner/")) return null;
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}
