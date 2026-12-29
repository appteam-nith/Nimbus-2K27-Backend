import { getDb as defaultGetDb } from "../lib/db.js";
import { HttpError } from "../utils/httpError.js";

const ACTIVE = { isActive: true, deletedAt: null };

/**
 * Club pictures. They are small and few, so they live in the database, where the usual
 * backup covers them, and stay in memory once somebody asked for them.
 * @param {{ getDb?: () => Promise<any>, now?: () => Date }} [deps]
 */
export function createClubLogosService({ getDb = defaultGetDb, now = () => new Date() } = {}) {
  /** @type {Map<string, Buffer>} */
  const cache = new Map();

  /** Admins may change every club, an organizer only the clubs they lead. */
  async function requireClub(db, clubId, actor) {
    const club = await db.club.findFirst({
      where: { id: clubId, ...ACTIVE },
      select: { id: true, name: true },
    });
    if (!club) throw new HttpError(404, "Club not found");
    if (String(actor.role).toUpperCase() === "ADMIN") return club;
    const leads = await db.clubMembership.findFirst({
      where: { clubId, userId: actor.id, status: "ACTIVE", memberRole: "LEAD" },
      select: { id: true },
    });
    if (!leads) {
      throw new HttpError(403, "You can only change the picture of your own club", "NOT_YOUR_CLUB");
    }
    return club;
  }

  return {
    /** Saves the picture. The address changes with it, so phones never show an old one. */
    async setLogo(clubId, data, actor) {
      const db = await getDb();
      const club = await requireClub(db, clubId, actor);
      const updatedAt = now();
      const logoUrl = `/leaderboards/clubs/${clubId}/logo?v=${updatedAt.getTime()}`;
      await db.$transaction([
        db.clubLogo.upsert({
          where: { clubId },
          update: { data, updatedAt },
          create: { clubId, data, updatedAt },
        }),
        db.club.update({ where: { id: clubId }, data: { logoUrl } }),
      ]);
      cache.set(clubId, data);
      return { club: { ...club, logoUrl } };
    },

    async removeLogo(clubId, actor) {
      const db = await getDb();
      const club = await requireClub(db, clubId, actor);
      await db.$transaction([
        db.clubLogo.deleteMany({ where: { clubId } }),
        db.club.update({ where: { id: clubId }, data: { logoUrl: null } }),
      ]);
      cache.delete(clubId);
      return { club: { ...club, logoUrl: null } };
    },

    /** @returns {Promise<Buffer>} */
    async getLogo(clubId) {
      const kept = cache.get(clubId);
      if (kept) return kept;
      const db = await getDb();
      const row = await db.clubLogo.findFirst({
        where: { clubId, club: ACTIVE },
        select: { data: true },
      });
      if (!row) throw new HttpError(404, "This club has no picture");
      const data = Buffer.from(row.data);
      // A picture uploaded while this one was read is newer.
      if (!cache.has(clubId)) cache.set(clubId, data);
      return data;
    },
  };
}
