/**
 * An employee's assigned shifts, and the primary one among them.
 *
 * `shiftId` is the primary shift -- the one attendance uses. `shiftIds` is every
 * assigned shift; records saved before it existed carry only `shiftId`.
 * Mirrors backend/services/employee/shiftAssignment.service.js, which decides.
 */

const idOf = (value) => value?._id ?? value ?? '';

/** The assigned shifts as the API returned them, each once, primary included. */
export const assignedShifts = (employee) => {
  const seen = new Map();
  [...(employee?.shiftIds ?? []), employee?.shiftId].forEach((shift) => {
    const id = idOf(shift);
    if (id && !seen.has(id)) seen.set(id, shift);
  });
  return [...seen.values()];
};

/** The form's two fields for an employee record. */
export const toShiftFields = (employee) => ({
  shiftId: idOf(employee?.shiftId),
  shiftIds: assignedShifts(employee).map(idOf),
});

/**
 * The form's two fields after the selection changed. A lone shift is the
 * primary; otherwise the primary stays while it is still selected, and is left
 * to be chosen -- never picked -- once it is removed.
 */
export const withSelectedShifts = (primary, selected) => {
  const shiftIds = [...new Set(selected.filter(Boolean))];
  if (shiftIds.length <= 1) return { shiftIds, shiftId: shiftIds[0] ?? '' };
  return { shiftIds, shiftId: shiftIds.includes(primary) ? primary : '' };
};

/** Several shifts assigned and none of them chosen as the primary. */
export const needsPrimaryShift = ({ shiftId, shiftIds = [] }) => shiftIds.length > 1 && !shiftId;
