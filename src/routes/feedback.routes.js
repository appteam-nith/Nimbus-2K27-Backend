import express from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { feedbackRateLimiter } from "../middleware/rateLimit.middleware.js";
import { listPendingFeedback } from "../controllers/feedback.controller.js";

const router = express.Router();

// Mounted at /api/v1/feedback
router.get("/pending", requireAuth, feedbackRateLimiter, listPendingFeedback);

export default router;
