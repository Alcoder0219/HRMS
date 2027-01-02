import rateLimit from 'express-rate-limit';
import env from '../config/env.js';
import ApiError from '../utils/ApiError.js';

const base = {
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (_req, _res, next) => next(ApiError.tooManyRequests()),
};

/**
 * Broad ceiling applied to the whole API surface.
 *
 * Skipped in development. A screen here is not one request -- the dashboard
 * alone fans out to masters, employees, runs, loans, settlements and holidays
 * on every mount -- so a normal session plus a few HMR reloads burns a budget
 * sized for one-request-per-action traffic, and the whole app starts answering
 * 429 including the login it needs to recover. Throttling a single developer
 * hitting their own laptop protects nothing; the limiter is a production
 * control and stays fully armed there.
 */
export const apiLimiter = rateLimit({
  ...base,
  windowMs: env.rateLimit.windowMs,
  limit: env.rateLimit.max,
  skip: () => env.nodeEnv === 'development',
});

/**
 * Tighter budget for credential endpoints. Mounted on auth routes so password
 * guessing is throttled independently of ordinary API traffic.
 */
export const authLimiter = rateLimit({
  ...base,
  windowMs: env.auth.authRateLimitWindowMs,
  limit: env.auth.authRateLimitMax,
  // Only failures count, so a user signing in normally is never throttled
  // while a password-guessing run exhausts its budget quickly.
  skipSuccessfulRequests: true,
});

/**
 * The public asset QR page. Anyone may open it, so it has its own budget: a
 * person scanning stickers never comes near it, while a script walking random
 * tokens is stopped long before it could find one (a token is 144 random bits).
 */
export const publicQrLimiter = rateLimit({
  ...base,
  windowMs: 60 * 1000,
  limit: 60,
});

/**
 * Face captures (registration and punches). Each one runs the face engine, so
 * a person retrying normally never reaches this, while a loop is cut off.
 */
export const faceCaptureLimiter = rateLimit({
  ...base,
  windowMs: 60 * 1000,
  limit: env.face.captureRateLimitPerMinute,
});

/** A kiosk serves a queue of employees from one address. */
export const faceKioskLimiter = rateLimit({
  ...base,
  windowMs: 60 * 1000,
  limit: env.face.kioskRateLimitPerMinute,
});

/** Activation codes are short, so guesses are counted hard -- failures only. */
export const faceKioskActivationLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
});

export default apiLimiter;
