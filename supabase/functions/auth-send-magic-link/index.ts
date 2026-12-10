// supabase/functions/auth-send-magic-link/index.ts
// Generates a magic link via auth.admin.generateLink() and sends it
// through Resend directly — same proven path as stripe-webhook.
// Bypasses Supabase SMTP entirely.
//
// INPUT:  { email, redirect_to, context? }
//   context: "parent" (J2S branded) | "admin" (Enrops admin) | "instructor" (J2S instructor)
//          | "onboarding" (J2S contractor mid-wizard — different subject/body so they don't
//            see "view your schedule" before they have one)
//          | "signup" (Enrops operator self-serve signup — CREATES the auth user for a
//            brand-new email so the link actually signs them in, then routes them to name
//            their business. Login contexts intentionally no-op on unknown emails to avoid
//            enumeration; a signup surface inherently creates an account, so there's no leak.)
//          | "partner" (someone at a partner - a parks department, a school - who has been
//            given partner portal access by the provider in org_id. Like instructor, the
//            auth user is created on first sign-in, but ONLY when the email belongs to a
//            partner contact holding a partner_portal_access grant from that provider;
//            any other email is a silent no-op. The portal links the grant to the account
//            on load via partner_portal_memberships().)
// OUTPUT: { sent: true } or { error: "..." }. A partner request made by an
//         owner/admin of org_id also gets partner_link: 'sent' | 'no_access' |
//         'suppressed_on_staging'; nobody else does (no enumeration).

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { logPlatformEvent, FEATURE, ACTION } from '../_shared/logPlatformEvent.ts';
import { loadOrgBrand, formatFromAddress } from '../_shared/orgBrand.ts';
import { isEmailAllowed } from '../_shared/emailGuard.ts';
import { partnerPortalWhat, partnerNoteBlock, cleanPartnerNote } from './partnerEmail.ts';
import { scannerSafeLink } from '../_shared/scannerSafeLink.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
// No FROM_EMAIL constant on purpose. Every template now resolves its sender
// through loadOrgBrand/formatFromAddress, so the FROM always belongs to the
// org the email is actually about. The previous
// `RESEND_FROM_EMAIL || 'Journey to STEAM <hello@updates.journeytosteam.com>'`
// meant an env miss sent EVERY tenant's sign-in mail as the first tenant.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Look a user up by email across ALL pages. auth.admin.listUsers() returns only
// the first page (50, newest-first), so the earliest-registered accounts would
// look non-existent once the user base grows past one page — which made old
// instructors hit a bogus "already registered" error and old parents get a
// silent no-op with no email. Paging to the end fixes both.
async function findUserByEmail(supabase: any, email: string) {
  const target = email.toLowerCase();
  const perPage = 1000;
  for (let page = 1; ; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) throw new Error(`listUsers failed: ${error.message}`);
    const users = data?.users ?? [];
    const match = users.find((u: any) => u.email?.toLowerCase() === target);
    if (match) return match;
    if (users.length < perPage) return null; // reached the last page
  }
}

// The partner portal grant this email holds from THIS provider, or null. The
// person's email lives on their partner contact (partner_contacts), never on the
// grant, so the match is contact email -> grant. An archived partner grants
// nothing, matching private.current_partner_access() in the database.
//
// Reads the provider's grants (a handful of rows) and compares the normalized
// email in code, the same lower(btrim()) the database's claim uses. Filtering in
// SQL with ilike missed a contact stored with surrounding spaces.
//
// orgId null = the neutral partner home (/partner), where a partner signs in
// without naming a provider: any provider's grant counts. `provider_count` then
// says whether the email can speak as that one provider or must speak for
// several (the partner home lists every provider sharing with them).
async function findPartnerGrant(supabase: any, email: string, orgId: string | null) {
  let query = supabase
    .from('partner_portal_access')
    .select('contact_id, organization_id, last_signed_in_at, contact:partner_contacts(contact_name, contact_email), partner:partners(partner_name, inactive)');
  if (orgId) query = query.eq('organization_id', orgId);
  const { data: grants, error } = await query;
  if (error) throw new Error(`partner access lookup failed: ${error.message}`);
  const mine = (grants ?? []).filter(
    (g: any) => normalizeEmail(g.contact?.contact_email) === email && g.partner && !g.partner.inactive,
  );
  const grant = mine[0];
  if (!grant) return null;
  return {
    contact_id: grant.contact_id as string,
    organization_id: grant.organization_id as string,
    provider_count: new Set(mine.map((g: any) => g.organization_id)).size,
    first_name: String(grant.contact?.contact_name ?? '').trim().split(/\s+/)[0] || null,
    partner_name: (grant.partner?.partner_name as string) ?? null,
    // Has this person ever signed in at this provider? An "invited you" subject
    // is only true for someone who hasn't.
    ever_signed_in: mine.some((g: any) => !!g.last_signed_in_at),
  };
}

// Does this business already have a child for the family with this email? That
// is what "recognized" means at checkout: someone a code would actually help,
// because there are children to fill in. A parent record with no children here
// (another business's family, or one who only joined a mailing list) is not.
// Any failure answers false: the family gets ordinary checkout, never an error.
//
// The OTHER PARENT of a child counts too (20261210a): an invited email, accepted
// or not, has children here to fill in.
async function otherParentInvited(supabase: any, email: string, orgId?: string): Promise<boolean> {
  let q = supabase.from('student_parents').select('id')
    .eq('invited_email', email).not('sent_at', 'is', null).is('removed_at', null);
  if (orgId) q = q.eq('organization_id', orgId);
  const { data, error } = await q.limit(1).maybeSingle();
  if (error) console.warn('other parent lookup failed', error.message);
  return !!data;
}

