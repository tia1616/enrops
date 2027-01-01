// How much of the account credit a family SPENT on a class goes back to them
// when what they paid in cash is turned into a credit.
//
// Both inputs are what is LEFT, and they have to match. Dividing the whole leg
// by what is left over-returns once an earlier partial refund has already given
// some back: $240 credit + $160 card, $80 refunded (returns $120), then $40
// credited returned another $120 instead of $60.
//
// Not the whole leg over the whole amount paid either: a goodwill credit for a
// missed session lowers what is left without returning any of the leg, and a
// family then leaving with everything remaining would not get all of it back.
export function creditLegShare(opts: {
  /** Spent on this class and not yet returned. */
  returnableCents: number;
  /** Cash being given back now. */
  creditedCents: number;
  /** Cash that could still be given back, before this. */
  eligibleCents: number;
}): number {
  const returnable = Math.max(0, opts.returnableCents);
  if (opts.eligibleCents <= 0) return returnable;
  return Math.min(returnable, Math.round((returnable * opts.creditedCents) / opts.eligibleCents));
}
