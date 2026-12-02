// Partner portal isolation + no-PII proof (spec v3 §10, Oct 30 criteria 2, 3, 5 and 6).
//
// Criterion 2 asks for isolation "by impersonation against the database rules,
// not by hidden screens". So this never looks at a page. It signs in as every
// host login that exists (a real session, minted with the admin API; no email
// is sent), then calls the SAME API the partner pages call, plus everything else
// a signed-in user could ask for, and asserts on what comes back:
//
//   - each host gets only its own partner's grant, documents, files and
//     instructors, and nothing of any other partner's (in either direction);
//   - every instructor row is at one of that partner's own sites;
//   - tables a host has no business reading (instructors, checks, families,
//     the audit log, contacts, team) return nothing;
//   - criterion 6, checked on the API RESPONSES not the screen: every field a
//     host can receive is on an allowlist, and no value looks like an SSN.
//     A new column reaching partners fails this until someone reviews it;
//   - CONTROLS: each host must actually SEE its own data. A probe where nobody
//     sees anything would "pass" isolation trivially, so that is a failure.
//
// It writes ONE thing of its own: a host-run check (20261202r), added by a
// partner admin, looked for from another partner, then removed by that admin.
// A service-role delete in `finally` removes it even if the run dies halfway.
// Its two audit rows (host_check_added / host_check_removed) stay, as they
// would for a real admin. Other side effects come from the product itself,
// exactly as on a real sign-in: partner_portal_memberships() claims an
// unclaimed grant and stamps last_signed_in_at. It never calls
// log_partner_portal_event for a partner the host holds, so it adds no visits.
//
// STAGING ONLY. On prod it would sign in as real people at real parks
// departments; that is a separate decision, not a flag.
//
// Run: node scripts/partner-isolation-probe.mjs
// Needs in the main clone's .env.local: SUPABASE_STAGING_SERVICE_KEY,
// SUPABASE_STAGING_ANON_KEY. Exit code 1 on any failure.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const URL_BASE = 'https://mumfymlapolsfdnpewci.supabase.co';
const BUCKET = 'provider-documents';

function loadEnv() {
  const here = dirname(fileURLToPath(import.meta.url));
  // Worktrees have no .env.local of their own; the main clone holds it.
  for (const p of [join(here, '..', '.env.local'), join(here, '..', '..', 'enrops', '.env.local')]) {
    try {
      const txt = readFileSync(p, 'utf8');
      const get = (k) => txt.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim().replace(/^"|"$/g, '');
      const service = get('SUPABASE_STAGING_SERVICE_KEY');
      const anon = get('SUPABASE_STAGING_ANON_KEY');
      if (service && anon) return { service, anon };
    } catch { /* try the next */ }
  }
  console.error('Missing SUPABASE_STAGING_SERVICE_KEY / SUPABASE_STAGING_ANON_KEY in .env.local');
  process.exit(2);
}
const { service: SERVICE, anon: ANON } = loadEnv();

