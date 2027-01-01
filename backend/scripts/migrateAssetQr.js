/**
 * Builds the index asset QR codes depend on.
 *
 *   npm run migrate:asset-qr
 *
 * Production runs with `autoIndex` off (config/database.js), so Mongoose never
 * builds an index on its own there. This one is about correctness: the UNIQUE
 * index on `assets.qrToken` guarantees no two assets can ever share a QR token.
 *
 * Creates that one index and nothing else. No document is read or changed --
 * assets get their tokens as they are issued or their stickers printed -- and
 * running it again is a no-op.
 */
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import logger from '../config/logger.js';
import Asset from '../models/employee/asset.model.js';

const run = async () => {
  await connectDatabase();

  // Exactly as the schema declares it, so Mongoose sees the same index.
  await Asset.collection.createIndex(
    { qrToken: 1 },
    { name: 'qrToken_1', unique: true, partialFilterExpression: { qrToken: { $type: 'string' } } },
  );

  const indexes = await Asset.collection.indexes();
  const unique = indexes.find((index) => index.key?.qrToken === 1 && index.unique);
  if (!unique) throw new Error('The unique qrToken index was not created');

  logger.info('Asset QR index is in place', { indexes: indexes.map((index) => index.name) });
};

run()
  .then(() => disconnectDatabase())
  .then(() => process.exit(0))
  .catch(async (error) => {
    logger.error('Asset QR migration failed', { error: error.message });
    await disconnectDatabase().catch(() => {});
    process.exit(1);
  });
