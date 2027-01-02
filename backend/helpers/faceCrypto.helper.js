import crypto from 'node:crypto';

import env from '../config/env.js';

/**
 * Encryption at rest for face templates and the pending review photo:
 * AES-256-GCM, a fresh 96-bit IV per seal, the auth tag checked on open -- a
 * tampered template fails to open rather than matching someone.
 *
 * The key is FACE_TEMPLATE_KEY (32 bytes, base64). Outside production, with no
 * key set, one is derived from the JWT secret so a developer checkout works;
 * production never derives -- faceEngine.availability() reports the module
 * unavailable instead.
 */

export const KEY_VERSION = 1;

let cachedKey = null;

const templateKey = () => {
  if (cachedKey) return cachedKey;

  if (env.face.templateKey) {
    const key = Buffer.from(env.face.templateKey, 'base64');
    if (key.length !== 32) throw new Error('FACE_TEMPLATE_KEY must be 32 bytes, base64-encoded');
    cachedKey = key;
  } else if (!env.isProduction) {
    cachedKey = crypto.createHash('sha256').update(`hrms-face-template-dev|${env.jwt.accessSecret}`).digest();
  } else {
    throw new Error('FACE_TEMPLATE_KEY is not configured');
  }

  return cachedKey;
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

export default { seal, open, sealEmbeddings, openEmbeddings, KEY_VERSION };
