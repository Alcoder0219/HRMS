/**
 * Face attendance, client side: capture timing, prompts, and the messages a
 * person sees. Pure functions -- the camera itself lives in FaceCapture.jsx.
 *
 * The server decides everything: whether the head turned, whether the face is
 * live, whose face it is, where the phone is. Nothing here is trusted by it.
 */

/** Keep in step with backend/services/face/faceRegistration.service.js. */
export const FACE_CONSENT_VERSION = 'face-consent-v1';

export const FACE_CONSENT_TEXT = [
  'I agree that Amsons may create a face template from the camera images taken now. A face template is a set of numbers describing my face, not a photo.',
  'It will be used only to confirm my identity when I mark attendance. It is stored encrypted, kept separate from my employee profile, and only authorised HR staff can manage it.',
  'A small photo is kept only until HR reviews this registration, then deleted.',
  'I can withdraw my consent at any time by asking HR to delete my face data. HR also deletes it when it is no longer needed, for example when I leave. I can still mark attendance by other methods.',
];

export const STEP_PROMPTS = {
  CENTER: 'Look straight at the camera',
  LEFT: 'Slowly turn your head to your LEFT',
  RIGHT: 'Slowly turn your head to your RIGHT',
};

/** Frames are scaled to this width -- enough detail for the models, small enough to send. */
export const CAPTURE_WIDTH = 480;
export const JPEG_QUALITY = 0.8;
/** Matches the API's per-frame cap (backend/validators/attendance/face.validator.js). */
export const MAX_FRAME_BASE64 = 180_000;

/** Time to read a prompt before its frames are taken, and the gap between frames. */
export const SETTLE_MS = 1100;
export const FRAME_GAP_MS = 380;

/**
 * When to take each frame for a challenge: `[{ stepIndex, step, atMs }]`,
 * `atMs` counted from the start of the capture.
 */
export const captureSchedule = (steps = [], framesPerStep = {}) => {
  const schedule = [];
  let clock = 0;
  steps.forEach((step, stepIndex) => {
    clock += SETTLE_MS;
    const count = framesPerStep[step] ?? 2;
    for (let i = 0; i < count; i += 1) {
      schedule.push({ stepIndex, step, atMs: clock });
      clock += FRAME_GAP_MS;
    }
  });
  return schedule;
};

export const captureDurationMs = (steps, framesPerStep) => {
  const schedule = captureSchedule(steps, framesPerStep);
  return schedule.length ? schedule[schedule.length - 1].atMs + FRAME_GAP_MS : 0;
};

/** The base64 part of a `data:image/jpeg;base64,...` URL. */
export const stripDataUrl = (dataUrl = '') => {
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
};

/** What to tell someone whose camera could not start. */
export const cameraErrorMessage = (error) => {
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return 'The camera needs a secure (https) connection. Open the HRMS through its https address.';
  }
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera access was denied. Allow camera access for this site in your browser settings, then try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera was found on this device.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The camera is being used by another app. Close it and try again.';
    default:
      return 'The camera could not be started. Check camera permissions and try again.';
  }
};

/** What to tell someone whose location could not be read (GeolocationPositionError codes). */
export const locationErrorMessage = (error) => {
  switch (error?.code) {
    case 1:
      return 'Location access was denied. Allow location for this site in your browser settings, then try again.';
    case 2:
      return 'Your location could not be found. Turn on GPS / location services and try again.';
    case 3:
      return 'Finding your location took too long. Move to an open area and try again.';
    default:
      return 'Your location could not be read. Turn on location services and try again.';
  }
};

/** A rejected API call as a sentence. */
export const faceErrorMessage = (rejection) => {
  if (!rejection) return 'Something went wrong. Please try again.';
  if (rejection.status === 0) return 'Could not reach the server. Check your internet connection and try again.';
  if (rejection.status === 429) return 'Too many attempts. Wait a minute and try again.';
  // The server hides the text of 5xx errors, so name this one here.
  if (rejection.code === 'FACE_UNAVAILABLE') return 'Face recognition is not available on the server right now. Please contact HR or IT.';
  return rejection.message || 'Something went wrong. Please try again.';
};

