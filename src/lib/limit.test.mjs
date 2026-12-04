// lib/limit.js: PDF previews draw at most two at a time, in order, and one
// failure never stops the rest (2026-12-04).
import { makeLimiter } from './limit.js';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.error(`FAIL  ${name} (got ${JSON.stringify(actual)})`); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

{
  const run = makeLimiter(2);
  let active = 0, peak = 0;
  const started = [];
  const jobs = [0, 1, 2, 3, 4].map((i) => run(async () => {
    started.push(i); active++; peak = Math.max(peak, active);
    await wait(10); active--; return i * 10;
  }));
  eq('every job resolves its own value', await Promise.all(jobs), [0, 10, 20, 30, 40]);
  eq('never more than two at once', peak, 2);
  eq('started in the order asked', started, [0, 1, 2, 3, 4]);
}
{
  const run = makeLimiter(1);
  const bad = run(async () => { throw new Error('unreadable'); });
  const good = run(async () => 'drawn');
  eq('a failure rejects only its own job', await bad.then(() => 'ok', (e) => e.message), 'unreadable');
  eq('the next job still runs', await good, 'drawn');
}
{
  const run = makeLimiter(1);
  const sync = run(() => { throw new Error('sync throw'); });
  eq('a job that throws at once still frees its slot', await sync.then(() => 'ok', (e) => e.message), 'sync throw');
  eq('and the queue moves on', await run(() => 7), 7);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
