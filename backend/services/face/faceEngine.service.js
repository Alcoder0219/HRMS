import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import jpeg from 'jpeg-js';

import env from '../../config/env.js';
import logger from '../../config/logger.js';
import ApiError from '../../utils/ApiError.js';
import geometry from '../../helpers/faceGeometry.helper.js';
import { templateKeyProblem } from '../../helpers/faceCrypto.helper.js';
import { FACE_MODELS } from './faceModels.js';

/**
 * The face engine: detection (YuNet), recognition (SFace) and passive
 * anti-spoofing (MiniFASNet V2 + V1SE), run on the CPU with ONNX Runtime's
 * WebAssembly build -- no native module, so the Alpine image is unchanged, and
 * no GPU.
 *
 * Nothing loads at boot. The first face request loads the models (~40 MB,
 * about a second); a server that never sees one never pays for them. Inference
 * is serialised through one queue: a one-vCPU instance gains nothing from
 * running two networks at once, and the queue keeps memory flat under a burst.
 */

const DETECTOR_SIZE = 640;
const MAX_FRAME_BYTES = 400 * 1024;

let ort = null;
let sessions = null;
let loading = null;
let queue = Promise.resolve();

const serialise = (task) => {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
};

const modelPath = (model) => path.join(env.face.modelsDir, model.file);

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/**
 * Whether face recognition can run here, and if not, why. Cheap -- no model is
 * loaded -- so every face endpoint can ask first and answer clearly.
 */
export const availability = () => {
  if (!env.face.enabled) return { available: false, reason: 'Face attendance is turned off on this server.' };
  if (env.isProduction && !env.face.templateKey) {
    return { available: false, reason: 'Face attendance is not configured on this server (no template key).' };
  }
  // A key that is set but unusable must stop the flow here, at the challenge,
  // not after the employee has gone through the whole capture.
  const keyProblem = templateKeyProblem();
  if (keyProblem) {
    return { available: false, reason: 'Face attendance is not configured correctly on this server (invalid template key).', detail: keyProblem };
  }
  const missing = Object.values(FACE_MODELS).filter((model) => !fs.existsSync(modelPath(model)));
  if (missing.length) {
    return { available: false, reason: 'Face recognition models are not installed on this server.' };
  }
  return { available: true, reason: null };
};

export const assertAvailable = () => {
  const state = availability();
  if (!state.available) {
    if (state.detail) logger.error('Face attendance unavailable', { reason: state.detail });
    throw new ApiError(503, state.reason, { code: 'FACE_UNAVAILABLE' });
  }
};

const loadSessions = async () => {
  if (sessions) return sessions;
  if (!loading) {
    loading = (async () => {
      const started = Date.now();
      ort = await import('onnxruntime-web');
      ort.env.wasm.numThreads = 1;
      ort.env.logLevel = 'error';

      const open = async (model) => {
        const buffer = fs.readFileSync(modelPath(model));
        if (sha256(buffer) !== model.sha256) {
          throw new Error(`Face model ${model.file} does not match its pinned checksum`);
        }
        // Severity 3 = errors only; these exports warn about graph inputs on every load.
        return ort.InferenceSession.create(buffer, { logSeverityLevel: 3 });
      };

      const loaded = {
        detector: await open(FACE_MODELS.detector),
        recognizer: await open(FACE_MODELS.recognizer),
        spoofV2: await open(FACE_MODELS.spoofV2),
        spoofV1SE: await open(FACE_MODELS.spoofV1SE),
      };
      // One throwaway run per model: the first inference of a session pays for
      // WebAssembly warm-up and buffer allocation (about 40% extra on the first
      // capture). Paying it here keeps it off an employee's punch.
      for (const [session, dims] of [
        [loaded.detector, [1, 3, DETECTOR_SIZE, DETECTOR_SIZE]],
        [loaded.recognizer, [1, 3, 112, 112]],
        [loaded.spoofV2, [1, 3, 80, 80]],
        [loaded.spoofV1SE, [1, 3, 80, 80]],
      ]) {
        await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', new Float32Array(dims.reduce((a, b) => a * b, 1)), dims) });
      }
      logger.info('Face models loaded', { ms: Date.now() - started });
      sessions = loaded;
      return loaded;
    })().catch((error) => {
      loading = null;
      logger.error('Face models failed to load', { error: error.message });
      throw new ApiError(503, 'Face recognition is temporarily unavailable.', { code: 'FACE_UNAVAILABLE' });
    });
  }
  return loading;
};

