import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.208.0/assert/mod.ts';
import {
  IN_FLIGHT_WINDOW_MS, type OwnRefundRow, ownRefundTarget, POLL_ATTEMPTS, resolveOwnRefund,
} from '../ownRefund.ts';
import { allocateRefundAcrossRegistrations } from '../refundAllocation.ts';

const T0 = Date.parse('2026-12-16T22:09:24Z');
const row = (fee: number | null): OwnRefundRow => ({
  id: 'row', registration_id: 'elizabeth', stripe_refund_id: 're_1', status: 'pending',
  platform_fee_refunded_cents: fee,
});

/** A clock that only moves when the code under test sleeps. */
function clock(start: number) {
  let t = start;
  let sleeps = 0;
  return {
    now: () => t,
    sleep: (ms: number) => { t += ms; sleeps++; return Promise.resolve(); },
    sleeps: () => sleeps,
  };
}

Deno.test('the prod incident: splitting this refund is what produced $133.68 and $120.32', () => {
  // Kept as the record of WHY own refunds are never split.
  const split = allocateRefundAcrossRegistrations(25400, [
    { registrationId: 'cali', baseCents: 27400 },
    { registrationId: 'elizabeth', baseCents: 24660 },
  ]);
  assertEquals(split.map((s) => s.amountCents), [13368, 12032]);
  // The rule that replaces it.
  assertEquals(ownRefundTarget(row(null), 'elizabeth', ['cali', 'elizabeth']), 'elizabeth');
});

Deno.test('a refund that finishes while we wait is finished, not resumed', async () => {
  const c = clock(T0 + 1000);
  let reads = 0;
  const s = await resolveOwnRefund({
    readRow: () => Promise.resolve(row(++reads >= 3 ? 0 : null)),
    refundCreatedMs: T0, ...c,
  });
  assertEquals(s.kind, 'finished');
  assertEquals(c.sleeps(), 2);
});

Deno.test('a fee of 0 counts as finished', async () => {
  const c = clock(T0);
  const s = await resolveOwnRefund({ readRow: () => Promise.resolve(row(0)), refundCreatedMs: T0, ...c });
  assertEquals(s.kind, 'finished');
  assertEquals(c.sleeps(), 0);
});

Deno.test('recent and still unfinished is in flight, never resumed', async () => {
  const c = clock(T0);
  const s = await resolveOwnRefund({ readRow: () => Promise.resolve(row(null)), refundCreatedMs: T0, ...c });
  assertEquals(s.kind, 'in_flight');
  assertEquals(c.sleeps(), POLL_ATTEMPTS);
});

Deno.test('old and unfinished is a dead call: resume at once, without waiting', async () => {
  const c = clock(T0 + IN_FLIGHT_WINDOW_MS);
  const s = await resolveOwnRefund({ readRow: () => Promise.resolve(row(null)), refundCreatedMs: T0, ...c });
  assertEquals(s.kind, 'resume');
  assertEquals(c.sleeps(), 0);
});

Deno.test('a failed read is thrown, not mistaken for a missing row', async () => {
  await assertRejects(() => resolveOwnRefund({
    readRow: () => Promise.reject(new Error('db down')), refundCreatedMs: T0, ...clock(T0),
  }), Error, 'db down');
});

Deno.test('a missing row falls back to the registration named on the refund, only if it is on this charge', () => {
  assertEquals(ownRefundTarget(null, 'cali', ['cali', 'elizabeth']), 'cali');
  assertEquals(ownRefundTarget(null, 'stranger', ['cali', 'elizabeth']), null);
  assertEquals(ownRefundTarget(null, undefined, ['cali', 'elizabeth']), null);
});

Deno.test('stripe-webhook decides attribution through ownRefundTarget before it can split', () => {
  const src = Deno.readTextFileSync(new URL('../../stripe-webhook/index.ts', import.meta.url));
  const target = src.indexOf('ownRefundTarget(');
  const split = src.indexOf('allocateRefundAcrossRegistrations(refund.amount');
  assert(target > 0 && split > target, 'the split must sit behind the own-refund check');
});
