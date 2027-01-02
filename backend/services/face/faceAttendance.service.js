import mongoose from 'mongoose';

import env from '../../config/env.js';
import logger from '../../config/logger.js';
import Employee from '../../models/employee/employee.model.js';
import User from '../../models/auth/user.model.js';
import Unit from '../../models/organization/unit.model.js';
import FaceProfile from '../../models/face/faceProfile.model.js';
import {
  ACCOUNT_STATUS,
  AUDIT_ACTIONS,
  EMPLOYEE_STATUS,
  FACE_ATTEMPT_KIND,
  FACE_ATTEMPT_OUTCOME,
  FACE_DEVICE_TYPE,
  FACE_REGISTRATION_STATUS,
} from '../../utils/constants.js';
import { distanceInMetres, isValidCoordinate } from '../../helpers/geo.helper.js';
import { recordAudit } from '../../helpers/audit.helper.js';
import { openEmbeddings } from '../../helpers/faceCrypto.helper.js';
import { bestSimilarity } from '../../helpers/faceGeometry.helper.js';
import {
  ingestFacePunch,
  facePunchDay,
  punchTypeRefusal,
  FACE_PUNCH_OUTCOME,
  PUNCH_TYPE_REFUSAL,
} from '../attendance/attendanceIngest.service.js';
import engine from './faceEngine.service.js';
import { TEMPLATE_MODEL_VERSION } from './faceModels.js';
import verification, { FACE_FAILURE, FaceError } from './faceVerification.service.js';
import { recordAttempt } from './faceAttempt.service.js';

/**
 * Marking attendance by face -- on an employee's own phone (MOBILE) or on a
 * registered unit kiosk (KIOSK).
 *
 * The unit is always decided here: from the phone's GPS position against the
 * units the employee may attend, or from the kiosk's registration. A unit id
 * sent by a browser is never read.
 */

const toId = (value) => (value ? String(value._id ?? value) : null);
const unique = (values) => [...new Set(values.filter(Boolean).map(String))];

/** Employees who may mark attendance: not resigned, terminated or retired. */
export const WORKING_STATUSES = [EMPLOYEE_STATUS.PROBATION, EMPLOYEE_STATUS.ACTIVE, EMPLOYEE_STATUS.NOTICE_PERIOD];

export const fullName = (employee) => [employee?.firstName, employee?.lastName].filter(Boolean).join(' ');

/* ------------------------------------------------------------- units -- */

/** A unit takes face punches only when enabled AND it has a location. */
export const isUnitConfigured = (unit) =>
  Boolean(
    unit?.isActive !== false &&
      unit?.faceAttendanceEnabled &&
      Number.isFinite(unit?.faceLatitude) &&
      Number.isFinite(unit?.faceLongitude),
  );

export const unitRadius = (unit) => (Number.isFinite(unit?.faceRadiusMetres) && unit.faceRadiusMetres > 0 ? unit.faceRadiusMetres : 100);

/**
 * The units an employee may mark face attendance at: their own unit, plus the
 * additional units granted to their (active) login account -- the same unit
 * access permissions that decide what the account can see.
 */
export const eligibleUnitIds = async (employee) => {
  const account = await User.findOne({
    tenantId: employee.tenantId ?? null,
    employeeId: employee._id,
    status: ACCOUNT_STATUS.ACTIVE,
  })
    .select('unitIds')
    .lean();
  return unique([toId(employee.unitId), ...(account?.unitIds ?? []).map(toId)]);
};

/**
 * Checks a browser-reported position before it is trusted.
 *
 * A browser does not reveal whether a mock-location app is running, so this
 * catches what can be caught: no fix, a fix too coarse to place someone within
 * a unit's radius (Wi-Fi/IP positioning), a stale cached fix, a fix from the
 * future, and the implausibly perfect accuracy simulators tend to report.
 */
