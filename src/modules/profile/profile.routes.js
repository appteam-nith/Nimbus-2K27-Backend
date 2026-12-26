import express from "express";

import { requireAuth } from "../../middleware/auth.middleware.js";
import {
    deleteMe,
    getMe,
    getMeMemberships,
    patchMe,
} from "./profile.controller.js";

const router = express.Router();

// All "me" routes derive the target user exclusively from req.user (never body/query/params).
router.use(requireAuth);

// Proposed endpoints — confirm final paths with the team and Member 10.
router.get("/me", getMe);
router.patch("/me", patchMe);
router.delete("/me", deleteMe);
router.get("/me/memberships", getMeMemberships);

export default router;