const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function checkoutFamilyRecognized(supabase: any, email: string, orgId: unknown): Promise<boolean> {
  if (typeof orgId !== 'string' || !ORG_UUID_RE.test(orgId)) return false;
  if (await otherParentInvited(supabase, email, orgId)) return true;
  // Same escaped case-insensitive match the family-on-file branch uses.
  const { data: parentRows, error: pErr } = await supabase
    .from('parents')
    .select('id')
    .ilike('email', email.replace(/[\\%_]/g, (c: string) => `\\${c}`))
    .limit(5);
  if (pErr) {
    console.warn('checkout recognition: parent lookup failed', pErr.message);
    return false;
  }
  const ids = (parentRows || []).map((r: { id: string }) => r.id);
  if (!ids.length) return false;
  const { data: kid, error: kErr } = await supabase
    .from('students')
    .select('id')
    .in('parent_id', ids)
    .eq('organization_id', orgId)
    .limit(1)
    .maybeSingle();
  if (kErr) {
    console.warn('checkout recognition: child lookup failed', kErr.message);
    return false;
  }
  return !!kid;
}

function normalizeEmail(v: unknown): string {
  return String(v ?? '').trim().toLowerCase();
}

// Is the CALLER an owner/admin of this provider? Only then does a partner
// request stamp "link sent" and get told what actually happened: the admin
// screen needs the truth, a stranger on the public sign-in form must get the
// same neutral answer whether or not the address has access.
async function callerAdministers(supabase: any, req: Request, orgId: string): Promise<boolean> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token) return false;
  const { data, error } = await supabase.auth.getUser(token);
  const uid = data?.user?.id;
  if (error || !uid) return false; // the anon key is not a user
  const { data: row } = await supabase
    .from('org_members')
    .select('id')
    .eq('organization_id', orgId)
    .eq('auth_user_id', uid)
    .in('role', ['owner', 'admin'])
    .not('accepted_at', 'is', null)
    .limit(1)
    .maybeSingle();
  return !!row;
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const { email: rawEmail, redirect_to, context, org_id, note: rawNote } = await req.json();
    // Normalized once, for every context. Sign-in accounts are case-insensitive,
    // and an un-trimmed address made the user lookup miss and createUser fail
    // loudly - a 400 that told an anonymous caller "this address holds access"
    // where the silent no-op was meant to tell them nothing.
    const email = normalizeEmail(rawEmail);
    if (!email) throw new Error('email is required');

    const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    let isInstructor = context === 'instructor';
    let isOnboarding = context === 'onboarding';
    const isSignup = context === 'signup';
    const isPartner = context === 'partner';
    const isCheckout = context === 'checkout';

    // PARTNER CONTEXT DECIDES EVERYTHING HERE, before any account is looked up
    // or created. It sends ONLY the partner email, ONLY to a partner contact
    // holding a grant from org_id; anything else is a silent no-op, even for an
    // address that already has an account (otherwise it would fall through to
    // the parent/instructor/admin email). On staging the allowlist is applied
    // here too, so no auth user is created for a real partner's copied address.
    let partnerGrant: Awaited<ReturnType<typeof findPartnerGrant>> = null;
    let adminCaller = false;
    if (isPartner) {
      adminCaller = org_id ? await callerAdministers(supabase, req, org_id) : false;
      // `partner_link` is returned ONLY to the provider's own admins.
      const quiet = (outcome: string) => json(adminCaller ? { sent: true, partner_link: outcome } : { sent: true });
      partnerGrant = await findPartnerGrant(supabase, email, org_id ?? null);
      if (!partnerGrant) return quiet('no_access');
      if (!isEmailAllowed(email)) {
        console.log('partner magic link suppressed by staging email allowlist');
        return quiet('suppressed_on_staging');
      }
    }
    // CHECKOUT ASKS "HAVE YOU REGISTERED HERE BEFORE?" (Jessica, 2026-12-04).
    // A code goes ONLY to a family this business already has children for, and
    // the answer says so: { recognized: true } and a code is on its way, or
    // { recognized: false } and the page carries on with ordinary checkout, no
    // code, exactly as before. A new family is never made to wait for an email.
    //
    // THE TRADE, stated once: that answer tells whoever typed the address that it
    // belongs to a family here. Shop Pay makes the same trade (it recognizes an
    // email and offers a code); requiring a code from EVERY family instead (the
    // 2026-12-01 version) hid it, and Jessica turned that down as friction for
    // every new family. It reveals no child, no name, nothing else: the children
    // appear only after the code.
    //
    // Fails toward NOT recognized - a failed read means ordinary checkout, which
    // is what every family had before this existed. Staging's email allowlist
    // counts as not recognized, so no code is sent to a real family's copied
    // address.
    if (isCheckout) {
      const recognized = isEmailAllowed(email) && await checkoutFamilyRecognized(supabase, email, org_id);
      if (!recognized) return json({ sent: false, recognized: false });
    }

    // Onboarding emails are sent to contractors who have an instructors row but may not
    // yet have an auth.users row (admin invited them but they haven't signed in). Same
    // auto-create-on-first-sign-in behavior as instructor context.
    const needsInstructorLookup = isInstructor || isOnboarding;

    // Verify the user exists in auth.users (paged lookup — see findUserByEmail).
    let user = await findUserByEmail(supabase, email);
    // Onboarding funnel: was this signup attempt a brand-new account (a genuine
    // top-of-funnel entry) or someone re-requesting a link? Logged below.
    let createdNewAccount = false;
    if (!user) {
      if (needsInstructorLookup) {
        // For first-time instructor sign-in: if their email matches an active
        // instructor record, auto-create the auth user so they can sign in.
        const { data: instructorRow } = await supabase
          .from('instructors')
          .select('id')
          .ilike('email', email)
          .eq('is_active', true)
          .maybeSingle();
        if (instructorRow) {
          const { data: created, error: createErr } = await supabase.auth.admin.createUser({
            email,
            email_confirm: true,
          });
          if (createErr || !created?.user) {
            throw new Error(`Couldn't create auth user: ${createErr?.message ?? 'unknown error'}`);
          }
          user = created.user;
          console.log(`Auto-created auth user for instructor ${email} (context=${context})`);
        } else {
          // Email isn't a known instructor — silent no-op.
          return json({ sent: true });
        }
      } else if (isPartner) {
        // partnerGrant is guaranteed here: the partner block above returned for
        // every address without one.
        const { data: created, error: createErr } = await supabase.auth.admin.createUser({
          email,
          email_confirm: true,
        });
        if (createErr || !created?.user) {
          throw new Error(`Couldn't create auth user: ${createErr?.message ?? 'unknown error'}`);
        }
        user = created.user;
        console.log(`Auto-created auth user for partner contact (context=partner, org=${org_id})`);
      } else if (isSignup) {
        // Operator self-serve signup: create the account for a brand-new email
        // so the magic link actually signs them in. (No enumeration concern — a
        // signup surface creates an account by design.)
        const { data: created, error: createErr } = await supabase.auth.admin.createUser({
          email,
          email_confirm: true,
        });
        if (createErr || !created?.user) {
          throw new Error(`Couldn't create auth user: ${createErr?.message ?? 'unknown error'}`);
        }
        user = created.user;
        createdNewAccount = true;
        console.log(`Auto-created auth user for operator signup ${email}`);
      } else if (isCheckout) {
        // A RECOGNIZED FAMILY WITH NO LOGIN YET (only recognized families reach
        // here - see the checkout block above). Same auto-create as the
        // family-on-file branch below: only the inbox owner can use the code that
        // is sent, and on_auth_user_created_link_parent links the family's record
        // to the new login at creation. (The staging allowlist was applied above.)
        const { data: created, error: createErr } = await supabase.auth.admin.createUser({
          email,
          email_confirm: true,
        });
        if (created?.user) {
          user = created.user;
          console.log(`Auto-created auth user at checkout (org=${org_id ?? 'none'})`);
        } else {
          // A double-tap on "Send code" - the first request made the account.
          user = await findUserByEmail(supabase, email);
          if (!user) {
            throw new Error(`Couldn't create auth user: ${createErr?.message ?? 'unknown error'}`);
          }
        }
      } else {
        // A FAMILY ON FILE WITH NO LOGIN YET. Same auto-create-on-first-sign-in
        // the instructor branch has, for the same reason: the address is on a
        // record the business made, and the magic link itself is the proof of
        // control - only the owner of the inbox can use what is sent. (The new
        // account is linked to the family at creation by
        // on_auth_user_created_link_parent, i.e. before the link is clicked;
        // only that inbox's owner can ever use it.)
        //
        // Reachable mainly after an operator CORRECTS a family's email (roster
        // or Contacts): 20261123b unlinks the old login, and the corrected
        // address usually has no account. Without this, the parent sign-in page
        // stayed silent for that address and the family was locked out.
        // on_auth_user_created_link_parent links the new account to the row.
        //
        // The response is the same `{ sent: true }` either way, so this reveals
        // nothing about which addresses are families.
        let familyOnFile = false;
        if ((context === undefined || context === null || context === 'parent') && isEmailAllowed(email)) {
          const { data: parentRow } = await supabase
            .from('parents')
            .select('id')
            .ilike('email', email.replace(/[\\%_]/g, (c: string) => `\\${c}`))
            .is('auth_id', null)
            .limit(1)
            .maybeSingle();
          // An invited other parent has no record yet: claim_parent_record makes
          // it when they sign in.
          familyOnFile = !!parentRow || await otherParentInvited(supabase, email);
        }
        if (!familyOnFile) {
          // Don't reveal whether email exists — always say "check your inbox"
          console.log(`No auth user found for ${email}, returning success silently`);
          return json({ sent: true });
        }
        const { data: created, error: createErr } = await supabase.auth.admin.createUser({
          email,
          email_confirm: true,
        });
        if (created?.user) {
          user = created.user;
          console.log(`Auto-created auth user for a family on file (context=${context ?? 'parent'})`);
        } else {
          // Lost a race (a double-click, or a second tab) - the account now
          // exists. Use it rather than turning "check your inbox" into an error.
          user = await findUserByEmail(supabase, email);
          if (!user) {
            throw new Error(`Couldn't create auth user: ${createErr?.message ?? 'unknown error'}`);
          }
        }
      }
    }

    // A LOGIN NOBODY HAS EVER CONFIRMED IS NOT THE FAMILY'S YET. Public sign-up is
    // on (Google and operator signup rely on it) and email confirmation is
    // required, so anyone can create an UNCONFIRMED login for someone else's
    // address with a password of their choosing - and on_auth_user_created_link_parent
    // links the family's record to it at creation. The code we send below
    // confirms that login when the real owner types it, and from then on the
    // stranger's password would open the family's account: their children,
    // their pickup lists.
    //
    // So before sending anything to an unconfirmed login, wipe any password on
    // it. The only way in is then the code, which only the inbox owner has.
    // Every context, not just checkout: the family sign-in page has always
    // confirmed logins the same way. A login someone legitimately made with a
    // password (staff, AdminLogin) is confirmed already and never reaches this.
    if (!user.email_confirmed_at) {
      const { data: hardened, error: hardenErr } = await supabase.auth.admin.updateUserById(user.id, {
        // 68 characters: under GoTrue's 72 maximum, with upper, lower, digit and
        // symbol so no password-strength setting can refuse it.
        password: `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', '') + 'Aa1!',
      });
      if (hardenErr) {
        console.error('could not clear the password on an unconfirmed login', hardenErr.message);
        throw new Error('Could not send a sign-in code');
      }
      user = hardened?.user ?? user;
    }

    // ONE CODE EMAIL PER ADDRESS PER 30 SECONDS. This endpoint is public, and the
    // checkout context emails any address we recognize, so without this a script
    // could flood a real family's inbox in a business's name. Within the 30
    // seconds no new code is made, so the one already sent stays valid and a
    // family who taps "Send a new code" twice is not stuck. Same
    // { sent: true } either way. (Best effort: the stamp is read, then written
    // after the send, so requests fired at the same instant can each send.)
    //
    // The stamp is OUR OWN, in app_metadata (server-only - a family cannot edit
    // it). GoTrue's recovery_sent_at was the first choice and does not work: an
    // admin generateLink does not set it, which a live test on staging showed
    // (two requests a second apart both sent).
    const lastCodeSentAt = Date.parse(String(user.app_metadata?.checkout_code_sent_at ?? ''));
    if (isCheckout && Number.isFinite(lastCodeSentAt) && Date.now() - lastCodeSentAt < 30_000) {
      console.log('checkout code throttled (sent within the last 30s)');
      return json({ sent: true, recognized: true });
    }

    // Generate the magic link server-side
    const redirectTo = redirect_to || `${SUPABASE_URL}`;
    let signInUrl = redirectTo;
    // The numeric code GoTrue mints alongside every magic link. Only the
    // checkout email uses it: a link would open a NEW tab, and the cart lives
    // in this tab's sessionStorage, so a family who tapped it would land
    // signed in with an empty cart. The code is typed back into the page they
    // are already on (supabase.auth.verifyOtp, type 'email').
    let emailOtp = '';

    try {
      const { data: linkData, error: linkErr } = await supabase.auth.admin.generateLink({
        type: 'magiclink',
        email,
        options: { redirectTo },
      });
      if (linkData?.properties?.action_link) {
        // Through our own "Sign in" page, so an email scanner (Microsoft 365
        // at school districts) can't use the one-time link up first
        // (_shared/scannerSafeLink.ts). Falls back to the plain link.
        // A person with no account yet gets a 'signup' token, not 'magiclink'
        // (proven on staging 2026-12-03): the page must verify it as what it is.
        signInUrl = scannerSafeLink(linkData.properties.action_link, linkData.properties.hashed_token, linkData.properties.verification_type || 'magiclink')
          ?? linkData.properties.action_link;
        emailOtp = String(linkData.properties.email_otp ?? '');
        console.log(`Magic link generated for ${email}`);
      } else {
        console.warn('generateLink returned no action_link:', linkErr?.message);
        throw new Error(linkErr?.message || 'Failed to generate link');
      }
    } catch (err) {
      console.error('generateLink failed:', (err as Error).message);
      throw new Error('Could not generate sign-in link');
    }

    // Choose the wording from the recipient's ACTUAL role, not just the login
    // page's context hint — so an instructor who signs in via the parent login
    // (or vice-versa) still gets the right copy. Context only governs the
    // auto-create behavior (above) and keeps admin wording for an admin who
    // signed in through the admin page.
    //
    // Instructor is matched by EMAIL (not auth_user_id): a first-time
    // contractor's auth user may have just been created and their instructors
    // row isn't linked to it yet (linking happens later in the portal).
    const [{ data: instructorRow }, { data: adminRow }, { data: parentRow }] = await Promise.all([
      supabase.from('instructors').select('id, first_name, organization_id').ilike('email', email).eq('is_active', true).limit(1).maybeSingle(),
      supabase.from('org_members').select('id').eq('auth_user_id', user.id).not('accepted_at', 'is', null).limit(1).maybeSingle(),
      supabase.from('parents').select('first_name').eq('auth_id', user.id).limit(1).maybeSingle(),
    ]);

    // Contractor still mid-onboarding keeps the gentler onboarding copy so we
    // never say "view your schedule" before they have one.
    let template: 'admin' | 'onboarding' | 'instructor' | 'parent' | 'signup' | 'partner' | 'checkout';
    if (isCheckout) {
      // Whatever else this person is (instructor, admin), at checkout they are
      // a family mid-registration and need the CODE, not a dashboard link.
      // The length is a per-project auth setting (staging issues 8 digits), so
      // accept any all-digit code GoTrue hands back rather than assuming 6.
      if (!/^\d{6,10}$/.test(emailOtp)) {
        // Fail loudly rather than send an email with no usable code in it.
        throw new Error('Could not create a sign-in code');
      }
      template = 'checkout';
    } else if (isSignup) {
      template = 'signup';
    } else if (isOnboarding) {
      template = 'onboarding';
    } else if (isPartner && partnerGrant) {
      // Asked for from the partner portal and the person holds a grant: they
      // get the partner email even if they are also a parent somewhere.
      template = 'partner';
    } else if (context === 'admin' && adminRow) {
      template = 'admin';
    } else if (instructorRow) {
      const { data: onboardingRow } = await supabase
        .from('contractor_onboarding_status')
        .select('overall_status')
        .eq('instructor_id', instructorRow.id)
        .maybeSingle();
      template = onboardingRow && onboardingRow.overall_status !== 'complete' ? 'onboarding' : 'instructor';
    } else if (adminRow) {
      template = 'admin';
    } else {
      template = 'parent';
    }
    console.log(`magic-link template=${template} (context=${context}) for ${email}`);

    // Prefer the name on the matching role row over auth metadata.
    let firstName = user.user_metadata?.full_name
      ? user.user_metadata.full_name.split(' ')[0]
      : 'there';
    if (template === 'partner' && partnerGrant?.first_name) firstName = partnerGrant.first_name;
    else if (instructorRow?.first_name) firstName = instructorRow.first_name;
    else if (parentRow?.first_name) firstName = parentRow.first_name;

    // Tenant-branded sign-in emails. Parents, instructors and mid-onboarding
    // contractors all belong to a specific operator, so the email has to speak
    // as THAT operator. Instructor and onboarding used to hardcode "Journey to
    // STEAM" in the header, subject and FROM, which meant every tenant's
    // contractors got a sign-in email branded as the first tenant.
    //
    // Org precedence: the caller-passed org_id wins, because the login page
    // knows which tenant's portal the person is actually on — that is also the
    // correct disambiguator if one email ever exists as an instructor at two
    // operators (none do today in staging or prod, but nothing prevents it).
    // Then the instructor's own organization_id. Failing both, loadOrgBrand
    // returns the ENROPS brand — never J2S.
    //
    // Unchanged for parents: that branch is only reached when instructorRow is
    // null, so the resolved org is still exactly `org_id ?? null`.
    // Partner: the grant's own provider, which is org_id (findPartnerGrant is
    // scoped to it), so the email always speaks as the provider whose records
    // the partner is about to see.
    // From the neutral partner home (no org_id): speak as the grant's provider
    // when there is exactly one, and as enrops when several providers share
    // with this person.
    const partnerBrandOrg = template === 'partner' && !org_id
      ? (partnerGrant?.provider_count === 1 ? partnerGrant.organization_id : null)
      : null;
    const tenantBrand = (template === 'parent' || template === 'checkout' || template === 'instructor' || template === 'onboarding' || template === 'partner')
      ? await loadOrgBrand(supabase, org_id ?? partnerBrandOrg ?? instructorRow?.organization_id ?? null)
      : null;
    const partnerSeveralProviders = template === 'partner' && !org_id && (partnerGrant?.provider_count ?? 0) > 1;
    // An invite the provider's own owner/admin sends from the Logins tab
    // (Jessica 2026-11-25: "invites with a personal note"). The note is taken
    // ONLY from that caller; anyone requesting their own link from the public
    // sign-in form gets the plain email, so a stranger can never put words in
    // a provider's mouth. Capped, trimmed, escaped when rendered.
    const partnerInvite = template === 'partner' && adminCaller;
    const partnerNote = cleanPartnerNote(rawNote, partnerInvite);

    const subject =
      template === 'checkout' ? `${emailOtp} is your ${tenantBrand?.org_name ?? 'enrops'} code`
      : template === 'signup' ? 'Finish setting up your enrops page'
      : template === 'admin' ? 'Sign in to Enrops Admin'
      : template === 'onboarding' ? `Continue your ${tenantBrand?.org_name ?? 'enrops'} onboarding`
      : template === 'instructor' ? 'Sign in to view your schedule'
      // Spec v3 wording: "safety record", never "vendor compliance".
      // The portal is more than the safety record now (classes, rosters,
      // end-of-class summaries, flyers), so the subject names the portal.
      : template === 'partner' ? (partnerSeveralProviders
          ? 'Your partner portal'
          : partnerInvite && !partnerGrant?.ever_signed_in
            ? `${tenantBrand?.org_name ?? 'Your provider'} invited you to your partner portal`
            : `Sign in to ${tenantBrand?.org_name ?? 'your provider'}'s partner portal`)
      : `Sign in to ${tenantBrand?.org_name ?? 'enrops'}`;

    const html =
      template === 'checkout' ? buildCheckoutCodeEmail(emailOtp, tenantBrand)
      : template === 'signup' ? buildSignupEmail(signInUrl)
      : template === 'admin' ? buildAdminEmail(firstName, signInUrl)
      : template === 'onboarding' ? buildOnboardingEmail(firstName, signInUrl, tenantBrand)
      : template === 'instructor' ? buildInstructorEmail(firstName, signInUrl, tenantBrand)
      : template === 'partner' ? buildPartnerEmail(firstName, signInUrl, tenantBrand, partnerGrant?.partner_name ?? null, partnerSeveralProviders, partnerNote)
      : buildParentEmail(firstName, signInUrl, tenantBrand);

    // Operator-facing auth emails (signup + admin) send AS enrops from the
    // verified enrops domain, with replies going to the enrops inbox — sourced
    // from the enrops org row (no hardcoded address). Tenant flows
    // (parent/instructor/onboarding) send as their OWN operator.
    // Keyed off the RESOLVED template, not the requested context. The template is
    // re-derived above from what the recipient actually IS (an admin who signs in
    // from a parent page still gets the admin email), so gating the sender on the
    // requested context let an Enrops-branded "Sign in to Admin" email go out FROM
    // the J2S sending domain — caught in a real send, invisible in the HTML.
    //
    // Every branch now resolves a brand, so there is no unbranded fallback left:
    // the old `RESEND_FROM_EMAIL || 'Journey to STEAM <...>'` default is gone.
    // It was the last path that could send a tenant's mail under J2S's name.
    // loadOrgBrand only returns a tenant's own address when its domain is that
    // tenant's VERIFIED sending domain, so this cannot break deliverability.
    const senderBrand = (template === 'signup' || template === 'admin')
      ? await loadOrgBrand(supabase, null)
      : (tenantBrand ?? await loadOrgBrand(supabase, null));
    const fromLine = formatFromAddress(senderBrand);
    const replyTo: string | undefined = senderBrand.reply_to;

    // Send via Resend
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: fromLine,
        to: email,
        subject,
        html,
        reply_to: replyTo,
        tags: [{ name: 'type', value: 'magic_link' }],
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.error('Resend send failed:', resp.status, errText);
      throw new Error('Failed to send email');
    }

    console.log(`Magic link email sent to ${email} (${context || 'parent'})`);

    // Stamp the send for the 30-second throttle above. Best effort: the email has
    // gone, and a failed stamp only means the next request is not throttled.
    if (isCheckout) {
      const { error: stampErr } = await supabase.auth.admin.updateUserById(user.id, {
        app_metadata: { ...(user.app_metadata ?? {}), checkout_code_sent_at: new Date().toISOString() },
      });
      if (stampErr) console.warn('could not stamp checkout_code_sent_at', stampErr.message);
    }

    // So the provider can see when THEY last sent a partner a link. Stamped
    // only for a send the provider's own admin asked for: anyone can request a
    // link from the public sign-in form, and "Link sent <date>" must not report
    // a stranger's request as the team's. Best effort: the email has gone, and a
    // failed stamp must not report a failure.
    if (template === 'partner' && partnerGrant && adminCaller) {
      const { error: stampErr } = await supabase
        .from('partner_portal_access')
        .update({ last_link_sent_at: new Date().toISOString() })
        .eq('contact_id', partnerGrant.contact_id);
      if (stampErr) console.error('partner last_link_sent_at stamp failed:', stampErr.message);
    }

    // ONBOARDING FUNNEL — top of funnel, signup context only. This is the one
    // step that leaves NO row behind when the operator abandons (they never
    // create an org), so it cannot be reconstructed later. actor_user_id ties
    // this attempt to the org they eventually create. NO EMAIL in metadata —
    // the intelligence contract allows IDs + facts only, never PII.
    // Fail-safe by contract: a telemetry failure can never break signup.
    // NOTE: the Google OAuth signup path does NOT come through this function,
    // so it is not counted here — see the funnel caveat in the memory notes.
    if (isSignup) {
      await logPlatformEvent(supabase, {
        feature: FEATURE.ONBOARDING,
        action: ACTION.SIGNUP_STARTED,
        outcome: 'success',
        organizationId: null, // no org exists yet — that is the point of this event
        actorUserId: user?.id ?? null,
        metadata: { method: 'magic_link', created_new_account: createdNewAccount },
        dedupeKey: user?.id ? `signup_started:${user.id}` : null,
      });
    }

    return json(
      isPartner && adminCaller ? { sent: true, partner_link: 'sent' }
      : isCheckout ? { sent: true, recognized: true }
      : { sent: true },
    );
  } catch (e) {
    console.error('auth-send-magic-link error:', (e as Error).message);
    return json({ error: (e as Error).message }, 400);
  }
});

