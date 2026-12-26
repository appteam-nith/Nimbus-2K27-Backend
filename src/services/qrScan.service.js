import { getQrConfig } from "../config/qr.config.js";
import { qrError } from "../utils/qrError.js";
import { hashDeviceId, verifyCode } from "../utils/qrToken.js";
import { awardAttendancePoints } from "./points.service.js";

/**
 * Lazily resolves the shared Prisma client so unit tests can inject a mock
 * without requiring generated Prisma artifacts on disk.
 */
async function defaultGetDb() {
  const mod = await import("../lib/prisma.js");
  return mod.prisma;
}

/**
 * Determines whether a Prisma P2002 unique violation came from the device guard
 * or the per-user duplicate attendance guard.
 */
async function resolveUniqueConflictError(db, err, { eventId, userId, deviceHash }) {
  const target = err?.meta?.target;
  const targetStr = Array.isArray(target) ? target.join(",") : String(target ?? "");
  if (targetStr.includes("device_hash") || targetStr.includes("deviceHash")) {
    return qrError("DEVICE_ALREADY_USED");
  }
  if (targetStr.includes("user_id") || targetStr.includes("userId")) {
    return qrError("ALREADY_MARKED");
  }

  // Fallback when the adapter/mock omits meta.target: inspect which constraint collided.
  if (db.attendance?.findUnique) {
    const sameUser = await db.attendance.findUnique({
      where: { eventId_userId: { eventId, userId } },
      select: { id: true },
    });
    if (sameUser) return qrError("ALREADY_MARKED");
  }

  if (deviceHash && db.attendance?.findFirst) {
    const sameDevice = await db.attendance.findFirst({
      where: { eventId, deviceHash },
      select: { id: true },
    });
    if (sameDevice) return qrError("DEVICE_ALREADY_USED");
  }

  return qrError("ALREADY_MARKED");
}

/**
 * Scan-side service: validates a scanned QR payload, enforces single attendance
 * per user and per device (when deviceId is supplied), and awards event points
 * atomically inside the same database transaction.
 *
 * Check order (the first failure wins):
 *   1. user / required device check -> UNAUTHENTICATED / DEVICE_ID_REQUIRED
 *   2. payload integrity            -> INVALID_QR
 *   3. code time window + grace     -> QR_CODE_EXPIRED
 *   4. active user status           -> UNAUTHENTICATED / USER_INACTIVE
 *   5. session exists               -> INVALID_QR
 *   6. session revoked / ended      -> QR_SESSION_REVOKED / QR_SESSION_EXPIRED
 *   7. session is for another event -> WRONG_EVENT (only when eventId is sent)
 *   8. event cancelled / unpublished-> EVENT_CANCELLED / EVENT_NOT_PUBLISHED
 *   9. already marked               -> ALREADY_MARKED
 *  10. attendance window            -> ATTENDANCE_NOT_OPEN_YET / ATTENDANCE_CLOSED
 *  11. same-device proxy check      -> DEVICE_ALREADY_USED
 *  12. atomic insert + points award (unique constraints guard against races)
 *
 * @param {{
 *   getDb?: () => Promise<any>,
 *   now?: () => Date,
 *   getConfig?: () => ReturnType<typeof getQrConfig>,
 *   onAttendanceRecorded?: (tx: any, ctx: { attendance: any, userId: string, eventId: string, event?: any }) => Promise<any>,
 * }} [deps]
 */