export const validateLocation = (location, now = Date.now()) => {
  if (!location || !isValidCoordinate(location)) {
    throw new FaceError(
      FACE_FAILURE.LOCATION_REQUIRED,
      'Your location is required. Turn on location (GPS) and allow this site to use it, then try again.',
    );
  }

  const accuracy = Number(location.accuracy);
  if (!Number.isFinite(accuracy) || accuracy < 1) {
    throw new FaceError(
      FACE_FAILURE.LOCATION_SUSPICIOUS,
      'Your location could not be verified. Turn off any location-simulating app and try again.',
    );
  }
  if (accuracy > env.face.maxGpsAccuracyMetres) {
    throw new FaceError(
      FACE_FAILURE.LOCATION_INACCURATE,
      `Your location is not accurate enough (about ${Math.round(accuracy)} m). Turn on GPS / precise location, move to an open area and try again.`,
    );
  }

  const takenAt = Number(location.timestamp);
  if (Number.isFinite(takenAt)) {
    if (now - takenAt > env.face.maxLocationAgeSeconds * 1000) {
      throw new FaceError(FACE_FAILURE.LOCATION_STALE, 'Your location reading is out of date. Please try again.');
    }
    if (takenAt - now > 60_000) {
      throw new FaceError(
        FACE_FAILURE.LOCATION_SUSPICIOUS,
        'Your location could not be verified. Check the date and time on your phone and try again.',
      );
    }
  }

  return { latitude: Number(location.latitude), longitude: Number(location.longitude), accuracy };
};

/**
 * Which unit a phone position puts the employee at. Strict: inside the radius
 * of an authorised, configured unit, or refused with the specific reason.
 */
export const resolveMobileUnit = async (employee, position) => {
  const allowed = await eligibleUnitIds(employee);
  if (!allowed.length) {
    throw new FaceError(FACE_FAILURE.UNIT_NOT_AUTHORISED, 'Your employee record has no unit assigned. Contact HR.', { status: 403 });
  }

  const units = await Unit.find({ tenantId: employee.tenantId ?? null, isActive: true }).lean();
  const measured = units
    .filter(isUnitConfigured)
    .map((unit) => ({
      unit,
      radius: unitRadius(unit),
      distance: Math.round(distanceInMetres(position, { latitude: unit.faceLatitude, longitude: unit.faceLongitude })),
      allowed: allowed.includes(String(unit._id)),
    }))
    .sort((a, b) => a.distance - b.distance);

  const inside = measured.find((entry) => entry.allowed && entry.distance <= entry.radius);
  if (inside) return inside;

  const elsewhere = measured.find((entry) => !entry.allowed && entry.distance <= entry.radius);
  if (elsewhere) {
    throw new FaceError(
      FACE_FAILURE.UNIT_NOT_AUTHORISED,
      `You are at ${elsewhere.unit.name}, which is not one of your authorised units for attendance.`,
      { status: 403, extra: { unit: elsewhere.unit.name } },
    );
  }

  const nearest = measured.find((entry) => entry.allowed);
  if (!nearest) {
    const names = units.filter((unit) => allowed.includes(String(unit._id))).map((unit) => unit.name);
    throw new FaceError(
      FACE_FAILURE.UNIT_NOT_CONFIGURED,
      `Face attendance is not set up for ${names.length ? names.join(', ') : 'your unit'}. Contact HR.`,
    );
  }

  throw new FaceError(
    FACE_FAILURE.OUTSIDE_RADIUS,
    `You are ${nearest.distance} m from ${nearest.unit.name}. Face attendance is allowed only within ${nearest.radius} m of the unit.`,
    { extra: { distanceMetres: nearest.distance, radiusMetres: nearest.radius, unit: nearest.unit.name } },
  );
};

/* ----------------------------------------------------------- profiles -- */

const REGISTRATION_MESSAGES = {
  [FACE_REGISTRATION_STATUS.PENDING_APPROVAL]: [FACE_FAILURE.PENDING_APPROVAL, 'Your face registration is awaiting HR approval.'],
  [FACE_REGISTRATION_STATUS.SUSPENDED]: [FACE_FAILURE.REGISTRATION_SUSPENDED, 'Face attendance is suspended for you. Contact HR.'],
};

/** The employee's approved template, or the reason they cannot use face attendance. */
export const approvedTemplate = (profile, { self = true } = {}) => {
  const who = self ? 'Your face' : 'This face';
  if (!profile) {
    throw new FaceError(
      FACE_FAILURE.NOT_REGISTERED,
      self ? 'Your face is not registered. Register it under Face Recognition first.' : `${who} is not registered.`,
    );
  }
  if (profile.status === FACE_REGISTRATION_STATUS.REJECTED) {
    throw new FaceError(
      FACE_FAILURE.REGISTRATION_REJECTED,
      profile.reRegistrationRequested
        ? 'HR has asked you to register your face again.'
        : 'Your face registration was rejected. Please register again.',
    );
  }
  if (REGISTRATION_MESSAGES[profile.status]) {
    const [reason, message] = REGISTRATION_MESSAGES[profile.status];
    throw new FaceError(reason, message);
  }
  if (!profile.template || profile.modelVersion !== TEMPLATE_MODEL_VERSION) {
    throw new FaceError(FACE_FAILURE.NOT_REGISTERED, 'Your face registration needs to be renewed. Please register again.');
  }
  return openEmbeddings(profile.template);
};

