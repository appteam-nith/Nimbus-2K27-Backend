import { withStudyDetails } from "./rollNumber.service.js";
import { randomUUID } from "node:crypto";

import { getQrConfig } from "../config/qr.config.js";
import { qrError } from "../utils/qrError.js";
import {
  counterAt,
  deriveSessionKey,
  fingerprintSessionKey,
  signCode,
  windowFor,
} from "../utils/qrToken.js";
import { renderQrSvgDataUri } from "../utils/qrSvg.js";
import { buildAttendanceFeedbackCsv } from "../utils/csv.js";

/**
 * Lazily resolves the shared Prisma client so unit tests can inject a mock
 * without requiring generated Prisma artifacts on disk.
 */
async function defaultGetDb() {
  const mod = await import("../lib/prisma.js");
  return mod.prisma;
}

/**
 * True when the actor may manage this event: an admin, or an ORGANIZER who
 * created it or is assigned to it. A demoted user keeps no access.
 * `event.organizers` must be pre-filtered to the actor (see the Prisma selects below).
 * @param {{ id: string, role?: string }} actor
 * @param {{ createdById: string, organizers?: Array<unknown> }} event
 */
export function canManageEvent(actor, event) {
  const role = String(actor.role ?? "").toUpperCase();
  if (role === "ADMIN") return true;
  if (role !== "ORGANIZER") return false;
  if (event.createdById === actor.id) return true;
  return Array.isArray(event.organizers) && event.organizers.length > 0;
}

function toIso(ms) {
  return new Date(ms).toISOString();
}

/**
 * Builds what the presenter screen needs for "now": the code to show, the next
 * code (so the screen can swap without a network round trip), and how long until
 * it must ask again.
 *
 * @param {{ id: string, eventId: string, expiresAt: Date }} session
 * @param {{ secret: string, rotationMs: number, graceMs: number, rotationSeconds: number, graceSeconds: number }} config
 * @param {Date} now
 * @param {{ attendanceCount?: number, sessionAttendanceCount?: number } | null} [counts]
 */
export function buildCodeBundle(session, config, now, counts = null) {
  const nowMs = now.getTime();
  const timing = { rotationMs: config.rotationMs, graceMs: config.graceMs };
  const key = deriveSessionKey(config.secret, session.id);

  const counter = counterAt(nowMs, config.rotationMs);
  const current = windowFor(counter, timing);

  const describe = (c, w) => {
    const payload = signCode(key, session.id, c);
    return {
      payload,
      svgDataUri: renderQrSvgDataUri(payload),
      validFrom: toIso(w.validFromMs),
      rotatesAt: toIso(w.rotatesAtMs),
      acceptedUntil: toIso(w.acceptedUntilMs),
    };
  };

  const nextWindow = windowFor(counter + 1, timing);
  const hasNext = nextWindow.validFromMs < session.expiresAt.getTime();

  return {
    serverTime: now.toISOString(),
    session: {
      id: session.id,
      eventId: session.eventId,
      expiresAt: session.expiresAt.toISOString(),
    },
    rotationSeconds: config.rotationSeconds,
    graceSeconds: config.graceSeconds,
    code: describe(counter, current),
    next: hasNext ? describe(counter + 1, nextWindow) : null,
    refreshInMs: current.rotatesAtMs - nowMs,
    ...(counts ? counts : {}),
  };
}

/**
 * Presenter-side QR service: start, show, revoke sessions, and query live counts
 * and attendee records for authorized organizers/admins.
 * Does NOT mark anyone present; that is the scan service.
 *
 * @param {{ getDb?: () => Promise<any>, now?: () => Date, getConfig?: () => ReturnType<typeof getQrConfig> }} [deps]
 */
