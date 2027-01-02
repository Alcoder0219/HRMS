import mongoose from 'mongoose';

import env from '../../config/env.js';
import logger from '../../config/logger.js';
import ApiError from '../../utils/ApiError.js';
import Employee from '../../models/employee/employee.model.js';
import FaceProfile from '../../models/face/faceProfile.model.js';
import {
  AUDIT_ACTIONS,
  FACE_ATTEMPT_KIND,
  FACE_ATTEMPT_OUTCOME,
  FACE_ENROLMENT_MODE,
  FACE_REGISTRATION_STATUS,
  RESOURCES,
} from '../../utils/constants.js';
import { buildPagination } from '../../utils/queryBuilder.js';
import { recordAudit } from '../../helpers/audit.helper.js';
import { sealEmbeddings, openEmbeddings, seal, open } from '../../helpers/faceCrypto.helper.js';
import { bestSimilarity } from '../../helpers/faceGeometry.helper.js';
import { assertEmployeeAccess, employeeUnitFilter, isUnitRestricted, unitAccessOf } from '../../helpers/unitScope.helper.js';
import engine from './faceEngine.service.js';
import { TEMPLATE_MODEL_VERSION } from './faceModels.js';
import verification, { FACE_FAILURE, FaceError } from './faceVerification.service.js';
import { recordAttempt } from './faceAttempt.service.js';
import { WORKING_STATUSES, fullName } from './faceAttendance.service.js';

/**
 * Face registration and its review.
 *
 * SELF: an employee registers their own face on their signed-in phone, and
 * must type their Employee ID -- which has to be the one linked to their
 * login, so nobody can register a face against someone else's record.
 * ASSISTED: HR registers an employee in person (most staff have no login).
 * Either way the registration waits for an approver, who sees a small face
 * photo that is erased as soon as they decide.
 */

export const CONSENT_VERSION = 'face-consent-v1';
const MAX_TEMPLATES = 4;

const STATUS = FACE_REGISTRATION_STATUS;

const historyEntry = (action, status, req, note = null) => ({ action, status, by: req.user.id, at: new Date(), note });

/**
 * Refuses a registration when the face already belongs to another employee --
 * one person enrolled as two employees could mark attendance for both.
 */
const assertFaceNotRegisteredElsewhere = async (tenantId, employeeId, probe) => {
  const others = await FaceProfile.find({
    tenantId,
    employeeId: { $ne: employeeId },
    status: { $in: [STATUS.PENDING_APPROVAL, STATUS.APPROVED, STATUS.SUSPENDED] },
    modelVersion: TEMPLATE_MODEL_VERSION,
  })
    .select('+template')
    .lean();

  const clash = others.find((profile) => profile.template && bestSimilarity(probe, openEmbeddings(profile.template)) >= env.face.matchThreshold);
  if (clash) {
    throw new FaceError(FACE_FAILURE.DUPLICATE_FACE, 'This face is already registered to another employee. Contact HR.', { status: 409 });
  }
};

/** Whether a new registration may replace what the employee has now. */
const assertCanRegister = (existing, { self }) => {
  if (!existing || existing.status === STATUS.REJECTED) return;
  const messages = {
    [STATUS.PENDING_APPROVAL]: self ? 'Your face registration is already awaiting HR approval.' : 'This employee already has a registration awaiting approval.',
    [STATUS.APPROVED]: self ? 'Your face is already registered and approved.' : 'This employee is already registered. Ask them to re-register from the Registered Employees list.',
    [STATUS.SUSPENDED]: self ? 'Face attendance is suspended for you. Contact HR.' : 'This employee’s face attendance is suspended. Reactivate it or request re-registration instead.',
  };
  throw new FaceError(FACE_FAILURE.ALREADY_REGISTERED, messages[existing.status], { status: 409 });
};