/* ------------------------------------------------------------ punching -- */

/**
 * The duplicate gate, atomic: of two captures racing for the same person only
 * one passes. Returns the previous value so a punch that then fails can put it
 * back.
 */
const claimPunchSlot = async (profileId, now) => {
  const windowMs = env.face.duplicateWindowMinutes * 60_000;
  const previous = await FaceProfile.findOneAndUpdate(
    { _id: profileId, $or: [{ lastPunchAt: null }, { lastPunchAt: { $lte: new Date(now - windowMs) } }] },
    { $set: { lastPunchAt: now } },
    { new: false, projection: { lastPunchAt: 1 } },
  ).lean();

  if (!previous) {
    throw new FaceError(
      FACE_FAILURE.DUPLICATE_PUNCH,
      `Your attendance was already recorded a moment ago. Please wait ${env.face.duplicateWindowMinutes} minutes before trying again.`,
      { status: 409 },
    );
  }
  return previous.lastPunchAt ?? null;
};

const releasePunchSlot = (profileId, now, previous) =>
  FaceProfile.updateOne({ _id: profileId, lastPunchAt: now }, { $set: { lastPunchAt: previous } }).catch(() => undefined);

/** What an employee is told when the Check In / Check Out they chose does not fit the day. */
const PUNCH_TYPE_MESSAGES = {
  [PUNCH_TYPE_REFUSAL.ALREADY_CHECKED_IN]: [FACE_FAILURE.ALREADY_CHECKED_IN, 'You have already checked in.'],
  [PUNCH_TYPE_REFUSAL.ALREADY_CHECKED_OUT]: [FACE_FAILURE.ALREADY_CHECKED_OUT, 'You have already checked out.'],
  [PUNCH_TYPE_REFUSAL.NOT_CHECKED_IN]: [FACE_FAILURE.NOT_CHECKED_IN, 'Please check in first.'],
};

const punchTypeError = (refusal) => {
  const [reason, message] = PUNCH_TYPE_MESSAGES[refusal];
  return new FaceError(reason, message, { status: 409 });
};

/** Writes the verified punch and turns every non-recorded outcome into a clear refusal. */
const writePunch = async ({ employee, profile, now, deviceId, location, face, punchType = null }, req) => {
  const previous = await claimPunchSlot(profile._id, now);

  try {
    const result = await ingestFacePunch(
      { employee, time: now, deviceId, location, face, duplicateWindowMinutes: env.face.duplicateWindowMinutes, punchType },
      req,
    );

    if (result.outcome === FACE_PUNCH_OUTCOME.REFUSED) throw punchTypeError(result.refusal);

    if (result.outcome === FACE_PUNCH_OUTCOME.HELD) {
      throw new FaceError(
        result.locked ? FACE_FAILURE.DAY_LOCKED : FACE_FAILURE.DAY_CORRECTED,
        result.locked
          ? 'Attendance for this day is locked for payroll and cannot be changed.'
          : 'Attendance for this day was corrected by HR, so a face punch cannot be added. Contact HR.',
        { status: 409 },
      );
    }
    if (result.outcome === FACE_PUNCH_OUTCOME.DUPLICATE) {
      throw new FaceError(
        FACE_FAILURE.DUPLICATE_PUNCH,
        `Attendance was already recorded a moment ago. Please wait ${env.face.duplicateWindowMinutes} minutes before trying again.`,
        { status: 409 },
      );
    }
    return result;
  } catch (error) {
    await releasePunchSlot(profile._id, now, previous);
    throw error;
  }
};

const confirmation = ({ employee, unit, result, now, deviceType, matchScore }) => ({
  punchType: result.direction,
  time: now,
  attendanceDate: result.day,
  deviceType,
  employee: { id: toId(employee), code: employee.employeeCode, name: fullName(employee) },
  unit: unit ? { id: toId(unit), name: unit.name } : null,
  day: {
    status: result.record?.status ?? null,
    checkInAt: result.record?.checkInAt ?? null,
    checkOutAt: result.record?.checkOutAt ?? null,
  },
  confidence: Math.round(matchScore * 100) / 100,
});

/**
 * Runs `work` and logs the attempt either way. A FaceError is logged with its
 * reason; anything unexpected is logged as ERROR and answered generically.
 */
