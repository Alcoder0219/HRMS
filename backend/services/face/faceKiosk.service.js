import crypto from 'node:crypto';

import mongoose from 'mongoose';

import env from '../../config/env.js';
import ApiError from '../../utils/ApiError.js';
import FaceKiosk from '../../models/face/faceKiosk.model.js';
import FaceAttempt from '../../models/face/faceAttempt.model.js';
import Unit from '../../models/organization/unit.model.js';
import { AUDIT_ACTIONS, FACE_KIOSK_STATUS } from '../../utils/constants.js';
import { buildPagination } from '../../utils/queryBuilder.js';
import { recordAudit } from '../../helpers/audit.helper.js';
import { unitAllowed, unitDenied, unitFieldFilter } from '../../helpers/unitScope.helper.js';
import { FACE_FAILURE, FaceError } from './faceVerification.service.js';
import { isUnitConfigured } from './faceAttendance.service.js';

/**
 * Face attendance kiosks: registration, activation and the device credential.
 *
 * An administrator registers a kiosk against a unit and gets a one-time
 * activation code (valid 24 hours, shown once). Entered on the kiosk device,
 * it is exchanged for a long random device secret the kiosk keeps; from then
 * on the kiosk sends `X-Face-Kiosk: <kioskId>.<secret>` with every request.
 * Only hashes are stored. Issuing a new code, or revoking, cuts off whatever
 * device held the old secret.
 *
 * The same kiosk serves as a shared unit tablet: the credential identifies
 * and authorises the device only -- never an employee. It expires
 * FACE_KIOSK_SESSION_DAYS after activation, and the device can sign itself
 * out; either way HR issues a new activation code to bring it back.
 */

const STATUS = FACE_KIOSK_STATUS;
const ACTIVATION_TTL_MS = 24 * 60 * 60 * 1000;
// No 0/O, 1/I/L: the code is read off a screen and typed on a tablet.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

const sessionLifetimeMs = () => Math.max(1, env.face.kioskSessionDays) * 86_400_000;

/**
 * When the kiosk's credential stops working, or null if it holds none. A
 * credential issued before expiry was recorded runs from its activation.
 */
const sessionExpiresAt = (kiosk) => {
  if (kiosk.status === STATUS.PENDING_ACTIVATION || kiosk.status === STATUS.REVOKED) return null;
  if (kiosk.tokenExpiresAt) return new Date(kiosk.tokenExpiresAt);
  return kiosk.activatedAt ? new Date(new Date(kiosk.activatedAt).getTime() + sessionLifetimeMs()) : null;
};

