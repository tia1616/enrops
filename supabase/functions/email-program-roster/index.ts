// email-program-roster: sends a branded PDF roster for an AFTERSCHOOL PROGRAM to
// the partner organisation's logistics contacts. Mirror of email-camp-roster,
// but reads from `programs` + native registrations (program_id) instead of camps.
//
// Input:
//   {
//     program_id: string,                // required
//     recipient_contact_ids?: string[],  // partner_contacts.id rows to include
//     include_location_contact?: boolean,// also email program_locations.contact_email if set
//     cc?: string[],                     // ad-hoc CC emails
//     message?: string,                  // optional operator note
//     mode?: 'preview' | 'send'
//   }
//
// Multi-tenant: caller must be owner/admin of the org that owns the program.
// "Enrolled" matches ProgramsCalendar / the roster view exactly: un-cancelled
// registrations where payment_status='paid' OR status='confirmed'.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { PDFDocument, StandardFonts, rgb } from 'https://esm.sh/pdf-lib@1.17.1';
import { loadOrgBrand, renderSignatureBlock, formatFromAddress } from '../_shared/orgBrand.ts';
import { roomDisplay } from '../_shared/roomLabel.ts';
import { sortRosterRows, isOnRoster } from '../_shared/rosterOrder.ts';
import { rosterColumns, ROSTER_PAGE_WIDTH, ROSTER_MARGIN_X } from './rosterColumns.ts';
import { dismissalCell, drawSiteInstructions, orgAsksDismissal, pdfSafe } from '../_shared/rosterArrivalDismissal.ts';
import { isCampProgram, programScheduleLabel } from '../_shared/campProgram.ts';

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const DEFAULT_PRIMARY = '#1C004F';
const INK = '#1a1a1a';
const MUTED = '#6b6b6b';
const BORDER = '#e2dfd5';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const DAY_LABELS: Record<string, string> = {
  monday: 'Monday', tuesday: 'Tuesday', wednesday: 'Wednesday',
  thursday: 'Thursday', friday: 'Friday', saturday: 'Saturday', sunday: 'Sunday',
};

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const body = await req.json();
    const programId: string | undefined = body.program_id;
    const recipientContactIds: string[] = Array.isArray(body.recipient_contact_ids) ? body.recipient_contact_ids : [];
    const includeLocationContact: boolean = !!body.include_location_contact;
    const ccRaw: string[] = Array.isArray(body.cc) ? body.cc : [];
    const message: string = typeof body.message === 'string' ? body.message.trim() : '';
    const mode: 'preview' | 'send' = body.mode === 'send' ? 'send' : 'preview';

    if (!programId) return json({ error: 'program_id is required' }, 400);

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'auth required' }, 401);
    const token = authHeader.replace('Bearer ', '');
    const isSystemAuth = token === SUPABASE_SERVICE_ROLE_KEY;
    let callerUserId: string | null = null;

    if (!isSystemAuth) {
      const { data: userData, error: userErr } = await supabase.auth.getUser(token);
      if (userErr || !userData?.user) return json({ error: 'invalid auth' }, 401);
      callerUserId = userData.user.id;
    }

    // ── Load program + location + partner ──────────────────────────────────
    const { data: program, error: progErr } = await supabase
      .from('programs')
      .select(`
        id, organization_id, program_location_id, status,
        curriculum, term, day_of_week, start_time, end_time, room,
        first_session_date, session_count, instructor_name, max_capacity,
        class_days, end_date
      `)
      .eq('id', programId)
      .maybeSingle();
    if (progErr || !program) return json({ error: 'program not found' }, 404);
    // A CANCELLED CLASS'S ROSTER MUST NOT REACH A PARTNER SCHOOL. Rosters.jsx
    // hides the button on a cancelled row, but hiding a control is not a rule -
    // it holds only for the one caller that happens to render it. The rule
    // belongs here, where every caller passes. Cheap, and it means a future
    // surface, a retry, or a replayed request cannot mail a school the roster
    // of a class that is not running. Only 'cancelled' and 'archived' are
    // refused: 'closed' is a real class that merely stopped taking sign-ups,
    // and the school still needs its roster. 'archived' is unreachable today -
    // programs_status_check allows draft / open / closed / cancelled - so this
    // refuses cancelled classes in practice; the second arm is defensive.
    if (program.status === 'cancelled' || program.status === 'archived') {
      return json({ error: `this class is ${program.status}; its roster is not sent to the school` }, 409);
    }

    if (!isSystemAuth) {
      const { data: memberRow } = await supabase
        .from('org_members')
        .select('role')
        .eq('auth_user_id', callerUserId!)
        .eq('organization_id', program.organization_id)
        .maybeSingle();
      if (!memberRow || !['owner', 'admin'].includes(memberRow.role)) {
        return json({ error: 'forbidden' }, 403);
      }
    }

    const { data: org } = await supabase
      .from('organizations')
      .select('id, name, slug, logo_email_url, logo_url')
      .eq('id', program.organization_id)
      .maybeSingle();
    if (!org) return json({ error: 'org not found' }, 404);

    const { data: branding } = await supabase
      .from('org_branding')
      .select('primary_color, logo_url')
      .eq('organization_id', program.organization_id)
      .maybeSingle();
    const primaryColor = branding?.primary_color ?? DEFAULT_PRIMARY;

    const brand = await loadOrgBrand(supabase, program.organization_id);

    let location: any = null;
    let partner: any = null;
    if (program.program_location_id) {
      const { data: locRow } = await supabase
        .from('program_locations')
        // parent_* only: the instructor pair can hold a building badge code
        // (see _shared/rosterArrivalDismissal.ts), so it is not fetched at all.
        .select('id, name, district, address, room_number, contact_name, contact_email, contact_phone, partner_id, organization_id, parent_arrival_instructions, parent_dismissal_instructions')
        .eq('id', program.program_location_id)
        .maybeSingle();
      location = locRow ?? null;
      if (location?.partner_id) {
        const { data: partnerRow } = await supabase
          .from('partners')
          .select('id, partner_name, partner_type, organization_id, inactive')
          .eq('id', location.partner_id)
          .maybeSingle();
        partner = partnerRow ?? null;
      }
    }

    // ── Resolve recipients ─────────────────────────────────────────────────
    // `delivery` is stamped per recipient during the send loop and persisted in
    // the recipients snapshot. The row-level status only says whether ANYONE
    // got it, so without this a contact whose own address failed on a partial
    // send is indistinguishable from one who received it. Optional because rows
    // written before this existed have no per-recipient outcome; readers must
    // treat undefined as "unknown" and fall back to the row status.
    type Recipient = { name: string; email: string; role: string | null; source: 'partner_contact' | 'location_contact' | 'ad_hoc_cc'; partner_contact_id?: string | null; delivery?: 'sent' | 'failed' };
    const recipients: Recipient[] = [];
    const seen = new Set<string>();

    if (recipientContactIds.length > 0) {
      // Never a contact marked "No longer here", even if a stale screen or the
      // automation picked them. A failed read stops the send rather than
      // quietly mailing fewer people.
      const { data: contacts, error: contactsErr } = await supabase
        .from('partner_contacts')
        .select('id, contact_name, contact_email, contact_role, partner_id, organization_id')
        .in('id', recipientContactIds)
        .eq('organization_id', program.organization_id)
        .is('inactive_at', null);
      if (contactsErr) throw new Error(`roster recipients read failed: ${contactsErr.message}`);
      for (const c of contacts ?? []) {
        const email = (c.contact_email ?? '').trim().toLowerCase();
        if (!email || seen.has(email)) continue;
        seen.add(email);
        // partner_contact_id keys this recipient back to the partner_contacts row
        // so the Comms per-contact timeline can find every roster send to them.
        recipients.push({ name: c.contact_name ?? '', email, role: c.contact_role ?? null, source: 'partner_contact', partner_contact_id: c.id });
      }
    }

    if (includeLocationContact && location?.contact_email) {
      const email = location.contact_email.trim().toLowerCase();
      if (email && !seen.has(email)) {
        seen.add(email);
        recipients.push({ name: location.contact_name ?? location.name ?? '', email, role: 'location_contact', source: 'location_contact' });
      }
    }

    for (const raw of ccRaw) {
      const email = (raw ?? '').trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      seen.add(email);
      recipients.push({ name: '', email, role: null, source: 'ad_hoc_cc' });
    }

    if (recipients.length === 0 && mode === 'send') {
      return json({ error: 'no valid recipients selected' }, 400);
    }

    // ── Load ENROLLED registrations (matches the roster view) ──────────────
    // ONLY WHAT THE PARTNER'S ROSTER PRINTS. A school needs to know which child
    // to release and to whom we are: name, grade, homeroom. It does not need the
    // family's contact details, and this function has no other use for them, so
    // they are not fetched at all rather than fetched and then left off the page.
    // Not fetching is the part that holds: a future column added to the PDF can
    // only print what is in this select, so the next person cannot reintroduce
    // parent phone numbers by editing COLS alone.
    //
    // What was deliberately dropped 2026-09-11, and why it is safe:
    //   parent (name/email/phone), emergency_contact_*  -> printed on this PDF
    //     until today; see COLS below. Read nowhere else in this file.
    //   birthdate, pronouns  -> selected but never rendered, ever.
    //   authorized_pickup_contacts  -> selected but never read; WHO may collect
    //     a child is an instructor-side fact, not a partner-side one.
    // ADDED 2026-10-22 (Jessica: arrival/dismissal on every roster we send):
    //   dismissal_method, aftercare_provider -> HOW the child leaves, printed in
    //     the Dismissal column. Still no names of the adults who collect them.
    // EVERYTHING THAT REMAINS IS LOAD-BEARING - do not trim further without
    // reading compareRosterRows(). It needs student.first_name and
    // student.last_name, and then falls back to `registered_at` and the
    // registration `id` as tiebreakers; drop either and two children with the
    // same name order non-deterministically, so the 7-day roster and the
    // day-of roster for one class can disagree for no reason a school can see.
    // isOnRoster() needs status / payment_status / ach_payment_state, and the
    // table prints grade and homeroom_teacher.
    const { data: regs, error: regErr } = await supabase
      .from('registrations')
      .select(`
        id, status, payment_status, ach_payment_state, registered_at,
        student_id, program_pair_id,
        program_pair:program_pairs ( am_program_id, pm_program_id, registrations ( student_id, program_id, status, payment_status, ach_payment_state, cancelled_at ) ),
        student:students ( id, first_name, last_name, grade, homeroom_teacher, dismissal_method, aftercare_provider )
      `)
      .eq('program_id', program.id)
      .is('cancelled_at', null)
      .order('registered_at', { ascending: true });
    if (regErr) return json({ error: `roster query: ${regErr.message}` }, 500);
    // Alphabetical by FIRST name, the same rule the portal and the admin roster
    // now use (_shared/rosterOrder.ts). This is the PDF an instructor carries, so
    // it and the screen they checked it against must not disagree. Until
    // 2026-09-01 this was a verbatim second copy of a last-name-first sort.
    const students = sortRosterRows(
      // This PDF was the surface that already got membership right, and its
      // hand-written copy of the rule is what the screens are now matched to.
      // Calling the shared function keeps that true in both directions.
      (regs ?? []).filter((r: any) => r.student && isOnRoster(r)),
    );
    // Early drop-off / late pickup (20261222a), twin of src/lib/campAddons.js
    // rosterAddons. A SEPARATE read whose failure only drops the note: a
    // database without the table must still send the roster.
    const addonNote = new Map<string, string>();
    if (students.length > 0) {
      const { data: ras, error: raErr } = await supabase
        .from('registration_addons')
        .select('registration_id, status, camp_addons ( kind, start_time, end_time )')
        .in('registration_id', students.map((r: any) => r.id))
        .in('status', ['pending', 'confirmed']);
      if (raErr) console.error('[email-program-roster] add-on read failed, sending without:', raErr.message);
      const byReg = new Map<string, any[]>();
      for (const a of (ras ?? []) as any[]) {
        if (!a?.camp_addons) continue;
        byReg.set(a.registration_id, [...(byReg.get(a.registration_id) ?? []), a]);
      }
      for (const [rid, list] of byReg) {
        list.sort((a, b) => (a.camp_addons.kind === 'early_dropoff' ? 0 : 1) - (b.camp_addons.kind === 'early_dropoff' ? 0 : 1));
        addonNote.set(rid, list.map((a) => {
          const early = a.camp_addons.kind === 'early_dropoff';
          const label = early ? `Early drop-off ${a.camp_addons.start_time}` : `Late pickup ${a.camp_addons.end_time}`;
          return a.status === 'pending' ? `${label} (not confirmed yet)` : label;
        }).join('; '));
      }
      // Rides on the row into buildRosterPdf (printed in the dismissal cell).
      for (const r of students as any[]) r._addon_note = addonNote.get(r.id) ?? '';
    }

    // Instructor(s): mirror the camp pattern (camp_assignments) — afterschool
    // scheduling writes program_assignments. Fall back to the denormalized
    // program.instructor_name text only if no assignment row exists yet.
    // (program_assignments status enum: proposed/confirmed/change_requested/
    //  published/withdrawn/declined — "on it" = confirmed or published.)
    const { data: pasgs } = await supabase
      .from('program_assignments')
      .select('role, status, instructor:instructors ( first_name, last_name, email, phone )')
      .eq('program_id', program.id)
      .in('status', ['confirmed', 'published'])
      .order('role', { ascending: true });
    let instructors = (pasgs ?? [])
      .filter((a: any) => a.instructor)
      .map((a: any) => ({
        name: `${a.instructor.first_name ?? ''} ${a.instructor.last_name ?? ''}`.trim(),
        phone: a.instructor.phone ?? '',
        email: a.instructor.email ?? '',
        role: a.role,
      }));
    if (instructors.length === 0 && program.instructor_name) {
      instructors = [{ name: program.instructor_name, phone: '', email: '', role: 'lead' }];
    }

    if (mode === 'preview') {
      return json({
        recipients,
        camper_count: students.length, // keep field name for modal compat
        instructor_count: instructors.length,
        instructors,
        partner: partner ? { id: partner.id, name: partner.partner_name } : null,
        location: location ? { id: location.id, name: location.name, has_contact_email: !!location.contact_email } : null,
      });
    }

    // ── Build the PDF ──────────────────────────────────────────────────────
    // The Dismissal column only for a business that asks the question; one that
    // never asks would print a whole column of "Not stated".
    const asksDismissal = await orgAsksDismissal(supabase, program.organization_id, {
      programId: program.id,
      kind: isCampProgram(program) ? 'camp' : 'afterschool',
    });
    const pdfBytes = await buildRosterPdf({
      orgName: org.name, primaryColor,
      // Canonical logo: email-safe PNG first, then source, then legacy field.
      logoUrl: org.logo_email_url ?? org.logo_url ?? branding?.logo_url ?? null,
      program, location, partner, instructors, students, asksDismissal,
    });
    const pdfBase64 = bytesToBase64(pdfBytes);
    const pdfFilename = makePdfFilename({ name: program.curriculum, locationName: location?.name ?? '', term: program.term });

    // ── Compose email ──────────────────────────────────────────────────────
    // Sender is tenant-driven and comes from the ONE shared cascade. It always
    // resolves — the tenant's own domain when Resend-verified, else a
    // per-tenant address on the verified platform domain — so the old
    // no_sender_configured 400 has no state left to fire in, and an operator
    // is no longer blocked from emailing a roster because Settings is blank.
    const fromEmail = formatFromAddress(brand);
    const subjectWhere = partner?.partner_name ?? location?.name ?? '';
    const subject = `Roster: ${program.curriculum} — ${scheduleLabel(program)}${subjectWhere ? ` @ ${subjectWhere}` : ''}`;

    const html = renderEmailHtml({ orgName: org.name, primaryColor, program, location, partner, instructors, count: students.length, message, signatureHtml: renderSignatureBlock(brand) });
    const text = renderEmailText({ orgName: org.name, program, location, partner, instructors, count: students.length, message });

    // One email per recipient — partners never see each other.
    const sent: Array<{ email: string; message_id: string | null }> = [];
    const failed: Array<{ email: string; reason: string }> = [];
    for (const r of recipients) {
      try {
        const resp = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_API_KEY}` },
          body: JSON.stringify({
            // A partner replying to a roster must reach the PROVIDER. That used
            // to happen implicitly (the From was the provider's own address);
            // on the shared domain it has to be stated.
            from: fromEmail, to: r.email, reply_to: brand.reply_to,
            subject, html, text,
            attachments: [{ filename: pdfFilename, content: pdfBase64 }],
          }),
        });
        if (!resp.ok) {
          const errText = await resp.text();
          r.delivery = 'failed';
          failed.push({ email: r.email, reason: `resend ${resp.status}: ${errText.slice(0, 200)}` });
          continue;
        }
        const data = await resp.json().catch(() => ({}));
        r.delivery = 'sent';
        sent.push({ email: r.email, message_id: data?.id ?? null });
      } catch (err) {
        r.delivery = 'failed';
        failed.push({ email: r.email, reason: (err as Error).message });
      }
    }

    const status = sent.length > 0 ? 'sent' : 'failed';
    const failureReason = failed.length === 0 ? null : failed.map((f) => `${f.email}: ${f.reason}`).join('; ');
    await supabase.from('roster_email_sends').insert({
      organization_id: program.organization_id,
      program_id: program.id,
      partner_id: partner?.id ?? null,
      sent_by_user_id: callerUserId,
      recipients,
      message: message || null,
      resend_message_id: sent.length > 0 ? sent[0].message_id : null,
      status,
      failure_reason: failureReason,
      roster_camper_count: students.length,
      // WHO was on the roster we just sent them. The partner_roster automation
      // compares this with the current roster to notice that the school's copy
      // has gone stale, so EVERY send has to record it - including this one,
      // which is the manual "Email roster" path. A class is only armed for the
      // change check once a send has stamped this, so leaving it off here would
      // mean a roster sent by hand never arms.
      //
      // Read off `students`, which is already the printed roster: it has been
      // through isOnRoster and the shared sort. Note `students` holds
      // REGISTRATION rows with a nested student (sortRosterRows returns what it
      // was given), so the id has to come from `.student.id`. Using the
      // registration id would report a change when a child is cancelled and
      // re-registered - the same child, a new row - which is not what
      // "dropped or added students" means. Sorted and de-duplicated separately
      // so display order cannot upset the comparison.
      roster_student_ids: [...new Set(students.map((s: any) => s?.student?.id).filter(Boolean))].sort(),
    });

    return json({
      sent: sent.length, failed, camper_count: students.length,
      partner: partner ? { id: partner.id, name: partner.partner_name } : null,
    });
  } catch (err) {
    console.error('[email-program-roster] unexpected', err);
    return json({ error: (err as Error).message ?? 'unexpected error' }, 500);
  }
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

// ── Helpers ────────────────────────────────────────────────────────────────

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || '');
  if (!m) return { r: 0.11, g: 0, b: 0.31 };
  return { r: parseInt(m[1], 16) / 255, g: parseInt(m[2], 16) / 255, b: parseInt(m[3], 16) / 255 };
}
function fmtDate(d: string | null | undefined): string {
  if (!d) return '';
  return new Date(`${d}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
function fmtTime(t: string | null | undefined): string {
  if (!t) return '';
  if (/[ap]\s?m/i.test(t)) return t.toLowerCase().replace(/\s+/g, '');
  const [hh, mm] = t.split(':');
  const h = parseInt(hh, 10);
  if (Number.isNaN(h)) return t as string;
  const period = h >= 12 ? 'pm' : 'am';
  const h12 = ((h + 11) % 12) + 1;
  return `${h12}:${mm}${period}`;
}
function dayPlural(d: string | null | undefined): string {
  if (!d) return '';
  const l = DAY_LABELS[d.toLowerCase()];
  return l ? `${l}s` : '';
}
// WHEN THIS PROGRAM RUNS, as the school partner reads it on the roster.
//
// Was day_of_week and nothing else, so a Mon-Thu winter camp went to the school
// as "Mondays from December 21" - in the subject line, the email body, the
// plain-text half and the PDF header. A camp's day_of_week holds only its FIRST
// day. programScheduleLabel is the one Deno spelling of this rule, already
// behind the Stripe checkout line and the instructor offer emails.
//
// A CAMP'S LABEL ALREADY CARRIES ITS DATES, so the separate "from <first day>"
// is dropped for one: "Mon-Thu, December 21-24 from December 21" says December
// 21 twice in one breath.
//
// A WEEKLY CLASS IS UNCHANGED, byte for byte - it keeps dayPlural, which
// deliberately returns '' for anything not in DAY_LABELS ("Mon/Wed" from a
// legacy import). programScheduleLabel would echo that back pluralised, so the
// class branch is left exactly as it was rather than quietly widened.
function scheduleParts(program: any): string[] {
  if (isCampProgram(program)) {
    const when = programScheduleLabel(program);
    return when ? [when] : [];
  }
  const parts: string[] = [];
  if (program.day_of_week) parts.push(dayPlural(program.day_of_week));
  if (program.first_session_date) parts.push(`from ${fmtDate(program.first_session_date)}`);
  return parts;
}
function scheduleLabel(program: any): string {
  return scheduleParts(program).filter(Boolean).join(' ');
}
function makePdfFilename(p: { name: string; locationName: string; term: string }): string {
  const safe = (s: string) => (s || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return `Roster-${safe(p.name)}-${safe(p.locationName)}-${p.term || ''}.pdf`.slice(0, 120);
}
function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(bin);
}
function truncate(s: string, widthPts: number, font: any, size: number): string {
  if (!s) return '';
  const limit = widthPts - 8;
  if (font.widthOfTextAtSize(s, size) <= limit) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (font.widthOfTextAtSize(s.slice(0, mid) + '…', size) <= limit) lo = mid; else hi = mid - 1;
  }
  return s.slice(0, lo) + '…';
}
function escapeHtml(s: string): string {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function buildRosterPdf(params: {
  orgName: string; primaryColor: string; logoUrl: string | null;
  program: any; location: any; partner: any;
  instructors: Array<{ name: string; phone: string; email: string; role: string }>;
  students: any[];
  asksDismissal: boolean;
}): Promise<Uint8Array> {
  const { orgName, primaryColor, logoUrl, program, location, partner, instructors, students, asksDismissal } = params;
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const primary = hexToRgb(primaryColor);
  const ink = hexToRgb(INK);
  const muted = hexToRgb(MUTED);
  const border = hexToRgb(BORDER);

  // Width and left/right margin come from rosterColumns.ts, which is where the
  // column widths are checked against them - two copies of 792 could drift apart
  // and the test would stay green while the last column printed off the page.
  const PAGE_W = ROSTER_PAGE_WIDTH, PAGE_H = 612, MARGIN_X = ROSTER_MARGIN_X, HEADER_H = 72, FOOTER_H = 24;

  let logoImage: any = null;
  let logoDims: { width: number; height: number } | null = null;
  if (logoUrl) {
    try {
      const r = await fetch(logoUrl);
      if (r.ok) {
        const bytes = new Uint8Array(await r.arrayBuffer());
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('png') || logoUrl.toLowerCase().endsWith('.png')) logoImage = await doc.embedPng(bytes);
        else if (ct.includes('jpeg') || ct.includes('jpg') || /\.jpe?g$/i.test(logoUrl)) logoImage = await doc.embedJpg(bytes);
        if (logoImage) { const targetH = 36; const scale = targetH / logoImage.height; logoDims = { width: logoImage.width * scale, height: targetH }; }
      }
    } catch (_e) { /* text-only header */ }
  }

  // The column list is a privacy boundary, not a layout choice, so it lives in
  // rosterColumns.ts with a test that fails if a family contact or medical field
  // is ever added back. See that file for why the recipients could not be
  // narrowed instead.
  const COLS = rosterColumns(asksDismissal);
  const TABLE_W = COLS.reduce((s, c) => s + c.width, 0);
  const ROW_H = 26;

  let page = doc.addPage([PAGE_W, PAGE_H]);
  const pages: any[] = [page];

  function drawHeader(p: any): number {
    p.drawRectangle({ x: 0, y: PAGE_H - HEADER_H, width: PAGE_W, height: HEADER_H, color: rgb(primary.r, primary.g, primary.b) });
    if (logoImage && logoDims) p.drawImage(logoImage, { x: MARGIN_X, y: PAGE_H - HEADER_H + (HEADER_H - logoDims.height) / 2, width: logoDims.width, height: logoDims.height });
    else p.drawText(orgName, { x: MARGIN_X, y: PAGE_H - HEADER_H + 40, size: 16, font: bold, color: rgb(1, 1, 1) });
    p.drawText('Afterschool roster', { x: MARGIN_X, y: PAGE_H - HEADER_H + 18, size: 11, font, color: rgb(1, 1, 1) });

    let y = PAGE_H - HEADER_H - 22;
    p.drawText(program.curriculum ?? 'Program', { x: MARGIN_X, y, size: 16, font: bold, color: rgb(ink.r, ink.g, ink.b) });
    y -= 18;
    const subParts: string[] = [];
    // Same rule as the email body, via the same helper, so the PDF a school
    // prints and the message it arrived in cannot describe the camp differently.
    // scheduleParts already drops the redundant "from <first day>" for a camp,
    // which is why the start-date line below is only added for a class.
    const whenParts = scheduleParts(program);
    if (whenParts.length > 0) subParts.push(whenParts[0]);
    if (program.start_time && program.end_time) subParts.push(`${fmtTime(program.start_time)}–${fmtTime(program.end_time)}`);
    if (whenParts.length > 1) subParts.push(whenParts[1]);
    if (program.session_count) subParts.push(`${program.session_count} sessions`);
    if (program.term) subParts.push(program.term);
    p.drawText(subParts.filter(Boolean).join('  ·  '), { x: MARGIN_X, y, size: 10, font, color: rgb(muted.r, muted.g, muted.b) });
    y -= 18;

    const leftLines: string[] = [];
    if (partner?.partner_name) leftLines.push(`Partner: ${partner.partner_name}`);
    // roomDisplay returns a FINISHED label, so the word "Room" is not written
    // here any more. It used to be, which printed "(Room Room 111)" and
    // "(Room Makerspace)" to instructors and school partners for 15 of the 32
    // open FA26 classes. The class-over-site precedence this function already
    // had was the correct one and is now the shared rule everywhere.
    if (location?.name) {
      const room = roomDisplay(program.room, location.room_number);
      leftLines.push(`Location: ${location.name}${room ? ` (${room})` : ''}`);
    }
    if (location?.address) leftLines.push(location.address);

    const rightLines: string[] = [];
    if (instructors.length === 0) rightLines.push('Instructor: not yet assigned');
    else for (const inst of instructors) rightLines.push(`Instructor: ${inst.name || '—'}`);

    const blockTop = y;
    let yLeft = blockTop;
    for (const line of leftLines) { p.drawText(line, { x: MARGIN_X, y: yLeft, size: 10, font, color: rgb(ink.r, ink.g, ink.b) }); yLeft -= 13; }
    let yRight = blockTop;
    for (const line of rightLines) { p.drawText(line, { x: MARGIN_X + 280, y: yRight, size: 10, font, color: rgb(ink.r, ink.g, ink.b) }); yRight -= 13; }
    // The site's arrival and dismissal instructions (parent-facing text only),
    // across the full table width. Draws nothing when the site has neither.
    const yInfo = Math.min(yLeft, yRight);
    const yInstr = drawSiteInstructions(p, {
      location, x: MARGIN_X, y: yInfo - 6, width: TABLE_W,
      font, bold, color: rgb(ink.r, ink.g, ink.b),
    });
    // drawSiteInstructions returns the y it was given when it drew nothing.
    let yCount = yInstr < yInfo - 6 ? yInstr - 8 : yInfo - 4;
    p.drawText(`${students.length} student${students.length === 1 ? '' : 's'} on this roster`, { x: MARGIN_X, y: yCount, size: 10, font: bold, color: rgb(primary.r, primary.g, primary.b) });
    yCount -= 14;

    let xc = MARGIN_X;
    const headerY = yCount - 12;
    p.drawRectangle({ x: MARGIN_X, y: headerY - 6, width: TABLE_W, height: 20, color: rgb(0.96, 0.96, 0.94) });
    for (const col of COLS) { p.drawText(col.label, { x: xc + 4, y: headerY, size: 9, font: bold, color: rgb(muted.r, muted.g, muted.b) }); xc += col.width; }
    return headerY - 6;
  }

  function drawContinuationHeader(p: any): number {
    p.drawRectangle({ x: 0, y: PAGE_H - 36, width: PAGE_W, height: 36, color: rgb(primary.r, primary.g, primary.b) });
    p.drawText(orgName, { x: MARGIN_X, y: PAGE_H - 24, size: 11, font: bold, color: rgb(1, 1, 1) });
    p.drawText(`${program.curriculum ?? 'Roster'} — continued`, { x: PAGE_W - MARGIN_X - 200, y: PAGE_H - 24, size: 10, font, color: rgb(1, 1, 1) });
    const headerY = PAGE_H - 60;
    let xc = MARGIN_X;
    p.drawRectangle({ x: MARGIN_X, y: headerY - 6, width: TABLE_W, height: 20, color: rgb(0.96, 0.96, 0.94) });
    for (const col of COLS) { p.drawText(col.label, { x: xc + 4, y: headerY, size: 9, font: bold, color: rgb(muted.r, muted.g, muted.b) }); xc += col.width; }
    return headerY - 6;
  }

  let y = drawHeader(page);
  if (students.length === 0) {
    page.drawText('No students are currently enrolled in this program.', { x: MARGIN_X, y: y - 18, size: 11, font, color: rgb(muted.r, muted.g, muted.b) });
  } else {
    for (const reg of students) {
      if (y - ROW_H < FOOTER_H + 16) { page = doc.addPage([PAGE_W, PAGE_H]); pages.push(page); y = drawContinuationHeader(page); }
      const s = reg.student ?? {};
      const name = `${s.first_name ?? ''} ${s.last_name ?? ''}`.trim() || 'Unnamed';
      const grade = s.grade == null ? '' : (s.grade === 0 ? 'K' : String(s.grade));
      const homeroom = (s.homeroom_teacher ?? '').trim() || '—';

      page.drawLine({ start: { x: MARGIN_X, y: y - 0.5 }, end: { x: MARGIN_X + TABLE_W, y: y - 0.5 }, thickness: 0.5, color: rgb(border.r, border.g, border.b) });
      // Stay All Day (20261202a): on the MORNING camp the child stays for the
      // afternoon one, and both halves are marked. Same words as the screens
      // (src/lib/stayAllDay.js stayAllDayRole).
      // Shown only while THIS child's registration in the OTHER camp is still
      // live and on its roster - a cancelled, refunded or moved half must not
      // leave "stays for the afternoon camp" on the morning sheet (twin of
      // src/lib/stayAllDay.js stayAllDayRole / otherHalfLive).
      type PairReg = { student_id: string; program_id: string; status: string | null; payment_status: string | null; ach_payment_state: string | null; cancelled_at: string | null };
      const pair = (reg as { student_id?: string; program_pair_id?: string | null; program_pair?: { am_program_id?: string; pm_program_id?: string; registrations?: PairReg[] } | null });
      const pp = pair.program_pair;
      const inPair = !!pair.program_pair_id && !!pp && (program.id === pp.am_program_id || program.id === pp.pm_program_id);
      const otherId = inPair ? (program.id === pp!.am_program_id ? pp!.pm_program_id : pp!.am_program_id) : null;
      const isSad = inPair && (pp!.registrations ?? []).some((r) => r.student_id === pair.student_id && r.program_id === otherId
        && !r.cancelled_at && r.status !== 'cancelled' && r.status !== 'waitlist'
        && (r.payment_status === 'paid' || r.status === 'confirmed' || r.ach_payment_state === 'processing'));
      const sadAm = isSad && pp!.am_program_id === program.id;
      // Early drop-off / late pickup goes in the dismissal cell; an org that
      // doesn't ask dismissal has no such column, so it rides on the name.
      const addonNote = (reg as { _addon_note?: string })._addon_note ?? '';
      const hasDismissalCol = COLS.some((c) => c.key === 'dismissal');
      const baseName = isSad ? `${name} (Stay All Day)` : name;
      const values: Record<string, string> = {
        name: !hasDismissalCol && addonNote ? `${baseName} - ${addonNote}` : baseName,
        grade, homeroom,
        dismissal: [sadAm ? 'Stays for the afternoon camp' : dismissalCell(s), addonNote]
          .filter((x) => x && x.trim()).join('. '),
      };
      let xc = MARGIN_X;
      for (const col of COLS) {
        // Every cell through pdfSafe: names and homerooms are free text too, and
        // one character the font cannot encode would fail the whole send.
        page.drawText(truncate(pdfSafe(values[col.key] ?? '', font), col.width, font, 9), { x: xc + 4, y: y - 13, size: 9, font, color: rgb(ink.r, ink.g, ink.b) });
        xc += col.width;
      }
      y -= ROW_H;
    }
  }
  for (let i = 0; i < pages.length; i++) {
    pages[i].drawText(`${orgName}  ·  Generated ${new Date().toLocaleDateString('en-US')}  ·  Page ${i + 1} of ${pages.length}`, { x: MARGIN_X, y: FOOTER_H, size: 8, font, color: rgb(muted.r, muted.g, muted.b) });
  }
  return await doc.save();
}

