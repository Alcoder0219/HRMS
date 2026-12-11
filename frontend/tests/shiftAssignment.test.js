import { test } from 'node:test';
import assert from 'node:assert/strict';

import { assignedShifts, needsPrimaryShift, toShiftFields, withSelectedShifts } from '../src/utils/shiftAssignment.js';

const A = { _id: 'a', name: 'General' };
const B = { _id: 'b', name: 'Night' };

test('a record with only its original shift reads as one assigned shift', () => {
  assert.deepEqual(toShiftFields({ shiftId: A }), { shiftId: 'a', shiftIds: ['a'] });
  assert.deepEqual(toShiftFields({ shiftId: A, shiftIds: [] }), { shiftId: 'a', shiftIds: ['a'] });
  assert.deepEqual(toShiftFields({ shiftId: 'a' }), { shiftId: 'a', shiftIds: ['a'] });
  assert.deepEqual(toShiftFields({}), { shiftId: '', shiftIds: [] });
  assert.deepEqual(toShiftFields(null), { shiftId: '', shiftIds: [] });
});

test('every assigned shift loads once, primary included', () => {
  assert.deepEqual(toShiftFields({ shiftId: B, shiftIds: [A, B] }), { shiftId: 'b', shiftIds: ['a', 'b'] });
  assert.deepEqual(assignedShifts({ shiftId: B, shiftIds: [A, B] }).map((shift) => shift.name), ['General', 'Night']);
});

test('a lone shift is the primary; adding more keeps it', () => {
  assert.deepEqual(withSelectedShifts('', ['a']), { shiftIds: ['a'], shiftId: 'a' });
  assert.deepEqual(withSelectedShifts('a', ['a', 'b', 'b']), { shiftIds: ['a', 'b'], shiftId: 'a' });
  assert.deepEqual(withSelectedShifts('a', []), { shiftIds: [], shiftId: '' });
});

test('removing the primary never picks another while several remain', () => {
  const next = withSelectedShifts('a', ['b', 'c']);
  assert.deepEqual(next, { shiftIds: ['b', 'c'], shiftId: '' });
  assert.equal(needsPrimaryShift(next), true);
  assert.equal(needsPrimaryShift(withSelectedShifts('a', ['b'])), false);
  assert.equal(needsPrimaryShift({ shiftIds: [], shiftId: '' }), false);
});
