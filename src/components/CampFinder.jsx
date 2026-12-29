import React, { useEffect, useMemo, useState } from 'react';
import { basePriceForItem, formatMoney } from '../lib/pricing.js';
import { feeOnCents, totalWithFee } from '../lib/platformFee.js';
import { audienceLabel } from '../lib/grades.js';
import { formatTermLabel } from '../lib/terms.js';
import { formatClockRange } from '../lib/timeText.js';
import { campRunLabel, formatDayLabel } from '../lib/programSchedule.js';
import { groupCampsByArea } from '../lib/campAreas.js';
import { programAction, ACTION_WAITLIST, ACTION_EXTERNAL } from '../lib/waitlistState.js';
import { stayAllDayAllIn, stayAllDayItem, stayAllDayOffer } from '../lib/stayAllDay.js';
import { campFilterOptions, dayPart, filterCamps, groupCampWeeks, NO_FILTERS, usableFilters } from '../lib/campFinder.js';
import PrereqLine from './PrereqLine.jsx';
import TestimonialQuote from './TestimonialQuote.jsx';

// The camps on the public registration page, used by BOTH of its layouts (the
// j2s-* colours are per-provider variables, see tailwind.config.js).
//
// Three questions first, as native selects: where, when, how old. Then one card
// per site per week, with that week's camps as the choices inside it and Stay
// All Day as the last one. The rules live in lib/campFinder.js.
//
// `filters` belongs to the page, not to this component: a shared camp link and a
// search result both have to clear them in the same step that picks the camp, or
// the camp they point at stays hidden behind an old answer.
export default function CampFinder({
  camps, filters: chosen, onFilters, sadPairs, fullFlags, feeConfig, timeZone,
  testimonials, highlightProgram, onRegister, onWaitlist, showFeeLine = false,
}) {
  const options = useMemo(() => campFilterOptions(camps), [camps]);
  const filters = useMemo(() => usableFilters(chosen, options), [chosen, options]);
  const shown = useMemo(() => filterCamps(camps, filters), [camps, filters]);
  const areas = useMemo(() => groupCampsByArea(groupCampWeeks(shown)), [shown]);

  // Descriptions a family has opened. The camp a link points at opens itself:
  // they came to read about that one.
  const [open, setOpen] = useState({});
  useEffect(() => {
    if (highlightProgram) setOpen((o) => ({ ...o, [highlightProgram]: true }));
  }, [highlightProgram]);

  const set = (key) => (e) => onFilters({ ...filters, [key]: e.target.value });
  const filtering = !!(filters.place || filters.when || filters.age);
  const anyFilter = options.places.length > 0 || options.when.length > 0 || options.ages.length > 0;
  const isFull = (p) => !!fullFlags[p.id];
  const row = { timeZone, feeConfig, showFeeLine, fullFlags, onRegister, onWaitlist };

  return (
    <div>
      {anyFilter && (
        <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {options.places.length > 0 && (
            <label className="col-span-2 block sm:col-span-1">
              <span className="label-field">Where</span>
              <select className="input-field" value={filters.place} onChange={set('place')}>
                <option value="">All places</option>
                {options.places.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>
            </label>
          )}
          {options.when.length > 0 && (
            <label className="block min-w-0">
              <span className="label-field">When</span>
              <select className="input-field" value={filters.when} onChange={set('when')}>
                <option value="">Any week</option>
                {options.when.map((s) => (
                  <optgroup key={s.term} label={formatTermLabel(s.term)}>
                    {options.when.length > 1 && <option value={s.term}>All {formatTermLabel(s.term)}</option>}
                    {s.weeks.map((w) => <option key={w.value} value={w.value}>{w.label}</option>)}
                  </optgroup>
                ))}
              </select>
            </label>
          )}
          {options.ages.length > 0 && (
            <label className="block min-w-0">
              <span className="label-field">Child&rsquo;s age</span>
              <select className="input-field" value={filters.age} onChange={set('age')}>
                <option value="">Any age</option>
                {options.ages.map((a) => <option key={a} value={String(a)}>{a}</option>)}
              </select>
            </label>
          )}
        </div>
      )}

      <div className="mt-5 flex items-baseline justify-between gap-3">
        <p className="font-bold text-j2s-ink" role="status">
          {shown.length === 1 ? '1 camp' : `${shown.length} camps`}
        </p>
        {filtering && (
          <button
            type="button"
            className="py-1 text-sm font-semibold text-j2s-purple underline"
            onClick={() => onFilters(NO_FILTERS)}
          >
            Show all camps
          </button>
        )}
      </div>

      {shown.length === 0 && (
        <p className="mt-3 rounded-xl bg-j2s-purple-soft p-5 text-sm text-j2s-ink/80">
          No camps match all of those. Try another week or place.
        </p>
      )}

      <div className="mt-3 space-y-4">
        {areas.map((area) => (
          <React.Fragment key={area.key}>
            {area.heading && (
              <h3 className="pt-3 text-lg font-bold text-j2s-purple">{area.heading}</h3>
            )}
            {area.items.map((week) => (
              <WeekCard
                key={week.key}
                week={week}
                // Both halves must be on screen: a child whose age rules out one
                // of them can't book the pair.
                allDay={(sadPairs || [])
                  .filter((pair) => week.camps.some((c) => c.id === pair.am_program_id))
                  .map((pair) => stayAllDayItem(pair, shown, { isFull }))
                  .filter(Boolean)}
                row={row}
                testimonials={testimonials}
                highlightProgram={highlightProgram}
                open={open}
                onToggle={(id) => setOpen((o) => ({ ...o, [id]: !o[id] }))}
              />
            ))}
          </React.Fragment>
        ))}
      </div>
    </div>
  );
}

function WeekCard({ week, allDay, row, testimonials, highlightProgram, open, onToggle }) {
  const first = week.camps[0];
  const loc = week.program_locations;
  const prices = week.camps.map((c) => (
    c.runs_own_registration ? null : basePriceForItem({ program: c, isVip: false, timeZone: row.timeZone })
  ));
  // The price deadline is nearly always the same for every camp in a week, so it
  // is said once for the card. If any camp's differs, each says its own.
  const notes = new Set(prices.filter(Boolean).map((p) => (p.is_legacy ? p.price_note : '')));
  const sharedNote = notes.size === 1 ? [...notes][0] : '';
  const dates = campDates(first);
  // The same quote often matches every camp in a week. Once per card is enough.
  const said = new Set();
  const quotes = week.camps.map((c) => {
    const q = testimonials[c.id];
    if (!q?.quote_text || said.has(q.quote_text)) return null;
    said.add(q.quote_text);
    return q;
  });

  return (
    <section
      data-camp-week
      aria-label={[loc?.name, dates].filter(Boolean).join(', ')}
      className="overflow-hidden rounded-2xl border border-j2s-purple/15 bg-white shadow-card"
    >
      <div className="border-b border-j2s-purple/10 bg-j2s-purple-soft/40 px-4 py-3 sm:px-5">
        <p className="text-lg font-bold leading-snug text-j2s-ink">
          {[dates, formatDayLabel(first)].filter(Boolean).join(' · ')}
        </p>
        {loc?.name && <p className="text-sm font-semibold text-j2s-ink">{loc.name}</p>}
        {loc?.address && <p className="text-sm text-j2s-ink/70">{loc.address}</p>}
        {sharedNote && <p className="mt-1 text-xs font-semibold text-j2s-orange-dark">{sharedNote}</p>}
      </div>
      <div className="divide-y divide-j2s-purple/10">
        {week.camps.map((camp, i) => (
          <CampRow
            key={camp.id}
            camp={camp}
            price={prices[i]}
            note={sharedNote ? '' : prices[i]?.price_note}
            dates={dates}
            row={row}
            quote={quotes[i]}
            highlighted={highlightProgram === camp.id}
            open={!!open[camp.id]}
            onToggle={() => onToggle(camp.id)}
          />
        ))}
        {allDay.map((item) => (
          <AllDayRow key={item.stayAllDay.pair_id} item={item} dates={dates} row={row} showEnds={!sharedNote} />
        ))}
      </div>
    </section>
  );
}

// "June 14-18", with the year when it isn't this one.
function campDates(camp) {
  const run = campRunLabel(camp);
  const year = String(camp.end_date || camp.first_session_date || '').slice(0, 4);
  return run && year && year !== String(new Date().getFullYear()) ? `${run}, ${year}` : run;
}

// What a family is choosing on the left (or above, on a phone), the price and
// the one button on the right. Shared by a camp and by Stay All Day.
function ChoiceRow({ id, className = '', children, price, action }) {
  return (
    <div id={id} className={`px-4 py-3 sm:flex sm:items-start sm:justify-between sm:gap-5 sm:px-5 ${className}`}>
      <div className="min-w-0 sm:flex-1">{children}</div>
      <div className="mt-1.5 flex items-center justify-between gap-3 sm:mt-0 sm:w-40 sm:flex-shrink-0 sm:flex-col sm:items-end sm:gap-2 sm:text-right">
        {price && <div>{price}</div>}
        {action}
      </div>
    </div>
  );
}

function FeeLine({ what, base, fee }) {
  if (!(fee > 0)) return null;
  return (
    <p className="text-xs text-j2s-ink/70">
      {formatMoney(base)} {what} + {formatMoney(fee)} enrops service fee
    </p>
  );
}

const BUTTON = '!px-5 !py-2.5 text-sm';

function CampRow({ camp, price, note, dates, row, quote, highlighted, open, onToggle }) {
  const { feeConfig, fullFlags, showFeeLine, onRegister, onWaitlist } = row;
  const action = programAction(camp, fullFlags[camp.id]);
  const when = [dayPart(camp), formatClockRange(camp.start_time, camp.end_time)].filter(Boolean).join(' · ');
  const label = [camp.curriculum, dates].filter(Boolean).join(', ');
  const detailsId = `camp-details-${camp.id}`;
  const who = [audienceLabel(camp), action === ACTION_WAITLIST ? 'Full, waitlist open' : null].filter(Boolean).join(' · ');
  const hasDetails = !!camp.short_description;

  return (
    <ChoiceRow
      id={`program-card-${camp.id}`}
      className={`transition ${highlighted ? 'bg-j2s-purple-soft/60 ring-2 ring-inset ring-j2s-purple' : ''}`}
      price={action !== ACTION_EXTERNAL && price && (
        <>
          <p className="text-xl font-bold leading-tight text-j2s-ink">
            {formatMoney(totalWithFee(price.base_cents, feeConfig))}
            {price.is_legacy && (
              <span className="ml-2 text-sm font-normal text-j2s-ink/60 line-through sm:ml-0 sm:block">
                {formatMoney(totalWithFee(price.standard_cents, feeConfig))}
              </span>
            )}
          </p>
          {showFeeLine && <FeeLine what="camp" base={price.base_cents} fee={feeOnCents(price.base_cents, feeConfig)} />}
          {note && <p className="text-xs font-semibold text-j2s-orange-dark">{note}</p>}
        </>
      )}
      action={action === ACTION_EXTERNAL ? (
        <a
          href={camp.external_registration_url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Register on the partner's site for ${label}`}
          className={`btn-j2s-secondary ${BUTTON}`}
        >
          Register on the partner&rsquo;s site <span aria-hidden="true">↗</span>
        </a>
      ) : action === ACTION_WAITLIST ? (
        <button type="button" className={`btn-j2s-secondary ${BUTTON}`} aria-label={`Join the waitlist for ${label}`} onClick={() => onWaitlist(camp)}>
          Join the waitlist
        </button>
      ) : (
        <button type="button" className={`btn-j2s-secondary ${BUTTON}`} aria-label={`Register for ${label}`} onClick={() => onRegister(camp.id, false)}>
          Register
        </button>
      )}
    >
      <div className="flex gap-3">
        {camp.photo_url && (
          <img src={camp.photo_url} alt="" loading="lazy" className="h-14 w-14 flex-shrink-0 rounded-lg object-cover" />
        )}
        <div className="min-w-0">
          {when && <p className="text-sm font-semibold text-j2s-purple">{when}</p>}
          <p className="font-bold leading-snug text-j2s-ink">{camp.curriculum}</p>
          <div className="flex flex-wrap items-center gap-x-4 text-sm text-j2s-ink/70">
            {who && <span>{who}</span>}
            {hasDetails && (
              <button
                type="button"
                className="py-1.5 font-semibold text-j2s-purple underline"
                aria-expanded={open}
                aria-controls={detailsId}
                aria-label={`${open ? 'Hide details' : 'What they’ll do'}: ${camp.curriculum}`}
                onClick={onToggle}
              >
                {open ? 'Hide details' : 'What they’ll do'}
              </button>
            )}
          </div>
        </div>
      </div>
      {/* Never tucked away: it decides whether a child can take this camp. */}
      <PrereqLine text={camp.prerequisites} />
      {hasDetails && (
        <div id={detailsId} hidden={!open}>
          <p className="mt-1 whitespace-pre-line text-sm leading-snug text-j2s-ink/80">{camp.short_description}</p>
        </div>
      )}
      {/* Nor is this: a family's own words are what the provider put here to be read. */}
      <TestimonialQuote quote={quote} />
    </ChoiceRow>
  );
}

function AllDayRow({ item, dates, row, showEnds }) {
  const { timeZone, feeConfig, showFeeLine, onRegister } = row;
  const { am, pm } = item.stayAllDay;
  const offer = stayAllDayOffer(item, timeZone);
  const { all_in_cents: allIn, saving_cents: saving } = stayAllDayAllIn(offer, feeConfig);
  const base = offer.leg_cents[0] + offer.leg_cents[1];
  const hours = formatClockRange(am.start_time, pm.end_time);

  return (
    <ChoiceRow
      className="bg-j2s-orange/5"
      price={(
        <>
          <p className="text-xl font-bold leading-tight text-j2s-ink">
            {formatMoney(allIn)}
            {saving > 0 && (
              <span className="ml-2 text-sm font-normal text-j2s-ink/60 line-through sm:ml-0 sm:block">{formatMoney(allIn + saving)}</span>
            )}
          </p>
          {showFeeLine && <FeeLine what="for both camps" base={base} fee={allIn - base} />}
          {showEnds && offer.ends_on && (
            <p className="text-xs font-semibold text-j2s-orange-dark">{offer.label.replace(/^Stay All Day \(|\)$/g, '').replace(/^t/, 'T')}</p>
          )}
        </>
      )}
      action={(
        <button
          type="button"
          className={`btn-j2s-primary ${BUTTON}`}
          aria-label={['Book all day', dates].filter(Boolean).join(', ')}
          onClick={() => onRegister(am.id, true)}
        >
          Book all day
        </button>
      )}
    >
      <p className="text-sm font-semibold text-j2s-purple">
        {['All day', hours].filter(Boolean).join(' · ')}
      </p>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-bold leading-snug text-j2s-ink">
        Stay All Day: both camps
        {saving > 0 && (
          <span className="rounded-full bg-j2s-orange px-2 py-0.5 text-xs font-bold text-j2s-ink">
            Save {formatMoney(saving).replace('.00', '')}
          </span>
        )}
      </p>
      <p className="text-sm text-j2s-ink/70">
        {[offer.who, 'supervised lunch between camps', 'paid in full'].filter(Boolean).join(' · ')}
      </p>
    </ChoiceRow>
  );
}
