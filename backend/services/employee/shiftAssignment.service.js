import ApiError from '../../utils/ApiError.js';
import Shift from '../../models/organization/shift.model.js';

/**
 * Which shifts an employee is assigned to, and which one is primary.
 *
 * `shiftIds` is every assigned shift. `shiftId` is the PRIMARY one, always a
 * member of the list, and the only one attendance, lateness, overtime, weekly
 * offs and the reports read -- exactly as when an employee had a single shift.
 * With several assigned, the primary is always somebody's explicit choice; it
 * is never picked from the list here.
 *
 * Records saved before the list existed hold only `shiftId`, which reads as a
 * list of that one shift. They are not migrated: the list is stored the first
 * time their shifts are actually changed.
 */

const idOf = (value) => {
  const id = value?._id ?? value;
  return id ? String(id) : null;
};
const unique = (ids) => [...new Set(ids.map(idOf).filter(Boolean))];

/** Every shift assigned to this employee, the single shift of older records included. */
export const assignedShiftIds = (employee) => unique([...(employee?.shiftIds ?? []), employee?.shiftId]);

const refuse = (field, message) => ApiError.badRequest(message, [{ field, message }]);

/**
 * The `{ shiftId, shiftIds }` to store for a create or update payload, or null
 * when the payload changes neither.
 *
 * A caller that still sends only `shiftId` replaces the primary shift and
 * leaves any other assigned shifts in place.
 */
export const resolveShiftAssignment = async (payload, { existing = null, tenantId = null } = {}) => {
  const sendsList = payload.shiftIds !== undefined;
  const sendsPrimary = payload.shiftId !== undefined;
  if (!sendsList && !sendsPrimary) return null;

  const before = assignedShiftIds(existing);
  const beforePrimary = idOf(existing?.shiftId);
  const requested = idOf(payload.shiftId);

  const assigned = sendsList
    ? unique(payload.shiftIds ?? [])
    : unique([requested, ...before.filter((id) => id !== beforePrimary)]);

  // A shift already assigned may stay even if it was since deactivated; a new
  // one must be an active shift from the Shift Master.
  const added = assigned.filter((id) => !before.includes(id));
  if (added.length) {
    const found = await Shift.countDocuments({ _id: { $in: added }, tenantId: tenantId ?? null, isActive: true });
    if (found !== added.length) {
      throw refuse(sendsList ? 'shiftIds' : 'shiftId', 'A selected shift does not exist or is no longer active');
    }
  }

  if (requested && !assigned.includes(requested)) {
    throw refuse('shiftId', 'The primary shift must be one of the assigned shifts');
  }

  let primary = requested;
  if (!primary && !(sendsPrimary && assigned.length > 1) && assigned.includes(beforePrimary)) primary = beforePrimary;
  if (!primary && assigned.length === 1) [primary] = assigned;
  if (!primary && assigned.length > 1) {
    throw refuse('shiftId', 'Choose which assigned shift is the primary shift');
  }

  const unchanged =
    Boolean(existing) && primary === beforePrimary && assigned.length === before.length && assigned.every((id) => before.includes(id));
  return unchanged ? null : { shiftId: primary, shiftIds: assigned };
};

export default { assignedShiftIds, resolveShiftAssignment };
