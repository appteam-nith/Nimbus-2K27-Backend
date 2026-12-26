import { HttpError } from "../utils/httpError.js";
import { encodeCursor } from "../validators/events.validator.js";

/**
 * Lazily resolves the shared Prisma client so unit tests can inject a mock
 * without requiring generated Prisma artifacts on disk.
 */
async function defaultGetDb() {
  const mod = await import("../lib/prisma.js");
  return mod.prisma;
}

/**
 * Derives the student-facing display status from DB status and server UTC time.
 * @param {{ status: string, startTime: Date, endTime: Date }} event
 * @param {Date} now
 * @returns {"draft" | "cancelled" | "upcoming" | "active" | "completed"}
 */
export function deriveDisplayStatus(event, now) {
  if (event.status === "DRAFT") return "draft";
  if (event.status === "CANCELLED") return "cancelled";
  if (now < event.startTime) return "upcoming";
  if (now <= event.endTime) return "active";
  return "completed";
}

/**
 * Derives attendance eligibility and CTA state for Flutter.
 * The backend attendance endpoint (Member 7) remains authoritative on submission.
 *
 * @param {{
 *   status: string,
 *   startTime: Date,
 *   endTime: Date,
 *   attendanceOpensAt: Date | null,
 *   attendanceClosesAt: Date | null,
 *   qrSessions?: Array<{ id: string }>,
 *   attendances?: Array<{ id: string, markedAt: Date }>,
 * }} event
 * @param {Date} now
 * @param {string | null | undefined} userId
 */
export function deriveAttendanceState(event, now, userId) {
  const opensAt = event.attendanceOpensAt ?? event.startTime;
  const closesAt = event.attendanceClosesAt ?? event.endTime;
  const isPublished = event.status === "PUBLISHED";
  const isWindowOpen = isPublished && now >= opensAt && now <= closesAt;
  const hasActiveQrSession =
    isPublished &&
    Array.isArray(event.qrSessions) &&
    event.qrSessions.length > 0;

  const userAttendance =
    userId && Array.isArray(event.attendances)
      ? (event.attendances[0] ?? null)
      : null;
  const hasMarked = userId ? Boolean(userAttendance) : null;
  const markedAt = userAttendance
    ? userAttendance.markedAt.toISOString()
    : null;

  let canMarkAttendance = false;
  let unavailableReason = null;

  if (event.status === "CANCELLED") {
    unavailableReason = "EVENT_CANCELLED";
  } else if (!isPublished) {
    unavailableReason = "EVENT_NOT_PUBLISHED";
  } else if (hasMarked === true) {
    unavailableReason = "ALREADY_MARKED";
  } else if (now < opensAt) {
    unavailableReason = "ATTENDANCE_NOT_OPEN_YET";
  } else if (now > closesAt) {
    unavailableReason = "ATTENDANCE_CLOSED";
  } else {
    canMarkAttendance = true;
  }

  return {
    opensAt: opensAt.toISOString(),
    closesAt: closesAt.toISOString(),
    isWindowOpen,
    hasActiveQrSession,
    hasMarked,
    markedAt,
    canMarkAttendance,
    unavailableReason,
  };
}

/**
 * Formats an Event DB record into the public/student API response shape.
 * @param {any} event
 * @param {Date} now
 * @param {string | null | undefined} userId
 */
export function formatEventDto(event, now, userId) {
  return {
    id: event.id,
    title: event.title,
    type: event.type,
    description: event.description,
    venue: event.venue,
    startTime: event.startTime.toISOString(),
    endTime: event.endTime.toISOString(),
    pointTier: String(event.pointTier ?? "STANDARD").toLowerCase(),
    attendancePoints: 15,
    status: event.status.toLowerCase(),
    displayStatus: deriveDisplayStatus(event, now),
    publishedAt: event.publishedAt ? event.publishedAt.toISOString() : null,
    cancelledAt: event.cancelledAt ? event.cancelledAt.toISOString() : null,
    club: event.club
      ? {
          id: event.club.id,
          name: event.club.name,
          logoUrl: event.club.logoUrl ?? null,
        }
      : null,
    attendance: deriveAttendanceState(event, now, userId),
  };
}

/**
 * Builds the Prisma `select` clause for student-visible event reads.
 * Never selects QR `tokenHash` or other users' attendance rows.
 * @param {Date} now
 * @param {string | null | undefined} userId
 */
export function buildEventSelect(now, userId) {
  return {
    id: true,
    title: true,
    type: true,
    description: true,
    venue: true,
    startTime: true,
    endTime: true,
    attendanceOpensAt: true,
    attendanceClosesAt: true,
    pointTier: true,
    status: true,
    publishedAt: true,
    cancelledAt: true,
    club: {
      select: {
        id: true,
        name: true,
        logoUrl: true,
      },
    },
    qrSessions: {
      where: {
        revokedAt: null,
        expiresAt: { gt: now },
      },
      take: 1,
      select: {
        id: true,
      },
    },
    ...(userId
      ? {
          attendances: {
            where: { userId },
            take: 1,
            select: {
              id: true,
              markedAt: true,
            },
          },
        }
      : {}),
  };
}

