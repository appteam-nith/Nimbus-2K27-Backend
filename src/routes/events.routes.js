import express from "express";
import { optionalAuth, requireAuth, requireRole } from "../middleware/auth.middleware.js";
import {
  apiRateLimiter,
  feedbackRateLimiter,
  pictureRateLimiter,
  publicRateLimiter,
} from "../middleware/rateLimit.middleware.js";
import { getEventById, listEvents } from "../controllers/events.controller.js";
import { getPoster, removePoster, setPoster } from "../controllers/eventPosters.controller.js";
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
import { MAX_POSTER_BYTES } from "../validators/poster.validator.js";

const router = express.Router();

// The services also check that this organizer manages the event.
const staff = [requireAuth, requireRole("ORGANIZER", "ADMIN"), apiRateLimiter];

// Member 6 — Admin / Organizer Event Management (placed before /:id)
router.get("/manage", staff, listManageableEvents);
router.post("/", staff, createEvent);
router.patch("/:id", staff, updateEvent);
router.post("/:id/publish", staff, publishEvent);
router.post("/:id/cancel", staff, cancelEvent);
router.post("/:id/organizers", staff, assignOrganizer);
router.delete("/:id/organizers/:userId", staff, removeOrganizer);
router.put(
  "/:id/poster",
  staff,
  express.raw({ type: ["image/jpeg", "image/png"], limit: MAX_POSTER_BYTES }),
  setPoster
);
router.delete("/:id/poster", staff, removePoster);
router.post("/:id/feedback", requireAuth, feedbackRateLimiter, submitFeedback);

// Member 5 — Student-facing read routes
router.get("/", optionalAuth, publicRateLimiter, listEvents);
router.get("/:id/poster", pictureRateLimiter, getPoster);
router.get("/:id", optionalAuth, publicRateLimiter, getEventById);

export default router;
