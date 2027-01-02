import logger from '../../config/logger.js';
import ApiError from '../../utils/ApiError.js';
import { ATTENDANCE_SOURCE, AUDIT_ACTIONS } from '../../utils/constants.js';
import attendanceRepository from '../../repositories/attendance/attendance.repository.js';
import employeeRepository from '../../repositories/employee/employee.repository.js';
import Employee from '../../models/employee/employee.model.js';
import Shift from '../../models/organization/shift.model.js';
import { startOfDay, attributeShiftDay, faceSessions } from '../../helpers/attendanceRules.helper.js';
import { parseWorkbook, buildWorkbook } from '../../helpers/excel.helper.js';
import { recordAudit } from '../../helpers/audit.helper.js';
import { employeeUnitFilter } from '../../helpers/unitScope.helper.js';
import { recomputeDay, loadDayContext } from './attendance.service.js';

/**
 * Bulk ingestion: biometric device pushes and spreadsheet uploads.
 *
 * Both share one shape -- resolve employees by code, group punches by
 * employee-day, append, then recompute each affected day exactly once. The
 * grouping matters: a device sending eight punches for one person would
 * otherwise trigger eight recomputes of the same day.
 */

export const IMPORT_COLUMNS = [
  { header: 'Employee Code', key: 'employeeCode', width: 16, required: true },
  { header: 'Date', key: 'date', width: 14, required: true },
  { header: 'Check In', key: 'checkIn', width: 14 },
  { header: 'Check Out', key: 'checkOut', width: 14 },
  { header: 'Status', key: 'status', width: 16 },
  { header: 'Remarks', key: 'remarks', width: 28 },
];

/**
 * Accepts a Date, an Excel serial, `YYYY-MM-DD HH:mm`, or a bare `HH:mm`
 * against a known day. Spreadsheets are inconsistent about which they produce,
 * and rejecting all but one shape makes the importer unusable in practice.
 */
const parseDateTime = (value, dayHint = null) => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;

  const text = String(value).trim();

  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(text) && dayHint) {
    const [hours, minutes] = text.split(':').map(Number);
    const result = new Date(dayHint);
    result.setHours(hours, minutes, 0, 0);
    return result;
  }

  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

/** Resolves employee codes to records in one query rather than per row. */
const loadEmployeeMap = async (tenantId, codes, scope = {}) => {
  const unique = [...new Set(codes.filter(Boolean).map((code) => String(code).toUpperCase()))];
  if (!unique.length) return new Map();

  const employees = await Employee.find({
    tenantId: tenantId ?? null,
    employeeCode: { $in: unique },
    deletedAt: null,
    // Narrows a person's upload to their unit(s); the biometric path passes nothing.
    ...scope,
  })
    .populate([{ path: 'departmentId', select: '_id' }])
    .lean();

  return new Map(employees.map((employee) => [employee.employeeCode, employee]));
};

/**
 * What happened to one punch in a biometric batch.
 *
 * Reported per punch, keyed by the caller's `ref`, so a caller holding raw
 * device events can record the outcome against each one.
 */
export const PUNCH_OUTCOME = {
  IMPORTED: 'IMPORTED',
  DUPLICATE: 'DUPLICATE',
  HELD: 'HELD',
  FAILED: 'FAILED',
  UNKNOWN_EMPLOYEE: 'UNKNOWN_EMPLOYEE',
  INVALID: 'INVALID',
};

/** The shifts of everyone in a batch, in one query. */
const loadShiftMap = async (employees) => {
  const ids = [...new Set([...employees.values()].map((employee) => employee.shiftId).filter(Boolean).map(String))];
  if (!ids.length) return new Map();

  const shifts = await Shift.find({ _id: { $in: ids } }).lean();
  return new Map(shifts.map((shift) => [String(shift._id), shift]));
};