const withAttemptLog = async (base, req, work) => {
  // The id is allocated up front so the punch can point at its attempt.
  const context = { _id: new mongoose.Types.ObjectId(), ...base };
  try {
    const { result, log } = await work(context);
    await recordAttempt({ ...context, ...log, outcome: FACE_ATTEMPT_OUTCOME.SUCCESS }, req);
    return result;
  } catch (error) {
    const known = error instanceof FaceError || error?.code === FACE_FAILURE.UNAVAILABLE;
    await recordAttempt(
      {
        ...context,
        outcome: FACE_ATTEMPT_OUTCOME.FAILED,
        reason: known ? error.code : FACE_FAILURE.ERROR,
        message: known ? error.message : 'Unexpected error',
        scores: { ...(context.scores ?? {}), ...(error.scores ?? {}) },
      },
      req,
    );
    if (!known && !(error?.statusCode < 500)) logger.error('Face attendance failed', { error: error.message, stack: error.stack });
    throw error;
  }
};

const loadEmployee = (tenantId, employeeId) =>
  Employee.findOne({ _id: employeeId, tenantId: tenantId ?? null, deletedAt: null })
    .populate([{ path: 'departmentId', select: '_id' }])
    .lean();

/**
 * Mobile: the signed-in employee, their own approved face, at a unit their
 * GPS position places them in. `punchType` is the action they chose -- 'IN'
 * (Check In) or 'OUT' (Check Out) -- and only that action is recorded.
 */
export const markMobile = async ({ challengeId, frames, location, punchType }, req) => {
  engine.assertAvailable();
  const tenantId = req.user.tenantId ?? null;

  return withAttemptLog(
    {
      tenantId,
      kind: FACE_ATTEMPT_KIND.MOBILE,
      deviceType: FACE_DEVICE_TYPE.MOBILE,
      userId: req.user.id,
      employeeId: req.user.employeeId ?? null,
      punchType: punchType ?? null,
      location: location
        ? { latitude: location.latitude ?? null, longitude: location.longitude ?? null, accuracy: location.accuracy ?? null }
        : null,
    },
    req,
    async (context) => {
      if (!req.user.employeeId) {
        throw new FaceError(FACE_FAILURE.NO_LINKED_EMPLOYEE, 'Your login is not linked to an employee record. Contact HR.', { status: 403 });
      }
      const employee = await loadEmployee(tenantId, req.user.employeeId);
      if (!employee) throw new FaceError(FACE_FAILURE.NO_LINKED_EMPLOYEE, 'Your employee record was not found. Contact HR.', { status: 403 });
      if (!WORKING_STATUSES.includes(employee.status)) {
        throw new FaceError(FACE_FAILURE.EMPLOYEE_INACTIVE, 'Your employee record is not active, so attendance cannot be marked.', { status: 403 });
      }

      const profile = await FaceProfile.findOne({ tenantId, employeeId: employee._id }).select('+template').lean();
      const templates = approvedTemplate(profile);

      // The chosen action against today's attendance, before any face work.
      // Checked again, atomically, when the punch is written.
      const { existing } = await facePunchDay(employee);
      const early = punchTypeRefusal(existing?.punches ?? [], punchType);
      if (early) throw punchTypeError(early);

      // Location before the expensive face work: no point matching a face 5 km away.
      const position = validateLocation(location);
      const place = await resolveMobileUnit(employee, position);
      Object.assign(context, { unitId: place.unit._id, distanceMetres: place.distance, radiusMetres: place.radius });

      const challenge = await verification.consumeChallenge({ challengeId, subject: `user:${req.user.id}`, purpose: 'ATTEND' });
      const capture = await verification.evaluateCapture(challenge, frames);
      const matchScore = bestSimilarity(capture.probe, templates);
      context.scores = { liveness: capture.livenessScore, match: matchScore, faces: 1 };

      if (matchScore < env.face.matchThreshold) {
        throw new FaceError(
          FACE_FAILURE.FACE_MISMATCH,
          'Face not recognised as yours. Face the camera in good light, remove anything covering your face, and try again.',
        );
      }

      const now = new Date();
      const result = await writePunch(
        {
          employee,
          profile,
          now,
          deviceId: 'FACE-MOBILE',
          punchType,
          location: {
            ...position,
            withinGeofence: true,
            distanceMetres: place.distance,
            siteName: place.unit.name,
          },
          face: {
            deviceType: FACE_DEVICE_TYPE.MOBILE,
            unitId: place.unit._id,
            kioskId: null,
            attemptId: context._id,
            matchScore: Math.round(matchScore * 1000) / 1000,
            livenessScore: Math.round(capture.livenessScore * 1000) / 1000,
          },
        },
        req,
      );

      await recordAudit({
        req,
        entity: 'Attendance',
        entityId: result.record?._id ?? employee._id,
        action: AUDIT_ACTIONS.CREATE,
        metadata: { source: 'FACE', deviceType: 'MOBILE', punchType: result.direction, unit: place.unit.name },
      });

      return {
        result: confirmation({ employee, unit: place.unit, result, now, deviceType: FACE_DEVICE_TYPE.MOBILE, matchScore }),
        log: {
          punchType: result.direction,
          punchTime: now,
          attendanceDate: result.day,
          attendanceId: result.record?._id ?? null,
        },
      };
    },
  );
};

