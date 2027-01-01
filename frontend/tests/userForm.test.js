import { test } from 'node:test';
import assert from 'node:assert/strict';

import { linkedEmployeeId, saveErrorMessage } from '../src/utils/userForm.js';

test('no linked employee is sent as null, never an empty string', () => {
  assert.equal(linkedEmployeeId(null), null);
  assert.equal(linkedEmployeeId(undefined), null);
  assert.equal(linkedEmployeeId({}), null, 'a picker value with no id');
  assert.equal(linkedEmployeeId({ _id: '6b0966817b2c2042029d30a7', firstName: 'Baraka' }), '6b0966817b2c2042029d30a7');
  assert.equal(linkedEmployeeId({ id: '6b0966817b2c2042029d30a7' }), '6b0966817b2c2042029d30a7');
});

test('a validation refusal names the field in the form\'s own words', () => {
  assert.equal(
    saveErrorMessage({ status: 422, message: 'Validation failed', details: [{ field: 'employeeId', message: '"employeeId" is not allowed to be empty', in: 'body' }] }),
    'Linked employee is not allowed to be empty',
  );
  assert.equal(
    saveErrorMessage({
      status: 422,
      message: 'Validation failed',
      details: [
        { field: 'email', message: '"email" must be a valid email' },
        { field: 'password', message: 'The password must contain an uppercase letter' },
        { field: 'unitIds.0', message: '"unitIds[0]" must only contain hexadecimal characters' },
      ],
    }),
    'Email address must be a valid email. Initial password: The password must contain an uppercase letter. Unit access must only contain hexadecimal characters',
  );
  // From the database layer: already a sentence.
  assert.equal(saveErrorMessage({ status: 422, details: [{ field: 'role', message: 'NOT_A_ROLE is not a valid role' }] }), 'Role: NOT_A_ROLE is not a valid role');
});

test('other refusals keep their own message; server faults stay generic', () => {
  assert.equal(saveErrorMessage({ status: 409, message: 'That email address already has an account' }), 'That email address already has an account');
  assert.equal(saveErrorMessage({ status: 403, message: 'That employee belongs to a unit outside your access' }), 'That employee belongs to a unit outside your access');
  assert.equal(saveErrorMessage({ status: 500, message: 'Cannot read properties of undefined' }), 'The account could not be saved');
  assert.equal(saveErrorMessage(undefined), 'The account could not be saved');
});