const run = async (session, tensorData, dims) => {
  const input = new ort.Tensor('float32', tensorData, dims);
  return session.run({ [session.inputNames[0]]: input });
};

/* ------------------------------------------------------------------ API -- */

/**
 * Decodes one captured JPEG frame. Anything that is not a reasonably sized
 * JPEG is refused before it reaches a decoder.
 */
export const decodeFrame = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 100 || buffer.length > MAX_FRAME_BYTES) {
    throw ApiError.badRequest('A camera frame was missing or too large. Please try again.');
  }
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    throw ApiError.badRequest('A camera frame was not a JPEG image. Please try again.');
  }
  try {
    const image = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 4, maxMemoryUsageInMB: 64 });
    if (image.width < 160 || image.height < 160) throw new Error('too small');
    return image;
  } catch {
    throw ApiError.badRequest('A camera frame could not be read. Please try again.');
  }
};

/** Every face in a frame, highest score first, in the frame's own coordinates. */
export const detectFaces = async (image) => {
  const { detector } = await loadSessions();
  return serialise(async () => {
    const { tensor, scale } = geometry.letterbox(image, DETECTOR_SIZE);
    const result = await run(detector, tensor, [1, 3, DETECTOR_SIZE, DETECTOR_SIZE]);
    const outputs = Object.fromEntries(Object.entries(result).map(([name, value]) => [name, value.data]));
    return geometry
      .nonMaxSuppression(geometry.decodeYunet(outputs, DETECTOR_SIZE, env.face.detectionThreshold), 0.3)
      .map((face) => geometry.unscaleFace(face, scale));
  });
};

/** Probability the face is a live person rather than a photo or screen (0-1). */
export const livenessScore = async (image, face) => {
  const { spoofV2, spoofV1SE } = await loadSessions();
  return serialise(async () => {
    const scores = [];
    for (const [session, model] of [
      [spoofV2, FACE_MODELS.spoofV2],
      [spoofV1SE, FACE_MODELS.spoofV1SE],
    ]) {
      const result = await run(session, geometry.spoofCropTensor(image, face.box, model.scale), [1, 3, 80, 80]);
      const logits = Array.from(Object.values(result)[0].data);
      scores.push(geometry.softmax(logits)[1]); // class 1 = real
    }
    return scores.reduce((sum, value) => sum + value, 0) / scores.length;
  });
};

/** The face's 128-number SFace embedding, L2-normalised. */
export const embedding = async (image, face) => {
  const { recognizer } = await loadSessions();
  return serialise(async () => {
    const result = await run(recognizer, geometry.alignedFaceTensor(image, face.landmarks), [1, 3, 112, 112]);
    return geometry.l2normalize(Object.values(result)[0].data);
  });
};

/** A small JPEG of the face for the approver. Kept only while pending, encrypted. */
export const reviewPhoto = (image, face) => Buffer.from(jpeg.encode(geometry.cropFace(image, face.box), 80).data);

/** Loads the models ahead of the first request (used by tests and warm-up). */
export const warmUp = () => loadSessions();

/**
 * Starts loading the models without waiting -- called when someone opens a face
 * screen, so a new server instance is ready by the time their capture arrives
 * (the capture itself takes several seconds). Harmless if already loaded or
 * loading; a failure here is logged by loadSessions and retried on use.
 */
export const preload = () => {
  if (sessions || loading || !availability().available) return;
  loadSessions().catch(() => undefined);
};

export default {
  availability,
  assertAvailable,
  decodeFrame,
  detectFaces,
  livenessScore,
  embedding,
  reviewPhoto,
  warmUp,
  preload,
};
