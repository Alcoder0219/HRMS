import kiosks from '../services/face/faceKiosk.service.js';

/**
 * Authenticates a face attendance kiosk by its device credential
 * (`X-Face-Kiosk: <kioskId>.<secret>`) and sets `req.kiosk`. This is the only
 * thing that decides which unit a kiosk punch belongs to.
 */
const authenticateKiosk = async (req, _res, next) => {
  try {
    req.kiosk = await kiosks.authenticateDevice(req.get('X-Face-Kiosk'), req);
    return next();
  } catch (error) {
    return next(error);
  }
};

export default authenticateKiosk;
