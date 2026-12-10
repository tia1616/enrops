// A child's OTHER parent gets the same class emails. Pure, so it is tested
// without a database (otherParentCopies.test.ts).
//
// WHICH EMAILS: an entry gets copies only if its resolver filled in `children`.
// Welcome, check-ins, recaps, no-school days and class photos do. Receipts,
// payment reminders, unfinished signups, birthdays and review asks do not: those
// are the account holder's own business.

import { formatChildNameList } from "../_shared/childNameList.ts";
import type { PriorSend } from "./sendLedger.ts";

/**
 * The other parent's email goes out with the first parent's, or within this long
 * after it. Without a limit, the day this shipped (or the day a family adds a
 * second parent) would send "your first class is coming up" about a class the
 * first parent heard about weeks ago. 36 hours lets the next daily run finish a
 * run that was cut off.
 */
export const COPY_WINDOW_MS = 36 * 60 * 60 * 1000;

export interface ChildRef { id: string; first_name: string | null }

export interface OtherParent {
  student_id: string;
  email: string;
  first_name: string | null;
  parent_id: string | null;
  can_sign_in: boolean;
}

export interface CopyableEntry {
  context_key: string;
  parent_id: string | null;
  parent_email: string;
  parent_first_name: string | null;
  child_first_name: string | null;
  children?: ChildRef[];
  copy_of?: string;
}

const norm = (email: string) => (email ?? "").trim().toLowerCase();

/** The ledger key for a copy. Hashed: ledger keys travel in URLs, addresses must not. */
export async function copyContextKey(baseKey: string, email: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(norm(email)));
  const hex = [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${baseKey}:other:${hex}`;
}

// What the email is ABOUT, with the family taken out, plus who it names. Two
// entries that agree on this and on the address are the same email twice: both
// parents each registered a child in the class, say.
function signature(e: CopyableEntry, email: string): string {
  const about = e.context_key.replace(/:(parent|student):[^:]+/g, "");
  return `${about}|${norm(email)}|${(e.child_first_name ?? "").trim().toLowerCase()}`;
}

/** Every copy these entries could produce. `copiesDue` decides which go now. */
export async function buildOtherParentCopies<T extends CopyableEntry>(
  entries: T[],
  others: OtherParent[],
  opts: { signInOnly?: boolean } = {},
): Promise<T[]> {
  const byStudent = new Map<string, OtherParent[]>();
  for (const o of others) {
    if (opts.signInOnly && !o.can_sign_in) continue;
    const list = byStudent.get(o.student_id) ?? [];
    list.push(o);
    byStudent.set(o.student_id, list);
  }
  const seen = new Set(entries.map((e) => signature(e, e.parent_email)));
  const out: T[] = [];
  // Sorted, so when two families' entries would send one adult the same email,
  // the same entry always wins and every run writes the same ledger key.
  const inOrder = [...entries].sort((x, y) => (x.context_key < y.context_key ? -1 : 1));
  for (const e of inOrder) {
    // Only the children THIS adult is on file for: siblings can share one parent
    // and not the other, and an email must never name a child to a stranger.
    const byEmail = new Map<string, { who: OtherParent; names: string[] }>();
    for (const c of e.children ?? []) {
      for (const o of byStudent.get(c.id) ?? []) {
        const email = norm(o.email);
        if (!email || email === norm(e.parent_email)) continue;
        let g = byEmail.get(email);
        if (!g) { g = { who: o, names: [] }; byEmail.set(email, g); }
        const name = c.first_name?.trim();
        if (name && !g.names.includes(name)) g.names.push(name);
      }
    }
    for (const [email, { who, names }] of byEmail) {
      const copy: T = {
        ...e,
        context_key: await copyContextKey(e.context_key, email),
        parent_id: who.parent_id,
        parent_email: email,
        parent_first_name: who.first_name,
        // An email that names no child (no-school days) still names none.
        child_first_name: e.child_first_name === null ? null : formatChildNameList(names) || null,
        copy_of: e.context_key,
      };
      const sig = signature({ ...copy, context_key: e.context_key }, email);
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(copy);
    }
  }
  return out;
}

/**
 * Why this person is getting it, in the footer of every copy. A family typed
 * their address in and nothing has proved it is theirs, so a stranger needs a
 * way to say so.
 */
export function copyWhyLine(e: CopyableEntry): string {
  if (!e.copy_of) return "";
  const who = e.child_first_name?.trim();
  return `You're getting this because you're listed as a parent or guardian${who ? ` for ${who}` : ""}. Not you? Reply and let us know.`;
}

/** Copies that may go now: see COPY_WINDOW_MS. One already in the ledger stays, so a failed one can retry. */
export function copiesDue<T extends CopyableEntry>(
  copies: T[],
  prior: Map<string, PriorSend>,
  nowMs: number = Date.now(),
): T[] {
  return copies.filter((c) => {
    if (prior.has(c.context_key)) return true;
    const base = c.copy_of ? prior.get(c.copy_of) : undefined;
    if (!base || base.status === "failed") return true;
    // Anything else that is not a send (skipped_throttle) was held back on
    // purpose, so the copy is held back with it.
    if (base.status !== "sent") return false;
    const at = base.sentAt ? Date.parse(base.sentAt) : NaN;
    return Number.isFinite(at) && nowMs - at <= COPY_WINDOW_MS;
  });
}
