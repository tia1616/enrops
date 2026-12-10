import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localTodayIso, pickupChildren, nextClasses, meetingTimes } from './parentHome.js';

const T = '2026-12-10'; // a Thursday
const cls = (o = {}) => ({
  id: o.id ?? 'r', type: 'afterschool', name: o.name ?? 'Robotics',
  student: { id: o.sid ?? 's1', first_name: o.first ?? 'Ada', last_name: 'Cole' },
  startTime: '2:30 PM', endTime: '3:30 PM', sessionDates: o.dates ?? [], firstDate: o.firstDate,
  sessionSchedule: o.schedule ?? [], sessionInfo: o.state ? { state: o.state } : null,
});

test('today is the local day, even late in the evening', () => {
  assert.equal(localTodayIso(new Date(2026, 11, 10, 23, 30)), T);
});

test('one button per child, however many classes', () => {
  const rows = pickupChildren([cls(), cls({ name: 'Chess' }), cls({ sid: 's2', first: 'Ben' })]);
  assert.deepEqual(rows.map((r) => r.id), ['s1', 's2']);
  assert.equal(rows[0].className, null);
});

test('two records for one child: both buttons, each naming its class', () => {
  const rows = pickupChildren([cls(), cls({ sid: 's2', first: 'ada', name: 'Chess' })]);
  assert.deepEqual(rows.map((r) => r.className), ['Robotics', 'Chess']);
});

test('a finished duplicate record is dropped, but a child with only finished classes keeps a button', () => {
  const rows = pickupChildren([cls({ state: 'complete' }), cls({ sid: 's2', name: 'Chess', state: 'upcoming' })]);
  assert.deepEqual(rows.map((r) => [r.id, r.className]), [['s2', null]]);
  assert.equal(pickupChildren([cls({ state: 'complete' })]).length, 1);
});

test('camp enrolments have no button', () => {
  assert.equal(pickupChildren([{ type: 'camp', student: { first_name: 'A' } }]).length, 0);
});

test('next class is after today, per child, and both classes on one day show', () => {
  const rows = nextClasses([
    cls({ id: 'a', dates: ['2026-12-03', T, '2026-12-17'] }),
    cls({ id: 'b', name: 'Chess', dates: ['2026-12-17'] }),
    cls({ id: 'c', name: 'Art', dates: ['2026-12-18'] }),
    cls({ id: 'd', sid: 's2', first: 'Ben', dates: ['2026-12-11'] }),
  ], T);
  assert.deepEqual(rows.map((r) => [r.enrollment.id, r.date]), [['d', '2026-12-11'], ['a', '2026-12-17'], ['b', '2026-12-17']]);
  assert.equal(rows[1].weekday, 'Thursday');
});

test('siblings in the same class share a card; different classes or days do not', () => {
  const kid = (id, first, programId, date) => ({ ...cls({ id, sid: id, first, dates: [date] }), programId });
  const rows = nextClasses([
    kid('a', 'Ada', 'p1', '2026-12-17'), kid('b', 'Ben', 'p1', '2026-12-17'), kid('c', 'Cy', 'p1', '2026-12-17'),
    kid('d', 'Di', 'p2', '2026-12-17'), kid('e', 'Eve', 'p1', '2026-12-18'),
  ], T);
  assert.deepEqual(rows.map((r) => [r.names, r.date]), [['Ada, Ben and Cy', '2026-12-17'], ['Di', '2026-12-17'], ['Eve', '2026-12-18']]);
});

test('a finished class has no next one; no real dates falls back only to a future start', () => {
  assert.equal(nextClasses([cls({ dates: ['2026-12-03'] })], T).length, 0);
  assert.equal(nextClasses([cls({ firstDate: '2026-11-01' })], T).length, 0);
  assert.equal(nextClasses([cls({ firstDate: '2027-01-11' })], T)[0].date, '2027-01-11');
});

test('a camp week skips the weekend and stops when it ends', () => {
  const camp = (firstDate, lastDate) => ({ type: 'camp', name: 'Camp', student: { first_name: 'A' }, firstDate, lastDate });
  assert.equal(nextClasses([camp('2026-12-21', '2026-12-25')], T)[0].date, '2026-12-21');
  assert.equal(nextClasses([camp('2026-12-07', '2026-12-18')], '2026-12-11')[0].date, '2026-12-14');
  assert.equal(nextClasses([camp('2026-12-07', '2026-12-11')], '2026-12-11').length, 0);
});

test('an early release day shows its own time', () => {
  const e = cls({ dates: ['2026-12-16'], schedule: [{ date: '2026-12-16', kind: 'session', reason: 'Early release', session_time: '12:45 PM', session_end_time: '1:45 PM' }] });
  assert.deepEqual(meetingTimes(e, '2026-12-16'), { start: '12:45 PM', end: '1:45 PM' });
  assert.deepEqual(meetingTimes(e, '2026-12-17'), { start: '2:30 PM', end: '3:30 PM' });
});
