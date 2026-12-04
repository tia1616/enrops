// /auth/continue?token_hash=..&type=..&next=/partner (2026-12-03)
//
// Every sign-in email links here instead of straight to the auth server. The
// link is one-time, and school email security (Microsoft 365) opens every link
// to scan it before the person does, which used the link up (Hiteon, prod,
// 2026-12-03). A scanner loads this page but never taps the button, so the
// sign-in happens only when the person taps "Sign in".
//
// Before the button works, the newest app takes over (lib/freshApp.js): the
// page after sign-in must not be an old copy of the app the browser kept
// (Dec 4: two school contacts landed in an app from before the partner portal).
// Taking over may reload this page; nothing is signed in yet, so that is safe.

import { useEffect, useState } from "react";
import { supabase } from "../../lib/supabase.js";
import { readContinueParams } from "../../lib/authContinue.js";
import { activateWaitingApp, takeoverSettled } from "../../lib/freshApp.js";
import EnropsWordmark from "../../components/EnropsWordmark.jsx";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";
const MUTED = "#6b6b6b";

export default function AuthContinue() {
  const [{ tokenHash, type, next }] = useState(() => readContinueParams(window.location.search));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(!tokenHash);
  const [ready, setReady] = useState(false);

  // Only the app update runs on load. Signing in stays in signIn(), on a tap:
  // a scanner loads this page too.
  useEffect(() => {
    let live = true;
    activateWaitingApp().then(() => { if (live) setReady(true); });
    return () => { live = false; };
  }, []);

  async function signIn() {
    if (busy || !ready || !tokenHash) return;
    setBusy(true);
    // A slow takeover that is still on its way would reload this page mid
    // sign-in; let it land first (it reloads before the link is used).
    await takeoverSettled();
    let error;
    try {
      ({ error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type }));
    } catch (e) {
      error = e; // e.g. the network dropped: show the way forward, never a stuck button
    }
    if (error) {
      setFailed(true);
      setBusy(false);
      return;
    }
    // A full load, so every page reads the new session from the start.
    window.location.replace(next);
  }

  return (
    <main style={{ minHeight: "100vh", background: "#FBFBFB", display: "flex", alignItems: "center", justifyContent: "center", padding: 16, fontFamily: "'Poppins', system-ui, sans-serif" }}>
      <div style={{ width: "100%", maxWidth: 400, background: "#fff", borderRadius: 16, boxShadow: "0 2px 12px rgba(0,0,0,0.08)", padding: "28px 24px", textAlign: "center" }}>
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 20 }}>
          <EnropsWordmark height={28} />
        </div>
        {failed ? (
          <>
            <h1 style={{ margin: "0 0 8px", color: PURPLE, fontSize: 20, fontWeight: 700 }}>This link has expired</h1>
            <p style={{ margin: "0 0 20px", color: MUTED, fontSize: 14, lineHeight: 1.5 }}>
              Sign-in links work once and for a limited time. Ask for a new one and use it from the newest email.
            </p>
            <a href={next} style={{ display: "inline-block", padding: "12px 24px", background: BRIGHT, color: "#fff", borderRadius: 8, fontSize: 15, fontWeight: 600, textDecoration: "none" }}>
              Get a new link
            </a>
          </>
        ) : (
          <>
            <h1 style={{ margin: "0 0 8px", color: PURPLE, fontSize: 20, fontWeight: 700 }}>Sign in</h1>
            <p style={{ margin: "0 0 20px", color: MUTED, fontSize: 14, lineHeight: 1.5 }}>Tap the button to finish signing in.</p>
            <button
              type="button" onClick={signIn} disabled={busy || !ready}
              style={{ width: "100%", padding: "13px 24px", background: BRIGHT, color: "#fff", border: "none", borderRadius: 8, fontSize: 15, fontWeight: 600, fontFamily: "inherit", cursor: busy || !ready ? "default" : "pointer", opacity: busy || !ready ? 0.7 : 1 }}
            >
              {busy ? "Signing in…" : ready ? "Sign in" : "One moment…"}
            </button>
          </>
        )}
      </div>
    </main>
  );
}
