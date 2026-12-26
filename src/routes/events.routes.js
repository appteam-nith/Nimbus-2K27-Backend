import express from "express";
import { optionalAuth, requireAuth, requireRole } from "../middleware/auth.middleware.js";
import { feedbackRateLimiter } from "../middleware/rateLimit.middleware.js";
import { getEventById, listEvents } from "../controllers/events.controller.js";
import { submitFeedback } from "../controllers/feedback.controller.js";
import {
  assignOrganizer,
  cancelEvent,
  createEvent,
  listManageableEvents,
  publishEvent,
  removeOrganizer,
  updateEvent,
} from "../controllers/adminEvents.controller.js";

const router = express.Router();

// Member 6 — Admin / Organizer Event Management (placed before /:id)
router.get(
  "/manage",
  requireAuth,
  requireRole("ORGANIZER", "ADMIN"),
  listManageableEvents
);
router.post("/", requireAuth, requireRole("ORGANIZER", "ADMIN"), createEvent);
router.patch("/:id", requireAuth, updateEvent);
router.post("/:id/publish", requireAuth, publishEvent);
router.post("/:id/cancel", requireAuth, cancelEvent);
router.post("/:id/organizers", requireAuth, assignOrganizer);
router.delete("/:id/organizers/:userId", requireAuth, removeOrganizer);
router.post("/:id/feedback", requireAuth, feedbackRateLimiter, submitFeedback);

// Member 5 — Student-facing read routes
router.get("/", optionalAuth, listEvents);
router.get("/:id", optionalAuth, getEventById);

export default router;