/**
 * Why a day must not be re-derived from new punches, or null when it may be.
 *
 * A locked day has been paid against. A MANUAL or regularized day carries a
 * human's correction, and those are written WITHOUT the rules engine -- so
 * recomputing it because a late punch arrived would throw the correction away
 * and replace it with whatever the engine makes of the raw punches. The punch
 * is held instead, visibly, for someone with the authority to decide.
 */
export const holdReason = (existing, { allowCorrectedDays }) => {
  if (!existing) return null;
  if (existing.isLocked) return 'The attendance period is locked for payroll';
  if (allowCorrectedDays) return null;
  if (existing.isRegularized) return 'The day was corrected by an approved regularization';
  if (existing.source === ATTENDANCE_SOURCE.MANUAL) return 'The day was corrected manually';
  return null;
};

/**
 * Applies grouped punches and recomputes each affected day once.
 *
 * The day context (shift, policy, holidays) is loaded per employee-day; a
 * shared holiday list is passed down so a 5,000-punch batch does not re-query
 * the calendar for every row.
 *
 * A punch already on the day -- same instant, same device -- is skipped rather
 * than appended a second time. That is what makes a re-sync, a back-dated pull
 * or a device re-upload safe on every path, including the direct push endpoint
 * that has no event store in front of it. A day that gains nothing new is not
 * recomputed at all.
 */
const applyGroups = async (groups, { source, req, allowCorrectedDays = false }) => {
  let applied = 0;
  const failures = [];
  const outcomes = [];

  for (const [key, group] of groups) {
    const settle = (punches, status, reason = null, day = null) =>
      punches.forEach((punch) =>
        outcomes.push({ ref: punch.ref, status, reason, attendanceDate: day, employeeId: group.employee._id }),
      );

    try {
      const existing = await attendanceRepository.findByEmployeeAndDate(group.employee._id, group.day);

      const held = holdReason(existing, { allowCorrectedDays });
      if (held) {
        settle(group.punches, PUNCH_OUTCOME.HELD, held, group.day);
        continue;
      }

      const present = new Set(
        (existing?.punches ?? []).map((punch) => `${new Date(punch.time).getTime()}|${punch.deviceId ?? ''}`),
      );

      const fresh = [];
      group.punches.forEach((punch) => {
        const identity = `${punch.time.getTime()}|${punch.deviceId ?? ''}`;

        if (present.has(identity)) {
          settle([punch], PUNCH_OUTCOME.DUPLICATE, 'Already on the attendance day', group.day);
          return;
        }

        present.add(identity);
        fresh.push(punch);
      });

      if (!fresh.length) continue;

      await attendanceRepository.upsertDay(group.employee._id, group.day, {
        set: { tenantId: group.employee.tenantId ?? null },
        setOnInsert: { markedBy: req?.user?.id ?? null, source },
        // `ref` is the caller's bookkeeping, not part of the punch.
        push: { punches: { $each: fresh.map(({ ref: _ref, ...punch }) => punch) } },
      });

      const context = await loadDayContext(group.employee, group.day, {
        holidays: group.holidays,
      });

      await recomputeDay(group.employee, group.day, { context, req, source });
      applied += 1;
      settle(fresh, PUNCH_OUTCOME.IMPORTED, null, group.day);
    } catch (error) {
      logger.error('Failed to apply attendance batch entry', { key, error: error.message });
      failures.push({ key, error: error.message });
      settle(group.punches, PUNCH_OUTCOME.FAILED, error.message.slice(0, 300), group.day);
    }
  }

  return { applied, failures, outcomes };
};

/* -------------------------------------------------------------------------- */
/*                              Biometric ingest                              */
/* -------------------------------------------------------------------------- */

