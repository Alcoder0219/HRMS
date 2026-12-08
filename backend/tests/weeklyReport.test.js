import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The Weekly Report over HTTP with real tokens: the counts per unit and day,
 * active-unit selection, access, dates, agreement with the existing report
 * tabs, and the Excel workbook's structure.
 *
 * Runs against a THROWAWAY local database and refuses anything else.
 */

const TEST_URI = process.env.MONGODB_TEST_URI_WEEKLY ?? 'mongodb://127.0.0.1:27017/hrms_weekly_report_test';

if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(TEST_URI)) {
  throw new Error(`Refusing to run destructive tests against a non-local database: ${TEST_URI}`);
}

Object.assign(process.env, {
  NODE_ENV: 'test',
  MONGODB_URI: TEST_URI,
  JWT_ACCESS_SECRET: 'test-access-secret',
  JWT_REFRESH_SECRET: 'test-refresh-secret',
  LOG_TO_FILE: 'false',
  LOG_LEVEL: 'error',
});

const mongoose = (await import('mongoose')).default;

let reachable = true;
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 });
} catch {
  reachable = false;
}

const { default: app } = reachable ? await import('../app.js') : { default: null };
const models = reachable ? await import('../models/index.js') : {};
const { signAccessToken } = await import('../helpers/token.helper.js');
const { startOfDay } = await import('../helpers/attendanceRules.helper.js');
const { default: JSZip } = await import('jszip');
const { SaxesParser } = await import('saxes');

const { ObjectId } = mongoose.Types;
const FROM = '2026-11-23';
const TO = '2026-11-28';
const DAYS = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28'];

let server;
let base;
const tokens = {};
const units = {};
const people = {};