/**
 * Builds the Prisma `where` filter for the student-visible timeline.
 * Draft events are strictly excluded.
 * @param {ReturnType<import("../validators/events.validator.js").validateListEventsQuery>} filters
 * @param {Date} now
 */
export function buildListEventsWhere(filters, now) {
  const andConditions = [];

  switch (filters.status) {
    case "upcoming":
      andConditions.push({
        status: "PUBLISHED",
        startTime: { gt: now },
      });
      break;
    case "active":
      andConditions.push({
        status: "PUBLISHED",
        startTime: { lte: now },
        endTime: { gte: now },
      });
      break;
    case "completed":
      andConditions.push({
        status: "PUBLISHED",
        endTime: { lt: now },
      });
      break;
    case "cancelled":
      andConditions.push({
        status: "CANCELLED",
      });
      break;
    case "all":
    default:
      andConditions.push({
        status: filters.includeCancelled
          ? { in: ["PUBLISHED", "CANCELLED"] }
          : "PUBLISHED",
      });
      break;
  }

  if (filters.clubId) {
    andConditions.push({ clubId: filters.clubId });
  }

  if (filters.type) {
    andConditions.push({
      type: { equals: filters.type, mode: "insensitive" },
    });
  }

  if (filters.search) {
    andConditions.push({
      OR: [
        { title: { contains: filters.search, mode: "insensitive" } },
        { description: { contains: filters.search, mode: "insensitive" } },
        { venue: { contains: filters.search, mode: "insensitive" } },
      ],
    });
  }

  if (filters.from) {
    andConditions.push({ startTime: { gte: filters.from } });
  }

  if (filters.to) {
    andConditions.push({ startTime: { lte: filters.to } });
  }

  if (filters.cursor) {
    const { startTime, id } = filters.cursor;
    if (filters.sort === "desc") {
      andConditions.push({
        OR: [
          { startTime: { lt: startTime } },
          { AND: [{ startTime }, { id: { lt: id } }] },
        ],
      });
    } else {
      andConditions.push({
        OR: [
          { startTime: { gt: startTime } },
          { AND: [{ startTime }, { id: { gt: id } }] },
        ],
      });
    }
  }

  return { AND: andConditions };
}

/**
 * Creates the Events read service with injectable DB/clock dependencies.
 * @param {{ getDb?: () => Promise<any>, now?: () => Date }} [deps]
 */
export function createEventsService({
  getDb = defaultGetDb,
  now = () => new Date(),
} = {}) {
  return {
    /**
     * Lists student-visible events in chronological order with cursor pagination.
     * @param {ReturnType<import("../validators/events.validator.js").validateListEventsQuery>} filters
     * @param {{ userId?: string | null }} [context]
     */
    async listEvents(filters, context = {}) {
      const db = await getDb();
      const currentTime = now();
      const userId = context.userId ?? null;

      const rows = await db.event.findMany({
        where: buildListEventsWhere(filters, currentTime),
        orderBy: [{ startTime: filters.sort }, { id: filters.sort }],
        take: filters.limit + 1,
        select: buildEventSelect(currentTime, userId),
      });

      const hasMore = rows.length > filters.limit;
      const pageRows = hasMore ? rows.slice(0, filters.limit) : rows;
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor =
        hasMore && lastRow ? encodeCursor(lastRow) : null;

      return {
        serverTime: currentTime.toISOString(),
        items: pageRows.map((row) =>
          formatEventDto(row, currentTime, userId)
        ),
        pagination: {
          limit: filters.limit,
          hasMore,
          nextCursor,
        },
      };
    },

    /**
     * Fetches a single student-visible event by UUID.
     * Draft or missing events throw 404 so drafts are never leaked.
     * @param {string} eventId
     * @param {{ userId?: string | null }} [context]
     */
    async getEventById(eventId, context = {}) {
      const db = await getDb();
      const currentTime = now();
      const userId = context.userId ?? null;

      const event = await db.event.findFirst({
        where: {
          id: eventId,
          status: { in: ["PUBLISHED", "CANCELLED"] },
        },
        select: buildEventSelect(currentTime, userId),
      });

      if (!event) {
        throw new HttpError(404, "Event not found");
      }

      return {
        serverTime: currentTime.toISOString(),
        event: formatEventDto(event, currentTime, userId),
      };
    },
  };
}

const defaultEventsService = createEventsService();

export const listEvents = (...args) =>
  defaultEventsService.listEvents(...args);
export const getEventById = (...args) =>
  defaultEventsService.getEventById(...args);