/**
 * Device push endpoint, and the one path every biometric punch takes.
 *
 * Deliberately tolerant of unknown employee codes and duplicate timestamps:
 * a turnstile pushes what it read, and rejecting an entire batch because one
 * badge is unrecognised would lose a day of real attendance for everyone else.
 * Unknown codes are reported back so the device roster can be reconciled.
 *
 * `auditEntityId` names what the audit entry points at. It defaults to the
 * calling user, which is right for a push made through the API, but a scheduled
 * device sync has no user behind it -- and `entityId` is required on an audit
 * log, so without this the entry for every automatic sync would fail
 * validation and be dropped. Those callers pass the device instead.
 *
 * `allowCorrectedDays` lets a punch through onto a day a human corrected. Off
 * for every automatic path; only an administrator re-applying held events
 * turns it on, and that is an explicit, audited decision.
 *
 * Each punch may carry a `ref`, echoed back on its entry in `outcomes`, so a
 * caller holding raw device events can record what became of each one.
 */
export const ingestBiometric = async (
  { deviceId, punches = [], auditEntityId = null, allowCorrectedDays = false },
  req,
  // Set only by the HTTP endpoint, to the caller's unit(s). Device sync and the
  // ADMS receiver pass nothing and are unchanged.
  { employeeScope = {} } = {},
) => {
  if (!punches.length) throw ApiError.badRequest('No punches were supplied');

  const tenantId = req.user.tenantId ?? null;
  const employees = await loadEmployeeMap(tenantId, punches.map((punch) => punch.employeeCode), employeeScope);
  const shifts = await loadShiftMap(employees);

  const unknownCodes = new Set();
  const invalidRows = [];
  const groups = new Map();
  const outcomes = [];

  /**
   * One calendar fetch for the whole batch window.
   *
   * Opened a day early: a night-shift exit is filed against the day its shift
   * began, which can be the day before the earliest punch in the batch.
   */
  const times = punches.map((punch) => new Date(punch.timestamp)).filter((date) => !Number.isNaN(date.getTime()));
  const holidays = times.length
    ? await attendanceRepository.findHolidays(
        tenantId,
        new Date(Math.min(...times) - 86_400_000),
        new Date(Math.max(...times)),
      )
    : [];

  punches.forEach((punch, index) => {
    const code = String(punch.employeeCode ?? '').toUpperCase();
    const employee = employees.get(code);

    if (!employee) {
      unknownCodes.add(code || `(row ${index + 1})`);
      outcomes.push({ ref: punch.ref, status: PUNCH_OUTCOME.UNKNOWN_EMPLOYEE, reason: `No active employee with code ${code}` });
      return;
    }

    const time = new Date(punch.timestamp);
    if (Number.isNaN(time.getTime())) {
      invalidRows.push({ index, reason: 'Unreadable timestamp' });
      outcomes.push({ ref: punch.ref, status: PUNCH_OUTCOME.INVALID, reason: 'Unreadable timestamp' });
      return;
    }

    // The shift day, which for a night shift is not always the calendar day.
    const day = attributeShiftDay(time, shifts.get(String(employee.shiftId ?? '')));
    const key = `${employee._id}-${day.getTime()}`;

    if (!groups.has(key)) {
      groups.set(key, { employee, day, punches: [], holidays });
    }

    groups.get(key).punches.push({
      time,
      source: ATTENDANCE_SOURCE.BIOMETRIC,
      direction: punch.direction ?? 'UNKNOWN',
      deviceId: deviceId ?? punch.deviceId ?? null,
      note: punch.note ?? null,
      ref: punch.ref,
    });
  });

  const applied = await applyGroups(groups, {
    source: ATTENDANCE_SOURCE.BIOMETRIC,
    req,
    allowCorrectedDays,
  });

  const { failures } = applied;
  outcomes.push(...applied.outcomes);

  const count = (status) => outcomes.filter((outcome) => outcome.status === status).length;

  await recordAudit({
    req,
    entity: 'Attendance',
    entityId: auditEntityId ?? employeeRepository.toObjectId(req.user.id),
    action: AUDIT_ACTIONS.IMPORT,
    metadata: {
      source: 'BIOMETRIC',
      deviceId,
      received: punches.length,
      daysUpdated: applied.applied,
      duplicates: count(PUNCH_OUTCOME.DUPLICATE),
      held: count(PUNCH_OUTCOME.HELD),
      unknownCodes: [...unknownCodes],
      ...(allowCorrectedDays ? { allowCorrectedDays: true } : {}),
    },
  });

  logger.info('Biometric batch ingested', {
    deviceId,
    received: punches.length,
    daysUpdated: applied.applied,
    duplicates: count(PUNCH_OUTCOME.DUPLICATE),
    held: count(PUNCH_OUTCOME.HELD),
    unknown: unknownCodes.size,
  });

  return {
    received: punches.length,
    daysUpdated: applied.applied,
    imported: count(PUNCH_OUTCOME.IMPORTED),
    duplicates: count(PUNCH_OUTCOME.DUPLICATE),
    held: count(PUNCH_OUTCOME.HELD),
    unknownEmployeeCodes: [...unknownCodes],
    invalidRows,
    failures,
    outcomes,
  };
};

