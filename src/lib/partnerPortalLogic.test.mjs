// Pins the partner portal access wording. Who may sign in is database policy,
// proven against staging.

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.error(`FAIL  ${name} (got ${JSON.stringify(actual)})`); }
}
function ok(name, cond) {
  if (cond) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.error(`FAIL  ${name}`); }
}

import { accessStatus, contactsWithoutAccess } from './partnerPortalLogic.js';

eq('signed in wins over link sent', accessStatus({ last_signed_in_at: '2026-10-29T17:00:00Z', last_link_sent_at: '2026-10-28T10:00:00Z' }).label, 'Signed in Oct 29, 2026');
eq('link sent, not yet signed in', accessStatus({ last_link_sent_at: '2026-10-28T10:00:00Z' }).label, 'Link sent Oct 28, 2026, not signed in yet');
eq('nothing sent', accessStatus({}).label, 'No sign-in link sent yet');
eq('null row', accessStatus(null).tone, 'neutral');

const contacts = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
eq('already-granted contacts are not offered again', contactsWithoutAccess(contacts, [{ contact_id: 'b' }]).map((c) => c.id), ['a', 'c']);

// --- instructor checklist ----------------------------------------------------
{
  const { instructorChecklist, CHECK_STATUS } = await import('./partnerPortalLogic.js');
  const { readFileSync } = await import('node:fs');

  const ORG = 'Acme Kids';
  const TODAY = '2026-10-20';

  const pending = instructorChecklist({ shared: false, background_check_status: 'in_review' }, ORG, TODAY);
  eq('no permission = one In review line with the reason', pending.map((l) => [l.badge.label, l.detail]), [['In review', "Waiting on this instructor's consent"]]);

  const full = instructorChecklist({
    shared: true,
    background_check_status: 'current',
    background_check_completed_on: '2026-10-10',
    background_check_expires_on: '2027-10-10',
    background_check_vendor: 'Yardstik',
    background_check_as_of: '2026-10-12',
    training_completed_on: '2026-08-25',
    training_as_of: '2026-10-20',
    code_of_conduct_on: '2026-08-20',
    mandatory_reporter_on: '2026-08-20',
    agreement_signed_on: '2026-08-20',
  }, ORG, TODAY);
  eq('check line', [full[0].badge.label, full[0].detail], ['Current', 'Completed Oct 10, 2026 · Renews Oct 10, 2027']);
  eq('check as of + source', full[0].meta, "as of Oct 12, 2026 · Source: entered by Acme Kids · from the provider's screening partner");
  // Arielle 2026-10-29: the vendor's name never reaches a partner, on any line.
  ok('no line names the screening company', full.every((l) => !/Yardstik/.test(`${l.detail} ${l.meta} ${l.title}`)));
  eq('training as of + source', full[1].meta, 'as of Oct 20, 2026 · Source: entered by Acme Kids');
  eq('signed item as of + source', full[2].meta, 'as of Aug 20, 2026 · Source: signed by the instructor in enrops');
  eq('five lines in order', full.map((l) => l.key), ['background_check', 'training', 'code_of_conduct', 'mandatory_reporter', 'contractor_agreement']);
  ok('every chip carries an as-of', full.every((l) => l.meta.startsWith('as of ')));

  const gaps = instructorChecklist({ shared: true, background_check_status: 'missing' }, ORG, TODAY);
  eq('missing check', [gaps[0].badge.label, gaps[0].detail, gaps[0].meta], ['Expired or Missing', '', 'as of Oct 20, 2026']);
  eq('missing training', gaps[1].badge.label, 'Expired or Missing');
  ok('missing chips still carry an as-of', gaps.every((l) => l.meta.startsWith('as of ')));

  const exp = instructorChecklist({ shared: true, background_check_status: 'expired', background_check_completed_on: '2025-01-02', background_check_expires_on: '2026-01-02' }, ORG, TODAY);
  eq('expired: one word, and the detail says Expired, not Renews', [exp[0].badge.label, exp[0].detail], ['Expired or Missing', 'Completed Jan 2, 2025 · Expired Jan 2, 2026']);

  const noDate = instructorChecklist({ shared: true, background_check_status: 'awaiting_date', background_check_vendor: 'Yardstik' }, ORG, TODAY);
  eq('cleared without a date: In review, says why, names no company', [noDate[0].badge.label, noDate[0].detail, noDate[0].meta], ['In review', 'Completed date not on file yet', 'Source: entered by Acme Kids']);
  const pendingCheck = instructorChecklist({ shared: true, background_check_status: 'in_review' }, ORG, TODAY);
  eq('a pending check is never told its date is missing', pendingCheck[0].detail, 'Check in progress');

  eq('unknown status never shows green', instructorChecklist({ shared: true, background_check_status: 'weird' }, ORG, TODAY)[0].badge.tone, 'review');

  // Spec v3: exactly these words, nothing else, can appear on a chip.
  const SIX = ['Current', 'Expiring in 30 days', 'Expired or Missing', 'In review', 'Host-run', 'Not required'];
  ok('only spec v3 chip words', Object.values(CHECK_STATUS).every((s) => SIX.includes(s.label)));

  // Every status the database function can return has words here.
  const sql = readFileSync(new URL('../../supabase/migrations/20261020a_partner_portal_oct30_finish.sql', import.meta.url), 'utf8');
  const fnBody = sql.slice(sql.indexOf('create function public.partner_portal_instructors'));
  const returned = [...fnBody.matchAll(/then '([a-z_]+)'/g)].map((m) => m[1]);
  ok('sql returns some statuses', returned.length >= 2);
  for (const s of returned) ok(`sql status ${s} has a label`, !!CHECK_STATUS[s]);

  // Copy rules (Arielle): never cleared / safe / enrops verifies or certifies.
  const words = JSON.stringify([CHECK_STATUS, full, gaps, pending, noDate]).toLowerCase();
  ok('no banned words', !/cleared|\bsafe\b|enrops verif|certif|verified/.test(words));
}

