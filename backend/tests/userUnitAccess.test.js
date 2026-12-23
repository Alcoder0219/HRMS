import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

/**
 * User-wise unit access permissions, end to end over HTTP: real tokens, the
 * real `authenticate` (which works out each account's units from the database
 * on every request), the real routes, services and exports.
 *
 *   reach = the linked employee's CURRENT unit (default, never stored)
 *         + the additional units the Super Admin ticked on the account
 *
 * Runs against a THROWAWAY local database and refuses anything else.
 */

const TEST_URI = process.env.MONGODB_TEST_URI_USER_UNITS ?? 'mongodb://127.0.0.1:27017/hrms_user_unit_access_test';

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
const ExcelJS = (await import('exceljs')).default;

let reachable = true;
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 });
} catch {
  reachable = false;
}

const { default: app } = reachable ? await import('../app.js') : { default: null };
const models = reachable ? await import('../models/index.js') : {};
const { signAccessToken } = await import('../helpers/token.helper.js');

const { ObjectId } = mongoose.Types;

const YEAR = 2026;
const MONTH = 11;
const FROM = '2026-11-23';
const TO = '2026-11-28';

let server;
let base;
const units = {};
const people = {};
const accounts = {};
const tokens = {};

const call = async (who, path, { method = 'GET', body } = {}) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${tokens[who]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = response.headers.get('content-type') ?? '';
  const payload = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, body: payload };
};

const codesOf = (response) => (response.body.data ?? []).map((item) => item.employeeCode).sort();
const denied = (response) => response.status === 403 && JSON.stringify(response.body).includes('RBAC_UNIT_DENIED');
const id = (doc) => String(doc._id);
const setUnits = (userKey, codes) =>
  call('super', `/administration/users/${id(accounts[userKey])}`, { method: 'PATCH', body: { unitIds: codes.map((code) => id(units[code])) } });
const myUnits = async (who) => (await call(who, '/auth/me')).body.data.unitAccess.units.map((unit) => unit.code).sort();

const workbookText = async (buffer) => {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buffer);
  const text = [];
  book.worksheets.forEach((sheet) => sheet.eachRow((row) => text.push(row.values.join('|'))));
  return text.join('\n');
};

