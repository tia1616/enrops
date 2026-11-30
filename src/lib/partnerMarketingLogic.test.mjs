// Marketing on the partner portal (20261123r).
import {
  typesText, wantedAsks, askLine, fileProblemForAsk, indexMedia, mediaKey, shareName, extOfPath, mediaGaps,
  galleryGroups, zipName, uniqueNames, isPicture, dayLabel, leadLabel, classDueDate, dueText, MARKETING_ITEMS,
} from './partnerMarketingLogic.js';
import { partnerTodo } from './partnerTodo.js';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.error(`FAIL  ${name} (got ${JSON.stringify(actual)})`); }
}

eq('one type', typesText(['pdf']), 'PDF');
eq('two types', typesText(['jpg', 'pdf']), 'PDF or JPG');
eq('three types, display order', typesText(['png', 'pdf', 'jpg']), 'PDF, JPG or PNG');

const flyer = { item_key: 'flyer', wanted: true, file_types: ['pdf', 'jpg'], needs_logo: true, needs_accessible: true, note: '8.5x11' };
const social = { item_key: 'social_graphic', wanted: false, file_types: ['png'] };
eq('only wanted asks, in order', wantedAsks([social, flyer]).map((a) => a.item_key), ['flyer']);
eq('ask line', askLine(flyer, 'Happy Valley'), "PDF or JPG · with Happy Valley's logo · accessible (ADA)");
// Social graphics are never asked to be accessible (Jessica 2026-11-23), even if a row says so.
eq('social graphic never says accessible', askLine({ item_key: 'social_graphic', wanted: true, file_types: ['png'], needs_logo: true, needs_accessible: true }, 'HV'), "PNG · with HV's logo");

const file = (name, type, size = 1000) => ({ name, type, size });
eq('accepted type', fileProblemForAsk(file('f.pdf', 'application/pdf'), flyer, 'Happy Valley'), null);
eq('type the partner did not tick', fileProblemForAsk(file('f.png', 'image/png'), flyer, 'Happy Valley'), 'Happy Valley takes PDF or JPG for a flyer.');
eq('not a usable file', fileProblemForAsk(file('f.docx', 'application/msword'), flyer), 'Use a PDF, JPG or PNG.');
eq('too big', fileProblemForAsk(file('f.pdf', 'application/pdf', 11 * 1024 * 1024), flyer), 'That file is over 10 MB. Try a smaller one.');

const rows = [
  { program_id: 'p1', camp_session_id: null, item_key: 'flyer', storage_path: 'o/a.pdf' },
  { program_id: null, camp_session_id: 'c1', item_key: 'flyer', storage_path: 'o/b.jpg' },
];
const idx = indexMedia(rows);
eq('class media keyed by kind', idx.has(mediaKey('class', 'p1', 'flyer')), true);
eq('camp media keyed by kind', idx.has(mediaKey('camp', 'c1', 'flyer')), true);

eq('share name says what it is', shareName('Robotics Builders: Carnival', 'Winter 2027', 'flyer', 'pdf'), 'Robotics Builders Carnival - Winter 2027 - Flyer.pdf');
eq('share name without a term', shareName('', '', 'social_graphic', 'png'), 'Class - Social graphic.png');
eq('ext of path', extOfPath('org/abc.JPG'), 'jpg');

const classes = [
  { kind: 'class', class_id: 'p1', status: 'open' },
  { kind: 'class', class_id: 'p2', status: 'open' },
  { kind: 'class', class_id: 'p3', status: 'cancelled' },
  { kind: 'camp', class_id: 'c1', status: 'open' },
];
eq('gaps: missing on open classes only', mediaGaps(classes, [flyer, social], rows).map((g) => [g.item.key, g.count]), [['flyer', 1]]);
eq('gaps: nothing asked, nothing missing', mediaGaps(classes, [social], rows), []);

// The provider's To do list: amber, never red, one per kind, to Classes.
const s = { business: [], instructors: { columns: [] } };
const todo = partnerTodo({ s, instructors: [], orgName: 'J2S', today: '2026-11-23', mediaGaps: mediaGaps(classes, [flyer], rows), partnerName: 'Happy Valley' });
eq('to do: one amber item', todo.map((t) => [t.key, t.tone]), [['media:flyer', 'warn']]);
eq('to do: text', todo[0]?.text, 'Happy Valley asks for a flyer on each class. 1 class still needs one.');
eq('to do: goes to the flyer asks', todo[0]?.action, { type: 'tab', tab: 'marketing', label: 'Go to the flyer asks' });

// The gallery: only files that are in, grouped by term, cancelled classes out.
{
  const groups = [
    { key: 'WI27', label: 'Winter 2027', classes: [classes[0], classes[1], classes[2]] },
    { key: 'SP27', label: 'Spring 2027', classes: [classes[3]] },
  ];
  const media2 = [...rows, { program_id: 'p3', camp_session_id: null, item_key: 'flyer', storage_path: 'o/c.pdf' }];
  const g = galleryGroups(groups, media2);
  eq('gallery: by term, only what is in', g.map((x) => [x.label, x.cards.map((k) => k.c.class_id)]), [['Winter 2027', ['p1']], ['Spring 2027', ['c1']]]);
  eq('gallery: card name says what it is', g[0].cards[0].name, ' - Winter 2027 - Flyer.pdf'.replace(/^/, 'Class'));
  // 20261124m: a file added before the partner asked still shows.
  const unasked = galleryGroups(groups, [{ program_id: 'p2', camp_session_id: null, item_key: 'social_graphic', storage_path: 'o/s.png' }]);
  eq('gallery: a file nobody asked for still shows', unasked.map((x) => x.cards.map((k) => [k.c.class_id, k.ask.item_key])), [[['p2', 'social_graphic']]]);
  eq('gallery: nothing in, nothing shown', galleryGroups(groups, []), []);
}
eq('zip name', zipName('Journey to STEAM', 'Winter 2027'), 'Journey to STEAM - Winter 2027 - flyers and graphics.zip');
eq('unique names in one zip', uniqueNames(['a.pdf', 'b.jpg', 'A.pdf', 'a.pdf']), ['a.pdf', 'b.jpg', 'A (2).pdf', 'a (3).pdf']);
eq('picture or tile', [isPicture('o/x.JPG'), isPicture('o/x.png'), isPicture('o/x.pdf')], [true, true, false]);

