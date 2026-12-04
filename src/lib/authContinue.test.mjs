// The sign-in page's inputs (2026-12-03): where it may send someone afterwards,
// and which links it will try.
import { safeNextPath, readContinueParams } from './authContinue.js';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.error(`FAIL  ${name} (got ${JSON.stringify(actual)})`); }
}

// Only a path on this site.
eq('a path', safeNextPath('/partner'), '/partner');
eq('a path with a query', safeNextPath('/j2s/dashboard?x=1'), '/j2s/dashboard?x=1');
eq('another site', safeNextPath('https://evil.example/'), '/');
eq('protocol-relative', safeNextPath('//evil.example/'), '/');
eq('backslash trick', safeNextPath('/\\evil.example'), '/');
eq('javascript:', safeNextPath('javascript:alert(1)'), '/');
eq('control character', safeNextPath('/a\nb'), '/');
eq('missing', safeNextPath(null), '/');

eq('reads a link', readContinueParams('?token_hash=abc&type=magiclink&next=%2Fpartner'), { tokenHash: 'abc', type: 'magiclink', next: '/partner' });
eq('a first-time person (signup token) is tried as signup', readContinueParams('?token_hash=abc&type=signup&next=%2Fpartner').type, 'signup');
eq('no token: nothing to try', readContinueParams('?type=magiclink&next=%2Fpartner').tokenHash, null);
eq('unknown type: nothing to try', readContinueParams('?token_hash=abc&type=sms').tokenHash, null);
eq('bad next falls back home', readContinueParams('?token_hash=abc&next=https%3A%2F%2Fevil.example').next, '/');

// The whole point: the page must not sign in on load (a scanner loads it).
// It may do ONE thing on load: let the newest app take over (2026-12-04).
{
  const src = readFileSync(new URL('../pages/auth/AuthContinue.jsx', import.meta.url), 'utf8');
  eq('verifyOtp is called once', (src.match(/verifyOtp/g) || []).length, 1);
  const signInBody = src.slice(src.indexOf('async function signIn()'));
  eq('verifyOtp is inside signIn()', signInBody.includes('verifyOtp'), true);
  const effects = src.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[\]\);/g) || [];
  eq('one effect on load', effects.length, 1);
  eq('the effect on load does not sign in', /verifyOtp|signIn\(/.test(effects[0] || ''), false);
  eq('the effect on load only updates the app', /activateWaitingApp\(\)/.test(effects[0] || ''), true);
  eq('the button waits for the update', /if \(busy \|\| !ready \|\| !tokenHash\) return;/.test(src), true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