function buildAdminEmail(firstName: string, signInUrl: string): string {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#FBFBFB;font-family:'Poppins',system-ui,sans-serif;">
<div style="max-width:500px;margin:40px auto;background:#fff;border-radius:8px;overflow:hidden;">
  <div style="background:#1C004F;padding:32px 28px;text-align:center;">
    <div style="color:#8C88FF;font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;">Enrops</div>
    <h1 style="color:#fff;margin:8px 0 0;font-size:24px;font-weight:700;">Sign in to Admin</h1>
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 16px;font-size:15px;color:#1a1a1a;">Hi ${firstName},</p>
    <p style="margin:0 0 24px;font-size:15px;color:#1a1a1a;line-height:1.6;">
      Tap the button below to sign in to your admin dashboard.
    </p>
    <div style="text-align:center;margin:28px 0;">
      <a href="${signInUrl}" style="display:inline-block;background:#1C004F;color:#fff;text-decoration:none;padding:14px 36px;border-radius:6px;font-size:15px;font-weight:600;">
        Sign in to dashboard
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#6b6b6b;">This link expires in 24 hours.</p>
  </div>
</div>
</body></html>`;
}

function buildSignupEmail(signInUrl: string): string {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#FBFBFB;font-family:'Poppins',system-ui,sans-serif;">
<div style="max-width:500px;margin:40px auto;background:#fff;border-radius:8px;overflow:hidden;">
  <div style="background:#1C004F;padding:32px 28px;text-align:center;">
    <div style="color:#8C88FF;font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;">enrops</div>
    <h1 style="color:#fff;margin:8px 0 0;font-size:24px;font-weight:700;">You're almost live</h1>
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 24px;font-size:15px;color:#1a1a1a;line-height:1.6;">
      Tap below to finish creating your registration page. Name your program and you'll have a shareable link in minutes &mdash; free for businesses, no credit card.
    </p>
    <div style="text-align:center;margin:28px 0;">
      <a href="${signInUrl}" style="display:inline-block;background:#26D687;color:#1C004F;text-decoration:none;padding:14px 36px;border-radius:8px;font-size:15px;font-weight:700;">
        Finish setup
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#6b6b6b;">This link expires in 24 hours. Didn't request this? You can ignore this email.</p>
  </div>
</div>
</body></html>`;
}

