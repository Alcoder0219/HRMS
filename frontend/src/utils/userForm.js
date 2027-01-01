/**
 * The New user / Edit user form: what it sends, and how a refusal reads.
 */

/**
 * The linked employee's id, or null when none is linked.
 *
 * Never '': the form once sent `getRowId(employee) ?? null`, and getRowId
 * answers '' for a missing row, which `??` lets through. The server refuses an
 * empty employee id, so every unlinked account failed with "Validation failed".
 */
export const linkedEmployeeId = (employee) => {
  const id = employee?._id ?? employee?.id;
  return id ? String(id) : null;
};

/** The form's own names for the fields the server may name in a refusal. */
export const USER_FIELD_LABELS = {
  email: 'Email address',
  password: 'Initial password',
  firstName: 'First name',
  lastName: 'Last name',
  phone: 'Phone',
  role: 'Role',
  employeeId: 'Linked employee',
  departmentId: 'Department',
  unitIds: 'Unit access',
  mustChangePassword: 'Require a password change',
};

const labelFor = (field, labels) => {
  const root = String(field ?? '').split('.')[0];
  return labels[root] ?? null;
};

/**
 * What to tell the user when a save is refused.
 *
 * A validation refusal carries one detail per field; each is shown in the
 * form's own words -- `"employeeId" is not allowed to be empty` becomes
 * `Linked employee is not allowed to be empty` -- instead of the bare
 * "Validation failed". Any other refusal (a duplicate email, a unit outside
 * the administrator's reach) already carries its own message. Only the
 * server's messages for the request are used, never a stack or internal error.
 */
export const saveErrorMessage = (rejection, labels = USER_FIELD_LABELS, fallback = 'The account could not be saved') => {
  const details = Array.isArray(rejection?.details) ? rejection.details : [];
  const lines = details
    .filter((detail) => detail && typeof detail.message === 'string')
    .map((detail) => {
      const label = labelFor(detail.field, labels);
      // Joi quotes the field name ("employeeId" ...); put the form's label in its place.
      const message = detail.message.replace(/^"[^"]*"\s*/, '');
      if (!label) return detail.message;
      return /^"[^"]*"/.test(detail.message) ? `${label} ${message}` : `${label}: ${detail.message}`;
    });

  const unique = [...new Set(lines)];
  if (unique.length) return unique.join('. ');
  if (rejection?.status >= 500 || !rejection?.message) return fallback;
  return rejection.message;
};

export default { linkedEmployeeId, USER_FIELD_LABELS, saveErrorMessage };
