// "Find a class" search on the public registration page, as a pure function.
//
// Why it exists: the page could only be reached by district, then school. A
// Camas Parks & Rec class sits at a venue with no school district, so it was
// filed under "Other schools & sites" and a partner could not find it
// (2026-12-11). Search finds a class by its name, school or site, city or
// district, and covers weekly classes AND camps, which live on separate tabs.
//
// Data-in / data-out, like regCatalogPicker.js: no React, no Supabase.
import { isCampProgram } from './programSchedule.js';

// Lower case, accents removed (a family types "pokemon", the class is
// "Pokémon"), apostrophes dropped, everything else that is not a letter or a
// number becomes a space.
export function normalizeSearchText(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Words that say nothing about WHICH class. Providers name the same school
// "Ainsworth" or "Ainsworth Elementary School", and a family will type either,
// so these are ignored whenever the query says something more specific.
const FILLER = new Set([
  'a', 'an', 'and', 'at', 'for', 'in', 'near', 'of', 'the', 'to',
  'school', 'elementary', 'middle', 'class', 'classes', 'program', 'programs',
]);

// Shorter than this and nearly every class matches, so nothing is searched.
export const MIN_SEARCH_LENGTH = 2;

function searchWords(program, districtsById) {
  const loc = program.program_locations;
  const name = loc?.name ?? '';
  const parts = [
    program.curriculum,
    name,
    loc?.area,
    loc?.district_id ? districtsById?.[loc.district_id]?.name : null,
    isCampProgram(program) ? 'camp' : 'after school class',
    // "P&R" in a venue name is how parks departments abbreviate themselves; a
    // family types it out.
    /\bp\s*&\s*r\b/i.test(name) ? 'parks and rec recreation' : null,
  ];
  return normalizeSearchText(parts.filter(Boolean).join(' ')).split(' ');
}

// A typed word matches a word that STARTS with it, so results appear while the
// family is still typing. Not "contains": "art" would match "smart". A plural
// also matches its singular ("robots" finds "Robotics").
function wordMatches(words, typed) {
  if (words.some((w) => w.startsWith(typed))) return true;
  if (typed.length < 4 || !typed.endsWith('s')) return false;
  const singular = typed.slice(0, -1);
  return words.some((w) => w.startsWith(singular));
}

// Can picking this result actually open it? A class is opened by choosing its
// school, so one with no readable location would be a button that does nothing.
function canOpen(program) {
  return isCampProgram(program)
    || !!(program.program_location_id && program.program_locations?.name);
}

const placeOf = (p) => p.program_locations?.name ?? '';

// Every open program matching ALL the typed words, ordered by place and then
// start date so one school's classes sit together. [] when too little is typed.
export function searchPrograms(programs, query, districtsById = {}) {
  const normalized = normalizeSearchText(query);
  if (normalized.length < MIN_SEARCH_LENGTH) return [];
  const typed = normalized.split(' ');
  const specific = typed.filter((t) => !FILLER.has(t));
  const tokens = specific.length ? specific : typed;
  return (programs || [])
    .filter(canOpen)
    .filter((p) => {
      const words = searchWords(p, districtsById);
      return tokens.every((t) => wordMatches(words, t));
    })
    .sort((a, b) => placeOf(a).localeCompare(placeOf(b))
      || String(a.first_session_date ?? '').localeCompare(String(b.first_session_date ?? ''))
      || String(a.curriculum ?? '').localeCompare(String(b.curriculum ?? '')));
}

// "Camas P&R: Lacamas Lodge · Camas". The city is left off when the venue's own
// name already is the city, so nothing reads "Camas · Camas".
export function searchPlaceLabel(program) {
  const name = placeOf(program).trim();
  const area = (program?.program_locations?.area ?? '').trim();
  if (!area || normalizeSearchText(name) === normalizeSearchText(area)) return name;
  return name ? `${name} · ${area}` : area;
}
