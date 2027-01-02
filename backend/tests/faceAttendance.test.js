import { test, before, after, describe, mock } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Face recognition attendance, end to end over HTTP: unit location settings,
 * self and HR-assisted registration, approval workflow, liveness decisions,
 * GPS / geofence / multi-unit rules, matching, IN/OUT and duplicate handling,
 * attendance integration, kiosks, history, failure logs, privacy and unit
 * isolation.
 *
 * The neural networks are replaced by a deterministic stand-in (each frame
 * describes the face it shows), so every decision rule is exercised exactly.
 * The real models' accuracy is checked separately -- see faceEngine.test.js.
 *
 * Runs against a THROWAWAY local database and refuses anything else.
 */

const TEST_URI = process.env.MONGODB_TEST_URI_FACE ?? 'mongodb://127.0.0.1:27017/hrms_face_attendance_test';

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
  FACE_DUPLICATE_WINDOW_MINUTES: '2',
  // Every request here comes from one address.
  FACE_CAPTURE_RATE_LIMIT_PER_MINUTE: '1000',
  FACE_KIOSK_RATE_LIMIT_PER_MINUTE: '1000',
  RATE_LIMIT_MAX: '10000',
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
const { default: engine } = await import('../services/face/faceEngine.service.js');
const { default: env } = await import('../config/env.js');

/* ------------------------------------------------------ engine stand-in -- */

/**
 * A "frame" is base64 JSON describing what the camera saw:
 *   p     -- whose face (an embedding is derived from it)
 *   yaw   -- head turn (+ = the person's left)
 *   n     -- number of faces (default 1)
 *   live  -- passive anti-spoof score (default 0.95)
 *   w     -- face width in pixels (default 220)
 */
const frame = (meta) => Buffer.from(JSON.stringify(meta)).toString('base64');

const PEOPLE_AXES = { asha: 0, ben: 1, chidi: 2, dora: 3, twinA: 4, twinB: 4, stranger: 9 };

const embeddingFor = (person, jitter = 0) => {
  const vector = new Array(128).fill(0);
  vector[PEOPLE_AXES[person] ?? 20] = 1;
  if (person === 'twinB') vector[5] = 0.05; // near-identical to twinA
  vector[127] = jitter;
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return vector.map((value) => value / norm);
};

const faceAt = (yaw, width) => {
  const x = 100;
  return {
    box: [x, 100, width, width],
    score: 0.95,
    landmarks: [
      [x + 40, 160],
      [x + 140, 160],
      [x + 40 + (0.5 + yaw) * 100, 200],
      [x + 55, 240],
      [x + 125, 240],
    ],
  };
};

mock.method(engine, 'availability', () => ({ available: true, reason: null }));
mock.method(engine, 'assertAvailable', () => undefined);
mock.method(engine, 'decodeFrame', (buffer) => ({ width: 480, height: 640, meta: JSON.parse(buffer.toString()) }));
mock.method(engine, 'detectFaces', async (image) => {
  const { n = 1, yaw = 0, w = 220 } = image.meta;
  return Array.from({ length: n }, (_, i) => faceAt(yaw, w - i));
});
mock.method(engine, 'livenessScore', async (image) => image.meta.live ?? 0.95);
mock.method(engine, 'embedding', async (image) => embeddingFor(image.meta.p, image.meta.jitter ?? 0.1));
mock.method(engine, 'reviewPhoto', () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

const YAWS = { CENTER: [0, 0.02], LEFT: [0.06, 0.16, 0.26], RIGHT: [-0.06, -0.16, -0.26] };

/**
 * Frames for a challenge. Options bend one thing at a time:
 * still (no head turn), reversed (turns the wrong way), live, faces, swapTo
 * (a different person in the closing frames), width, noFaceAt (a step index),
 * opening / closing (per-frame meta overrides for the first / last step).
 */
const captureFor = (steps, person, { still = false, reversed = false, live, faces, swapTo, width, noFaceAt, opening, closing } = {}) => {
  const frames = [];
  const last = steps.length - 1;
  steps.forEach((step, index) => {
    let yaws = YAWS[step];
    if (still) yaws = yaws.map(() => 0);
    if (reversed && step !== 'CENTER') yaws = YAWS[step === 'LEFT' ? 'RIGHT' : 'LEFT'];
    const overrides = index === 0 ? opening : index === last ? closing : undefined;
    yaws.forEach((yaw, at) => {
      const meta = { p: swapTo && index === last ? swapTo : person, yaw };
      if (live !== undefined) meta.live = live;
      if (faces !== undefined) meta.n = faces;
      if (width !== undefined) meta.w = width;
      if (noFaceAt === index) meta.n = 0;
      Object.assign(meta, overrides?.[at]);
      frames.push({ step: index, image: frame(meta) });
    });
  });
  return frames;
};

/* ---------------------------------------------------------------- setup -- */

let server;
let base;
const tokens = {};
const users = {};
const people = {};
const units = {};

const call = async (who, path, { method = 'GET', body, headers = {} } = {}) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = response.headers.get('content-type') ?? '';
  const payload = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body: payload };
};

const challenge = async (who, purpose = 'ATTEND') => {
  const response = await call(who, '/attendance/face/challenge', { method: 'POST', body: { purpose } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
};

// Camel Oil at a fixed point; metres north are ~1/111_320 degrees of latitude.
const OIL = { latitude: -6.8, longitude: 39.28 };
const CEMENT = { latitude: -6.9, longitude: 39.3 };
const north = (point, metres) => ({ latitude: point.latitude + metres / 111_320, longitude: point.longitude });
const gps = (point, extra = {}) => ({ ...point, accuracy: 12, timestamp: Date.now(), ...extra });

const selfRegister = async (who, person, code, options = {}) => {
  const c = await challenge(who, 'REGISTER');
  return call(who, '/attendance/face/register', {
    method: 'POST',
    body: { employeeCode: code, consent: true, challengeId: c.challengeId, frames: captureFor(c.steps, person, options) },
  });
};

const assisted = async (who, employee, person, options = {}) => {
  const c = await challenge(who, 'REGISTER');
  return call(who, '/attendance/face/registrations/assisted', {
    method: 'POST',
    body: { employeeId: String(employee._id), consent: true, challengeId: c.challengeId, frames: captureFor(c.steps, person, options) },
  });
};

/** The action the day calls for, read as the page reads it: Check Out once checked in. */
const nextPunchType = async (who) => ((await call(who, '/attendance/face/me')).body.data?.today?.checkedIn ? 'OUT' : 'IN');

/** `options.punchType` picks Check In / Check Out; by default, the one the day calls for. */
const mobilePunch = async (who, person, location, options = {}) => {
  const c = await challenge(who);
  const punchType = options.punchType ?? (await nextPunchType(who));
  return call(who, '/attendance/face/punch', {
    method: 'POST',
    body: { challengeId: c.challengeId, frames: captureFor(c.steps, person, options), punchType, ...(location ? { location } : {}) },
  });
};

const profileOf = (employee) => models.FaceProfile.findOne({ employeeId: employee._id }).select('+template +reviewPhoto').lean();

const approveFor = async (employee, who = 'hr') => {
  const profile = await profileOf(employee);
  const response = await call(who, `/attendance/face/registrations/${profile._id}/approve`, { method: 'POST', body: {} });
  assert.equal(response.status, 200, JSON.stringify(response.body));
};

/** A fresh attendance day for the person: no punches, no duplicate window. */
const resetDay = async (employee) => {
  await models.Attendance.deleteMany({ employeeId: employee._id });
  await models.FaceProfile.updateOne({ employeeId: employee._id }, { $set: { lastPunchAt: null } });
};

/** Moves the person's last punch and gate back, as if `minutes` had passed. */
const ageLastPunch = async (employee, minutes) => {
  const shift = minutes * 60_000;
  const day = await models.Attendance.findOne({ employeeId: employee._id });
  day.punches.forEach((punch) => (punch.time = new Date(punch.time.getTime() - shift)));
  await day.save();
  await models.FaceProfile.updateOne({ employeeId: employee._id }, { $set: { lastPunchAt: new Date(Date.now() - shift) } });
};

const keysOf = (value, found = new Set()) => {
  if (Array.isArray(value)) value.forEach((item) => keysOf(item, found));
  else if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      found.add(key);
      keysOf(inner, found);
    }
  }
  return found;
};