// ---------------------------------------------------------------- reporting
let passed = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`PASS  ${name}`); }
  else { failures.push(name); console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ''}`); }
}

// ---------------------------------------------------------------- HTTP
async function call(path, { token, method = 'GET', body, key = ANON } = {}) {
  const res = await fetch(`${URL_BASE}${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${token ?? key}`,
      'Content-Type': 'application/json',
      // Without this a write that DID succeed answers 204 with no body, which
      // reads exactly like "0 rows changed". Ask for the changed rows back.
      Prefer: 'return=representation',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
const asService = (path, opts = {}) => call(path, { ...opts, key: SERVICE, token: SERVICE });
const rows = (r) => (Array.isArray(r.json) ? r.json : []);
// "Got nothing": an empty list, or refused outright (401/403/404 or an error body).
const gotNothing = (r) => (r.status >= 400) || rows(r).length === 0;

async function signIn(email) {
  const link = await asService('/auth/v1/admin/generate_link', { method: 'POST', body: { type: 'magiclink', email } });
  const tokenHash = link.json?.properties?.hashed_token ?? link.json?.hashed_token;
  if (!tokenHash) return null;
  const v = await call('/auth/v1/verify', { method: 'POST', body: { type: 'magiclink', token_hash: tokenHash } });
  return v.json?.access_token ?? null;
}

// ---------------------------------------------------------------- criterion 6
// Every field a host can receive. Anything else fails until a person decides it
// is safe to show a parks department.
const INSTRUCTOR_FIELDS = new Set([
  'instructor_id', 'first_name', 'last_name', 'sites', 'shared', 'email', 'phone',
  'background_check_completed_on', 'background_check_expires_on', 'background_check_status',
  'background_check_vendor', 'background_check_as_of', 'training_completed_on', 'training_as_of',
  'code_of_conduct_on', 'mandatory_reporter_on', 'agreement_signed_on',
]);
const DOCUMENT_FIELDS = new Set([
  'id', 'organization_id', 'partner_id', 'doc_type', 'title', 'received_on', 'effective_on',
  'expires_on', 'storage_path', 'original_filename', 'created_by', 'created_at', 'updated_at', 'expiry_status',
]);
const MEMBERSHIP_FIELDS = new Set(['partner_id', 'partner_name', 'organization_id', 'organization_name', 'organization_slug']);
// 20261119a. A roster carries only what the emailed roster PDF prints: never a
// parent, a contact, a birth date or who may collect the child.
const CLASS_FIELDS = new Set([
  'kind', 'class_id', 'title', 'term', 'site', 'day_of_week', 'class_days', 'start_time', 'end_time',
  'first_date', 'last_date', 'status', 'max_capacity', 'count_source', 'enrolled', 'reported_on', 'instructors',
]);
// 20261119d. A count of recipients, never their addresses.
const EMAIL_FIELDS = new Set(['sent_at', 'kind', 'subject_type', 'doc_type', 'about', 'expires_on', 'tier', 'recipients']);
const ROSTER_FIELDS = new Set([
  'row_key', 'registered_at', 'first_name', 'last_name', 'grade', 'homeroom', 'dismissal_method', 'aftercare_provider',
]);
// 20261202r. A status and dates, never a report.
const CLEARANCE_FIELDS = new Set([
  'id', 'instructor_id', 'check_type', 'clearance_body', 'clearance_body_other', 'item_name', 'scope',
  'completed_on', 'expires_on', 'entered_at', 'status', 'partner_id', 'host_name',
]);
// Belt and braces on top of the allowlists: these names are never acceptable.
const FORBIDDEN_KEY = /(^|_)(dob|birth|birthday|date_of_birth|ssn|social|address|street|zip|postal|report)(_|$)/i;
// Full SSN, or a masked one ending in the last four.
const SSN_VALUE = /\b(?:\d{3}|[X*]{3})-(?:\d{2}|[X*]{2})-\d{4}\b/;

function scanFields(label, list, allowed) {
  const extra = new Set();
  const forbidden = new Set();
  let ssn = 0;
  for (const row of list) {
    for (const [k, v] of Object.entries(row ?? {})) {
      if (!allowed.has(k)) extra.add(k);
      if (FORBIDDEN_KEY.test(k)) forbidden.add(k);
      if (SSN_VALUE.test(JSON.stringify(v ?? ''))) ssn++;
    }
  }
  ok(`${label}: every field is on the allowlist`, extra.size === 0, [...extra].join(', '));
  ok(`${label}: no birth date / address / SSN / report field`, forbidden.size === 0, [...forbidden].join(', '));
  ok(`${label}: no value shaped like an SSN`, ssn === 0, `${ssn} value(s)`);
}

// ---------------------------------------------------------------- ground truth (service role)
const grantsRes = await asService(
  '/rest/v1/partner_portal_access?select=id,partner_id,organization_id,role,contact_id,site_ids,contact:partner_contacts(contact_email)',
);
const allGrants = rows(grantsRes);
const consentRes = await asService('/rest/v1/instructors?select=first_name,last_name&partner_sharing_agreed_at=not.is.null');
const consentingInstructorNames = new Set(rows(consentRes).map((x) => `${x.first_name ?? ''} ${x.last_name ?? ''}`.trim()));
const docsRes = await asService(`/rest/v1/provider_documents?select=id,organization_id,partner_id,storage_path`);
const allDocs = rows(docsRes);
const locRes = await asService('/rest/v1/program_locations?select=id,name,partner_id&partner_id=not.is.null');
const sitesByPartner = new Map();
const siteName = new Map();
for (const l of rows(locRes)) {
  if (!sitesByPartner.has(l.partner_id)) sitesByPartner.set(l.partner_id, new Set());
  sitesByPartner.get(l.partner_id).add(l.name);
  siteName.set(l.id, l.name);
}
// The site names one host may see at one partner (20261030a): every site when
// any of its logins there is unrestricted (site_ids null), else only the sites
// its logins list.
function allowedSites(h, p) {
  const mine = h.grants.filter((g) => g.partner_id === p);
  if (mine.some((g) => !Array.isArray(g.site_ids))) return sitesByPartner.get(p) ?? new Set();
  return new Set(mine.flatMap((g) => g.site_ids).map((id) => siteName.get(id)).filter(Boolean));
}
const partnerIdsInPlay = [...new Set(allGrants.map((g) => g.partner_id))];
// Host-run checks (20261202r): an admin of an active partner may add one.
const partnersRes = await asService('/rest/v1/partners?select=id,inactive');
const inactivePartners = new Set(rows(partnersRes).filter((p) => p.inactive).map((p) => p.id));
ok('ground truth: partners loaded', partnersRes.status === 200 && rows(partnersRes).length > 0, `status ${partnersRes.status}`);
const hostAdminAt = (h, p) => h.grants.some((g) => g.partner_id === p && g.role === 'host_admin');
// Instructor ids each login sees as shared, per partner: `${email}|${partner}`.
const sharedIds = new Map();
const NIL = '00000000-0000-0000-0000-000000000000';
// The ground truth must load, or every CONTROL below passes against nothing.
ok('ground truth: grants loaded', grantsRes.status === 200 && allGrants.length > 0, `status ${grantsRes.status}`);
ok('ground truth: documents loaded (some stored file to try)', docsRes.status === 200 && allDocs.some((d) => d.storage_path),
  `status ${docsRes.status}, ${allDocs.length} document(s)`);
ok('ground truth: sites loaded', locRes.status === 200 && sitesByPartner.size > 0, `status ${locRes.status}`);
// The instructor RPC returns site NAMES, not ids, so the own-sites check is by
// name. A name used at two partners in play would make it unprovable.
const nameOwners = new Map();
for (const p of partnerIdsInPlay) for (const n of sitesByPartner.get(p) ?? []) nameOwners.set(n, (nameOwners.get(n) ?? 0) + 1);
const shared = [...nameOwners].filter(([, c]) => c > 1).map(([n]) => n);
ok('site names are unique across partners in play (own-sites check is by name)', shared.length === 0, shared.join(', '));

// Sign in every grant whose contact ALREADY has an account. A contact without
// one (e.g. the allowlist-blocked fixture) is skipped, by name: asking the auth
// API for a magic link to an unknown address can CREATE the account, which
// would quietly break that fixture.
const existing = new Set();
for (let page = 1; page < 50; page++) {
  const r = await asService(`/auth/v1/admin/users?page=${page}&per_page=500`);
  const users = r.json?.users ?? [];
  for (const u of users) if (u.email) existing.add(u.email.toLowerCase());
  if (users.length < 500) break;
}
const hosts = [];
const byEmail = new Map();
for (const g of allGrants) {
  const email = g.contact?.contact_email;
  if (!email) continue;
  if (!byEmail.has(email)) byEmail.set(email, []);
  byEmail.get(email).push(g);
}
for (const [email, grants] of byEmail) {
  if (!existing.has(String(email).toLowerCase())) { console.log(`skip  ${email}: no account to sign in`); continue; }
  const token = await signIn(email);
  if (!token) { console.log(`skip  ${email}: no account to sign in`); continue; }
  hosts.push({ email, token, grants, partners: new Set(grants.map((g) => g.partner_id)), orgs: new Set(grants.map((g) => g.organization_id)) });
}
const distinctPartners = new Set(hosts.flatMap((h) => [...h.partners]));
ok('at least two host logins at two different partners to compare', hosts.length >= 2 && distinctPartners.size >= 2,
  `${hosts.length} signed in, ${distinctPartners.size} partner(s)`);

// ---------------------------------------------------------------- per host
for (const h of hosts) {
  const who = `${h.email} (${h.grants.map((g) => g.role).join('/')})`;
  console.log(`\n== ${who}`);

  // Memberships: the portal's own entry point. Claims the grant on first sign-in.
  const mem = await call('/rest/v1/rpc/partner_portal_memberships', { token: h.token, method: 'POST', body: {} });
  const memRows = rows(mem);
  ok(`${who} CONTROL: sees its own partner`, memRows.some((m) => h.partners.has(m.partner_id)), `status ${mem.status}`);
  ok(`${who} memberships name no other partner`, memRows.every((m) => h.partners.has(m.partner_id)),
    memRows.filter((m) => !h.partners.has(m.partner_id)).map((m) => m.partner_name).join(', '));
  scanFields(`${who} memberships`, memRows, MEMBERSHIP_FIELDS);

  // Instructors, for EVERY partner with a grant.
  const ownInstructorRows = [];
  for (const p of partnerIdsInPlay) {
    const r = await call('/rest/v1/rpc/partner_portal_instructors', { token: h.token, method: 'POST', body: { p_partner_id: p } });
    if (h.partners.has(p)) {
      const list = rows(r);
      ownInstructorRows.push(...list);
      sharedIds.set(`${h.email}|${p}`, new Set(list.filter((x) => x.shared).map((x) => x.instructor_id)));
      // Its own sites, or only the sites its login is limited to (20261030a).
      const sites = allowedSites(h, p);
      // An empty or missing sites list is a failure too: every() is true for [].
      const offSite = list.filter((x) => !(x.sites?.length > 0 && x.sites.every((s) => sites.has(s))));
      ok(`${who} instructors are only at the sites its login allows`, offSite.length === 0,
        offSite.map((x) => `${x.first_name} @ ${(x.sites ?? []).join('/')}`).join('; '));
    } else {
      ok(`${who} gets no instructors for another partner (${p.slice(0, 8)})`, gotNothing(r), `${rows(r).length} row(s)`);
    }
  }
  ok(`${who} CONTROL: sees at least one instructor`, ownInstructorRows.length > 0);
  scanFields(`${who} instructors`, ownInstructorRows, INSTRUCTOR_FIELDS);

  // Checks (20261202r). Who may add a host-run check, and whose checks each
  // login reads. A refused add uses a made-up instructor, so even a broken
  // gate writes nothing (it would fail HC002, and the test wants HC001).
  const ownClearances = [];
  for (const p of partnerIdsInPlay) {
    const mayAdd = h.partners.has(p) && hostAdminAt(h, p) && !inactivePartners.has(p);
    const can = await call('/rest/v1/rpc/partner_can_add_checks', { token: h.token, method: 'POST', body: { p_partner_id: p } });
    ok(`${who} may add a check at ${p.slice(0, 8)} only as its admin`, can.status === 200 && can.json === mayAdd, `got ${can.text.slice(0, 40)}`);
    if (!mayAdd) {
      const w = await call('/rest/v1/rpc/add_host_check', {
        token: h.token, method: 'POST',
        body: { p_partner_id: p, p_instructor_id: NIL, p_check_type: 'background_check', p_completed_on: '2026-01-15', p_expires_on: null },
      });
      ok(`${who} cannot add a check at ${p.slice(0, 8)} (HC001)`, w.json?.code === 'HC001', `status ${w.status} ${w.json?.code ?? ''}`);
    }
    const r = await call('/rest/v1/rpc/partner_portal_clearances', { token: h.token, method: 'POST', body: { p_partner_id: p } });
    if (h.partners.has(p)) {
      const list = rows(r);
      ownClearances.push(...list);
      const ids = sharedIds.get(`${h.email}|${p}`) ?? new Set();
      const notShared = list.filter((c) => !ids.has(c.instructor_id));
      ok(`${who} checks at ${p.slice(0, 8)} are only for instructors shared with it`, r.status === 200 && notShared.length === 0,
        `status ${r.status}, ${notShared.length} row(s)`);
      // Usually vacuous (no host-run row exists yet when this runs): the real
      // proof is the write section below, which makes one and looks for it.
      const otherHost = list.filter((c) => c.partner_id != null && c.partner_id !== p);
      ok(`${who} sees no check another partner ran (${p.slice(0, 8)})`, otherHost.length === 0, otherHost.map((c) => c.host_name).join(', '));
    } else {
      ok(`${who} reads no checks for another partner (${p.slice(0, 8)})`, gotNothing(r), `${rows(r).length} row(s)`);
    }
  }
  scanFields(`${who} checks`, ownClearances, CLEARANCE_FIELDS);
  const directCl = await call('/rest/v1/instructor_clearances?select=id&limit=5', { token: h.token });
  ok(`${who} cannot read instructor_clearances directly`, gotNothing(directCl), `status ${directCl.status}`);

  // Classes and rosters (20261119a). Own partner: only allowed sites; another
  // partner: nothing. A roster is asked for under the right partner and under
  // every wrong one. (A partner's roster open writes a roster_opened row, like
  // the document opens above: staging only.)
  const ownClasses = [];
  for (const p of partnerIdsInPlay) {
    const r = await call('/rest/v1/rpc/partner_portal_classes', { token: h.token, method: 'POST', body: { p_partner_id: p } });
    if (h.partners.has(p)) {
      const list = rows(r);
      ownClasses.push(...list.map((c) => ({ ...c, _partner: p })));
      const sites = allowedSites(h, p);
      const offSite = list.filter((c) => !sites.has(c.site));
      ok(`${who} classes are only at the sites its login allows`, offSite.length === 0, offSite.map((c) => `${c.title} @ ${c.site}`).join('; '));
    } else {
      ok(`${who} gets no classes for another partner (${p.slice(0, 8)})`, gotNothing(r), `${rows(r).length} row(s)`);
    }
  }
  scanFields(`${who} classes`, ownClasses.map(({ _partner, ...c }) => c), CLASS_FIELDS);
  const rosterRows = [];
  // End-of-term summary (20261125t): own class answers; through any other
  // partner it is null. A jsonb answer is an object, so gotNothing (which only
  // counts list rows) cannot judge it: null or refused is the bar.
  const noObject = (r) => r.status >= 400 || r.json == null;
  for (const c of ownClasses.filter((x) => x.status === 'open' || x.status === 'finished')) {
    const s = await call('/rest/v1/rpc/partner_portal_class_summary', { token: h.token, method: 'POST', body: { p_partner_id: c._partner, p_kind: c.kind, p_class_id: c.class_id } });
    ok(`${who} summary of "${c.title}" answers`, !noObject(s) && Array.isArray(s.json.sessions), `status ${s.status}`);
    ok(`${who} summary of "${c.title}" has only sessions and money`, !noObject(s) && Object.keys(s.json).sort().join() === 'money,sessions', Object.keys(s.json ?? {}).join());
    for (const p of partnerIdsInPlay.filter((x) => x !== c._partner)) {
      const w = await call('/rest/v1/rpc/partner_portal_class_summary', { token: h.token, method: 'POST', body: { p_partner_id: p, p_kind: c.kind, p_class_id: c.class_id } });
      ok(`${who} cannot read "${c.title}" summary through another partner (${p.slice(0, 8)})`, noObject(w), `status ${w.status}`);
    }
  }
  for (const c of ownClasses.filter((x) => x.count_source === 'enrops' && (x.status === 'open' || x.status === 'finished'))) {
    const r = await call('/rest/v1/rpc/partner_portal_class_roster', { token: h.token, method: 'POST', body: { p_partner_id: c._partner, p_kind: c.kind, p_class_id: c.class_id } });
    const list = rows(r);
    rosterRows.push(...list);
    ok(`${who} roster of "${c.title}" has as many children as its count`, list.length === c.enrolled, `${list.length} vs ${c.enrolled}`);
    for (const p of partnerIdsInPlay.filter((x) => x !== c._partner)) {
      const w = await call('/rest/v1/rpc/partner_portal_class_roster', { token: h.token, method: 'POST', body: { p_partner_id: p, p_kind: c.kind, p_class_id: c.class_id } });
      ok(`${who} cannot read "${c.title}" through another partner (${p.slice(0, 8)})`, gotNothing(w), `${rows(w).length} row(s)`);
    }
    const typed = await call('/rest/v1/rpc/set_reported_enrollment', { token: h.token, method: 'POST', body: { p_kind: c.kind, p_class_id: c.class_id, p_enrolled: 99 } });
    ok(`${who} cannot type a count for "${c.title}"`, typed.json !== true, `got ${typed.text.slice(0, 40)}`);
  }
  scanFields(`${who} rosters`, rosterRows, ROSTER_FIELDS);
  // Emails sent (20261119d): own partner only; a background-check reminder
  // only for an instructor this login already sees as shared; field allowlist.
  // A reminder may name an instructor who taught here before (history), but
  // only one who has agreed to share; consent is the ground truth from the service read.
  const sharedNames = consentingInstructorNames;
  const emailRows = [];
  for (const p of partnerIdsInPlay) {
    const r = await call('/rest/v1/rpc/partner_portal_emails_sent', { token: h.token, method: 'POST', body: { p_partner_id: p } });
    if (h.partners.has(p)) emailRows.push(...rows(r));
    else ok(`${who} sees no emails sent for another partner (${p.slice(0, 8)})`, gotNothing(r), `${rows(r).length} row(s)`);
  }
  const strayBgc = emailRows.filter((e) => e.subject_type === 'background_check' && !sharedNames.has(e.about));
  ok(`${who} background-check reminders only for instructors who agreed to share`, strayBgc.length === 0, strayBgc.map((e) => e.about).join(', '));
  scanFields(`${who} emails sent`, emailRows, EMAIL_FIELDS);

  // Requirements (20261119p). Only REFUSED writes are tried: an accepted one is
  // a permanent audit row that hands the partner its list for good.
  for (const p of partnerIdsInPlay) {
    const ctl = await call('/rest/v1/rpc/partner_requirements_control', { token: h.token, method: 'POST', body: { p_partner_id: p } });
    if (h.partners.has(p)) {
      const row = rows(ctl)[0];
      // An admin login that sees every site (site_ids null); one limited to a
      // site may not rewrite the partner-wide list.
      const hostAdminHere = h.grants.some((g) => g.partner_id === p && g.role === 'host_admin' && !Array.isArray(g.site_ids));
      ok(`${who} may edit its own list only as host_admin`, !!row && row.can_edit === hostAdminHere, `can_edit ${row?.can_edit}`);
      if (!hostAdminHere) {
        const w = await call('/rest/v1/rpc/set_partner_requirement', { token: h.token, method: 'POST', body: { p_partner_id: p, p_requirement_key: 'business_license', p_required: true } });
        ok(`${who} cannot change its list as a viewer`, w.json !== true, `got ${w.text.slice(0, 40)}`);
      }
    } else {
      ok(`${who} reads no requirement controls of another partner (${p.slice(0, 8)})`, gotNothing(ctl), `${rows(ctl).length} row(s)`);
      const w = await call('/rest/v1/rpc/set_partner_requirement', { token: h.token, method: 'POST', body: { p_partner_id: p, p_requirement_key: 'business_license', p_required: true } });
      ok(`${who} cannot change another partner's list (${p.slice(0, 8)})`, w.json !== true, `got ${w.text.slice(0, 40)}`);
      const d = await call('/rest/v1/rpc/set_partner_requirement_detail', { token: h.token, method: 'POST', body: { p_partner_id: p, p_requirement_key: 'insurance', p_detail: 'probe', p_source: null } });
      ok(`${who} cannot write another partner's requirement wording (${p.slice(0, 8)})`, d.json !== true, `got ${d.text.slice(0, 40)}`);
    }
  }

  const directRe = await call('/rest/v1/reported_enrollments?select=id', { token: h.token });
  ok(`${who} cannot read reported_enrollments directly`, gotNothing(directRe), `status ${directRe.status}`);

  // Decisions (20261102b). Reads for every partner; writes only where they
  // must be REFUSED, because an accepted write is a permanent append-only row.
  const isAdminAt = (p) => h.grants.some((g) => g.partner_id === p && g.role === 'host_admin');
  for (const p of partnerIdsInPlay) {
    const r = await call('/rest/v1/rpc/partner_decisions', { token: h.token, method: 'POST', body: { p_partner_id: p } });
    if (h.partners.has(p)) {
      ok(`${who} CONTROL: reads its own partner's decisions`, r.status === 200 && r.json && Array.isArray(r.json.decisions), `status ${r.status}`);
      ok(`${who} may decide only as host_admin`, r.json?.can_decide === isAdminAt(p), `can_decide ${r.json?.can_decide}`);
    } else {
      ok(`${who} reads no decisions for another partner (${p.slice(0, 8)})`, r.status === 200 && r.json === null, `status ${r.status}`);
    }
    if (!isAdminAt(p)) {
      const w = await call('/rest/v1/rpc/record_partner_decision', {
        token: h.token, method: 'POST',
        body: { p_partner_id: p, p_decision: 'accepted', p_note: null, p_title: 'Isolation probe' },
      });
      ok(`${who} cannot record a decision at ${h.partners.has(p) ? 'its own partner as a viewer' : `another partner (${p.slice(0, 8)})`}`,
        w.status >= 400, `status ${w.status}`);
    }
  }
  // Invitations (20261105a): a login reads only its own partner's list, and a
  // made-up link shows nothing.
  for (const p of partnerIdsInPlay) {
    const r = await call('/rest/v1/rpc/partner_invitations_for', { token: h.token, method: 'POST', body: { p_partner_id: p } });
    if (!h.partners.has(p)) ok(`${who} reads no invitations of another partner (${p.slice(0, 8)})`, gotNothing(r), `${rows(r).length} row(s)`);
  }
  const fake = await call('/rest/v1/rpc/partner_invitation_preview', { token: h.token, method: 'POST', body: { p_token: 'f'.repeat(64) } });
  ok(`${who} a made-up invitation link shows nothing`, gotNothing(fake), `status ${fake.status}`);
  const directInv = await call('/rest/v1/partner_invitations?select=id', { token: h.token });
  ok(`${who} cannot read partner_invitations directly`, gotNothing(directInv), `status ${directInv.status}`);

  const direct = await call('/rest/v1/partner_acceptances?select=id', { token: h.token });
  ok(`${who} cannot read partner_acceptances directly`, gotNothing(direct), `status ${direct.status}`);

  // Documents: the view the page reads AND the base table, every column.
  for (const rel of ['provider_documents_with_status', 'provider_documents']) {
    const r = await call(`/rest/v1/${rel}?select=*`, { token: h.token });
    const list = rows(r);
    const foreign = list.filter((d) => !h.orgs.has(d.organization_id) || (d.partner_id && !h.partners.has(d.partner_id)));
    ok(`${who} ${rel}: no other partner's document`, foreign.length === 0, foreign.map((d) => d.title).join(', '));
    const expected = allDocs.filter((d) => h.orgs.has(d.organization_id) && (!d.partner_id || h.partners.has(d.partner_id)));
    ok(`${who} ${rel} CONTROL: sees every document meant for it`, expected.every((e) => list.some((d) => d.id === e.id)),
      `${list.length} of ${expected.length}`);
    scanFields(`${who} ${rel}`, list, DOCUMENT_FIELDS);
  }

  // Files: try to open EVERY stored document. Only its own may sign.
  for (const d of allDocs.filter((x) => x.storage_path)) {
    const mine = h.orgs.has(d.organization_id) && (!d.partner_id || h.partners.has(d.partner_id));
    // Encoded per segment: a raw '#', '?' or space would break the request, and a
    // broken request would read as "refused".
    const path = d.storage_path.split('/').map(encodeURIComponent).join('/');
    const r = await call(`/storage/v1/object/sign/${BUCKET}/${path}`, { token: h.token, method: 'POST', body: { expiresIn: 60 } });
    const signed = r.status === 200 && !!(r.json?.signedURL ?? r.json?.signedUrl);
    if (mine) ok(`${who} CONTROL: can open its own file ${d.id.slice(0, 8)}`, signed, `status ${r.status}`);
    else ok(`${who} cannot open another partner's file ${d.id.slice(0, 8)}`, !signed, `status ${r.status}`);
  }

  // What each partner requires (20261026a): its own list, nobody else's. Since
  // 20261119p a host_admin MAY change its own list, so the write is tried only
  // where it must be refused (a viewer, or another partner): an accepted write
  // is a permanent audit row that hands the partner its list (this probe did
  // exactly that to two staging partners on 2026-11-19 before the guard).
  for (const p of partnerIdsInPlay) {
    const r = await call('/rest/v1/rpc/partner_requirements_for', { token: h.token, method: 'POST', body: { p_partner_id: p } });
    if (h.partners.has(p)) {
      ok(`${who} CONTROL: reads its own requirements`, rows(r).length > 0, `status ${r.status}`);
      // detail + source: the partner's own requirement wording (20261104b), meant for partners.
      scanFields(`${who} requirements`, rows(r), new Set(['requirement_key', 'required', 'detail', 'source']));
    } else {
      ok(`${who} reads no requirements of another partner (${p.slice(0, 8)})`, gotNothing(r), `${rows(r).length} row(s)`);
    }
    const mayEdit = h.partners.has(p) && h.grants.some((g) => g.partner_id === p && g.role === 'host_admin' && !Array.isArray(g.site_ids));
    if (!mayEdit) {
      const set = await call('/rest/v1/rpc/set_partner_requirement', {
        token: h.token, method: 'POST', body: { p_partner_id: p, p_requirement_key: 'business_license', p_required: true },
      });
      ok(`${who} cannot change requirements (${p.slice(0, 8)})`, set.json !== true, `got ${set.text.slice(0, 40)}`);
    }
  }

  // Grants: only its own.
  const acc = await call('/rest/v1/partner_portal_access?select=id,partner_id', { token: h.token });
  ok(`${who} partner_portal_access: only its own grant`, rows(acc).every((a) => h.partners.has(a.partner_id)),
    `${rows(acc).length} row(s)`);

  // Partners table: never another partner.
  const prt = await call('/rest/v1/partners?select=id,partner_name', { token: h.token });
  ok(`${who} partners: no other partner`, rows(prt).every((p) => h.partners.has(p.id)),
    rows(prt).filter((p) => !h.partners.has(p.id)).map((p) => p.partner_name).join(', '));

  // Tables a host must never read at all.
  for (const t of ['instructors', 'contractor_onboarding_status', 'contractor_acknowledgments', 'students',
    'parents', 'registrations', 'audit_events', 'partner_contacts', 'org_members', 'program_assignments',
    'partner_requirements']) {
    const r = await call(`/rest/v1/${t}?select=*&limit=5`, { token: h.token });
    // A missing table (404 / PGRST205) tests nothing; it must not read as a pass.
    const missing = r.status === 404 || r.json?.code === 'PGRST205';
    ok(`${who} reads nothing from ${t}`, !missing && gotNothing(r),
      missing ? 'table not found - update the list' : `${rows(r).length} row(s), status ${r.status}`);
  }

  // Criterion 3: a host (admin or viewer) cannot change the team or the record.
  // Each attempt is harmless if the rules were wrong: the PATCH writes back the
  // value already there, and the DELETE targets only this host's own grant.
  const ownGrant = h.grants[0];
  const addTeam = await call('/rest/v1/partner_portal_access', {
    token: h.token, method: 'POST', body: { contact_id: ownGrant.contact_id, role: 'host_admin' },
  });
  // Must be refused by the RULES (42501). Any other error proves nothing: this
  // contact already has a grant, so a permitted insert would still fail 409.
  ok(`${who} cannot add anyone to the team (refused by RLS)`, addTeam.json?.code === '42501',
    `status ${addTeam.status} ${addTeam.json?.code ?? ''}`);
  const promote = await call(`/rest/v1/partner_portal_access?id=eq.${ownGrant.id}`, {
    token: h.token, method: 'PATCH', body: { role: ownGrant.role },
  });
  ok(`${who} cannot change a team role`, promote.status >= 400 || rows(promote).length === 0, `status ${promote.status}`);
  const removeSelf = await call(`/rest/v1/partner_portal_access?id=eq.${ownGrant.id}`, { token: h.token, method: 'DELETE' });
  ok(`${who} cannot remove a team member`, removeSelf.status >= 400 || rows(removeSelf).length === 0, `status ${removeSelf.status}`);
  const ownDoc = allDocs.find((d) => h.orgs.has(d.organization_id) && (!d.partner_id || h.partners.has(d.partner_id)));
  if (ownDoc) {
    const edit = await call(`/rest/v1/provider_documents?id=eq.${ownDoc.id}`, {
      token: h.token, method: 'PATCH', body: { partner_id: ownDoc.partner_id },
    });
    ok(`${who} cannot edit a document`, edit.status >= 400 || rows(edit).length === 0, `status ${edit.status}`);
  }

  // Marketing (20261123r): asks and logos read only for its own partners;
  // never sets another partner's asks; never puts a file on a class.
  for (const t of ['partner_marketing_asks', 'partner_logos']) {
    const r = await call(`/rest/v1/${t}?select=partner_id`, { token: h.token });
    const stray = rows(r).filter((x) => !h.partners.has(x.partner_id));
    ok(`${who} reads ${t} only for its own partners`, r.status < 400 && stray.length === 0, `status ${r.status}, ${stray.length} other partner row(s)`);
  }
  for (const p of partnerIdsInPlay.filter((x) => !h.partners.has(x))) {
    // Harmless if wrongly allowed: the file types are invalid, so it is refused anyway.
    const r = await call('/rest/v1/rpc/set_partner_marketing_ask', {
      token: h.token, method: 'POST',
      body: { p_partner_id: p, p_item_key: 'flyer', p_wanted: true, p_file_types: ['probe'], p_needs_logo: false, p_needs_accessible: false, p_note: null },
    });
    ok(`${who} cannot set marketing asks for another partner (${p.slice(0, 8)}) (42501)`, r.json?.code === '42501', `status ${r.status} ${r.json?.code ?? ''}`);
  }
  // Files (partner-marketing bucket): every flyer/logo this host can see opens;
  // every one it can't see is refused a link.
  const allMedia = rows(await asService('/rest/v1/class_media?select=storage_path'));
  const allLogos = rows(await asService('/rest/v1/partner_logos?select=storage_path,partner_id'));
  const seenMedia = new Set(rows(await call('/rest/v1/class_media?select=storage_path', { token: h.token })).map((x) => x.storage_path));
  const seenLogos = new Set(rows(await call('/rest/v1/partner_logos?select=storage_path', { token: h.token })).map((x) => x.storage_path));
  for (const path of [...allMedia.map((x) => x.storage_path), ...allLogos.map((x) => x.storage_path)]) {
    const mine = seenMedia.has(path) || seenLogos.has(path);
    const sign = await call(`/storage/v1/object/sign/partner-marketing/${path}`, { token: h.token, method: 'POST', body: { expiresIn: 60 } });
    const signed = sign.json?.signedURL;
    if (mine) {
      const got = signed ? await fetch(`${URL_BASE}/storage/v1${signed}`) : null;
      ok(`${who} opens its marketing file ${path.slice(-12)}`, got?.status === 200, `sign ${sign.status}, get ${got?.status}`);
    } else {
      ok(`${who} cannot open another partner's marketing file ${path.slice(-12)}`, !signed, `sign ${sign.status}`);
    }
  }

  const mediaSet = await call('/rest/v1/rpc/set_class_media', {
    token: h.token, method: 'POST',
    body: { p_kind: 'class', p_class_id: '00000000-0000-0000-0000-000000000000', p_item_key: 'flyer', p_storage_path: 'probe/x.pdf', p_filename: null },
  });
  ok(`${who} cannot put a file on a class (42501)`, mediaSet.json?.code === '42501', `status ${mediaSet.status} ${mediaSet.json?.code ?? ''}`);

  // Cannot write a visit into another partner's log.
  for (const p of partnerIdsInPlay.filter((x) => !h.partners.has(x))) {
    const r = await call('/rest/v1/rpc/log_partner_portal_event', {
      token: h.token, method: 'POST', body: { p_partner_id: p, p_action: 'portal_viewed' },
    });
    ok(`${who} cannot log a visit to another partner (${p.slice(0, 8)})`, r.json !== true, `got ${r.text.slice(0, 40)}`);
  }
}

