import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The Add asset form's endpoint: Make, Model and Serial Number are required,
 * trimmed, and rejected when only spaces; the Issue date is stored as the
 * asset's date as before; and an added asset can still be issued.
 *
 * Runs against a THROWAWAY local database and refuses anything else.
 */

const TEST_URI = process.env.MONGODB_TEST_URI_ASSET_FORM ?? 'mongodb://127.0.0.1:27017/hrms_asset_form_test';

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

let server;
let base;
let token;
let employee;

const VALID = { name: 'Field laptop', category: 'LAPTOP', make: 'Dell', model: 'Latitude 5440', serialNumber: 'SN-1001', purchaseDate: '2026-11-30' };

const post = async (path, body) => {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};
const messages = (body) => JSON.stringify(body);

describe('add asset form', { skip: !reachable && 'MongoDB is not reachable on localhost' }, () => {
  before(async () => {
    await mongoose.connection.dropDatabase();
    const { ensureSystemRoles } = await import('../services/admin/role.service.js');
    const { loadRoleCache } = await import('../services/auth/roleCache.service.js');
    await ensureSystemRoles();
    await loadRoleCache();

    employee = await models.Employee.create({
      employeeCode: 'EMP00001', employeeId: '10001A', firstName: 'Asha', lastName: 'Mollel', joiningDate: new Date('2025-01-01'), status: 'ACTIVE',
    });
    const user = await models.User.create({
      firstName: 'T', lastName: 'Admin', email: 'admin@assets.test', password: 'Passw0rd!Passw0rd', role: 'SUPER_ADMIN', status: 'ACTIVE', isEmailVerified: true,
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

  for (const [field, label] of [['make', 'Make'], ['model', 'Model'], ['serialNumber', 'Serial number']]) {
    test(`${label} is required: missing, empty, spaces only or null is refused`, async () => {
      const before = await models.Asset.countDocuments();
      const { [field]: _omitted, ...without } = VALID;
      for (const body of [without, { ...VALID, [field]: '' }, { ...VALID, [field]: '   ' }, { ...VALID, [field]: null }]) {
        const response = await post('/payroll/assets', body);
        assert.equal(response.status, 422, `${label}=${JSON.stringify(body[field])}`);
        assert.match(messages(response.body), new RegExp(`${label} is required`));
      }
      assert.equal(await models.Asset.countDocuments(), before, 'nothing was saved');
    });
  }

  test('Issue Date is required: missing, empty or null is refused; a bad date is named', async () => {
    const before = await models.Asset.countDocuments();
    const { purchaseDate: _omitted, ...without } = VALID;
    for (const body of [without, { ...VALID, purchaseDate: '' }, { ...VALID, purchaseDate: null }]) {
      const response = await post('/payroll/assets', body);
      assert.equal(response.status, 422, `purchaseDate=${JSON.stringify(body.purchaseDate)}`);
      assert.match(messages(response.body), /Issue Date is required/);
    }
    const bad = await post('/payroll/assets', { ...VALID, purchaseDate: 'not-a-date' });
    assert.equal(bad.status, 422);
    assert.match(messages(bad.body), /Enter a valid Issue Date/);
    assert.equal(await models.Asset.countDocuments(), before, 'nothing was saved');
  });

  test('the Excel import keeps Issue Date optional, as before', async () => {
    const { createAssetSchema } = await import('../validators/payroll/settlement.validator.js');
    assert.equal(createAssetSchema.body.validate({ name: 'Laptop', category: 'LAPTOP' }).error, undefined);
  });

  test('valid values are accepted, trimmed, with the Issue date stored as before', async () => {
    const response = await post('/payroll/assets', {
      ...VALID,
      make: '  Dell ',
      model: ' Latitude 5440 ',
      serialNumber: ' SN-1002 ',
      purchaseDate: '2026-11-30',
    });
    assert.equal(response.status, 201);
    const stored = await models.Asset.findById(response.body.data._id).lean();
    assert.equal(stored.make, 'Dell');
    assert.equal(stored.model, 'Latitude 5440');
    assert.equal(stored.serialNumber, 'SN-1002');
    assert.equal(new Date(stored.purchaseDate).toISOString().slice(0, 10), '2026-11-30');
  });

  test('an added asset can still be issued to an employee', async () => {
    const created = await post('/payroll/assets', { ...VALID, serialNumber: 'SN-1003' });
    assert.equal(created.status, 201);
    const issued = await post(`/payroll/assets/${created.body.data._id}/assign`, { employeeId: String(employee._id) });
    assert.equal(issued.status, 200);
    const stored = await models.Asset.findById(created.body.data._id).lean();
    assert.equal(stored.status, 'ASSIGNED');
    assert.equal(String(stored.currentHolderId), String(employee._id));
  });
});