/**
 * Kiosk: whoever stands in front of it, identified among the approved faces,
 * then checked against the kiosk's unit.
 */
export const markKiosk = async ({ challengeId, frames, punchType, location }, kiosk, req) => {
  engine.assertAvailable();
  const tenantId = kiosk.tenantId ?? null;

  return withAttemptLog(
    {
      tenantId,
      kind: FACE_ATTEMPT_KIND.KIOSK,
      deviceType: FACE_DEVICE_TYPE.KIOSK,
      kioskId: kiosk._id,
      unitId: kiosk.unitId,
      punchType: punchType ?? null,
      location: location
        ? { latitude: location.latitude ?? null, longitude: location.longitude ?? null, accuracy: location.accuracy ?? null }
        : null,
    },
    req,
    async (context) => {
      const unit = await Unit.findOne({ _id: kiosk.unitId, tenantId }).lean();
      if (!isUnitConfigured(unit)) {
        throw new FaceError(
          FACE_FAILURE.UNIT_NOT_CONFIGURED,
          `Face attendance is not set up for ${unit?.name ?? 'this kiosk\'s unit'}. Contact HR.`,
        );
      }

      // The device must be at its unit: same location checks and radius as a
      // phone punch, against the unit HR registered the device to.
      const position = validateLocation(location);
      const radius = unitRadius(unit);
      const distance = Math.round(distanceInMetres(position, { latitude: unit.faceLatitude, longitude: unit.faceLongitude }));
      Object.assign(context, { distanceMetres: distance, radiusMetres: radius });
      if (distance > radius) {
        throw new FaceError(
          FACE_FAILURE.OUTSIDE_RADIUS,
          `This device is ${distance} m from ${unit.name}. Face attendance here is allowed only within ${radius} m of the unit.`,
          { extra: { distanceMetres: distance, radiusMetres: radius, unit: unit.name } },
        );
      }

      const challenge = await verification.consumeChallenge({ challengeId, subject: `kiosk:${kiosk._id}`, purpose: 'ATTEND' });
      const capture = await verification.evaluateCapture(challenge, frames);
      context.scores = { liveness: capture.livenessScore, faces: 1 };

      // 1:N -- every approved face in the company, so a recognised person from
      // another unit is told so rather than "not recognised".
      const profiles = await FaceProfile.find({
        tenantId,
        status: FACE_REGISTRATION_STATUS.APPROVED,
        modelVersion: TEMPLATE_MODEL_VERSION,
      })
        .select('+template employeeId lastPunchAt')
        .lean();

      const ranked = profiles
        .filter((profile) => profile.template)
        .map((profile) => ({ profile, score: bestSimilarity(capture.probe, openEmbeddings(profile.template)) }))
        .sort((a, b) => b.score - a.score);

      const [best, second] = ranked;
      context.scores.match = best?.score ?? null;

      if (!best || best.score < env.face.matchThreshold) {
        throw new FaceError(
          FACE_FAILURE.NOT_RECOGNISED,
          'Face not recognised. Face the camera in good light and try again. If you have not registered your face, contact HR.',
        );
      }
      if (second && best.score - second.score < env.face.kioskMatchMargin) {
        throw new FaceError(FACE_FAILURE.LOW_CONFIDENCE, 'Your face could not be identified with enough confidence. Please try again.');
      }

      const employee = await loadEmployee(tenantId, best.profile.employeeId);
      context.employeeId = employee?._id ?? best.profile.employeeId;
      if (!employee || !WORKING_STATUSES.includes(employee.status)) {
        throw new FaceError(FACE_FAILURE.EMPLOYEE_INACTIVE, 'This employee record is not active, so attendance cannot be marked.', { status: 403 });
      }

      const allowed = await eligibleUnitIds(employee);
      if (!allowed.includes(String(unit._id))) {
        throw new FaceError(
          FACE_FAILURE.UNIT_NOT_AUTHORISED,
          `${fullName(employee)}, you are not authorised to mark attendance at ${unit.name}.`,
          { status: 403 },
        );
      }

      // The chosen action against this employee's attendance today; checked
      // again, atomically, when the punch is written.
      const { existing } = await facePunchDay(employee);
      const early = punchTypeRefusal(existing?.punches ?? [], punchType);
      if (early) throw punchTypeError(early);

      const now = new Date();
      const kioskReq = {
        ip: req.ip,
        id: req.id,
        get: (name) => req.get(name),
        user: { id: null, tenantId, role: null, email: null },
      };

      const result = await writePunch(
        {
          employee,
          profile: best.profile,
          now,
          deviceId: kiosk.deviceCode,
          punchType,
          location: { ...position, withinGeofence: true, distanceMetres: distance, siteName: unit.name },
          face: {
            deviceType: FACE_DEVICE_TYPE.KIOSK,
            unitId: unit._id,
            kioskId: kiosk._id,
            attemptId: context._id,
            matchScore: Math.round(best.score * 1000) / 1000,
            livenessScore: Math.round(capture.livenessScore * 1000) / 1000,
          },
        },
        kioskReq,
      );

      await recordAudit({
        req: kioskReq,
        entity: 'Attendance',
        entityId: result.record?._id ?? employee._id,
        action: AUDIT_ACTIONS.CREATE,
        metadata: { source: 'FACE', deviceType: 'KIOSK', kiosk: kiosk.deviceCode, punchType: result.direction, unit: unit.name },
      });

      return {
        result: confirmation({ employee, unit, result, now, deviceType: FACE_DEVICE_TYPE.KIOSK, matchScore: best.score }),
        log: {
          punchType: result.direction,
          punchTime: now,
          attendanceDate: result.day,
          attendanceId: result.record?._id ?? null,
        },
      };
    },
  );
};