// ---------------------------------------------------------------- host-run write (STAGING)
// The one write: an admin adds a check for an instructor ALSO shared with
// another partner, and that other partner must still not see it. Without an
// instructor shared at both, the cross-partner check would test nothing, so
// that is a failure, not a skip. Staging fixture (2026-12-02): Riley Davis
// (14570000-...-0001), shared at Happy Valley, also holds a confirmed
// 'developing' program_assignments row on the QA Vancouver class
// (28fad0d3-...). If this CONTROL fails, check that row still exists.
console.log('\n== host-run check: add, look for it elsewhere, remove');
const made = [];
const rpc = (h, fn, body) => call(`/rest/v1/rpc/${fn}`, { token: h.token, method: 'POST', body });
try {
  let plan = null;
  for (const w of hosts) for (const P of w.partners) {
    if (plan || !hostAdminAt(w, P) || inactivePartners.has(P)) continue;
    const xs = sharedIds.get(`${w.email}|${P}`) ?? new Set();
    for (const o of hosts) for (const Q of o.partners) {
      if (plan || o.partners.has(P) || Q === P) continue;
      const x = [...xs].find((id) => sharedIds.get(`${o.email}|${Q}`)?.has(id));
      if (x) plan = { w, P, o, Q, x };
    }
  }
  ok('CONTROL: an instructor shared at two partners, with an admin at one', !!plan);
  if (plan) {
    const { w, P, o, Q, x } = plan;
    const org = w.grants.find((g) => g.partner_id === P).organization_id;
    const add = await rpc(w, 'add_host_check', { p_partner_id: P, p_instructor_id: x, p_check_type: 'background_check', p_completed_on: '2026-01-15', p_expires_on: null });
    const id = typeof add.json === 'string' ? add.json : null;
    if (id) made.push(id);
    ok(`CONTROL: ${w.email} adds a check at its own partner (${P.slice(0, 8)})`, !!id, `status ${add.status} ${add.text.slice(0, 80)}`);
    if (id) {
      const mine = rows(await rpc(w, 'partner_portal_clearances', { p_partner_id: P })).find((c) => c.id === id);
      ok('CONTROL: the partner that added it sees it as its own', mine?.clearance_body === 'host_run' && mine.partner_id === P && !!mine.host_name,
        JSON.stringify(mine ?? null).slice(0, 120));
      const there = await rpc(o, 'partner_portal_clearances', { p_partner_id: Q });
      ok(`CONTROL: ${o.email} reads checks at ${Q.slice(0, 8)}`, there.status === 200, `status ${there.status}`);
      ok(`${o.email} does not see it at ${Q.slice(0, 8)}, though the instructor is shared there too`, !rows(there).some((c) => c.id === id));
      const viaP = await rpc(o, 'partner_portal_clearances', { p_partner_id: P });
      ok(`${o.email} cannot read it through ${P.slice(0, 8)}`, gotNothing(viaP), `${rows(viaP).length} row(s)`);
      const oRemove = await rpc(o, 'remove_host_check', { p_id: id });
      ok(`${o.email} cannot remove it`, oRemove.json !== true, `got ${oRemove.text.slice(0, 40)}`);
      const oDel = await call(`/rest/v1/instructor_clearances?id=eq.${id}`, { token: o.token, method: 'DELETE' });
      ok(`${o.email} cannot delete it directly`, oDel.status >= 400 || rows(oDel).length === 0, `status ${oDel.status}`);
      const wEdit = await call(`/rest/v1/instructor_clearances?id=eq.${id}`, { token: w.token, method: 'PATCH', body: { expires_on: '2027-01-15' } });
      ok(`${w.email} cannot edit it directly (only through the form)`, wEdit.status >= 400 || rows(wEdit).length === 0, `status ${wEdit.status}`);
      const wProv = await rpc(w, 'remove_instructor_clearance', { p_id: id });
      ok(`${w.email} cannot remove it through the provider's function`, wProv.json !== true, `got ${wProv.text.slice(0, 40)}`);
      const ins = await call('/rest/v1/instructor_clearances', {
        token: w.token, method: 'POST',
        body: { organization_id: org, instructor_id: x, check_type: 'background_check', clearance_body: 'host_run', partner_id: Q, completed_on: '2026-01-15' },
      });
      for (const r of rows(ins)) if (r?.id) made.push(r.id);
      ok(`${w.email} cannot insert a check directly, even for another partner (42501)`, ins.json?.code === '42501', `status ${ins.status} ${ins.json?.code ?? ''}`);
      const rm = await rpc(w, 'remove_host_check', { p_id: id });
      ok(`CONTROL: ${w.email} removes its own check`, rm.json === true, `got ${rm.text.slice(0, 40)}`);
      const gone = rows(await rpc(w, 'partner_portal_clearances', { p_partner_id: P })).some((c) => c.id === id);
      ok('after removing, it is gone', !gone);
      const again = await rpc(w, 'remove_host_check', { p_id: id });
      ok('removing it twice answers false', again.json === false, `got ${again.text.slice(0, 40)}`);
    }
  }
} finally {
  if (made.length) {
    const d = await asService(`/rest/v1/instructor_clearances?id=in.(${made.join(',')})`, { method: 'DELETE' });
    console.log(`cleanup: ${rows(d).length} probe row(s) left to delete (status ${d.status})`);
    const left = await asService(`/rest/v1/instructor_clearances?select=id&id=in.(${made.join(',')})`);
    ok('cleanup: no probe row left behind', d.status < 400 && left.status === 200 && rows(left).length === 0,
      `delete ${d.status}, read-back ${left.status}, ${rows(left).length} left`);
  }
}