const register = async ({ employee, consent, challengeId, frames, mode }, req) => {
  engine.assertAvailable();
  const tenantId = req.user.tenantId ?? null;
  const self = mode === FACE_ENROLMENT_MODE.SELF;
  const attempt = { tenantId, kind: FACE_ATTEMPT_KIND.REGISTRATION, userId: req.user.id, employeeId: employee._id };
  let scores = null;
  // Which step an unexpected failure happened in, for the log. Nothing about
  // the face itself is ever logged.
  let stage = 'eligibility';

  try {
    if (!WORKING_STATUSES.includes(employee.status)) {
      throw new FaceError(FACE_FAILURE.EMPLOYEE_INACTIVE, 'Only active employees can register for face attendance.', { status: 403 });
    }
    if (consent !== true) {
      throw new FaceError(FACE_FAILURE.CONSENT_REQUIRED, 'Consent is required before a face can be registered.');
    }

    const existing = await FaceProfile.findOne({ tenantId, employeeId: employee._id }).lean();
    assertCanRegister(existing, { self });

    stage = 'challenge';
    const challenge = await verification.consumeChallenge({ challengeId, subject: `user:${req.user.id}`, purpose: 'REGISTER' });
    stage = 'capture';
    const capture = await verification.evaluateCapture(challenge, frames);
    scores = { liveness: capture.livenessScore, faces: 1 };

    stage = 'duplicate-check';
    await assertFaceNotRegisteredElsewhere(tenantId, employee._id, capture.probe);

    stage = 'encrypt-template';
    const embeddings = capture.embeddings.slice(0, MAX_TEMPLATES);
    const template = sealEmbeddings(embeddings);
    stage = 'review-photo';
    const reviewPhoto = seal(engine.reviewPhoto(capture.reviewFrame.image, capture.reviewFrame.face));

    stage = 'save';
    const now = new Date();
    const profile = await FaceProfile.findOneAndUpdate(
      { tenantId, employeeId: employee._id },
      {
        $set: {
          status: STATUS.PENDING_APPROVAL,
          reRegistrationRequested: false,
          template,
          reviewPhoto,
          templateCount: embeddings.length,
          modelVersion: TEMPLATE_MODEL_VERSION,
          quality: {
            livenessScore: Math.round(capture.livenessScore * 1000) / 1000,
            detectionScore: Math.round(capture.detectionScore * 1000) / 1000,
            consistency: Math.round(capture.consistency * 1000) / 1000,
          },
          enrolmentMode: mode,
          enrolledBy: req.user.id,
          submittedAt: now,
          consent: { givenAt: now, version: CONSENT_VERSION, ip: req.ip ?? null },
          reviewedBy: null,
          reviewedAt: null,
          reviewNote: null,
          lastPunchAt: null,
        },
        $push: { history: historyEntry(self ? 'SELF_REGISTERED' : 'ASSISTED_REGISTERED', STATUS.PENDING_APPROVAL, req) },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean();

    stage = 'audit';
    await recordAttempt({ ...attempt, outcome: FACE_ATTEMPT_OUTCOME.SUCCESS, scores }, req);
    await recordAudit({
      req,
      entity: 'FaceProfile',
      entityId: profile._id,
      entityLabel: `${employee.employeeCode} ${fullName(employee)}`,
      action: AUDIT_ACTIONS.CREATE,
      metadata: { enrolmentMode: mode, consentVersion: CONSENT_VERSION },
    });

    return { id: String(profile._id), status: profile.status, submittedAt: profile.submittedAt };
  } catch (error) {
    const known = error instanceof FaceError || error?.code === FACE_FAILURE.UNAVAILABLE;
    if (!known && !(error instanceof ApiError && error.statusCode < 500)) {
      logger.error('Face registration failed unexpectedly', {
        stage,
        mode,
        requestId: req.id,
        userId: req.user.id,
        employeeId: String(employee._id),
        error: `${error?.name ?? 'Error'}: ${error?.message ?? 'unknown'}`,
      });
    }
    await recordAttempt(
      {
        ...attempt,
        outcome: FACE_ATTEMPT_OUTCOME.FAILED,
        reason: known ? error.code : FACE_FAILURE.ERROR,
        message: known ? error.message : `Unexpected error (stage: ${stage})`,
        scores: { ...(scores ?? {}), ...(error.scores ?? {}) },
      },
      req,
    );
    throw error;
  }
};

/** The signed-in employee registering their own face. */
export const selfRegister = async ({ employeeCode, consent, challengeId, frames }, req) => {
  if (!req.user.employeeId) {
    throw new FaceError(FACE_FAILURE.NO_LINKED_EMPLOYEE, 'Your login is not linked to an employee record. Ask HR to register your face.', { status: 403 });
  }
  const employee = await Employee.findOne({ _id: req.user.employeeId, tenantId: req.user.tenantId ?? null, deletedAt: null }).lean();
  if (!employee) throw new FaceError(FACE_FAILURE.NO_LINKED_EMPLOYEE, 'Your employee record was not found. Contact HR.', { status: 403 });

  if (String(employeeCode ?? '').trim().toUpperCase() !== employee.employeeCode) {
    throw new FaceError(
      FACE_FAILURE.EMPLOYEE_CODE_MISMATCH,
      'This Employee ID does not match your account. You can only register your own face.',
      { status: 403 },
    );
  }

  return register({ employee, consent, challengeId, frames, mode: FACE_ENROLMENT_MODE.SELF }, req);
};

/** HR registering an employee in person. */
export const assistedRegister = async ({ employeeId, consent, challengeId, frames }, req) => {
  await assertEmployeeAccess(req, employeeId, RESOURCES.ATTENDANCE);
  const employee = await Employee.findOne({ _id: employeeId, tenantId: req.user.tenantId ?? null, deletedAt: null }).lean();
  if (!employee) throw ApiError.notFound('Employee not found');
  return register({ employee, consent, challengeId, frames, mode: FACE_ENROLMENT_MODE.ASSISTED }, req);
};

/* --------------------------------------------------------------- lists -- */

const POPULATE = [
  {
    path: 'employeeId',
    select: 'employeeCode firstName lastName unitId departmentId designationId status',
    populate: [
      { path: 'unitId', select: 'name code' },
      { path: 'departmentId', select: 'name' },
    ],
  },
  { path: 'enrolledBy', select: 'firstName lastName email' },
  { path: 'reviewedBy', select: 'firstName lastName email' },
];

const toObjectId = (value) => new mongoose.Types.ObjectId(String(value));

/** Registrations, newest first, within the caller's units. Never carries a template or photo. */
export const listRegistrations = async (query, req) => {
  const tenantId = req.user.tenantId ?? null;
  const { page, limit, skip } = buildPagination(query);
  const and = [{ tenantId }];

  const statuses = String(query.status ?? '').split(',').filter((status) => Object.values(STATUS).includes(status));
  if (statuses.length) and.push({ status: { $in: statuses } });

  const unitScope = employeeUnitFilter(req);
  if (unitScope.employeeId) and.push(unitScope);

  if (query.unitId || query.search) {
    const employeeFilter = { tenantId, deletedAt: null };
    if (query.unitId) employeeFilter.unitId = toObjectId(query.unitId);
    if (query.search) {
      const pattern = new RegExp(String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      employeeFilter.$or = [{ employeeCode: pattern }, { firstName: pattern }, { lastName: pattern }];
    }
    const ids = await Employee.find(employeeFilter).select('_id').limit(2000).lean();
    and.push({ employeeId: { $in: ids.map((employee) => employee._id) } });
  }

  const filter = { $and: and };
  const [items, total] = await Promise.all([
    FaceProfile.find(filter).sort({ submittedAt: -1 }).skip(skip).limit(limit).populate(POPULATE).select('-history').lean(),
    FaceProfile.countDocuments(filter),
  ]);

  return { items, total, page, limit };
};

/** Counts per status for the section badges, within the caller's units. */
export const registrationCounts = async (req) => {
  const match = { tenantId: req.user.tenantId ?? null };
  if (isUnitRestricted(req)) match.employeeId = { $in: unitAccessOf(req).employeeIds.map(toObjectId) };
  const rows = await FaceProfile.aggregate([{ $match: match }, { $group: { _id: '$status', count: { $sum: 1 } } }]);
  return Object.fromEntries(Object.values(STATUS).map((status) => [status, rows.find((row) => row._id === status)?.count ?? 0]));
};

/* ------------------------------------------------------------- reviews -- */

const loadForReview = async (id, req, select = '') => {
  const profile = await FaceProfile.findOne({ _id: id, tenantId: req.user.tenantId ?? null }).select(select);
  if (!profile) throw ApiError.notFound('Face registration not found');
  await assertEmployeeAccess(req, profile.employeeId, RESOURCES.ATTENDANCE, { notFound: 'Face registration not found' });
  return profile;
};

const requireStatus = (profile, allowed, action) => {
  if (!allowed.includes(profile.status)) {
    throw ApiError.badRequest(`A ${profile.status.replace('_', ' ').toLowerCase()} registration cannot be ${action}`);
  }
};

const audited = async (profile, req, action, note) => {
  await recordAudit({
    req,
    entity: 'FaceProfile',
    entityId: profile._id,
    action: AUDIT_ACTIONS.STATUS_CHANGE,
    metadata: { action, status: profile.status, note: note ?? null },
  });
  return { id: String(profile._id), status: profile.status, reRegistrationRequested: profile.reRegistrationRequested };
};

/** The pending registration's face photo, for the approver only. */
export const reviewPhoto = async (id, req) => {
  const profile = await loadForReview(id, req, '+reviewPhoto');
  if (profile.status !== STATUS.PENDING_APPROVAL || !profile.reviewPhoto) {
    throw ApiError.notFound('No review photo is held for this registration');
  }
  return open(profile.reviewPhoto);
};

export const approve = async (id, { note } = {}, req) => {
  const profile = await loadForReview(id, req);
  requireStatus(profile, [STATUS.PENDING_APPROVAL], 'approved');
  if (req.user.employeeId && String(req.user.employeeId) === String(profile.employeeId)) {
    throw ApiError.forbidden('You cannot approve your own face registration');
  }

  profile.status = STATUS.APPROVED;
  profile.reviewedBy = req.user.id;
  profile.reviewedAt = new Date();
  profile.reviewNote = note ?? null;
  profile.reviewPhoto = null; // the photo's job is done
  profile.history.push(historyEntry('APPROVED', STATUS.APPROVED, req, note));
  await profile.save();
  return audited(profile, req, 'APPROVED', note);
};

/** Rejects a pending registration. The template and photo are erased. */
export const reject = async (id, { note }, req) => {
  const profile = await loadForReview(id, req);
  requireStatus(profile, [STATUS.PENDING_APPROVAL], 'rejected');

  Object.assign(profile, {
    status: STATUS.REJECTED,
    reRegistrationRequested: false,
    template: null,
    reviewPhoto: null,
    templateCount: 0,
    reviewedBy: req.user.id,
    reviewedAt: new Date(),
    reviewNote: note,
  });
  profile.history.push(historyEntry('REJECTED', STATUS.REJECTED, req, note));
  await profile.save();
  return audited(profile, req, 'REJECTED', note);
};

export const suspend = async (id, { note }, req) => {
  const profile = await loadForReview(id, req);
  requireStatus(profile, [STATUS.APPROVED], 'suspended');
  profile.status = STATUS.SUSPENDED;
  profile.reviewNote = note;
  profile.history.push(historyEntry('SUSPENDED', STATUS.SUSPENDED, req, note));
  await profile.save();
  return audited(profile, req, 'SUSPENDED', note);
};

export const reactivate = async (id, { note } = {}, req) => {
  const profile = await loadForReview(id, req);
  requireStatus(profile, [STATUS.SUSPENDED], 'reactivated');
  profile.status = STATUS.APPROVED;
  profile.reviewNote = note ?? null;
  profile.history.push(historyEntry('REACTIVATED', STATUS.APPROVED, req, note));
  await profile.save();
  return audited(profile, req, 'REACTIVATED', note);
};

/** Asks the employee to register again. The current template is erased now. */
export const requestReRegistration = async (id, { note }, req) => {
  const profile = await loadForReview(id, req);
  requireStatus(profile, [STATUS.PENDING_APPROVAL, STATUS.APPROVED, STATUS.SUSPENDED], 'sent back for re-registration');

  Object.assign(profile, {
    status: STATUS.REJECTED,
    reRegistrationRequested: true,
    template: null,
    reviewPhoto: null,
    templateCount: 0,
    reviewedBy: req.user.id,
    reviewedAt: new Date(),
    reviewNote: note,
  });
  profile.history.push(historyEntry('RE_REGISTRATION_REQUESTED', STATUS.REJECTED, req, note));
  await profile.save();
  return audited(profile, req, 'RE_REGISTRATION_REQUESTED', note);
};

/**
 * Deletes an employee's face data outright -- the template, any photo, the
 * registration record. Attendance already recorded is untouched, and the
 * attempt log (which holds no biometric data) stays for audit.
 */
export const removeRegistration = async (id, { note } = {}, req) => {
  const profile = await loadForReview(id, req);
  await FaceProfile.deleteOne({ _id: profile._id });
  await recordAudit({
    req,
    entity: 'FaceProfile',
    entityId: profile._id,
    action: AUDIT_ACTIONS.DELETE,
    metadata: { employeeId: String(profile.employeeId), previousStatus: profile.status, note: note ?? null },
  });
  return { id: String(profile._id), deleted: true };
};

export default {
  CONSENT_VERSION,
  selfRegister,
  assistedRegister,
  listRegistrations,
  registrationCounts,
  reviewPhoto,
  approve,
  reject,
  suspend,
  reactivate,
  requestReRegistration,
  removeRegistration,
};