// Contractor onboarding sign-in email, tenant-branded. `brand` comes from
// loadOrgBrand (the contractor's own operator, or the enrops fallback — never
// J2S). Mirrors buildParentEmail: operator's logo, or its name when it has none.
function buildOnboardingEmail(firstName: string, signInUrl: string, brand: any): string {
  const orgName = brand?.org_name || 'enrops';
  const accent = brand?.primary_color || '#1C004F';
  const ink = readableOn(accent);
  const logoBlock = brand?.logo_url
    ? `<img src="${escapeAttr(brand.logo_url)}" alt="${escapeAttr(orgName)}" style="max-height:44px;width:auto;display:inline-block;" />`
    : `<div style="color:${escapeAttr(ink.muted)};font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;">${escapeHtml(orgName)}</div>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#FBFBFB;font-family:'Poppins',system-ui,sans-serif;">
<div style="max-width:500px;margin:40px auto;background:#fff;border-radius:8px;overflow:hidden;">
  <div style="background:${escapeAttr(accent)};padding:32px 28px;text-align:center;">
    ${logoBlock}
    <h1 style="color:${escapeAttr(ink.fg)};margin:8px 0 0;font-size:24px;font-weight:700;">Continue your onboarding</h1>
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 16px;font-size:15px;color:#1a1a1a;">Hi ${escapeHtml(firstName)},</p>
    <p style="margin:0 0 24px;font-size:15px;color:#1a1a1a;line-height:1.6;">
      Pick up right where you left off — your progress is saved.
    </p>
    <div style="text-align:center;margin:28px 0;">
      <a href="${escapeAttr(signInUrl)}" style="display:inline-block;background:${escapeAttr(accent)};color:${escapeAttr(ink.fg)};text-decoration:none;padding:14px 36px;border-radius:6px;font-size:15px;font-weight:600;">
        Open my onboarding
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#6b6b6b;">This link expires in 24 hours. Questions? Just reply to this email.</p>
  </div>
</div>
</body></html>`;
}