// ---------------------------------------------------------------- signed out
console.log('\n== signed out (anon key only)');
for (const [fn, body] of [
  ['partner_can_add_checks', { p_partner_id: partnerIdsInPlay[0] }],
  ['partner_portal_clearances', { p_partner_id: partnerIdsInPlay[0] }],
  ['add_host_check', { p_partner_id: partnerIdsInPlay[0], p_instructor_id: NIL, p_check_type: 'background_check', p_completed_on: '2026-01-15', p_expires_on: null }],
  ['remove_host_check', { p_id: NIL }],
]) {
  const r = await call(`/rest/v1/rpc/${fn}`, { method: 'POST', body });
  ok(`anon: ${fn} refused`, r.status >= 400, `status ${r.status} ${r.text.slice(0, 40)}`);
}
const anonMem = await call('/rest/v1/rpc/partner_portal_memberships', { method: 'POST', body: {} });
ok('anon: no memberships', gotNothing(anonMem), `status ${anonMem.status}`);
for (const p of partnerIdsInPlay) {
  const r = await call('/rest/v1/rpc/partner_portal_instructors', { method: 'POST', body: { p_partner_id: p } });
  ok(`anon: no instructors for ${p.slice(0, 8)}`, gotNothing(r), `status ${r.status}`);
}
for (const p of partnerIdsInPlay) {
  const r = await call('/rest/v1/rpc/partner_portal_classes', { method: 'POST', body: { p_partner_id: p } });
  ok(`anon: no classes for ${p.slice(0, 8)}`, gotNothing(r), `status ${r.status}`);
}
for (const p of partnerIdsInPlay) {
  const r = await call('/rest/v1/rpc/partner_portal_emails_sent', { method: 'POST', body: { p_partner_id: p } });
  ok(`anon: no emails sent for ${p.slice(0, 8)}`, gotNothing(r), `status ${r.status}`);
}
for (const p of partnerIdsInPlay) {
  const c = await call('/rest/v1/rpc/partner_requirements_control', { method: 'POST', body: { p_partner_id: p } });
  ok(`anon: no requirement controls for ${p.slice(0, 8)}`, gotNothing(c), `status ${c.status}`);
  const w = await call('/rest/v1/rpc/set_partner_requirement', { method: 'POST', body: { p_partner_id: p, p_requirement_key: 'business_license', p_required: true } });
  ok(`anon: cannot change requirements for ${p.slice(0, 8)}`, w.json !== true, `status ${w.status}`);
}
for (const t of ['partner_marketing_asks', 'partner_logos', 'class_media']) {
  const r = await call(`/rest/v1/${t}?select=*&limit=5`);
  ok(`anon: reads nothing from ${t}`, gotNothing(r), `status ${r.status}`);
}
const anonRoster = await call('/rest/v1/rpc/partner_portal_class_roster', { method: 'POST', body: { p_partner_id: partnerIdsInPlay[0], p_kind: 'class', p_class_id: '00000000-0000-0000-0000-000000000000' } });
ok('anon: no roster', gotNothing(anonRoster), `status ${anonRoster.status}`);
for (const p of partnerIdsInPlay) {
  const r = await call('/rest/v1/rpc/partner_portal_class_summary', { method: 'POST', body: { p_partner_id: p, p_kind: 'class', p_class_id: '00000000-0000-0000-0000-000000000000' } });
  ok(`anon: no summary for ${p.slice(0, 8)}`, r.status >= 400 || r.json == null, `status ${r.status}`);
}
const anonDocs = await call('/rest/v1/provider_documents_with_status?select=id');
ok('anon: no documents', gotNothing(anonDocs), `status ${anonDocs.status}`);

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
