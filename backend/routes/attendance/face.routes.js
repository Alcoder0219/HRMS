import { Router } from 'express';

import controller from '../../controllers/face/face.controller.js';
import validate from '../../middlewares/validate.js';
import { requirePermission } from '../../middlewares/authorize.js';
import { faceCaptureLimiter } from '../../middlewares/rateLimiter.js';
import { ACTIONS } from '../../utils/constants.js';
import schemas from '../../validators/attendance/face.validator.js';

const router = Router();

/**
 * Face recognition attendance: /attendance/face/...
 *
 * Mounted inside the attendance router, so RESOURCES.ATTENDANCE is bound and
 * the session is required. Registering one's own face needs attendance:create;
 * marking one's own face attendance needs attendance:read (see below).
 *
 * Administration (approvals, assisted registration, kiosks, failure logs)
 * requires BOTH attendance:approve and attendance:update: HR and company
 * administrators. A line manager, who can approve attendance but not edit it,
 * does not handle biometric data.
 */
const admin = [requirePermission(ACTIONS.APPROVE), requirePermission(ACTIONS.UPDATE)];

/* ------------------------------------------------------------ employee -- */

/**
 * Marking one's own face attendance needs only attendance:read, so every role
 * that can see attendance can punch from the Attendance Punch menu. The punch
 * is always for the caller's own linked employee -- the body cannot name
 * anyone -- so it grants nothing over other people's records. Registering a
 * face stays on attendance:create.
 */
const challengePermission = (req, res, next) =>
  requirePermission(req.body?.purpose === 'REGISTER' ? ACTIONS.CREATE : ACTIONS.READ)(req, res, next);

router.get('/me', requirePermission(ACTIONS.READ), controller.myStatus);
router.post('/challenge', challengePermission, validate(schemas.challengeSchema), controller.challenge);
router.post(
  '/register',
  requirePermission(ACTIONS.CREATE),
  faceCaptureLimiter,
  validate(schemas.selfRegisterSchema),
  controller.selfRegister,
);
router.post('/punch', requirePermission(ACTIONS.READ), faceCaptureLimiter, validate(schemas.mobilePunchSchema), controller.punch);

// Own history for a self-service role; wider roles see their scope and units.
router.get('/history', requirePermission(ACTIONS.READ), validate(schemas.listAttemptsSchema), controller.history);

/* ------------------------------------------------------- registrations -- */

router.post('/registrations/assisted', admin, faceCaptureLimiter, validate(schemas.assistedRegisterSchema), controller.assistedRegister);
router.get('/registrations', admin, validate(schemas.listRegistrationsSchema), controller.listRegistrations);
router.get('/registrations/counts', admin, controller.registrationCounts);
router.get('/registrations/:id/photo', admin, validate(schemas.idSchema), controller.reviewPhoto);
router.post('/registrations/:id/approve', admin, validate(schemas.reviewSchema), controller.approve);
router.post('/registrations/:id/reject', admin, validate(schemas.reasonedReviewSchema), controller.reject);
router.post('/registrations/:id/suspend', admin, validate(schemas.reasonedReviewSchema), controller.suspend);
router.post('/registrations/:id/reactivate', admin, validate(schemas.reviewSchema), controller.reactivate);
router.post('/registrations/:id/re-register', admin, validate(schemas.reasonedReviewSchema), controller.requestReRegistration);
router.delete('/registrations/:id', admin, validate(schemas.reviewSchema), controller.removeRegistration);

/* ---------------------------------------------------------------- kiosks -- */

router.get('/kiosks', admin, validate(schemas.listKiosksSchema), controller.listKiosks);
router.post('/kiosks', admin, validate(schemas.createKioskSchema), controller.createKiosk);
router.patch('/kiosks/:id', admin, validate(schemas.updateKioskSchema), controller.updateKiosk);
router.post('/kiosks/:id/activation-code', admin, validate(schemas.idSchema), controller.newActivationCode);
router.post('/kiosks/:id/deactivate', admin, validate(schemas.idSchema), controller.deactivateKiosk);
router.post('/kiosks/:id/reactivate', admin, validate(schemas.idSchema), controller.reactivateKiosk);
router.post('/kiosks/:id/revoke', admin, validate(schemas.idSchema), controller.revokeKiosk);
router.get('/kiosks/:id/activity', admin, validate(schemas.kioskActivitySchema), controller.kioskActivity);

/* ------------------------------------------------------------------ logs -- */

router.get('/failures', admin, validate(schemas.listAttemptsSchema), controller.failures);

export default router;
