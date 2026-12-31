// ownRefund - whose refund is this, and is refund-registration still working on it?
//
// refund-registration refunds ONE registration at a time and stamps its own
// refunds row id onto the Stripe refund. charge.refunded reaches stripe-webhook
// one to three seconds later, which is often BEFORE refund-registration has
// finished writing that row. The webhook used to read "not finished yet" as
// "died half way", and then split the money across every registration on the
// payment as if an operator had refunded the whole charge from Stripe.
//
// On prod that produced (2026-12-16) a $254.00 refund for one sibling recorded
// a second time as $133.68 on the other, with extra receipts of $133.68 and
// $120.32; and (2026-10-21) one leg of a year bundle marked refunded when only
// its sibling leg was. A one-child refund (2026-12-22) just got a second receipt.
//
// Two rules, both here so they can be tested without a Stripe event:
//   1. A refund enrops made belongs to the ONE registration it was made for.
//      It is never split.
//   2. Unfinished and recent means IN FLIGHT: wait. Unfinished and old means
//      the call died: resume it.

/**
 * How long refund-registration might still be running. Comfortably longer than
 * the longest an edge function is allowed to live (400s), so "older than this
 * and unfinished" can only mean the call is dead. Getting this wrong in the
 * short direction brings the double receipt back; in the long direction it only
 * delays the repair of a crashed call.
 */
export const IN_FLIGHT_WINDOW_MS = 10 * 60 * 1000;

/** In-line wait before handing the event back to Stripe to redeliver. */
export const POLL_ATTEMPTS = 4;
export const POLL_INTERVAL_MS = 1500;

export interface OwnRefundRow {
  id: string;
  registration_id: string;
  stripe_refund_id: string | null;
  status: string | null;
  /** NULL until the fee return has been attempted: the completion marker. */
  platform_fee_refunded_cents: number | null;
}

export type OwnRefundState =
  /** refund-registration finished. Nothing to record. */
  | { kind: 'finished'; row: OwnRefundRow }
  /** Still running. Touch nothing; let Stripe redeliver. */
  | { kind: 'in_flight'; row: OwnRefundRow }
  /** It died part-way. Finish the job for row.registration_id only. */
  | { kind: 'resume'; row: OwnRefundRow }
  /** The row it names is not in this database. */
  | { kind: 'missing' };

/**
 * `readRow` must THROW on a failed read and return null only for "no such row".
 * Treating a database error as "missing" is what would send our own refund down
 * the external path and split it.
 */
export async function resolveOwnRefund(opts: {
  readRow: () => Promise<OwnRefundRow | null>;
  /** When Stripe created the refund, in ms. */
  refundCreatedMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<OwnRefundState> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const isRecent = () => now() - opts.refundCreatedMs < IN_FLIGHT_WINDOW_MS;

  let row = await opts.readRow();
  for (let i = 0; i < POLL_ATTEMPTS && row && row.platform_fee_refunded_cents === null && isRecent(); i++) {
    await sleep(POLL_INTERVAL_MS);
    row = await opts.readRow();
  }

  if (!row) return { kind: 'missing' };
  if (row.platform_fee_refunded_cents !== null) return { kind: 'finished', row };
  return isRecent() ? { kind: 'in_flight', row } : { kind: 'resume', row };
}

/**
 * The single registration an enrops-made refund belongs to, or null when it was
 * made outside enrops and has to be split across the charge.
 *
 * The row wins over the metadata. The metadata is the fallback for a row that
 * no longer exists, and is trusted only when it names a registration this very
 * charge paid for.
 */
export function ownRefundTarget(
  row: Pick<OwnRefundRow, 'registration_id'> | null,
  metadataRegistrationId: string | null | undefined,
  registrationIdsOnCharge: string[],
): string | null {
  if (row) return row.registration_id;
  if (metadataRegistrationId && registrationIdsOnCharge.includes(metadataRegistrationId)) {
    return metadataRegistrationId;
  }
  return null;
}