// --- partner home summary (spec v3 H1) ---------------------------------------
{
  const { providerSummary, worstBadge } = await import('./partnerPortalLogic.js');
  const P = 'p-hv';
  const current = (extra = {}) => ({
    shared: true, background_check_status: 'current', background_check_completed_on: '2026-10-10',
    background_check_expires_on: '2027-10-10', background_check_as_of: '2026-10-12', training_completed_on: '2026-08-25',
    training_as_of: '2026-10-20', code_of_conduct_on: '2026-08-20', mandatory_reporter_on: '2026-08-20', agreement_signed_on: '2026-08-20',
    sites: ['Happy Valley Library'], ...extra,
  });
  const docs = [
    { doc_type: 'insurance', partner_id: P, expiry_status: 'current', updated_at: '2026-10-12T00:00:00Z' },
    { doc_type: 'insurance', partner_id: null, expiry_status: 'expiring_soon', updated_at: '2026-10-01T00:00:00Z' },
    { doc_type: 'insurance', partner_id: 'p-vancouver', expiry_status: 'expired', updated_at: '2026-10-21T00:00:00Z' },
    { doc_type: 'agreement', partner_id: null, expiry_status: 'no_expiry', updated_at: '2026-10-12T00:00:00Z' },
  ];
  const { requiredKeys, REQUIREMENTS } = await import('./partnerPortalLogic.js');
  // Happy Valley's packet: the defaults, i.e. everything except a business license.
  const HV = requiredKeys(REQUIREMENTS.map((r) => ({ requirement_key: r.key, required: r.key !== 'business_license' })));
  const s = providerSummary({ docs, instructors: [current(), current({ shared: false })], partnerId: P, orgName: 'Acme', today: '2026-10-20', required: HV });
  const item = (sum, key) => sum.business.find((b) => b.key === key);
  eq('insurance takes the worst of THIS partner\'s certificates (not another partner\'s)', item(s, 'insurance').badge.label, 'Expiring in 30 days');
  eq('agreement on file', item(s, 'partner_agreement').badge.label, 'Current');
  // Jessica 2026-10-26: a requirement the partner does not have is not shown missing.
  eq('a license Happy Valley does not require is not a requirement at all', item(s, 'business_license'), undefined);
  eq('met 2 of 2', [s.met, s.total], [2, 2]);
  eq('instructors: 1 of 2 current (one has not consented)', [s.instructors.current, s.instructors.total], [1, 2]);
  eq('instructor chip is the worst line', s.instructors.badge.label, 'In review');
  eq('instructor columns are the required ones, in order', s.instructors.columns, ['background_check', 'training', 'code_of_conduct', 'mandatory_reporter', 'contractor_agreement']);

  // West Linn: the license IS required.
  const WL = requiredKeys(REQUIREMENTS.map((r) => ({ requirement_key: r.key, required: true })));
  const wl = providerSummary({ docs, instructors: [], partnerId: P, orgName: 'Acme', today: '2026-10-20', required: WL });
  eq('a required license with none on file reads Expired or Missing', item(wl, 'business_license').badge.label, 'Expired or Missing');
  eq('met 2 of 3', [wl.met, wl.total], [2, 3]);
  const lic = providerSummary({
    docs: [
      { doc_type: 'business_license', partner_id: null, expiry_status: 'expired', expires_on: '2026-08-07' },
      { doc_type: 'business_license', partner_id: null, expiry_status: 'current', expires_on: '2027-08-07' },
    ],
    instructors: [], partnerId: P, orgName: 'Acme', today: '2026-10-20', required: WL,
  });
  eq('one current license is enough', item(lic, 'business_license').badge.label, 'Current');

  // Not required but on file: listed quietly, never counted.
  const onFile = providerSummary({
    docs: [...docs, { doc_type: 'business_license', partner_id: null, expiry_status: 'expired' }, { doc_type: 'other', partner_id: P, expiry_status: 'no_expiry' }],
    instructors: [], partnerId: P, orgName: 'Acme', today: '2026-10-20', required: HV,
  });
  eq('unrequired license and other docs are "also on file"', onFile.alsoOnFile.map((d) => d.doc_type).sort(), ['business_license', 'other']);
  eq('an expired document nobody requires does not make the row red', onFile.overall.label, 'Expiring in 30 days');

  // A partner that does not require training: an instructor without it is current.
  const noTraining = requiredKeys(REQUIREMENTS.map((r) => ({ requirement_key: r.key, required: r.key !== 'training' })));
  const nt = providerSummary({ docs, instructors: [current({ training_completed_on: null })], partnerId: P, orgName: 'Acme', today: '2026-10-20', required: noTraining });
  eq('unrequired training does not stop an instructor being current', nt.instructors.current, 1);
  ok('and training is not a column', !nt.instructors.columns.includes('training'));

  // If the list could not be loaded, nothing is hidden.
  eq('unknown list = everything required', requiredKeys(null).size, REQUIREMENTS.length);
  eq('an EMPTY list = everything required (never "requires nothing")', requiredKeys([]).size, REQUIREMENTS.length);
  const unknown = providerSummary({ docs, instructors: [], partnerId: P, orgName: 'Acme', today: '2026-10-20' });
  eq('no list passed = everything counted', unknown.total, 3);

  eq('last change ignores another partner\'s document', s.lastChange, '2026-10-20');
  eq('sites collected', s.sites, ['Happy Valley Library']);

  const empty = providerSummary({ docs: [], instructors: [], partnerId: P, orgName: 'Acme', today: '2026-10-20', required: HV });
  eq('nothing on file: insurance missing, no instructor chip', [item(empty, 'insurance').badge.label, empty.instructors.badge], ['Expired or Missing', null]);
  ok('a missing item ranks a row first', empty.rank < s.rank || empty.rank === 0);
  eq('worst of none', worstBadge([]), null);
}

