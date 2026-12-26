import { prisma } from "../../lib/prisma.js";
import { getUserTotalPoints } from "../../services/points.service.js";
import { AppError, DEFAULT_ATTENDANCE_LIMIT } from "./profile.validation.js";

/**
 * Integration bridge for data owned by Members 7 (Attendance) and 8 (Points).
 *
 * Keep all calls to PointsLedger and Attendance isolated in this file so
 * Members 7 and 8 can swap in their service functions later without touching
 * profile.controller.js or profile.routes.js.
 */

/**
 * Return the signed-in user's total personal points balance.
 *
 * @param {string} userId - Authenticated user UUID (from req.user.id)
 * @param {import("../../generated/prisma/client.js").PrismaClient} [client]
 * @returns {Promise<number>}
 */
export async function getTotalPointsForUser(userId, client = prisma) {
    return getUserTotalPoints(userId, client);
}

/**
 * Return how many events the user has attended in total (the history is paged).
 *
 * @param {string} userId - Authenticated user UUID (from req.user.id)
 * @param {import("../../generated/prisma/client.js").PrismaClient} [client]
 * @returns {Promise<number>}
 */
export async function getAttendedCountForUser(userId, client = prisma) {
    return client.attendance.count({ where: { userId } });
}

/**
 * Return the signed-in user's recent attendance history joined with event info.
 * Ordered newest first (markedAt desc, id desc) with keyset cursor pagination.
 *
 * @param {string} userId - Authenticated user UUID (from req.user.id)
 * @param {{ limit?: number, cursor?: string | null }} [options]
 * @param {import("../../generated/prisma/client.js").PrismaClient} [client]
 * @returns {Promise<{ items: Array<object>, nextCursor: string | null }>}
 */
export async function getAttendanceHistoryForUser(
    userId,
    { limit = DEFAULT_ATTENDANCE_LIMIT, cursor = null } = {},
    client = prisma
) {
    // TODO (Member 7): Replace this temporary Prisma query with Member 7's
    // attendance history service method once it is implemented.
    let where = { userId };

    if (cursor) {
        // Scope the cursor lookup to the same userId so one user cannot probe
        // another user's attendance record IDs.
        const anchor = await client.attendance.findFirst({
            where: { id: cursor, userId },
            select: { id: true, markedAt: true },
        });

        if (!anchor) {
            throw new AppError(400, "Invalid attendance cursor", [
                { field: "cursor", message: "Cursor does not match any attendance record" },
            ]);
        }

        where = {
            userId,
            OR: [
                { markedAt: { lt: anchor.markedAt } },
                { markedAt: anchor.markedAt, id: { lt: anchor.id } },
            ],
        };
    }

    const rows = await client.attendance.findMany({
        where,
        orderBy: [{ markedAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        select: {
            id: true,
            markedAt: true,
            event: {
                select: {
                    id: true,
                    title: true,
                    type: true,
                    venue: true,
                    startTime: true,
                    endTime: true,
                    status: true,
                    club: {
                        select: {
                            id: true,
                            name: true,
                        },
                    },
                },
            },
        },
    });

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? pageRows[pageRows.length - 1].id : null;

    return {
        items: pageRows.map((row) => ({
            id: row.id,
            markedAt: row.markedAt,
            event: {
                id: row.event.id,
                title: row.event.title,
                type: row.event.type,
                venue: row.event.venue,
                startTime: row.event.startTime,
                endTime: row.event.endTime,
                status: row.event.status,
                club: row.event.club,
            },
        })),
        nextCursor,
    };
}