/* -------------------------------------------------------------- status -- */

/** What the signed-in user's Face Attendance screen needs to know. */
export const myStatus = async (req) => {
  const state = engine.availability();
  const tenantId = req.user.tenantId ?? null;

  const employee = req.user.employeeId ? await loadEmployee(tenantId, req.user.employeeId) : null;
  const profile = employee ? await FaceProfile.findOne({ tenantId, employeeId: employee._id }).lean() : null;

  let units = [];
  let today = null;
  if (employee) {
    // Today's attendance, as Check In / Check Out read it (first punch in, last out).
    const { day, existing } = await facePunchDay(employee);
    const count = existing?.punches?.length ?? 0;
    today = {
      attendanceDate: day,
      checkedIn: count > 0,
      checkedOut: count > 1,
      checkInAt: existing?.checkInAt ?? null,
      checkOutAt: existing?.checkOutAt ?? null,
    };
    const ids = await eligibleUnitIds(employee);
    const found = await Unit.find({ _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) }, tenantId }).lean();
    units = found.map((unit) => ({
      id: toId(unit),
      name: unit.name,
      configured: isUnitConfigured(unit),
      radiusMetres: isUnitConfigured(unit) ? unitRadius(unit) : null,
    }));
  }

  return {
    available: state.available,
    unavailableReason: state.reason,
    employee: employee
      ? { id: toId(employee), code: employee.employeeCode, name: fullName(employee), active: WORKING_STATUSES.includes(employee.status) }
      : null,
    registration: profile
      ? {
          status: profile.status,
          reRegistrationRequested: profile.reRegistrationRequested,
          submittedAt: profile.submittedAt,
          reviewedAt: profile.reviewedAt,
          reviewNote: profile.status === FACE_REGISTRATION_STATUS.REJECTED ? profile.reviewNote : null,
        }
      : null,
    units,
    today,
    settings: {
      duplicateWindowMinutes: env.face.duplicateWindowMinutes,
      maxGpsAccuracyMetres: env.face.maxGpsAccuracyMetres,
    },
  };
};

export default {
  WORKING_STATUSES,
  isUnitConfigured,
  unitRadius,
  eligibleUnitIds,
  validateLocation,
  resolveMobileUnit,
  approvedTemplate,
  markMobile,
  markKiosk,
  myStatus,
  fullName,
};
