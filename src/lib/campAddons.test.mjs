// Pins src/lib/campAddons.js (early drop-off / late pickup, 20261222a) and the
// add-on half of pricing.js calculateCart: the sign-up close rule (twin of
// supabase/functions/_shared/campAddons.ts), which add-ons an item can offer,
// and that no discount ever touches an add-on.
import { addonLastSignupDay, addonSignupOpen, offerableAddons, addonHours, cartAddon, refreshedAddonItems, withoutAddons, loadCampAddons, todayInZone, rosterAddons, rosterAddonText } from './campAddons.js';
import { calculateCart } from './pricing.js';

let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`}`);
}

// --- close rule ---
check('last sign-up day is 3 days before camp', addonLastSignupDay('2027-06-14'), '2027-06-11');
check('crosses a month', addonLastSignupDay('2027-07-02'), '2027-06-29');
check('open on the last day', addonSignupOpen('2027-06-14', '2027-06-11'), true);
check('closed the day after', addonSignupOpen('2027-06-14', '2027-06-12'), false);
check('no start date = never open', addonSignupOpen(null, '2027-01-01'), false);
check('today in a zone is a date', /^\d{4}-\d{2}-\d{2}$/.test(todayInZone('America/Los_Angeles')), true);
check('Pacific evening is still that day', todayInZone('America/Los_Angeles', new Date('2027-06-12T05:30:00Z')), '2027-06-11');

// --- what an item offers ---
const am = { id: 'am', curriculum: 'Robotics', start_time: '9:00 AM', end_time: '12:00 PM', first_session_date: '2027-06-14', class_days: ['monday'] };
const pm = { id: 'pm', curriculum: 'Games', start_time: '12:30 PM', end_time: '3:30 PM', first_session_date: '2027-06-14', class_days: ['monday'] };
const early = (p, extra = {}) => ({ id: `e-${p}`, program_id: p, kind: 'early_dropoff', start_time: '8:00 AM', end_time: '9:00 AM', price_cents: 6000, capacity: 12, full: false, ...extra });
const late = (p, extra = {}) => ({ id: `l-${p}`, program_id: p, kind: 'late_pickup', start_time: '3:30 PM', end_time: '5:30 PM', price_cents: 12500, capacity: 12, full: false, ...extra });
const loaded = [late('am'), early('am'), early('pm'), late('pm')];
const ids = (list) => list.map((o) => o.addon.id);

check('one camp: both of its own, early first',
  ids(offerableAddons({ program: am }, loaded, '2027-05-01')), ['e-am', 'l-am']);
const sadItem = { program: am, isStayAllDay: true, stayAllDay: { am, pm } };
check('Stay All Day: early before the morning, late after the afternoon only',
  ids(offerableAddons(sadItem, loaded, '2027-05-01')), ['e-am', 'l-pm']);
check('a full week is not offered',
  ids(offerableAddons({ program: am }, [early('am', { full: true }), late('am')], '2027-05-01')), ['l-am']);
check('nothing once sign-ups close', ids(offerableAddons({ program: am }, loaded, '2027-06-12')), []);
check('never on a year bundle', ids(offerableAddons({ program: am, isVip: true }, loaded, '2027-05-01')), []);
check('another camp\'s add-on is not offered', ids(offerableAddons({ program: { ...am, id: 'x' } }, loaded, '2027-05-01')), []);

check('hours: early ends when camp starts', addonHours(early('am'), am), '8:00 AM to 9:00 AM');
check('hours: late starts when camp ends (camp\'s own time)', addonHours(late('am'), am), '12:00 PM to 5:30 PM');
check('cart copy carries no capacity or full flag', Object.keys(cartAddon(early('am'))).sort(),
  ['end_time', 'id', 'kind', 'price_cents', 'program_id', 'start_time']);

// --- a saved cart, re-read for EVERY child ---
const kid = (addons) => ({ items: [{ program: am, addons }] });
const now60 = [cartAddon(early('am'))];
check('nothing changed = no rewrite', refreshedAddonItems([kid(now60), { items: [] }], loaded, '2027-05-01'), []);
const moved = refreshedAddonItems([kid(now60), kid(now60)], [early('am', { price_cents: 7000 })], '2027-05-01');
check('a new price reaches both children, not just the one on screen', moved.map((m) => [m.index, m.items[0].addons[0].price_cents]), [[0, 7000], [1, 7000]]);
check('a full one drops out', refreshedAddonItems([kid(now60)], [early('am', { full: true })], '2027-05-01')[0].items[0].addons, []);