// Plain images and a lead time (20261130a): one rule, each class its own date.
eq('day label is the calendar date', dayLabel('2026-12-04'), 'Fri, Dec 4');
eq('no date, no label', dayLabel(null), '');
eq('lead label', [leadLabel(4), leadLabel(1), leadLabel(null), leadLabel(0)], ['4 weeks before each class starts', '1 week before each class starts', '', '']);
eq('due date = start minus the weeks, across a month and a year', [classDueDate('2027-01-12', 4), classDueDate('2027-03-02', 1)], ['2026-12-15', '2027-02-23']);
eq('no start or no lead time, no due date', [classDueDate(null, 4), classDueDate('2027-01-12', null)], [null, null]);
eq('due text', [dueText('2026-12-15', '2026-12-01'), dueText('2026-12-15', '2026-12-15'), dueText('2026-12-01', '2026-12-15'), dueText(null, '2026-12-01')],
  ['due Tue, Dec 15', 'needed now', 'needed now', '']);
eq('image ask line with a lead time', askLine({ item_key: 'image', wanted: true, file_types: ['jpg', 'png'], needs_logo: false, needs_accessible: true, lead_weeks: 4 }, 'Vancouver'),
  'JPG or PNG · needed 4 weeks before each class starts');
eq('image is an item, after the social graphic', MARKETING_ITEMS.map((i) => i.key), ['flyer', 'social_graphic', 'image']);
eq('image ask can carry the logo, like the others', askLine({ item_key: 'image', wanted: true, file_types: ['png'], needs_logo: true, needs_accessible: false }, 'Vancouver'),
  "PNG · with Vancouver's logo");
eq('image says it is for the partner\'s own posts', [MARKETING_ITEMS[2].purpose('Vancouver'), MARKETING_ITEMS[2].purpose(null)],
  ["Plain pictures with no words on them, for Vancouver's own marketing and social posts.", 'Plain pictures with no words on them, for your own marketing and social posts.']);
{
  // Today Dec 1. p1 starts Dec 10 (4 weeks: due Nov 12, needed now), p2 Feb 2
  // (due Jan 5), p3 already started (left out), p4 cancelled, p5 has its flyer.
  const cls = [
    { kind: 'class', class_id: 'p1', status: 'open', first_date: '2026-12-10' },
    { kind: 'class', class_id: 'p2', status: 'open', first_date: '2027-02-02' },
    { kind: 'class', class_id: 'p3', status: 'open', first_date: '2026-11-20' },
    { kind: 'class', class_id: 'p4', status: 'cancelled', first_date: '2027-02-02' },
    { kind: 'class', class_id: 'p5', status: 'open', first_date: '2027-02-02' },
  ];
  const have = [{ program_id: 'p5', camp_session_id: null, item_key: 'flyer', storage_path: 'o/x.pdf' }];
  const g = mediaGaps(cls, [{ ...flyer, lead_weeks: 4 }], have, '2026-12-01');
  eq('gaps: started and cancelled left out, one now, next due', g.map((x) => [x.count, x.nowCount, x.nextDue, x.leadWeeks]), [[2, 1, '2027-01-05', 4]]);
  eq('to do: lead time, now and next', partnerTodo({ s, instructors: [], orgName: 'J2S', today: '2026-12-01', mediaGaps: g, partnerName: 'Happy Valley' })[0]?.text,
    "Happy Valley asks for a flyer on each class, 4 weeks before it starts. 2 classes still need one: 1 needed now, the next is due Tue, Jan 5.");
  const later = mediaGaps(cls.slice(1, 2), [{ ...flyer, lead_weeks: 4 }], [], '2026-12-01');
  eq('to do: nothing due yet', partnerTodo({ s, instructors: [], orgName: 'J2S', today: '2026-12-01', mediaGaps: later, partnerName: 'Happy Valley' })[0]?.text,
    'Happy Valley asks for a flyer on each class, 4 weeks before it starts. 1 class still needs one: the first is due Tue, Jan 5.');
  const now = mediaGaps(cls.slice(0, 1), [{ ...flyer, lead_weeks: 4 }], [], '2026-12-01');
  eq('to do: all of them due', partnerTodo({ s, instructors: [], orgName: 'J2S', today: '2026-12-01', mediaGaps: now, partnerName: 'Happy Valley' })[0]?.text,
    "Happy Valley asks for a flyer on each class, 4 weeks before it starts. 1 class still needs one: it's needed now.");
}
eq('image share name', shareName('Minecraft Makers', 'WI27', 'image', 'jpg'), 'Minecraft Makers - WI27 - Image (no text).jpg');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
