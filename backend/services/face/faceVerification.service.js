import crypto from 'node:crypto';

import env from '../../config/env.js';
import ApiError from '../../utils/ApiError.js';
import FaceChallenge from '../../models/face/faceChallenge.model.js';
import geometry from '../../helpers/faceGeometry.helper.js';
import engine from './faceEngine.service.js';

/**
 * Liveness and capture checks shared by registration, mobile and kiosk
 * attendance.
 *
 * Liveness is three independent checks, all of which must pass:
 *
 *   1. Active challenge -- the server picks a random order of head turns
 *      (left then right, or right then left). The frames must show the head
 *      actually turning that way, measured from the face landmarks. A printed
 *      photo or a still on a screen cannot turn; a pre-recorded video has to
 *      match an order it could not know in advance.
 *   2. Passive anti-spoofing -- two MiniFASNet models score every usable
 *      frame for print and screen artefacts (paper texture, bezels, moire,
 *      glare). The average must clear FACE_LIVENESS_THRESHOLD.
 *   3. Continuity -- the face at the start and at the end of the capture must
 *      be the same person, so a face cannot be swapped in mid-sequence.
 *
 * Each challenge is single-use, bound to whoever requested it, and expires in
 * FACE_CHALLENGE_TTL_SECONDS, so captured frames cannot be replayed.
 *
 * This is a software liveness check, not a certified (ISO 30107-3) product. It
 * stops the common attacks -- photo, phone screen, simple video replay -- but a
 * determined attacker with a realistic 3D mask is outside what it can promise.
 */

/* --------------------------------------------------------------- errors -- */

/** Failure codes. Stored on failed attempts and returned to the client. */
export const FACE_FAILURE = {
  UNAVAILABLE: 'FACE_UNAVAILABLE',
  CHALLENGE_INVALID: 'CHALLENGE_INVALID',
  NO_FACE: 'NO_FACE',
  MULTIPLE_FACES: 'MULTIPLE_FACES',
  FACE_TOO_SMALL: 'FACE_TOO_SMALL',
  NOT_FRONTAL: 'NOT_FRONTAL',
  LIVENESS_MOTION: 'LIVENESS_MOTION',
  SPOOF_SUSPECTED: 'SPOOF_SUSPECTED',
  IDENTITY_CHANGED: 'IDENTITY_CHANGED',
  NO_LINKED_EMPLOYEE: 'NO_LINKED_EMPLOYEE',
  EMPLOYEE_CODE_MISMATCH: 'EMPLOYEE_CODE_MISMATCH',
  EMPLOYEE_INACTIVE: 'EMPLOYEE_INACTIVE',
  CONSENT_REQUIRED: 'CONSENT_REQUIRED',
  ALREADY_REGISTERED: 'ALREADY_REGISTERED',
  DUPLICATE_FACE: 'DUPLICATE_FACE',
  NOT_REGISTERED: 'NOT_REGISTERED',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  REGISTRATION_REJECTED: 'REGISTRATION_REJECTED',
  REGISTRATION_SUSPENDED: 'REGISTRATION_SUSPENDED',
  FACE_MISMATCH: 'FACE_MISMATCH',
  NOT_RECOGNISED: 'NOT_RECOGNISED',
  LOW_CONFIDENCE: 'LOW_CONFIDENCE',
  LOCATION_REQUIRED: 'LOCATION_REQUIRED',
  LOCATION_INACCURATE: 'LOCATION_INACCURATE',
  LOCATION_STALE: 'LOCATION_STALE',
  LOCATION_SUSPICIOUS: 'LOCATION_SUSPICIOUS',
  OUTSIDE_RADIUS: 'OUTSIDE_RADIUS',
  UNIT_NOT_CONFIGURED: 'UNIT_NOT_CONFIGURED',
  UNIT_NOT_AUTHORISED: 'UNIT_NOT_AUTHORISED',
  DAY_LOCKED: 'DAY_LOCKED',
  DAY_CORRECTED: 'DAY_CORRECTED',
  DUPLICATE_PUNCH: 'DUPLICATE_PUNCH',
  ALREADY_CHECKED_IN: 'ALREADY_CHECKED_IN',
  ALREADY_CHECKED_OUT: 'ALREADY_CHECKED_OUT',
  NOT_CHECKED_IN: 'NOT_CHECKED_IN',
  KIOSK_UNAUTHORISED: 'KIOSK_UNAUTHORISED',
  KIOSK_INACTIVE: 'KIOSK_INACTIVE',
  KIOSK_SESSION_EXPIRED: 'KIOSK_SESSION_EXPIRED',
  ERROR: 'ERROR',
};

/**
 * A face check that did not pass. `reason` is a FACE_FAILURE code; `scores`
 * travel to the attempt log, never to the client.
 */