// --- record grid cells (2026-10-26) ------------------------------------------
{
  const { gridCellText, instructorCellDate, GRID_DATE, REQUIREMENTS, CHECK_STATUS } = await import('./partnerPortalLogic.js');
  const { EXPIRY_STATUS } = await import('./providerDocumentLogic.js');
  eq('current: check and the date', gridCellText(EXPIRY_STATUS.current, '2027-01-17'), '✓ Jan 17, 2027');
  eq('current, no date: on file', gridCellText(EXPIRY_STATUS.no_expiry, null), '✓ On file');
  eq('expiring: says so with the date', gridCellText(EXPIRY_STATUS.expiring_soon, '2026-11-03'), 'Expiring Nov 3, 2026');
  eq('missing: the exact chip word', gridCellText(CHECK_STATUS.missing, null), 'Expired or Missing');
  eq('in review: the exact chip word', gridCellText(CHECK_STATUS.in_review, null), 'In review');
  eq('instructor dates by column', ['background_check', 'training', 'contractor_agreement'].map((k) => instructorCellDate({ background_check_expires_on: 'A', training_completed_on: 'B', agreement_signed_on: 'C' }, k)), ['A', 'B', 'C']);
  ok('every instructor requirement has a header date word', REQUIREMENTS.filter((r) => r.kind === 'instructor').every((r) => GRID_DATE[r.key]));
}

