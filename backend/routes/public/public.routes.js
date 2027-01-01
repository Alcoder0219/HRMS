import { Router } from 'express';

import { publicQrLimiter } from '../../middlewares/rateLimiter.js';
import assetVerifyController from '../../controllers/public/assetVerify.controller.js';

const router = Router();

/**
 * Public, read-only routes -- no session. Mounted ahead of the authenticated
 * wall in routes/index.js, so each one here is reachable by anyone and must
 * return only what is meant for anyone.
 */

// A scanned asset QR sticker. The token is checked by the service, which
// answers one not-found for every token it does not recognise.
router.get('/assets/verify/:token', publicQrLimiter, assetVerifyController.verifyAsset);

export default router;
