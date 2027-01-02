/**
 * Downloads the face recognition models into FACE_MODELS_DIR (default
 * backend/face-models) and checks each against its pinned SHA-256.
 *
 *   npm run face:models
 *
 * The Docker build runs this, so the image carries the models and Cloud Run
 * never downloads anything at runtime. A file already present with the right
 * hash is kept; a wrong hash fails the build rather than shipping a model
 * nobody tested. Deliberately free of app imports: it runs in the image's
 * dependency stage, before the source is copied and without any .env.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { FACE_MODELS } from '../services/face/faceModels.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(root, process.env.FACE_MODELS_DIR || 'face-models');

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

const fetchOne = async (model) => {
  const target = path.join(dir, model.file);
  if (fs.existsSync(target) && sha256(fs.readFileSync(target)) === model.sha256) {
    console.log(`ok       ${model.file}`);
    return;
  }

  const response = await fetch(model.url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`${model.file}: download failed with HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());

  const actual = sha256(buffer);
  if (actual !== model.sha256) {
    throw new Error(`${model.file}: checksum mismatch (expected ${model.sha256}, got ${actual})`);
  }

  fs.writeFileSync(target, buffer);
  console.log(`fetched  ${model.file} (${(buffer.length / 1048576).toFixed(1)} MB)`);
};

const run = async () => {
  fs.mkdirSync(dir, { recursive: true });
  for (const model of Object.values(FACE_MODELS)) {
    await fetchOne(model);
  }
};

run().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
