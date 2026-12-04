import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { supabase } from '../../lib/supabase.js';
import EnropsWordmark from '../../components/EnropsWordmark.jsx';

// enrops.com home page.
//
// Per Arielle's homepage brief (2026-06-09): enrops.com is the PLATFORM entry
// point, NOT a marketing page (that's getenrops.com). SELF-SERVE launch (2026-07):
// the invite-only founding-cohort gate is retired — the page now leads with the
// free self-serve signup (/signup), log-in secondary. Positioning is "free for
// businesses" (Arielle's hard rule: never "free to start / start free / free
// trial"). Marketing-brand palette (deep purple / violet / mint), intentionally
// distinct from the app's indigo interior (Jessica's call 2026-06-09).
//
// Smart-redirect: when a signed-in user lands on '/', we route them to the
// portal that matches their role (better than the spec's generic /dashboard).
//   - org_member (admin/owner)                  -> /admin
//   - instructor (active in instructors table)  -> /:slug/instructor
//   - signed-in but neither (parent / family)   -> /j2s (parent portal)
//   - none of those, holds a host partner login -> /partner (2026-12-04)
//   - not signed in + PWA                       -> /admin/login (universal)
//   - not signed in + browser                   -> render State 1
export default function EnropsLanding({ signedOutTo = null } = {}) {
  const navigate = useNavigate();
  // Track whether we've finished the role check so we don't flash the State-1
  // card for a split second before a signed-in user's redirect lands.
  const [roleChecked, setRoleChecked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (cancelled) return;
        if (!session?.user) {
          // PWA-installed user tapped the home-screen icon while signed out.
          // The card is dead weight for them — bounce to the sign-in flow.
          // Detection: display-mode: standalone fires inside an installed PWA
          // on Android + desktop Chrome; navigator.standalone is iOS Safari.
          const inPwa =
            window.matchMedia?.('(display-mode: standalone)').matches ||
            window.navigator.standalone === true;
          const signedOutTarget = signedOutTo || (inPwa ? '/login' : null);
          if (signedOutTarget) {
            navigate(signedOutTarget, { replace: true });
            return;
          }
          setRoleChecked(true);
          return;
        }

        // Admin check first — owners and admins go to /admin even if they
        // also happen to be in the instructors table (rare but possible).
        const { data: member } = await supabase
          .from('org_members')
          .select('accepted_at')
          .eq('auth_user_id', session.user.id)
          .maybeSingle();
        if (cancelled) return;
        if (member?.accepted_at) {
          navigate('/admin', { replace: true });
          return;
        }

        // Instructor check.
        const { data: instructor } = await supabase
          .from('instructors')
          .select('id, organization_id')
          .eq('auth_user_id', session.user.id)
          .eq('is_active', true)
          .maybeSingle();
        if (cancelled) return;
        if (instructor) {
          const { data: org } = await supabase
            .from('public_org_directory')
            .select('slug')
            .eq('id', instructor.organization_id)
            .maybeSingle();
          if (cancelled) return;
          if (org?.slug) {
            navigate(`/${org.slug}/instructor`, { replace: true });
            return;
          }
        }

        // Signed in, not an admin, not an instructor: treat them as a parent and
        // send them to THEIR provider's family dashboard.
        //
        // This was parentLandingPath(), which returned defaultTenantSlug() — the
        // first key of a hardcoded map, i.e. J2S — for every parent alive, and
        // pointed at `/<slug>`, the provider's public CATALOGUE, rather than at
        // the family dashboard they actually wanted. Measured on prod
        // 2026-08-26: 192 parents resolve to a newest registration and 79 of them
        // belong to a provider that is NOT J2S. Those 79 were being handed
        // another company's storefront, and it is the same mechanism that sent
        // Jeff's instructor to a "Sign in to Journey to STEAM" page.
        //
        // Newest registration wins because a family can have registered with more
        // than one provider (4 do on prod today). The newest is the one they are
        // most likely here for, and the dashboard links onward from there.
        // nullsFirst:false matters — Postgres sorts NULLs FIRST on a descending
        // order, so a row with no registered_at would otherwise outrank every
        // real one.
        //
        // The slug comes from public_org_directory, NOT organizations. Verified
        // against prod with a real parent's own session: the directory returns 7
        // rows and `organizations` returns 0, because parents are not org
        // members. The instructor branch above lives within the same constraint.
        // BOTH ERRORS ARE CAPTURED AND LOGGED, not discarded. Every failure below
        // ends at the same place — the entry card — so without a log a real
        // parent seeing a marketing page is indistinguishable from a signed-out
        // visitor, and an RLS or grant regression on `registrations`/`parents`
        // would look exactly like "this person has no children enrolled".
        // Failing closed is right; failing closed and SILENT is how a leak or a
        // regression survives. Same shape as InstructorPortal's directory read.
        const { data: newestReg, error: regErr } = await supabase
          .from('registrations')
          .select('organization_id, registered_at, parents!inner(auth_id)')
          .eq('parents.auth_id', session.user.id)
          .order('registered_at', { ascending: false, nullsFirst: false })
          .limit(1)
          .maybeSingle();
        if (cancelled) return;
        if (regErr) {
          console.error('[EnropsLanding] parent org lookup failed', regErr);
        }
        if (newestReg?.organization_id) {
          const { data: parentOrg, error: dirErr } = await supabase
            .from('public_org_directory')
            .select('slug')
            .eq('id', newestReg.organization_id)
            .maybeSingle();
          if (cancelled) return;
          if (parentOrg?.slug) {
            navigate(`/${parentOrg.slug}/dashboard`, { replace: true });
            return;
          }
          // A registration pointing at an org the directory does not expose.
          // public_org_directory only lists orgs with status = 'active', so the
          // live cause is a PAUSED or ARCHIVED provider whose families still have
          // registrations. Zero such orgs on prod today, which is why this is
          // logged rather than given its own screen — but it is reachable the
          // moment a provider is paused, and it must not look like "no children
          // enrolled" when someone goes looking.
          console.error('[EnropsLanding] parent org not in the public directory', {
            organization_id: newestReg.organization_id,
            reason: dirErr ? 'read_failed' : 'no_active_row',
            dirErr,
          });
        }

        // A host partner (a school or parks contact a provider gave a portal
        // login). Checked last, so no provider, instructor or parent is routed
        // any differently. Without it a partner who reached this page got the
        // entry card below, whose button is provider signup: on prod, Dec 4, a
        // school office manager opening her first invite created a provider
        // account under her school's name. partner_portal_memberships also
        // links her login to her email, the same as the portal does on sign-in.
        const { data: partnerHomes, error: partnerErr } = await supabase.rpc('partner_portal_memberships');
        if (cancelled) return;
        if (partnerErr) console.error('[EnropsLanding] partner login lookup failed', partnerErr);
        if (partnerHomes?.length) {
          navigate('/partner', { replace: true });
          return;
        }

        // Signed in and we cannot place them: no membership, no instructor
        // record, no registration, no partner login. Show the entry card rather
        // than hand them to a provider they have no relationship with. That
        // substitution is the whole bug — an instructor who signed in with a
        // personal Google account was silently dropped onto J2S's parent sign-in
        // page, which told her she was in the wrong place in the most confusing
        // way available.
        setRoleChecked(true);
        return;
      } catch (err) {
        // Auth check failed — show the card rather than blocking on errors.
        console.error('[EnropsLanding] role check failed', err);
        if (!cancelled) setRoleChecked(true);
      }
    })();
    return () => { cancelled = true; };
  }, [navigate, signedOutTo]);

  // Deep-purple holding screen while we resolve the role — avoids a flash of
  // the card before a signed-in user redirects to their portal.
  if (!roleChecked) {
    return (
      <div style={{
        minHeight: '100vh', background: '#1C004F', color: 'rgba(255,255,255,0.5)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontFamily: "'Poppins', system-ui, sans-serif",
      }}>
        Loading&hellip;
      </div>
    );
  }

  // Self-serve entry point — lead with the free signup, log-in secondary.
  return (
    <div className="enr-home">
      <style>{`
        .enr-home {
          --deep-purple:#1C004F; --vivid-violet:#8C88FF; --mint-green:#26D687;
          --soft-lilac:#F2F0FF; --text-muted:#9B9FBB;
          min-height:100vh; background:var(--deep-purple); color:#fff;
          font-family:'Poppins',system-ui,sans-serif; -webkit-font-smoothing:antialiased;
          display:flex; flex-direction:column; align-items:center; justify-content:center;
          padding:24px; box-sizing:border-box;
        }
        .enr-home .home-logo { margin-bottom:48px; }
        .enr-home .home-card {
          width:100%; max-width:440px; background:rgba(255,255,255,0.06);
          border:1px solid rgba(255,255,255,0.1); border-radius:16px;
          padding:40px 36px; text-align:center; box-sizing:border-box;
        }
        .enr-home .status-chip {
          display:inline-flex; align-items:center; gap:8px;
          background:rgba(38,214,135,0.12); border:1px solid rgba(38,214,135,0.3);
          border-radius:100px; padding:6px 14px; margin-bottom:24px;
        }
        .enr-home .status-chip .dot {
          width:7px; height:7px; border-radius:50%; background:var(--mint-green);
          flex-shrink:0; animation:enrHomePulse 2s ease-in-out infinite;
        }
        .enr-home .status-chip span {
          font-size:12px; font-weight:500; color:var(--mint-green); letter-spacing:0.01em;
        }
        @keyframes enrHomePulse { 0%,100%{opacity:1;} 50%{opacity:0.4;} }
        .enr-home h1 { font-size:24px; font-weight:700; line-height:1.35; margin-bottom:12px; color:#fff; }
        .enr-home p.lede { font-size:15px; font-weight:400; line-height:1.65; color:var(--text-muted); margin-bottom:32px; }
        .enr-home .btn-primary {
          display:block; width:100%; padding:14px 24px; background:var(--mint-green);
          color:var(--deep-purple); font-family:inherit; font-size:15px; font-weight:600;
          border:none; border-radius:10px; cursor:pointer; text-decoration:none; text-align:center;
          transition:opacity 0.15s ease, transform 0.1s ease; margin-bottom:12px;
        }
        .enr-home .btn-primary:hover { opacity:0.9; transform:translateY(-1px); }
        .enr-home .btn-primary:active { transform:translateY(0); }
        .enr-home .btn-secondary {
          display:block; width:100%; padding:14px 24px; background:transparent;
          color:var(--soft-lilac); font-family:inherit; font-size:15px; font-weight:500;
          border:1px solid rgba(255,255,255,0.2); border-radius:10px; cursor:pointer;
          text-decoration:none; text-align:center; transition:border-color 0.15s ease, color 0.15s ease;
        }
        .enr-home .btn-secondary:hover { border-color:rgba(255,255,255,0.45); color:#fff; }
        .enr-home .divider { display:flex; align-items:center; gap:12px; margin:16px 0; color:var(--text-muted); font-size:13px; }
        .enr-home .divider::before, .enr-home .divider::after { content:''; flex:1; height:1px; background:rgba(255,255,255,0.1); }
        .enr-home .footer-link { margin-top:32px; font-size:13px; color:var(--text-muted); }
        .enr-home .footer-link a { color:var(--vivid-violet); text-decoration:none; font-weight:500; }
        .enr-home .footer-link a:hover { text-decoration:underline; }
        .enr-home .bottom-wordmark { margin-top:24px; font-size:12px; color:rgba(255,255,255,0.2); letter-spacing:0.02em; }
        @media (max-width:480px){ .enr-home .home-card{ padding:28px 20px; } .enr-home h1{ font-size:20px; } }
      `}</style>

      <div className="home-logo">
        <EnropsWordmark height={32} color="#FFFFFF" />
      </div>

      <div className="home-card">
        <div className="status-chip">
          <span className="dot" />
          <span>Free for businesses</span>
        </div>

        <h1>Set up registration.<br />Start getting paid.</h1>
        <p className="lede">
          Build your first program, share one link, and take sign-ups in minutes.
          Free for your business &mdash; no subscription required.
        </p>

        <Link to="/signup" className="btn-primary">Create your free page &rarr;</Link>

        <div className="divider">or</div>

        <Link to="/login" className="btn-secondary">Log in</Link>
      </div>

      <p className="footer-link">
        Questions? <a href="mailto:jessica@enrops.com">jessica@enrops.com</a>
      </p>
      <p className="bottom-wordmark">enrops &middot; Everything your enrichment business runs on</p>
    </div>
  );
}