/* -------------------------------------------------------------------------- */
/*                              Face recognition                              */
/* -------------------------------------------------------------------------- */

/** What became of one face punch. */
export const FACE_PUNCH_OUTCOME = {
  RECORDED: 'RECORDED',
  DUPLICATE: 'DUPLICATE',
  HELD: 'HELD',
  /** The Check In / Check Out asked for does not fit the day (see punchTypeRefusal). */
  REFUSED: 'REFUSED',
};

/** Why a chosen Check In / Check Out cannot be recorded. */
export const PUNCH_TYPE_REFUSAL = {
  ALREADY_CHECKED_IN: 'ALREADY_CHECKED_IN',
  ALREADY_CHECKED_OUT: 'ALREADY_CHECKED_OUT',
  NOT_CHECKED_IN: 'NOT_CHECKED_IN',
};

/**
 * Whether a chosen punch fits the day. Null when it does.
 *
 * A day of face punches (see faceSessions) allows any number of sessions, by
 * its latest punch: no punch or a Check Out -- Check In allowed, Check Out
 * refused; a Check In -- Check Out allowed, Check In refused. Never two IN or
 * two OUT in a row.
 *
 * A day with a biometric, file or manual punch is computed first-in /
 * last-out, so it keeps that rule: no punch is not
 * checked in, one is checked in, two or more is checked out. A new Check In
 * there would be read as the day's check-out, so it is refused. Every punch on
 * the day counts, whatever recorded it.
 */
export const punchTypeRefusal = (punches = [], punchType) => {
  const count = punches.length;
  const sessions = count ? faceSessions(punches) : null;
  if (sessions) {
    if (punchType === 'IN' && sessions.open) return PUNCH_TYPE_REFUSAL.ALREADY_CHECKED_IN;
    if (punchType === 'OUT' && !sessions.open) return PUNCH_TYPE_REFUSAL.ALREADY_CHECKED_OUT;
    return null;
  }
  if (punchType === 'IN') return count > 0 ? PUNCH_TYPE_REFUSAL.ALREADY_CHECKED_IN : null;
  if (punchType === 'OUT') {
    if (count === 0) return PUNCH_TYPE_REFUSAL.NOT_CHECKED_IN;
    if (count > 1) return PUNCH_TYPE_REFUSAL.ALREADY_CHECKED_OUT;
  }
  return null;
};

/** Where an employee's day stands for Check In / Check Out. */
export const DAY_PUNCH_STATE = {
  NOT_STARTED: 'NOT_STARTED',
  CHECKED_IN: 'CHECKED_IN',
  CHECKED_OUT: 'CHECKED_OUT',
};

/**
 * One attendance day as Check In / Check Out shows it: where it stands, its
 * sessions, the time worked so far (the day's computed worked minutes, so it
 * matches reports), breaks between sessions, and which action each button
 * would be refused with. Read from the record; nothing is stored or inferred.
 */
