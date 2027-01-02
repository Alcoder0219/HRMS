/**
 * Builds the indexes face recognition attendance depends on.
 *
 *   npm run migrate:face-attendance
 *
 * Production runs with `autoIndex` off (config/database.js), so Mongoose never
 * builds an index on its own there. These matter for correctness, not only
 * speed:
 *
 *   faceprofiles   unique (tenantId, employeeId) -- one registration per employee
 *   facekiosks     unique (tenantId, deviceCode) -- one kiosk per device code
 *   facechallenges TTL on expiresAt -- spent liveness challenges are removed
 *   faceattempts   TTL on expiresAt -- failed-attempt logs expire on schedule
 *
 * Only the four new face collections are touched, with `createIndexes` (never
 * `syncIndexes`, which could drop an index). No document is read or changed,
 * and running it again is a no-op.
 */
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import logger from '../config/logger.js';
import FaceProfile from '../models/face/faceProfile.model.js';
import FaceKiosk from '../models/face/faceKiosk.model.js';
import FaceChallenge from '../models/face/faceChallenge.model.js';
import FaceAttempt from '../models/face/faceAttempt.model.js';

const MODELS = [FaceProfile, FaceKiosk, FaceChallenge, FaceAttempt];

const run = async () => {
  await connectDatabase();

  for (const Model of MODELS) {
    await Model.createIndexes();
    const indexes = await Model.collection.indexes();
    logger.info(`Indexes in place on ${Model.collection.collectionName}`, { indexes: indexes.map((index) => index.name) });
  }

  const profileIndexes = await FaceProfile.collection.indexes();
  if (!profileIndexes.some((index) => index.unique && index.key?.employeeId === 1)) {
    throw new Error('The unique face profile index was not created');
  }
};

run()
  .then(() => disconnectDatabase())
  .then(() => process.exit(0))
  .catch(async (error) => {
    logger.error('Face attendance migration failed', { error: error.message });
    await disconnectDatabase().catch(() => {});
    process.exit(1);
  });
