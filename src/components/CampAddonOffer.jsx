import React from 'react';
import { formatMoney } from '../lib/pricing.js';
import { ADDON_LABELS, ADDON_PENDING_NOTE, addonHours } from '../lib/campAddons.js';

// Early drop-off / late pickup on the first registration step (20261222a),
// under the Stay All Day card. One checkbox each, for the week. The price is
// the add-on's own: no discount applies to it, and the review screen shows the
// total with the service fee.
//
// `offers`: campAddons.js offerableAddons() for this child's item.
// `chosenIds`: ids already in the cart. `onToggle(addon, on)`.
export default function CampAddonOffer({ offers, chosenIds, onToggle }) {
  if (!offers?.length) return null;
  const chosen = new Set(chosenIds || []);
  return (
    <div className="rounded-2xl border-2 border-j2s-purple/20 bg-white p-4">
      <p className="font-bold text-j2s-ink">Need extra time before or after camp?</p>
      <div className="mt-2 space-y-2">
        {offers.map(({ addon, program }) => (
          <label key={addon.id} className="flex cursor-pointer items-start gap-3 text-sm text-j2s-ink">
            <input
              type="checkbox"
              className="mt-1 h-4 w-4"
              checked={chosen.has(addon.id)}
              onChange={(e) => onToggle(addon, e.target.checked)}
            />
            <span>
              <span className="font-semibold">{ADDON_LABELS[addon.kind]}</span>
              {addonHours(addon, program) ? `, ${addonHours(addon, program)}` : ''}
              {' '}
              <span className="font-semibold">{formatMoney(addon.price_cents).replace('.00', '')}</span> for the week
            </span>
          </label>
        ))}
      </div>
      <p className="mt-2 text-xs text-j2s-ink/60">{ADDON_PENDING_NOTE}</p>
    </div>
  );
}