export const punchDaySummary = (record, day = record?.date ?? null) => {
  const punches = record?.punches ?? [];
  const log = punches.length ? faceSessions(punches) : null;

  let state = DAY_PUNCH_STATE.NOT_STARTED;
  if (log) state = log.open ? DAY_PUNCH_STATE.CHECKED_IN : DAY_PUNCH_STATE.CHECKED_OUT;
  else if (punches.length === 1) state = DAY_PUNCH_STATE.CHECKED_IN;
  else if (punches.length > 1) state = DAY_PUNCH_STATE.CHECKED_OUT;

  let sessions = [];
  if (log) sessions = log.sessions;
  else if (record?.checkInAt) {
    sessions = [{ in: record.checkInAt, out: record.checkOutAt ?? null, minutes: record.checkOutAt ? record.workedMinutes ?? 0 : null }];
  }

  return {
    attendanceDate: day,
    state,
    checkedIn: state === DAY_PUNCH_STATE.CHECKED_IN,
    checkedOut: state === DAY_PUNCH_STATE.CHECKED_OUT,
    checkInAt: record?.checkInAt ?? null,
    checkOutAt: record?.checkOutAt ?? null,
    workedMinutes: record?.workedMinutes ?? 0,
    breakMinutes: log ? log.breakMinutes : 0,
    sessions,
    completedSessions: log ? log.completedSessions : sessions.filter((session) => session.out).length,
    openSince: state === DAY_PUNCH_STATE.CHECKED_IN ? sessions[sessions.length - 1]?.in ?? null : null,
    refusals: { IN: punchTypeRefusal(punches, 'IN'), OUT: punchTypeRefusal(punches, 'OUT') },
  };
};

/** The shift day a face punch at `time` belongs to, and that day's record (or null). */
export const facePunchDay = async (employee, time = new Date()) => {
  const shift = employee.shiftId ? await Shift.findById(employee.shiftId._id ?? employee.shiftId).lean() : null;
  const day = attributeShiftDay(time, shift);
  const existing = await attendanceRepository.findByEmployeeAndDate(employee._id, day);
  return { day, existing };
};

/**
 * Records one verified face punch on the attendance day, through the same
 * steps a biometric punch takes: the shift day from `attributeShiftDay` (so a
 * night-shift exit lands on the day the shift began), the same hold on locked,
 * regularized or manually corrected days, append, then `recomputeDay` -- which
 * is where late, early going, half day, overtime and worked hours come from.
 * Nothing here computes attendance itself.
 *
 * Direction follows the rules the day is computed by -- first in, last out:
 * the first punch of the shift day is IN and every later one is OUT, the
 * latest standing as the check-out. It is not a blind toggle: a fourth punch
 * is still OUT, because it moves the check-out, not back in.
 *
 * Any punch -- face, biometric or other -- within
 * FACE_DUPLICATE_WINDOW_MINUTES is treated as the same event and the face
 * punch is refused, so a device punch and a face punch a few seconds apart
 * cannot turn into a zero-length day.
 *
 * `employee` is a lean employee document; `face` the punch's verification
 * block (device type, unit, kiosk, attempt, scores).
 *
 * `punchType` ('IN' | 'OUT') is the action the employee chose (mobile Check In
 * / Check Out). It must fit the day (punchTypeRefusal), and it is written
 * with a guarded update that adds the punch only if the day still holds the
 * punches it was checked against -- so concurrent requests cannot record two
 * check-ins or two check-outs in a row. Without it the direction is worked out
 * as described above.
 */