// --- logins limited to some sites (20261030a) ---------------------------------
{
  const { siteScopeLabel, siteIdsToSave } = await import('./partnerPortalLogic.js');
  const sites = [{ id: 'b', name: 'Buckman Elementary' }, { id: 'w', name: 'Whitman Elementary School' }, { id: 'x', name: 'Old site', archived: true }];
  eq('null = every site', siteScopeLabel(null, sites), 'All sites');
  eq('a chosen site by name', siteScopeLabel(['w'], sites), 'Whitman Elementary School');
  eq('a site no longer listed keeps a neutral name', siteScopeLabel(['gone'], sites), 'A site no longer listed');
  eq('"every site" is saved as null', siteIdsToSave(true, ['b']), null);
  // A site manager given both of today's sites must not silently gain the next one.
  eq('ticking every box is still "only these"', siteIdsToSave(false, ['w', 'b']), ['b', 'w']);
  eq('duplicates collapse', siteIdsToSave(false, ['b', 'b']), ['b']);
  eq('nothing ticked = empty (not savable), never "every site"', siteIdsToSave(false, []), []);
}

// --- the provider's partner list (2026-10-27) ---------------------------------
{
  const { partnersInUse } = await import('./partnerPortalLogic.js');
  const partners = [
    { id: 'wl', partner_name: 'West Linn Parks and Rec' },
    { id: 'hv', partner_name: 'Happy Valley Parks and Rec' },
    { id: 'school', partner_name: 'Atfalati Elementary' },
    { id: 'old', partner_name: 'Closed Park', inactive: true },
    { id: 'login', partner_name: 'Beaverton Parks' },
  ];
  const docs = [
    { id: 1, partner_id: 'wl' }, { id: 2, partner_id: 'hv' }, { id: 3, partner_id: 'hv' },
    { id: 4, partner_id: null }, // shown to every partner: does not list them all
    { id: 5, partner_id: 'old' },
  ];
  const grants = [{ partner_id: 'login' }];
  eq('a partner is listed for its own document or a login, by name',
    partnersInUse(partners, docs, grants).map((p) => p.id), ['login', 'old', 'hv', 'wl']);
  ok('an every-partner document lists no one by itself', partnersInUse(partners, [{ id: 9, partner_id: null }], []).length === 0);
  ok('an archived partner with something on file stays listed', partnersInUse(partners, docs, []).some((p) => p.id === 'old'));
  eq('nothing loaded, nothing listed', partnersInUse(null, null, null), []);
}