export class FaceError extends ApiError {
  constructor(reason, message, { status = 422, scores = null, extra = null } = {}) {
    super(status, message, { code: reason, details: extra });
    this.reason = reason;
    this.scores = scores;
  }
}

/* ----------------------------------------------------------- challenges -- */

export const CHALLENGE_STEPS = { CENTER: 'CENTER', LEFT: 'LEFT', RIGHT: 'RIGHT' };

/** Frames the client captures per step -- a hint; the server judges what arrives. */
export const FRAMES_PER_STEP = { CENTER: 2, LEFT: 3, RIGHT: 3 };

const MAX_FRAMES = 14;

/**
 * Issues a challenge. `subject` binds it: `user:<id>` or `kiosk:<id>`.
 *
 * Look at the camera, turn the head once to a side chosen at random, look back.
 * One turn is as hard to replay as two: a recorded video matches a random side
 * half the time, exactly as it matched a random order of two turns, and a photo
 * cannot turn at all. It takes a third less time and half the head movement.
 */
export const createChallenge = async ({ purpose, subject }) => {
  const steps = ['CENTER', crypto.randomInt(2) === 0 ? 'LEFT' : 'RIGHT', 'CENTER'];
  const challenge = await FaceChallenge.create({
    purpose,
    subject,
    steps,
    expiresAt: new Date(Date.now() + env.face.challengeTtlSeconds * 1000),
  });

  return {
    challengeId: String(challenge._id),
    steps,
    framesPerStep: FRAMES_PER_STEP,
    expiresAt: challenge.expiresAt,
  };
};

/**
 * Spends a challenge, atomically: of two requests racing with the same id only
 * one gets it. Wrong owner, wrong purpose, expired or already used all fail the
 * same way.
 */
export const consumeChallenge = async ({ challengeId, subject, purpose }) => {
  const challenge = await FaceChallenge.findOneAndUpdate(
    { _id: challengeId, subject, purpose, usedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { usedAt: new Date() } },
    { new: true },
  ).lean();

  if (!challenge) {
    throw new FaceError(
      FACE_FAILURE.CHALLENGE_INVALID,
      'The face check expired or was already used. Please start again.',
      { status: 400 },
    );
  }
  return challenge;
};

/* -------------------------------------------------------------- capture -- */

const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

const MAX_FRONTAL_YAW = 0.15;
const MIN_CONTINUITY = 0.5;
// A frame mid-turn is still scored for spoofing while the face is this frontal.
const MAX_SPOOF_YAW = 0.3;

const turnLabel = { LEFT: 'left', RIGHT: 'right' };

/**
 * Judges a capture against its challenge. `frames` is `[{ step, image }]`,
 * `step` indexing `challenge.steps`, `image` a JPEG buffer.
 *
 * Returns the probe embedding (mean of the frontal frames), the frontal
 * embeddings (what a registration stores), the scores, and the first frontal
 * frame and face (for the registration review photo).
 */
