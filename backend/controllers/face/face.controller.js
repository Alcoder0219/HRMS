import asyncHandler from '../../utils/asyncHandler.js';
import ApiResponse from '../../utils/ApiResponse.js';
import verification from '../../services/face/faceVerification.service.js';
import faceAttendance from '../../services/face/faceAttendance.service.js';
import registration from '../../services/face/faceRegistration.service.js';
import kiosks from '../../services/face/faceKiosk.service.js';
import attempts from '../../services/face/faceAttempt.service.js';
import engine from '../../services/face/faceEngine.service.js';

/**
 * Face recognition attendance -- the signed-in side (employees and HR).
 * Kiosk devices are served by controllers/face/faceKioskDevice.controller.js.
 */

/** Captured frames arrive base64; the engine works on bytes. */
export const toFrames = (frames = []) => frames.map(({ step, image }) => ({ step, image: Buffer.from(image, 'base64') }));

const query = (req) => req.validatedQuery ?? req.query;

const paginated = (res, { items, total, page, limit }) => ApiResponse.paginated(res, items, { page, limit, total });

/* ------------------------------------------------------------ employee -- */

// Opening a face screen starts loading the models on this instance, so a new
// instance is ready by the time the capture (several seconds) arrives.
export const myStatus = asyncHandler(async (req, res) => {
  engine.preload();
  return ApiResponse.ok(res, await faceAttendance.myStatus(req));
});

export const challenge = asyncHandler(async (req, res) => {
  engine.assertAvailable();
  engine.preload();
  return ApiResponse.ok(res, await verification.createChallenge({ purpose: req.body.purpose, subject: `user:${req.user.id}` }));
});

export const selfRegister = asyncHandler(async (req, res) =>
  ApiResponse.created(
    res,
    await registration.selfRegister({ ...req.body, frames: toFrames(req.body.frames) }, req),
    'Face registered. It will be usable once HR approves it.',
  ),
);

export const punch = asyncHandler(async (req, res) => {
  const result = await faceAttendance.markMobile({ ...req.body, frames: toFrames(req.body.frames) }, req);
  return ApiResponse.created(res, result, `Attendance ${result.punchType === 'IN' ? 'check-in' : 'check-out'} recorded`);
});

/* ------------------------------------------------------- administration -- */

export const assistedRegister = asyncHandler(async (req, res) =>
  ApiResponse.created(
    res,
    await registration.assistedRegister({ ...req.body, frames: toFrames(req.body.frames) }, req),
    'Face registered and sent for approval',
  ),
);

export const listRegistrations = asyncHandler(async (req, res) => paginated(res, await registration.listRegistrations(query(req), req)));

export const registrationCounts = asyncHandler(async (req, res) => ApiResponse.ok(res, await registration.registrationCounts(req)));

export const reviewPhoto = asyncHandler(async (req, res) => {
  const photo = await registration.reviewPhoto(req.params.id, req);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'no-store');
  return res.send(photo);
});

const review = (action, message) =>
  asyncHandler(async (req, res) => ApiResponse.ok(res, await registration[action](req.params.id, req.body ?? {}, req), message));

export const approve = review('approve', 'Face registration approved');
export const reject = review('reject', 'Face registration rejected');
export const suspend = review('suspend', 'Face attendance suspended');
export const reactivate = review('reactivate', 'Face attendance reactivated');
export const requestReRegistration = review('requestReRegistration', 'Re-registration requested');
export const removeRegistration = review('removeRegistration', 'Face data deleted');

export const listKiosks = asyncHandler(async (req, res) => paginated(res, await kiosks.listKiosks(query(req), req)));
export const createKiosk = asyncHandler(async (req, res) => ApiResponse.created(res, await kiosks.createKiosk(req.body, req), 'Kiosk registered'));
export const updateKiosk = asyncHandler(async (req, res) => ApiResponse.ok(res, await kiosks.updateKiosk(req.params.id, req.body, req), 'Kiosk updated'));
export const newActivationCode = asyncHandler(async (req, res) =>
  ApiResponse.ok(res, await kiosks.newActivationCode(req.params.id, req), 'New activation code issued'),
);
export const deactivateKiosk = asyncHandler(async (req, res) => ApiResponse.ok(res, await kiosks.deactivateKiosk(req.params.id, req), 'Kiosk deactivated'));
export const reactivateKiosk = asyncHandler(async (req, res) => ApiResponse.ok(res, await kiosks.reactivateKiosk(req.params.id, req), 'Kiosk reactivated'));
export const revokeKiosk = asyncHandler(async (req, res) => ApiResponse.ok(res, await kiosks.revokeKiosk(req.params.id, req), 'Kiosk revoked'));
export const kioskActivity = asyncHandler(async (req, res) => ApiResponse.ok(res, await kiosks.kioskActivity(req.params.id, query(req), req)));

export const history = asyncHandler(async (req, res) => paginated(res, await attempts.listHistory(query(req), req)));
export const failures = asyncHandler(async (req, res) => paginated(res, await attempts.listFailures(query(req), req)));

export default {
  myStatus,
  challenge,
  selfRegister,
  punch,
  assistedRegister,
  listRegistrations,
  registrationCounts,
  reviewPhoto,
  approve,
  reject,
  suspend,
  reactivate,
  requestReRegistration,
  removeRegistration,
  listKiosks,
  createKiosk,
  updateKiosk,
  newActivationCode,
  deactivateKiosk,
  reactivateKiosk,
  revokeKiosk,
  kioskActivity,
  history,
  failures,
};