// Instructor sign-in email, tenant-branded. Same contract as buildParentEmail
// and buildOnboardingEmail: the operator's own logo/name and colour, never the
// first tenant's.
function buildInstructorEmail(firstName: string, signInUrl: string, brand: any): string {
  const orgName = brand?.org_name || 'enrops';
  const accent = brand?.primary_color || '#1C004F';
  const ink = readableOn(accent);
  const logoBlock = brand?.logo_url
    ? `<img src="${escapeAttr(brand.logo_url)}" alt="${escapeAttr(orgName)}" style="max-height:44px;width:auto;display:inline-block;" />`
    : `<div style="color:${escapeAttr(ink.muted)};font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;">${escapeHtml(orgName)}</div>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#FBFBFB;font-family:'Poppins',system-ui,sans-serif;">
<div style="max-width:500px;margin:40px auto;background:#fff;border-radius:8px;overflow:hidden;">
  <div style="background:${escapeAttr(accent)};padding:32px 28px;text-align:center;">
    ${logoBlock}
    <h1 style="color:${escapeAttr(ink.fg)};margin:8px 0 0;font-size:24px;font-weight:700;">Sign in</h1>
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 16px;font-size:15px;color:#1a1a1a;">Hi ${escapeHtml(firstName)},</p>
    <p style="margin:0 0 24px;font-size:15px;color:#1a1a1a;line-height:1.6;">
      Tap the button below to view your schedule, accept your camps, or request changes.
    </p>
    <div style="text-align:center;margin:28px 0;">
      <a href="${escapeAttr(signInUrl)}" style="display:inline-block;background:${escapeAttr(accent)};color:${escapeAttr(ink.fg)};text-decoration:none;padding:14px 36px;border-radius:6px;font-size:15px;font-weight:600;">
        Open my schedule
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#6b6b6b;">This link expires in 24 hours. Questions? Just reply to this email.</p>
  </div>
</div>
</body></html>`;
}

