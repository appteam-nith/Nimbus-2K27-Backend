import express from "express";
import { requireAuth, requireRole } from "../middleware/auth.middleware.js";
import {
  getUserPoints,
  listUsers,
  updateUserRole,
  updateUserStatus,
} from "../controllers/adminUsers.controller.js";

const router = express.Router();

// Mounted at /api/v1/admin/users
router.get("/", requireAuth, requireRole("ADMIN"), listUsers);
router.get("/:userId/points", requireAuth, requireRole("ADMIN"), getUserPoints);
router.patch("/:userId/role", requireAuth, requireRole("ADMIN"), updateUserRole);
router.patch("/:userId/status", requireAuth, requireRole("ADMIN"), updateUserStatus);

export default router;
