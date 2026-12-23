import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The employee export over HTTP with a real token, at more than twice the
 * production headcount: every employee once, the existing columns in their
 * order, the referenced codes resolved, filters honoured -- and a handful of
 * database queries rather than one per employee per reference.
 *
 * Runs against a THROWAWAY local database and refuses anything else.
 */

const TEST_URI = process.env.MONGODB_TEST_URI_EMPLOYEE_EXPORT ?? 'mongodb://127.0.0.1:27017/hrms_employee_export_test';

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
const { COLUMNS } = await import('../services/employee/employeeTransfer.service.js');
const { default: ExcelJS } = await import('exceljs');

const PEOPLE = 600;
let server;
let base;
let token;
const departments = {};

const exportFile = async (query = '') => {
  const response = await fetch(`${base}/employees/export${query}`, { headers: { Authorization: `Bearer ${token}` } });
  const buffer = Buffer.from(await response.arrayBuffer());
  if (response.status !== 200) return { status: response.status, body: buffer.toString() };
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buffer);
  const sheet = book.worksheets[0];
  const header = sheet.getRow(1).values.slice(1);
  const rows = [];
  sheet.eachRow((row, number) => {
    if (number > 1) rows.push(Object.fromEntries(header.map((name, index) => [name, row.values[index + 1] ?? null])));
  });
  return { status: 200, headers: response.headers, sheet, header, rows };
};

describe('employee export', { skip: !reachable && 'MongoDB is not reachable on localhost' }, () => {
  before(async () => {
    await mongoose.connection.dropDatabase();
    const { ensureSystemRoles } = await import('../services/admin/role.service.js');
    const { loadRoleCache } = await import('../services/auth/roleCache.service.js');
    await ensureSystemRoles();
    await loadRoleCache();

    departments.ops = await models.Department.create({ name: 'Operations', code: 'OPS' });
    departments.fin = await models.Department.create({ name: 'Finance', code: 'FIN' });
    const designation = await models.Designation.create({ name: 'Clerk', code: 'CLK', level: 1 });
    const unit = await models.Unit.create({ name: 'Unit A', code: 'UA' });
    const shift = await models.Shift.create({ name: 'Day', code: 'DAY', startTime: '08:00', endTime: '17:00', breakMinutes: 60 });

    const manager = await models.Employee.create({
      employeeCode: 'MGR001', firstName: 'Mary', lastName: 'Manager', joiningDate: new Date('2020-01-01'), status: 'ACTIVE', departmentId: departments.ops._id,
    });
    const people = Array.from({ length: PEOPLE }, (_, index) => ({
      tenantId: null,
      employeeCode: `EMP${String(index + 1).padStart(5, '0')}`,
      employeeId: `${10000 + index}X`,
      firstName: `Person${index}`,
      lastName: 'Export',
      joiningDate: new Date(2024, index % 12, 1 + (index % 27)),
      status: index % 3 === 0 ? 'PROBATION' : 'ACTIVE',
      employmentType: 'FULL_TIME',
      departmentId: index % 2 === 0 ? departments.ops._id : departments.fin._id,
      designationId: designation._id,
      reportingManagerId: manager._id,
      unitId: unit._id,
      shiftId: shift._id,
      shiftIds: [shift._id],
      workEmail: `person${index}@export.test`,
      salaryStructure: { ctc: 1_200_000 + index },
      statutory: { nssfNumber: `NSSF${index}`, tinNumber: `TIN${index}` },
      bankDetails: { accountNumber: `ACC${index}`, bankName: 'CRDB' },
      emergencyContacts: [{ name: `Contact${index}`, relationship: 'Spouse', phone: '+255700000000' }],
      currentAddress: { line1: `Plot ${index}`, city: 'Dar es Salaam' },
      deletedAt: null,
    }));
    await mongoose.connection.db.collection('employees').insertMany(people);
    // A deleted employee is never exported.
    await models.Employee.create({ employeeCode: 'GONE01', firstName: 'Gone', lastName: 'Person', joiningDate: new Date('2024-01-01'), deletedAt: new Date() });

    const user = await models.User.create({
      firstName: 'T', lastName: 'Admin', email: 'admin@export.test', password: 'Passw0rd!Passw0rd', role: 'SUPER_ADMIN', status: 'ACTIVE', isEmailVerified: true,
    });
    token = signAccessToken({ userId: user._id, tenantId: null, role: 'SUPER_ADMIN' });
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(async () => {
    server?.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  test('every employee once, the existing columns in their order, values intact', async () => {
    const file = await exportFile();
    assert.equal(file.status, 200, file.body);
    assert.match(file.headers.get('content-disposition'), /attachment; filename="employees-\d{4}-\d{2}-\d{2}\.xlsx"/);
    assert.deepEqual(file.header, COLUMNS.map((column) => column.header));
    assert.equal(file.rows.length, PEOPLE + 1, 'everyone plus the manager, no deleted employee');
    assert.equal(file.headers.get('x-total-count'), String(PEOPLE + 1));
    assert.equal(new Set(file.rows.map((row) => row['Employee Code'])).size, file.rows.length, 'no duplicates');
    assert.deepEqual(file.rows.map((row) => row['Employee Code']), [...file.rows.map((row) => row['Employee Code'])].sort(), 'ordered by employee code');

    const row = file.rows.find((entry) => entry['Employee Code'] === 'EMP00002');
    assert.equal(row['Employee ID'], '10001X');
    assert.equal(row['First Name'], 'Person1');
    assert.equal(row['Department Code'], 'FIN');
    assert.equal(row['Designation Code'], 'CLK');
    assert.equal(row['Reporting Manager Code'], 'MGR001');
    assert.equal(row.CTC, 1_200_001);
    assert.equal(row['NSSF Number'], 'NSSF1');
    assert.equal(row['Bank Account Number'], 'ACC1');
    assert.equal(row['Emergency Contact Name'], 'Contact1');
    assert.equal(row['Current Address'], 'Plot 1');
    assert.equal(row.Status, 'ACTIVE');
    assert.ok(row['Joining Date'] instanceof Date);
  });

  test('the export takes a few queries, not one per employee per reference', async () => {
    let queries = 0;
    // Index builds started in the background by a fresh test database are not the export's.
    const count = (_collection, method) => { if (method !== 'createIndex') queries += 1; };
    mongoose.set('debug', count);
    try {
      const started = Date.now();
      const file = await exportFile();
      assert.equal(file.rows.length, PEOPLE + 1);
      // The query and its batches, three references, the sign-in check and the audit entry.
      assert.ok(queries < 15, `${queries} queries`);
      assert.ok(Date.now() - started < 15_000, 'well inside the browser timeout');
    } finally {
      mongoose.set('debug', false);
    }
  });

  test('filters and search still narrow the export', async () => {
    const finance = await exportFile(`?departmentId=${departments.fin._id}`);
    assert.equal(finance.rows.length, PEOPLE / 2);
    assert.ok(finance.rows.every((row) => row['Department Code'] === 'FIN'));

    const probation = await exportFile('?status=PROBATION');
    assert.equal(probation.rows.length, PEOPLE / 3);
    assert.ok(probation.rows.every((row) => row.Status === 'PROBATION'));

    const one = await exportFile('?search=EMP00042');
    assert.deepEqual(one.rows.map((row) => row['Employee Code']), ['EMP00042']);
  });
});
