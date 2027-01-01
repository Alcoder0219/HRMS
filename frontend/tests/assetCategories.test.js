import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILT_IN_ASSET_CATEGORIES,
  categoryCode,
  categoryLabel,
  cleanCategoryName,
  duplicateMessage,
  findDuplicateCategory,
} from '../src/utils/assetCategories.js';

const LIST = [...BUILT_IN_ASSET_CATEGORIES.slice(0, -1), { code: 'CCTV', name: 'CCTV', builtIn: false }, BUILT_IN_ASSET_CATEGORIES.at(-1)];

test('the built-in categories match the existing dropdown', () => {
  assert.deepEqual(
    BUILT_IN_ASSET_CATEGORIES.map((category) => category.name),
    ['Laptop', 'Desktop', 'Mobile', 'Sim', 'Access Card', 'Vehicle', 'Furniture', 'Tool', 'Other'],
  );
});

test('names are trimmed and inner spaces collapsed', () => {
  assert.equal(cleanCategoryName('  Multi   Function  Printer '), 'Multi Function Printer');
  assert.equal(cleanCategoryName('   '), '');
});

test('case, spacing and punctuation do not make a different category', () => {
  for (const name of ['Access Card', 'access card', 'ACCESS   CARD', 'Access-Card', ' access_card ']) {
    assert.equal(categoryCode(name), 'ACCESS_CARD', name);
  }
  assert.equal(categoryCode('---'), '');
});

test('a duplicate of a built-in or an added category is found before saving', () => {
  assert.equal(findDuplicateCategory(LIST, 'laptop').name, 'Laptop');
  assert.equal(findDuplicateCategory(LIST, 'cctv ').name, 'CCTV');
  assert.equal(findDuplicateCategory(LIST, 'Printer'), null);
  assert.equal(findDuplicateCategory(LIST, '   '), null);
});

test('an added category shows its own name; a code not in the list shows as before', () => {
  assert.equal(categoryLabel(LIST, 'CCTV'), 'CCTV', 'not "Cctv"');
  assert.equal(categoryLabel(LIST, 'ACCESS_CARD'), 'Access Card');
  assert.equal(categoryLabel(LIST, 'NEW_THING'), 'New Thing');
  assert.equal(categoryLabel(LIST, null), '—');
});

test('renaming: the category being renamed is left out, so only its case may change', () => {
  assert.equal(findDuplicateCategory(LIST, 'cctv', 'CCTV'), null, 'its own name in another case');
  assert.equal(findDuplicateCategory(LIST, 'laptop', 'CCTV').name, 'Laptop', 'another category');
});

test('a renamed category keeps its code reserved, with a message that says whose it is', () => {
  const renamed = [...LIST, { code: 'EXTERNAL_DEVICES', name: 'External Equipment', builtIn: false }];
  const clash = findDuplicateCategory(renamed, 'External Devices');
  assert.equal(clash.name, 'External Equipment');
  assert.equal(duplicateMessage(clash, 'External Devices'), 'That name is taken by "External Equipment"');
  assert.equal(duplicateMessage(findDuplicateCategory(renamed, 'external equipment'), 'external equipment'), '"External Equipment" already exists');
  assert.equal(findDuplicateCategory(renamed, 'External Devices', 'EXTERNAL_DEVICES'), null, 'renaming it back is allowed');
});
