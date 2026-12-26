import express from "express";
import { prisma } from "../lib/prisma.js";

const router = express.Router();

// Answers 503 when the database is unreachable, so a deploy or container check notices.
router.get("/", async (req, res) => {
    try {
        await prisma.$queryRaw`SELECT 1`;
        res.status(200).json({
            success: true,
            message: "Nimbus backend is healthy!",
            timestamp: new Date()
        });
    } catch (err) {
        console.error("Health check failed:", err.message);
        res.status(503).json({
            success: false,
            code: "DATABASE_UNAVAILABLE",
            message: "Database is not reachable"
        });
    }
});

export default router;
