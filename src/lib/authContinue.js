// /auth/continue (2026-12-03): the page a sign-in email links to, so an email
// scanner can't use up the one-time link (supabase/functions/_shared/scannerSafeLink.ts).

// Keep in step with TYPES in supabase/functions/_shared/scannerSafeLink.ts: a type
// the email sends but this page refuses shows "expired" to the person.
const TYPES = new Set(["magiclink", "signup", "invite", "recovery", "email"]);

/** Where to go after signing in: a path on this site only, else "/". */
export function safeNextPath(next) {
  const s = typeof next === "string" ? next.trim() : "";
  if (!s.startsWith("/") || s.startsWith("//") || s.startsWith("/\\") || /[\u0000-\u001f]/.test(s)) return "/";
  return s;
}

/** { tokenHash, type, next } from the page's query string; tokenHash null when unusable. */
export function readContinueParams(search) {
  const p = new URLSearchParams(search || "");
  const tokenHash = (p.get("token_hash") || "").trim();
  const type = p.get("type") || "magiclink";
  return {
    tokenHash: tokenHash && TYPES.has(type) ? tokenHash : null,
    type: TYPES.has(type) ? type : "magiclink",
    next: safeNextPath(p.get("next")),
  };
}