// --- decisions (20261102b) ---
import { decisionRecordedLine, decisionProblem, localDateOf, DECISIONS } from './partnerPortalLogic.js';
{
  const d = { decided_at: '2026-11-02T20:00:00Z', decided_by_name: 'Kacy Cullen', decided_by_title: 'Recreation Coordinator', requirements_version: 1 };
  ok('recorded line, partner voice', decisionRecordedLine(d).endsWith('by Kacy Cullen, Recreation Coordinator, against your requirements version 1.'));
  ok('recorded line, provider voice', decisionRecordedLine(d, 'Happy Valley Parks and Rec').includes("against Happy Valley Parks and Rec's requirements version 1."));
  ok('no name: no dangling "by"', !decisionRecordedLine({ ...d, decided_by_name: null, decided_by_title: '' }).includes(' by '));
  eq('bad timestamp', localDateOf('nope'), null);
  eq('needs a decision', decisionProblem({ decision: '', title: 'x' }), 'Choose a decision.');
  eq('withdrawn is not offered', decisionProblem({ decision: 'withdrawn', title: 'x' }), 'Choose a decision.');
  eq('needs a title', decisionProblem({ decision: 'accepted', title: '  ' }), 'Add your title.');
  eq('not accepted needs a note', decisionProblem({ decision: 'not_accepted', title: 'x', note: ' ' }), 'Tell the provider what is missing.');
  eq('note over 500', decisionProblem({ decision: 'accepted', title: 'x', note: 'a'.repeat(501) }), 'Keep the note under 500 characters.');
  eq('accepted without note is fine', decisionProblem({ decision: 'accepted', title: 'x' }), null);
  ok('spec words for accepted', DECISIONS.accepted.choice === 'Accepted: this record meets our requirements (version {N}) as of today.');
}

