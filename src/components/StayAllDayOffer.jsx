import React from 'react';
import { formatMoney } from '../lib/pricing.js';
import { totalWithFee } from '../lib/platformFee.js';
import { stayAllDayOffer } from '../lib/stayAllDay.js';

// The Stay All Day offer (Summer 2027 Camp Model: "families get two different
// camps and a supervised lunch ... for the full-day price"). Used on the camp
// card and on the first registration step, so both say the same thing.
//
// Prices are ALL-IN, the way the catalog quotes every price: the enrops service
// fee is per registration, and Stay All Day is two registrations, so each half's
// share and each camp alone are fee'd separately and added.
//
// `item` is a Stay All Day cart item (stayAllDay.js stayAllDayItem).
// `chosen`: true when the cart already holds it (the card then offers the way
// back to one camp). `onChoose` / `onUndo` are the buttons; either may be absent.
export default function StayAllDayOffer({ item, feeConfig, timeZone, chosen = false, onChoose, onUndo, undoLabel, compact = false }) {
  const o = stayAllDayOffer(item, timeZone);
  if (!o) return null;
  const { am, pm } = item.stayAllDay;
  const fee = (c) => totalWithFee(c, feeConfig || {});
  const allIn = fee(o.leg_cents[0]) + fee(o.leg_cents[1]);
  const separateAllIn = fee(o.am_alone_cents) + fee(o.pm_alone_cents);
  const saving = Math.max(0, separateAllIn - allIn);

  return (
    <div className={`rounded-2xl border-2 ${chosen ? 'border-j2s-purple bg-j2s-purple-soft/20' : 'border-j2s-orange/40 bg-j2s-orange/5'} ${compact ? 'p-3' : 'p-4'}`}>
      <p className="font-bold text-j2s-ink">
        {chosen ? 'Stay All Day' : 'Make it Stay All Day'}
        {saving > 0 && (
          <span className="ml-2 rounded-full bg-j2s-orange px-2 py-0.5 text-xs font-bold text-white">
            Save {formatMoney(saving).replace('.00', '')}
          </span>
        )}
      </p>
      <p className="mt-1 text-sm text-j2s-ink/80">
        {am.curriculum} in the morning, a supervised lunch, then {pm.curriculum} in the afternoon
        {o.hours ? `, ${o.hours}` : ''}.
      </p>
      <p className="mt-1 text-sm text-j2s-ink">
        <span className="font-bold">{formatMoney(allIn)}</span>
        {saving > 0 && <span className="ml-2 text-j2s-ink/50 line-through">{formatMoney(separateAllIn)}</span>}
        {o.ends_on && <span className="ml-2 text-xs text-j2s-ink/60">{o.label.replace(/^Stay All Day /, '')}</span>}
      </p>
      {o.who && (
        <p className="mt-1 text-xs text-j2s-ink/60">
          For {o.who.replace(/^A/, 'a')}: your child must fit both camps. Paid in full.
        </p>
      )}
      {!chosen && onChoose && (
        <button type="button" className="btn-j2s-primary mt-3" onClick={onChoose}>
          Book Stay All Day
        </button>
      )}
      {chosen && onUndo && (
        <button type="button" className="mt-2 text-sm font-semibold text-j2s-purple hover:underline" onClick={onUndo}>
          {undoLabel || 'Book one camp instead'}
        </button>
      )}
    </div>
  );
}
