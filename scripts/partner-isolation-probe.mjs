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
// It writes ONE thing of its own: a document a partner admin uploads onto a
// provider's record (20261202s), which it then looks for from another partner,
// renews and removes. A service-role cleanup in `finally` deletes the row and
// its files even if the run dies halfway. Its audit rows (partner_document_*)
// stay, as they would for a real admin. Other side effects come from the
// product itself,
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

// A one-byte-of-PDF file into the documents bucket, as `token`.
const PDF = '%PDF-1.4\n%probe\n';
async function upload(token, path) {
  const res = await fetch(`${URL_BASE}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: { apikey: ANON, Authorization: `Bearer ${token}`, 'Content-Type': 'application/pdf', 'x-upsert': 'false' },
    body: PDF,
  });
  return res.status;
}
const canSign = async (token, path) => {
  const r = await call(`/storage/v1/object/sign/${BUCKET}/${path}`, { token, method: 'POST', body: { expiresIn: 60 } });
  return r.status === 200 && !!(r.json?.signedURL ?? r.json?.signedUrl);
};
const rpcAs = (token, fn, body) => call(`/rest/v1/rpc/${fn}`, { token, method: 'POST', body });
// An every-site admin of an active partner: the one who may upload (20261202s).
const docEditorAt = (h, p) => h.grants.some((g) => g.partner_id === p && g.role === 'host_admin' && !Array.isArray(g.site_ids));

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
  'uploaded_by_partner_id',
  // 20261202s: when the provider was emailed about a document THIS partner
  // added; NULL on every other document. Nothing about the provider or others.
  'provider_notified_at',
  // 20261203a: this partner asked the provider to sign a document IT added
  // (_by = its own login), and who at the provider signed it, when. NULL on
  // every other document.
  'signature_requested_at', 'signature_requested_by', 'signed_at', 'signed_by_name',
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
const partnersRes = await asService('/rest/v1/partners?select=id,inactive');
const inactivePartners = new Set(rows(partnersRes).filter((p) => p.inactive).map((p) => p.id));
ok('ground truth: partners loaded', partnersRes.status === 200 && rows(partnersRes).length > 0, `status ${partnersRes.status}`);
// Every file this run put in the bucket and every row it made: removed in `finally`.
const uploadedByProbe = [];
const docsByProbe = [];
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
  // 20261203a: signatures follow the document. Only those on documents it sees.
  {
    const visible = new Set(allDocs.filter((d) => h.orgs.has(d.organization_id) && (!d.partner_id || h.partners.has(d.partner_id))).map((d) => d.id));
    const sigs = await call(`/rest/v1/provider_document_signatures?select=document_id,partner_id`, { token: h.token });
    const strays = rows(sigs).filter((x) => !visible.has(x.document_id) || !h.partners.has(x.partner_id));
    ok(`${who} provider_document_signatures: only its own documents' signatures`, sigs.status === 200 && strays.length === 0, `status ${sigs.status}, ${strays.length} foreign`);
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

  // Partner uploads (20261202s). Refused adds use a made-up path: even a
  // broken gate then fails "upload the file first" and writes nothing, and the
  // test still fails because it wants 42501.
  for (const p of partnerIdsInPlay) {
    const org = allGrants.find((g) => g.partner_id === p)?.organization_id;
    if (docEditorAt(h, p) && !inactivePartners.has(p)) continue;
    const w = await rpcAs(h.token, 'partner_add_document', {
      p_partner_id: p, p_doc_type: 'agreement', p_title: 'Isolation probe', p_expires_on: null,
      p_storage_path: `${org}/probe-${crypto.randomUUID()}.pdf`, p_filename: null,
    });
    ok(`${who} cannot add a document as ${p.slice(0, 8)} (42501)`, w.json?.code === '42501', `status ${w.status} ${w.json?.code ?? ''}`);
  }
  // Upload into each provider's folder: only an every-site admin of one of its
  // active partners. A file that goes up is its own, and it removes it again.
  for (const org of new Set(allGrants.map((g) => g.organization_id))) {
    const mayWrite = allGrants.some((g) => g.organization_id === org && docEditorAt(h, g.partner_id) && !inactivePartners.has(g.partner_id));
    const path = `${org}/probe-${crypto.randomUUID()}.pdf`;
    const st = await upload(h.token, path);
    if (st === 200) uploadedByProbe.push(path);
    ok(`${who} ${mayWrite ? 'CONTROL: can' : 'cannot'} upload into provider ${org.slice(0, 8)}'s folder`, (st === 200) === mayWrite, `status ${st}`);
    // Listing the folder shows only files of rows it can see, or its own.
    const seen = new Set([
      ...rows(await call(`/rest/v1/provider_documents?select=storage_path`, { token: h.token })).map((x) => x.storage_path),
      ...rows(await call(`/rest/v1/provider_document_versions?select=storage_path`, { token: h.token })).map((x) => x.storage_path),
      ...(st === 200 ? [path] : []),
    ]);
    const list = await call(`/storage/v1/object/list/${BUCKET}`, { token: h.token, method: 'POST', body: { prefix: org, limit: 1000 } });
    const stray = rows(list).filter((o) => !seen.has(`${org}/${o.name}`));
    ok(`${who} lists no other file in provider ${org.slice(0, 8)}'s folder`, list.status === 200 && stray.length === 0, `status ${list.status}, ${stray.length} file(s)`);
    if (st === 200) {
      const del = await call(`/storage/v1/object/${BUCKET}`, { token: h.token, method: 'DELETE', body: { prefixes: [path] } });
      ok(`${who} can remove a file it uploaded`, rows(del).length === 1, `status ${del.status}`);
    }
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

// ---------------------------------------------------------------- partner upload (STAGING write)
// An every-site admin adds a document to its provider, another partner's login
// must not see, open, change or remove it; the admin renews and removes it.
console.log('\n== partner upload: add, look for it elsewhere, renew, remove');
try {
  let plan = null;
  for (const w of hosts) for (const P of w.partners) {
    if (plan || !docEditorAt(w, P) || inactivePartners.has(P)) continue;
    const o = hosts.find((x) => !x.partners.has(P));
    if (o) plan = { w, P, o, org: w.grants.find((g) => g.partner_id === P).organization_id };
  }
  ok('CONTROL: an every-site admin, and a login at another partner, to compare', !!plan);
  if (plan) {
    const { w, P, o, org } = plan;
    const path1 = `${org}/probe-${crypto.randomUUID()}.pdf`;
    const up = await upload(w.token, path1);
    if (up === 200) uploadedByProbe.push(path1);
    ok(`CONTROL: ${w.email} uploads a file into the provider's folder`, up === 200, `status ${up}`);
    ok(`${o.email} cannot open that file before it is a document`, !(await canSign(o.token, path1)));

    // Refusals first, while the file is unused.
    const wrongKind = await rpcAs(w.token, 'partner_add_document', { p_partner_id: P, p_doc_type: 'insurance', p_title: 'Probe', p_expires_on: '2027-01-01', p_storage_path: path1, p_filename: null });
    ok(`${w.email} cannot add an insurance certificate (22023)`, wrongKind.json?.code === '22023', `status ${wrongKind.status} ${wrongKind.json?.code ?? ''}`);
    const someoneElses = allDocs.find((d) => d.organization_id === org && d.storage_path)?.storage_path;
    if (someoneElses) {
      const steal = await rpcAs(w.token, 'partner_add_document', { p_partner_id: P, p_doc_type: 'other', p_title: 'Probe', p_expires_on: null, p_storage_path: someoneElses, p_filename: null });
      ok(`${w.email} cannot point a document at a file it did not upload (22023)`, steal.json?.code === '22023', `status ${steal.status} ${steal.json?.code ?? ''}`);
    }
    const direct = await call('/rest/v1/provider_documents', {
      token: w.token, method: 'POST',
      body: { organization_id: org, partner_id: P, uploaded_by_partner_id: P, doc_type: 'agreement', title: 'Probe', storage_path: path1 },
    });
    for (const r of rows(direct)) if (r?.id) docsByProbe.push(r.id);
    ok(`${w.email} cannot insert a document directly (42501)`, direct.json?.code === '42501', `status ${direct.status} ${direct.json?.code ?? ''}`);
    const forged = await asService('/rest/v1/provider_documents', {
      method: 'POST', body: { organization_id: org, partner_id: P, uploaded_by_partner_id: P, doc_type: 'agreement', title: 'Probe', storage_path: path1 },
    });
    for (const r of rows(forged)) if (r?.id) docsByProbe.push(r.id);
    ok('nobody but that partner\'s admin can mark a document as from the partner (even service role)', forged.json?.code === '42501', `status ${forged.status} ${forged.json?.code ?? ''}`);

    const add = await rpcAs(w.token, 'partner_add_document', { p_partner_id: P, p_doc_type: 'agreement', p_title: 'Isolation probe agreement', p_expires_on: null, p_storage_path: path1, p_filename: 'probe.pdf' });
    const id = typeof add.json === 'string' ? add.json : null;
    if (id) docsByProbe.push(id);
    ok(`CONTROL: ${w.email} adds the document`, !!id, `status ${add.status} ${add.text.slice(0, 80)}`);
    if (id) {
      const mine = rows(await call(`/rest/v1/provider_documents_with_status?select=*&id=eq.${id}`, { token: w.token }))[0];
      ok('CONTROL: the partner sees it, for itself only, as its upload', mine?.partner_id === P && mine.uploaded_by_partner_id === P && mine.doc_type === 'agreement',
        JSON.stringify(mine ?? null).slice(0, 160));
      ok('CONTROL: the partner can open it', await canSign(w.token, path1));
      const theirs = await call(`/rest/v1/provider_documents_with_status?select=id&id=eq.${id}`, { token: o.token });
      ok(`${o.email} does not see it`, gotNothing(theirs), `${rows(theirs).length} row(s)`);
      ok(`${o.email} cannot open its file`, !(await canSign(o.token, path1)));
      const oUpd = await rpcAs(o.token, 'partner_update_document', { p_id: id, p_title: 'Hijacked', p_expires_on: null, p_storage_path: null, p_filename: null });
      ok(`${o.email} cannot change it (42501)`, oUpd.json?.code === '42501', `status ${oUpd.status} ${oUpd.json?.code ?? ''}`);
      const oRm = await rpcAs(o.token, 'partner_remove_document', { p_id: id });
      ok(`${o.email} cannot remove it (42501)`, oRm.json?.code === '42501', `status ${oRm.status} ${oRm.json?.code ?? ''}`);
      const wPatch = await call(`/rest/v1/provider_documents?id=eq.${id}`, { token: w.token, method: 'PATCH', body: { title: 'Direct edit' } });
      ok(`${w.email} cannot edit it directly (only through the form)`, wPatch.status >= 400 || rows(wPatch).length === 0, `status ${wPatch.status}`);

      // Renew: a new file; the old one goes to Earlier versions.
      const path2 = `${org}/probe-${crypto.randomUUID()}.pdf`;
      const up2 = await upload(w.token, path2);
      if (up2 === 200) uploadedByProbe.push(path2);
      const upd = await rpcAs(w.token, 'partner_update_document', { p_id: id, p_title: 'Isolation probe agreement v2', p_expires_on: '2027-06-30', p_storage_path: path2, p_filename: 'probe2.pdf' });
      ok(`CONTROL: ${w.email} uploads a new version`, upd.json === true, `got ${upd.text.slice(0, 60)}`);
      const hist = rows(await call(`/rest/v1/provider_document_versions?select=storage_path&document_id=eq.${id}`, { token: w.token }));
      ok('the old file is kept under Earlier versions', hist.some((v) => v.storage_path === path1), `${hist.length} version(s)`);
      const oHist = await call(`/rest/v1/provider_document_versions?select=storage_path&document_id=eq.${id}`, { token: o.token });
      ok(`${o.email} sees none of its history`, gotNothing(oHist), `${rows(oHist).length} row(s)`);
      // A file already in a document's history is never reused (removing that
      // document would delete it from under this one).
      const reuse = await rpcAs(w.token, 'partner_update_document', { p_id: id, p_title: 'Probe', p_expires_on: null, p_storage_path: path1, p_filename: null });
      ok(`${w.email} cannot point it back at a file in its history (22023)`, reuse.json?.code === '22023', `status ${reuse.status} ${reuse.json?.code ?? ''}`);
      // The provider's activity list reads audit rows BY partner.
      const audit = rows(await asService(`/rest/v1/audit_events?select=action,partner_id&subject_id=eq.${id}`));
      ok('its audit rows name the partner (so the provider sees the activity)',
        audit.length >= 2 && audit.every((a) => a.partner_id === P), audit.map((a) => `${a.action}:${(a.partner_id ?? 'null').slice(0, 8)}`).join(', '));

      const rm = await rpcAs(w.token, 'partner_remove_document', { p_id: id });
      ok(`CONTROL: ${w.email} removes it, and gets both files back to delete`, Array.isArray(rm.json) && rm.json.includes(path1) && rm.json.includes(path2), `got ${rm.text.slice(0, 80)}`);
      const gone = await call(`/rest/v1/provider_documents?select=id&id=eq.${id}`, { token: w.token });
      ok('after removing, it is gone', gotNothing(gone));
    }
  }
} finally {
  if (docsByProbe.length) {
    await asService(`/rest/v1/provider_documents?id=in.(${docsByProbe.join(',')})`, { method: 'DELETE' });
    const left = await asService(`/rest/v1/provider_documents?select=id&id=in.(${docsByProbe.join(',')})`);
    ok('cleanup: no probe document left behind', left.status === 200 && rows(left).length === 0, `${rows(left).length} left`);
  }
  if (uploadedByProbe.length) {
    await asService(`/storage/v1/object/${BUCKET}`, { method: 'DELETE', body: { prefixes: uploadedByProbe } });
    const still = [];
    for (const p of uploadedByProbe) if (await canSign(SERVICE, p)) still.push(p);
    ok('cleanup: no probe file left behind', still.length === 0, still.join(', '));
  }
}

// ---------------------------------------------------------------- signed out
console.log('\n== signed out (anon key only)');
for (const [fn, body] of [
  ['partner_add_document', { p_partner_id: partnerIdsInPlay[0], p_doc_type: 'agreement', p_title: 'x', p_expires_on: null, p_storage_path: 'x/y.pdf', p_filename: null }],
  ['partner_update_document', { p_id: '00000000-0000-0000-0000-000000000000', p_title: 'x', p_expires_on: null, p_storage_path: null, p_filename: null }],
  ['partner_remove_document', { p_id: '00000000-0000-0000-0000-000000000000' }],
]) {
  const r = await call(`/rest/v1/rpc/${fn}`, { method: 'POST', body });
  ok(`anon: ${fn} refused`, r.status >= 400, `status ${r.status} ${r.text.slice(0, 40)}`);
}
{
  const org = allGrants[0]?.organization_id;
  const st = await upload(ANON, `${org}/probe-${crypto.randomUUID()}.pdf`);
  ok('anon: cannot upload a document file', st >= 400, `status ${st}`);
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
