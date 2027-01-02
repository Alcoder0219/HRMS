import asyncHandler from '../../utils/asyncHandler.js';
import ApiResponse from '../../utils/ApiResponse.js';
import verification from '../../services/face/faceVerification.service.js';
import faceAttendance from '../../services/face/faceAttendance.service.js';
import kiosks from '../../services/face/faceKiosk.service.js';
import engine from '../../services/face/faceEngine.service.js';
import { toFrames } from './face.controller.js';

/**
 * The kiosk device side. No employee signs in here: the kiosk proves itself
 * with its device credential (middlewares/faceKiosk.js sets `req.kiosk`), and
 * the person in front of it is identified by face.
 */

const noStore = (res) => res.setHeader('Cache-Control', 'no-store');

export const activate = asyncHandler(async (req, res) => {
  noStore(res);
  return ApiResponse.ok(res, await kiosks.activateDevice(req.body, req), 'Kiosk activated');
});

export const session = asyncHandler(async (req, res) => {
  noStore(res);
  engine.preload();
  const state = engine.availability();
  return ApiResponse.ok(res, { ...(await kiosks.kioskSession(req.kiosk)), available: state.available, unavailableReason: state.reason });
});

export const challenge = asyncHandler(async (req, res) => {
  noStore(res);
  engine.assertAvailable();
  engine.preload();
  return ApiResponse.ok(res, await verification.createChallenge({ purpose: 'ATTEND', subject: `kiosk:${req.kiosk._id}` }));
});

export const punch = asyncHandler(async (req, res) => {
  noStore(res);
  const result = await faceAttendance.markKiosk({ ...req.body, frames: toFrames(req.body.frames) }, req.kiosk, req);
  return ApiResponse.created(res, result, `Attendance ${result.punchType === 'IN' ? 'check-in' : 'check-out'} recorded`);
});

/** The device signs itself out; HR issues a new activation code to bring it back. */
export const signOut = asyncHandler(async (req, res) => {
  noStore(res);
  return ApiResponse.ok(res, await kiosks.signOutDevice(req.kiosk, req.body, req), 'Device signed out');
});

export default { activate, session, challenge, punch, signOut };
