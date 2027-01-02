import crypto from 'node:crypto';

import env from '../config/env.js';
import logger from '../config/logger.js';
import ApiError from '../utils/ApiError.js';

/**
 * Encryption at rest for face templates and the pending review photo:
 * AES-256-GCM, a fresh 96-bit IV per seal, the auth tag checked on open -- a
 * tampered template fails to open rather than matching someone.
 *
 * The key is FACE_TEMPLATE_KEY: 32 random bytes, written as base64 (44
 * characters) or hex (64 characters). Outside production, with no key set, one
 * is derived from the JWT secret so a developer checkout works; production
 * never derives -- faceEngine.availability() reports the module unavailable
 * instead.
 */

export const KEY_VERSION = 1;

const HEX_KEY = /^[0-9a-f]{64}$/i;

/**
 * Reads a configured key. Returns { key } for a usable 32-byte key, or
 * { error } saying what is wrong -- never the value itself.
 *
 * Hex is accepted because it is how this project generates its other secrets
 * (`openssl rand -hex 32`); read as base64, such a key decodes to 48 bytes.
 */
export const parseTemplateKey = (value) => {
  const text = String(value ?? '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
  if (!text) return { error: 'FACE_TEMPLATE_KEY is empty' };
  if (HEX_KEY.test(text)) return { key: Buffer.from(text, 'hex') };
  const key = Buffer.from(text, 'base64');
  if (key.length === 32) return { key };
  return {
    error: `FACE_TEMPLATE_KEY must be 32 random bytes written as base64 (44 characters) or hex (64 characters); the configured value has ${text.length} characters and decodes to ${key.length} bytes`,
  };
};

/** Whether the configured key (if any) can be used. For availability checks. */
export const templateKeyProblem = () => (env.face.templateKey ? (parseTemplateKey(env.face.templateKey).error ?? null) : null);

const unavailable = () => new ApiError(503, 'Face recognition is not configured correctly on this server.', { code: 'FACE_UNAVAILABLE' });

let cached = null;

const templateKey = () => {
  const source = env.face.templateKey ?? null;
  if (cached && cached.source === source) return cached.key;

  let key;
  if (source) {
    const parsed = parseTemplateKey(source);
    if (parsed.error) {
      // A configuration fault, not a request fault: say so in the log (without
      // the value) and answer 503 rather than an anonymous 500.
      logger.error('Face template key is invalid', { reason: parsed.error });
      throw unavailable();
    }
    key = parsed.key;
  } else if (!env.isProduction) {
    key = crypto.createHash('sha256').update(`hrms-face-template-dev|${env.jwt.accessSecret}`).digest();
  } else {
    logger.error('Face template key is not configured', { reason: 'FACE_TEMPLATE_KEY is not set' });
    throw unavailable();
  }

  cached = { source, key };
  return key;
};

export const seal = (buffer) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', templateKey(), iv);
  const data = Buffer.concat([cipher.update(buffer), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
    keyVersion: KEY_VERSION,
  };
};

export const open = (sealed) => {
  const decipher = crypto.createDecipheriv('aes-256-gcm', templateKey(), Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]);
};

/** Seals a list of equal-length embeddings as packed float32. */
export const sealEmbeddings = (embeddings) => {
  const dimension = embeddings[0].length;
  const packed = new Float32Array(embeddings.length * dimension);
  embeddings.forEach((embedding, i) => packed.set(embedding, i * dimension));
  const header = Buffer.alloc(4);
  header.writeUInt16LE(embeddings.length, 0);
  header.writeUInt16LE(dimension, 2);
  return seal(Buffer.concat([header, Buffer.from(packed.buffer)]));
};

export const openEmbeddings = (sealed) => {
  const buffer = open(sealed);
  const count = buffer.readUInt16LE(0);
  const dimension = buffer.readUInt16LE(2);
  const floats = new Float32Array(buffer.buffer.slice(buffer.byteOffset + 4, buffer.byteOffset + 4 + count * dimension * 4));
  return Array.from({ length: count }, (_, i) => Array.from(floats.subarray(i * dimension, (i + 1) * dimension)));
};

export default { seal, open, sealEmbeddings, openEmbeddings, parseTemplateKey, templateKeyProblem, KEY_VERSION };
