import React, { useState } from 'react';
import { supabase } from '../lib/supabase.js';

// THE FIRST STEP OF CHECKOUT FOR A FAMILY WHO IS NOT SIGNED IN (2026-12-04).
//
// They type their email. auth-send-magic-link (context 'checkout') answers:
//   * recognized: false - a new family (or one with no children here). They go
//     straight on to ordinary checkout, no code: onGuest(email).
//   * recognized: true - a family this business already has children for. We
//     have emailed them a code. Typing it signs them in, and the page fills in
//     their saved children for them to check and update. Skip is always there and
//     gives ordinary checkout, exactly as before.
//
// Shop Pay's pattern: recognize the email, offer a code, never require it.
//
// A CODE, not a link: a link opens a NEW tab, and the cart lives in this tab's
// sessionStorage, so a family who tapped it would arrive signed in with an empty
// cart. Its length is a per-project auth setting (8 on staging), so 6-10 digits
// are accepted.
//
// If the check itself fails (offline, a server error), the family is NOT stuck:
// they carry on as a guest, which is how every checkout worked before this.
//
// On a successful code the session lands through supabase-js, AuthContext hears
// it, and the wizard takes over - this component only has to report it.
const codeLooksRight = (digits) => /^\d{6,10}$/.test(digits);

export default function CheckoutEmailCode({ org, initialEmail = '', onSignedIn = () => {}, onGuest = () => {} }) {
  const [email, setEmail] = useState(initialEmail);
  const [sentTo, setSentTo] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [resent, setResent] = useState(false);

  const cleanEmail = email.trim().toLowerCase();
  const emailLooksRight = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail);

  async function checkEmail(e) {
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
      if (data?.recognized) {
        setSentTo(cleanEmail);
        setCode('');
        setResent(false);
      } else {
        onGuest(cleanEmail);
      }
    } catch (err) {
      // Never a dead end: carry on as a guest.
      console.warn('[checkout email] recognition check failed, continuing as a guest:', err?.message);
      onGuest(cleanEmail);
    } finally {
      setBusy(false);
    }
  }

  async function resendCode() {
    if (busy || !sentTo) return;
    setBusy(true);
    setError('');
    try {
      const { data, error: fnErr } = await supabase.functions.invoke('auth-send-magic-link', {
        body: { email: sentTo, context: 'checkout', org_id: org?.id },
      });
      if (fnErr) throw fnErr;
      if (data?.error) throw new Error(data.error);
      setResent(true);
      setCode('');
    } catch (err) {
      setError('We could not send a new code just now. Try again, or skip and type the details in.');
      console.warn('[checkout email] resend failed:', err?.message);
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
      // dashboard does on sign-in. A failure here is not fatal: the page and
      // create-registration both make the same call.
      const { error: claimErr } = await supabase.rpc('claim_parent_record');
      if (claimErr) console.warn('[checkout email] claim_parent_record:', claimErr.message);
      onSignedIn(data?.session ?? null);
    } catch (err) {
      setError('That code did not work. Check the newest email from us, send a new code, or skip.');
      console.warn('[checkout email] verify failed:', err?.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-2xl border-2 border-j2s-purple/20 bg-white p-6" data-reg-field="checkout_email">
      {!sentTo ? (
        <>
          <h2 className="font-titan text-2xl text-j2s-ink">Let's start with your email</h2>
          <p className="mt-2 text-j2s-ink/70">
            We'll send your receipt and updates here.
          </p>
          <form onSubmit={checkEmail} className="mt-5 grid gap-3 sm:grid-cols-[1fr_auto]">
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
              {busy ? 'One moment…' : 'Continue'}
            </button>
          </form>
        </>
      ) : (
        <>
          <h2 className="font-titan text-2xl text-j2s-ink">Welcome back!</h2>
          <p className="mt-2 text-j2s-ink/70">
            We've emailed a code to <strong>{sentTo}</strong>. Enter it and we'll fill in your
            children's details from last time, so you only change what's new.
          </p>
          <form onSubmit={verify} className="mt-5">
            <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
              <label className="sr-only" htmlFor="checkout-code">Code from the email</label>
              <input
                id="checkout-code"
                className={`input-field ${code ? 'tracking-[0.4em]' : ''}`}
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
            {/* "Use the newest", not "we sent a new one": a second request within
                30 seconds is not re-sent (the earlier code still works), so the
                sentence must be true either way. */}
            <p className="mt-2 text-sm text-j2s-ink/60">
              It can take a minute to arrive.{resent && ' If more than one email arrives, use the newest.'}
            </p>
            {/* Skip is a real button, not a footnote link: the code is optional,
                and a family who can't reach that inbox right now must see the
                way on at a glance (missed in Jessica's staging walk-through). */}
            <button
              type="button"
              className="mt-4 w-full rounded-xl border-2 border-j2s-purple/30 px-4 py-3 font-semibold text-j2s-purple hover:bg-j2s-purple-soft/30 sm:w-auto"
              onClick={() => onGuest(sentTo, { recognized: true })}
              disabled={busy}
            >
              Skip the code, I'll type the details in
            </button>
            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-sm">
              <button type="button" className="font-semibold text-j2s-purple hover:underline" onClick={resendCode} disabled={busy}>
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
        </>
      )}

      {error && <p className="error-text mt-3" role="alert">{error}</p>}
    </div>
  );
}