export const evaluateCapture = async (challenge, frames) => {
  engine.assertAvailable();

  if (!Array.isArray(frames) || frames.length < 4 || frames.length > MAX_FRAMES) {
    throw new FaceError(FACE_FAILURE.NO_FACE, 'The camera capture was incomplete. Please try again.', { status: 400 });
  }

  const analysed = [];
  let size = null;

  for (const frame of frames) {
    const step = challenge.steps[frame.step];
    if (!step) throw new FaceError(FACE_FAILURE.CHALLENGE_INVALID, 'The camera capture did not match the face check. Please start again.', { status: 400 });

    const image = engine.decodeFrame(frame.image);
    if (size && (image.width !== size[0] || image.height !== size[1])) {
      throw new FaceError(FACE_FAILURE.CHALLENGE_INVALID, 'The camera changed during the capture. Please try again.', { status: 400 });
    }
    size = [image.width, image.height];

    const faces = await engine.detectFaces(image);
    if (faces.length > 1) {
      throw new FaceError(
        FACE_FAILURE.MULTIPLE_FACES,
        'More than one face was detected. Only the person marking attendance should be in front of the camera.',
        { scores: { faces: faces.length } },
      );
    }

    analysed.push({ stepIndex: frame.step, step, image, face: faces[0] ?? null, yaw: faces[0] ? geometry.yawOf(faces[0].landmarks) : null });
  }

  /* --- frontal frames ---------------------------------------------------- */
  // Each "look at the camera" step needs at least one usable frame: a face,
  // close enough, facing the camera. A frame caught while the person was still
  // settling (or turning back) is left out of recognition rather than failing
  // the whole attempt -- it is a quality gate, not a liveness test, and every
  // liveness and identity check below runs unchanged on what is kept.
  const usable = (entry) => entry.face && entry.face.box[2] >= env.face.minFacePixels && Math.abs(entry.yaw) <= MAX_FRONTAL_YAW;
  const centreSteps = [...challenge.steps.entries()].filter(([, step]) => step === CHALLENGE_STEPS.CENTER).map(([index]) => index);
  for (const stepIndex of centreSteps) {
    const taken = analysed.filter((entry) => entry.stepIndex === stepIndex);
    if (taken.some(usable)) continue;
    if (!taken.length) {
      throw new FaceError(FACE_FAILURE.NO_FACE, 'The camera capture was incomplete. Please try again.', { status: 400 });
    }
    if (!taken.some((entry) => entry.face)) {
      throw new FaceError(FACE_FAILURE.NO_FACE, 'No face was detected. Face the camera in good light and try again.', { scores: { faces: 0 } });
    }
    if (!taken.some((entry) => entry.face && entry.face.box[2] >= env.face.minFacePixels)) {
      throw new FaceError(FACE_FAILURE.FACE_TOO_SMALL, 'Your face is too far from the camera. Move closer and try again.');
    }
    throw new FaceError(FACE_FAILURE.NOT_FRONTAL, 'Look straight at the camera when asked, then try again.');
  }
  const frontal = analysed.filter((entry) => entry.step === CHALLENGE_STEPS.CENTER && usable(entry));

  const firstIndex = centreSteps[0];
  const lastIndex = centreSteps[centreSteps.length - 1];

  /* --- active challenge: the head must actually turn --------------------- */
  const centreYaw = average(frontal.map((entry) => entry.yaw));
  for (const [stepIndex, step] of challenge.steps.entries()) {
    if (step === CHALLENGE_STEPS.CENTER) continue;
    const yaws = analysed.filter((entry) => entry.stepIndex === stepIndex && entry.face).map((entry) => entry.yaw);
    const turned = step === CHALLENGE_STEPS.LEFT ? Math.max(...yaws) - centreYaw : centreYaw - Math.min(...yaws);
    if (!yaws.length || !(turned >= env.face.minYawDelta)) {
      throw new FaceError(
        FACE_FAILURE.LIVENESS_MOTION,
        `Liveness check failed: we could not see you turn your head to the ${turnLabel[step]}. Follow the prompts and try again.`,
        // How far the head did turn (same units as FACE_MIN_YAW_DELTA): what
        // threshold tuning needs, and no biometric data.
        { scores: { turn: Number.isFinite(turned) ? Math.round(turned * 1000) / 1000 : null } },
      );
    }
  }

  /* --- passive anti-spoofing --------------------------------------------- */
  const scored = analysed.filter((entry) => entry.face && Math.abs(entry.yaw) <= MAX_SPOOF_YAW);
  const liveness = [];
  for (const entry of scored) liveness.push(await engine.livenessScore(entry.image, entry.face));
  const livenessScore = average(liveness);
  const detectionScore = average(frontal.map((entry) => entry.face.score));

  if (livenessScore < env.face.livenessThreshold || Math.min(...liveness) < env.face.livenessThreshold - 0.3) {
    throw new FaceError(
      FACE_FAILURE.SPOOF_SUSPECTED,
      'Liveness check failed. Use your real face, not a photo or a screen, in good light, and try again.',
      { scores: { liveness: livenessScore, faces: 1 } },
    );
  }

  /* --- recognition embeddings and continuity ----------------------------- */
  const embeddings = [];
  for (const entry of frontal) embeddings.push(await engine.embedding(entry.image, entry.face));

  const openingEmbeddings = embeddings.filter((_, i) => frontal[i].stepIndex === firstIndex);
  const closingEmbeddings = embeddings.filter((_, i) => frontal[i].stepIndex === lastIndex);
  const consistency = Math.min(
    ...openingEmbeddings.flatMap((a) => closingEmbeddings.map((b) => geometry.cosine(a, b))),
  );

  if (consistency < MIN_CONTINUITY) {
    throw new FaceError(
      FACE_FAILURE.IDENTITY_CHANGED,
      'The face changed during the capture. Only one person should be in front of the camera.',
      { scores: { liveness: livenessScore, faces: 1 } },
    );
  }

  return {
    probe: geometry.meanEmbedding(embeddings),
    embeddings,
    livenessScore,
    detectionScore,
    consistency,
    reviewFrame: { image: frontal[0].image, face: frontal[0].face },
  };
};

export default {
  FACE_FAILURE,
  FaceError,
  CHALLENGE_STEPS,
  FRAMES_PER_STEP,
  createChallenge,
  consumeChallenge,
  evaluateCapture,
};