export const ingestFacePunch = async (
  { employee, time = new Date(), deviceId, location = null, face, duplicateWindowMinutes = 2, punchType = null },
  req,
) => {
  const { day, existing } = await facePunchDay(employee, time);

  const held = holdReason(existing, { allowCorrectedDays: false });
  if (held) {
    return { outcome: FACE_PUNCH_OUTCOME.HELD, reason: held, locked: Boolean(existing?.isLocked), day };
  }

  const punches = existing?.punches ?? [];
  if (punchType) {
    const refusal = punchTypeRefusal(punches, punchType);
    if (refusal) return { outcome: FACE_PUNCH_OUTCOME.REFUSED, refusal, day };
  }
  const windowMs = Math.max(0, duplicateWindowMinutes) * 60_000;
  const recent = punches
    .map((punch) => new Date(punch.time))
    .filter((punchTime) => Math.abs(time - punchTime) < windowMs)
    .sort((a, b) => b - a)[0];
  if (recent) {
    return { outcome: FACE_PUNCH_OUTCOME.DUPLICATE, lastPunchAt: recent, day };
  }

  const direction = punchType ?? (punches.length ? 'OUT' : 'IN');
  const punch = {
    time,
    source: ATTENDANCE_SOURCE.FACE,
    direction,
    deviceId: deviceId ?? null,
    location,
    ip: req?.ip ?? null,
    recordedBy: req?.user?.id ?? null,
    face,
  };
  const daySetup = {
    set: { tenantId: employee.tenantId ?? null },
    setOnInsert: { markedBy: req?.user?.id ?? null, source: ATTENDANCE_SOURCE.FACE },
  };

  if (!punchType) {
    await attendanceRepository.upsertDay(employee._id, day, { ...daySetup, push: { punches: punch } });
  } else {
    // The day must exist for the guarded write; creating it adds no punch.
    if (!existing) await attendanceRepository.upsertDay(employee._id, day, daySetup);
    const written = await attendanceRepository.pushPunchIfCount(employee._id, day, punches.length, punch);
    if (!written) {
      // Another punch landed between the check and the write.
      const now = await attendanceRepository.findByEmployeeAndDate(employee._id, day);
      const refusal =
        punchTypeRefusal(now?.punches ?? [], punchType) ??
        (punchType === 'IN' ? PUNCH_TYPE_REFUSAL.ALREADY_CHECKED_IN : PUNCH_TYPE_REFUSAL.ALREADY_CHECKED_OUT);
      return { outcome: FACE_PUNCH_OUTCOME.REFUSED, refusal, day };
    }
  }

  const context = await loadDayContext(employee, day);
  const record = await recomputeDay(employee, day, { context, req, source: ATTENDANCE_SOURCE.FACE });

  return { outcome: FACE_PUNCH_OUTCOME.RECORDED, direction, day, record };
};

/* -------------------------------------------------------------------------- */
/*                               File ingest                                  */
/* -------------------------------------------------------------------------- */

export const buildImportTemplate = () =>
  buildWorkbook({ sheetName: 'Attendance Import', columns: IMPORT_COLUMNS, rows: [] });

/**
 * Spreadsheet upload.
 *
 * Validates every row before writing any, and `dryRun` writes nothing at all --
 * the same two-step contract as the employee importer, for the same reason: a
 * month of attendance for a few hundred people always contains bad rows, and
 * discovering them one request at a time is unusable.
 */
