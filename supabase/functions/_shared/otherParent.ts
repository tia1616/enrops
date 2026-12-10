// otherParent — the emails behind the other parent's own login (20261210a).
//
//   sendOtherParentInvites      "Ana gave you access to Mia's classes"
//   sendRegisteredInvites       the same, for invites asked for at checkout: called
//                               once those registrations are PAID, never before
//   sendCareChanged             "Ana updated pickup for Mia" to everyone else who
//                               can see that child
//
// WHO MAY BE INVITED is decided in the database (invite_student_parent, or
// create-registration for a checkout). This file only sends and stamps. An invite
// is dead until sent_at is set: claim_parent_record ignores it, so a checkout that
// is never paid gives nobody access.
//
// Nothing here throws into a caller that is taking money.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { loadOrgBrand, formatFromAddress, renderSignatureBlock, OrgBrand } from './orgBrand.ts';
import { renderPlatformFooterHtml } from './platformFooter.ts';
import { isEmailAllowed } from './emailGuard.ts';
import { logTransactionalSend, formatSendError, SendSource } from './sendLog.ts';

const SITE = () => (Deno.env.get('PUBLIC_SITE_URL') ?? 'https://enrops.com').replace(/\/+$/, '');

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** "Mia", "Mia and Leo", "Mia, Leo and Sam" */
export function nameList(names: string[]): string {
  const n = [...new Set(names.map((x) => String(x ?? '').trim()).filter(Boolean))];
  if (n.length === 0) return 'your child';
  if (n.length === 1) return n[0];
  return `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}

/** "Mia's", "James'" is avoided: "James's" reads fine and is never wrong. */
export function possessive(name: string): string {
  return `${name}'s`;
}

export function inviteCopy(args: { inviter: string; children: string[]; orgName: string; email: string }) {
  const kids = nameList(args.children);
  const inviter = args.inviter.trim() || 'Your family';
  return {
    subject: `${inviter} gave you access to ${possessive(kids)} classes`,
    heading: 'Your own parent login',
    paragraphs: [
      `${inviter} added you as a parent for ${kids} with ${args.orgName}.`,
      `With your own login you can see ${possessive(kids)} classes, change who picks them up, and sign them up for more. Your payments stay separate.`,
    ],
    button: 'Sign in',
    note: `Sign in with this email address (${args.email}) and we'll email you a link. No password needed.`,
    after: "Not expecting this? You can ignore it and nothing will happen.",
  };
}

export function careChangedCopy(args: { by: string; child: string }) {
  const by = args.by.trim() || 'The other parent';
  return {
    subject: `${by} updated pickup for ${args.child}`,
    heading: 'Pickup was updated',
    paragraphs: [`${by} just changed how ${args.child} leaves class or who can pick them up. Please check that it looks right to you.`],
    button: 'See pickup details',
    note: '',
    after: '',
  };
}

type Copy = ReturnType<typeof inviteCopy>;

function html(brand: OrgBrand, firstName: string, copy: Copy, url: string, footer: boolean): string {
  const logo = brand.logo_url
    ? `<img src="${esc(brand.logo_url)}" alt="${esc(brand.org_name)}" style="max-height:40px;margin-bottom:8px;">`
    : `<div style="color:${brand.accent_color};font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;">${esc(brand.org_name)}</div>`;
  const p = (t: string, size = 15, color = '#1a1a1a') =>
    `<p style="margin:0 0 16px;font-size:${size}px;color:${color};line-height:1.6;">${esc(t)}</p>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:${brand.page_bg_color};font-family:${brand.font_family};">
<div style="max-width:500px;margin:40px auto;background:#fff;border-radius:8px;overflow:hidden;">
  <div style="background:${brand.primary_color};padding:32px 28px;text-align:center;">
    ${logo}<h1 style="color:#fff;margin:8px 0 0;font-size:22px;font-weight:700;">${esc(copy.heading)}</h1>
  </div>
  <div style="padding:28px;">
    ${p(`Hi ${firstName || 'there'},`)}
    ${copy.paragraphs.map((t) => p(t)).join('')}
    <div style="text-align:center;margin:28px 0;">
      <a href="${esc(url)}" style="display:inline-block;background:${brand.primary_color};color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-size:15px;font-weight:700;">${esc(copy.button)}</a>
    </div>
    ${copy.note ? p(copy.note, 13, '#6b6b6b') : ''}
    ${copy.after ? p(copy.after, 13, '#6b6b6b') : ''}
    ${renderSignatureBlock(brand)}
    ${footer ? `<div style="text-align:center;margin-top:20px;">${renderPlatformFooterHtml('parentPortal')}</div>` : ''}
  </div>
</div></body></html>`;
}

export const siteUrl = SITE;
export { send as sendFamilyPortalEmail };

