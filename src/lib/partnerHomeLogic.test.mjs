// Plain-node test (repo convention: see scripts/run-src-tests.mjs).
import { totalGlance, attentionItems } from './partnerHomeLogic.js';

let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; } else { fail++; console.error('FAIL', name); } }

// totalGlance
const t = totalGlance([{ running: 2, upcoming: 1, children: 30 }, { running: 1, upcoming: 0, children: 12 }]);
ok('adds running', t.running === 3);
ok('adds upcoming', t.upcoming === 1);
ok('adds children', t.children === 42);
ok('not partial', t.partial === false);
const p = totalGlance([{ running: 1, upcoming: 0, children: 5 }, null]);
ok('a failed provider is left out and flagged', p.running === 1 && p.partial === true);
ok('empty is zeros', totalGlance([]).running === 0 && totalGlance(null).children === 0);

// attentionItems
const m = { partner_id: 'p1', organization_name: 'Journey to STEAM' };
const good = { tone: 'good' }, warn = { tone: 'warn' }, bad = { tone: 'bad' }, review = { tone: 'review' };
const gapText = (g) => `${g.item.plural} for ${g.count}`;

ok('all current: nothing', attentionItems(
  [{ m, summary: { business: [{ label: 'Insurance', badge: good }, { label: 'W-9', badge: warn }], instructors: { total: 2, current: 2, badge: good } } }],
  [], gapText).length === 0);

const items = attentionItems(
  [{ m, summary: { business: [{ label: 'Insurance', badge: bad }, { label: 'Agreement', badge: review }, { label: 'W-9', badge: good }], instructors: { total: 3, current: 1, badge: bad } } }],
  [{ m, gaps: [{ item: { key: 'flyer', plural: 'Flyers' }, count: 2, nowCount: 1 }, { item: { key: 'image', plural: 'Images' }, count: 3, nowCount: 0 }] }],
  gapText);
ok('names every missing document', items[0].text === 'Needs Insurance, Agreement' && items[0].to === '/partner/p1#documents' && items[0].tone === 'bad');
ok('instructors not current', items[1].text === '1 of 3 instructors current' && items[1].to === '/partner/p1#instructors');
ok('a due flyer is amber, to Flyers', items[2].tone === 'attention' && items[2].to === '/partner/flyers' && items[2].text === 'Flyers for 2');
ok('a flyer not due yet is not listed', items.length === 3);
ok('no instructors: no line', attentionItems([{ m, summary: { business: [], instructors: { total: 0, current: 0, badge: null } } }], [], gapText).length === 0);
ok('one instructor reads singular', attentionItems([{ m, summary: { business: [], instructors: { total: 1, current: 0, badge: bad } } }], [], gapText)[0].text === '0 of 1 instructor current');
ok('keys are unique', new Set(items.map((i) => i.key)).size === items.length);

console.log(`partnerHomeLogic: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
