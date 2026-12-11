import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Assigning several shifts to an employee, over HTTP with a real token: create,
 * edit, remove, the primary shift, older single-shift records, and that
 * attendance still reads the primary shift alone.
 *
 * Runs against a THROWAWAY local database and refuses anything else.
 */

const TEST_URI = process.env.MONGODB_TEST_URI_EMPLOYEE_SHIFTS ?? 'mongodb://127.0.0.1:27017/hrms_employee_shifts_test';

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
const { ingestBiometric } = reachable ? await import('../services/attendance/attendanceIngest.service.js') : {};

const { ObjectId } = mongoose.Types;
let server;
let base;
let token;
let sequence = 0;
const shifts = {};

const call = async (method, path, body) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
};
const ids = (...keys) => keys.map((key) => String(shifts[key]._id));
const create = (extra) => {
  sequence += 1;
  return call('POST', '/employees', { firstName: `Shifty${sequence}`, lastName: 'Person', joiningDate: '2025-01-01', ...extra });
};
const codes = (employee) => (employee.shiftIds ?? []).map((shift) => shift.code).sort();
const raw = (id) => mongoose.connection.db.collection('employees').findOne({ _id: new ObjectId(String(id)) });

/** An employee exactly as saved before several shifts could be assigned. */
const legacy = async (shiftKey) => {
  sequence += 1;
  const employee = await models.Employee.create({
    employeeCode: `OLD${sequence}`, firstName: 'Old', lastName: `Record${sequence}`, joiningDate: new Date('2025-01-01'), status: 'ACTIVE',
    shiftId: shiftKey ? shifts[shiftKey]._id : null,
  });
  await mongoose.connection.db.collection('employees').updateOne({ _id: employee._id }, { $unset: { shiftIds: '' } });
  return String(employee._id);
};