export const importAttendanceFile = async (buffer, { dryRun = false } = {}, req) => {
  const tenantId = req.user.tenantId ?? null;

  const { rows, truncated } = await parseWorkbook(buffer, { columns: IMPORT_COLUMNS });
  if (!rows.length) throw ApiError.badRequest('The uploaded file contains no data rows');

  // An employee outside the uploader's unit(s) is "unknown", so that row is
  // rejected rather than written into another unit's attendance.
  const employees = await loadEmployeeMap(tenantId, rows.map(({ data }) => data.employeeCode), employeeUnitFilter(req, '_id'));

  const valid = [];
  const failed = [];
  const seen = new Set();

  for (const { rowNumber, data } of rows) {
    const errors = [];
    const code = String(data.employeeCode ?? '').toUpperCase();
    const employee = employees.get(code);

    if (!code) errors.push('Employee Code is required');
    else if (!employee) errors.push(`Unknown employee code: ${data.employeeCode}`);

    const date = parseDateTime(data.date);
    if (!data.date) errors.push('Date is required');
    else if (date === undefined) errors.push('Date is not a valid date');

    const day = date ? startOfDay(date) : null;

    const checkIn = parseDateTime(data.checkIn, day);
    if (data.checkIn && checkIn === undefined) errors.push('Check In is not a valid time');

    const checkOut = parseDateTime(data.checkOut, day);
    if (data.checkOut && checkOut === undefined) errors.push('Check Out is not a valid time');

    if (checkIn && checkOut && checkOut < checkIn) {
      // Legitimate for a night shift, but only when the sheet says so; a
      // same-day pair in this order is a data-entry error.
      errors.push('Check Out is before Check In on the same date');
    }

    if (employee && day) {
      const key = `${employee._id}-${day.getTime()}`;
      if (seen.has(key)) errors.push('This employee and date appear more than once in the file');
      else seen.add(key);
    }

    if (errors.length) failed.push({ row: rowNumber, errors, data });
    else valid.push({ rowNumber, employee, day, checkIn, checkOut, status: data.status ?? null, remarks: data.remarks ?? null });
  }

  const summary = {
    totalRows: rows.length,
    valid: valid.length,
    failed: failed.length,
    truncated,
    dryRun,
    errors: failed.slice(0, 100),
    errorsTruncated: failed.length > 100,
    imported: 0,
  };

  if (dryRun || !valid.length) return summary;

  /* --- write pass -------------------------------------------------------- */
  const dates = valid.map((entry) => entry.day);
  const holidays = await attendanceRepository.findHolidays(
    tenantId,
    new Date(Math.min(...dates)),
    new Date(Math.max(...dates)),
  );

  let imported = 0;

  for (const entry of valid) {
    try {
      const punches = [];
      if (entry.checkIn) {
        punches.push({ time: entry.checkIn, source: ATTENDANCE_SOURCE.CSV, direction: 'IN', recordedBy: req.user.id });
      }
      if (entry.checkOut) {
        punches.push({ time: entry.checkOut, source: ATTENDANCE_SOURCE.CSV, direction: 'OUT', recordedBy: req.user.id });
      }

      await attendanceRepository.upsertDay(entry.employee._id, entry.day, {
        set: {
          tenantId,
          // An uploaded row is the authority for that day, so its punches
          // replace rather than accumulate on re-upload.
          ...(punches.length ? { punches } : {}),
          overrideStatus: entry.status ?? null,
          remarks: entry.remarks,
          source: ATTENDANCE_SOURCE.CSV,
          updatedBy: req.user.id,
        },
        setOnInsert: { markedBy: req.user.id },
      });

      const context = await loadDayContext(entry.employee, entry.day, { holidays });
      await recomputeDay(entry.employee, entry.day, { context, req, source: ATTENDANCE_SOURCE.CSV });
      imported += 1;
    } catch (error) {
      failed.push({ row: entry.rowNumber, errors: [error.message] });
    }
  }

  summary.imported = imported;
  summary.failed = failed.length;
  summary.errors = failed.slice(0, 100);

  await recordAudit({
    req,
    entity: 'Attendance',
    entityId: employeeRepository.toObjectId(req.user.id),
    action: AUDIT_ACTIONS.IMPORT,
    metadata: { source: 'FILE', totalRows: rows.length, imported, failed: summary.failed },
  });

  logger.info('Attendance file imported', { totalRows: rows.length, imported, failed: summary.failed });

  return summary;
};

export default {
  ingestBiometric,
  ingestFacePunch,
  facePunchDay,
  punchTypeRefusal,
  punchDaySummary,
  PUNCH_TYPE_REFUSAL,
  DAY_PUNCH_STATE,
  importAttendanceFile,
  buildImportTemplate,
  IMPORT_COLUMNS,
  PUNCH_OUTCOME,
  FACE_PUNCH_OUTCOME,
};
