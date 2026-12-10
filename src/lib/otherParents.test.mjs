import test from 'node:test';
import assert from 'node:assert/strict';
import { groupLogins, nameList, suggestParents } from './otherParents.js';

const dan = { first_name: 'Dan', last_name: 'N', email: 'Dan@x.com' };
const eve = { first_name: 'Eve', last_name: 'S', email: 'eve@x.com' };

test('one person with two children is one entry', () => {
  const g = groupLogins([
    { student_id: 'a', invited_email: 'dan@x.com', invited_first_name: 'Dan' },
    { student_id: 'b', invited_email: 'dan@x.com', invited_first_name: 'Dan' },
    { student_id: 'b', invited_email: 'eve@x.com', invited_first_name: 'Eve' },
  ]);
  assert.deepEqual(g.map((x) => x.rows.length), [2, 1]);
});
test('a shared second guardian is offered once, for both children', () => {
  assert.deepEqual(suggestParents([{ id: 'a', guardian: dan }, { id: 'b', guardian: dan }], []).map((s) => s.kidIds), [['a', 'b']]);
});
test('a sibling with a different second guardian is not offered to this one', () => {
  const s = suggestParents([{ id: 'a', guardian: dan }, { id: 'b', guardian: eve }, { id: 'c' }], []);
  assert.deepEqual(s.map((x) => [x.first, x.kidIds]), [['Dan', ['a', 'c']], ['Eve', ['b', 'c']]]);
});
test('somebody who already has the login is not offered it', () => {
  const rows = [{ student_id: 'a', invited_email: 'dan@x.com' }];
  assert.deepEqual(suggestParents([{ id: 'a', guardian: dan }, { id: 'b', guardian: eve }], rows).map((s) => s.first), ['Eve']);
});
test('a sibling whose other guardian has no email, or who has a do-not-release list, is not pre-ticked', () => {
  const kids = [{ id: 'a', guardian: dan }, { id: 'b', guardian: { first_name: 'Eve', last_name: 'S' } }, { id: 'c', restricted: true }];
  assert.deepEqual(suggestParents(kids, []).map((x) => x.kidIds), [['a']]);
});
test('names read as a sentence', () => {
  assert.equal(nameList(['Otto', 'Skip']), 'Otto and Skip');
  assert.equal(nameList(['Otto', 'Otto']), 'Otto');
});
