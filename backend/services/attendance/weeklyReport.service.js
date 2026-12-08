import ApiError from '../../utils/ApiError.js';
import { ATTENDANCE_STATUS } from '../../utils/constants.js';
import Attendance from '../../models/attendance/attendance.model.js';
import Employee from '../../models/employee/employee.model.js';
import Unit from '../../models/organization/unit.model.js';
import { startOfDay } from '../../helpers/attendanceRules.helper.js';
import { unitAllowed, unitDenied } from '../../helpers/unitScope.helper.js';
import { listUnits } from '../organization/organization.service.js';
import { DAY_REPORTS, scopedEmployeeFilter } from './attendanceReport.service.js';
import { buildWeeklyReportWorkbook } from '../../helpers/weeklyReportExcel.helper.js';

/**
 * The Weekly Report: per active unit and per day, how many attendance days
 * were uninformed absences, early goings, late comings and missing punches.
 *
 * Nothing is recalculated here. Each category is the predicate an existing
 * report already uses, applied to the stored attendance days:
 *
 *   Uninformed Absent (Unpaid)  status ABSENT          -- the Absence tab
 *   Early going                 earlyGoingMinutes > 0  -- the Early going tab
 *   Late coming                 lateMinutes > 0        -- the Late coming tab
 *   Not punched                 status MISSING_PUNCH   -- Monthly Summary's "Missing"
 *
 * so a figure here always equals what those tabs show for the same unit and
 * day. The employee scope is the one every attendance report uses; a person
 * counts under the unit they are assigned to.
 */

export const WEEKLY_CATEGORIES = [
  { key: 'uninformedAbsent', label: 'Uninformed Absent (Unpaid)', match: DAY_REPORTS.ABSENT.match },
  { key: 'earlyGoing', label: 'Early going', match: DAY_REPORTS.EARLY.match },
  { key: 'lateComing', label: 'Late coming', match: DAY_REPORTS.LATE.match },
  { key: 'notPunched', label: 'Not punched', match: { status: ATTENDANCE_STATUS.MISSING_PUNCH } },
];

/** The longest range one report may cover -- a quarter. */
export const MAX_WEEKLY_REPORT_DAYS = 93;

export const ALL_UNITS = 'ALL';

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad = (number) => String(number).padStart(2, '0');

/** "YYYY-MM-DD" as the attendance day key: local midnight, as days are stored. */
const dayKey = (text) => {
  const match = DATE_PATTERN.exec(String(text ?? ''));
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? startOfDay(date) : null;
};

const isoDay = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const usDay = (date) => `${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${date.getFullYear()}`;

/** Every day from `first` to `last`, both included. */
const daysBetween = (first, last) => {
  const days = [];
  for (let day = first; day <= last; day = startOfDay(new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1))) {
    days.push(day);
  }
  return days;
};

/**
 * The units the report covers: every active unit the caller may see, or the
 * one asked for. An inactive or unknown unit is refused rather than reported
 * empty, and a unit outside the caller's reach is a 403.
 */
const reportUnits = async (unitId, req) => {
  const tenantId = req.user?.tenantId ?? null;
  const active = await listUnits(tenantId, req);
  if (unitId === ALL_UNITS) return active;

  if (!unitAllowed(req, unitId)) {
    throw unitDenied(req, { requestedUnit: String(unitId) }, 'You do not have access to that unit');
  }
  const unit = active.find((entry) => String(entry._id) === String(unitId));
  if (unit) return [unit];

  const known = await Unit.findOne({ _id: unitId, tenantId }).select('isActive').lean();
  if (known && known.isActive === false) throw ApiError.badRequest('That unit is inactive');
  throw ApiError.notFound('Unit not found');
};

export const weeklyReport = async ({ unitId, from, to }, req) => {
  const first = dayKey(from);
  const last = dayKey(to);
  if (!first) throw ApiError.badRequest('Choose a valid start date');
  if (!last) throw ApiError.badRequest('Choose a valid end date');
  if (last < first) throw ApiError.badRequest('The end date cannot be before the start date');

  const days = daysBetween(first, last);
  if (days.length > MAX_WEEKLY_REPORT_DAYS) {
    throw ApiError.badRequest(`Choose at most ${MAX_WEEKLY_REPORT_DAYS} days`);
  }

  const units = await reportUnits(unitId, req);
  const unitIds = units.map((unit) => unit._id);

  // The same employee scope as every attendance report, narrowed to these units.
  const filter = scopedEmployeeFilter(req);
  filter.unitId = { $in: unitIds };
  const employees = unitIds.length ? await Employee.find(filter).select('_id unitId').lean() : [];
  const unitOf = new Map(employees.map((employee) => [String(employee._id), String(employee.unitId)]));
  const employeeIds = employees.map((employee) => employee._id);

  // counts[unit][day][category]
  const counts = new Map(units.map((unit) => [String(unit._id), new Map(days.map((day) => [day.getTime(), Object.fromEntries(WEEKLY_CATEGORIES.map((category) => [category.key, 0]))]))]));

  if (employeeIds.length) {
    const window = { employeeId: { $in: employeeIds }, date: { $gte: first, $lte: last } };
    await Promise.all(
      WEEKLY_CATEGORIES.map(async (category) => {
        // One attendance day per employee per date (a unique index), so each
        // matching record is one count.
        const records = await Attendance.find({ ...window, ...category.match }).select('employeeId date').lean();
        records.forEach((record) => {
          const perDay = counts.get(unitOf.get(String(record.employeeId)))?.get(startOfDay(record.date).getTime());
          if (perDay) perDay[category.key] += 1;
        });
      }),
    );
  }

  const headcount = new Map();
  employees.forEach((employee) => headcount.set(String(employee.unitId), (headcount.get(String(employee.unitId)) ?? 0) + 1));

  return {
    from: isoDay(first),
    to: isoDay(last),
    label: `WEEK: ${usDay(first)} TO ${usDay(last)}`,
    days: days.map(isoDay),
    categories: WEEKLY_CATEGORIES.map(({ key, label }) => ({ key, label })),
    units: units.map((unit) => {
      const perDay = counts.get(String(unit._id));
      const rows = days.map((day) => ({ date: isoDay(day), ...perDay.get(day.getTime()) }));
      return {
        _id: String(unit._id),
        name: unit.name,
        code: unit.code,
        employees: headcount.get(String(unit._id)) ?? 0,
        days: rows,
        totals: Object.fromEntries(WEEKLY_CATEGORIES.map(({ key }) => [key, rows.reduce((sum, row) => sum + row[key], 0)])),
      };
    }),
  };
};

/** The report as the Excel workbook: one sheet per unit. */
export const exportWeeklyReport = async (query, req) => {
  const report = await weeklyReport(query, req);
  const preparedBy = [req.currentUser?.firstName, req.currentUser?.lastName].filter(Boolean).join(' ') || req.user?.email || null;
  const buffer = await buildWeeklyReportWorkbook({ report, preparedBy });

  const range = `${report.label.replace('WEEK: ', '').replace(' TO ', ' to ')}`;
  const single = report.units.length === 1 && query.unitId !== ALL_UNITS ? ` - ${report.units[0].code}` : '';
  return {
    buffer,
    filename: `AMSONS GROUP WEEKLY ATTENDANCE REPORT(${range})${single}.xlsx`,
    sheetCount: report.units.length,
  };
};

export default { weeklyReport, exportWeeklyReport, WEEKLY_CATEGORIES };
