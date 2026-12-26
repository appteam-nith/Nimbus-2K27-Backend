import { HttpError } from "../utils/httpError.js";
import { awardFeedbackPoints } from "./points.service.js";

async function defaultGetDb() {
  const mod = await import("../lib/prisma.js");
  return mod.prisma;
}

/**
 * Event feedback service.
 * Students may submit one feedback entry per ended published event they attended.
 *
 * @param {{ getDb?: () => Promise<any>, now?: () => Date }} [deps]
 */
export function createFeedbackService({
  getDb = defaultGetDb,
  now = () => new Date(),
} = {}) {
  return {
    /**
     * Submits feedback for an event on behalf of the authenticated user, who gets
     * points for it. Only someone who checked in to the event may do this.
     * @param {string} eventId
     * @param {{ rating: number, options: string[], comment: string | null }} input
     * @param {{ id: string }} actor
     */
    async submitFeedback(eventId, input, actor) {
      if (!actor?.id) {
        throw new HttpError(401, "Authentication required", "UNAUTHENTICATED");
      }

      const db = await getDb();
      const event = await db.event.findUnique({
        where: { id: eventId },
        select: { id: true, title: true, status: true, endTime: true },
      });

      if (!event || event.status === "DRAFT") {
        throw new HttpError(404, "Event not found", "EVENT_NOT_FOUND");
      }
      if (event.status === "CANCELLED") {
        throw new HttpError(
          409,
          "Cannot submit feedback for a cancelled event",
          "EVENT_CANCELLED"
        );
      }

      const currentTime = now();
      if (event.endTime > currentTime) {
        throw new HttpError(
          409,
          "Cannot submit feedback before the event has ended",
          "EVENT_NOT_ENDED"
        );
      }

      const attendance = await db.attendance.findUnique({
        where: { eventId_userId: { eventId, userId: actor.id } },
        select: { id: true },
      });
      if (!attendance) {
        throw new HttpError(
          403,
          "Only students who attended this event can submit feedback",
          "NOT_ATTENDED"
        );
      }

      try {
        const { created, pointsAwarded } = await db.$transaction(async (tx) => {
          const created = await tx.eventFeedback.create({
            data: {
              eventId,
              userId: actor.id,
              rating: input.rating,
              options: input.options,
              comment: input.comment,
            },
            select: { id: true, eventId: true, createdAt: true },
          });
          const pointsAwarded = await awardFeedbackPoints(tx, { userId: actor.id, event });
          return { created, pointsAwarded };
        });

        return {
          id: created.id,
          eventId: created.eventId,
          submittedAt: created.createdAt.toISOString(),
          pointsAwarded,
        };
      } catch (err) {
        if (err?.code === "P2002") {
          throw new HttpError(
            409,
            "Feedback has already been submitted for this event",
            "FEEDBACK_ALREADY_SUBMITTED"
          );
        }
        throw err;
      }
    },

    /**
     * Lists ended published events the authenticated user attended with no feedback yet,
     * newest ended first.
     * @param {{ id: string }} actor
     */
    async listPendingFeedback(actor) {
      if (!actor?.id) {
        throw new HttpError(401, "Authentication required", "UNAUTHENTICATED");
      }

      const db = await getDb();
      const currentTime = now();

      const rows = await db.attendance.findMany({
        where: {
          userId: actor.id,
          event: {
            status: "PUBLISHED",
            endTime: { lte: currentTime },
            feedback: { none: { userId: actor.id } },
          },
        },
        orderBy: [{ event: { endTime: "desc" } }, { eventId: "asc" }],
        select: {
          event: {
            select: {
              id: true,
              title: true,
              endTime: true,
            },
          },
        },
      });

      return {
        items: rows.map((row) => ({
          eventId: row.event.id,
          title: row.event.title,
          endTime: row.event.endTime.toISOString(),
        })),
      };
    },
  };
}

const defaultFeedbackService = createFeedbackService();

export const submitFeedback = (...args) =>
  defaultFeedbackService.submitFeedback(...args);
export const listPendingFeedback = (...args) =>
  defaultFeedbackService.listPendingFeedback(...args);
