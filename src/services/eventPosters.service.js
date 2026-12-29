import { getDb as defaultGetDb } from "../lib/db.js";
import { HttpError } from "../utils/httpError.js";
import { makePoster as defaultMakePoster } from "../utils/posterImage.js";
import { canManageEvent } from "./qr.service.js";

/** How many files stay in memory, about 10 MB. */
const MAX_KEPT = 100;

/**
 * Event posters. Like club pictures they live in the database, where the usual backup
 * covers them. The ones asked for last stay in memory.
 * @param {{ getDb?: () => Promise<any>, now?: () => Date, makePoster?: typeof defaultMakePoster }} [deps]
 */
export function createEventPostersService({
  getDb = defaultGetDb,
  now = () => new Date(),
  makePoster = defaultMakePoster,
} = {}) {
  /** @type {Map<string, Buffer>} the oldest first */
  const kept = new Map();
  /** Counts changes, so that a read that started before one is not kept. */
  let changes = 0;

  function forget(eventId) {
    changes++;
    kept.delete(`${eventId}:large`);
    kept.delete(`${eventId}:small`);
  }

  function keep(key, file) {
    kept.delete(key);
    kept.set(key, file);
    if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
  }

  /** The same people who may edit the event may change its poster. */
  async function requireEvent(db, eventId, actor) {
    const event = await db.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        status: true,
        createdById: true,
        organizers: { where: { userId: actor.id }, take: 1, select: { userId: true } },
      },
    });
    if (!event) throw new HttpError(404, "Event not found");
    if (!canManageEvent(actor, event)) {
      throw new HttpError(403, "You are not allowed to manage this event");
    }
    if (event.status === "CANCELLED") {
      throw new HttpError(409, "Cannot edit a cancelled event");
    }
  }

  return {
    /** Saves the poster. The address changes with it, so phones never show an old one. */
    async setPoster(eventId, file, actor) {
      const db = await getDb();
      await requireEvent(db, eventId, actor);
      const { large, small } = await makePoster(file);
      const updatedAt = now();
      const posterUrl = `/events/${eventId}/poster?v=${updatedAt.getTime()}`;
      await db.$transaction([
        db.eventPoster.upsert({
          where: { eventId },
          update: { large, small, updatedAt },
          create: { eventId, large, small, updatedAt },
        }),
        db.event.update({ where: { id: eventId }, data: { posterUrl } }),
      ]);
      forget(eventId);
      return { eventId, posterUrl };
    },

    async removePoster(eventId, actor) {
      const db = await getDb();
      await requireEvent(db, eventId, actor);
      await db.$transaction([
        db.eventPoster.deleteMany({ where: { eventId } }),
        db.event.update({ where: { id: eventId }, data: { posterUrl: null } }),
      ]);
      forget(eventId);
      return { eventId, posterUrl: null };
    },

    /**
     * Needs no account, like the events themselves. A draft can only be found by somebody
     * who knows its random id.
     * @param {string} eventId
     * @param {"large" | "small"} size
     * @returns {Promise<Buffer>}
     */
    async getPoster(eventId, size) {
      const key = `${eventId}:${size}`;
      let file = kept.get(key);
      if (!file) {
        const before = changes;
        const db = await getDb();
        const row = await db.eventPoster.findUnique({
          where: { eventId },
          select: { [size]: true },
        });
        if (!row) throw new HttpError(404, "This event has no poster");
        file = Buffer.from(row[size]);
        if (changes !== before) return file;
      }
      keep(key, file);
      return file;
    },
  };
}
