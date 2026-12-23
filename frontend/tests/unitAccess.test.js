import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  additionalUnitIds,
  allUnitsLabel,
  employeeUnitOf,
  resolveUnitAccess,
  unitAccessRows,
} from '../src/utils/unitAccess.js';

const UNITS = [
  { _id: 'co', name: 'Camel Oil' },
  { _id: 'eaw', name: 'East Africa Warehouse' },
  { _id: 'af', name: 'Amsons Foundation' },
  { _id: 'ho', name: 'Head Office' },
];

test('the linked employee’s unit is the default: first, ticked and locked', () => {
  const rows = unitAccessRows({ units: UNITS, defaultUnit: { _id: 'co', name: 'Camel Oil' }, selected: ['eaw'] });
  assert.deepEqual(
    rows.map((row) => [row.name, row.isDefault, row.checked, row.locked]),
    [
      ['Camel Oil', true, true, true],
      ['Amsons Foundation', false, false, false],
      ['East Africa Warehouse', false, true, false],
      ['Head Office', false, false, false],
    ],
  );
});

test('without a linked employee every unit is a plain choice, none ticked by default', () => {
  const rows = unitAccessRows({ units: UNITS, defaultUnit: null, selected: [] });
  assert.ok(rows.every((row) => !row.isDefault && !row.checked && !row.locked));
});

test('the default unit is never saved as an additional unit, and nothing twice', () => {
  assert.deepEqual(additionalUnitIds(['co', 'eaw', 'eaw', 'af'], { _id: 'co' }), ['eaw', 'af']);
  assert.deepEqual(additionalUnitIds(['eaw'], null), ['eaw']);
  assert.deepEqual(additionalUnitIds([], { _id: 'co' }), []);
});

test('a held unit that is inactive stays visible and removable; one outside my reach is locked', () => {
  const rows = unitAccessRows({
    units: UNITS.slice(0, 2),
    selected: ['old', 'far'],
    held: [
      { _id: 'old', name: 'Closed Depot', isActive: false },
      { _id: 'far', name: 'Far Unit', isActive: true },
    ],
  });
  const byId = Object.fromEntries(rows.map((row) => [row._id, row]));
  assert.equal(byId.old.inactive, true);
  assert.equal(byId.old.locked, false);
  assert.equal(byId.far.locked, true);
});

test('the default unit is shown even when it is not in the grantable list', () => {
  const rows = unitAccessRows({ units: [UNITS[1]], defaultUnit: { _id: 'co', name: 'Camel Oil' } });
  assert.deepEqual(rows[0], { _id: 'co', name: 'Camel Oil', isDefault: true, checked: true, locked: true, inactive: false });
});

test('the default unit follows the employee record, not a stale saved value', () => {
  assert.deepEqual(employeeUnitOf({ unitId: { _id: 'eaw', name: 'East Africa Warehouse' } }), {
    _id: 'eaw',
    name: 'East Africa Warehouse',
    code: null,
    isActive: true,
  });
  // Saved link: the employee carries only the id; the server's defaultUnit names it.
  assert.equal(employeeUnitOf({ unitId: 'co' }, { _id: 'co', name: 'Camel Oil' }).name, 'Camel Oil');
  assert.equal(employeeUnitOf({ unitId: 'eaw' }, { _id: 'co', name: 'Camel Oil' }).name, null, 'a different unit is not misnamed');
  assert.equal(employeeUnitOf({ unitId: null }), null);
  assert.equal(employeeUnitOf({ unitId: 'co', deletedAt: '2026-01-01' }), null, 'a deleted employee gives no default');
  assert.equal(employeeUnitOf(null), null);
});

test('the session decides once loaded; until then only Super Admin and Company Admin see every unit', () => {
  assert.deepEqual(resolveUnitAccess({ role: 'HR', unitAccess: { all: false, units: [{ _id: 'a', name: 'A' }] } }), {
    all: false,
    units: [{ _id: 'a', name: 'A' }],
    loaded: true,
  });
  assert.equal(resolveUnitAccess({ role: 'SUPER_ADMIN' }).all, true);
  assert.equal(resolveUnitAccess({ role: 'COMPANY_ADMIN' }).all, true);
  assert.equal(resolveUnitAccess({ role: 'HR' }).all, false);
  assert.equal(resolveUnitAccess({ role: 'HOD' }).all, false);
  assert.equal(resolveUnitAccess(null).all, false);
});

test('"All units" is offered only to accounts that see every unit', () => {
  assert.equal(allUnitsLabel({ all: true }, 4), 'All units');
  assert.equal(allUnitsLabel({ all: false }, 2), 'All my units', 'a multi-unit HOD');
  assert.equal(allUnitsLabel({ all: false }, 1), null, 'HR in one unit gets no "all" choice');
  assert.equal(allUnitsLabel({ all: false }, 0), null);
});
