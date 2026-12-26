import express from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
  presenterCodeRateLimiter,
  presenterSessionRateLimiter,
  scanIpRateLimiter,
  scanUserRateLimiter,
} from "../middleware/rateLimit.middleware.js";
import {
  exportEventAttendanceCsv,
  getActiveSession,
  getAttendanceCount,
  getCode,
  getEventAttendees,
  renderQr,
  revokeSession,
  scan,
  startSession,
} from "../controllers/qr.controller.js";

// Mounted at /api/v1 (see server.js), so the full paths are:
//   POST /api/v1/events/:eventId/qr-sessions         start a session (organizer / admin)
//   GET  /api/v1/events/:eventId/qr-sessions/active  resume active session (organizer / admin)
//   GET  /api/v1/events/:eventId/attendance/count    live attendance count (organizer / admin)
//   GET  /api/v1/events/:eventId/attendance          attendees + points list (organizer / admin)
//   GET  /api/v1/qr-sessions/:sessionId/code         presenter screen: current + next code + live count
//   POST /api/v1/qr-sessions/:sessionId/revoke       stop a session (organizer / admin)
//   POST /api/v1/attendance/scan                     student scan (any signed-in user)
const router = express.Router();

// requireAuth is attached per route, NOT with router.use(): this router is
// mounted at /api/v1, so a router-level guard would also run for every other
// /api/v1 path that reaches it (public leaderboards, unknown URLs -> 401 not 404).
router.post(
  "/events/:eventId/qr-sessions",
  requireAuth,
  presenterSessionRateLimiter,
  startSession
);
router.get(
  "/events/:eventId/qr-sessions/active",
  requireAuth,
  presenterCodeRateLimiter,
  getActiveSession
);
router.get(
  "/events/:eventId/attendance/count",
  requireAuth,
  presenterCodeRateLimiter,
  getAttendanceCount
);
router.get("/events/:eventId/attendance", requireAuth, getEventAttendees);
router.get(
  "/events/:eventId/attendance/export",
  requireAuth,
  presenterSessionRateLimiter,
  exportEventAttendanceCsv
);

router.get(
  "/qr-sessions/:sessionId/code",
  requireAuth,
  presenterCodeRateLimiter,
  getCode
);
router.post(
  "/qr-sessions/:sessionId/revoke",
  requireAuth,
  presenterSessionRateLimiter,
  revokeSession
);
router.post(
  "/attendance/scan",
  requireAuth,
  scanUserRateLimiter,
  scanIpRateLimiter,
  scan
);
router.get("/qr/render", requireAuth, renderQr);

export default router;
