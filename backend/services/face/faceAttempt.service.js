import mongoose from 'mongoose';

import env from '../../config/env.js';
import logger from '../../config/logger.js';
import FaceAttempt from '../../models/face/faceAttempt.model.js';
import Employee from '../../models/employee/employee.model.js';
import { FACE_ATTEMPT_KIND, FACE_ATTEMPT_OUTCOME } from '../../utils/constants.js';
import { buildPagination } from '../../utils/queryBuilder.js';
import { scopedFilter } from '../attendance/attendance.service.js';
import { isUnitRestricted, unitAccessOf } from '../../helpers/unitScope.helper.js';

/**
 * The face attempt log: every try, successful or failed, with its outcome,
 * place and scores -- and never an image or template.
 */

const round = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null);

/**
 * Writes one attempt. Never throws: a logging failure must not turn a recorded
 * punch into an error, nor hide the real reason an attempt failed.
 */
export const recordAttempt = async (entry, req) => {
  try {
    const failed = entry.outcome === FACE_ATTEMPT_OUTCOME.FAILED;
    return await FaceAttempt.create({
      ...entry,
      scores: {
        match: round(entry.scores?.match),
        liveness: round(entry.scores?.liveness),
        faces: entry.scores?.faces ?? null,
        turn: round(entry.scores?.turn),
      },
      ip: req?.ip ?? null,
      userAgent: req?.get?.('User-Agent')?.slice(0, 300) ?? null,
      expiresAt: failed ? new Date(Date.now() + env.face.failedLogRetentionDays * 86_400_000) : null,
    });
  } catch (error) {
    logger.error('Failed to record face attempt', { error: error.message, reason: entry.reason });
    return null;
  }
};

const POPULATE = [
  { path: 'employeeId', select: 'employeeCode firstName lastName' },
  { path: 'unitId', select: 'name code' },
  { path: 'kioskId', select: 'name deviceCode' },
];

const toObjectId = (value) => new mongoose.Types.ObjectId(String(value));

/**
 * Filters shared by the history and failure lists. The caller's attendance
 * scope and unit reach always apply; a client filter only narrows them.
 */
const buildFilter = async (query, req, outcome) => {
  const and = [{ tenantId: req.user.tenantId ?? null, outcome }];

  // Attendance scope (SELF sees their own; TEAM/DEPARTMENT resolved to ids).
  const scope = await scopedFilter(req);
  if (scope.employeeId !== undefined) and.push({ employeeId: scope.employeeId });

  // Unit reach: an attempt in one of the caller's units, or by someone in them.
  if (isUnitRestricted(req)) {
    const access = unitAccessOf(req);
    and.push({
      $or: [
        { unitId: { $in: access.unitIds.map(toObjectId) } },
        { employeeId: { $in: access.employeeIds.map(toObjectId) } },
      ],
    });
  }

  if (query.unitId) and.push({ unitId: toObjectId(query.unitId) });
  if (query.employeeId) and.push({ employeeId: toObjectId(query.employeeId) });
  if (query.deviceType) and.push({ deviceType: query.deviceType });
  if (query.punchType) and.push({ punchType: query.punchType });
  if (query.kind) and.push({ kind: query.kind });
  // History is attendance; a successful registration is not a punch.
  else if (outcome === FACE_ATTEMPT_OUTCOME.SUCCESS) {
    and.push({ kind: { $in: [FACE_ATTEMPT_KIND.MOBILE, FACE_ATTEMPT_KIND.KIOSK] } });
  }
  if (query.reason) and.push({ reason: query.reason });

  if (query.from || query.to) {
    const range = {};
    if (query.from) range.$gte = new Date(`${query.from}T00:00:00`);
    if (query.to) range.$lte = new Date(`${query.to}T23:59:59.999`);
    and.push({ createdAt: range });
  }

  if (query.search) {
    const pattern = new RegExp(String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const matches = await Employee.find({
      tenantId: req.user.tenantId ?? null,
      $or: [{ employeeCode: pattern }, { firstName: pattern }, { lastName: pattern }],
    })
      .select('_id')
      .limit(500)
      .lean();
    and.push({ employeeId: { $in: matches.map((employee) => employee._id) } });
  }

  return { $and: and };
};

const list = async (query, req, outcome) => {
  const { page, limit, skip } = buildPagination(query);
  const filter = await buildFilter(query, req, outcome);
  const [items, total] = await Promise.all([
    FaceAttempt.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate(POPULATE).lean(),
    FaceAttempt.countDocuments(filter),
  ]);
  return { items, total, page, limit };
};

/** Face Attendance History: the punches face recognition recorded. */
export const listHistory = (query, req) => list(query, req, FACE_ATTEMPT_OUTCOME.SUCCESS);

/** Failed Verification Logs. */
export const listFailures = (query, req) => list(query, req, FACE_ATTEMPT_OUTCOME.FAILED);

export default { recordAttempt, listHistory, listFailures };
