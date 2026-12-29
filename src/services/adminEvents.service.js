import { getDb as defaultGetDb } from "../lib/db.js";
import { HttpError } from "../utils/httpError.js";
import { encodeCursor } from "../validators/events.validator.js";
import { pointsChanged } from "./pointsChanges.js";
import { canManageEvent } from "./qr.service.js";

const MAX_MANAGED_EVENTS = 500;

function formatAdminEvent(event) {
  return {
    id: event.id,
    title: event.title,
    type: event.type ?? null,
    description: event.description ?? null,
    venue: event.venue ?? null,
    startTime: event.startTime.toISOString(),
    endTime: event.endTime.toISOString(),
    attendanceOpensAt: event.attendanceOpensAt
      ? event.attendanceOpensAt.toISOString()
      : null,
    attendanceClosesAt: event.attendanceClosesAt
      ? event.attendanceClosesAt.toISOString()
      : null,
    pointTier: String(event.pointTier ?? "STANDARD").toLowerCase(),
    status: event.status.toLowerCase(),
    clubId: event.clubId ?? null,
    club: event.club ? { id: event.club.id, name: event.club.name } : null,
    posterUrl: event.posterUrl ?? null,
    attendanceCount: event._count?.attendances ?? 0,
    createdById: event.createdById,
    publishedAt: event.publishedAt ? event.publishedAt.toISOString() : null,
    cancelledAt: event.cancelledAt ? event.cancelledAt.toISOString() : null,
    createdAt: event.createdAt ? event.createdAt.toISOString() : null,
    updatedAt: event.updatedAt ? event.updatedAt.toISOString() : null,
  };
}

const ADMIN_EVENT_SELECT = {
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
  clubId: true,
  createdById: true,
  posterUrl: true,
  publishedAt: true,
  cancelledAt: true,
  createdAt: true,
  updatedAt: true,
  club: { select: { id: true, name: true } },
  _count: { select: { attendances: true } },
};

/**
 * Member 6 — Admin & Organizer Event Management Service.
 * Events are never deleted; cancellation sets status = CANCELLED and revokes live QR sessions.
 *
 * @param {{ getDb?: () => Promise<any>, now?: () => Date }} [deps]
 */
