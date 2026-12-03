// A sign-in link that an email scanner can't use up (2026-12-03).
//
// WHY: a magic link is one-time. Microsoft 365 (most school districts) opens
// every link in an email to scan it, before the person sees it. Proven on prod
// 2026-12-03 for Hiteon's Marti: a HEAD from 104.47.55.126 (Exchange Online
// Protection), then a GET from 66.154.176.64 that SIGNED IN at 15:57:47 and used
// the token, then her own click 13 seconds later got "Email link is invalid or
// has expired" (auth log 403, One-time token not found).
//
// The fix (Supabase's own advice for email prefetching): the email links to
// OUR page, /auth/continue, carrying the token's hash. That page only signs in
// when the person taps "Sign in" (supabase.auth.verifyOtp). A scanner loads
// the page and never taps, so the token is still there for the person.
//
// The origin is taken from the action link's redirect_to, which the auth
// server has ALREADY checked against the allowed-redirect list (an unknown one
// falls back to the site URL). So this never sends a token to a site the auth
// server would not have sent it to.

const TYPES = new Set(["magiclink", "signup", "invite", "recovery", "email"]);

/**
 * `${origin}/auth/continue?token_hash=..&type=..&next=<path>` from
 * generateLink()'s action_link and hashed_token, or null when either can't be
 * read (the caller then keeps the action link, as before).
 */
export function scannerSafeLink(actionLink: string | null | undefined, hashedToken: string | null | undefined, type: string): string | null {
  if (!actionLink || !hashedToken || !TYPES.has(type)) return null;
  let redirect: URL;
  try {
    const action = new URL(actionLink);
    const to = action.searchParams.get("redirect_to");
    if (!to) return null;
    redirect = new URL(to);
  } catch {
    return null;
  }
  if (redirect.protocol !== "https:" && !(redirect.protocol === "http:" && redirect.hostname === "localhost")) return null;
  const next = `${redirect.pathname || "/"}${redirect.search}${redirect.hash}`;
  const q = new URLSearchParams({ token_hash: hashedToken, type, next });
  return `${redirect.origin}/auth/continue?${q.toString()}`;
}