describe('face recognition attendance', { skip: !reachable && 'MongoDB is not reachable on localhost' }, () => {
  before(async () => {
    await mongoose.connection.dropDatabase();
    const { ensureSystemRoles } = await import('../services/admin/role.service.js');
    const { loadRoleCache } = await import('../services/auth/roleCache.service.js');
    await ensureSystemRoles();
    await loadRoleCache();
    for (const Model of [models.FaceProfile, models.FaceKiosk, models.FaceChallenge, models.FaceAttempt, models.Attendance]) {
      await Model.syncIndexes();
    }

    units.oil = await models.Unit.create({ name: 'Camel Oil', code: 'COIL' });
    units.cement = await models.Unit.create({ name: 'Camel Cement', code: 'CCEM' });
    units.warehouse = await models.Unit.create({ name: 'East Africa Warehouse', code: 'EAW' });

    const employee = (code, firstName, unit, extra = {}) =>
      models.Employee.create({ employeeCode: code, firstName, lastName: 'Test', joiningDate: new Date('2025-01-01'), unitId: unit._id, status: 'ACTIVE', ...extra });

    people.asha = await employee('EMP001', 'Asha', units.oil);
    people.ben = await employee('EMP002', 'Ben', units.oil);
    people.chidi = await employee('EMP003', 'Chidi', units.cement);
    people.dora = await employee('EMP004', 'Dora', units.warehouse);
    people.eve = await employee('EMP005', 'Eve', units.oil, { status: 'RESIGNED' });
    people.twinA = await employee('EMP006', 'TwinA', units.cement);
    people.twinB = await employee('EMP007', 'TwinB', units.cement);

    const account = async (key, role, extra = {}) => {
      users[key] = await models.User.create({
        firstName: 'Test', lastName: key, email: `${key}@face.test`, password: 'Passw0rd!Passw0rd', role, status: 'ACTIVE', isEmailVerified: true, ...extra,
      });
      tokens[key] = signAccessToken({ userId: users[key]._id, tenantId: null, role });
    };

    await account('admin', 'SUPER_ADMIN');
    // HR for Camel Oil and Camel Cement only.
    await account('hr', 'HR', { unitIds: [units.oil._id, units.cement._id] });
    // HR for the warehouse only.
    await account('hrWarehouse', 'HR', { unitIds: [units.warehouse._id] });
    // Asha may also attend at Camel Cement.
    await account('asha', 'EMPLOYEE', { employeeId: people.asha._id, unitIds: [units.cement._id] });
    await account('ben', 'EMPLOYEE', { employeeId: people.ben._id });
    await account('eve', 'EMPLOYEE', { employeeId: people.eve._id });
    await account('manager', 'MANAGER', { employeeId: people.ben._id });

    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(async () => {
    server?.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  /* ------------------------------------------------ unit location settings -- */

  test('1. a unit cannot enable face attendance without a location; a radius is bounded', async () => {
    const enableBare = await call('admin', `/organization/masters/units/${units.oil._id}`, {
      method: 'PATCH',
      body: { faceAttendanceEnabled: true },
    });
    assert.equal(enableBare.status, 422);
    assert.match(JSON.stringify(enableBare.body), /Pick the unit location on the map/);

    const tooSmall = await call('admin', `/organization/masters/units/${units.oil._id}`, {
      method: 'PATCH',
      body: { faceAttendanceEnabled: true, faceLatitude: OIL.latitude, faceLongitude: OIL.longitude, faceRadiusMetres: 5 },
    });
    assert.equal(tooSmall.status, 422);

    const halfPoint = await call('admin', `/organization/masters/units/${units.oil._id}`, {
      method: 'PATCH',
      body: { faceLatitude: OIL.latitude },
    });
    assert.equal(halfPoint.status, 422);
  });

  test('2. unit location settings save through Organization -> Units', async () => {
    const oil = await call('admin', `/organization/masters/units/${units.oil._id}`, {
      method: 'PATCH',
      body: { faceAttendanceEnabled: true, faceLocationName: 'Camel Oil gate', faceLatitude: OIL.latitude, faceLongitude: OIL.longitude, faceRadiusMetres: 100 },
    });
    assert.equal(oil.status, 200, JSON.stringify(oil.body));
    const stored = await models.Unit.findById(units.oil._id).lean();
    assert.equal(stored.faceAttendanceEnabled, true);
    assert.equal(stored.faceRadiusMetres, 100);
    assert.equal(stored.faceLocationName, 'Camel Oil gate');

    await models.Unit.updateOne(
      { _id: units.cement._id },
      { $set: { faceAttendanceEnabled: true, faceLatitude: CEMENT.latitude, faceLongitude: CEMENT.longitude, faceRadiusMetres: 150 } },
    );
    // The warehouse is enabled but has no coordinates -- it must accept nothing.
    await models.Unit.updateOne({ _id: units.warehouse._id }, { $set: { faceAttendanceEnabled: true } });
  });

  /* ----------------------------------------------------- registration -- */

  test('3. self-registration needs the signed-in employee\'s own Employee ID', async () => {
    const response = await selfRegister('asha', 'asha', 'EMP002');
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'EMPLOYEE_CODE_MISMATCH');
    assert.equal(await models.FaceProfile.countDocuments(), 0);
  });

  test('4. self-registration needs explicit consent', async () => {
    const c = await challenge('asha', 'REGISTER');
    const response = await call('asha', '/attendance/face/register', {
      method: 'POST',
      body: { employeeCode: 'EMP001', consent: false, challengeId: c.challengeId, frames: captureFor(c.steps, 'asha') },
    });
    assert.equal(response.status, 422);
    assert.match(JSON.stringify(response.body), /Consent is required/);
  });

  test('5. an inactive employee cannot register', async () => {
    const response = await selfRegister('eve', 'stranger', 'EMP005');
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'EMPLOYEE_INACTIVE');
  });

  test('6. liveness: a still photo (no head turn) is refused', async () => {
    const response = await selfRegister('asha', 'asha', 'EMP001', { still: true });
    assert.equal(response.status, 422);
    assert.equal(response.body.code, 'LIVENESS_MOTION');
  });

  test('7. liveness: turning the wrong way (a replayed video) is refused', async () => {
    const response = await selfRegister('asha', 'asha', 'EMP001', { reversed: true });
    assert.equal(response.status, 422);
    assert.equal(response.body.code, 'LIVENESS_MOTION');
  });

  test('8. liveness: a screen or print (low anti-spoof score) is refused', async () => {
    const response = await selfRegister('asha', 'asha', 'EMP001', { live: 0.3 });
    assert.equal(response.status, 422);
    assert.equal(response.body.code, 'SPOOF_SUSPECTED');
  });

  test('9. two faces in the frame are refused', async () => {
    const response = await selfRegister('asha', 'asha', 'EMP001', { faces: 2 });
    assert.equal(response.status, 422);
    assert.equal(response.body.code, 'MULTIPLE_FACES');
  });

  test('10. no face, a face too far away, and a face swapped mid-capture are refused', async () => {
    const none = await selfRegister('asha', 'asha', 'EMP001', { noFaceAt: 0 });
    assert.equal(none.body.code, 'NO_FACE');
    const far = await selfRegister('asha', 'asha', 'EMP001', { width: 40 });
    assert.equal(far.body.code, 'FACE_TOO_SMALL');
    const swapped = await selfRegister('asha', 'asha', 'EMP001', { swapTo: 'ben' });
    assert.equal(swapped.body.code, 'IDENTITY_CHANGED');
  });

  test('11. a challenge is single-use and bound to whoever asked for it', async () => {
    const c = await challenge('asha', 'REGISTER');
    const body = { employeeCode: 'EMP002', consent: true, challengeId: c.challengeId, frames: captureFor(c.steps, 'ben') };
    const stolen = await call('ben', '/attendance/face/register', { method: 'POST', body });
    assert.equal(stolen.status, 400);
    assert.equal(stolen.body.code, 'CHALLENGE_INVALID');

    const own = { ...body, employeeCode: 'EMP001', frames: captureFor(c.steps, 'asha') };
    const first = await call('asha', '/attendance/face/register', { method: 'POST', body: own });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const replay = await call('asha', '/attendance/face/register', { method: 'POST', body: own });
    assert.ok(replay.status >= 400 && replay.status < 500, 'a replayed capture never registers twice');
    assert.equal(await models.FaceProfile.countDocuments({ employeeId: people.asha._id }), 1);
  });

  test('12. a registration is stored encrypted, pending, and never returned by the API', async () => {
    const profile = await profileOf(people.asha);
    assert.equal(profile.status, 'PENDING_APPROVAL');
    assert.equal(profile.enrolmentMode, 'SELF');
    assert.equal(profile.consent.version, 'face-consent-v1');
    assert.ok(profile.template?.data && profile.template.iv && profile.template.tag, 'sealed template');
    assert.ok(profile.reviewPhoto?.data, 'a review photo is held while pending');

    // The sealed bytes are not the embedding in clear.
    const clear = Buffer.from(new Float32Array(embeddingFor('asha', 0.1)).buffer).toString('base64').slice(0, 40);
    assert.ok(!profile.template.data.includes(clear));

    const list = await call('hr', '/attendance/face/registrations?status=PENDING_APPROVAL');
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, 1);
    const keys = keysOf(list.body);
    for (const forbidden of ['template', 'reviewPhoto', 'iv', 'tag', 'data', 'history'].filter((key) => key !== 'data')) {
      assert.ok(!keys.has(forbidden), `no "${forbidden}" in the list`);
    }
    assert.ok(!JSON.stringify(list.body).includes(profile.template.data.slice(0, 20)));
  });

  test('13. a pending employee cannot mark attendance, and cannot register twice', async () => {
    const punch = await mobilePunch('asha', 'asha', gps(north(OIL, 30)));
    assert.equal(punch.body.code, 'PENDING_APPROVAL');
    const again = await selfRegister('asha', 'asha', 'EMP001');
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'ALREADY_REGISTERED');
  });

  test('14. administration is HR-only: an employee or a line manager gets 403', async () => {
    const profile = await profileOf(people.asha);
    for (const who of ['asha', 'manager']) {
      assert.equal((await call(who, '/attendance/face/registrations')).status, 403);
      assert.equal((await call(who, `/attendance/face/registrations/${profile._id}/approve`, { method: 'POST', body: {} })).status, 403);
      assert.equal((await call(who, '/attendance/face/kiosks')).status, 403);
      assert.equal((await call(who, '/attendance/face/failures')).status, 403);
    }
  });

  test('15. HR of another unit cannot see or approve the registration', async () => {
    const profile = await profileOf(people.asha);
    const list = await call('hrWarehouse', '/attendance/face/registrations');
    assert.equal(list.body.data.length, 0);
    const approve = await call('hrWarehouse', `/attendance/face/registrations/${profile._id}/approve`, { method: 'POST', body: {} });
    assert.ok([403, 404].includes(approve.status));
  });

  test('16. the approver sees the review photo; approval erases it', async () => {
    const profile = await profileOf(people.asha);
    const photo = await call('hr', `/attendance/face/registrations/${profile._id}/photo`);
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get('content-type'), 'image/jpeg');
    assert.equal(photo.headers.get('cache-control'), 'no-store');

    await approveFor(people.asha);
    const approved = await profileOf(people.asha);
    assert.equal(approved.status, 'APPROVED');
    assert.equal(approved.reviewPhoto, null, 'photo erased');
    assert.ok(approved.template, 'template kept');
    assert.equal((await call('hr', `/attendance/face/registrations/${profile._id}/photo`)).status, 404);
  });

  test('17. HR-assisted registration for employees without a login; a face cannot belong to two employees', async () => {
    const chidi = await assisted('hr', people.chidi, 'chidi');
    assert.equal(chidi.status, 201, JSON.stringify(chidi.body));
    assert.equal((await profileOf(people.chidi)).enrolmentMode, 'ASSISTED');
    await approveFor(people.chidi);

    const duplicate = await assisted('hr', people.twinA, 'chidi');
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, 'DUPLICATE_FACE');

    // HR cannot register someone outside their units.
    const outside = await assisted('hr', people.dora, 'dora');
    assert.ok([403, 404].includes(outside.status));
    assert.equal((await assisted('hrWarehouse', people.dora, 'dora')).status, 201);
    await approveFor(people.dora, 'hrWarehouse');

    assert.equal((await selfRegister('ben', 'ben', 'EMP002')).status, 201);
    await approveFor(people.ben);
  });

  /* ------------------------------------------------------- mobile -- */

  test('18. location is required, must be accurate, fresh and plausible', async () => {
    const missing = await mobilePunch('asha', 'asha', null);
    assert.equal(missing.status, 422);
    assert.match(JSON.stringify(missing.body), /location is required/i);

    const coarse = await mobilePunch('asha', 'asha', gps(north(OIL, 10), { accuracy: 900 }));
    assert.equal(coarse.body.code, 'LOCATION_INACCURATE');
    const stale = await mobilePunch('asha', 'asha', gps(north(OIL, 10), { timestamp: Date.now() - 10 * 60_000 }));
    assert.equal(stale.body.code, 'LOCATION_STALE');
    const perfect = await mobilePunch('asha', 'asha', gps(north(OIL, 10), { accuracy: 0 }));
    assert.equal(perfect.body.code, 'LOCATION_SUSPICIOUS');
  });

  test('19. outside the radius is refused with the distance', async () => {
    const response = await mobilePunch('asha', 'asha', gps(north(OIL, 350)));
    assert.equal(response.body.code, 'OUTSIDE_RADIUS');
    assert.match(response.body.message, /You are 35\d m from Camel Oil.*within 100 m/);
  });

  test('20. at a unit the employee is not authorised for, the punch is refused', async () => {
    // Ben belongs to Camel Oil only; standing at Camel Cement.
    const response = await mobilePunch('ben', 'ben', gps(north(CEMENT, 20)));
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'UNIT_NOT_AUTHORISED');
    assert.match(response.body.message, /Camel Cement/);
  });

  test('21. someone else\'s face on the employee\'s phone is refused', async () => {
    const response = await mobilePunch('asha', 'ben', gps(north(OIL, 30)));
    assert.equal(response.body.code, 'FACE_MISMATCH');
  });

  test('22. a verified punch is saved as a FACE IN punch and the day is computed', async () => {
    const response = await mobilePunch('asha', 'asha', gps(north(OIL, 30)));
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const result = response.body.data;
    assert.equal(result.punchType, 'IN');
    assert.equal(result.deviceType, 'MOBILE');
    assert.equal(result.unit.name, 'Camel Oil');
    assert.equal(result.employee.code, 'EMP001');

    const day = await models.Attendance.findOne({ employeeId: people.asha._id }).lean();
    assert.equal(day.punches.length, 1);
    const [punch] = day.punches;
    assert.equal(punch.source, 'FACE');
    assert.equal(punch.direction, 'IN');
    assert.equal(punch.deviceId, 'FACE-MOBILE');
    assert.equal(String(punch.face.unitId), String(units.oil._id));
    assert.equal(punch.face.deviceType, 'MOBILE');
    assert.ok(punch.face.matchScore >= 0.42 && punch.face.livenessScore >= 0.8);
    assert.equal(punch.location.withinGeofence, true);
    assert.ok(punch.location.distanceMetres >= 25 && punch.location.distanceMetres <= 35);
    assert.ok(day.checkInAt, 'the rules engine set the check-in');

    const attempt = await models.FaceAttempt.findById(punch.face.attemptId).lean();
    assert.equal(attempt.outcome, 'SUCCESS');
    assert.equal(attempt.punchType, 'IN');
    assert.equal(String(attempt.attendanceId), String(day._id));
    assert.equal(attempt.expiresAt, null, 'a successful attempt is kept with the punch');
  });

  test('23. a second punch inside the duplicate window is refused', async () => {
    const response = await mobilePunch('asha', 'asha', gps(north(OIL, 30)));
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'DUPLICATE_PUNCH');
    assert.equal((await models.Attendance.findOne({ employeeId: people.asha._id }).lean()).punches.length, 1);
  });

  test('23b. a captured punch cannot be replayed with its spent challenge', async () => {
    await ageLastPunch(people.asha, 10);
    const c = await challenge('asha');
    // Check Out, at the additional unit on her account.
    const body = { challengeId: c.challengeId, frames: captureFor(c.steps, 'asha'), location: gps(north(CEMENT, 40)), punchType: 'OUT' };
    const first = await call('asha', '/attendance/face/punch', { method: 'POST', body });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.data.punchType, 'OUT');
    assert.equal(first.body.data.unit.name, 'Camel Cement', 'attended at the additional unit on her account');
    await ageLastPunch(people.asha, 10);
    const replay = await call('asha', '/attendance/face/punch', { method: 'POST', body: { ...body, location: gps(north(OIL, 30)) } });
    assert.equal(replay.status, 409, 'refused before the spent challenge is even looked at');
    // A Check In fits after a Check Out, so this one reaches the spent challenge.
    const replayIn = await call('asha', '/attendance/face/punch', { method: 'POST', body: { ...body, punchType: 'IN' } });
    assert.equal(replayIn.status, 400);
    assert.equal(replayIn.body.code, 'CHALLENGE_INVALID');
    await models.Attendance.updateOne({ employeeId: people.asha._id }, { $pop: { punches: 1 } });
    const spent = await call('asha', '/attendance/face/punch', { method: 'POST', body: { ...body, location: gps(north(OIL, 30)) } });
    assert.equal(spent.status, 400);
    assert.equal(spent.body.code, 'CHALLENGE_INVALID');
  });

  test('24. several Check In / Check Out sessions a day on the phone; worked time is the sessions, not the breaks', async () => {
    const here = () => gps(north(OIL, 10));
    const out = await mobilePunch('asha', 'asha', here(), { punchType: 'OUT' });
    assert.equal(out.status, 201, JSON.stringify(out.body));
    assert.equal(out.body.data.today.state, 'CHECKED_OUT');
    await ageLastPunch(people.asha, 120);

    // Two Check Outs in a row: refused.
    const again = await mobilePunch('asha', 'asha', here(), { punchType: 'OUT' });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'ALREADY_CHECKED_OUT');
    assert.equal(again.body.message, 'You have already checked out.');

    // After a Check Out, Check In again: a second session.
    const back = await mobilePunch('asha', 'asha', here(), { punchType: 'IN' });
    assert.equal(back.status, 201, JSON.stringify(back.body));
    assert.equal(back.body.data.punchType, 'IN');
    assert.equal(back.body.data.today.state, 'CHECKED_IN');
    await ageLastPunch(people.asha, 60);

    // Two Check Ins in a row: refused.
    const twice = await mobilePunch('asha', 'asha', here(), { punchType: 'IN' });
    assert.equal(twice.body.code, 'ALREADY_CHECKED_IN');
    assert.equal(twice.body.message, 'You have already checked in.');

    const closed = await mobilePunch('asha', 'asha', here(), { punchType: 'OUT' });
    assert.equal(closed.status, 201, JSON.stringify(closed.body));

    const day = await models.Attendance.findOne({ employeeId: people.asha._id }).lean();
    const [in1, out1, in2, out2] = day.punches.map((punch) => new Date(punch.time));
    assert.deepEqual(day.punches.map((punch) => punch.direction), ['IN', 'OUT', 'IN', 'OUT'], 'every punch kept, in order');
    const minutes = (from, to) => Math.round((to - from) / 60_000);
    assert.equal(day.workedMinutes, minutes(in1, out1) + minutes(in2, out2), 'the sum of the sessions');
    assert.ok(day.workedMinutes < minutes(in1, out2), 'the break between them is not work');
    assert.equal(day.breakMinutes, minutes(out1, in2));
    assert.equal(String(day.checkInAt), String(in1));
    assert.equal(String(day.checkOutAt), String(out2));

    const today = (await call('asha', '/attendance/face/me')).body.data.today;
    assert.equal(today.state, 'CHECKED_OUT');
    assert.equal(today.completedSessions, 2);
    assert.equal(today.sessions.length, 2);
    assert.equal(today.workedMinutes, day.workedMinutes);
    assert.equal(today.breakMinutes, day.breakMinutes);
    assert.deepEqual(today.refusals, { IN: null, OUT: 'ALREADY_CHECKED_OUT' });
  });

  test('24b. a day recorded before Check In / Check Out existed (IN, OUT, OUT, OUT): Check In again, then more sessions', async () => {
    const here = () => gps(north(OIL, 10));
    const { facePunchDay } = await import('../services/attendance/attendanceIngest.service.js');
    const { recomputeDay } = await import('../services/attendance/attendance.service.js');
    const employee = await models.Employee.findById(people.asha._id).lean();
    await resetDay(people.asha);

    // As production holds it: the old code took every punch after the first as OUT.
    const ago = (minutes) => new Date(Date.now() - minutes * 60_000);
    const { day } = await facePunchDay(employee);
    const old = (minutes, direction) => ({ time: ago(minutes), source: 'FACE', direction, deviceId: 'FACE-MOBILE', face: { deviceType: 'MOBILE' } });
    await models.Attendance.create({ employeeId: employee._id, date: day, source: 'FACE', punches: [old(100, 'IN'), old(97, 'OUT'), old(91, 'OUT'), old(60, 'OUT')] });
    const graded = await recomputeDay(employee, day);
    assert.equal(graded.workedMinutes, 40, 'first IN to the last OUT, as before');

    const status = async () => (await call('asha', '/attendance/face/me')).body.data.today;
    const before = await status();
    assert.equal(before.state, 'CHECKED_OUT');
    assert.equal(before.workedMinutes, 40);
    assert.deepEqual(before.refusals, { IN: null, OUT: 'ALREADY_CHECKED_OUT' }, 'the latest punch is OUT: Check In is allowed');

    // Three more sessions, one after another.
    for (let round = 1; round <= 3; round += 1) {
      const checkIn = await mobilePunch('asha', 'asha', here(), { punchType: 'IN' });
      assert.equal(checkIn.status, 201, `Check In ${round}: ${JSON.stringify(checkIn.body)}`);
      await ageLastPunch(people.asha, 30);
      assert.equal((await mobilePunch('asha', 'asha', here(), { punchType: 'IN' })).body.code, 'ALREADY_CHECKED_IN', `no second Check In ${round}`);
      const checkOut = await mobilePunch('asha', 'asha', here(), { punchType: 'OUT' });
      assert.equal(checkOut.status, 201, `Check Out ${round}: ${JSON.stringify(checkOut.body)}`);
      await ageLastPunch(people.asha, 10);
      assert.equal((await mobilePunch('asha', 'asha', here(), { punchType: 'OUT' })).body.code, 'ALREADY_CHECKED_OUT', `no second Check Out ${round}`);
    }

    const record = await models.Attendance.findOne({ employeeId: people.asha._id }).lean();
    assert.deepEqual(record.punches.map((p) => p.direction), ['IN', 'OUT', 'OUT', 'OUT', 'IN', 'OUT', 'IN', 'OUT', 'IN', 'OUT'], 'the old punches are kept as they were');
    const after = await status();
    assert.equal(after.state, 'CHECKED_OUT');
    assert.equal(after.completedSessions, 4);
    assert.deepEqual(after.sessions.map((s) => s.minutes), [40, 30, 30, 30], 'each pair its own session');
    assert.equal(record.workedMinutes, 40 + 30 + 30 + 30, 'every completed session counts; breaks do not');
    assert.equal(after.workedMinutes, record.workedMinutes);
  });

  test('25. a locked or HR-corrected day refuses a face punch', async () => {
    const first = await mobilePunch('ben', 'ben', gps(north(OIL, 20)));
    assert.equal(first.status, 201, JSON.stringify(first.body));

    await models.Attendance.updateOne({ employeeId: people.ben._id }, { $set: { isLocked: true } });
    await ageLastPunch(people.ben, 60);
    const locked = await mobilePunch('ben', 'ben', gps(north(OIL, 20)));
    assert.equal(locked.body.code, 'DAY_LOCKED');

    await models.Attendance.updateOne({ employeeId: people.ben._id }, { $set: { isLocked: false, source: 'MANUAL' } });
    const corrected = await mobilePunch('ben', 'ben', gps(north(OIL, 20)));
    assert.equal(corrected.body.code, 'DAY_CORRECTED');
    // A refused punch does not burn the duplicate window.
    const profile = await models.FaceProfile.findOne({ employeeId: people.ben._id }).lean();
    assert.ok(Date.now() - profile.lastPunchAt > 30 * 60_000);
  });

  test('26. a unit enabled without coordinates accepts nothing', async () => {
    await models.User.updateOne({ _id: users.ben._id }, { $set: { unitIds: [] } });
    await models.Employee.updateOne({ _id: people.ben._id }, { $set: { unitId: units.warehouse._id } });
    const response = await mobilePunch('ben', 'ben', gps(north(OIL, 20)));
    assert.ok(['UNIT_NOT_AUTHORISED', 'UNIT_NOT_CONFIGURED'].includes(response.body.code));

    const far = await mobilePunch('ben', 'ben', gps(north(OIL, 50_000)));
    assert.equal(far.body.code, 'UNIT_NOT_CONFIGURED');
    assert.match(far.body.message, /East Africa Warehouse/);
    await models.Employee.updateOne({ _id: people.ben._id }, { $set: { unitId: units.oil._id } });
  });

  /* ------------------------------------------------------- lifecycle -- */

  test('27. suspend, reactivate, request re-registration and delete', async () => {
    const profile = await profileOf(people.ben);
    const reasonless = await call('hr', `/attendance/face/registrations/${profile._id}/suspend`, { method: 'POST', body: {} });
    assert.equal(reasonless.status, 422);

    assert.equal((await call('hr', `/attendance/face/registrations/${profile._id}/suspend`, { method: 'POST', body: { note: 'Investigating' } })).status, 200);
    await models.FaceProfile.updateOne({ _id: profile._id }, { $set: { lastPunchAt: null } });
    const suspended = await mobilePunch('ben', 'ben', gps(north(OIL, 20)));
    assert.equal(suspended.body.code, 'REGISTRATION_SUSPENDED');

    assert.equal((await call('hr', `/attendance/face/registrations/${profile._id}/reactivate`, { method: 'POST', body: {} })).status, 200);
    assert.equal((await profileOf(people.ben)).status, 'APPROVED');

    const rereg = await call('hr', `/attendance/face/registrations/${profile._id}/re-register`, { method: 'POST', body: { note: 'Photo too dark' } });
    assert.equal(rereg.status, 200);
    const erased = await profileOf(people.ben);
    assert.equal(erased.status, 'REJECTED');
    assert.equal(erased.reRegistrationRequested, true);
    assert.equal(erased.template, null, 'template erased');
    const blocked = await mobilePunch('ben', 'ben', gps(north(OIL, 20)));
    assert.equal(blocked.body.code, 'REGISTRATION_REJECTED');
    assert.match(blocked.body.message, /register your face again/);

    assert.equal((await selfRegister('ben', 'ben', 'EMP002')).status, 201, 'may register again');

    const removed = await call('hr', `/attendance/face/registrations/${erased._id}`, { method: 'DELETE', body: { note: 'Left the pilot' } });
    assert.equal(removed.status, 200);
    assert.equal(await models.FaceProfile.countDocuments({ employeeId: people.ben._id }), 0);
    assert.ok(await models.Attendance.exists({ employeeId: people.ben._id }), 'attendance kept');
  });

  /* ---------------------------------------------------------- kiosks -- */

  const kiosk = {};
  const kioskCall = (path, { method = 'GET', body, token = kiosk.token } = {}) =>
    call(null, `/face-kiosk${path}`, { method, body, headers: token ? { 'X-Face-Kiosk': token } : {} });
  /**
   * A punch at the kiosk. `options.punchType` picks Check In / Check Out (by
   * default the one the person's day calls for); `options.location` the
   * device's position (by default inside Camel Cement's radius; null sends none).
   */
  const kioskPunch = async (person, options = {}) => {
    const c = (await kioskCall('/challenge', { method: 'POST', body: {} })).body.data;
    let punchType = options.punchType;
    if (!punchType) {
      const { facePunchDay } = await import('../services/attendance/attendanceIngest.service.js');
      const employee = people[person] ? await models.Employee.findById(people[person]._id).lean() : null;
      punchType = employee && (await facePunchDay(employee)).existing?.punches?.length ? 'OUT' : 'IN';
    }
    const location = options.location === undefined ? gps(north(CEMENT, 20)) : options.location;
    return kioskCall('/punch', {
      method: 'POST',
      body: { challengeId: c.challengeId, frames: captureFor(c.steps, person, options), punchType, ...(location ? { location } : {}) },
    });
  };

  test('28. kiosk registration and activation with a one-time code', async () => {
    const created = await call('hr', '/attendance/face/kiosks', { method: 'POST', body: { name: 'Cement gate', unitId: String(units.cement._id) } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    Object.assign(kiosk, created.body.data.kiosk, { code: created.body.data.activationCode });
    assert.match(kiosk.code, /^[A-Z2-9]{8}$/);
    assert.equal(kiosk.status, 'PENDING_ACTIVATION');
    assert.ok(!keysOf(created.body).has('tokenHash') && !keysOf(created.body).has('activationCodeHash'));

    // HR cannot place a kiosk in a unit outside their reach.
    const outside = await call('hr', '/attendance/face/kiosks', { method: 'POST', body: { name: 'WH', unitId: String(units.warehouse._id) } });
    assert.equal(outside.status, 403);

    assert.equal((await kioskCall('/session', { token: 'nonsense' })).status, 401);
    const wrong = await call(null, '/face-kiosk/activate', { method: 'POST', body: { deviceCode: kiosk.deviceCode, activationCode: 'WRONG234' } });
    assert.equal(wrong.status, 401);

    const activated = await call(null, '/face-kiosk/activate', { method: 'POST', body: { deviceCode: kiosk.deviceCode, activationCode: kiosk.code } });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    kiosk.token = activated.body.data.token;
    assert.equal(activated.body.data.kiosk.unit.name, 'Camel Cement');

    const reused = await call(null, '/face-kiosk/activate', { method: 'POST', body: { deviceCode: kiosk.deviceCode, activationCode: kiosk.code } });
    assert.equal(reused.status, 401, 'the code is one-time');

    const session = await kioskCall('/session');
    assert.equal(session.status, 200);
    assert.equal(session.body.data.unit.configured, true);
  });

  test('29. the kiosk identifies employees; the unit comes from the kiosk, never the browser', async () => {
    const punch = await kioskPunch('chidi');
    assert.equal(punch.status, 201, JSON.stringify(punch.body));
    assert.equal(punch.body.data.employee.code, 'EMP003');
    assert.equal(punch.body.data.deviceType, 'KIOSK');
    assert.equal(punch.body.data.unit.name, 'Camel Cement');

    const day = await models.Attendance.findOne({ employeeId: people.chidi._id }).lean();
    assert.equal(day.punches[0].deviceId, kiosk.deviceCode);
    assert.equal(String(day.punches[0].face.kioskId), String(kiosk._id));

    // Asha (Camel Oil + Camel Cement on her account) may use it; Dora (warehouse) may not.
    await resetDay(people.asha);
    assert.equal((await kioskPunch('asha')).status, 201);
    const dora = await kioskPunch('dora');
    assert.equal(dora.status, 403);
    assert.equal(dora.body.code, 'UNIT_NOT_AUTHORISED');

    const unknown = await kioskPunch('stranger');
    assert.equal(unknown.body.code, 'NOT_RECOGNISED');
    const spoof = await kioskPunch('chidi', { live: 0.2 });
    assert.equal(spoof.body.code, 'SPOOF_SUSPECTED');
  });

  test('30. two near-identical approved faces: the kiosk refuses to guess', async () => {
    // Inserted directly: registration would (rightly) refuse the second as a duplicate.
    const { sealEmbeddings } = await import('../helpers/faceCrypto.helper.js');
    for (const [employee, person] of [[people.twinA, 'twinA'], [people.twinB, 'twinB']]) {
      await models.FaceProfile.create({
        employeeId: employee._id, status: 'APPROVED', enrolmentMode: 'ASSISTED', modelVersion: 'sface-2021dec',
        template: sealEmbeddings([embeddingFor(person, 0.1)]), templateCount: 1,
      });
    }
    const response = await kioskPunch('twinA');
    assert.equal(response.body.code, 'LOW_CONFIDENCE');
  });

  test('31. deactivated kiosks are refused, reactivated ones work, revoked ones are gone', async () => {
    assert.equal((await call('hr', `/attendance/face/kiosks/${kiosk._id}/deactivate`, { method: 'POST' })).status, 200);
    const inactive = await kioskCall('/session');
    assert.equal(inactive.status, 403);
    assert.equal(inactive.body.code, 'KIOSK_INACTIVE');

    assert.equal((await call('hr', `/attendance/face/kiosks/${kiosk._id}/reactivate`, { method: 'POST' })).status, 200);
    assert.equal((await kioskCall('/session')).status, 200);

    // A new activation code cuts off the device holding the old secret.
    const fresh = await call('hr', `/attendance/face/kiosks/${kiosk._id}/activation-code`, { method: 'POST' });
    assert.equal(fresh.status, 200);
    assert.equal((await kioskCall('/session')).status, 401);
    const reactivated = await call(null, '/face-kiosk/activate', {
      method: 'POST',
      body: { deviceCode: kiosk.deviceCode, activationCode: fresh.body.data.activationCode },
    });
    kiosk.token = reactivated.body.data.token;
    assert.equal((await kioskCall('/session')).status, 200);

    const activity = await call('hr', `/attendance/face/kiosks/${kiosk._id}/activity`);
    assert.equal(activity.status, 200);
    assert.ok(activity.body.data.recent.length >= 4);
    assert.ok(activity.body.data.today.SUCCESS >= 2);

    assert.equal((await call('hr', `/attendance/face/kiosks/${kiosk._id}/revoke`, { method: 'POST' })).status, 200);
    assert.equal((await kioskCall('/session')).status, 401);
    assert.equal((await call('hr', `/attendance/face/kiosks/${kiosk._id}/reactivate`, { method: 'POST' })).status, 400);
  });

  /* ------------------------------------------------------- history/logs -- */

  test('32. history filters by device, punch type and unit; employees see only their own', async () => {
    const all = await call('admin', '/attendance/face/history?limit=100');
    assert.equal(all.status, 200);
    assert.ok(all.body.data.every((row) => row.outcome === 'SUCCESS' && row.kind !== 'REGISTRATION'));

    const kioskOnly = await call('admin', '/attendance/face/history?deviceType=KIOSK');
    assert.ok(kioskOnly.body.data.length >= 2 && kioskOnly.body.data.every((row) => row.deviceType === 'KIOSK'));
    const outs = await call('admin', '/attendance/face/history?punchType=OUT');
    assert.ok(outs.body.data.length >= 2 && outs.body.data.every((row) => row.punchType === 'OUT'));
    const cement = await call('admin', `/attendance/face/history?unitId=${units.cement._id}`);
    assert.ok(cement.body.data.every((row) => String(row.unitId._id) === String(units.cement._id)));

    const own = await call('asha', '/attendance/face/history?limit=100');
    assert.equal(own.status, 200);
    assert.ok(own.body.data.length >= 3);
    assert.ok(own.body.data.every((row) => row.employeeId.employeeCode === 'EMP001'));

    const warehouseHr = await call('hrWarehouse', '/attendance/face/history?limit=100');
    assert.ok(warehouseHr.body.data.every((row) => row.employeeId?.employeeCode === 'EMP004' || String(row.unitId?._id) === String(units.warehouse._id)));
  });

  test('33. failed attempts are logged with a reason and no biometric data, and they expire', async () => {
    const failures = await call('admin', '/attendance/face/failures?limit=100');
    assert.equal(failures.status, 200);
    const reasons = new Set(failures.body.data.map((row) => row.reason));
    for (const reason of ['LIVENESS_MOTION', 'SPOOF_SUSPECTED', 'MULTIPLE_FACES', 'OUTSIDE_RADIUS', 'FACE_MISMATCH', 'DUPLICATE_PUNCH', 'UNIT_NOT_AUTHORISED', 'NOT_RECOGNISED', 'LOW_CONFIDENCE']) {
      assert.ok(reasons.has(reason), `logged: ${reason}`);
    }
    const keys = keysOf(failures.body);
    for (const forbidden of ['frames', 'image', 'template', 'embedding', 'reviewPhoto']) assert.ok(!keys.has(forbidden), `no "${forbidden}"`);
    assert.ok(failures.body.data.every((row) => row.expiresAt), 'failed logs carry an expiry');

    const filtered = await call('admin', '/attendance/face/failures?reason=OUTSIDE_RADIUS');
    assert.ok(filtered.body.data.length >= 1 && filtered.body.data.every((row) => row.reason === 'OUTSIDE_RADIUS'));
  });

  test('34. the employee status endpoint reports registration and units without biometric data', async () => {
    const status = await call('asha', '/attendance/face/me');
    assert.equal(status.status, 200);
    assert.equal(status.body.data.registration.status, 'APPROVED');
    assert.deepEqual(status.body.data.units.map((unit) => unit.name).sort(), ['Camel Cement', 'Camel Oil']);
    assert.ok(status.body.data.units.every((unit) => unit.configured));
    assert.ok(!keysOf(status.body).has('template'));
  });

  test('35. when the engine is unavailable the module says so and nothing else changes', async () => {
    engine.availability.mock.mockImplementation(() => ({ available: false, reason: 'Face recognition models are not installed on this server.' }));
    const { default: ApiError } = await import('../utils/ApiError.js');
    engine.assertAvailable.mock.mockImplementation(() => {
      throw new ApiError(503, 'Face recognition models are not installed on this server.', { code: 'FACE_UNAVAILABLE' });
    });
    try {
      const c = await call('asha', '/attendance/face/challenge', { method: 'POST', body: { purpose: 'ATTEND' } });
      assert.equal(c.status, 503);
      assert.equal(c.body.code, 'FACE_UNAVAILABLE');
      const status = await call('asha', '/attendance/face/me');
      assert.equal(status.body.data.available, false);
      // The rest of attendance is untouched.
      assert.equal((await call('asha', '/attendance/me/today')).status, 200);
    } finally {
      engine.availability.mock.mockImplementation(() => ({ available: true, reason: null }));
      engine.assertAvailable.mock.mockImplementation(() => undefined);
    }
  });

  /* ------------------------------------------------ rules integration -- */

  test('36. face punches go through the existing rules: shift day, lateness, night shift', async () => {
    const { ingestFacePunch } = await import('../services/attendance/attendanceIngest.service.js');
    const dayShift = await models.Shift.create({ name: 'General', code: 'GEN', startTime: '09:00', endTime: '18:00', breakMinutes: 60, weeklyOffs: [0] });
    const nightShift = await models.Shift.create({ name: 'Night', code: 'NGT', startTime: '22:00', endTime: '06:00', breakMinutes: 30, isNightShift: true, weeklyOffs: [0] });
    const day = await models.Employee.create({ employeeCode: 'EMP010', firstName: 'Day', lastName: 'Worker', joiningDate: new Date('2025-01-01'), shiftId: dayShift._id });
    const night = await models.Employee.create({ employeeCode: 'EMP011', firstName: 'Night', lastName: 'Worker', joiningDate: new Date('2025-01-01'), shiftId: nightShift._id });
    const face = { deviceType: 'MOBILE', unitId: units.oil._id, matchScore: 0.9, livenessScore: 0.95 };
    const req = { user: { id: null, tenantId: null } };

    // Wednesday 16 Dec 2026: in at 09:40, out at 18:10.
    const inAt = new Date(2026, 11, 16, 9, 40);
    const first = await ingestFacePunch({ employee: day.toObject(), time: inAt, deviceId: 'FACE-MOBILE', face }, req);
    assert.equal(first.direction, 'IN');
    assert.ok(first.record.lateMinutes > 0, 'late by the shift, computed by the existing engine');
    const second = await ingestFacePunch({ employee: day.toObject(), time: new Date(2026, 11, 16, 18, 10), deviceId: 'FACE-MOBILE', face }, req);
    assert.equal(second.direction, 'OUT');
    assert.equal(second.record.status, 'PRESENT');
    assert.ok(second.record.workedMinutes > 7 * 60);

    // Night shift: 22:05 in, 06:02 next morning out -- one shift day.
    const nIn = await ingestFacePunch({ employee: night.toObject(), time: new Date(2026, 11, 16, 22, 5), deviceId: 'FACE-MOBILE', face }, req);
    const nOut = await ingestFacePunch({ employee: night.toObject(), time: new Date(2026, 11, 17, 6, 2), deviceId: 'FACE-MOBILE', face }, req);
    assert.equal(nOut.direction, 'OUT');
    assert.equal(nIn.day.getTime(), nOut.day.getTime(), 'the exit is filed on the day the shift began');

    // A biometric punch a minute ago makes a face punch a duplicate.
    const { ingestBiometric } = await import('../services/attendance/attendanceIngest.service.js');
    const bioAt = new Date(2026, 11, 18, 9, 0);
    await ingestBiometric({ deviceId: 'K40', punches: [{ employeeCode: 'EMP010', timestamp: bioAt.toISOString() }] }, { user: { id: users.admin._id, tenantId: null } });
    const dup = await ingestFacePunch({ employee: day.toObject(), time: new Date(bioAt.getTime() + 60_000), deviceId: 'FACE-MOBILE', face }, req);
    assert.equal(dup.outcome, 'DUPLICATE');
  });

  /* ------------------------------------------------- configuration -- */

  test('37. a misconfigured template key answers 503 with a reason, never a bare 500', async () => {
    const original = env.face.templateKey;
    const newcomer = await models.Employee.create({ employeeCode: 'EMP020', firstName: 'Neema', lastName: 'Test', joiningDate: new Date('2025-01-01'), unitId: units.oil._id, status: 'ACTIVE' });
    try {
      // What production did: the key was set, so the challenge succeeded, but
      // it did not decode to 32 bytes -- and the registration died with a 500.
      env.face.templateKey = 'Amsons-Face-Template-Key-2027-xx';
      const broken = await assisted('hr', newcomer, 'stranger');
      assert.equal(broken.status, 503, JSON.stringify(broken.body));
      assert.equal(broken.body.code, 'FACE_UNAVAILABLE');
      assert.ok(!JSON.stringify(broken.body).includes('Amsons-Face'), 'the key never appears in a response');
      assert.equal(await models.FaceProfile.countDocuments({ employeeId: newcomer._id }), 0, 'nothing half-saved');
      const logged = await models.FaceAttempt.findOne({ employeeId: newcomer._id, kind: 'REGISTRATION' }).sort({ createdAt: -1 }).lean();
      assert.equal(logged.reason, 'FACE_UNAVAILABLE');

      // Once the key is corrected the same employee registers normally. (Hex
      // keys are covered in faceEngine.test.js: this suite's existing
      // templates are sealed with its own key, which must never change.)
      env.face.templateKey = original;
      const ok = await assisted('hr', newcomer, 'stranger');
      assert.equal(ok.status, 201, JSON.stringify(ok.body));
      assert.equal((await profileOf(newcomer)).status, 'PENDING_APPROVAL');
    } finally {
      env.face.templateKey = original;
    }
  });

  /* ------------------------------------------------ punch permission -- */

  test('38. marking one\'s own face attendance needs only attendance:read; registering still needs create', async () => {
    const { loadRoleCache } = await import('../services/auth/roleCache.service.js');
    const employeeRole = await models.Role.findOne({ code: 'EMPLOYEE' }).lean();
    const accounts = await models.User.create({
      firstName: 'Test', lastName: 'accounts', email: 'accounts@face.test', password: 'Passw0rd!Passw0rd', role: 'ACCOUNTS', status: 'ACTIVE', isEmailVerified: true,
    });
    tokens.accounts = signAccessToken({ userId: accounts._id, tenantId: null, role: 'ACCOUNTS' });
    try {
      // As in production: the Employee role holds attendance:read only.
      await models.Role.updateOne(
        { code: 'EMPLOYEE' },
        { $set: { permissions: employeeRole.permissions.map((grant) => (grant.resource === 'attendance' ? { ...grant, actions: ['read'] } : grant)) } },
      );
      await loadRoleCache();

      await resetDay(people.asha);

      const punch = await mobilePunch('asha', 'asha', gps(north(OIL, 30)));
      assert.equal(punch.status, 201, JSON.stringify(punch.body));

      // Registering is unchanged: it still needs attendance:create.
      const registerChallenge = await call('asha', '/attendance/face/challenge', { method: 'POST', body: { purpose: 'REGISTER' } });
      assert.equal(registerChallenge.status, 403);
      const register = await call('asha', '/attendance/face/register', { method: 'POST', body: { employeeCode: 'EMP001', consent: true, challengeId: 'x', frames: [] } });
      assert.equal(register.status, 403);

      // A manager (read, approve -- no create) can start a punch too.
      assert.equal((await call('manager', '/attendance/face/challenge', { method: 'POST', body: { purpose: 'ATTEND' } })).status, 200);
      // A role with no attendance access at all still cannot.
      assert.equal((await call('accounts', '/attendance/face/challenge', { method: 'POST', body: { purpose: 'ATTEND' } })).status, 403);
    } finally {
      await models.Role.updateOne({ code: 'EMPLOYEE' }, { $set: { permissions: employeeRole.permissions } });
      await loadRoleCache();
    }
  });

  test('39. one head turn to a random side; a frame caught settling is skipped, not fatal', async () => {
    // The challenge: look at the camera, one turn to a random side, look back.
    const sides = new Set();
    for (let i = 0; i < 40; i += 1) {
      const c = await challenge('asha');
      assert.equal(c.steps.length, 3);
      assert.equal(c.steps[0], 'CENTER');
      assert.equal(c.steps[2], 'CENTER');
      assert.ok(['LEFT', 'RIGHT'].includes(c.steps[1]));
      assert.equal(c.steps.reduce((sum, step) => sum + c.framesPerStep[step], 0), 7);
      sides.add(c.steps[1]);
    }
    assert.equal(sides.size, 2, 'both sides are asked for');

    const clearWindow = () => resetDay(people.asha);
    const here = () => gps(north(OIL, 30));

    // One frame of each "look at the camera" step caught mid-movement, or with
    // no face: the usable frame carries the step.
    await clearWindow();
    const settling = await mobilePunch('asha', 'asha', here(), { opening: [{ yaw: 0.3 }], closing: [{}, { n: 0 }] });
    assert.equal(settling.status, 201, JSON.stringify(settling.body));

    // No usable frame in a step is still refused, with the reason that applies.
    await clearWindow();
    const sideways = await mobilePunch('asha', 'asha', here(), { closing: [{ yaw: 0.3 }, { yaw: -0.3 }] });
    assert.equal(sideways.body.code, 'NOT_FRONTAL');
    const mixed = await mobilePunch('asha', 'asha', here(), { opening: [{ n: 0 }, { w: 40 }] });
    assert.equal(mixed.body.code, 'FACE_TOO_SMALL');
    const empty = await mobilePunch('asha', 'asha', here(), { opening: [{ n: 0 }, { n: 0 }] });
    assert.equal(empty.body.code, 'NO_FACE');

    // Skipped frames never weaken the checks on what is kept.
    assert.equal((await mobilePunch('asha', 'asha', here(), { opening: [{ yaw: 0.3 }], reversed: true })).body.code, 'LIVENESS_MOTION');
    assert.equal((await mobilePunch('asha', 'asha', here(), { opening: [{ yaw: 0.3 }], still: true })).body.code, 'LIVENESS_MOTION');
    assert.equal((await mobilePunch('asha', 'asha', here(), { opening: [{ yaw: 0.3 }], live: 0.3 })).body.code, 'SPOOF_SUSPECTED');
    assert.equal((await mobilePunch('asha', 'asha', here(), { opening: [{ yaw: 0.3 }], swapTo: 'ben' })).body.code, 'IDENTITY_CHANGED');

    // A failed head turn logs how far the head did turn -- a number, nothing biometric.
    const motion = await models.FaceAttempt.findOne({ employeeId: people.asha._id, reason: 'LIVENESS_MOTION' }).sort({ createdAt: -1 }).lean();
    assert.equal(typeof motion.scores.turn, 'number');
    assert.ok(Math.abs(motion.scores.turn) < 0.05, 'a still head measures no turn');
  });

  test('40. Check In / Check Out: only the chosen action, once each, in order; failures record nothing', async () => {
    const here = () => gps(north(OIL, 30));
    const dayOf = async () => models.Attendance.findOne({ employeeId: people.asha._id }).lean();
    const today = async () => (await call('asha', '/attendance/face/me')).body.data.today;
    await resetDay(people.asha);
    assert.deepEqual(
      { in: (await today()).checkedIn, out: (await today()).checkedOut },
      { in: false, out: false },
      'the page can tell which action fits before the camera starts',
    );

    // The action must be chosen.
    const c = await challenge('asha');
    const unchosen = await call('asha', '/attendance/face/punch', { method: 'POST', body: { challengeId: c.challengeId, frames: captureFor(c.steps, 'asha'), location: here() } });
    assert.equal(unchosen.status, 422);
    assert.match(JSON.stringify(unchosen.body), /Choose Check In or Check Out/);

    // 3. Check Out before Check In.
    const early = await mobilePunch('asha', 'asha', here(), { punchType: 'OUT' });
    assert.equal(early.status, 409);
    assert.equal(early.body.code, 'NOT_CHECKED_IN');
    assert.equal(early.body.message, 'Please check in first.');
    assert.equal(await dayOf(), null, 'nothing recorded');

    // 6. A failed face check records nothing (someone else's face, a photo).
    assert.equal((await mobilePunch('asha', 'ben', here(), { punchType: 'IN' })).body.code, 'FACE_MISMATCH');
    assert.equal((await mobilePunch('asha', 'asha', here(), { punchType: 'IN', still: true })).body.code, 'LIVENESS_MOTION');
    // 7. Outside the geofence records nothing.
    assert.equal((await mobilePunch('asha', 'asha', gps(north(OIL, 350)), { punchType: 'IN' })).body.code, 'OUTSIDE_RADIUS');
    assert.equal(await dayOf(), null, 'no attendance from failed checks');

    // 1. First Check In.
    const checkIn = await mobilePunch('asha', 'asha', here(), { punchType: 'IN' });
    assert.equal(checkIn.status, 201, JSON.stringify(checkIn.body));
    assert.equal(checkIn.body.data.punchType, 'IN');
    assert.equal(checkIn.body.message, 'Attendance check-in recorded');
    assert.deepEqual({ in: (await today()).checkedIn, out: (await today()).checkedOut }, { in: true, out: false });

    // 2. Second Check In -- even after the duplicate window has passed.
    await ageLastPunch(people.asha, 30);
    const secondIn = await mobilePunch('asha', 'asha', here(), { punchType: 'IN' });
    assert.equal(secondIn.status, 409);
    assert.equal(secondIn.body.code, 'ALREADY_CHECKED_IN');
    assert.equal(secondIn.body.message, 'You have already checked in.');
    assert.equal((await dayOf()).punches.length, 1);

    // 4. First Check Out.
    const checkOut = await mobilePunch('asha', 'asha', here(), { punchType: 'OUT' });
    assert.equal(checkOut.status, 201, JSON.stringify(checkOut.body));
    assert.equal(checkOut.body.data.punchType, 'OUT');
    assert.equal(checkOut.body.message, 'Attendance check-out recorded');

    // 5. Second Check Out.
    await ageLastPunch(people.asha, 30);
    const secondOut = await mobilePunch('asha', 'asha', here(), { punchType: 'OUT' });
    assert.equal(secondOut.status, 409);
    assert.equal(secondOut.body.code, 'ALREADY_CHECKED_OUT');
    assert.equal(secondOut.body.message, 'You have already checked out.');
    const done = await dayOf();
    assert.deepEqual(done.punches.map((punch) => punch.direction), ['IN', 'OUT']);
    const after = await today();
    assert.equal(after.state, 'CHECKED_OUT');
    assert.deepEqual(after.refusals, { IN: null, OUT: 'ALREADY_CHECKED_OUT' }, 'Check In again is open; Check Out is not');

    // Refusals are logged with the action asked for.
    const refused = await models.FaceAttempt.findOne({ employeeId: people.asha._id, reason: 'ALREADY_CHECKED_OUT' }).lean();
    assert.equal(refused.punchType, 'OUT');

    // 8a. Two simultaneous Check Ins through the API: one is recorded.
    await resetDay(people.asha);
    const [a, b] = await Promise.all([
      mobilePunch('asha', 'asha', here(), { punchType: 'IN' }),
      mobilePunch('asha', 'asha', here(), { punchType: 'IN' }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal((await dayOf()).punches.length, 1);
  });

  test('41. the check-in / check-out write itself is atomic: racing writes record one punch', async () => {
    // Straight at the write, past the per-person gate the API adds in front of it.
    const { ingestFacePunch, FACE_PUNCH_OUTCOME } = await import('../services/attendance/attendanceIngest.service.js');
    const worker = await models.Employee.create({ employeeCode: 'EMP012', firstName: 'Race', lastName: 'Worker', joiningDate: new Date('2025-01-01') });
    const face = { deviceType: 'MOBILE', unitId: units.oil._id, matchScore: 0.9, livenessScore: 0.95 };
    const req = { user: { id: null, tenantId: null } };
    const punch = (time, punchType) => ingestFacePunch({ employee: worker.toObject(), time, deviceId: 'FACE-MOBILE', face, punchType }, req);

    const ins = await Promise.all([punch(new Date(2026, 11, 14, 9, 0), 'IN'), punch(new Date(2026, 11, 14, 9, 0, 30), 'IN')]);
    assert.deepEqual(ins.map((r) => r.outcome).sort(), [FACE_PUNCH_OUTCOME.RECORDED, FACE_PUNCH_OUTCOME.REFUSED].sort());
    assert.equal(ins.find((r) => r.outcome === FACE_PUNCH_OUTCOME.REFUSED).refusal, 'ALREADY_CHECKED_IN');

    const outs = await Promise.all([punch(new Date(2026, 11, 14, 18, 0), 'OUT'), punch(new Date(2026, 11, 14, 18, 0, 30), 'OUT')]);
    assert.deepEqual(outs.map((r) => r.outcome).sort(), [FACE_PUNCH_OUTCOME.RECORDED, FACE_PUNCH_OUTCOME.REFUSED].sort());
    assert.equal(outs.find((r) => r.outcome === FACE_PUNCH_OUTCOME.REFUSED).refusal, 'ALREADY_CHECKED_OUT');

    const days = await models.Attendance.find({ employeeId: worker._id }).lean();
    assert.equal(days.length, 1, 'one attendance day');
    assert.deepEqual(days[0].punches.map((p) => p.direction), ['IN', 'OUT']);
    assert.equal(days[0].status, 'PRESENT', 'the day is computed by the existing rules');
  });

  test('41b. several sessions a day at the write: sequence, racing Check Ins after a Check Out, total duty, and biometric days unchanged', async () => {
    const { ingestFacePunch, punchDaySummary, FACE_PUNCH_OUTCOME } = await import('../services/attendance/attendanceIngest.service.js');
    const worker = await models.Employee.create({ employeeCode: 'EMP013', firstName: 'Shift', lastName: 'Worker', joiningDate: new Date('2025-01-01') });
    const face = { deviceType: 'MOBILE', unitId: units.oil._id, matchScore: 0.9, livenessScore: 0.95 };
    const req = { user: { id: null, tenantId: null } };
    const at = (hh, mm, ss = 0) => new Date(2026, 11, 15, hh, mm, ss);
    const punch = (time, punchType) => ingestFacePunch({ employee: worker.toObject(), time, deviceId: 'FACE-MOBILE', face, punchType }, req);
    const recorded = async (time, punchType) => {
      const result = await punch(time, punchType);
      assert.equal(result.outcome, FACE_PUNCH_OUTCOME.RECORDED, `${punchType} at ${time.toTimeString().slice(0, 5)}: ${result.refusal ?? result.outcome}`);
      return result;
    };

    // OUT without IN.
    const orphan = await punch(at(8, 30), 'OUT');
    assert.equal(orphan.outcome, FACE_PUNCH_OUTCOME.REFUSED);
    assert.equal(orphan.refusal, 'NOT_CHECKED_IN');

    await recorded(at(9, 0), 'IN');
    assert.equal((await punch(at(10, 0), 'IN')).refusal, 'ALREADY_CHECKED_IN', 'no two IN in a row');
    await recorded(at(11, 0), 'OUT');
    assert.equal((await punch(at(11, 10), 'OUT')).refusal, 'ALREADY_CHECKED_OUT', 'no two OUT in a row');

    // Two Check Ins racing after a Check Out: one session opens.
    const racing = await Promise.all([punch(at(11, 30), 'IN'), punch(at(11, 30, 20), 'IN')]);
    assert.deepEqual(racing.map((r) => r.outcome).sort(), [FACE_PUNCH_OUTCOME.RECORDED, FACE_PUNCH_OUTCOME.REFUSED].sort());
    assert.equal(racing.find((r) => r.outcome === FACE_PUNCH_OUTCOME.REFUSED).refusal, 'ALREADY_CHECKED_IN');

    await recorded(at(13, 30), 'OUT');
    const open = await recorded(at(14, 0), 'IN');
    // Forgot to check out (so far): the open session is not closed for them.
    assert.equal(open.record.status, 'MISSING_PUNCH');
    assert.equal(open.record.checkOutAt, null, 'no Check Out is made up');
    assert.ok(open.record.anomalies.includes('NO_CHECKOUT'));
    const openSummary = punchDaySummary(open.record);
    assert.equal(openSummary.state, 'CHECKED_IN');
    assert.equal(String(openSummary.openSince), String(at(14, 0)));
    assert.equal(openSummary.completedSessions, 2);
    assert.equal(open.record.workedMinutes, 120 + 120, 'completed sessions count; the open one does not yet');

    const last = await recorded(at(18, 0), 'OUT');
    const day = last.record;
    assert.deepEqual(day.punches.map((p) => p.direction), ['IN', 'OUT', 'IN', 'OUT', 'IN', 'OUT']);
    assert.equal(day.workedMinutes, 480, '2h + 2h + 4h; the 30-minute breaks are not work');
    assert.equal(day.breakMinutes, 60);
    assert.equal(day.status, 'PRESENT', 'graded by the existing full-day rule');
    assert.equal(String(day.checkInAt), String(at(9, 0)));
    assert.equal(String(day.checkOutAt), String(at(18, 0)));
    const summary = punchDaySummary(day);
    assert.equal(summary.state, 'CHECKED_OUT');
    assert.equal(summary.completedSessions, 3);
    assert.deepEqual(summary.sessions.map((s) => s.minutes), [120, 120, 240]);

    // A day with a biometric punch keeps first in / last out and its rule.
    const doorDay = new Date(2026, 11, 16);
    await models.Attendance.create({
      employeeId: worker._id,
      date: doorDay,
      source: 'BIOMETRIC',
      punches: [{ time: new Date(2026, 11, 16, 9, 0), source: 'BIOMETRIC', direction: 'IN' }],
    });
    const faceIn = await punch(new Date(2026, 11, 16, 9, 30), 'IN');
    assert.equal(faceIn.refusal, 'ALREADY_CHECKED_IN');
    const faceOut = await recorded(new Date(2026, 11, 16, 18, 0), 'OUT');
    assert.equal(faceOut.record.workedMinutes, 540, 'first in to last out, exactly as before');
    assert.equal((await punch(new Date(2026, 11, 16, 18, 30), 'IN')).refusal, 'ALREADY_CHECKED_IN', 'not a second session on a door-swipe day');
  });

  /* ------------------------------------------------ shared unit tablet -- */

  /** Registers and activates a shared tablet for Camel Cement; the kiosk helpers then use it. */
  const newTablet = async (name) => {
    const created = await call('hr', '/attendance/face/kiosks', { method: 'POST', body: { name, unitId: String(units.cement._id) } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const activated = await call(null, '/face-kiosk/activate', {
      method: 'POST',
      body: { deviceCode: created.body.data.kiosk.deviceCode, activationCode: created.body.data.activationCode },
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    Object.assign(kiosk, created.body.data.kiosk, { token: activated.body.data.token });
    return activated.body.data;
  };

  test('42. shared unit tablet: employees one after another, Check In / Check Out on their own records', async () => {
    const session = await newTablet('Cement shared tablet');
    assert.equal(session.kiosk.unit.name, 'Camel Cement');
    assert.ok(new Date(session.kiosk.sessionExpiresAt) > new Date(), 'the device session has an expiry');
    for (const forbidden of ['template', 'reviewPhoto', 'tokenHash', 'embedding']) assert.ok(!keysOf(session).has(forbidden));
    await resetDay(people.asha);
    await resetDay(people.chidi);
    const records = async (employee) => models.Attendance.findOne({ employeeId: employee._id }).lean();

    // Check Out before Check In.
    const early = await kioskPunch('chidi', { punchType: 'OUT' });
    assert.equal(early.status, 409);
    assert.equal(early.body.message, 'Please check in first.');
    assert.equal(await records(people.chidi), null);

    // Two employees check in one after the other on the same tablet.
    const chidiIn = await kioskPunch('chidi', { punchType: 'IN' });
    assert.equal(chidiIn.status, 201, JSON.stringify(chidiIn.body));
    assert.equal(chidiIn.body.data.employee.code, 'EMP003');
    assert.equal(chidiIn.body.data.punchType, 'IN');
    const ashaIn = await kioskPunch('asha', { punchType: 'IN' });
    assert.equal(ashaIn.status, 201, JSON.stringify(ashaIn.body));
    assert.equal(ashaIn.body.data.employee.code, 'EMP001', 'an additional unit on her account lets her use this unit\'s tablet');

    // Saved against the verified employee, with the tablet as the device and the position checked.
    const chidiDay = await records(people.chidi);
    assert.equal(String(chidiDay.employeeId), String(people.chidi._id));
    assert.equal(chidiDay.punches[0].direction, 'IN');
    assert.equal(String(chidiDay.punches[0].face.kioskId), String(kiosk._id));
    assert.equal(chidiDay.punches[0].recordedBy ?? null, null, 'no user account recorded the punch -- the tablet is not an identity');
    assert.equal(chidiDay.punches[0].location.withinGeofence, true);
    assert.ok(chidiDay.punches[0].location.distanceMetres <= 150);

    // Duplicate Check In, later, is refused with the message.
    await ageLastPunch(people.chidi, 30);
    const again = await kioskPunch('chidi', { punchType: 'IN' });
    assert.equal(again.status, 409);
    assert.equal(again.body.message, 'You have already checked in.');

    // Check Out, then a duplicate Check Out.
    const chidiOut = await kioskPunch('chidi', { punchType: 'OUT' });
    assert.equal(chidiOut.status, 201, JSON.stringify(chidiOut.body));
    assert.equal(chidiOut.body.data.punchType, 'OUT');
    await ageLastPunch(people.chidi, 30);
    const twice = await kioskPunch('chidi', { punchType: 'OUT' });
    assert.equal(twice.body.message, 'You have already checked out.');
    assert.deepEqual((await records(people.chidi)).punches.map((p) => p.direction), ['IN', 'OUT']);

    // Back from a break: Check In again on the tablet opens a second session.
    const chidiBack = await kioskPunch('chidi', { punchType: 'IN' });
    assert.equal(chidiBack.status, 201, JSON.stringify(chidiBack.body));
    assert.equal(chidiBack.body.data.today.state, 'CHECKED_IN');
    assert.equal(chidiBack.body.data.today.completedSessions, 1);
    assert.deepEqual((await records(people.chidi)).punches.map((p) => p.direction), ['IN', 'OUT', 'IN']);

    // Not authorised for this unit (Dora: the warehouse only).
    const dora = await kioskPunch('dora', { punchType: 'IN' });
    assert.equal(dora.status, 403);
    assert.equal(dora.body.code, 'UNIT_NOT_AUTHORISED');

    // An unapproved registration is never matched.
    await models.FaceProfile.updateOne({ employeeId: people.chidi._id }, { $set: { status: 'PENDING_APPROVAL' } });
    assert.equal((await kioskPunch('chidi', { punchType: 'OUT' })).body.code, 'NOT_RECOGNISED');
    await models.FaceProfile.updateOne({ employeeId: people.chidi._id }, { $set: { status: 'APPROVED' } });

    // Failed face checks and failed GPS record nothing.
    const before = (await records(people.asha)).punches.length;
    assert.equal((await kioskPunch('asha', { punchType: 'OUT', still: true })).body.code, 'LIVENESS_MOTION');
    assert.equal((await kioskPunch('asha', { punchType: 'OUT', live: 0.2 })).body.code, 'SPOOF_SUSPECTED');
    assert.equal((await kioskPunch('stranger', { punchType: 'OUT' })).body.code, 'NOT_RECOGNISED');
    const far = await kioskPunch('asha', { punchType: 'OUT', location: gps(north(CEMENT, 2_000)) });
    assert.equal(far.body.code, 'OUTSIDE_RADIUS');
    assert.match(far.body.message, /This device is \d+ m from Camel Cement/);
    const none = await kioskPunch('asha', { punchType: 'OUT', location: null });
    assert.equal(none.status, 422, 'a tablet punch carries the device position');
    assert.equal((await kioskPunch('asha', { punchType: 'OUT', location: gps(north(CEMENT, 20), { accuracy: 900 }) })).body.code, 'LOCATION_INACCURATE');
    assert.equal((await records(people.asha)).punches.length, before);

    // The action must be chosen at the tablet too.
    const c = (await kioskCall('/challenge', { method: 'POST', body: {} })).body.data;
    const unchosen = await kioskCall('/punch', { method: 'POST', body: { challengeId: c.challengeId, frames: captureFor(c.steps, 'asha'), location: gps(north(CEMENT, 20)) } });
    assert.equal(unchosen.status, 422);

    // Her own phone still works, on the same day and the same rules.
    await ageLastPunch(people.asha, 30);
    const phone = await mobilePunch('asha', 'asha', gps(north(OIL, 30)), { punchType: 'OUT' });
    assert.equal(phone.status, 201, JSON.stringify(phone.body));
    assert.equal(phone.body.data.deviceType, 'MOBILE');
    assert.deepEqual((await records(people.asha)).punches.map((p) => p.face.deviceType), ['KIOSK', 'MOBILE']);

    // Failed tablet attempts are in the failed-verification log, with the tablet.
    const logged = await models.FaceAttempt.findOne({ kioskId: kiosk._id, reason: 'OUTSIDE_RADIUS' }).lean();
    assert.equal(logged.punchType, 'OUT');
    assert.ok(logged.distanceMetres > 150);
  });

  test('43. shared tablet session: expiry, sign-out with the device code, deactivation, reassignment', async () => {
    await newTablet('Expiring tablet');
    assert.equal((await kioskCall('/session')).status, 200);

    // Expired: refused, and HR sees it.
    await models.FaceKiosk.updateOne({ _id: kiosk._id }, { $set: { tokenExpiresAt: new Date(Date.now() - 1000) } });
    const expired = await kioskCall('/session');
    assert.equal(expired.status, 401);
    assert.equal(expired.body.code, 'KIOSK_SESSION_EXPIRED');
    const listed = (await call('hr', '/attendance/face/kiosks?limit=100')).body.data.find((row) => String(row._id) === String(kiosk._id));
    assert.equal(listed.sessionExpired, true);

    // A credential without a recorded expiry runs from its activation.
    await models.FaceKiosk.updateOne({ _id: kiosk._id }, { $set: { tokenExpiresAt: null, activatedAt: new Date(Date.now() - (env.face.kioskSessionDays + 1) * 86_400_000) } });
    assert.equal((await kioskCall('/session')).body.code, 'KIOSK_SESSION_EXPIRED');

    // HR renews it with a new activation code.
    const fresh = await call('hr', `/attendance/face/kiosks/${kiosk._id}/activation-code`, { method: 'POST' });
    const renewed = await call(null, '/face-kiosk/activate', { method: 'POST', body: { deviceCode: kiosk.deviceCode, activationCode: fresh.body.data.activationCode } });
    kiosk.token = renewed.body.data.token;
    assert.equal((await kioskCall('/session')).status, 200);

    // Deactivated and reactivated.
    await call('hr', `/attendance/face/kiosks/${kiosk._id}/deactivate`, { method: 'POST' });
    assert.equal((await kioskCall('/challenge', { method: 'POST', body: {} })).body.code, 'KIOSK_INACTIVE');
    await call('hr', `/attendance/face/kiosks/${kiosk._id}/reactivate`, { method: 'POST' });

    // Reassigned to another unit: it now serves that unit (and must be there).
    const moved = await call('hr', `/attendance/face/kiosks/${kiosk._id}`, { method: 'PATCH', body: { unitId: String(units.oil._id) } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal((await kioskCall('/session')).body.data.unit.name, 'Camel Oil');
    assert.equal((await kioskPunch('asha', { punchType: 'IN', location: gps(north(CEMENT, 20)) })).body.code, 'OUTSIDE_RADIUS');

    // Sign-out needs the device code; then the credential is gone.
    assert.equal((await kioskCall('/sign-out', { method: 'POST', body: { deviceCode: 'WRONG' } })).status, 400);
    assert.equal((await kioskCall('/session')).status, 200);
    assert.equal((await kioskCall('/sign-out', { method: 'POST', body: { deviceCode: kiosk.deviceCode } })).status, 200);
    assert.equal((await kioskCall('/session')).status, 401);
    const after = (await call('hr', '/attendance/face/kiosks?limit=100')).body.data.find((row) => String(row._id) === String(kiosk._id));
    assert.equal(after.status, 'PENDING_ACTIVATION', 'waits for HR to issue a new code');

    // The device credential reaches nothing else in the HRMS.
    const headers = { 'X-Face-Kiosk': renewed.body.data.token };
    for (const path of ['/attendance/face/me', '/attendance/face/registrations', '/employees', '/attendance']) {
      assert.equal((await call(null, path, { headers })).status, 401, `${path} is not open to a device`);
    }
  });
});