/**
 * Reads the phone's position once, with high accuracy and no cached fix.
 * Nothing is tracked: one reading per punch.
 */
export const readPrecisePosition = (timeoutMs = 20_000) =>
  new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      reject({ code: 2 });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      ({ coords, timestamp }) =>
        resolve({
          latitude: coords.latitude,
          longitude: coords.longitude,
          accuracy: Math.max(0, Math.round(coords.accuracy ?? 0)),
          timestamp: Math.round(timestamp),
        }),
      reject,
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
    );
  });

/* ----------------------------------------------------------------- labels -- */

export const REGISTRATION_STATUS = {
  PENDING_APPROVAL: { label: 'Pending approval', color: 'warning' },
  APPROVED: { label: 'Approved', color: 'success' },
  REJECTED: { label: 'Rejected', color: 'error' },
  SUSPENDED: { label: 'Suspended', color: 'default' },
};

export const KIOSK_STATUS = {
  PENDING_ACTIVATION: { label: 'Awaiting activation', color: 'warning' },
  ACTIVE: { label: 'Active', color: 'success' },
  INACTIVE: { label: 'Inactive', color: 'default' },
  REVOKED: { label: 'Revoked', color: 'error' },
};

/** Failure codes as HR reads them in the Failed Verification Logs. */
export const FAILURE_REASONS = {
  FACE_UNAVAILABLE: 'Face service unavailable',
  CHALLENGE_INVALID: 'Expired or reused check',
  NO_FACE: 'No face detected',
  MULTIPLE_FACES: 'Multiple faces',
  FACE_TOO_SMALL: 'Face too far away',
  NOT_FRONTAL: 'Not facing the camera',
  LIVENESS_MOTION: 'Liveness: head turn not seen',
  SPOOF_SUSPECTED: 'Liveness: photo or screen suspected',
  IDENTITY_CHANGED: 'Face changed during capture',
  NO_LINKED_EMPLOYEE: 'Login not linked to employee',
  EMPLOYEE_CODE_MISMATCH: 'Employee ID mismatch',
  EMPLOYEE_INACTIVE: 'Employee not active',
  CONSENT_REQUIRED: 'No consent',
  ALREADY_REGISTERED: 'Already registered',
  DUPLICATE_FACE: 'Face registered to another employee',
  NOT_REGISTERED: 'Face not registered',
  PENDING_APPROVAL: 'Registration pending',
  REGISTRATION_REJECTED: 'Registration rejected',
  REGISTRATION_SUSPENDED: 'Registration suspended',
  FACE_MISMATCH: 'Face did not match',
  NOT_RECOGNISED: 'Face not recognised',
  LOW_CONFIDENCE: 'Low confidence match',
  LOCATION_REQUIRED: 'No location',
  LOCATION_INACCURATE: 'Location not accurate',
  LOCATION_STALE: 'Location out of date',
  LOCATION_SUSPICIOUS: 'Location could not be verified',
  OUTSIDE_RADIUS: 'Outside unit radius',
  UNIT_NOT_CONFIGURED: 'Unit not configured',
  UNIT_NOT_AUTHORISED: 'Unit not authorised',
  DAY_LOCKED: 'Day locked',
  DAY_CORRECTED: 'Day corrected by HR',
  DUPLICATE_PUNCH: 'Duplicate punch',
  KIOSK_UNAUTHORISED: 'Kiosk not registered',
  KIOSK_INACTIVE: 'Kiosk inactive',
  ERROR: 'Unexpected error',
};

export const failureLabel = (reason) => FAILURE_REASONS[reason] ?? reason ?? '—';

export const percent = (value) => (typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100)}%` : '—');

export default {
  FACE_CONSENT_VERSION,
  FACE_CONSENT_TEXT,
  STEP_PROMPTS,
  captureSchedule,
  captureDurationMs,
  stripDataUrl,
  cameraErrorMessage,
  locationErrorMessage,
  faceErrorMessage,
  readPrecisePosition,
  REGISTRATION_STATUS,
  KIOSK_STATUS,
  FAILURE_REASONS,
  failureLabel,
  percent,
};