// --- statuses from another source (20261103a) ---
{
  const { instructorChecklist, providerSummary, clearanceLabel, registrationLabel, withClearances } = await import('./partnerPortalLogic.js');
  const ode = { id: 'c1', instructor_id: 'i1', check_type: 'fingerprint_clearance', clearance_body: 'district_fingerprint', clearance_body_other: null, scope: null, completed_on: '2026-09-01', expires_on: '2029-09-01', entered_at: '2026-11-03T18:00:00Z', status: 'current' };
  const dcyf = { ...ode, id: 'c2', check_type: 'background_check', clearance_body: 'wa_dcyf', expires_on: '2027-09-01' };
  const company = { ...ode, id: 'c3', check_type: 'background_check', clearance_body: 'screening_company' };

  eq('agency named as the spec labels it', clearanceLabel(ode), 'District clearance (ODE fingerprint)');
  eq('a screening company is never named', clearanceLabel(company), "Background check from the provider's screening company");
  eq('another agency shows its typed name', clearanceLabel({ ...ode, clearance_body: 'other', clearance_body_other: ' Portland Public Schools ' }), 'Portland Public Schools');

  const base = { instructor_id: 'i1', first_name: 'Marquix', shared: true, background_check_status: 'missing', training_completed_on: '2026-08-01', code_of_conduct_on: '2026-08-01', mandatory_reporter_on: '2026-08-01', agreement_signed_on: '2026-08-01' };
  const noOutside = instructorChecklist(base, 'J2S', '2026-11-03');
  eq('no enrops check, nothing else: Expired or Missing', noOutside[0].badge.label, 'Expired or Missing');

  const withDcyf = instructorChecklist({ ...base, clearances: [dcyf, ode] }, 'J2S', '2026-11-03');
  eq('a current outside background check stands in', withDcyf[0].badge.label, 'Current');
  ok('the stand-in names its source', withDcyf[0].detail.startsWith('DCYF portable check'));
  eq('the stand-in carries its own date for the cell', withDcyf[0].date, '2027-09-01');
  ok('the other clearance is its own line, the stand-in is not repeated', withDcyf.filter((l) => l.key.startsWith('clearance:')).map((l) => l.key).join() === 'clearance:c1');
  ok('entered-by provenance on an outside line', withDcyf.find((l) => l.key === 'clearance:c1').meta.includes('entered by J2S'));

  const expiredOutside = instructorChecklist({ ...base, clearances: [{ ...dcyf, status: 'expired' }] }, 'J2S', '2026-11-03');
  eq('an expired outside check does not stand in', expiredOutside[0].badge.label, 'Expired or Missing');

  const fingerprintOnly = instructorChecklist({ ...base, clearances: [ode] }, 'J2S', '2026-11-03');
  eq('a fingerprint clearance alone does not fill the background-check column', fingerprintOnly[0].badge.label, 'Expired or Missing');

  const cleared = { ...base, background_check_status: 'current', background_check_expires_on: '2027-08-20', clearances: [dcyf] };
  eq('a current enrops check wins over an outside one', instructorChecklist(cleared, 'J2S', '2026-11-03')[0].detail.startsWith('DCYF'), false);

  const s = providerSummary({ docs: [], instructors: [{ ...base, clearances: [dcyf] }], partnerId: 'p', orgName: 'J2S', today: '2026-11-03', required: new Set(['background_check', 'training']) });
  eq('any screening source can reach an all-green instructor', `${s.instructors.current} of ${s.instructors.total}`, '1 of 1');

  eq('rows get their own clearances only', withClearances([{ instructor_id: 'i1' }, { instructor_id: 'i2' }], [ode]).map((r) => r.clearances.length).join(), '1,0');
  const pepper = { ...ode, id: 'c9', check_type: 'training', clearance_body: 'other', clearance_body_other: 'Impact NW', item_name: 'Pepper training', expires_on: null, status: 'no_expiry' };
  eq('training reads as the spec labels it', clearanceLabel(pepper), 'Pepper training from Impact NW');
  const withPepper = instructorChecklist({ ...base, clearances: [pepper] }, 'J2S', '2026-11-03');
  ok('a training is its own line, never a background-check stand-in', withPepper[0].badge.label === 'Expired or Missing' && withPepper.some((l) => l.key === 'clearance:c9' && l.badge.label === 'Current'));

  // A partner's own check (Host-run, 20261202r).
  const { isMet, HOST_RUN, gridCellText } = await import('./partnerPortalLogic.js');
  const host = { ...dcyf, id: 'h1', clearance_body: 'host_run', partner_id: 'p', host_name: 'Happy Valley Parks and Rec', status: 'current' };
  eq('host-run label names the partner', clearanceLabel(host), 'Background check run by Happy Valley Parks and Rec');
  eq('host-run fingerprinting label', clearanceLabel({ ...host, check_type: 'fingerprint_clearance' }), 'Fingerprint clearance run by Happy Valley Parks and Rec');
  const withHost = instructorChecklist({ ...base, clearances: [host] }, 'J2S', '2026-11-03');
  eq('an in-date host-run check stands in as Host-run', withHost[0].badge.label, 'Host-run');
  ok('host-run provenance names the partner, not the provider', withHost[0].meta.includes('entered by Happy Valley Parks and Rec') && !withHost[0].meta.includes('J2S'));
  eq('Host-run is the spec word exactly', HOST_RUN.label, 'Host-run');
  ok('Host-run meets the item', isMet(HOST_RUN));
  ok('In review does not meet the item', !isMet({ label: 'In review', tone: 'review' }));
  eq('grid cell reads Host-run', gridCellText(HOST_RUN, '2027-09-01'), 'Host-run');
  const expiredHost = instructorChecklist({ ...base, clearances: [{ ...host, status: 'expired' }] }, 'J2S', '2026-11-03');
  eq('an expired host-run check is Expired or Missing, never Host-run', expiredHost[0].badge.label, 'Expired or Missing');
  ok('an expired host-run check stays visible as its own line', expiredHost.some((l) => l.key === 'clearance:h1' && l.badge.label === 'Expired or Missing'));
  const hs = providerSummary({ docs: [], instructors: [{ ...base, clearances: [host] }], partnerId: 'p', orgName: 'J2S', today: '2026-11-03', required: new Set(['background_check', 'training']) });
  eq('a Host-run instructor counts as all met', `${hs.instructors.current} of ${hs.instructors.total}`, '1 of 1');
  eq('a standing-in host check carries what removes it', [withHost[0].hostPartnerId, withHost[0].id], ['p', 'h1']);
  eq('an Also: host check carries the partner that may remove it', instructorChecklist({ ...base, background_check_status: 'current', clearances: [host] }, 'J2S', '2026-11-03').find((l) => l.key === 'clearance:h1').hostPartnerId, 'p');
  eq('a provider-entered stand-in carries no partner', instructorChecklist({ ...base, clearances: [dcyf] }, 'J2S', '2026-11-03')[0].hostPartnerId, null);

  eq('registration label', registrationLabel({ registration_system: 'jackrabbit' }), 'Jackrabbit');
  eq('registration other uses the typed name', registrationLabel({ registration_system: 'other', registration_system_other: 'Sports Engine' }), 'Sports Engine');
  eq('registration unset', registrationLabel(null), null);
}

