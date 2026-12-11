import React, { useMemo, useState } from 'react';
import { searchPrograms, searchPlaceLabel, normalizeSearchText, MIN_SEARCH_LENGTH } from '../lib/programSearch.js';
import { audienceLabel } from '../lib/grades.js';
import { formatDayLabel, isCampProgram, campRunLabel } from '../lib/programSchedule.js';

// The search box on the public registration page, used by BOTH of its layouts.
//
// A result never shows a PRICE. The page deliberately shows none until a family
// has chosen a school, so nobody is put off by another district's price (see the
// gate note in portal/Home.jsx). It shows the place on every row instead: a
// child can usually only attend their own school's class.
//
// Results push the page down rather than floating over it, so they are never
// cut off inside a provider's embedded frame.
const FIRST_SHOWN = 8;

export default function ProgramSearch({ programs, districtsById, isFull, onPick }) {
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const results = useMemo(
    () => searchPrograms(programs, query, districtsById),
    [programs, query, districtsById],
  );
  const searching = normalizeSearchText(query).length >= MIN_SEARCH_LENGTH;
  const shown = showAll ? results : results.slice(0, FIRST_SHOWN);

  function change(next) {
    setQuery(next);
    setShowAll(false);
  }

  return (
    <div className="my-4" role="search">
      <label className="label-field" htmlFor="program-search">Search</label>
      <input
        id="program-search"
        type="search"
        className="input-field"
        placeholder="School, city or class name"
        autoComplete="off"
        value={query}
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') change(''); }}
      />
      <p className="sr-only" role="status">
        {searching ? `${results.length} ${results.length === 1 ? 'match' : 'matches'}` : ''}
      </p>
      {searching && results.length === 0 && (
        <p className="mt-3 text-sm text-j2s-ink/70">
          No matches. Try just the school, city or class name.
        </p>
      )}
      {searching && results.length > 0 && (
        <ul className="mt-3 divide-y divide-j2s-purple/10 overflow-hidden rounded-xl border border-j2s-purple/20 bg-white">
          {shown.map((p) => {
            const time = [p.start_time, p.end_time].filter(Boolean).join('–');
            const when = [
              isCampProgram(p) ? campRunLabel(p) : null,
              formatDayLabel(p),
              time,
              audienceLabel(p),
            ].filter(Boolean).join(' · ');
            return (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => { change(''); onPick(p); }}
                  className="block w-full px-4 py-3 text-left transition hover:bg-j2s-purple-soft focus:bg-j2s-purple-soft focus:outline-none"
                >
                  <span className="block font-bold text-j2s-ink">
                    {p.curriculum}
                    {isFull(p) && <span className="ml-2 text-xs font-semibold text-j2s-ink/60">Full, waitlist open</span>}
                  </span>
                  <span className="block text-sm font-semibold text-j2s-purple">{searchPlaceLabel(p)}</span>
                  {when && <span className="block text-sm text-j2s-ink/70">{when}</span>}
                </button>
              </li>
            );
          })}
          {results.length > shown.length && (
            <li>
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className="w-full px-4 py-3 text-left text-sm font-bold text-j2s-purple hover:bg-j2s-purple-soft"
              >
                Show all {results.length} matches
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
