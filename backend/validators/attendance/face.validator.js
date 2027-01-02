import Joi from 'joi';

import {
  FACE_ATTEMPT_KIND,
  FACE_DEVICE_TYPE,
  FACE_KIOSK_STATUS,
  FACE_REGISTRATION_STATUS,
} from '../../utils/constants.js';

/**
 * Validation for face recognition attendance.
 *
 * Frames arrive as base64 JPEGs. The caps here (frame count, per-frame size)
 * keep a capture well inside the API's 1 MB body limit and bound the work one
 * request can ask of the face engine; the engine re-checks what it decodes.
 */

const objectId = Joi.string().hex().length(24).messages({
  'string.hex': 'Must be a valid identifier',
  'string.length': 'Must be a valid identifier',
});

const MAX_FRAME_BASE64 = 180_000; // ~135 KB of JPEG

const frames = Joi.array()
  .items(
    Joi.object({
      step: Joi.number().integer().min(0).max(9).required(),
      image: Joi.string().base64().max(MAX_FRAME_BASE64).required(),
    }),
  )
  .min(4)
  .max(14)
  .required()
  .messages({ 'array.min': 'The camera capture was incomplete', 'array.max': 'Too many camera frames were sent' });

const capture = {
  challengeId: objectId.required(),
  frames,
};

const note = Joi.string().trim().max(500).allow('', null);
const requiredNote = Joi.string().trim().min(3).max(500).required().messages({
  'any.required': 'Give a reason',
  'string.empty': 'Give a reason',
  'string.min': 'Give a reason',
});

const idParams = Joi.object({ id: objectId.required() });

const page = {
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
};

const date = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).messages({ 'string.pattern.base': 'Use YYYY-MM-DD' });

export const challengeSchema = {
  body: Joi.object({ purpose: Joi.string().valid('REGISTER', 'ATTEND').required() }),
};

export const kioskChallengeSchema = {
  body: Joi.object({}),
};

export const selfRegisterSchema = {
  body: Joi.object({
    employeeCode: Joi.string().trim().max(20).required().messages({ 'any.required': 'Enter your Employee ID', 'string.empty': 'Enter your Employee ID' }),
    consent: Joi.boolean().valid(true).required().messages({ 'any.only': 'Consent is required', 'any.required': 'Consent is required' }),
    ...capture,
  }),
};

export const assistedRegisterSchema = {
  body: Joi.object({
    employeeId: objectId.required(),
    consent: Joi.boolean().valid(true).required().messages({ 'any.only': 'Consent is required', 'any.required': 'Consent is required' }),
    ...capture,
  }),
};

// The action the employee chose: Check In or Check Out.
const punchType = Joi.string()
  .valid('IN', 'OUT')
  .required()
  .messages({ 'any.required': 'Choose Check In or Check Out.', 'any.only': 'Choose Check In or Check Out.' });

const punchLocation = Joi.object({
  latitude: Joi.number().min(-90).max(90).required(),
  longitude: Joi.number().min(-180).max(180).required(),
  accuracy: Joi.number().min(0).max(100_000).required(),
  timestamp: Joi.number().integer().min(0).required(),
});

export const mobilePunchSchema = {
  body: Joi.object({
    ...capture,
    punchType,
    location: punchLocation
      .required()
      .messages({ 'any.required': 'Your location is required. Turn on location and allow this site to use it.' }),
  }),
};

/** A kiosk / shared tablet punch: the chosen action and the device's own GPS position. */
export const kioskPunchSchema = {
  body: Joi.object({
    ...capture,
    punchType,
    location: punchLocation
      .required()
      .messages({ 'any.required': 'This device\'s location is required. Turn on location and allow this site to use it.' }),
  }),
};

export const kioskSignOutSchema = {
  body: Joi.object({ deviceCode: Joi.string().trim().max(40).required().messages({ 'any.required': 'Enter the device code to sign out.' }) }),
};

export const listRegistrationsSchema = {
  query: Joi.object({
    ...page,
    status: Joi.string()
      .pattern(new RegExp(`^(${Object.values(FACE_REGISTRATION_STATUS).join('|')})(,(${Object.values(FACE_REGISTRATION_STATUS).join('|')}))*$`))
      .allow(''),
    unitId: objectId.allow(''),
    search: Joi.string().trim().max(80).allow(''),
  }),
};

export const reviewSchema = { params: idParams, body: Joi.object({ note }) };
export const reasonedReviewSchema = { params: idParams, body: Joi.object({ note: requiredNote }) };
export const idSchema = { params: idParams };

export const listKiosksSchema = {
  query: Joi.object({
    ...page,
    status: Joi.string().valid(...Object.values(FACE_KIOSK_STATUS)).allow(''),
    unitId: objectId.allow(''),
  }),
};

export const createKioskSchema = {
  body: Joi.object({
    name: Joi.string().trim().min(2).max(120).required(),
    unitId: objectId.required(),
    deviceCode: Joi.string().trim().uppercase().pattern(/^[A-Z0-9-]{3,40}$/).allow('', null).messages({
      'string.pattern.base': 'Use 3-40 letters, digits or dashes',
    }),
  }),
};

export const updateKioskSchema = {
  params: idParams,
  body: Joi.object({
    name: Joi.string().trim().min(2).max(120),
    unitId: objectId,
  }).min(1),
};

export const kioskActivitySchema = {
  params: idParams,
  query: Joi.object({ limit: Joi.number().integer().min(1).max(200).default(50) }),
};

export const activateKioskSchema = {
  body: Joi.object({
    deviceCode: Joi.string().trim().max(40).required(),
    activationCode: Joi.string().trim().max(20).required(),
  }),
};

export const listAttemptsSchema = {
  query: Joi.object({
    ...page,
    unitId: objectId.allow(''),
    employeeId: objectId.allow(''),
    from: date.allow(''),
    to: date.allow(''),
    punchType: Joi.string().valid('IN', 'OUT').allow(''),
    deviceType: Joi.string().valid(...Object.values(FACE_DEVICE_TYPE)).allow(''),
    kind: Joi.string().valid(...Object.values(FACE_ATTEMPT_KIND)).allow(''),
    reason: Joi.string().trim().max(40).allow(''),
    search: Joi.string().trim().max(80).allow(''),
  }),
};

export default {
  challengeSchema,
  kioskChallengeSchema,
  selfRegisterSchema,
  assistedRegisterSchema,
  mobilePunchSchema,
  kioskPunchSchema,
  kioskSignOutSchema,
  listRegistrationsSchema,
  reviewSchema,
  reasonedReviewSchema,
  idSchema,
  listKiosksSchema,
  createKioskSchema,
  updateKioskSchema,
  kioskActivitySchema,
  activateKioskSchema,
  listAttemptsSchema,
};
