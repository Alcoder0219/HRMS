import mongoose from 'mongoose';

import {
  FACE_ATTEMPT_KIND,
  FACE_ATTEMPT_OUTCOME,
  FACE_DEVICE_TYPE,
} from '../../utils/constants.js';

const { Schema, model } = mongoose;

/**
 * Every face attendance attempt, successful or not -- the Face Attendance
 * History and the Failed Verification Logs both read from here.
 *
 * Carries outcomes, scores, places and references. It never carries an image,
 * a frame or a template, so it can be shown to an administrator without
 * exposing biometric data.
 *
 * Failed attempts expire (`expiresAt`, FACE_FAILED_LOG_RETENTION_DAYS); a
 * successful one backs a punch on the attendance record and is kept with it.
 */
const faceAttemptSchema = new Schema(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null, index: true },
    kind: { type: String, enum: Object.values(FACE_ATTEMPT_KIND), required: true },
    deviceType: { type: String, enum: [...Object.values(FACE_DEVICE_TYPE), null], default: null },
    outcome: { type: String, enum: Object.values(FACE_ATTEMPT_OUTCOME), required: true, index: true },
    reason: { type: String, default: null },
    message: { type: String, trim: true, maxlength: 300, default: null },

    employeeId: { type: Schema.Types.ObjectId, ref: 'Employee', default: null, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    kioskId: { type: Schema.Types.ObjectId, ref: 'FaceKiosk', default: null, index: true },
    unitId: { type: Schema.Types.ObjectId, ref: 'Unit', default: null, index: true },

    punchType: { type: String, enum: ['IN', 'OUT', null], default: null },
    punchTime: { type: Date, default: null },
    attendanceDate: { type: Date, default: null },
    attendanceId: { type: Schema.Types.ObjectId, ref: 'Attendance', default: null },

    location: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      accuracy: { type: Number, default: null },
    },
    distanceMetres: { type: Number, default: null },
    radiusMetres: { type: Number, default: null },

    scores: {
      match: { type: Number, default: null },
      liveness: { type: Number, default: null },
      faces: { type: Number, default: null },
      // Measured head turn on a failed head-turn check (FACE_MIN_YAW_DELTA units).
      turn: { type: Number, default: null },
    },

    ip: { type: String, default: null },
    userAgent: { type: String, trim: true, maxlength: 300, default: null },
    expiresAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

faceAttemptSchema.index({ tenantId: 1, outcome: 1, createdAt: -1 });
faceAttemptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default model('FaceAttempt', faceAttemptSchema);