// Parent (family) sign-in email, tenant-branded. `brand` comes from loadOrgBrand
// (the family's own org, or the enrops fallback — never J2S). Shows the org's
// logo (or its name when no logo), its primary color, and its support/reply-to.
// The code a family types back into the registration page. No link on purpose:
// see emailOtp above. No first name either - at checkout we may not have one,
// and "Hi there" adds nothing to a message whose whole job is the number.
function buildCheckoutCodeEmail(code: string, brand: any): string {
  const orgName = brand?.org_name || 'enrops';
  const support = brand?.reply_to || 'jessica@enrops.com';
  const accent = brand?.primary_color || '#5847C9';
  const logoBlock = brand?.logo_url
    ? `<img src="${escapeAttr(brand.logo_url)}" alt="${escapeHtml(orgName)}" style="max-height:44px;width:auto;display:inline-block;" />`
    : `<div style="color:#fff;font-size:14px;font-weight:700;letter-spacing:1px;text-transform:uppercase;">${escapeHtml(orgName)}</div>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f5f3ff;font-family:'Poppins',Arial,sans-serif;">
<div style="max-width:500px;margin:40px auto;background:#fff;border-radius:8px;overflow:hidden;">
  <div style="background:${escapeAttr(accent)};padding:28px;text-align:center;">
    ${logoBlock}
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 16px;font-size:15px;color:#1A1530;line-height:1.6;">
      Here's your code to keep registering with ${escapeHtml(orgName)}:
    </p>
    <div style="text-align:center;margin:24px 0;font-size:34px;font-weight:700;letter-spacing:8px;color:#1A1530;">
      ${escapeHtml(code)}
    </div>
    <p style="margin:0 0 16px;font-size:15px;color:#1A1530;line-height:1.6;">
      Type it into the registration page you have open. If you've registered with us before, your children's details will be ready for you.
    </p>
    <p style="margin:0;font-size:13px;color:#6b6880;">Didn't ask for this? You can ignore it. Questions? Reach us at <a href="mailto:${escapeAttr(support)}" style="color:${escapeAttr(accent)};">${escapeHtml(support)}</a></p>
  </div>
</div>
</body></html>`;
}