export function createAdminEventsService({
  getDb = defaultGetDb,
  now = () => new Date(),
} = {}) {
  function requireOrganizerOrAdmin(actor) {
    if (!actor?.id) throw new HttpError(401, "Authentication required");
    const role = String(actor.role ?? "").toUpperCase();
    if (role !== "ADMIN" && role !== "ORGANIZER") {
      throw new HttpError(403, "Only organizers or admins can manage events");
    }
    return role;
  }

  async function loadEventAndAuthorize(db, eventId, actor) {
    if (!actor?.id) throw new HttpError(401, "Authentication required");

    const event = await db.event.findUnique({
      where: { id: eventId },
      select: {
        ...ADMIN_EVENT_SELECT,
        organizers: {
          where: { userId: actor.id },
          take: 1,
          select: { userId: true },
        },
      },
    });

    if (!event) throw new HttpError(404, "Event not found");
    if (!canManageEvent(actor, event)) {
      throw new HttpError(403, "You are not allowed to manage this event");
    }
    return event;
  }

  // Only the creator or an admin may perform privileged event actions (changing organizers,
  // changing pointTier, or cancelling the event).
  /**
   * An organizer works for the clubs they lead; an admin works for every club.
   * Without a club in the request, an organizer of one club gets that one.
   */
  async function resolveClub(db, actor, clubId) {
    if (String(actor.role).toUpperCase() === "ADMIN") return clubId;
    const led = await db.clubMembership.findMany({
      where: {
        userId: actor.id,
        status: "ACTIVE",
        memberRole: "LEAD",
        club: { isActive: true, deletedAt: null },
      },
      select: { clubId: true },
    });
    if (led.length === 0) {
      throw new HttpError(
        403,
        "You are not the organizer of any club. Ask the app team to link you to one",
        "NO_CLUB"
      );
    }
    if (!clubId) {
      if (led.length === 1) return led[0].clubId;
      throw new HttpError(400, "'clubId' is required because you organize more than one club");
    }
    if (!led.some((m) => m.clubId === clubId)) {
      throw new HttpError(403, "You can only create events for your own club", "NOT_YOUR_CLUB");
    }
    return clubId;
  }

  function requireOwnerOrAdmin(actor, event, message = "Only the event creator or an admin can change organizers") {
    const isAdmin = String(actor.role ?? "").toUpperCase() === "ADMIN";
    if (!isAdmin && event.createdById !== actor.id) {
      throw new HttpError(403, message);
    }
  }

  return {
    /**
     * Lists events that the organizer/admin can manage (including DRAFTs), by start time.
     * With a limit they come in pages. Without one, the newest events come at once,
     * because released apps do not ask for pages.
     * @param {{ id: string, role?: string }} actor
     * @param {{ limit?: number, cursor?: { startTime: Date, id: string } }} [page]
     */
    async listManageableEvents(actor, { limit, cursor } = {}) {
      const role = requireOrganizerOrAdmin(actor);
      const db = await getDb();
      const size = limit ?? MAX_MANAGED_EVENTS;
      const order = limit ? "asc" : "desc";

      const mine =
        role === "ADMIN"
          ? {}
          : {
              OR: [
                { createdById: actor.id },
                { organizers: { some: { userId: actor.id } } },
              ],
            };
      const where = cursor
        ? {
            AND: [
              mine,
              {
                OR: [
                  { startTime: { gt: cursor.startTime } },
                  { startTime: cursor.startTime, id: { gt: cursor.id } },
                ],
              },
            ],
          }
        : mine;

      const rows = await db.event.findMany({
        where,
        orderBy: [{ startTime: order }, { id: order }],
        take: size + 1,
        select: ADMIN_EVENT_SELECT,
      });
      const hasMore = rows.length > size;
      const page = rows.slice(0, size);
      if (!limit) page.reverse();

      return {
        serverTime: now().toISOString(),
        items: page.map(formatAdminEvent),
        pagination: {
          limit: size,
          hasMore,
          nextCursor: limit && hasMore ? encodeCursor(page.at(-1)) : null,
        },
      };
    },

    /**
     * Creates a new event in DRAFT status.
     * @param {ReturnType<import("../validators/adminEvents.validator.js").validateCreateEventBody>} input
     * @param {{ id: string, role?: string }} actor
     */
    async createEvent(input, actor) {
      requireOrganizerOrAdmin(actor);
      const db = await getDb();

      if (input.clubId) {
        const club = await db.club.findUnique({
          where: { id: input.clubId },
          select: { id: true, isActive: true, deletedAt: true },
        });
        if (!club || !club.isActive || club.deletedAt !== null) {
          throw new HttpError(404, "Club not found");
        }
      }
      const clubId = await resolveClub(db, actor, input.clubId);

      const created = await db.event.create({
        data: {
          ...input,
          clubId,
          status: "DRAFT",
          createdById: actor.id,
        },
        select: ADMIN_EVENT_SELECT,
      });

      return { event: formatAdminEvent(created) };
    },

    /**
     * Updates an event's fields (refuses cancelled events; validates time windows).
     * @param {string} eventId
     * @param {ReturnType<import("../validators/adminEvents.validator.js").validateUpdateEventBody>} updates
     * @param {{ id: string, role?: string }} actor
     */
    async updateEvent(eventId, updates, actor) {
      const db = await getDb();
      const existing = await loadEventAndAuthorize(db, eventId, actor);

      if (existing.status === "CANCELLED") {
        throw new HttpError(409, "Cannot edit a cancelled event");
      }

      const pointTierChanged =
        "pointTier" in updates && updates.pointTier !== existing.pointTier;
      if (pointTierChanged) {
        requireOwnerOrAdmin(
          actor,
          existing,
          "Only the event creator or an admin can change the point tier"
        );
      }

      const effectiveStart = updates.startTime ?? existing.startTime;
      const effectiveEnd = updates.endTime ?? existing.endTime;
      if (effectiveEnd <= effectiveStart) {
        throw new HttpError(400, "'endTime' must be after 'startTime'");
      }

      const currentTime = now();
      const END_EVENT_GRACE_MS = 5 * 60_000;
      // Allow the admin "END EVENT" button to set endTime ~= now on an ongoing published event,
      // while still blocking moving unstarted/future events or arbitrarily rewriting past dates.
      const isEndingOngoingEvent =
        existing.status === "PUBLISHED" &&
        "endTime" in updates &&
        existing.startTime <= currentTime &&
        effectiveStart <= currentTime &&
        existing.endTime > currentTime &&
        effectiveEnd <= currentTime &&
        effectiveEnd.getTime() >= currentTime.getTime() - END_EVENT_GRACE_MS;

      if (
        existing.status === "PUBLISHED" &&
        "endTime" in updates &&
        effectiveEnd <= currentTime &&
        !isEndingOngoingEvent
      ) {
        throw new HttpError(409, "Cannot move a published event into the past");
      }

      const patchData = { ...updates };
      let effectiveOpens =
        ("attendanceOpensAt" in updates
          ? updates.attendanceOpensAt
          : existing.attendanceOpensAt) ?? effectiveStart;
      let effectiveCloses =
        ("attendanceClosesAt" in updates
          ? updates.attendanceClosesAt
          : existing.attendanceClosesAt) ?? effectiveEnd;

      // When ending an ongoing event now, also close any attendance window extending past endTime
      // so live QR sessions are revoked immediately instead of staying open.
      if (isEndingOngoingEvent) {
        if (!("attendanceClosesAt" in updates) && existing.attendanceClosesAt && existing.attendanceClosesAt > effectiveEnd) {
          patchData.attendanceClosesAt = effectiveEnd;
          effectiveCloses = effectiveEnd;
        }
        if (!("attendanceOpensAt" in updates) && existing.attendanceOpensAt && existing.attendanceOpensAt >= effectiveEnd) {
          patchData.attendanceOpensAt = effectiveStart;
          effectiveOpens = effectiveStart;
        }
      }

      if (effectiveCloses <= effectiveOpens) {
        throw new HttpError(
          400,
          "'attendanceClosesAt' must be after 'attendanceOpensAt' (defaults: 'startTime' to 'endTime')"
        );
      }

      if (updates.clubId) {
        const club = await db.club.findUnique({
          where: { id: updates.clubId },
          select: { id: true, isActive: true, deletedAt: true },
        });
        if (!club || !club.isActive || club.deletedAt !== null) {
          throw new HttpError(404, "Club not found");
        }
      }

      if ("clubId" in updates && updates.clubId !== existing.clubId) {
        patchData.clubId = await resolveClub(db, actor, updates.clubId);
      }

      // Guard on status in the write itself so a cancel that lands between the
      // read above and this write cannot be silently edited over.
      const windowChanged =
        "endTime" in patchData || "attendanceClosesAt" in patchData;

      await db.$transaction(async (tx) => {
        if (pointTierChanged && typeof tx.pointsLedger?.findFirst === "function") {
          const declared = await tx.pointsLedger.findFirst({
            where: { eventId, reason: "WINNER_BONUS", reversedBy: null },
            select: { id: true },
          });
          if (declared) {
            throw new HttpError(
              409,
              "Cannot change pointTier after results have been declared"
            );
          }
        }

        const result = await tx.event.updateMany({
          where: { id: eventId, status: { not: "CANCELLED" } },
          data: patchData,
        });
        if (result.count === 0) {
          throw new HttpError(409, "Cannot edit a cancelled event");
        }
        if (!windowChanged) return;

        // Live QR sessions follow the attendance window, in the same transaction.
        const closesAt = effectiveCloses ?? effectiveEnd;
        await tx.qrSession.updateMany({
          where: { eventId, revokedAt: null, expiresAt: { gt: currentTime } },
          data:
            closesAt > currentTime
              ? { expiresAt: closesAt }
              : { revokedAt: currentTime, revokedById: actor.id },
        });
      });

      const updated = await db.event.findUnique({
        where: { id: eventId },
        select: ADMIN_EVENT_SELECT,
      });
      return { event: formatAdminEvent(updated) };
    },

    /**
     * Publishes a DRAFT event. Idempotent if already PUBLISHED; refuses CANCELLED.
     * @param {string} eventId
     * @param {{ id: string, role?: string }} actor
     */
    async publishEvent(eventId, actor) {
      const db = await getDb();
      const existing = await loadEventAndAuthorize(db, eventId, actor);

      if (existing.status === "CANCELLED") {
        throw new HttpError(409, "Cannot publish a cancelled event");
      }

      if (existing.status === "PUBLISHED") {
        return { event: formatAdminEvent(existing) };
      }

      const currentTime = now();
      if (existing.endTime <= currentTime) {
        throw new HttpError(409, "Cannot publish an event that has already ended");
      }

      // Only a DRAFT may move to PUBLISHED. Doing the check inside the write stops
      // a concurrent cancel from being overwritten by this publish.
      const result = await db.event.updateMany({
        where: { id: eventId, status: "DRAFT" },
        data: {
          status: "PUBLISHED",
          publishedAt: existing.publishedAt ?? currentTime,
        },
      });

      const published = await db.event.findUnique({
        where: { id: eventId },
        select: ADMIN_EVENT_SELECT,
      });
      if (result.count === 0 && published.status === "CANCELLED") {
        throw new HttpError(409, "Cannot publish a cancelled event");
      }
      return { event: formatAdminEvent(published) };
    },

    /**
     * Cancels an event and revokes any active QR sessions atomically.
     * @param {string} eventId
     * @param {{ id: string, role?: string }} actor
     */
    async cancelEvent(eventId, actor) {
      const db = await getDb();
      const existing = await loadEventAndAuthorize(db, eventId, actor);
      requireOwnerOrAdmin(
        actor,
        existing,
        "Only the event creator or an admin can cancel this event"
      );

      if (existing.status === "CANCELLED") {
        return { event: formatAdminEvent(existing) };
      }

      const currentTime = now();
      const cancelled = await db.$transaction(async (tx) => {
        const updated = await tx.event.updateMany({
          where: { id: eventId, status: { not: "CANCELLED" } },
          data: { status: "CANCELLED", cancelledAt: currentTime },
        });

        // Always revoke: harmless if a concurrent cancel already did, and it
        // guarantees no live QR session survives a cancelled event.
        await tx.qrSession.updateMany({
          where: { eventId, revokedAt: null },
          data: { revokedAt: currentTime, revokedById: actor.id },
        });

        // Reverse any unreversed attendance, winner bonus or feedback points awarded for this event.
        if (updated.count > 0 && typeof tx.pointsLedger?.findMany === "function") {
          const awards = await tx.pointsLedger.findMany({
            where: {
              eventId,
              reason: { in: ["ATTENDANCE", "WINNER_BONUS", "FEEDBACK"] },
              reversedBy: null,
            },
            select: { id: true, userId: true, amount: true },
          });
          // One statement: a large event has more rows than fit in the time limit one by one.
          // An entry that an admin reversed at this moment is skipped.
          await tx.pointsLedger.createMany({
            data: awards.map((entry) => ({
              userId: entry.userId,
              amount: -entry.amount,
              reason: "REVERSAL",
              note: "Event cancelled",
              eventId,
              awardedById: actor.id,
              reversesEntryId: entry.id,
              idempotencyKey: `cancel-reversal:${entry.id}`,
            })),
            skipDuplicates: true,
          });
        }

        return tx.event.findUnique({
          where: { id: eventId },
          select: ADMIN_EVENT_SELECT,
        });
      });

      pointsChanged();

      return { event: formatAdminEvent(cancelled) };
    },

    /**
     * Assigns an organizer to an event.
     * @param {string} eventId
     * @param {string} targetUserId
     * @param {{ id: string, role?: string }} actor
     */
    async assignOrganizer(eventId, targetUserId, actor) {
      const db = await getDb();
      const event = await loadEventAndAuthorize(db, eventId, actor);
      requireOwnerOrAdmin(actor, event);
      if (event.status === "CANCELLED") {
        throw new HttpError(409, "Cannot change organizers of a cancelled event");
      }

      const targetUser = await db.user.findUnique({
        where: { id: targetUserId },
        select: { id: true, name: true, email: true, role: true, isActive: true, deletedAt: true },
      });

      if (!targetUser || !targetUser.isActive || targetUser.deletedAt !== null) {
        throw new HttpError(404, "Target user not found or inactive");
      }
      if (!["ORGANIZER", "ADMIN"].includes(String(targetUser.role).toUpperCase())) {
        throw new HttpError(400, "Only users with the organizer or admin role can be assigned");
      }

      const link = await db.eventOrganizer.upsert({
        where: { eventId_userId: { eventId, userId: targetUserId } },
        update: {},
        create: {
          eventId,
          userId: targetUserId,
          assignedById: actor.id,
        },
        select: { eventId: true, userId: true, assignedById: true, createdAt: true },
      });

      return {
        organizer: {
          eventId: link.eventId,
          userId: link.userId,
          assignedById: link.assignedById,
          createdAt: link.createdAt.toISOString(),
          user: {
            id: targetUser.id,
            name: targetUser.name,
            email: targetUser.email,
            role: targetUser.role,
          },
        },
      };
    },

    /**
     * Removes an assigned organizer from an event.
     * @param {string} eventId
     * @param {string} targetUserId
     * @param {{ id: string, role?: string }} actor
     */
    async removeOrganizer(eventId, targetUserId, actor) {
      const db = await getDb();
      const event = await loadEventAndAuthorize(db, eventId, actor);
      requireOwnerOrAdmin(actor, event);

      const deleted = await db.eventOrganizer.deleteMany({
        where: { eventId, userId: targetUserId },
      });

      if (deleted.count === 0) {
        throw new HttpError(404, "Organizer assignment not found");
      }

      return { removed: true, eventId, userId: targetUserId };
    },
  };
}

const defaultAdminEventsService = createAdminEventsService();

export const listManageableEvents = (...args) =>
  defaultAdminEventsService.listManageableEvents(...args);
export const createEvent = (...args) =>
  defaultAdminEventsService.createEvent(...args);
export const updateEvent = (...args) =>
  defaultAdminEventsService.updateEvent(...args);
export const publishEvent = (...args) =>
  defaultAdminEventsService.publishEvent(...args);
export const cancelEvent = (...args) =>
  defaultAdminEventsService.cancelEvent(...args);
export const assignOrganizer = (...args) =>
  defaultAdminEventsService.assignOrganizer(...args);
export const removeOrganizer = (...args) =>
  defaultAdminEventsService.removeOrganizer(...args);
