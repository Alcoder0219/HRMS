import mongoose from 'mongoose';

const { Schema, model } = mongoose;

/**
 * A single-use liveness challenge: the random head movements the person must
 * make on camera. Stored rather than held in memory because Cloud Run may send
 * the capture to a different instance from the one that issued the challenge.
 *
 * Bound to whoever asked for it (a user or a kiosk), spent atomically on first
 * use, and removed by the TTL index shortly after it expires.
 */
const faceChallengeSchema = new Schema(
  {
    purpose: { type: String, enum: ['REGISTER', 'ATTEND'], required: true },
    subject: { type: String, required: true },
    steps: { type: [String], required: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

faceChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 600 });

export default model('FaceChallenge', faceChallengeSchema);