/** `footer: false` for an instructor: the enrops line is for families and partners. */
async function send(admin: SupabaseClient, brand: OrgBrand, args: {
  to: string; firstName: string; copy: Copy; url: string; source: SendSource; contextKey: string; parentId?: string | null;
  footer?: boolean;
}): Promise<{ ok: true } | { ok: false; error: string; suppressed?: boolean }> {
  if (!isEmailAllowed(args.to)) return { ok: false, error: 'suppressed by staging email allowlist', suppressed: true };
  let outcome: { ok: true; id: string | null } | { ok: false; error: string };
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      // A checkout may be waiting on a pickup email. An invite is never cut short:
      // one that arrived but looked failed would be a login that does not work.
      signal: args.source === 'other_parent_invite' ? undefined : AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${Deno.env.get('RESEND_API_KEY')}` },
      body: JSON.stringify({
        from: formatFromAddress(brand),
        to: args.to,
        // never reply_to: it falls back to an enrops address
        reply_to: brand.tenant_reply_to ?? undefined,
        subject: args.copy.subject,
        html: html(brand, args.firstName, args.copy, args.url, args.footer !== false),
        tags: [{ name: 'type', value: args.source }],
      }),
    });
    outcome = resp.ok
      ? { ok: true, id: ((await resp.json().catch(() => ({}))) as { id?: string })?.id ?? null }
      : { ok: false, error: formatSendError(resp.status, await resp.text()) };
  } catch (e) {
    outcome = { ok: false, error: formatSendError(undefined, (e as Error).message) };
  }
  await logTransactionalSend(admin, {
    organizationId: brand.org_id, source: args.source, contextKey: args.contextKey,
    email: args.to, parentId: args.parentId ?? null, subject: args.copy.subject, send: outcome,
  });
  return outcome.ok ? { ok: true } : { ok: false, error: outcome.error };
}

async function loginUrl(admin: SupabaseClient, orgId: string, path = 'dashboard'): Promise<string> {
  const { data } = await admin.from('organizations').select('slug').eq('id', orgId).maybeSingle();
  const slug = (data as { slug?: string } | null)?.slug;
  if (!slug) return SITE();
  return `${SITE()}/${slug}/login?next=${encodeURIComponent(`/${slug}/${path}`)}`;
}

interface InviteRow {
  id: string; student_id: string; organization_id: string; invited_email: string;
  invited_first_name: string; invited_last_name: string; invited_by_parent_id: string | null;
  sent_at: string | null; accepted_at: string | null; removed_at: string | null;
}

/**
 * Email these invites, one email per (business, address) however many children.
 * The stamp is taken BEFORE the send, filtered on the value we read, so two
 * callers at once (a Stripe retry) cannot both send. A send that fails puts it
 * back, which also keeps the invite from being usable.
 */
export async function sendOtherParentInvites(admin: SupabaseClient, ids: string[]):
  Promise<{ sent: number; failed: number; suppressed: number; ids: string[] }> {
  const out = { sent: 0, failed: 0, suppressed: 0, ids: [] as string[] }; // ids: the invites that went out
  if (!ids.length) return out;
  const { data, error } = await admin.from('student_parents').select('*').in('id', ids)
    .is('removed_at', null).is('accepted_at', null);
  if (error) throw new Error(`invite read: ${error.message}`);

  const groups = new Map<string, InviteRow[]>();
  for (const r of (data ?? []) as InviteRow[]) {
    const now = new Date().toISOString();
    let q = admin.from('student_parents').update({ sent_at: now }).eq('id', r.id)
      .is('removed_at', null).is('accepted_at', null);
    q = r.sent_at ? q.eq('sent_at', r.sent_at) : q.is('sent_at', null);
    const { data: won, error: wErr } = await q.select('id');
    // Skip this one, not the rest: the ones already stamped still need emailing.
    if (wErr) { out.failed++; console.error('[otherParent] invite not stamped', r.id, wErr.message); continue; }
    if (!won?.length) continue;
    const key = `${r.organization_id}|${r.invited_email}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }

  for (const rows of groups.values()) {
    const first = rows[0];
    let result: Awaited<ReturnType<typeof send>>;
    try {
      const [brand, kids, inviter, url] = await Promise.all([
        loadOrgBrand(admin, first.organization_id),
        admin.from('students').select('first_name').in('id', rows.map((r) => r.student_id)),
        first.invited_by_parent_id
          ? admin.from('parents').select('first_name').eq('id', first.invited_by_parent_id).maybeSingle()
          : Promise.resolve({ data: null }),
        loginUrl(admin, first.organization_id),
      ]);
      const copy = inviteCopy({
        inviter: String((inviter.data as { first_name?: string } | null)?.first_name ?? ''),
        children: ((kids.data ?? []) as Array<{ first_name: string }>).map((k) => k.first_name),
        orgName: brand.org_name,
        email: first.invited_email,
      });
      result = await send(admin, brand, {
        to: first.invited_email, firstName: first.invited_first_name, copy, url,
        source: 'other_parent_invite', contextKey: `invite:${first.id}`,
      });
    } catch (e) {
      result = { ok: false, error: (e as Error).message };
    }
    if (result.ok) { out.sent++; out.ids.push(...rows.map((r) => r.id)); continue; }
    if (result.suppressed) out.suppressed++; else out.failed++;
    console.error('[otherParent] invite not sent', first.id, result.error);
    for (const r of rows) {
      await admin.from('student_parents').update({ sent_at: r.sent_at }).eq('id', r.id).is('accepted_at', null);
    }
  }
  return out;
}

