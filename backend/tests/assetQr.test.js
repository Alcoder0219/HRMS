import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

/**
 * QR asset tracking, end to end over HTTP: tokens given on issue, the public
 * verification page (no login), issue / return / reissue, revoking a sticker,
 * and the sticker PDFs.
 *
 * Runs against a THROWAWAY local database and refuses anything else.
 */

const TEST_URI = process.env.MONGODB_TEST_URI_ASSET_QR ?? 'mongodb://127.0.0.1:27017/hrms_asset_qr_test';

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
  CLIENT_URL: 'https://hrms.example.test/',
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
const tokens = {};
const people = {};

const call = async (who, path, { method = 'GET', body } = {}) => {
  const headers = { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) };
  const response = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const type = response.headers.get('content-type') ?? '';
  const payload = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body: payload };
};

/** The public page, as a phone that has never signed in would ask for it. */
const scan = (token) => call(null, `/public/assets/verify/${token}`);

const addAsset = async (name, extra = {}) => {
  const response = await call('admin', '/payroll/assets', {
    method: 'POST',
    body: { name, category: 'LAPTOP', make: 'Dell', model: 'Latitude', serialNumber: `SN-${name}-${Math.random()}`, purchaseDate: '2026-12-01', purchaseCost: 2500000, ...extra },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
};
const issue = (asset, employee) =>
  call('admin', `/payroll/assets/${asset._id}/assign`, { method: 'POST', body: { employeeId: String(employee._id) } });
const giveBack = (asset, body = {}) => call('admin', `/payroll/assets/${asset._id}/return`, { method: 'POST', body });
const tokenOf = async (asset) => (await models.Asset.findById(asset._id).select('+qrToken').lean()).qrToken;

/** Every key anywhere in a JSON value. */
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

describe('asset QR tracking', { skip: !reachable && 'MongoDB is not reachable on localhost' }, () => {
  before(async () => {
    await mongoose.connection.dropDatabase();
    const { ensureSystemRoles } = await import('../services/admin/role.service.js');
    const { loadRoleCache } = await import('../services/auth/roleCache.service.js');
    await ensureSystemRoles();
    await loadRoleCache();
    await models.Asset.syncIndexes();

    for (const [key, role] of [['admin', 'SUPER_ADMIN'], ['employee', 'EMPLOYEE']]) {
      const user = await models.User.create({
        firstName: 'Test', lastName: key, email: `${key}@asset-qr.test`, password: 'Passw0rd!Passw0rd', role, status: 'ACTIVE', isEmailVerified: true,
      });
      tokens[key] = signAccessToken({ userId: user._id, tenantId: null, role });
    }

    const unit = await models.Unit.create({ name: 'Camel Oil', code: 'COIL' });
    const department = await models.Department.create({ name: 'Information Technology', code: 'IT' });
    people.asha = await models.Employee.create({
      employeeCode: 'EMP001', employeeId: 'AMS-100', firstName: 'Asha', lastName: 'Mrema', joiningDate: new Date('2025-01-01'),
      unitId: unit._id, departmentId: department._id,
      personalEmail: 'asha.private@example.com', workEmail: 'asha@amsons.test', mobile: '+255700111222', dateOfBirth: new Date('1990-05-05'),
      currentAddress: { line1: 'Plot 9 Secret Street' },
    });
    people.ben = await models.Employee.create({ employeeCode: 'EMP002', firstName: 'Ben', lastName: 'Okello', joiningDate: new Date('2025-01-01') });

    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(async () => {
    server?.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const assets = {};

  test('1-2. issuing gives each asset its own random token; two assets of one person differ', async () => {
    assets.laptop = await addAsset('Laptop');
    assets.phone = await addAsset('Mobile phone', { category: 'MOBILE', make: 'Samsung', model: 'A55' });
    assets.card = await addAsset('Access card', { category: 'ACCESS_CARD', make: 'HID', model: 'iCLASS' });

    assert.equal(await tokenOf(assets.laptop), undefined, 'no token before it is needed');

    for (const item of [assets.laptop, assets.phone, assets.card]) assert.equal((await issue(item, people.asha)).status, 200);

    const given = await Promise.all([assets.laptop, assets.phone, assets.card].map(tokenOf));
    given.forEach((token) => assert.match(token, /^[A-Za-z0-9_-]{24}$/));
    assert.equal(new Set(given).size, 3, 'each asset has its own');
    given.forEach((token) => {
      assert.ok(!token.includes(String(assets.laptop._id)) && !token.includes('AST'), 'nothing derived from the record');
    });

    // The token is not handed out by the ordinary list and detail responses.
    const list = await call('admin', '/payroll/assets?limit=50');
    assert.ok(!JSON.stringify(list.body).includes(given[0]));
    const detail = await call('admin', `/payroll/assets/${assets.laptop._id}`);
    assert.ok(!JSON.stringify(detail.body).includes(given[0]));
  });

  test('3-7. the public page works without a login and shows the asset, its holder and their assets', async () => {
    const token = await tokenOf(assets.phone);
    const response = await scan(token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('x-robots-tag'), /noindex/);

    const { asset, holder, holderAssets } = response.body.data;
    assert.deepEqual(asset, {
      name: 'Mobile phone', assetCode: assets.phone.assetCode, category: 'Mobile', make: 'Samsung', model: 'A55',
      serialNumber: assets.phone.serialNumber, condition: 'NEW', status: 'ASSIGNED',
    });
    assert.deepEqual(holder, {
      name: 'Asha Mrema', employeeId: 'AMS-100', employeeCode: 'EMP001', unit: 'Camel Oil', department: 'Information Technology', assetCount: 3,
    });
    assert.deepEqual(holderAssets.map((item) => item.name).sort(), ['Access card', 'Laptop', 'Mobile phone']);
    assert.deepEqual(holderAssets.filter((item) => item.scanned).map((item) => item.assetCode), [assets.phone.assetCode], 'the scanned one is marked');
  });

  test('15. nothing private or internal is exposed', async () => {
    const response = await scan(await tokenOf(assets.laptop));
    const text = JSON.stringify(response.body);

    const keys = keysOf(response.body.data);
    for (const forbidden of ['_id', 'id', 'tenantId', 'currentHolderId', 'purchaseCost', 'recoveryValue', 'notes', 'assignments', 'qrToken', 'personalEmail', 'workEmail', 'mobile', 'dateOfBirth', 'currentAddress', 'salary']) {
      assert.ok(!keys.has(forbidden), `no "${forbidden}"`);
    }
    for (const secret of ['asha.private@example.com', 'asha@amsons.test', '+255700111222', 'Secret Street', '2500000', String(people.asha._id), String(assets.laptop._id)]) {
      assert.ok(!text.includes(secret), `does not contain ${secret}`);
    }
  });

  test('8-9. a return shows stock with no holder; a reissue keeps the token and shows the new holder', async () => {
    const token = await tokenOf(assets.laptop);

    assert.equal((await giveBack(assets.laptop)).status, 200);
    const returned = (await scan(token)).body.data;
    assert.equal(returned.asset.status, 'AVAILABLE');
    assert.equal(returned.holder, null, 'the previous holder is not shown');
    assert.deepEqual(returned.holderAssets, []);

    // Asha's count drops with it.
    assert.equal((await scan(await tokenOf(assets.phone))).body.data.holder.assetCount, 2);

    assert.equal((await issue(assets.laptop, people.ben)).status, 200);
    assert.equal(await tokenOf(assets.laptop), token, 'same sticker, same token');
    const reissued = (await scan(token)).body.data;
    assert.equal(reissued.holder.name, 'Ben Okello');
    assert.equal(reissued.holder.employeeId, null, 'Ben has no HR id; his code is still there');
    assert.equal(reissued.holder.employeeCode, 'EMP002');
    assert.equal(reissued.holder.unit, null);
    assert.equal(reissued.holder.assetCount, 1);
    assert.deepEqual(reissued.holderAssets.map((item) => item.assetCode), [assets.laptop.assetCode]);
  });

  test('a damaged return, a lost asset and a removed asset show no holder', async () => {
    const token = await tokenOf(assets.card);
    assert.equal((await giveBack(assets.card, { condition: 'DAMAGED' })).status, 200);
    const damaged = (await scan(token)).body.data;
    assert.equal(damaged.asset.status, 'DAMAGED');
    assert.equal(damaged.holder, null);


    const lost = await addAsset('Tablet');
    await issue(lost, people.asha);
    const lostToken = await tokenOf(lost);
    assert.equal((await call('admin', `/payroll/assets/${lost._id}/lost`, { method: 'POST', body: {} })).status, 200);
    const shown = (await scan(lostToken)).body.data;
    assert.equal(shown.asset.status, 'LOST');
    assert.equal(shown.holder, null);

    await models.Asset.updateOne({ _id: lost._id }, { $set: { isActive: false } });
    const removed = await scan(lostToken);
    assert.equal(removed.status, 404, 'taken off the register: nothing shown');
    assert.ok(!JSON.stringify(removed.body).includes('Asha'));
  });

  test('13. invalid tokens get one plain not-found', async () => {
    const answers = await Promise.all(
      ['not-a-token', 'A'.repeat(23), 'A'.repeat(25), 'abc$%^&*()abc$%^&*()abcd', 'ZZZZZZZZZZZZZZZZZZZZZZZZ', String(assets.laptop._id), assets.laptop.assetCode].map((token) =>
        scan(encodeURIComponent(token)),
      ),
    );
    for (const answer of answers) {
      assert.equal(answer.status, 404);
      assert.equal(answer.body.message, 'This QR code is not valid or is no longer in use');
    }
  });

  test('14. regenerating revokes the old sticker at once', async () => {
    const before_ = await call('admin', `/payroll/assets/${assets.phone._id}/qr`);
    assert.equal(before_.status, 200);
    const old = before_.body.data.qrToken;
    assert.equal(before_.body.data.verifyUrl, `https://hrms.example.test/asset/verify/${old}`, 'CLIENT_URL, trailing slash dropped');

    const renewed = await call('admin', `/payroll/assets/${assets.phone._id}/qr/regenerate`, { method: 'POST' });
    assert.equal(renewed.status, 200);
    const fresh = renewed.body.data.qrToken;
    assert.notEqual(fresh, old);

    assert.equal((await scan(old)).status, 404, 'the old sticker is dead');
    assert.equal((await scan(fresh)).body.data.asset.name, 'Mobile phone');

    const audit = await models.AuditLog.findOne({ entityId: assets.phone._id, 'metadata.qrRegenerated': true }).lean();
    assert.ok(audit, 'recorded');
    assert.ok(!JSON.stringify(audit).includes(fresh) && !JSON.stringify(audit).includes(old), 'the token itself is not logged');
  });

  test('reading an asset\'s QR never creates one', async () => {
    const stock = await addAsset('Spare monitor');
    const info = await call('admin', `/payroll/assets/${stock._id}/qr`);
    assert.deepEqual(info.body.data, { qrToken: null, verifyUrl: null, qrGeneratedAt: null });
    assert.equal(await tokenOf(stock), undefined);
    assets.stock = stock;
  });

  test('10. an individual sticker is a one-page PDF; printing gives stock its token once', async () => {
    const first = await call('admin', `/payroll/assets/${assets.stock._id}/qr/sticker`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('content-type'), 'application/pdf');
    assert.match(first.headers.get('content-disposition'), new RegExp(`inline; filename="qr-sticker-${assets.stock.assetCode}.pdf"`));
    assert.equal(first.body.subarray(0, 5).toString(), '%PDF-');
    assert.equal((first.body.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length, 1);

    const token = await tokenOf(assets.stock);
    assert.match(token, /^[A-Za-z0-9_-]{24}$/);
    await call('admin', `/payroll/assets/${assets.stock._id}/qr/sticker`);
    assert.equal(await tokenOf(assets.stock), token, 'a reprint reuses it');
    assert.equal((await scan(token)).body.data.holder, null, 'stock shows no holder');
  });

  test('11. bulk stickers: ticked assets or all matching, paginated 21 to an A4 sheet', async () => {
    const extra = [];
    for (let index = 0; index < 20; index += 1) extra.push(await addAsset(`Bulk chair ${index}`, { category: 'FURNITURE', make: 'Ikea', model: 'Markus' }));

    const ticked = await call('admin', '/payroll/assets/qr/stickers', { method: 'POST', body: { assetIds: extra.slice(0, 3).map((item) => item._id) } });
    assert.equal(ticked.status, 200);
    assert.equal(ticked.headers.get('content-type'), 'application/pdf');
    assert.equal((ticked.body.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length, 1);

    const all = await call('admin', '/payroll/assets/qr/stickers', { method: 'POST', body: { filters: { category: 'FURNITURE' } } });
    assert.equal(all.status, 200);
    assert.equal((all.body.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length, 1, '20 stickers fit one sheet');

    const everything = await call('admin', '/payroll/assets/qr/stickers', { method: 'POST', body: { filters: {} } });
    assert.equal((everything.body.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length, 2, 'the rest go on to a second sheet');

    // Every printed asset has its own token -- no two the same.
    const printed = await models.Asset.find({ isActive: true }).select('+qrToken').lean();
    assert.ok(printed.every((item) => item.qrToken));
    assert.equal(new Set(printed.map((item) => item.qrToken)).size, printed.length);

    const missing = await call('admin', '/payroll/assets/qr/stickers', { method: 'POST', body: { assetIds: [extra[0]._id, '0123456789abcdef01234567'] } });
    assert.equal(missing.status, 404, 'an asset that is not there is reported, not skipped');

    assert.equal((await call('admin', '/payroll/assets/qr/stickers', { method: 'POST', body: { filters: { category: 'VEHICLE' } } })).status, 400);
    assert.equal((await call('admin', '/payroll/assets/qr/stickers', { method: 'POST', body: {} })).status, 422);
    assert.equal((await call('admin', '/payroll/assets/qr/stickers', { method: 'POST', body: { assetIds: [] } })).status, 422);
  });

  test('the database refuses two assets with one token', async () => {
    const [one, two] = await models.Asset.find({ isActive: true }).select('+qrToken').limit(2).lean();
    await assert.rejects(models.Asset.updateOne({ _id: two._id }, { $set: { qrToken: one.qrToken } }), (error) => error.code === 11000);
  });

  test('QR management needs a session and the right to change assets', async () => {
    const id = assets.phone._id;
    assert.equal((await call(null, `/payroll/assets/${id}/qr`)).status, 401);
    assert.equal((await call(null, `/payroll/assets/${id}/qr/sticker`)).status, 401);
    assert.equal((await call('employee', `/payroll/assets/${id}/qr/sticker`)).status, 403);
    assert.equal((await call('employee', `/payroll/assets/${id}/qr/regenerate`, { method: 'POST' })).status, 403);
    assert.equal((await call('employee', '/payroll/assets/qr/stickers', { method: 'POST', body: { filters: {} } })).status, 403);
  });

  test('16. the register itself is unchanged: list, detail, issue and return still work as before', async () => {
    const list = await call('admin', '/payroll/assets?limit=100&sortBy=assetCode');
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, await models.Asset.countDocuments({ isActive: true }));
    assert.ok(list.body.data.every((item) => !('qrToken' in item)));

    const filtered = await call('admin', '/payroll/assets?status=ASSIGNED');
    assert.ok(filtered.body.data.every((item) => item.status === 'ASSIGNED'));

    const detail = await call('admin', `/payroll/assets/${assets.laptop._id}`);
    assert.equal(detail.body.data.currentHolderId.employeeCode, 'EMP002');
    assert.equal(detail.body.data.purchaseCost, 2500000);
  });
});
