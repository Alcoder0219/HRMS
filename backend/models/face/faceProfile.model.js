import mongoose from 'mongoose';

import { FACE_ENROLMENT_MODE, FACE_REGISTRATION_STATUS } from '../../utils/constants.js';

const { Schema, model } = mongoose;

/**
 * An AES-256-GCM sealed blob. The key never touches the database; `keyVersion`
 * says which key sealed it, so a key can be rotated without guessing.
 */
const sealedSchema = new Schema(
  {
    iv: { type: String, required: true },
    tag: { type: String, required: true },
    data: { type: String, required: true },
    keyVersion: { type: Number, default: 1 },
  },
  { _id: false },
);

const historySchema = new Schema(
  {
    action: { type: String, required: true },
    status: { type: String, default: null },
    by: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    at: { type: Date, default: Date.now },
    note: { type: String, trim: true, maxlength: 500, default: null },
  },
  { _id: false },
);

/**
 * One employee's face registration, kept apart from the employee profile.
 *
 * Holds a mathematical face template (a set of 128-number embeddings), never a
 * photo -- with one exception: while a registration awaits approval, a small
 * encrypted face crop is kept so the approver can see who registered. It is
 * erased the moment the registration is approved or rejected.
 *
 * Both sealed fields are `select: false`: a query has to ask for them by name,
 * so no list, populate or export can carry them out by accident.
 */
const faceProfileSchema = new Schema(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },

    status: {
      type: String,
      enum: Object.values(FACE_REGISTRATION_STATUS),
      default: FACE_REGISTRATION_STATUS.PENDING_APPROVAL,
      index: true,
    },
    reRegistrationRequested: { type: Boolean, default: false },

    template: { type: sealedSchema, default: null, select: false },
    reviewPhoto: { type: sealedSchema, default: null, select: false },
    templateCount: { type: Number, default: 0 },
    modelVersion: { type: String, default: null },

    // Scores from the registration capture -- numbers only.
    quality: {
      livenessScore: { type: Number, default: null },
      detectionScore: { type: Number, default: null },
      consistency: { type: Number, default: null },
    },

    enrolmentMode: { type: String, enum: Object.values(FACE_ENROLMENT_MODE), required: true },
    enrolledBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    submittedAt: { type: Date, default: null },

    consent: {
      givenAt: { type: Date, default: null },
      version: { type: String, default: null },
      ip: { type: String, default: null },
    },

    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, trim: true, maxlength: 500, default: null },

    // The atomic gate against two face punches landing inside the duplicate window.
    lastPunchAt: { type: Date, default: null },

    history: { type: [historySchema], default: [] },
  },
  { timestamps: true },
);

// One registration per employee. Created by scripts/migrateFaceAttendance.js in
// production, where autoIndex is off.
faceProfileSchema.index({ tenantId: 1, employeeId: 1 }, { unique: true });

export default model('FaceProfile', faceProfileSchema);
