import express from "express";
import { requireAuth, requireRole } from "../middleware/auth.middleware.js";
import {
  declareResults,
  getMyPoints,
  getResults,
  reverseEntry,
  reviseResults,
} from "../controllers/points.controller.js";

const router = express.Router();

router.get("/me", requireAuth, getMyPoints);
router.get(
  "/events/:eventId/results",
  requireAuth,
  requireRole("ADMIN", "ORGANIZER"),
  getResults
);
router.post(
  "/events/:eventId/results",
  requireAuth,
  requireRole("ADMIN", "ORGANIZER"),
  declareResults
);
router.put(
  "/events/:eventId/results",
  requireAuth,
  requireRole("ADMIN", "ORGANIZER"),
  reviseResults
);
router.post("/:entryId/reverse", requireAuth, requireRole("ADMIN"), reverseEntry);

export default router;
