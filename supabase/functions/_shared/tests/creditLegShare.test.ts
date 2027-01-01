import { assert, assertEquals } from 'https://deno.land/std@0.208.0/assert/mod.ts';
import { creditLegShare } from '../creditLegShare.ts';

// $400 class: $240 from account credit, $160 on a card.

Deno.test('nothing given back before: proportional, and all of it on a full credit', () => {
  assertEquals(creditLegShare({ returnableCents: 24000, creditedCents: 16000, eligibleCents: 16000 }), 24000);
  assertEquals(creditLegShare({ returnableCents: 24000, creditedCents: 8000, eligibleCents: 16000 }), 12000);
});

Deno.test('after an $80 refund that already returned $120', () => {
  assertEquals(creditLegShare({ returnableCents: 12000, creditedCents: 4000, eligibleCents: 8000 }), 6000);
  assertEquals(creditLegShare({ returnableCents: 12000, creditedCents: 8000, eligibleCents: 8000 }), 12000);
});

Deno.test('after a $35 goodwill credit, leaving with the rest still returns the whole leg', () => {
  assertEquals(creditLegShare({ returnableCents: 24000, creditedCents: 12500, eligibleCents: 12500 }), 24000);
});

Deno.test('no credit spent, or nothing left to return, returns nothing', () => {
  assertEquals(creditLegShare({ returnableCents: 0, creditedCents: 5000, eligibleCents: 10000 }), 0);
  assertEquals(creditLegShare({ returnableCents: -1, creditedCents: 5000, eligibleCents: 0 }), 0);
});

Deno.test('refund-registration passes what is still returnable, not the whole leg', () => {
  const src = Deno.readTextFileSync(new URL('../../refund-registration/index.ts', import.meta.url));
  assert(/creditLegShare\(\{\s*returnableCents: creditReturnable,/.test(src));
});
