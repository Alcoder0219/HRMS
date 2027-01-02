import { Router } from 'express';

import controller from '../../controllers/face/faceKioskDevice.controller.js';
import authenticateKiosk from '../../middlewares/faceKiosk.js';
import validate from '../../middlewares/validate.js';
import { faceKioskActivationLimiter, faceKioskLimiter } from '../../middlewares/rateLimiter.js';
import schemas from '../../validators/attendance/face.validator.js';

const router = Router();

/**
 * Face attendance kiosk devices: /face-kiosk/...
 *
 * Mounted ahead of the session wall -- nobody signs in at a kiosk. Every route
 * but activation requires the kiosk's own device credential instead, and the
 * unit a punch belongs to comes only from that credential's kiosk record.
 */

router.post('/activate', faceKioskActivationLimiter, validate(schemas.activateKioskSchema), controller.activate);

router.use(faceKioskLimiter, authenticateKiosk);

router.get('/session', controller.session);
router.post('/challenge', validate(schemas.kioskChallengeSchema), controller.challenge);
router.post('/punch', validate(schemas.kioskPunchSchema), controller.punch);
router.post('/sign-out', validate(schemas.kioskSignOutSchema), controller.signOut);

export default router;