describe('user-wise unit access permissions', { skip: !reachable && 'MongoDB is not reachable on localhost' }, () => {
  before(async () => {
    await mongoose.connection.dropDatabase();
    const { ensureSystemRoles } = await import('../services/admin/role.service.js');
    const { loadRoleCache } = await import('../services/auth/roleCache.service.js');
    await ensureSystemRoles();
    await loadRoleCache();

    units.CO = await models.Unit.create({ name: 'Camel Oil', code: 'CO' });
    units.EAW = await models.Unit.create({ name: 'East Africa Warehouse', code: 'EAW' });
    units.AF = await models.Unit.create({ name: 'Amsons Foundation', code: 'AF' });
    units.HO = await models.Unit.create({ name: 'Head Office', code: 'HO' });
    units.OLD = await models.Unit.create({ name: 'Closed Depot', code: 'OLD', isActive: false });

    const person = async (code, unit, first) => {
      people[code] = await models.Employee.create({
        employeeCode: code, firstName: first, lastName: 'Person', joiningDate: new Date('2025-01-01'), status: 'ACTIVE', unitId: units[unit]._id,
      });
    };
    await person('EMPCO1', 'CO', 'Chausiku');
    await person('EMPCO2', 'CO', 'Daudi');
    await person('EMPEAW1', 'EAW', 'Eliya');
    await person('EMPAF1', 'AF', 'Faraji');
    await person('EMPHO1', 'HO', 'Halima');
    await person('EMPHR', 'CO', 'Hamisi'); // the HR officer's own employee record, in Camel Oil
    await person('EMPSELF', 'CO', 'Saida'); // an ordinary employee with a login

    const day = (code, status) => ({
      _id: new ObjectId(), tenantId: null, employeeId: people[code]._id, date: new Date(YEAR, MONTH - 1, 24), status,
      punches: [], anomalies: [], lateMinutes: 0, earlyGoingMinutes: 0, overtimeMinutes: 0, workedMinutes: 0,
    });
    await mongoose.connection.db.collection('attendances').insertMany(
      ['EMPCO1', 'EMPCO2', 'EMPEAW1', 'EMPAF1', 'EMPHO1'].map((code) => day(code, 'ABSENT')),
    );

    const account = async (key, role, { employee = null, unitIds = [] } = {}) => {
      accounts[key] = await models.User.create({
        firstName: 'Test', lastName: key, email: `${key}@user-units.test`, password: 'Passw0rd!Passw0rd', role, status: 'ACTIVE',
        isEmailVerified: true, employeeId: employee?._id ?? null, unitIds: unitIds.map((code) => units[code]._id),
      });
      tokens[key] = signAccessToken({ userId: accounts[key]._id, tenantId: null, role });
    };
    await account('super', 'SUPER_ADMIN');
    await account('companyAdmin', 'COMPANY_ADMIN');
    await account('hr', 'HR', { employee: people.EMPHR });
    await account('staff', 'EMPLOYEE', { employee: people.EMPSELF });

    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(async () => {
    server?.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  test('1. a user linked to a Camel Oil employee gets Camel Oil automatically', async () => {
    assert.deepEqual(await myUnits('hr'), ['CO']);
    assert.equal((await call('hr', '/auth/me')).body.data.unitAccess.source, 'EMPLOYEE');
    assert.deepEqual(codesOf(await call('hr', '/employees?limit=100')), ['EMPCO1', 'EMPCO2', 'EMPHR', 'EMPSELF']);

    const detail = (await call('super', `/administration/users/${id(accounts.hr)}`)).body.data;
    assert.equal(detail.defaultUnit.name, 'Camel Oil');
    assert.deepEqual(detail.unitIds, [], 'the default unit is not stored on the account');
  });

  test('2. the Super Admin grants East Africa Warehouse as an additional unit', async () => {
    const response = await setUnits('hr', ['EAW']);
    assert.equal(response.status, 200);
    assert.equal(response.body.data.defaultUnit.code, 'CO');
    assert.deepEqual(response.body.data.unitIds, [id(units.EAW)]);

    const listed = (await call('super', '/administration/users?limit=100')).body.data.find((user) => user.email === 'hr@user-units.test');
    assert.equal(listed.defaultUnit.name, 'Camel Oil');
    assert.deepEqual(listed.units.map((unit) => unit.name), ['East Africa Warehouse']);
  });

  test('3. the user then sees Camel Oil and East Africa Warehouse data, on the same token', async () => {
    assert.deepEqual(await myUnits('hr'), ['CO', 'EAW']);
    assert.equal((await call('hr', '/auth/me')).body.data.unitAccess.source, 'EMPLOYEE_AND_ACCOUNT');
    assert.deepEqual(codesOf(await call('hr', '/employees?limit=100')), ['EMPCO1', 'EMPCO2', 'EMPEAW1', 'EMPHR', 'EMPSELF']);
    assert.equal((await call('hr', `/employees/${id(people.EMPEAW1)}`)).status, 200);
    assert.deepEqual((await call('hr', '/organization/units')).body.data.map((unit) => unit.code).sort(), ['CO', 'EAW'], 'unit dropdowns list both');
  });

  test('4. and nothing from any unit not assigned', async () => {
    assert.ok(denied(await call('hr', `/employees/${id(people.EMPAF1)}`)));
    assert.ok(denied(await call('hr', `/employees/${id(people.EMPHO1)}`)));
    assert.equal((await call('hr', '/employees/summary')).body.data.total, 5);
  });

  test('5. removing East Africa Warehouse removes its access immediately; Camel Oil stays', async () => {
    assert.equal((await setUnits('hr', [])).status, 200);
    assert.deepEqual(await myUnits('hr'), ['CO']);
    assert.ok(denied(await call('hr', `/employees/${id(people.EMPEAW1)}`)));
    assert.equal((await call('hr', `/employees/${id(people.EMPCO1)}`)).status, 200);
  });

  test('6. the default unit follows an employee transfer; the old unit is not left behind', async () => {
    // Ticking the default unit as well is stored once -- not as an additional grant.
    const saved = await setUnits('hr', ['CO', 'EAW', 'EAW']);
    assert.equal(saved.status, 422, 'a duplicate in the request is refused outright');
    const deduped = await setUnits('hr', ['CO', 'EAW']);
    assert.deepEqual(deduped.body.data.unitIds, [id(units.EAW)], 'the employee’s own unit is not stored');

    const moved = await call('super', `/employees/${id(people.EMPHR)}`, { method: 'PATCH', body: { unitId: id(units.AF) } });
    assert.equal(moved.status, 200);
    assert.deepEqual(await myUnits('hr'), ['AF', 'EAW'], 'now Amsons Foundation (default) + the granted warehouse');
    assert.ok(denied(await call('hr', `/employees/${id(people.EMPCO1)}`)), 'Camel Oil went with the transfer');
    assert.equal((await call('super', `/administration/users/${id(accounts.hr)}`)).body.data.defaultUnit.code, 'AF');

    // Back to Camel Oil, additional units cleared, for the tests that follow.
    await call('super', `/employees/${id(people.EMPHR)}`, { method: 'PATCH', body: { unitId: id(units.CO) } });
    await setUnits('hr', []);
    assert.deepEqual(await myUnits('hr'), ['CO']);
  });

  test('7. a user with no linked employee gets exactly the units ticked -- never all of them', async () => {
    const created = await call('super', '/administration/users', {
      method: 'POST',
      body: { email: 'unlinked@user-units.test', password: 'Passw0rd!Passw0rd', firstName: 'Un', lastName: 'Linked', role: 'HR', unitIds: [id(units.AF), id(units.HO)], mustChangePassword: false },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.defaultUnit, null);
    tokens.unlinked = signAccessToken({ userId: created.body.data._id, tenantId: null, role: 'HR' });
    assert.deepEqual(await myUnits('unlinked'), ['AF', 'HO']);
    assert.deepEqual(codesOf(await call('unlinked', '/employees?limit=100')), ['EMPAF1', 'EMPHO1']);

    const none = await call('super', '/administration/users', {
      method: 'POST',
      body: { email: 'nothing@user-units.test', password: 'Passw0rd!Passw0rd', firstName: 'No', lastName: 'Units', role: 'HR', unitIds: [], mustChangePassword: false },
    });
    tokens.nothing = signAccessToken({ userId: none.body.data._id, tenantId: null, role: 'HR' });
    assert.deepEqual(await myUnits('nothing'), []);
    assert.deepEqual(codesOf(await call('nothing', '/employees?limit=100')), [], 'no units ticked: no unit data');
  });

  test('8. search and filters stay inside the permitted units', async () => {
    await setUnits('hr', ['EAW']);
    const search = await call('hr', '/employees?search=EMP&limit=1');
    assert.equal(search.body.meta.total, 5);
    assert.deepEqual(codesOf(await call('hr', '/employees?search=Faraji')), [], 'an Amsons Foundation name finds nothing');
    const report = async (unit) => (await call('hr', `/reports/employees?unitId=${id(units[unit])}`)).body.data.rows.map((row) => row.employeeCode).sort();
    assert.deepEqual(await report('HO'), [], 'naming another unit in a filter widens nothing');
    assert.deepEqual(await report('EAW'), ['EMPEAW1']);
  });

  test('9. attendance reports respect the permitted units', async () => {
    const register = (await call('hr', `/attendance/reports/monthly?year=${YEAR}&month=${MONTH}&limit=100`)).body.data;
    const ids = register.employees.map((row) => String(row.employee.id ?? row.employee._id));
    assert.ok(ids.includes(id(people.EMPCO1)) && ids.includes(id(people.EMPEAW1)));
    assert.ok(!ids.includes(id(people.EMPAF1)) && !ids.includes(id(people.EMPHO1)));

    const weekly = (await call('hr', `/attendance/reports/weekly?unitId=ALL&from=${FROM}&to=${TO}`)).body.data;
    assert.deepEqual(weekly.units.map((unit) => unit.code).sort(), ['CO', 'EAW']);
    assert.equal((await call('hr', `/attendance/reports/weekly?unitId=${id(units.HO)}&from=${FROM}&to=${TO}`)).status, 403);

    const absent = (await call('hr', `/attendance/reports/days?type=ABSENT&from=${FROM}&to=${TO}`)).body.data;
    assert.equal(absent.total, 3, 'two Camel Oil + one warehouse absence, not the other units');

    assert.equal((await call('hr', `/attendance/reports/transactions?unitId=${id(units.EAW)}&date=2026-11-24`)).status, 200);
    assert.equal((await call('hr', `/attendance/reports/transactions?unitId=${id(units.HO)}&date=2026-11-24`)).status, 403);
  });

  test('10. Excel and PDF exports contain only the permitted units', async () => {
    const employees = await call('hr', '/employees/export');
    assert.equal(employees.status, 200);
    const text = await workbookText(employees.body);
    assert.ok(text.includes('EMPCO1') && text.includes('EMPEAW1'));
    assert.ok(!text.includes('EMPAF1') && !text.includes('EMPHO1'));

    const register = await workbookText((await call('hr', `/attendance/reports/export?year=${YEAR}&month=${MONTH}`)).body);
    assert.ok(register.includes('EMPEAW1') && !register.includes('EMPHO1') && !register.includes('EMPAF1'));

    const weekly = await call('hr', `/attendance/reports/weekly/export?unitId=ALL&from=${FROM}&to=${TO}`);
    assert.equal(weekly.status, 200);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(weekly.body);
    assert.deepEqual(book.worksheets.map((sheet) => sheet.name).sort(), ['Camel Oil', 'East Africa Warehouse']);

    assert.equal((await call('hr', `/attendance/reports/weekly/export?unitId=${id(units.HO)}&from=${FROM}&to=${TO}`)).status, 403);
    assert.equal((await call('hr', `/attendance/reports/transactions/pdf?unitId=${id(units.HO)}&date=2026-11-24`)).status, 403);
  });

  test('11. direct API calls cannot get round the restriction', async () => {
    assert.ok(denied(await call('hr', `/employees/${id(people.EMPHO1)}`, { method: 'PATCH', body: { middleName: 'X' } })));
    assert.ok(denied(await call('hr', `/employees/${id(people.EMPHO1)}`, { method: 'DELETE', body: { reason: 'test' } })));
    assert.ok(denied(await call('hr', `/employees/${id(people.EMPEAW1)}`, { method: 'PATCH', body: { unitId: id(units.HO) } })), 'cannot move into an unassigned unit');
    assert.ok(denied(await call('hr', '/employees', { method: 'POST', body: { firstName: 'Cross', joiningDate: '2026-01-01', unitId: id(units.AF) } })));

    // An HR account may manage lower accounts, but only within its own units.
    const grantOutside = await call('hr', '/administration/users', {
      method: 'POST',
      body: { email: 'x@user-units.test', password: 'Passw0rd!Passw0rd', firstName: 'X', lastName: 'Y', role: 'EMPLOYEE', unitIds: [id(units.HO)] },
    });
    assert.ok(denied(grantOutside), 'cannot grant a unit it does not have');
    assert.equal((await call('hr', `/administration/users/${id(accounts.hr)}`, { method: 'PATCH', body: { unitIds: [id(units.HO)] } })).status, 403, 'cannot widen its own access');

    assert.equal((await setUnits('hr', ['OLD'])).status, 400, 'an inactive unit cannot be newly granted');
    assert.equal((await call('super', `/administration/users/${id(accounts.hr)}`, { method: 'PATCH', body: { unitIds: [String(new ObjectId())] } })).status, 400, 'nor a unit that does not exist');
    assert.deepEqual(await myUnits('hr'), ['CO', 'EAW'], 'nothing changed');

    const removal = await call('super', `/organization/masters/units/${id(units.EAW)}`, { method: 'DELETE' });
    assert.equal(removal.status, 409, 'a unit granted to an account cannot be deleted');
    assert.match(JSON.stringify(removal.body), /user account/);
  });

  test('12. the Super Admin and Company Admin keep every unit', async () => {
    for (const who of ['super', 'companyAdmin']) {
      assert.equal((await call(who, '/auth/me')).body.data.unitAccess.all, true, who);
      assert.equal((await call(who, '/employees?limit=100')).body.data.length, 7, who);
      assert.equal((await call(who, `/employees/${id(people.EMPHO1)}`)).status, 200, who);
    }
    assert.equal((await call('super', '/organization/units')).body.data.length, 4, 'every active unit');

    // A list sent for a role that sees every unit is not kept.
    const promoted = await call('super', `/administration/users/${id(accounts.companyAdmin)}`, { method: 'PATCH', body: { unitIds: [id(units.CO)] } });
    assert.deepEqual(promoted.body.data.unitIds, []);
    assert.equal((await call('companyAdmin', '/auth/me')).body.data.unitAccess.all, true);
  });

  test('13. role permissions still apply on top: an employee with extra units still sees only their own records', async () => {
    await setUnits('staff', ['EAW']);
    assert.deepEqual(await myUnits('staff'), ['CO', 'EAW']);
    assert.deepEqual(codesOf(await call('staff', '/employees?limit=100')), ['EMPSELF']);
    assert.equal((await call('staff', `/employees/${id(people.EMPCO1)}`)).status, 403);
    assert.equal((await call('staff', '/administration/users')).status, 403, 'still no user administration');
  });

  test('14. the Users screen shows each account the right way for a unit-restricted administrator', async () => {
    // hr (Camel Oil + warehouse) sees accounts tied to those units only: its own,
    // staff (Camel Oil employee) -- not unlinked (Foundation/Head Office) or nothing.
    const listed = (await call('hr', '/administration/users?limit=100')).body.data.map((user) => user.lastName).sort();
    assert.deepEqual(listed, ['hr', 'staff']);
    assert.equal((await call('hr', `/administration/users?unitId=${id(units.EAW)}`)).body.data.length, 2, 'both hold the warehouse');
  });
});
