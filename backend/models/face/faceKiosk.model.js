import mongoose from 'mongoose';

import { FACE_KIOSK_STATUS } from '../../utils/constants.js';

const { Schema, model } = mongoose;

/**
 * A registered face attendance kiosk -- a tablet or laptop fixed at a unit.
 *
 * The unit comes from here, set by an administrator, never from the kiosk's
 * browser. A kiosk proves who it is with a device secret it received once, at
 * activation; only the secret's SHA-256 is stored, so a database read cannot
 * be replayed as a kiosk. The one-time activation code is hashed the same way.
 */
const faceKioskSchema = new Schema(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    deviceCode: { type: String, required: true, trim: true, uppercase: true, maxlength: 40 },
    unitId: { type: Schema.Types.ObjectId, ref: 'Unit', required: true, index: true },
    status: {
      type: String,
      enum: Object.values(FACE_KIOSK_STATUS),
      default: FACE_KIOSK_STATUS.PENDING_ACTIVATION,
      index: true,
    },

    activationCodeHash: { type: String, default: null, select: false },
    activationExpiresAt: { type: Date, default: null },
    tokenHash: { type: String, default: null, select: false },
    // When the device credential stops working (FACE_KIOSK_SESSION_DAYS after activation).
    tokenExpiresAt: { type: Date, default: null },

    activatedAt: { type: Date, default: null },
    deactivatedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    lastSeenAt: { type: Date, default: null },
    lastIp: { type: String, default: null },
    lastUserAgent: { type: String, trim: true, maxlength: 300, default: null },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

faceKioskSchema.index({ tenantId: 1, deviceCode: 1 }, { unique: true });

export default model('FaceKiosk', faceKioskSchema);
