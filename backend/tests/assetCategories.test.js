import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Asset categories added from the Add asset form, end to end over HTTP: the
 * built-in list, adding, duplicate refusal, saving an asset in a new category,
 * and the existing behaviour left as it was.
 *
 * Runs against a THROWAWAY local database and refuses anything else.
 */

const TEST_URI = process.env.MONGODB_TEST_URI_ASSET_CATEGORIES ?? 'mongodb://127.0.0.1:27017/hrms_asset_categories_test';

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
const { createAssetSchema } = await import('../validators/payroll/settlement.validator.js');

let server;
let base;
const tokens = {};

const call = async (who, path, { method = 'GET', body } = {}) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${tokens[who]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

const categories = async () => (await call('admin', '/payroll/assets/categories')).body.data;
const addCategory = (name, who = 'admin') => call(who, '/payroll/assets/categories', { method: 'POST', body: { name } });
const BUILT_IN = ['Laptop', 'Desktop', 'Mobile', 'Sim', 'Access Card', 'Vehicle', 'Furniture', 'Tool', 'Other'];
const asset = (extra) => ({ name: 'Office printer', make: 'HP', model: 'M404', serialNumber: `SN-${Math.random()}`, purchaseDate: '2026-12-01', ...extra });
const rename = (code, name, who = 'admin') => call(who, `/payroll/assets/categories/${code}`, { method: 'PATCH', body: { name } });

describe('asset categories', { skip: !reachable && 'MongoDB is not reachable on localhost' }, () => {
  before(async () => {
    await mongoose.connection.dropDatabase();
    const { ensureSystemRoles } = await import('../services/admin/role.service.js');
    const { loadRoleCache } = await import('../services/auth/roleCache.service.js');
    await ensureSystemRoles();
    await loadRoleCache();
    await models.AssetCategory.syncIndexes();

    for (const [key, role] of [['admin', 'SUPER_ADMIN'], ['employee', 'EMPLOYEE']]) {
      const user = await models.User.create({
        firstName: 'Test', lastName: key, email: `${key}@asset-categories.test`, password: 'Passw0rd!Passw0rd', role, status: 'ACTIVE', isEmailVerified: true,
      });
      tokens[key] = signAccessToken({ userId: user._id, tenantId: null, role });
    }

    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(async () => {
    server?.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  test('1. the existing categories are listed, in their usual order', async () => {
    const list = await categories();
    assert.deepEqual(list.map((category) => category.name), BUILT_IN);
    assert.ok(list.every((category) => category.builtIn));
    assert.equal(list.find((category) => category.name === 'Access Card').code, 'ACCESS_CARD');
  });

  test('3. a new category is saved, trimmed, and listed before Other', async () => {
    const response = await addCategory('  Printer  ');
    assert.equal(response.status, 201);
    assert.deepEqual(response.body.data, { code: 'PRINTER', name: 'Printer', builtIn: false });

    const multi = await addCategory('Multi   Function  Printer');
    assert.equal(multi.body.data.name, 'Multi Function Printer', 'inner spaces collapsed');
    assert.equal(multi.body.data.code, 'MULTI_FUNCTION_PRINTER');

    const names = (await categories()).map((category) => category.name);
    assert.deepEqual(names, [...BUILT_IN.slice(0, -1), 'Multi Function Printer', 'Printer', 'Other']);
  });

  test('4. duplicates are refused whatever their case, spacing or punctuation -- built-in or added', async () => {
    for (const name of ['printer', ' PRINTER ', 'Printer!', 'PrInTeR']) {
      const response = await addCategory(name);
      assert.equal(response.status, 409, name);
      assert.match(response.body.message, /"Printer" already exists/, name);
    }
    for (const name of ['laptop', 'access card', 'Access-Card', 'ACCESS   CARD']) {
      assert.equal((await addCategory(name)).status, 409, name);
    }
    assert.equal(await models.AssetCategory.countDocuments({ code: 'PRINTER' }), 1);
  });

  test('4b. two people adding the same name at once create it once', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => addCategory('Router')));
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409, 409, 409, 409, 409]);
    assert.equal(await models.AssetCategory.countDocuments({ code: 'ROUTER' }), 1);
  });

  test('empty and unusable names are refused', async () => {
    assert.equal((await addCategory('')).status, 422);
    assert.equal((await addCategory('    ')).status, 422);
    assert.equal((await call('admin', '/payroll/assets/categories', { method: 'POST', body: {} })).status, 422);
    assert.equal((await addCategory('---')).status, 400, 'no letter or digit');
    assert.equal((await addCategory('x'.repeat(41))).status, 422, 'too long');
  });

  test('6. new categories are kept in the database, not in the session', async () => {
    assert.equal(await models.AssetCategory.countDocuments(), 3);
    // A fresh token for the same account sees them too.
    const user = await models.User.findOne({ email: 'admin@asset-categories.test' });
    tokens.again = signAccessToken({ userId: user._id, tenantId: null, role: 'SUPER_ADMIN' });
    assert.ok((await call('again', '/payroll/assets/categories')).body.data.some((category) => category.code === 'PRINTER'));
    const audit = await mongoose.connection.db.collection('auditlogs').findOne({ entity: 'AssetCategory', entityLabel: 'Printer' });
    assert.ok(audit, 'the addition is in the audit trail');
  });

  test('7. an asset can be saved, issued, listed and filtered in a new category', async () => {
    const created = await call('admin', '/payroll/assets', { method: 'POST', body: asset({ category: 'PRINTER' }) });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.category, 'PRINTER');

    const read = await call('admin', `/payroll/assets/${created.body.data._id}`);
    assert.equal(read.body.data.category, 'PRINTER');

    const filtered = await call('admin', '/payroll/assets?category=PRINTER');
    assert.deepEqual(filtered.body.data.map((row) => row.assetCode), [created.body.data.assetCode]);

    const employee = await models.Employee.create({ employeeCode: 'EMPPR1', firstName: 'Pat', joiningDate: new Date('2025-01-01'), status: 'ACTIVE' });
    const issued = await call('admin', `/payroll/assets/${created.body.data._id}/assign`, { method: 'POST', body: { employeeId: String(employee._id) } });
    assert.equal(issued.status, 200);
    assert.equal(issued.body.data.status, 'ASSIGNED');
  });

  test('a category that does not exist is refused when saving an asset', async () => {
    const response = await call('admin', '/payroll/assets', { method: 'POST', body: asset({ category: 'SPACESHIP' }) });
    assert.equal(response.status, 400);
    assert.match(response.body.message, /Choose a category from the list/);
    assert.equal((await call('admin', '/payroll/assets', { method: 'POST', body: asset({ category: 'not a code' }) })).status, 422);
  });

  test('8. existing categories and assets keep working exactly as before', async () => {
    const laptop = await call('admin', '/payroll/assets', { method: 'POST', body: asset({ name: 'Laptop', category: 'LAPTOP' }) });
    assert.equal(laptop.status, 201);
    assert.equal(laptop.body.data.category, 'LAPTOP');
    const unset = await call('admin', '/payroll/assets', { method: 'POST', body: asset({ name: 'Chair' }) });
    assert.equal(unset.body.data.category, 'OTHER', 'the default is unchanged');
    assert.equal((await call('admin', '/payroll/assets?category=LAPTOP')).body.data.length, 1);
    // The Excel import keeps to the built-in list.
    assert.ok(createAssetSchema.body.validate({ name: 'Printer', category: 'PRINTER' }).error);
    assert.equal(createAssetSchema.body.validate({ name: 'Laptop', category: 'LAPTOP' }).error, undefined);
  });

  test('renaming an added category updates its record in place; its assets stay in it', async () => {
    const printer = await call('admin', '/payroll/assets', { method: 'POST', body: asset({ name: 'Rename me', category: 'PRINTER' }) });
    const before = await models.AssetCategory.findOne({ code: 'PRINTER' }).lean();

    const response = await rename('PRINTER', '  Printing   Device ');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data, { code: 'PRINTER', name: 'Printing Device', builtIn: false });

    const after = await models.AssetCategory.findOne({ code: 'PRINTER' }).lean();
    assert.equal(String(after._id), String(before._id), 'the same record, not a new one');
    assert.equal(after.name, 'Printing Device');
    assert.equal(await models.AssetCategory.countDocuments({ code: 'PRINTER' }), 1);

    const names = (await categories()).map((category) => category.name);
    assert.ok(names.includes('Printing Device') && !names.includes('Printer'), 'the new name replaces the old');
    assert.equal((await call('admin', `/payroll/assets/${printer.body.data._id}`)).body.data.category, 'PRINTER', 'the asset keeps its category');
    assert.equal((await call('admin', '/payroll/assets?category=PRINTER')).body.data.length, 2, 'filtering still finds every asset in it');
    const audit = await mongoose.connection.db.collection('auditlogs').findOne({ entity: 'AssetCategory', action: 'UPDATE' });
    assert.deepEqual(audit.changes.map((change) => [change.from, change.to]), [['Printer', 'Printing Device']]);
  });

  test('a built-in category can be renamed; its code and its assets are unchanged', async () => {
    const response = await rename('SIM', 'SIM');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data, { code: 'SIM', name: 'SIM', builtIn: true });
    const list = await categories();
    assert.equal(list.find((category) => category.code === 'SIM').name, 'SIM');
    assert.equal(list.filter((category) => category.code === 'SIM').length, 1);
    assert.equal(list.at(-1).code, 'OTHER', 'Other is still last');

    assert.equal((await rename('SIM', 'SIM Card')).body.data.name, 'SIM Card');
    assert.equal(await models.AssetCategory.countDocuments({ code: 'SIM' }), 1, 'renamed again in place');
    const sim = await call('admin', '/payroll/assets', { method: 'POST', body: asset({ name: 'Line 1', category: 'SIM' }) });
    assert.equal(sim.status, 201, 'assets are still saved in it');
  });

  test('a rename cannot duplicate another category, whatever the case or spacing', async () => {
    for (const name of ['laptop', 'ROUTER', ' sim   card ', 'multi-function printer']) {
      const response = await rename('PRINTER', name);
      assert.equal(response.status, 409, name);
    }
    // A renamed category keeps the code it was made with: no new one may take it.
    assert.equal((await addCategory('Printer')).status, 409);
    assert.match((await rename('ROUTER', 'printer')).body.message, /taken by the category "Printing Device"/);
    // Changing only the case of its own name is allowed.
    assert.equal((await rename('ROUTER', 'ROUTER')).body.data.name, 'ROUTER');
    assert.equal((await categories()).find((category) => category.code === 'PRINTER').name, 'Printing Device', 'nothing else changed');
  });

  test('a rename needs a usable name, an existing category and permission to change assets', async () => {
    assert.equal((await rename('PRINTER', '   ')).status, 422);
    assert.equal((await rename('PRINTER', '---')).status, 400);
    assert.equal((await rename('PRINTER', 'x'.repeat(41))).status, 422);
    assert.equal((await rename('NO_SUCH', 'Anything')).status, 404);
    assert.equal((await rename('not a code', 'Anything')).status, 422);
    assert.equal((await rename('PRINTER', 'Sneaky', 'employee')).status, 403);
    assert.equal((await categories()).find((category) => category.code === 'PRINTER').name, 'Printing Device');
  });

  test('adding a category needs the same permission as adding an asset', async () => {
    assert.equal((await addCategory('Projector', 'employee')).status, 403);
    assert.equal(await models.AssetCategory.countDocuments({ code: 'PROJECTOR' }), 0);
  });
});