export function createQrService({
  getDb = defaultGetDb,
  now = () => new Date(),
  getConfig = getQrConfig,
} = {}) {
  function requireActor(actor) {
    if (!actor?.id) throw qrError("UNAUTHENTICATED");
    return actor;
  }

  async function loadEventForActor(db, eventId, actor, extraSelect = {}) {
    const event = await db.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        status: true,
        endTime: true,
        attendanceClosesAt: true,
        createdById: true,
        organizers: {
          where: { userId: actor.id },
          take: 1,
          select: { userId: true },
        },
        ...extraSelect,
      },
    });

    if (!event) throw qrError("EVENT_NOT_FOUND");
    if (!canManageEvent(actor, event)) throw qrError("FORBIDDEN");
    return event;
  }

  /**
   * Loads a session plus the event data needed for the permission check.
   */
  async function loadSessionForActor(db, sessionId, actor) {
    const session = await db.qrSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        eventId: true,
        expiresAt: true,
        revokedAt: true,
        event: {
          select: {
            createdById: true,
            organizers: {
              where: { userId: actor.id },
              take: 1,
              select: { userId: true },
            },
          },
        },
      },
    });

    if (!session) throw qrError("QR_SESSION_NOT_FOUND");
    if (!canManageEvent(actor, session.event)) throw qrError("FORBIDDEN");
    return session;
  }

  async function loadLiveCounts(db, eventId, sessionId) {
    if (typeof db.attendance?.count !== "function") return null;

    const [attendanceCount, sessionAttendanceCount] = await Promise.all([
      db.attendance.count({ where: { eventId } }),
      db.attendance.count({ where: { qrSessionId: sessionId } }),
    ]);

    return { attendanceCount, sessionAttendanceCount };
  }

  return {
    /**
     * Starts a QR session for a published event and returns its first code.
     * Any session still active for the event is revoked first, so the screen
     * that just started is the only live one.
     *
     * @param {string} eventId
     * @param {{ id: string, role?: string }} actor
     */
    async startSession(eventId, actor) {
      requireActor(actor);
      const db = await getDb();
      const config = getConfig();
      const currentTime = now();

      const event = await loadEventForActor(db, eventId, actor);

      if (event.status === "CANCELLED") throw qrError("EVENT_CANCELLED");
      if (event.status !== "PUBLISHED") throw qrError("EVENT_NOT_PUBLISHED");

      // The session never outlives the attendance window.
      const expiresAt = event.attendanceClosesAt ?? event.endTime;
      if (currentTime >= expiresAt) throw qrError("ATTENDANCE_CLOSED");

      // The id is generated here (not by the database) because the session key,
      // and therefore token_hash, is derived from it.
      const sessionId = randomUUID();
      const tokenHash = fingerprintSessionKey(
        deriveSessionKey(config.secret, sessionId)
      );

      const session = await db.$transaction(async (tx) => {
        await tx.qrSession.updateMany({
          where: {
            eventId,
            revokedAt: null,
            expiresAt: { gt: currentTime },
          },
          data: { revokedAt: currentTime, revokedById: actor.id },
        });

        return tx.qrSession.create({
          data: {
            id: sessionId,
            eventId,
            tokenHash,
            createdById: actor.id,
            expiresAt,
          },
          select: { id: true, eventId: true, expiresAt: true },
        });
      });

      const counts = await loadLiveCounts(db, eventId, session.id);
      return buildCodeBundle(session, config, currentTime, counts);
    },

    /**
     * Returns the currently active QR session (and code bundle) for an event
     * without revoking it, so a presenter screen can recover after reload.
     *
     * @param {string} eventId
     * @param {{ id: string, role?: string }} actor
     */
    async getActiveSession(eventId, actor) {
      requireActor(actor);
      const db = await getDb();
      const config = getConfig();
      const currentTime = now();

      await loadEventForActor(db, eventId, actor);

      const session = await db.qrSession.findFirst({
        where: {
          eventId,
          revokedAt: null,
          expiresAt: { gt: currentTime },
        },
        orderBy: [{ createdAt: "desc" }],
        select: { id: true, eventId: true, expiresAt: true },
      });

      if (!session) {
        const attendanceCount =
          typeof db.attendance?.count === "function"
            ? await db.attendance.count({ where: { eventId } })
            : 0;
        return {
          serverTime: currentTime.toISOString(),
          active: false,
          session: null,
          attendanceCount,
        };
      }

      const counts = await loadLiveCounts(db, eventId, session.id);
      return {
        active: true,
        ...buildCodeBundle(session, config, currentTime, counts),
      };
    },

    /**
     * The code the presenter screen should show right now (plus live attendance count).
     * @param {string} sessionId
     * @param {{ id: string, role?: string }} actor
     */
    async getCurrentCode(sessionId, actor) {
      requireActor(actor);
      const db = await getDb();
      const config = getConfig();
      const currentTime = now();

      const session = await loadSessionForActor(db, sessionId, actor);
      if (session.revokedAt) throw qrError("QR_SESSION_REVOKED");
      if (session.expiresAt <= currentTime) throw qrError("QR_SESSION_EXPIRED");

      const counts = await loadLiveCounts(db, session.eventId, session.id);
      return buildCodeBundle(session, config, currentTime, counts);
    },

    /**
     * Revokes a session immediately. Safe to call twice.
     * @param {string} sessionId
     * @param {{ id: string, role?: string }} actor
     */
    async revokeSession(sessionId, actor) {
      requireActor(actor);
      const db = await getDb();
      const currentTime = now();

      const session = await loadSessionForActor(db, sessionId, actor);

      if (session.revokedAt) {
        return {
          serverTime: currentTime.toISOString(),
          session: {
            id: session.id,
            revokedAt: session.revokedAt.toISOString(),
          },
        };
      }

      await db.qrSession.updateMany({
        where: { id: sessionId, revokedAt: null },
        data: { revokedAt: currentTime, revokedById: actor.id },
      });

      return {
        serverTime: currentTime.toISOString(),
        session: { id: session.id, revokedAt: currentTime.toISOString() },
      };
    },

    /**
     * Live attendance count for the presenter screen.
     * @param {string} eventId
     * @param {{ id: string, role?: string }} actor
     */
    async getEventAttendanceCount(eventId, actor) {
      requireActor(actor);
      const db = await getDb();
      const currentTime = now();

      await loadEventForActor(db, eventId, actor);

      const activeSession =
        typeof db.qrSession?.findFirst === "function"
          ? await db.qrSession.findFirst({
              where: {
                eventId,
                revokedAt: null,
                expiresAt: { gt: currentTime },
              },
              orderBy: [{ createdAt: "desc" }],
              select: { id: true, expiresAt: true },
            })
          : null;

      const [attendanceCount, activeSessionAttendanceCount] = await Promise.all([
        db.attendance.count({ where: { eventId } }),
        activeSession
          ? db.attendance.count({ where: { qrSessionId: activeSession.id } })
          : Promise.resolve(0),
      ]);

      return {
        serverTime: currentTime.toISOString(),
        eventId,
        attendanceCount,
        activeSessionId: activeSession?.id ?? null,
        activeSessionAttendanceCount,
      };
    },

    /**
     * Final/live list of attendees and points awarded for an event (admin / event organizer).
     * @param {string} eventId
     * @param {{ id: string, role?: string }} actor
     * @param {{ limit?: number, offset?: number, search?: string }} [options]
     */
    async getEventAttendees(
      eventId,
      actor,
      { limit = 50, offset = 0, search } = {}
    ) {
      requireActor(actor);
      const db = await getDb();
      const currentTime = now();

      const event = await loadEventForActor(db, eventId, actor, {
        title: true,
        pointTier: true,
      });

      const where = {
        eventId,
        ...(search
          ? {
              user: {
                OR: [
                  { name: { contains: search, mode: "insensitive" } },
                  { email: { contains: search, mode: "insensitive" } },
                  {
                    studentProfile: {
                      rollNumber: { contains: search, mode: "insensitive" },
                    },
                  },
                ],
              },
            }
          : {}),
      };

      const [totalAttendees, filteredTotal, rows, ledgerAgg] = await Promise.all([
        db.attendance.count({ where: { eventId } }),
        search
          ? db.attendance.count({ where })
          : Promise.resolve(null),
        db.attendance.findMany({
          where,
          orderBy: [{ markedAt: "asc" }, { id: "asc" }],
          take: limit,
          skip: offset,
          select: {
            id: true,
            markedAt: true,
            qrSessionId: true,
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                pictureUrl: true,
                studentProfile: {
                  select: {
                    rollNumber: true,
                    department: true,
                    yearOfStudy: true,
                  },
                },
              },
            },
            points: {
              where: { reason: "ATTENDANCE" },
              select: {
                id: true,
                amount: true,
                createdAt: true,
                reversedBy: { select: { amount: true } },
              },
            },
          },
        }),
        typeof db.pointsLedger?.aggregate === "function"
          ? db.pointsLedger.aggregate({
              // Attendance awards and their reversals. Winner bonuses stay out.
              where: {
                eventId,
                OR: [
                  { reason: "ATTENDANCE" },
                  { reversesEntry: { is: { reason: "ATTENDANCE" } } },
                ],
              },
              _sum: { amount: true },
            })
          : Promise.resolve({ _sum: { amount: 0 } }),
      ]);

      const total = filteredTotal ?? totalAttendees;
      const items = rows.map((row) => {
        const pointsAwarded = Array.isArray(row.points)
          ? row.points.reduce(
              // A reversal's amount is negative.
              (sum, entry) => sum + (entry.amount ?? 0) + (entry.reversedBy?.amount ?? 0),
              0
            )
          : 0;

        const student = withStudyDetails(row.user.studentProfile, currentTime);
        return {
          attendanceId: row.id,
          markedAt: row.markedAt.toISOString(),
          qrSessionId: row.qrSessionId,
          pointsAwarded,
          user: {
            id: row.user.id,
            name: row.user.name,
            email: row.user.email,
            pictureUrl: row.user.pictureUrl ?? null,
            rollNumber: student?.rollNumber ?? null,
            department: student?.department ?? null,
            yearOfStudy: student?.yearOfStudy ?? null,
          },
        };
      });

      return {
        serverTime: currentTime.toISOString(),
        event: {
          id: event.id,
          title: event.title ?? null,
          status: event.status.toLowerCase(),
        },
        summary: {
          totalAttendees,
          totalPointsAwarded: ledgerAgg?._sum?.amount ?? 0,
        },
        items,
        pagination: {
          limit,
          offset,
          total,
          hasMore: offset + items.length < total,
        },
      };
    },

    /**
     * Exports every attendee of an event joined with their feedback (if any) as CSV.
     * Allowed for the event's creator, assigned organizers, and admins.
     * @param {string} eventId
     * @param {{ id: string, role?: string }} actor
     */
    async exportEventAttendanceCsv(eventId, actor) {
      requireActor(actor);
      const db = await getDb();

      await loadEventForActor(db, eventId, actor, { title: true });

      const [attendanceRows, feedbackRows] = await Promise.all([
        db.attendance.findMany({
          where: { eventId },
          orderBy: [{ markedAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            userId: true,
            markedAt: true,
            user: {
              select: {
                name: true,
                email: true,
                studentProfile: {
                  select: {
                    rollNumber: true,
                    department: true,
                    yearOfStudy: true,
                  },
                },
              },
            },
            points: {
              where: { reason: "ATTENDANCE" },
              select: {
                amount: true,
                reversedBy: { select: { amount: true } },
              },
            },
          },
        }),
        db.eventFeedback.findMany({
          where: { eventId },
          select: {
            userId: true,
            rating: true,
            options: true,
            comment: true,
          },
        }),
      ]);

      const feedbackByUser = new Map(feedbackRows.map((fb) => [fb.userId, fb]));
      const rows = attendanceRows.map((row) => {
        const points = Array.isArray(row.points)
          ? row.points.reduce(
              (sum, entry) => sum + (entry.amount ?? 0) + (entry.reversedBy?.amount ?? 0),
              0
            )
          : 0;
        const fb = feedbackByUser.get(row.userId);
        const student = withStudyDetails(row.user.studentProfile, now());
        return {
          name: row.user.name,
          email: row.user.email,
          rollNumber: student?.rollNumber ?? null,
          department: student?.department ?? null,
          yearOfStudy: student?.yearOfStudy ?? null,
          markedAt: row.markedAt,
          points,
          rating: fb?.rating ?? null,
          feedbackOptions: fb?.options ?? null,
          comment: fb?.comment ?? null,
        };
      });

      return {
        filename: `attendance-${eventId}.csv`,
        csv: buildAttendanceFeedbackCsv(rows),
      };
    },
  };
}

const defaultQrService = createQrService();

export const startSession = (...args) => defaultQrService.startSession(...args);
export const getActiveSession = (...args) =>
  defaultQrService.getActiveSession(...args);
export const getCurrentCode = (...args) =>
  defaultQrService.getCurrentCode(...args);
export const revokeSession = (...args) =>
  defaultQrService.revokeSession(...args);
export const getEventAttendanceCount = (...args) =>
  defaultQrService.getEventAttendanceCount(...args);
export const getEventAttendees = (...args) =>
  defaultQrService.getEventAttendees(...args);
export const exportEventAttendanceCsv = (...args) =>
  defaultQrService.exportEventAttendanceCsv(...args);