/** Invites asked for at checkout, once these registrations are confirmed. Never throws. */
export async function sendRegisteredInvites(admin: SupabaseClient, registrationIds: string[]): Promise<void> {
  try {
    const { data, error } = await admin.from('student_parents').select('id, registrations!inner(status)')
      .in('registration_id', registrationIds).eq('registrations.status', 'confirmed')
      .is('sent_at', null).is('removed_at', null);
    if (error) throw new Error(error.message);
    await sendOtherParentInvites(admin, ((data ?? []) as Array<{ id: string }>).map((r) => r.id));
  } catch (e) {
    console.error('[otherParent] checkout invites failed:', (e as Error).message);
  }
}

/** Tell everyone ELSE who can see this child that pickup changed. */
export async function sendCareChanged(admin: SupabaseClient, args: { studentId: string; byParentId: string }):
  Promise<{ sent: number }> {
  const { data: kid, error } = await admin.from('students')
    .select('first_name, parent_id, organization_id, dismissal_method, aftercare_provider')
    .eq('id', args.studentId).maybeSingle();
  if (error) throw new Error(`child read: ${error.message}`);
  if (!kid?.organization_id) return { sent: 0 };
  const { data: links, error: lErr } = await admin.from('student_parents').select('parent_id')
    .eq('student_id', args.studentId).not('accepted_at', 'is', null).is('removed_at', null);
  if (lErr) throw new Error(`link read: ${lErr.message}`);
  // No other parent: nobody to tell. The ordinary family, so it is checked first.
  if (!links?.length) return { sent: 0 };
  const ids = [...new Set([kid.parent_id, ...links.map((l: { parent_id: string }) => l.parent_id)])]
    .filter((x): x is string => !!x && x !== args.byParentId);
  if (!ids.length) return { sent: 0 };

  // A browser asks for this email, so nobody is told the same thing twice in an
  // hour. `state` is how pickup stands now. Only a change that leaves pickup just
  // as this person was last told, within the hour, is held back.
  const { data: pickups, error: cErr } = await admin.from('student_contacts')
    .select('first_name, last_name, phone').eq('student_id', args.studentId)
    .eq('role', 'authorized_pickup').order('first_name').order('last_name').order('id');
  if (cErr) throw new Error(`pickup read: ${cErr.message}`);
  const bytes = new TextEncoder().encode(JSON.stringify([
    kid.dismissal_method || null, kid.aftercare_provider || null,
    (pickups ?? []).map((c: Record<string, unknown>) => [c.first_name || '', c.last_name || '', c.phone || '']),
  ]));
  const state = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  const { data: people, error: pErr } = await admin.from('parents')
    .select('id, first_name, email').in('id', [...ids, args.byParentId]);
  if (pErr) throw new Error(`parent read: ${pErr.message}`);
  const by = (people ?? []).find((p: { id: string }) => p.id === args.byParentId)?.first_name ?? '';
  const brand = await loadOrgBrand(admin, kid.organization_id);
  const url = await loginUrl(admin, kid.organization_id, `dashboard/child/${args.studentId}`);
  let sent = 0;
  for (const p of people ?? []) {
    if (p.id === args.byParentId || !p.email || String(p.email).toLowerCase().endsWith('@import.local')) continue;
    const { data: last } = await admin.from('automation_run_recipients').select('context_key')
      .eq('organization_id', kid.organization_id).eq('source', 'pickup_changed').eq('status', 'sent')
      .like('context_key', `pickup:${args.studentId}:${p.id}:%`)
      .gte('sent_at', new Date(Date.now() - 3_600_000).toISOString())
      .order('sent_at', { ascending: false }).limit(1).maybeSingle();
    if ((last as { context_key?: string } | null)?.context_key?.split(':')[3] === state) continue;
    const r = await send(admin, brand, {
      to: p.email, firstName: p.first_name ?? '', copy: careChangedCopy({ by, child: kid.first_name }), url,
      source: 'pickup_changed', contextKey: `pickup:${args.studentId}:${p.id}:${state}:${Date.now()}`, parentId: p.id,
    });
    if (r.ok) sent++;
  }
  return { sent };
}