const randomCode = (length) =>
  Array.from({ length }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');

const sameHash = (a, b) => {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
};

const POPULATE = [{ path: 'unitId', select: 'name code faceAttendanceEnabled faceLatitude faceLongitude faceRadiusMetres isActive' }];

const present = (kiosk) => {
  const plain = kiosk.toObject ? kiosk.toObject() : kiosk;
  delete plain.activationCodeHash;
  delete plain.tokenHash;
  const expiresAt = sessionExpiresAt(plain);
  return {
    ...plain,
    unitConfigured: plain.unitId && typeof plain.unitId === 'object' ? isUnitConfigured(plain.unitId) : null,
    sessionExpiresAt: expiresAt,
    sessionExpired: Boolean(expiresAt && expiresAt <= new Date()),
  };
};

const load = async (id, req) => {
  const kiosk = await FaceKiosk.findOne({ _id: id, tenantId: req.user.tenantId ?? null });
  if (!kiosk || !unitAllowed(req, kiosk.unitId)) throw ApiError.notFound('Kiosk not found');
  return kiosk;
};

const assertUnit = async (unitId, req) => {
  const unit = await Unit.findOne({ _id: unitId, tenantId: req.user.tenantId ?? null, isActive: true }).lean();
  if (!unit) throw ApiError.badRequest('Choose an active unit for the kiosk');
  if (!unitAllowed(req, unit._id)) throw unitDenied(req, { unitId: String(unit._id) });
  return unit;
};

const audit = (kiosk, req, action, metadata = {}) =>
  recordAudit({
    req,
    entity: 'FaceKiosk',
    entityId: kiosk._id,
    entityLabel: `${kiosk.deviceCode} ${kiosk.name}`,
    action,
    metadata: { ...metadata, status: kiosk.status },
  });

/** Sets a fresh activation code on the kiosk and returns it in clear, once. */
const issueCode = (kiosk) => {
  const code = randomCode(8);
  kiosk.activationCodeHash = sha256(`${kiosk._id}|${code}`);
  kiosk.activationExpiresAt = new Date(Date.now() + ACTIVATION_TTL_MS);
  kiosk.tokenHash = null;
  kiosk.tokenExpiresAt = null;
  kiosk.status = STATUS.PENDING_ACTIVATION;
  return code;
};

/* --------------------------------------------------------------- admin -- */

export const listKiosks = async (query, req) => {
  const { page, limit, skip } = buildPagination(query);
  const filter = { tenantId: req.user.tenantId ?? null, ...unitFieldFilter(req, 'unitId') };
  if (query.status) filter.status = query.status;
  if (query.unitId) {
    if (!unitAllowed(req, query.unitId)) return { items: [], total: 0, page, limit };
    filter.unitId = new mongoose.Types.ObjectId(String(query.unitId));
  }

  const [items, total] = await Promise.all([
    FaceKiosk.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate(POPULATE).lean(),
    FaceKiosk.countDocuments(filter),
  ]);
  return { items: items.map(present), total, page, limit };
};

export const createKiosk = async ({ name, unitId, deviceCode }, req) => {
  await assertUnit(unitId, req);
  const tenantId = req.user.tenantId ?? null;

  let code = deviceCode ? String(deviceCode).trim().toUpperCase() : null;
  if (code && (await FaceKiosk.exists({ tenantId, deviceCode: code }))) {
    throw ApiError.conflict('A kiosk with this device code already exists');
  }
  while (!code) {
    const candidate = `KIOSK-${randomCode(5)}`;
    if (!(await FaceKiosk.exists({ tenantId, deviceCode: candidate }))) code = candidate;
  }

  const kiosk = new FaceKiosk({ tenantId, name, unitId, deviceCode: code, createdBy: req.user.id });
  const activationCode = issueCode(kiosk);
  await kiosk.save();
  await audit(kiosk, req, AUDIT_ACTIONS.CREATE, { unitId: String(unitId) });

  await kiosk.populate(POPULATE);
  return { kiosk: present(kiosk), activationCode, activationExpiresAt: kiosk.activationExpiresAt };
};

export const updateKiosk = async (id, { name, unitId }, req) => {
  const kiosk = await load(id, req);
  if (kiosk.status === STATUS.REVOKED) throw ApiError.badRequest('A revoked kiosk cannot be changed');
  const changes = {};
  if (name && name !== kiosk.name) changes.name = [kiosk.name, name];
  if (unitId && String(unitId) !== String(kiosk.unitId)) {
    await assertUnit(unitId, req);
    changes.unitId = [String(kiosk.unitId), String(unitId)];
    kiosk.unitId = unitId;
  }
  if (name) kiosk.name = name;
  kiosk.updatedBy = req.user.id;
  await kiosk.save();
  await audit(kiosk, req, AUDIT_ACTIONS.UPDATE, { changes });
  await kiosk.populate(POPULATE);
  return present(kiosk);
};

/** A new one-time activation code. Any device holding the old secret is cut off. */
export const newActivationCode = async (id, req) => {
  const kiosk = await load(id, req);
  if (kiosk.status === STATUS.REVOKED) throw ApiError.badRequest('A revoked kiosk cannot be activated again. Register a new kiosk.');
  const activationCode = issueCode(kiosk);
  kiosk.updatedBy = req.user.id;
  await kiosk.save();
  await audit(kiosk, req, AUDIT_ACTIONS.STATUS_CHANGE, { action: 'ACTIVATION_CODE_ISSUED' });
  await kiosk.populate(POPULATE);
  return { kiosk: present(kiosk), activationCode, activationExpiresAt: kiosk.activationExpiresAt };
};

const transition = async (id, req, { from, to, action, set = {} }) => {
  const kiosk = await load(id, req);
  if (!from.includes(kiosk.status)) {
    throw ApiError.badRequest(`A kiosk that is ${kiosk.status.replace('_', ' ').toLowerCase()} cannot be ${action.toLowerCase()}`);
  }
  Object.assign(kiosk, { status: to, updatedBy: req.user.id }, set);
  await kiosk.save();
  await audit(kiosk, req, AUDIT_ACTIONS.STATUS_CHANGE, { action });
  await kiosk.populate(POPULATE);
  return present(kiosk);
};

export const deactivateKiosk = (id, req) =>
  transition(id, req, { from: [STATUS.ACTIVE], to: STATUS.INACTIVE, action: 'DEACTIVATED', set: { deactivatedAt: new Date() } });

export const reactivateKiosk = (id, req) =>
  transition(id, req, { from: [STATUS.INACTIVE], to: STATUS.ACTIVE, action: 'REACTIVATED', set: { deactivatedAt: null } });

/** Permanent: the credential and any activation code are destroyed. */
export const revokeKiosk = (id, req) =>
  transition(id, req, {
    from: [STATUS.PENDING_ACTIVATION, STATUS.ACTIVE, STATUS.INACTIVE],
    to: STATUS.REVOKED,
    action: 'REVOKED',
    set: { revokedAt: new Date(), tokenHash: null, tokenExpiresAt: null, activationCodeHash: null, activationExpiresAt: null },
  });

/** The kiosk's recent attempts and today's totals. */
export const kioskActivity = async (id, query, req) => {
  const kiosk = await load(id, req);
  const since = new Date();
  since.setHours(0, 0, 0, 0);

  const [recent, today] = await Promise.all([
    FaceAttempt.find({ kioskId: kiosk._id })
      .sort({ createdAt: -1 })
      .limit(Math.min(Number(query.limit) || 50, 200))
      .populate([{ path: 'employeeId', select: 'employeeCode firstName lastName' }])
      .lean(),
    FaceAttempt.aggregate([
      { $match: { kioskId: kiosk._id, createdAt: { $gte: since } } },
      { $group: { _id: '$outcome', count: { $sum: 1 } } },
    ]),
  ]);

  await kiosk.populate(POPULATE);
  return {
    kiosk: present(kiosk),
    today: Object.fromEntries(today.map((row) => [row._id, row.count])),
    recent,
  };
};

/* --------------------------------------------------------------- device -- */

/** Exchanges a device code and one-time activation code for the kiosk's secret. */
export const activateDevice = async ({ deviceCode, activationCode }, req) => {
  const kiosk = await FaceKiosk.findOne({
    deviceCode: String(deviceCode).trim().toUpperCase(),
    status: STATUS.PENDING_ACTIVATION,
  }).select('+activationCodeHash');

  const valid =
    kiosk &&
    kiosk.activationExpiresAt > new Date() &&
    sameHash(kiosk.activationCodeHash, sha256(`${kiosk._id}|${String(activationCode).trim().toUpperCase()}`));

  if (!valid) {
    throw new FaceError(FACE_FAILURE.KIOSK_UNAUTHORISED, 'The device code or activation code is wrong or has expired. Ask HR for a new code.', {
      status: 401,
    });
  }

  const secret = crypto.randomBytes(32).toString('base64url');
  Object.assign(kiosk, {
    tokenHash: sha256(secret),
    tokenExpiresAt: new Date(Date.now() + sessionLifetimeMs()),
    activationCodeHash: null,
    activationExpiresAt: null,
    status: STATUS.ACTIVE,
    activatedAt: new Date(),
    lastSeenAt: new Date(),
    lastIp: req.ip ?? null,
    lastUserAgent: req.get?.('User-Agent')?.slice(0, 300) ?? null,
  });
  await kiosk.save();
  await recordAudit({
    req: { ip: req.ip, id: req.id, get: (name) => req.get(name), user: { id: null, tenantId: kiosk.tenantId } },
    entity: 'FaceKiosk',
    entityId: kiosk._id,
    entityLabel: `${kiosk.deviceCode} ${kiosk.name}`,
    action: AUDIT_ACTIONS.STATUS_CHANGE,
    metadata: { action: 'ACTIVATED', status: kiosk.status },
  });

  return { token: `${kiosk._id}.${secret}`, kiosk: await kioskSession(kiosk) };
};

/**
 * Resolves the calling kiosk from its `X-Face-Kiosk` header, or throws. An
 * inactive kiosk is recognised but refused; anything else is simply unknown.
 */
export const authenticateDevice = async (header, req) => {
  const [id, secret] = String(header ?? '').split('.');
  if (!id || !secret || !mongoose.Types.ObjectId.isValid(id)) {
    throw new FaceError(FACE_FAILURE.KIOSK_UNAUTHORISED, 'This kiosk is not registered. Ask HR to activate it.', { status: 401 });
  }

  const kiosk = await FaceKiosk.findById(id).select('+tokenHash');
  if (!kiosk || !sameHash(kiosk.tokenHash, sha256(secret))) {
    throw new FaceError(FACE_FAILURE.KIOSK_UNAUTHORISED, 'This kiosk is not registered. Ask HR to activate it.', { status: 401 });
  }
  if (kiosk.status !== STATUS.ACTIVE) {
    throw new FaceError(FACE_FAILURE.KIOSK_INACTIVE, 'This kiosk has been deactivated. Contact HR.', { status: 403 });
  }
  const expiresAt = sessionExpiresAt(kiosk);
  if (!expiresAt || expiresAt <= new Date()) {
    throw new FaceError(FACE_FAILURE.KIOSK_SESSION_EXPIRED, 'This device\'s session has expired. Ask HR for a new activation code.', {
      status: 401,
    });
  }

  // Seen-at is a heartbeat, not an audit: written at most once a minute.
  if (!kiosk.lastSeenAt || Date.now() - kiosk.lastSeenAt > 60_000) {
    await FaceKiosk.updateOne(
      { _id: kiosk._id },
      { $set: { lastSeenAt: new Date(), lastIp: req.ip ?? null, lastUserAgent: req.get?.('User-Agent')?.slice(0, 300) ?? null } },
    );
  }
  return kiosk;
};

/**
 * The device signs itself out: its credential is destroyed at once and it
 * waits, like a new kiosk, for HR to issue an activation code. The device code
 * must be typed to confirm, so a passer-by cannot take a shared tablet offline
 * with one tap.
 */
export const signOutDevice = async (kiosk, { deviceCode }, req) => {
  if (String(deviceCode ?? '').trim().toUpperCase() !== kiosk.deviceCode) {
    throw ApiError.badRequest('That is not this device\'s code. The device code is shown in Kiosk Management.');
  }
  await FaceKiosk.updateOne(
    { _id: kiosk._id },
    { $set: { tokenHash: null, tokenExpiresAt: null, activationCodeHash: null, activationExpiresAt: null, status: STATUS.PENDING_ACTIVATION } },
  );
  await recordAudit({
    req: { ip: req.ip, id: req.id, get: (name) => req.get(name), user: { id: null, tenantId: kiosk.tenantId } },
    entity: 'FaceKiosk',
    entityId: kiosk._id,
    entityLabel: `${kiosk.deviceCode} ${kiosk.name}`,
    action: AUDIT_ACTIONS.STATUS_CHANGE,
    metadata: { action: 'SIGNED_OUT', status: STATUS.PENDING_ACTIVATION },
  });
  return { signedOut: true };
};

/** What the kiosk screen shows about itself. */
export const kioskSession = async (kiosk) => {
  const unit = await Unit.findById(kiosk.unitId).lean();
  return {
    id: String(kiosk._id),
    name: kiosk.name,
    deviceCode: kiosk.deviceCode,
    unit: unit ? { id: String(unit._id), name: unit.name, configured: isUnitConfigured(unit) } : null,
    sessionExpiresAt: sessionExpiresAt(kiosk),
  };
};

export default {
  listKiosks,
  createKiosk,
  updateKiosk,
  newActivationCode,
  deactivateKiosk,
  reactivateKiosk,
  revokeKiosk,
  kioskActivity,
  activateDevice,
  authenticateDevice,
  signOutDevice,
  kioskSession,
};