function renderEmailHtml(params: { orgName: string; primaryColor: string; program: any; location: any; partner: any; instructors: any[]; count: number; message: string; signatureHtml: string }): string {
  const { orgName, primaryColor, program, location, partner, instructors, count, message, signatureHtml } = params;
  const greeting = partner?.partner_name ? `Hello ${escapeHtml(partner.partner_name)} team,` : 'Hello,';
  const where = location?.name || '';
  const sched = escapeHtml(scheduleLabel(program));
  const timeRange = (program.start_time && program.end_time) ? `${fmtTime(program.start_time)}–${fmtTime(program.end_time)}` : '';
  const instructorBlock = instructors.length === 0
    ? '<p style="margin:8px 0;font-size:13px;color:#6b6b6b;"><em>Instructor not yet assigned — we\'ll follow up once confirmed.</em></p>'
    : instructors.map((i: any) => `<p style="margin:4px 0;font-size:13px;color:#1a1a1a;"><strong>Instructor:</strong> ${escapeHtml(i.name || '—')}</p>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8" /></head>
<body style="margin:0;padding:24px;background:#f5f4ec;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:${INK};">
  <div style="max-width:600px;margin:0 auto;background:#fff;border:1px solid ${BORDER};border-radius:10px;overflow:hidden;">
    <div style="background:${primaryColor};color:#fff;padding:18px 24px;">
      <div style="font-size:11px;letter-spacing:1px;text-transform:uppercase;opacity:0.85;">Afterschool roster</div>
      <div style="font-size:18px;font-weight:700;margin-top:4px;">${escapeHtml(program.curriculum ?? 'Program')}</div>
    </div>
    <div style="padding:22px 24px;">
      <p style="margin:0 0 12px;font-size:14px;">${greeting}</p>
      <p style="margin:0 0 12px;font-size:14px;line-height:1.5;">Please find attached the roster for <strong>${escapeHtml(program.curriculum ?? '')}</strong>${where ? ` at <strong>${escapeHtml(where)}</strong>` : ''}, ${sched}${timeRange ? ` (${escapeHtml(timeRange)})` : ''}.</p>
      <p style="margin:0 0 14px;font-size:14px;">Enrolled: <strong>${count}</strong></p>
      <div style="margin:14px 0;padding:12px 14px;background:#FBFBFB;border:1px solid ${BORDER};border-radius:6px;">${instructorBlock}</div>
      ${message ? `<div style="margin:14px 0;padding:12px 14px;background:#FBFBFB;border-left:3px solid ${primaryColor};border-radius:4px;font-size:13px;line-height:1.5;color:#1a1a1a;white-space:pre-wrap;">${escapeHtml(message)}</div>` : ''}
      <p style="margin:18px 0 0;font-size:13px;color:${MUTED};line-height:1.5;">If anything looks off — names missing, dates wrong — just reply and we'll sort it.</p>
      ${signatureHtml || `<p style="margin:14px 0 0;font-size:13px;color:${INK};">— ${escapeHtml(orgName)}</p>`}
    </div>
  </div>
</body></html>`;
}

function renderEmailText(params: { orgName: string; program: any; location: any; partner: any; instructors: any[]; count: number; message: string }): string {
  const { orgName, program, location, partner, instructors, count, message } = params;
  const where = location?.name || '';
  const greeting = partner?.partner_name ? `Hello ${partner.partner_name} team,` : 'Hello,';
  const timeRange = (program.start_time && program.end_time) ? `${fmtTime(program.start_time)}–${fmtTime(program.end_time)}` : '';
  const instructorLines = instructors.length === 0 ? 'Instructor: not yet assigned' : instructors.map((i: any) => `Instructor: ${i.name || '—'}`).join('\n');
  return [
    greeting, '',
    `Please find attached the roster for ${program.curriculum ?? ''}${where ? ` at ${where}` : ''}, ${scheduleLabel(program)}${timeRange ? ` (${timeRange})` : ''}.`, '',
    `Enrolled: ${count}`, '', instructorLines, '',
    message ? `Note: ${message}` : '', '',
    `If anything looks off, just reply and we'll sort it.`, '', `— ${orgName}`,
  ].filter((l) => l !== undefined).join('\n');
}
