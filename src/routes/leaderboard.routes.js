import express from "express";
import {
  optionalAuth,
  requireAuth,
  requireRole,
} from "../middleware/auth.middleware.js";
import {
  apiRateLimiter,
  pictureRateLimiter,
  publicRateLimiter,
  studentsBoardRateLimiter,
} from "../middleware/rateLimit.middleware.js";
import {
  addClub,
  getAuditHistory,
  getClubsLeaderboard,
  getStudentsLeaderboard,
  moveClub,
  removeClub,
  reorderClubs,
  reorderTiedClubs,
} from "../controllers/leaderboard.controller.js";
import { getLogo, removeLogo, setLogo } from "../controllers/clubLogos.controller.js";
import { MAX_LOGO_BYTES } from "../validators/clubLogo.validator.js";

const router = express.Router();

// Students are ranked by points (GET /students); clubs are ranked by admins.
// Club points are hidden and disabled even for admins; admins rank clubs manually
// by moving them up/down or setting their order.
router.get("/clubs", optionalAuth, publicRateLimiter, getClubsLeaderboard);
router.post("/clubs", requireAuth, requireRole("ADMIN"), apiRateLimiter, addClub);
router.put("/clubs/order", requireAuth, requireRole("ADMIN"), apiRateLimiter, reorderClubs);
router.put("/clubs/tie-order", requireAuth, requireRole("ADMIN"), apiRateLimiter, reorderTiedClubs);
router.get("/clubs/audit", requireAuth, requireRole("ADMIN"), apiRateLimiter, getAuditHistory);
router.patch("/clubs/:clubId/move", requireAuth, requireRole("ADMIN"), apiRateLimiter, moveClub);
router.delete("/clubs/:clubId", requireAuth, requireRole("ADMIN"), apiRateLimiter, removeClub);

// The service also checks that the organizer leads this club.
const staff = [requireAuth, requireRole("ORGANIZER", "ADMIN"), apiRateLimiter];
router.get("/clubs/:clubId/logo", pictureRateLimiter, getLogo);
router.put(
  "/clubs/:clubId/logo",
  staff,
  express.raw({ type: "image/png", limit: MAX_LOGO_BYTES }),
  setLogo
);
router.delete("/clubs/:clubId/logo", staff, removeLogo);

router.get("/students", requireAuth, studentsBoardRateLimiter, getStudentsLeaderboard);

export default router;