export function createQrScanService({
  getDb = defaultGetDb,
  now = () => new Date(),
  getConfig = getQrConfig,
  onAttendanceRecorded,
} = {}) {
  return {
    /**
     * @param {{ payload: string, userId: string | null | undefined, deviceId?: string | null, eventId?: string | null }} input
     * `eventId` is the event the student opened; leave it out to accept any event's code.
     */
    async scan({ payload, userId, deviceId = null, eventId = null }) {
      if (!userId) throw qrError("UNAUTHENTICATED");

      const config = getConfig();
      if (config.requireDeviceId && !deviceId) {
        throw qrError("DEVICE_ID_REQUIRED");
      }

      const currentTime = now();

      const verified = verifyCode({
        secret: config.secret,
        payload,
        nowMs: currentTime.getTime(),
        rotationMs: config.rotationMs,
        graceMs: config.graceMs,
      });

      if (!verified.ok) {
        throw qrError(
          verified.reason === "EXPIRED" ? "QR_CODE_EXPIRED" : "INVALID_QR"
        );
      }

      const db = await getDb();

      if (db.user?.findUnique) {
        const user = await db.user.findUnique({
          where: { id: userId },
          select: { id: true, isActive: true, deletedAt: true },
        });
        if (!user) throw qrError("UNAUTHENTICATED");
        if (!user.isActive || user.deletedAt !== null) {
          throw qrError("USER_INACTIVE");
        }
      }

      const session = await db.qrSession.findUnique({
        where: { id: verified.sessionId },
        select: {
          id: true,
          eventId: true,
          expiresAt: true,
          revokedAt: true,
          event: {
            select: {
              id: true,
              title: true,
              pointTier: true,
              status: true,
              startTime: true,
              endTime: true,
              attendanceOpensAt: true,
              attendanceClosesAt: true,
            },
          },
        },
      });

      if (!session) throw qrError("INVALID_QR");
      if (session.revokedAt) throw qrError("QR_SESSION_REVOKED");
      if (session.expiresAt <= currentTime) throw qrError("QR_SESSION_EXPIRED");

      if (eventId && eventId !== session.eventId) throw qrError("WRONG_EVENT");

      const { event } = session;
      if (event.status === "CANCELLED") throw qrError("EVENT_CANCELLED");
      if (event.status !== "PUBLISHED") throw qrError("EVENT_NOT_PUBLISHED");

      const existing = await db.attendance.findUnique({
        where: { eventId_userId: { eventId: session.eventId, userId } },
        select: { id: true },
      });
      if (existing) throw qrError("ALREADY_MARKED");

      const opensAt = event.attendanceOpensAt ?? event.startTime;
      const closesAt = event.attendanceClosesAt ?? event.endTime;
      if (currentTime < opensAt) throw qrError("ATTENDANCE_NOT_OPEN_YET");
      if (currentTime > closesAt) throw qrError("ATTENDANCE_CLOSED");

      const deviceHash = deviceId
        ? hashDeviceId(config.secret, deviceId)
        : null;

      if (deviceHash && db.attendance?.findFirst) {
        const deviceUsed = await db.attendance.findFirst({
          where: {
            eventId: session.eventId,
            deviceHash,
            userId: { not: userId },
          },
          select: { id: true },
        });
        if (deviceUsed) throw qrError("DEVICE_ALREADY_USED");
      }

      try {
        const result = await db.$transaction(async (tx) => {
          const created = await tx.attendance.create({
            data: {
              eventId: session.eventId,
              userId,
              qrSessionId: session.id,
              ...(deviceHash ? { deviceHash } : {}),
            },
            select: { id: true, eventId: true, markedAt: true },
          });

          let pointsAwarded = 0;
          if (onAttendanceRecorded) {
            const hookResult = await onAttendanceRecorded(tx, {
              attendance: created,
              userId,
              eventId: session.eventId,
              event,
            });
            if (hookResult && typeof hookResult.pointsAwarded === "number") {
              pointsAwarded = hookResult.pointsAwarded;
            }
          }

          let totalPoints;
          if (tx.pointsLedger?.aggregate) {
            const sumResult = await tx.pointsLedger.aggregate({
              where: { userId },
              _sum: { amount: true },
            });
            totalPoints = sumResult._sum.amount ?? 0;
          }

          return { created, pointsAwarded, totalPoints };
        });

        return {
          serverTime: currentTime.toISOString(),
          attendance: {
            id: result.created.id,
            eventId: result.created.eventId,
            markedAt: result.created.markedAt.toISOString(),
          },
          pointsAwarded: result.pointsAwarded,
          ...(result.totalPoints !== undefined
            ? { totalPoints: result.totalPoints }
            : {}),
        };
      } catch (err) {
        if (err && err.code === "P2002") {
          throw await resolveUniqueConflictError(db, err, {
            eventId: session.eventId,
            userId,
            deviceHash,
          });
        }
        throw err;
      }
    },
  };
}

const defaultQrScanService = createQrScanService({
  onAttendanceRecorded: awardAttendancePoints,
});

export const scan = (...args) => defaultQrScanService.scan(...args);
