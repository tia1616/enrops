// A school's district holds its agreements and insurance (20261203b). These pin
// the rules that live in SQL and in the page wiring, so a later edit can't
// quietly widen or drop them.
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.error(`FAIL  ${name} (got ${JSON.stringify(actual)})`); }
}
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const sql = read('../../supabase/migrations/20261203b_partner_umbrella.sql');

// Reuse, not a second link: the school's district comes from its sites.
eq('no per-school parent column', /parent_partner_id/.test(sql), false);
eq('derived from program_locations.district_id', sql.includes('on d.id = pl.district_id'), true);
eq('only public and charter schools get a district partner', sql.includes("c.partner_type in ('public_school', 'charter_school')"), true);
eq('only a real district, never a single school with its own calendar', sql.includes("d.district_type = 'district'"), true);
eq('archived sites do not count', sql.includes('coalesce(pl.archived, false) = false'), true);
eq('sites in two districts: no district partner', sql.includes('pl2.district_id is distinct from pl.district_id'), true);
eq('one partner record per district', sql.includes('partners_district_id_uniq'), true);
eq('guard: same provider, real district', sql.includes("v_district.district_type is distinct from 'district'"), true);
eq('anon cannot ask who a school belongs to', sql.includes('revoke all on function public.partner_umbrella(uuid) from public, anon;'), true);
eq('auto-link only exact, one-to-one name matches', sql.includes('having count(*) = 1'), true);
// Business items default off only for a school with a district partner; instructor
// items fall back to the district's choice, then the usual default.
eq('business default off with a district', sql.includes('case when me.umbrella is not null then false when me.is_district then d.district_required else d.required end'), true);
eq('instructor items: district choice, else the usual default (schools keep training etc.)', sql.includes('coalesce(r.required, case when ur.required then true end, case when me.is_district then d.district_required else d.required end)'), true);
eq("district wording reaches schools for checks on by default too", sql.includes('coalesce(ur.required, d.district_required) and ux.detail is not null and x.detail is null'), true);
eq('a district can add a check for its schools, never remove one', /coalesce\(r\.required, ur\.required/.test(sql), false);
// A district asks only for insurance and its own background/volunteer check.
const districtDefaults = [...sql.matchAll(/\('(\w+)', (true|false), \d, (true|false), (true|false)\)/g)].filter((m) => m[4] === 'true').map((m) => m[1]);
eq('district defaults: insurance + background check only', districtDefaults, ['insurance', 'background_check']);
eq('partners with no district keep the usual defaults', /else d\.required end\)/.test(sql), true);
// Linked by name, automatically; punctuation and case ignored.
eq('name key ignores case, spaces, punctuation', sql.includes("regexp_replace(lower(coalesce(p_name, '')), '[^a-z0-9]', '', 'g')"), true);
eq('a new or renamed district partner links itself', sql.includes('private.district_for_partner_name(new.organization_id, new.partner_name, new.id)'), true);
eq('a district added later links its partner', sql.includes('after insert or update of name, district_type on public.districts'), true);
eq('backfill uses the same name key', sql.includes('private.district_name_key(d.name) = private.district_name_key(p.partner_name)'), true);
const link = read('../pages/admin/PartnerDistrictLink.jsx');
eq('district picker only when no name matched', /if \(districtId\) \{\s*return \(/.test(link) && link.includes('Choose a district'), true);

// Page wiring.
const page = read('../pages/admin/PartnerRecord.jsx');
eq('invite card only for owners/admins', /\{canManage && \(\s*<PartnerInviteCard/.test(page), true);
eq('district pick only on a school district', page.includes('partner.partner_type === "school_district" && ('), true);
eq('logins list reloads after an invite', page.includes('key={`logins:${partnerId}:${loginsVersion}`}'), true);
const card = read('../pages/admin/PartnerInviteCard.jsx');
eq('invite card hides once anyone can log in', card.includes('state.grants.length > 0'), true);
eq('invite asks before emailing', card.includes('window.confirm('), true);
eq('invite reuses the one grant + send path', card.includes('grantPortalAccess(org.id, id, "host_admin", null)') && card.includes('sendPartnerSignInLink(org, email, note)'), true);
// Typing a new email (Jessica 2026-12-03): saved as a contact first, and the page says so.
eq('a typed email becomes a partner contact before the grant', card.indexOf('addPartnerContact(org.id, partner.id') > -1 && card.indexOf('addPartnerContact(org.id, partner.id') < card.indexOf('grantPortalAccess(org.id, id'), true);
eq('the page tells the provider it is added to Locations contacts', card.includes("will automatically be added to ${partner.partner_name}'s contacts in Locations"), true);
eq('a typed email already a contact is reused, never duplicated', card.includes('existingForTyped ?? '), true);
eq('no contacts yet: the email box shows straight away', card.includes('contacts.length === 0 ? NEW'), true);
const portalLib = read('./partnerPortal.js');
eq('new contact is lowercased and operational, like Locations', portalLib.includes('contact_email: email.trim().toLowerCase()') && portalLib.includes('contact_role: "operational", source: "manual"'), true);
const partnerSide = read('../pages/partner/PartnerProviderDetail.jsx');
eq("the school's own page says who handles it", partnerSide.includes('<UmbrellaNote umbrella={umbrella} requirements={requirements} />'), true);
eq('district schools list uses the same rule', sql.includes('private.partner_umbrella_id(c.id) = p_partner_id'), true);
eq('a recategorised district stops being one', sql.includes("and u.partner_type = 'school_district'"), true);
eq('a failed email after access hands over, never retries the grant', card.includes('Use Send sign-in link in People & emails'), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