function buildParentEmail(firstName: string, signInUrl: string, brand: any): string {
  const orgName = brand?.org_name || 'enrops';
  const support = brand?.reply_to || 'jessica@enrops.com';
  const accent = brand?.primary_color || '#5847C9';
  const logoBlock = brand?.logo_url
    ? `<img src="${escapeAttr(brand.logo_url)}" alt="${escapeHtml(orgName)}" style="max-height:44px;width:auto;display:inline-block;" />`
    : `<div style="color:#fff;font-size:14px;font-weight:700;letter-spacing:1px;text-transform:uppercase;">${escapeHtml(orgName)}</div>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f5f3ff;font-family:'Poppins',Arial,sans-serif;">
<div style="max-width:500px;margin:40px auto;background:#fff;border-radius:8px;overflow:hidden;">
  <div style="background:${escapeAttr(accent)};padding:28px;text-align:center;">
    ${logoBlock}
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 16px;font-size:15px;color:#1A1530;">Hi ${escapeHtml(firstName)},</p>
    <p style="margin:0 0 24px;font-size:15px;color:#1A1530;line-height:1.6;">
      Tap the button below to view your child's program schedule and details.
    </p>
    <div style="text-align:center;margin:28px 0;">
      <a href="${escapeAttr(signInUrl)}" style="display:inline-block;background:${escapeAttr(accent)};color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-size:15px;font-weight:700;">
        View my dashboard
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#6b6880;">This link expires in 24 hours. Questions? Reach us at <a href="mailto:${escapeAttr(support)}" style="color:${escapeAttr(accent)};">${escapeHtml(support)}</a></p>
  </div>
</div>
</body></html>`;
}

