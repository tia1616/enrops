# Camp add-ons: early drop-off and late pickup

Started 2026-12-21. Branch `feat/camp-addons`. Source of truth for prices and rules is the
Summer 2027 Camp Model doc, section "Early drop-off and late pickup".

## What a family sees

On a camp's sign-up (step 0, under the Stay All Day card), each add-on the camp offers is a
checkbox with its price and hours:

    [ ] Early drop-off, 8:00 to 9:00   +$60 for the week
    [ ] Late pickup, 3:30 to 5:30      +$125 for the week
    Pending availability. We confirm by email 14 days before your camp week.
    If it doesn't run, you get a full refund.

Norm (Sawyer, Full Out, Jackrabbit, Amilia, ActiveNet, researched 2026-12-21): a per-week,
per-child option on the camp itself, before care and after care as separate choices, a badge
on the camp roster, set up per camp, a full refund when the business cancels it.

## Rules (from the doc)

- Per child, per camp week. No single days.
- No early bird, no sibling discount, no codes on the add-on part.
- Cap 12 kids per add-on per week. Sign-ups close 3 days before the camp starts.
- 14 days before: runs if 4+ kids AND an adult covers it; otherwise every family gets the
  add-on refunded in full (the camp stays).
- Adult who covers it: $10/day early, $30/day late. After the pickup end time: $1/minute,
  charged to the family, paid to the adult.
- Stay All Day: early drop-off attaches to the morning camp, late pickup to the afternoon camp.

## Data

- `camp_addons` - what a camp offers: organization_id, program_id, kind
  (`early_dropoff` | `late_pickup`), start_time, end_time, price_cents, capacity (12),
  min_to_run (4), adult_day_pay_cents, enabled. One row per camp per kind. Per CAMP, not per
  site, because sites differ week to week (Happy Valley late pickup ends 4:00 at $31).
  Nothing goes on `organizations` (keeps the money guard untouched).
- `registration_addons` - what a family bought: organization_id, registration_id,
  camp_addon_id, price_cents (frozen at purchase), status
  (`pending` -> `confirmed` | `not_running` -> refunded, or `cancelled`), refund link.
- The add-on price is ADDED INTO `registrations.amount_cents`. That one decision keeps the
  checkout price guard, the per-registration fee, credits, receipts and every revenue reader
  correct with no change. Discounts are computed on the camp part only, then the add-on is
  added on top.
- Refunding only the add-on is a partial refund on the registration, tagged with the add-on,
  and must NOT turn the camp's payment status to "partial".

## Setup screen (2026-12-29, migration 20261229a)

Set once, tick the sites. `camp_addon_defaults` holds the usual time and weekly price,
`camp_addon_sites` the ticks (and a site's own time/price). `sync_camp_addons` is the only
writer of `camp_addons`: a camp with none before it that day gets early drop-off, one with none
after it gets late pickup, outer time at most 3 hours from camp, price per day actually run (typed for 5 days).
It runs on any change to the usual, a tick, a camp, or a site's closed days. Skipping
one week goes through `set_camp_addon_week_off`.

## Chunks

Feb 1 (summer registration opens) needs chunks 1-2. Chunk 3 is needed before the first
14-day mark (May 31 for the Jun 14 camps).

1. **Setup** - migration (both tables, RLS, grants, staging then prod, inert), Money > Camp
   pricing "Early drop-off & late pickup" section: per camp, by site, on/off + price + hours,
   "same for all this site's camps" shortcut, 4-day weeks prorated.
2. **Checkout + money** - cart item carries add-ons; pricing twins (`pricing.js` /
   `promoPricing.ts`); create-registration validates price, cap (fails closed), 3-day close,
   writes `registration_addons`; pay in full when add-ons are chosen (like Stay All Day);
   confirmation email line; parent Dashboard; refund drawer can refund just an add-on; roster
   badges (admin roster, instructor portal, PDF roster, CSV).
3. **Run it** - daily cron at 14 days: confirm or refund each add-on and email families;
   instructor portal "early arrivals / late pickups" list and a "Picked up late" release
   with the time; payroll lines $10/$30 a day for the covering adult; after-5:30 minutes
   recorded and charged.

Each chunk: staging first, self-review + `/code-review high`, Jessica eyeballs, prod on her go.