const call = async (role, path) => {
  const response = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${tokens[role]}` } });
  const type = response.headers.get('content-type') ?? '';
  return { status: response.status, headers: response.headers, body: type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
};
const weekly = (role, unitId, from = FROM, to = TO) => call(role, `/attendance/reports/weekly?unitId=${unitId}&from=${from}&to=${to}`);
const exported = (role, unitId, from = FROM, to = TO) => call(role, `/attendance/reports/weekly/export?unitId=${unitId}&from=${from}&to=${to}`);

const dayOf = (iso) => {
  const [year, month, day] = iso.split('-').map(Number);
  return startOfDay(new Date(year, month - 1, day, 12));
};
const zero = { uninformedAbsent: 0, earlyGoing: 0, lateComing: 0, notPunched: 0 };
const wellFormed = (text) => {
  const parser = new SaxesParser({ xmlns: true });
  let failure = null;
  parser.on('error', (error) => { failure = error; });
  parser.write(text).close();
  return failure === null;
};

describe('weekly report', { skip: !reachable && 'MongoDB is not reachable on localhost' }, () => {
  before(async () => {
    await mongoose.connection.dropDatabase();
    const { ensureSystemRoles } = await import('../services/admin/role.service.js');
    const { loadRoleCache } = await import('../services/auth/roleCache.service.js');
    await ensureSystemRoles();
    await loadRoleCache();

    units.A = await models.Unit.create({ name: 'Alpha Oil', code: 'AO' });
    units.B = await models.Unit.create({ name: 'Bravo Flour', code: 'BF' });
    units.X = await models.Unit.create({ name: 'Closed Depot', code: 'CD', isActive: false });

    const make = (key, unit) =>
      models.Employee.create({ employeeCode: key.toUpperCase(), firstName: key, lastName: 'Person', joiningDate: new Date('2025-01-01'), status: 'ACTIVE', unitId: unit ? units[unit]._id : null })
        .then((employee) => { people[key] = employee; });
    await make('a1', 'A');
    await make('a2', 'A');
    await make('a3', 'A');
    await make('b1', 'B');
    await make('b2', 'B');
    await make('x1', 'X');
    await make('none', null);

    const day = (key, iso, status, extra = {}) => ({
      _id: new ObjectId(), tenantId: null, employeeId: people[key]._id, date: dayOf(iso), status, punches: [], anomalies: [],
      lateMinutes: 0, earlyGoingMinutes: 0, overtimeMinutes: 0, workedMinutes: 0, ...extra,
    });
    await mongoose.connection.db.collection('attendances').insertMany([
      day('a1', '2026-11-23', 'PRESENT', { lateMinutes: 10 }),
      day('a1', '2026-11-24', 'MISSING_PUNCH', { lateMinutes: 5 }), // counts as late AND not punched
      day('a1', '2026-11-25', 'ABSENT'),
      day('a2', '2026-11-23', 'PRESENT', { earlyGoingMinutes: 20 }),
      day('a2', '2026-11-26', 'HALF_DAY', { earlyGoingMinutes: 60 }),
      day('a2', '2026-11-27', 'ABSENT'),
      day('a3', '2026-11-28', 'MISSING_PUNCH'),
      day('a3', '2026-11-24', 'ON_LEAVE'), // on leave: counted nowhere
      day('b1', '2026-11-23', 'ABSENT'),
      day('b1', '2026-11-24', 'PRESENT', { lateMinutes: 3 }),
      day('b2', '2026-11-25', 'MISSING_PUNCH'),
      day('x1', '2026-11-23', 'ABSENT'), // inactive unit
      day('none', '2026-11-23', 'ABSENT'), // no unit
      day('a1', '2026-11-22', 'ABSENT'), // before the range
      day('a1', '2026-11-29', 'ABSENT'), // after the range
    ]);

    const account = async (key, role, unitCodes = []) => {
      const user = await models.User.create({
        firstName: 'Test', lastName: key, email: `${key}@weekly.test`, password: 'Passw0rd!Passw0rd', role, status: 'ACTIVE', isEmailVerified: true,
        unitIds: unitCodes.map((code) => units[code]._id),
      });
      tokens[key] = signAccessToken({ userId: user._id, tenantId: null, role });
    };
    await account('admin', 'SUPER_ADMIN');
    await account('hrA', 'HR', ['A']);

    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(async () => {
    server?.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  test('All Active Units: every active unit, none inactive, both dates included', async () => {
    const { status, body } = await weekly('admin', 'ALL');
    assert.equal(status, 200);
    const report = body.data;
    assert.deepEqual(report.units.map((unit) => unit.code), ['AO', 'BF']);
    assert.deepEqual(report.days, DAYS);
    assert.equal(report.label, 'WEEK: 11-23-2026 TO 11-28-2026');
    assert.deepEqual(report.categories.map((category) => category.label), ['Uninformed Absent (Unpaid)', 'Early going', 'Late coming', 'Not punched']);
  });

  test('counts per unit and day follow the existing rules; zero days are present', async () => {
    const { body } = await weekly('admin', 'ALL');
    const [alpha, bravo] = body.data.units;
    const expectA = {
      '2026-11-23': { ...zero, earlyGoing: 1, lateComing: 1 },
      '2026-11-24': { ...zero, lateComing: 1, notPunched: 1 },
      '2026-11-25': { ...zero, uninformedAbsent: 1 },
      '2026-11-26': { ...zero, earlyGoing: 1 },
      '2026-11-27': { ...zero, uninformedAbsent: 1 },
      '2026-11-28': { ...zero, notPunched: 1 },
    };
    const expectB = {
      ...Object.fromEntries(DAYS.map((iso) => [iso, { ...zero }])),
      '2026-11-23': { ...zero, uninformedAbsent: 1 },
      '2026-11-24': { ...zero, lateComing: 1 },
      '2026-11-25': { ...zero, notPunched: 1 },
    };
    alpha.days.forEach(({ date, ...counts }) => assert.deepEqual(counts, expectA[date], `Alpha ${date}`));
    bravo.days.forEach(({ date, ...counts }) => assert.deepEqual(counts, expectB[date], `Bravo ${date}`));
    assert.deepEqual(alpha.totals, { uninformedAbsent: 2, earlyGoing: 2, lateComing: 2, notPunched: 2 });
    assert.deepEqual(bravo.totals, { uninformedAbsent: 1, earlyGoing: 0, lateComing: 1, notPunched: 1 });
    assert.equal(alpha.employees, 3);
    assert.equal(bravo.employees, 2);
  });

  test('the figures equal the Late coming, Early going and Absence tabs for the same unit', async () => {
    for (const [type, key] of [['LATE', 'lateComing'], ['EARLY', 'earlyGoing'], ['ABSENT', 'uninformedAbsent']]) {
      for (const code of ['A', 'B']) {
        const tab = (await call('admin', `/attendance/reports/days?type=${type}&from=${FROM}&to=${TO}&unitId=${units[code]._id}`)).body.data;
        const report = (await weekly('admin', String(units[code]._id))).body.data.units[0];
        assert.equal(report.totals[key], tab.total, `${type} ${code}`);
      }
    }
  });

  test('a single unit reports only that unit', async () => {
    const { body } = await weekly('admin', String(units.B._id));
    assert.deepEqual(body.data.units.map((unit) => unit.code), ['BF']);
  });

  test('custom ranges of any length, both ends included', async () => {
    const one = (await weekly('admin', 'ALL', '2026-11-25', '2026-11-25')).body.data;
    assert.deepEqual(one.days, ['2026-11-25']);
    assert.equal(one.units[0].days[0].uninformedAbsent, 1);
    const longer = (await weekly('admin', 'ALL', '2026-11-20', '2026-11-30')).body.data;
    assert.equal(longer.days.length, 11);
    assert.equal(longer.units[0].totals.uninformedAbsent, 4, 'the days before and after the week now count');
  });

  test('dates and units are validated', async () => {
    assert.equal((await weekly('admin', 'ALL', '2026-11-28', '2026-11-23')).status, 400);
    assert.equal((await weekly('admin', 'ALL', '2026-01-01', '2026-12-31')).status, 400, 'more than 93 days');
    assert.equal((await weekly('admin', 'ALL', '23-11-2026', TO)).status, 422);
    assert.equal((await weekly('admin', 'ALL', '2026-02-30', '2026-03-01')).status, 400, 'no 30 February');
    assert.equal((await call('admin', `/attendance/reports/weekly?from=${FROM}&to=${TO}`)).status, 422);
    assert.equal((await weekly('admin', 'nonsense')).status, 422);
    assert.equal((await weekly('admin', String(units.X._id))).status, 400, 'an inactive unit is refused');
    assert.equal((await weekly('admin', String(new ObjectId()))).status, 404);
  });

  test('a unit-restricted user sees only their unit, and is refused another', async () => {
    const all = (await weekly('hrA', 'ALL')).body.data;
    assert.deepEqual(all.units.map((unit) => unit.code), ['AO']);
    assert.equal((await weekly('hrA', String(units.B._id))).status, 403);
    assert.equal((await exported('hrA', String(units.B._id))).status, 403);
  });

  test('Excel: one sheet per active unit, the reference layout, a chart on every sheet', async () => {
    const { status, headers, body } = await exported('admin', 'ALL');
    assert.equal(status, 200);
    assert.equal(headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(headers.get('content-disposition'), /filename="AMSONS GROUP WEEKLY ATTENDANCE REPORT\(11-23-2026 to 11-28-2026\)\.xlsx"/);
    assert.equal(headers.get('x-total-count'), '2');

    const zip = await JSZip.loadAsync(body);
    const workbook = await zip.file('xl/workbook.xml').async('string');
    assert.deepEqual([...workbook.matchAll(/<sheet [^>]*name="([^"]+)"/g)].map((match) => match[1]), ['Alpha Oil', 'Bravo Flour']);

    const strings = await zip.file('xl/sharedStrings.xml').async('string');
    ['AMSONS GROUP', 'STAFF ATTENDANCE REPORT', 'WEEK: 11-23-2026 TO 11-28-2026', 'DATE', 'ATTENDANCE', 'VALUE', 'STAFF ATTENDANCE', 'Uninformed Absent (Unpaid)', 'Early going', 'Late coming', 'Not punched']
      .forEach((text) => assert.ok(strings.includes(`>${text}<`), `the workbook says "${text}"`));

    const types = await zip.file('[Content_Types].xml').async('string');
    for (const number of [1, 2]) {
      const chart = await zip.file(`xl/charts/chart${number}.xml`).async('string');
      assert.ok(wellFormed(chart), `chart ${number} is well-formed XML`);
      assert.ok(types.includes(`/xl/charts/chart${number}.xml`), `chart ${number} is registered`);
      const drawing = await zip.file(`xl/drawings/drawing${number}.xml`).async('string');
      assert.ok(wellFormed(drawing) && drawing.includes('<xdr:graphicFrame') && drawing.includes('<xdr:pic>'), `sheet ${number}: logo and chart`);
      assert.ok((await zip.file(`xl/drawings/_rels/drawing${number}.xml.rels`).async('string')).includes(`../charts/chart${number}.xml`));
    }
    const chart1 = await zip.file('xl/charts/chart1.xml').async('string');
    assert.ok(chart1.includes('<a:t>ALPHA OIL</a:t>') && chart1.includes("'Alpha Oil'!$G$8:$G$13") && chart1.includes('<c:lineChart>'));
  });

  test('Excel: the cells hold the same figures as the report', async () => {
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await exported('admin', 'ALL')).body);
    const sheet = book.getWorksheet('Alpha Oil');
    assert.equal(sheet.getCell('H2').value, 'AMSONS GROUP');
    assert.equal(sheet.getCell('B4').value, 'WEEK: 11-23-2026 TO 11-28-2026');
    // Daily table: four rows a day, from row 7.
    const daily = [];
    for (let row = 7; row <= 6 + 24; row += 1) daily.push([sheet.getCell(`C${row}`).value, sheet.getCell(`D${row}`).value]);
    assert.deepEqual(daily.slice(0, 4), [['Uninformed Absent (Unpaid)', 0], ['Early going', 1], ['Late coming', 1], ['Not punched', 0]]);
    assert.deepEqual(daily.slice(8, 12), [['Uninformed Absent (Unpaid)', 1], ['Early going', 0], ['Late coming', 0], ['Not punched', 0]]);
    // Staff summary: one row a day from row 8, Early / Late / Not punched / Uninformed.
    const summary = [];
    for (let row = 8; row <= 13; row += 1) summary.push(['G', 'H', 'I', 'J'].map((column) => sheet.getCell(`${column}${row}`).value));
    assert.deepEqual(summary, [[1, 1, 0, 0], [0, 1, 1, 0], [0, 0, 0, 1], [1, 0, 0, 0], [0, 0, 0, 1], [0, 0, 1, 0]]);
    // Dates are real Excel dates (serial numbers), 23 Nov to 28 Nov.
    assert.equal(sheet.getCell('F8').value instanceof Date ? sheet.getCell('F8').value.toISOString().slice(0, 10) : sheet.getCell('F8').value, '2026-11-23');
    assert.equal(sheet.getCell('F8').numFmt, 'mm-dd-yy');
  });

  test('Excel: a single unit exports only its sheet, named in the file', async () => {
    const { status, headers, body } = await exported('admin', String(units.B._id));
    assert.equal(status, 200);
    assert.match(headers.get('content-disposition'), /\(11-23-2026 to 11-28-2026\) - BF\.xlsx"/);
    const workbook = await (await JSZip.loadAsync(body)).file('xl/workbook.xml').async('string');
    assert.deepEqual([...workbook.matchAll(/<sheet [^>]*name="([^"]+)"/g)].map((match) => match[1]), ['Bravo Flour']);
  });

  test('nothing is written: attendance records are unchanged by reporting and exporting', async () => {
    const before = await mongoose.connection.db.collection('attendances').find({}).sort({ _id: 1 }).toArray();
    await weekly('admin', 'ALL');
    await exported('admin', 'ALL');
    assert.deepEqual(await mongoose.connection.db.collection('attendances').find({}).sort({ _id: 1 }).toArray(), before);
  });
});