/**
 * Readable text colour for a given background. The header band used to be a
 * fixed dark purple, so white text was always safe; now it is the tenant's own
 * primary_color, and a pale brand colour would render white-on-white.
 *
 * Decided by actual WCAG contrast RATIO, not a luminance threshold. A bare
 * luminance cut is arbitrary and gets real brands wrong: shoreview-chess uses
 * #64D2D2, whose luminance is 0.534 — under a 0.6 cut it would keep white text
 * at a 1.8:1 ratio, which is unreadable.
 *
 * White is PREFERRED and only abandoned when it fails AA for large text (3:1).
 * That keeps every brand in use today rendering exactly as it does now
 * (#674EE8 J2S 5.5:1, #E85C37 3.5:1, #1C004F 15:1 all stay white) and flips
 * only the cases where white genuinely cannot be read (#64D2D2 -> 1.8:1).
 *
 * Known limitation: 3:1 is the large-text threshold, correct for the 24px
 * heading. The button label is 15px, where AA wants 4.5:1, so a mid-tone brand
 * keeps a button that passes large-text but not normal-text contrast. Tightening
 * that would restyle existing tenants' emails, which is a design call, not a
 * silent one.
 *
 * Unparseable or missing colours keep the previous behaviour (white).
 */
function readableOn(bg: string): { fg: string; muted: string } {
  const WHITE = { fg: '#fff', muted: '#8C88FF' };
  const DARK = { fg: '#1A1530', muted: '#4A4470' };
  const hex = String(bg ?? '').trim().replace(/^#/, '');
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return WHITE;
  const chan = (i: number) => {
    const v = parseInt(full.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const bgL = 0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4);
  const ratio = (aL: number, bL: number) =>
    (Math.max(aL, bL) + 0.05) / (Math.min(aL, bL) + 0.05);
  // Luminance of #fff is 1; #1A1530 is ~0.0113.
  return ratio(1, bgL) >= 3 ? WHITE : (ratio(0.0113, bgL) > ratio(1, bgL) ? DARK : WHITE);
}

// A partner (a parks department, a school) being let in to see a provider's
// vendor records. Speaks as the provider. No support address is invented when
// the provider has none on file.
function buildPartnerEmail(firstName: string, signInUrl: string, brand: any, partnerName: string | null, severalProviders = false, note = ''): string {
  const orgName = brand?.org_name || 'enrops';
  const support = brand?.reply_to || null;
  const accent = brand?.primary_color || '#5847C9';
  const logoBlock = brand?.logo_url
    ? `<img src="${escapeAttr(brand.logo_url)}" alt="${escapeHtml(orgName)}" style="max-height:44px;width:auto;display:inline-block;" />`
    : `<div style="color:#fff;font-size:14px;font-weight:700;letter-spacing:1px;text-transform:uppercase;">${escapeHtml(orgName)}</div>`;
  const forWhom = partnerName ? ` for ${escapeHtml(partnerName)}` : '';
  const helpLine = support
    ? ` Questions? Reach ${escapeHtml(orgName)} at <a href="mailto:${escapeAttr(support)}" style="color:${escapeAttr(accent)};">${escapeHtml(support)}</a>`
    : '';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f5f3ff;font-family:'Poppins',Arial,sans-serif;">
<div style="max-width:500px;margin:40px auto;background:#fff;border-radius:8px;overflow:hidden;">
  <div style="background:${escapeAttr(accent)};padding:28px;text-align:center;">
    ${logoBlock}
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 16px;font-size:15px;color:#1A1530;">Hi ${escapeHtml(firstName)},</p>
    ${partnerNoteBlock(note, orgName, accent)}
    <p style="margin:0 0 24px;font-size:15px;color:#1A1530;line-height:1.6;">
      ${partnerPortalWhat(escapeHtml(orgName), forWhom, severalProviders)} Tap below to sign in. There is no password; this link signs you in.
    </p>
    <div style="text-align:center;margin:28px 0;">
      <a href="${escapeAttr(signInUrl)}" style="display:inline-block;background:${escapeAttr(accent)};color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-size:15px;font-weight:700;">
        Open your partner portal
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#6b6880;">This link expires in 24 hours. You can ask for a new one any time from the same page.${helpLine}</p>
  </div>
</div>
</body></html>`;
}

function escapeHtml(s: string): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
