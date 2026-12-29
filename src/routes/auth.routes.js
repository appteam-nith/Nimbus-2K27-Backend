import express from "express";
import { getDb } from "../lib/db.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
  apiRateLimiter,
  createRateLimiter,
  getClientIp,
  readPositiveLimit,
} from "../middleware/rateLimit.middleware.js";
import {
  checkEmail,
  googleLogin,
  login,
  logout,
  logoutAll,
  me,
  refresh,
  register,
  verifyEmail,
  resendVerification,
  forgotPassword,
  resetPassword,
  changePassword,
} from "../controllers/auth.controller.js";
import { getAuthConfig } from "../config/auth.config.js";
import { DEVICE_TOKEN_HEADER, readDeviceToken } from "../utils/deviceToken.js";

const router = express.Router();

const authRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: readPositiveLimit(process.env.AUTH_IP_RATE_LIMIT, 120),
  keyGenerator: (req) => `auth:ip:${getClientIp(req)}`,
  message: "Too many authentication requests. Please wait a minute.",
});

const refreshRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: readPositiveLimit(process.env.REFRESH_IP_RATE_LIMIT, 300),
  keyGenerator: (req) => `refresh:ip:${getClientIp(req)}`,
  message: "Too many token refresh requests. Please wait a minute.",
});

const logoutRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: readPositiveLimit(process.env.REFRESH_IP_RATE_LIMIT, 300),
  keyGenerator: (req) => `logout:ip:${getClientIp(req)}`,
});

// Brute-force guards, on top of the per-IP limit above. Only failures count.
const emailKey = (req) =>
  typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 254) : "";

/**
 * Finds out whether this device has signed in to this account before (see
 * utils/deviceToken.js). Only a genuine token leads to a look at the database.
 */
async function findKnownDevice(req, _res, next) {
  const email = emailKey(req);
  const version = readDeviceToken(
    req.get(DEVICE_TOKEN_HEADER),
    email,
    getAuthConfig().deviceTokenSecret
  );
  if (version !== null) {
    try {
      const db = await getDb();
      const user = await db.user.findUnique({ where: { email }, select: { tokenVersion: true } });
      req.knownDevice = user?.tokenVersion === version;
    } catch (err) {
      return next(err);
    }
  }
  return next();
}

const isKnownDevice = (req) => req.knownDevice === true;

const failures = (options) =>
  createRateLimiter({
    windowMs: 15 * 60_000,
    max: 10,
    message: "Too many failed attempts. Try again in 15 minutes.",
    ...options,
  });

const wrongPassword = (res) => res.statusCode === 401;
const wrongCode = (res) => res.statusCode === 400;

const emailLoginRateLimiter = [
  findKnownDevice,
  // Per email and source.
  failures({
    countIf: wrongPassword,
    skip: isKnownDevice,
    keyGenerator: (req) => `login:${emailKey(req)}:${getClientIp(req)}`,
  }),
  // Per email across all sources, against guessing spread over many addresses.
  // Strangers can fill this, so the owner's known devices are not subject to it.
  failures({
    windowMs: 60 * 60_000,
    max: 100,
    countIf: wrongPassword,
    skip: isKnownDevice,
    keyGenerator: (req) => `login:${emailKey(req)}`,
    message: "Too many failed attempts. Reset your password to sign in now, or try later.",
  }),
  // Known devices have their own budget, which strangers cannot touch.
  failures({
    countIf: wrongPassword,
    skip: (req) => !isKnownDevice(req),
    keyGenerator: (req) => `login-known:${emailKey(req)}`,
  }),
];

// No per-email cap here: codes are 8 characters (32^8 values), too many to guess, and a
// cap would let strangers block the owner's verification or password reset.
const codeRateLimiter = failures({
  countIf: wrongCode,
  keyGenerator: (req) => `code:${emailKey(req)}:${getClientIp(req)}`,
});

// Email sign-in (primary). Google stays available but answers 503 until GOOGLE_CLIENT_IDS is set.
router.post("/register", authRateLimiter, register);
router.post("/login", authRateLimiter, emailLoginRateLimiter, login);
router.post("/verify-email", authRateLimiter, codeRateLimiter, verifyEmail);
router.post("/resend-verification", authRateLimiter, resendVerification);
router.post("/forgot-password", authRateLimiter, forgotPassword);
router.post("/reset-password", authRateLimiter, codeRateLimiter, resetPassword);
router.post("/change-password", authRateLimiter, requireAuth, changePassword);
router.post("/check-email", authRateLimiter, checkEmail);
router.post("/google", authRateLimiter, googleLogin);
router.post("/refresh", refreshRateLimiter, refresh);
router.post("/logout", logoutRateLimiter, logout);
router.post("/logout-all", requireAuth, apiRateLimiter, logoutAll);
router.get("/me", requireAuth, apiRateLimiter, me);

export default router;
