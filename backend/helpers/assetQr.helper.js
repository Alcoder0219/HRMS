import crypto from 'node:crypto';
import env from '../config/env.js';
import Asset from '../models/employee/asset.model.js';

/**
 * Asset QR tokens: the secret a QR sticker carries.
 *
 * 18 random bytes from the operating system's CSPRNG -- 144 bits, written as
 * 24 URL-safe characters. Nothing about it is derived from the asset, so a
 * token says nothing about the record behind it and the next one cannot be
 * guessed from any number of others. Short enough to keep the QR code coarse
 * (41 modules) and so easy to scan off a small sticker.
 */
export const QR_TOKEN_PATTERN = /^[A-Za-z0-9_-]{24}$/;

export const newQrToken = () => crypto.randomBytes(18).toString('base64url');

/** What the sticker's QR code encodes: the public verification page. */
export const verifyUrl = (token) => `${env.assetQrBaseUrl}/asset/verify/${token}`;

const WITHOUT_TOKEN = { $or: [{ qrToken: { $exists: false } }, { qrToken: null }] };

// A collision needs two equal 144-bit random values; the unique index turns
// that into an error instead of two assets sharing a sticker, and a retry
// with a fresh token resolves it.
const ATTEMPTS = 3;
const isDuplicateKey = (error) =>
  error?.code === 11000 || (Array.isArray(error?.writeErrors) && error.writeErrors.length > 0 && error.writeErrors.every((entry) => entry?.code === 11000));

/**
 * The asset's token, given one first if it has none. An existing token is never
 * replaced -- the sticker already on the asset must keep working -- and two
 * calls at once end with the same token, because only an asset still without
 * one is written to. Returns null when there is no such asset.
 */
export const ensureQrToken = async (assetId) => {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      const given = await Asset.findOneAndUpdate(
        { _id: assetId, ...WITHOUT_TOKEN },
        { $set: { qrToken: newQrToken(), qrGeneratedAt: new Date() } },
        { new: true },
      )
        .select('+qrToken')
        .lean();
      if (given) return given.qrToken;

      const existing = await Asset.findById(assetId).select('+qrToken').lean();
      if (!existing) return null;
      if (existing.qrToken) return existing.qrToken;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  }
  throw new Error('Could not give the asset a unique QR code');
};

/**
 * Tokens for many assets at once, for a sheet of stickers: one write for all
 * those still without one, then each asset's token read back. Returns a Map of
 * asset id to token.
 */
export const ensureQrTokens = async (assetIds) => {
  const missing = await Asset.find({ _id: { $in: assetIds }, ...WITHOUT_TOKEN }).select('_id').lean();

  if (missing.length) {
    const now = new Date();
    try {
      await Asset.bulkWrite(
        missing.map(({ _id }) => ({
          updateOne: { filter: { _id, ...WITHOUT_TOKEN }, update: { $set: { qrToken: newQrToken(), qrGeneratedAt: now } } },
        })),
        { ordered: false },
      );
    } catch (error) {
      // Any collision is picked up one by one below.
      if (!isDuplicateKey(error)) throw error;
    }
  }

  const tokens = new Map();
  const assets = await Asset.find({ _id: { $in: assetIds } }).select('+qrToken').lean();
  for (const asset of assets) {
    tokens.set(String(asset._id), asset.qrToken || (await ensureQrToken(asset._id)));
  }
  return tokens;
};

/**
 * A new token in place of the old one: every sticker printed before stops
 * working at once. For a sticker that was lost, copied or put on the wrong
 * item; the asset then needs a new sticker.
 */
export const replaceQrToken = async (assetId) => {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      const updated = await Asset.findByIdAndUpdate(
        assetId,
        { $set: { qrToken: newQrToken(), qrGeneratedAt: new Date() } },
        { new: true },
      )
        .select('+qrToken')
        .lean();
      return updated?.qrToken ?? null;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  }
  throw new Error('Could not give the asset a unique QR code');
};

export default { QR_TOKEN_PATTERN, newQrToken, verifyUrl, ensureQrToken, ensureQrTokens, replaceQrToken };