// --- adoption view (Jessica 2026-11-25) -------------------------------------
{
  const { loginAdoption, adoptionText } = await import('./partnerPortalLogic.js');
  const a = loginAdoption([
    { last_signed_in_at: '2026-11-20T17:00:00Z', last_link_sent_at: '2026-11-01T00:00:00Z' },
    { last_signed_in_at: '2026-11-12T17:00:00Z' },
    { last_link_sent_at: '2026-11-24T00:00:00Z' },
    {},
  ]);
  eq('adoption counts', a, { total: 4, signedIn: 2, waiting: 1, notInvited: 1, lastVisit: '2026-11-20T17:00:00Z' });
  const t = adoptionText(a);
  eq('adoption words', t.startsWith('2 of 4 signed in · last visit ') && t.endsWith('· 1 sent a link, not in yet · 1 invite not sent'), true);
  eq('no logins', adoptionText(loginAdoption([])), 'No logins yet');
}

// --- emails they get (Jessica 2026-11-25) -----------------------------------
{
  const { emailsTheyGet } = await import('./partnerPortalLogic.js');
  const rows = emailsTheyGet({
    contacts: [{ contact_name: 'Kacy Cullen', contact_email: 'k@x' }, { contact_name: 'No Email' }, { contact_name: 'Stephani Hern', contact_email: 's@x' }],
    siteEmails: ['library@x'],
    logins: [
      { role: 'host_admin', site_ids: null, last_signed_in_at: '2026-11-20', contact: { contact_name: 'Kacy Cullen' } },
      { role: 'host_admin', site_ids: ['a'], last_signed_in_at: '2026-11-20', contact: { contact_name: 'Site Person' } },
      { role: 'host_admin', site_ids: null, contact: { contact_name: 'Not Yet' } },
    ],
    rosterOn: true, sharesPaid: true,
  });
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  eq('rosters go to every contact with an email and the site email', by.roster.to, ['Kacy Cullen', 'Stephani Hern', 'library@x']);
  eq('summary only to signed-in people', by.wrapup.to, ['Kacy Cullen', 'Site Person']);
  eq('summary mentions money when shared', by.wrapup.when.includes('what families paid'), true);
  eq('digest to every signed-in Admin, whatever their sites', by.digest.to, ['Kacy Cullen', 'Site Person']);
  eq('sign-in links: everyone with a login', by.signin.to, ['Kacy Cullen', 'Site Person', 'Not Yet']);
  const off = emailsTheyGet({ rosterOn: false });
  eq('roster off says so', off[0].note, 'Off for your business (Automations).');
  eq('nobody signed in says so', off[1].note.startsWith('No one yet'), true);
  eq('no money words when not shared', off[1].when.includes('paid'), false);
}

// partnerReturnUrlFor (the partner menu 2026-12-01: sign in lands where the email pointed)
{
  const { partnerReturnUrlFor: r } = await import('./partnerPortalLogic.js');
  const O = 'https://enrops.com';
  ok('flyers page comes back', r('https://enrops.com/partner/flyers#flyers-p1', O) === 'https://enrops.com/partner/flyers');
  ok('anchor dropped (sign-in tokens use the # part)', !r('https://enrops.com/partner/classes#classes-p1', O).includes('#'));
  ok('query dropped', r('https://enrops.com/partner/flyers?x=1', O) === 'https://enrops.com/partner/flyers');
  ok('partner home itself', r('https://enrops.com/partner', O) === 'https://enrops.com/partner');
  ok('another site: home', r('https://evil.example/partner/flyers', O) === null);
  ok('not a partner page: home', r('https://enrops.com/admin', O) === null);
  ok('look-alike path: home', r('https://enrops.com/partnership', O) === null);
  ok('provider-branded way in: home', r('https://enrops.com/j2s/partner', O) === null);
  ok('nothing given: home', r(null, O) === null && r('', O) === null);
  ok('protocol-relative trick: home', r('//evil.example/partner', O) === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
