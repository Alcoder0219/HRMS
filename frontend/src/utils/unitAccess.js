/**
 * Unit isolation, as the screens need to know it.
 *
 * Display only. Every list, record and export is already narrowed by the
 * server from the database, whatever the client shows; this decides which
 * choices to offer -- chiefly whether "All units" makes sense.
 *
 * The session (`/auth/me`) carries the authoritative `unitAccess`. Until it
 * has loaded, the role decides: only these see every unit, matching the
 * server's UNIT_UNRESTRICTED_ROLES.
 */
export const UNIT_UNRESTRICTED_ROLES = ['SUPER_ADMIN', 'COMPANY_ADMIN'];

export const resolveUnitAccess = (user) => {
  if (!user) return { all: false, units: [], loaded: false };
  if (user.unitAccess) {
    return { all: Boolean(user.unitAccess.all), units: user.unitAccess.units ?? [], loaded: true };
  }
  return { all: UNIT_UNRESTRICTED_ROLES.includes(user.role), units: [], loaded: false };
};

/**
 * The label for the empty choice of a unit filter: "All units" for someone who
 * sees every unit, "All my units" for a multi-unit account, and null -- no
 * empty choice at all -- for someone confined to one unit.
 */
export const allUnitsLabel = ({ all }, optionCount) => {
  if (all) return 'All units';
  return optionCount > 1 ? 'All my units' : null;
};

/* ------------------------------------------------ unit access permissions */

const idOf = (value) => (value === null || value === undefined || value === '' ? null : String(value._id ?? value));

/**
 * An account's default unit: its linked employee's current unit. `known` is
 * the server's `defaultUnit` for the saved link, used for the name when the
 * employee record carries only the unit id. Null with no employee, a deleted
 * one, or one with no unit yet.
 */
export const employeeUnitOf = (employee, known = null) => {
  if (!employee || typeof employee !== 'object' || employee.deletedAt) return null;
  const unit = employee.unitId;
  if (!unit) return null;
  if (typeof unit === 'object') return { _id: idOf(unit), name: unit.name ?? null, code: unit.code ?? null, isActive: unit.isActive !== false };
  if (known && idOf(known) === idOf(unit)) return { ...known, _id: idOf(known) };
  return { _id: idOf(unit), name: null, code: null, isActive: true };
};

/** The additional units to save: each once, never the default unit. */
export const additionalUnitIds = (selected = [], defaultUnit = null) => {
  const defaultId = idOf(defaultUnit);
  return [...new Set(selected.map(idOf).filter(Boolean))].filter((unitId) => unitId !== defaultId);
};

/**
 * The rows of the Unit Access Permissions checklist.
 *
 *   units       the units this administrator may grant (the server lists only
 *               active units within their own reach)
 *   defaultUnit the linked employee's unit -- always ticked, cannot be unticked
 *   selected    the additional unit ids currently ticked
 *   held        the additional units the account already has, as the server
 *               described them -- so one that is inactive, or outside this
 *               administrator's reach, is still shown rather than silently lost
 *
 * Each row: { _id, name, isDefault, checked, locked, inactive }. The default
 * unit comes first, then the rest by name.
 */
export const unitAccessRows = ({ units = [], defaultUnit = null, selected = [], held = [] } = {}) => {
  const defaultId = idOf(defaultUnit);
  const chosen = new Set(selected.map(idOf));
  const rows = new Map();

  units.forEach((unit) => {
    const unitId = idOf(unit);
    rows.set(unitId, {
      _id: unitId,
      name: unit.name,
      isDefault: unitId === defaultId,
      checked: unitId === defaultId || chosen.has(unitId),
      locked: unitId === defaultId,
      inactive: false,
    });
  });

  if (defaultId && !rows.has(defaultId)) {
    rows.set(defaultId, {
      _id: defaultId,
      name: defaultUnit.name ?? 'Linked employee’s unit',
      isDefault: true,
      checked: true,
      locked: true,
      inactive: defaultUnit.isActive === false,
    });
  }

  held.forEach((unit) => {
    const unitId = idOf(unit);
    if (!unitId || rows.has(unitId) || !chosen.has(unitId)) return;
    const inactive = unit.isActive === false;
    // Active but not grantable here: it is outside this administrator's units,
    // which the server will not let them change.
    rows.set(unitId, { _id: unitId, name: unit.name ?? 'Unit', isDefault: false, checked: true, locked: !inactive, inactive });
  });

  return [...rows.values()].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || String(a.name).localeCompare(String(b.name)));
};

export default { UNIT_UNRESTRICTED_ROLES, resolveUnitAccess, allUnitsLabel, employeeUnitOf, additionalUnitIds, unitAccessRows };