check('a refused one comes off every child', withoutAddons([kid(now60), { items: [] }, kid(now60)], ['e-am']).map((m) => [m.index, m.items[0].addons.length]),
  now60[0].id === 'e-am' ? [[0, 0], [2, 0]] : 'fixture id changed');

const fake = (rows, flags) => ({
  from: () => ({ select: () => ({ in: () => ({ eq: async () => rows }) }) }),
  rpc: async () => flags,
});
const okRows = { data: [{ id: 'e-am', program_id: 'am' }], error: null };
check('a failed read is null, never "nothing offered"', await loadCampAddons(fake({ data: null, error: {} }, {}), ['am']), null);
check('a failed full check is null too', await loadCampAddons(fake(okRows, { data: null, error: {} }), ['am']), null);
check('no add-ons is an empty list', await loadCampAddons(fake({ data: [], error: null }, {}), ['am']), []);

// --- pricing: added after every discount ---
const camp = { ...am, price_cents: 30000, early_bird_price_cents: null, early_bird_deadline: null };
const cart = (children, promo = null) => ({ children, promo, sibling_discount_pct: 10, timezone: 'UTC' });
const plain = calculateCart(cart([{ child_index: 0, items: [{ program: camp }] }]));
const withAddons = calculateCart(cart([{ child_index: 0, items: [{ program: camp, addons: [cartAddon(early('am')), cartAddon(late('am'))] }] }]));
check('add-ons add their full price to the total', withAddons.total_cents - plain.total_cents, 18500);
check('and to the line\'s amount', withAddons.lines[0].amount_cents - plain.lines[0].amount_cents, 18500);
check('addons_total_cents', withAddons.addons_total_cents, 18500);
check('subtotal is the camp alone', withAddons.subtotal_cents, plain.subtotal_cents);

const sib = (addons) => calculateCart(cart([
  { child_index: 0, items: [{ program: camp }] },
  { child_index: 1, items: [{ program: camp, addons }] },
]));
const sibPlain = sib([]);
const sibAdd = sib([cartAddon(early('am'))]);
check('sibling discount is on the camp only', sibAdd.sibling_total_cents, sibPlain.sibling_total_cents);
check('sibling\'s add-on at full price', sibAdd.lines[1].amount_cents - sibPlain.lines[1].amount_cents, 6000);

const promo = { code: 'TEN', discount_type: 'percent', discount_value: 50 };
const promoPlain = calculateCart(cart([{ child_index: 0, items: [{ program: camp }] }], promo));
const promoAdd = calculateCart(cart([{ child_index: 0, items: [{ program: camp, addons: [cartAddon(late('am'))] }] }], promo));
check('a code never touches the add-on', promoAdd.promo_discount_cents, promoPlain.promo_discount_cents);
check('total = discounted camp + full add-on', promoAdd.total_cents, promoPlain.total_cents + 12500);

// --- rosters ---
const rosterReg = { registration_addons: [
  { status: 'pending', camp_addons: { kind: 'late_pickup', start_time: '3:00 PM', end_time: '5:30 PM' } },
  { status: 'confirmed', camp_addons: { kind: 'early_dropoff', start_time: '8:00 AM', end_time: '9:00 AM' } },
  { status: 'not_running', camp_addons: { kind: 'early_dropoff', start_time: '7:30 AM', end_time: '9:00 AM' } },
  { status: 'pending', camp_addons: null },
] };
check('roster: early first, off ones and unreadable ones dropped',
  rosterAddons(rosterReg).map((a) => a.badge), ['Early drop-off 8:00 AM', 'Late pickup 5:30 PM']);
check('roster: pending marked', rosterAddons(rosterReg).map((a) => a.pending), [false, true]);
check('roster CSV text', rosterAddonText(rosterReg), 'Early drop-off 8:00 AM; Late pickup 5:30 PM (not confirmed yet)');
check('roster: none = empty', rosterAddonText({}), '');

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
