import express from "express";
import {
  optionalAuth,
  requireAuth,
  requireRole,
} from "../middleware/auth.middleware.js";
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

const router = express.Router();

// Students are ranked by points (GET /students); clubs are ranked by admins.
// Club points are hidden and disabled even for admins; admins rank clubs manually
// by moving them up/down or setting their order.
router.get("/clubs", optionalAuth, getClubsLeaderboard);
router.post("/clubs", requireAuth, requireRole("ADMIN"), addClub);
router.put("/clubs/order", requireAuth, requireRole("ADMIN"), reorderClubs);
router.put("/clubs/tie-order", requireAuth, requireRole("ADMIN"), reorderTiedClubs);
router.get("/clubs/audit", requireAuth, requireRole("ADMIN"), getAuditHistory);
router.patch("/clubs/:clubId/move", requireAuth, requireRole("ADMIN"), moveClub);
router.delete("/clubs/:clubId", requireAuth, requireRole("ADMIN"), removeClub);
router.get("/students", requireAuth, getStudentsLeaderboard);

export default router;