describe('assigning several shifts', { skip: !reachable && 'MongoDB is not reachable on localhost' }, () => {
  before(async () => {
    await mongoose.connection.dropDatabase();
    const { ensureSystemRoles } = await import('../services/admin/role.service.js');
    const { loadRoleCache } = await import('../services/auth/roleCache.service.js');
    await ensureSystemRoles();
    await loadRoleCache();

    const make = async (key, startTime, endTime, extra = {}) => {
      shifts[key] = await models.Shift.create({ name: `${key} shift`, code: key.toUpperCase(), startTime, endTime, breakMinutes: 30, ...extra });
    };
    await make('gen', '08:30', '17:00');
    await make('morn', '06:00', '14:00');
    await make('eve', '14:00', '22:00');
    await make('night', '22:00', '06:00', { isNightShift: true });
    await make('old', '09:00', '18:00', { isActive: false });

    const user = await models.User.create({
      firstName: 'T', lastName: 'Admin', email: 'admin@shifts.test', password: 'Passw0rd!Passw0rd', role: 'SUPER_ADMIN', status: 'ACTIVE', isEmailVerified: true,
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

  test('create with one shift: it is the primary', async () => {
    const { status, body } = await create({ shiftIds: ids('morn') });
    assert.equal(status, 201, JSON.stringify(body));
    assert.deepEqual(codes(body.data), ['MORN']);
    assert.equal(body.data.shiftId.code, 'MORN');
  });

  test('create with four shifts; they are all there when read again, with the chosen primary', async () => {
    const { status, body } = await create({ shiftIds: ids('gen', 'morn', 'eve', 'night'), shiftId: ids('eve')[0] });
    assert.equal(status, 201, JSON.stringify(body));
    const again = (await call('GET', `/employees/${body.data._id}`)).body.data;
    assert.deepEqual(codes(again), ['EVE', 'GEN', 'MORN', 'NIGHT']);
    assert.equal(again.shiftId.code, 'EVE');
  });

  test('create with none, and create as an older client does with only shiftId', async () => {
    const none = (await create({})).body.data;
    assert.equal(none.shiftId, null);
    const single = (await create({ shiftId: ids('gen')[0] })).body.data;
    assert.equal(single.shiftId.code, 'GEN');
    assert.deepEqual(codes(single), ['GEN']);
  });

  test('add, then remove: the primary stays until it is removed itself', async () => {
    const id = (await create({ shiftIds: ids('gen') })).body.data._id;
    const added = (await call('PATCH', `/employees/${id}`, { shiftIds: ids('gen', 'night', 'eve') })).body.data;
    assert.deepEqual(codes(added), ['EVE', 'GEN', 'NIGHT']);
    assert.equal(added.shiftId.code, 'GEN');

    const refused = await call('PATCH', `/employees/${id}`, { shiftIds: ids('night', 'eve') });
    assert.equal(refused.status, 400, 'several left and none chosen');
    assert.match(refused.body.message, /primary shift/);
    assert.equal((await call('GET', `/employees/${id}`)).body.data.shiftId.code, 'GEN', 'nothing was saved');

    const removed = (await call('PATCH', `/employees/${id}`, { shiftIds: ids('night', 'eve'), shiftId: ids('night')[0] })).body.data;
    assert.deepEqual(codes(removed), ['EVE', 'NIGHT']);
    assert.equal(removed.shiftId.code, 'NIGHT');

    const cleared = (await call('PATCH', `/employees/${id}`, { shiftIds: [] })).body.data;
    assert.deepEqual(codes(cleared), []);
    assert.equal(cleared.shiftId, null);
  });

  test('duplicates are stored once; unknown, inactive and malformed shifts are refused', async () => {
    const twice = (await create({ shiftIds: [...ids('gen', 'gen', 'morn')], shiftId: ids('gen')[0] })).body.data;
    assert.equal((await raw(twice._id)).shiftIds.length, 2);
    assert.equal((await create({ shiftIds: [String(new ObjectId())] })).status, 400);
    assert.equal((await create({ shiftIds: ids('old') })).status, 400, 'inactive');
    assert.equal((await create({ shiftIds: ['nonsense'] })).status, 422);
    assert.equal((await create({ shiftIds: ids('gen', 'morn'), shiftId: ids('eve')[0] })).status, 400, 'primary outside the list');
  });

  test('an existing single-shift employee keeps that shift, and is not rewritten by an unrelated edit', async () => {
    const id = await legacy('gen');
    const edited = (await call('PATCH', `/employees/${id}`, { workLocation: 'Kurasini', shiftId: ids('gen')[0], shiftIds: ids('gen') })).body.data;
    assert.equal(edited.workLocation, 'Kurasini');
    assert.equal(edited.shiftId.code, 'GEN');
    const stored = await raw(id);
    assert.equal(String(stored.shiftId), ids('gen')[0]);
    assert.equal(stored.shiftIds?.length ?? 0, 0, 'no list stored until the shifts change');

    const more = (await call('PATCH', `/employees/${id}`, { shiftIds: ids('gen', 'night') })).body.data;
    assert.deepEqual(codes(more), ['GEN', 'NIGHT']);
    assert.equal(more.shiftId.code, 'GEN', 'the original shift stays primary');
  });

  test('a shift deactivated after it was assigned does not block editing the employee', async () => {
    const id = await legacy('old');
    const { status, body } = await call('PATCH', `/employees/${id}`, { shiftIds: ids('old', 'gen') });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.data.shiftId.code, 'OLD');
  });

  test('an older client changing only shiftId replaces the primary and keeps the rest', async () => {
    const id = (await create({ shiftIds: ids('gen', 'night'), shiftId: ids('gen')[0] })).body.data._id;
    const changed = (await call('PATCH', `/employees/${id}`, { shiftId: ids('morn')[0] })).body.data;
    assert.equal(changed.shiftId.code, 'MORN');
    assert.deepEqual(codes(changed), ['MORN', 'NIGHT']);
  });

  test('a shift assigned only as an additional one cannot be deleted, and its employee counts once', async () => {
    const extra = await models.Shift.create({ name: 'Relief', code: 'RLF', startTime: '10:00', endTime: '19:00', breakMinutes: 30 });
    await create({ shiftIds: [...ids('gen'), String(extra._id)], shiftId: ids('gen')[0] });
    await create({ shiftIds: [String(extra._id)] });
    const refused = await call('DELETE', `/organization/masters/shifts/${extra._id}`);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.message, /2 employees/);
  });

  test('attendance reads the primary shift alone: extra shifts change nothing', async () => {
    const one = (await create({ shiftIds: ids('gen') })).body.data;
    const many = (await create({ shiftIds: ids('night', 'morn', 'eve', 'gen'), shiftId: ids('gen')[0] })).body.data;
    // Tuesday 1 Dec 2026, 08:50 to 16:20: late and early on General, neither on Morning or Night.
    const at = (hour, minute) => new Date(2026, 11, 1, hour, minute);
    const punches = [one, many].flatMap((employee) => [
      { employeeCode: employee.employeeCode, timestamp: at(8, 50), direction: 'IN' },
      { employeeCode: employee.employeeCode, timestamp: at(16, 20), direction: 'OUT' },
    ]);
    await ingestBiometric({ deviceId: 'TEST', punches }, { user: { id: String(new ObjectId()), role: 'SUPER_ADMIN', tenantId: null, unitAccess: { all: true, unitIds: [], employeeIds: [] } } });

    const day = (employee) => mongoose.connection.db.collection('attendances').findOne({ employeeId: new ObjectId(String(employee._id)), date: startOfDay(at(12, 0)) });
    const figures = ({ status, workedMinutes, expectedMinutes, breakMinutes, lateMinutes, earlyGoingMinutes, overtimeMinutes, isNightShift, shiftSnapshot }) =>
      ({ status, workedMinutes, expectedMinutes, breakMinutes, lateMinutes, earlyGoingMinutes, overtimeMinutes, isNightShift, shiftSnapshot });
    const single = await day(one);
    assert.equal(single.shiftSnapshot.code, 'GEN');
    assert.ok(single.lateMinutes > 0 && single.earlyGoingMinutes > 0);
    assert.deepEqual(figures(await day(many)), figures(single));

    // Adding or removing an additional shift leaves the stored day exactly as it was.
    const stored = await day(many);
    const edit = await call('PATCH', `/employees/${many._id}`, { shiftIds: ids('gen', 'eve') });
    assert.deepEqual([edit.status, codes(edit.body.data)], [200, ['EVE', 'GEN']]);
    assert.deepEqual(await day(many), stored);
  });
});
