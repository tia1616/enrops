import React, { useState } from 'react';
import { supabase } from '../lib/supabase.js';

// "FIRST, CONFIRM YOUR EMAIL" - the start of every registration (2026-12-01).
//
// A numeric CODE, not a link. Its length is a per-project auth setting (8 on
// staging), so 6-10 digits are accepted rather than assuming one length. A link opens a new tab, and the cart lives in this
// tab's sessionStorage, so a family who tapped it would arrive signed in with an
// empty cart. The code is typed into the page they already have open.
//
// Same for every family, new or returning, which is what keeps it from telling a
// stranger whether an address belongs to a family here: auth-send-magic-link
// (context 'checkout') answers { sent: true } either way, and this screen says
// the same thing either way.
//
// On success the session lands through supabase-js, AuthContext hears it, and the
// wizard takes over from there - this component only has to report it.
const codeLooksRight = (digits) => /^\d{6,10}$/.test(digits);

export default function CheckoutEmailCode({ org, initialEmail = '', onSignedIn = () => {} }) {
  const [email, setEmail] = useState(initialEmail);
  const [sentTo, setSentTo] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [resent, setResent] = useState(false);

  const cleanEmail = email.trim().toLowerCase();
  const emailLooksRight = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail);

  async function sendCode(e) {
    e?.preventDefault?.();
    if (!emailLooksRight || busy) return;
    setBusy(true);
    setError('');
    try {
      const { data, error: fnErr } = await supabase.functions.invoke('auth-send-magic-link', {
        body: { email: cleanEmail, context: 'checkout', org_id: org?.id },
      });
      if (fnErr) throw fnErr;
      if (data?.error) throw new Error(data.error);
      if (sentTo === cleanEmail) setResent(true);
      setSentTo(cleanEmail);
      setCode('');
    } catch (err) {
      setError('We could not send a code just now. Check the email address and try again.');
      console.warn('[checkout code] send failed:', err?.message);
    } finally {
      setBusy(false);
    }
  }

  async function verify(e) {
    e?.preventDefault?.();
    const token = code.replace(/\D/g, '');
    if (!codeLooksRight(token) || busy) return;
    setBusy(true);
    setError('');
    try {
      const { data, error: vErr } = await supabase.auth.verifyOtp({ email: sentTo, token, type: 'email' });
      if (vErr) throw vErr;
      // Link this login to the family's existing record, exactly as the family
      // dashboard does on sign-in. Harmless for a new family (returns null), and
      // a failure here is not fatal: create-registration makes the same call.
      const { error: claimErr } = await supabase.rpc('claim_parent_record');
      if (claimErr) console.warn('[checkout code] claim_parent_record:', claimErr.message);
      onSignedIn(data?.session ?? null);
    } catch (err) {
      setError('That code did not work. Check the newest email from us, or send a new code.');
      console.warn('[checkout code] verify failed:', err?.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-2xl border-2 border-j2s-purple/20 bg-white p-6" data-reg-field="checkout_email">
      <h2 className="font-titan text-2xl text-j2s-ink">First, confirm your email</h2>
      <p className="mt-2 text-j2s-ink/70">
        We'll email you a code. If you've registered with {org?.name || 'us'} before, your children's details will be ready for you.
      </p>

      {!sentTo ? (
        <form onSubmit={sendCode} className="mt-5 grid gap-3 sm:grid-cols-[1fr_auto]">
          <label className="sr-only" htmlFor="checkout-email">Your email</label>
          <input
            id="checkout-email"
            type="email"
            className="input-field"
            placeholder="Your email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
          />
          <button type="submit" className="btn-j2s-primary" disabled={busy || !emailLooksRight}>
            {busy ? 'Sending…' : 'Email me a code'}
          </button>
        </form>
      ) : (
        <form onSubmit={verify} className="mt-5">
          <p className="text-sm text-j2s-ink/80">
            We sent a code to <strong>{sentTo}</strong>. It can take a minute to arrive.
            {/* "Use the newest", not "we sent a new one": a second request within
                30 seconds is not re-sent (the earlier code still works), so the
                sentence must be true either way. */}
            {resent && ' If more than one email arrives, use the newest.'}
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto]">
            <label className="sr-only" htmlFor="checkout-code">Code from the email</label>
            <input
              id="checkout-code"
              className="input-field tracking-[0.4em]"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={12}
              placeholder="Code from the email"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoFocus
            />
            <button type="submit" className="btn-j2s-primary" disabled={busy || !codeLooksRight(code.replace(/\D/g, ''))}>
              {busy ? 'Checking…' : 'Continue'}
            </button>
          </div>
          <div className="mt-3 flex flex-wrap gap-4 text-sm">
            <button type="button" className="font-semibold text-j2s-purple hover:underline" onClick={sendCode} disabled={busy}>
              Send a new code
            </button>
            <button
              type="button"
              className="font-semibold text-j2s-purple hover:underline"
              onClick={() => { setSentTo(''); setCode(''); setError(''); setResent(false); }}
              disabled={busy}
            >
              Use a different email
            </button>
          </div>
        </form>
      )}

      {error && <p className="error-text mt-3" role="alert">{error}</p>}
    </div>
  );
}
