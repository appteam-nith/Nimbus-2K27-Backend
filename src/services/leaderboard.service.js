import { HttpError } from "../utils/httpError.js";
export { validateLeaderboardQuery } from "../validators/leaderboard.validator.js";

const DEFAULT_LEADERBOARD_LIMIT = 20;

async function defaultGetDb() {
  const mod = await import("../lib/prisma.js");
  return mod.prisma;
}

/**
 * Sorts clubs by admin-configured rank order (tieBreakOrder ASC),
 * then name ASC, then id ASC. Assigns sequential ranks (1, 2, 3...).
 *
 * Club points are intentionally hidden and disabled — even admins rank clubs
 * manually by moving them up/down or setting their order.
 *
 * @template {{ id: string, name: string, tieBreakOrder?: number }} T
 * @param {T[]} entries
 * @returns {Array<T & { rank: number }>}
 */
export function rankEntries(entries) {
  const sorted = [...entries].sort((a, b) => {
    const orderA = a.tieBreakOrder ?? 0;
    const orderB = b.tieBreakOrder ?? 0;
    if (orderA !== orderB) {
      return orderA - orderB;
    }
    const nameCmp = String(a.name ?? "").localeCompare(String(b.name ?? ""), "en", {
      sensitivity: "base",
    });
    if (nameCmp !== 0) return nameCmp;
    return String(a.id).localeCompare(String(b.id));
  });

  return sorted.map((entry, index) => ({
    ...entry,
    rank: index + 1,
  }));
}

function formatClubItem(club, rank) {
  return {
    rank,
    id: club.id,
    name: club.name,
    description: club.description ?? null,
    logoUrl: club.logoUrl ?? null,
  };
}

function requireAdminActor(actor) {
  if (!actor?.id) {
    throw new HttpError(401, "Authentication required");
  }
  if (String(actor.role ?? "").toUpperCase() !== "ADMIN") {
    throw new HttpError(403, "Only admins can modify the club leaderboard");
  }
}

function formatAuditEntry(row) {
  return {
    id: row.id,
    clubId: row.clubId,
    clubName: row.club?.name ?? null,
    adminId: row.adminId,
    admin: row.admin
      ? {
          id: row.admin.id,
          name: row.admin.name,
          email: row.admin.email,
        }
      : null,
    action: String(row.action).toLowerCase(),
    previousOrder: row.previousOrder ?? null,
    newOrder: row.newOrder ?? null,
    note: row.note ?? null,
    createdAt: row.createdAt ? row.createdAt.toISOString() : null,
  };
}

/**
 * Makes club ranking changes run one at a time. The lock is released when the
 * transaction ends. Must be the first statement, so later reads see the previous
 * change. (Skipped for test doubles without raw SQL.)
 */
async function lockClubRanking(tx) {
  if (tx.$executeRaw) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('club-leaderboard'))`;
  }
}

/**
 * Creates the leaderboard service (students by points, clubs by admin order).
 * Club points are not stored, returned, or editable — even by admins.
 * @param {{ getDb?: () => Promise<any>, now?: () => Date }} [deps]
 */
export function createLeaderboardService({
  getDb = defaultGetDb,
  now = () => new Date(),
} = {}) {
  async function loadOrderedActiveClubs(client) {
    const clubs = await client.club.findMany({
      where: { isActive: true, deletedAt: null },
      select: {
        id: true,
        name: true,
        description: true,
        logoUrl: true,
        tieBreakOrder: true,
      },
    });
    return rankEntries(clubs);
  }

  async function applyOrderWithAudit(tx, orderedClubs, actor, note, buildNote) {
    const audits = [];
    for (let i = 0; i < orderedClubs.length; i += 1) {
      const club = orderedClubs[i];
      const previousOrder = club.tieBreakOrder ?? 0;
      const newOrder = i;
      if (previousOrder === newOrder) continue;

      await tx.club.update({
        where: { id: club.id },
        data: { tieBreakOrder: newOrder },
      });

      const audit = await tx.clubLeaderboardAudit.create({
        data: {
          clubId: club.id,
          adminId: actor.id,
          action: "REORDER_TIED",
          previousOrder,
          newOrder,
          note: note ?? buildNote(club, previousOrder, newOrder),
        },
        select: {
          id: true,
          clubId: true,
          adminId: true,
          action: true,
          previousOrder: true,
          newOrder: true,
          createdAt: true,
        },
      });
      audits.push(audit);
    }
    return audits;
  }

  function formatAuditSummary(a) {
    return {
      id: a.id,
      clubId: a.clubId,
      adminId: a.adminId,
      action: String(a.action).toLowerCase(),
      previousOrder: a.previousOrder,
      newOrder: a.newOrder,
      createdAt: a.createdAt ? a.createdAt.toISOString() : now().toISOString(),
    };
  }

  return {
    /**
     * Students ranked by the sum of their points ledger rows.
     * Equal totals share a rank (1, 1, 3); ties are listed by name, then id.
     * A REVERSAL counts against the bucket of the entry it reverses.
     */
    async getStudentsLeaderboard({
      limit = DEFAULT_LEADERBOARD_LIMIT,
      offset = 0,
      userId = null,
    } = {}) {
      const db = await getDb();
      const student = {
        role: { in: ["STUDENT", "ORGANIZER"] },
        isActive: true,
        deletedAt: null,
      };

      // One snapshot, so a result revision can't land between the two reads.
      const [sums, reversals] = await db.$transaction(
        async (tx) => [
          await tx.pointsLedger.groupBy({
            by: ["userId", "reason"],
            where: { user: student },
            _sum: { amount: true },
          }),
          await tx.pointsLedger.findMany({
            where: { reason: "REVERSAL", user: student },
            select: {
              userId: true,
              amount: true,
              reversesEntry: { select: { reason: true } },
            },
          }),
        ],
        { isolationLevel: "RepeatableRead" }
      );

      const totals = new Map();
      const add = (id, reason, amount) => {
        const row = totals.get(id) ?? {
          totalPoints: 0,
          attendancePoints: 0,
          winnerPoints: 0,
          feedbackPoints: 0,
          signInPoints: 0,
        };
        row.totalPoints += amount;
        if (reason === "ATTENDANCE") row.attendancePoints += amount;
        if (reason === "WINNER_BONUS") row.winnerPoints += amount;
        if (reason === "FEEDBACK") row.feedbackPoints += amount;
        if (reason === "SIGN_IN") row.signInPoints += amount;
        totals.set(id, row);
      };
      for (const row of sums) {
        if (row.reason !== "REVERSAL") {
          add(row.userId, row.reason, row._sum.amount ?? 0);
        }
      }
      for (const row of reversals) {
        add(row.userId, row.reversesEntry?.reason, row.amount);
      }

      const scorers = [...totals].filter(([, t]) => t.totalPoints > 0);
      const users = await db.user.findMany({
        where: { id: { in: scorers.map(([id]) => id) } },
        select: { id: true, name: true, pictureUrl: true },
      });
      const userById = new Map(users.map((u) => [u.id, u]));

      const ranked = scorers
        .map(([id, t]) => ({
          userId: id,
          name: userById.get(id)?.name ?? "",
          pictureUrl: userById.get(id)?.pictureUrl ?? null,
          ...t,
        }))
        .sort(
          (a, b) =>
            b.totalPoints - a.totalPoints ||
            a.name.localeCompare(b.name, "en", { sensitivity: "base" }) ||
            a.userId.localeCompare(b.userId)
        );

      let rank = 0;
      const withRanks = ranked.map((entry, index) => {
        if (index === 0 || entry.totalPoints !== ranked[index - 1].totalPoints) {
          rank = index + 1;
        }
        return { rank, ...entry };
      });

      const items = withRanks.slice(offset, offset + limit);
      return {
        serverTime: now().toISOString(),
        mode: "students",
        items,
        me: withRanks.find((e) => e.userId === userId) ?? null,
        pagination: {
          limit,
          offset,
          total: withRanks.length,
          hasMore: offset + items.length < withRanks.length,
        },
      };
    },

    /**
     * Public clubs leaderboard ordered strictly by admin rank order.
     * No points are exposed.
     * @param {{ limit?: number, offset?: number }} [options]
     */
    async getClubsLeaderboard({
      limit = DEFAULT_LEADERBOARD_LIMIT,
      offset = 0,
    } = {}) {
      const db = await getDb();
      const currentTime = now();

      const ranked = await loadOrderedActiveClubs(db);
      const pageItems = ranked
        .slice(offset, offset + limit)
        .map((c) => formatClubItem(c, c.rank));

      return {
        serverTime: currentTime.toISOString(),
        mode: "clubs",
        items: pageItems,
        pagination: {
          limit,
          offset,
          total: ranked.length,
          hasMore: offset + pageItems.length < ranked.length,
        },
      };
    },

    /**
     * Admin-only: adds a new club (or reactivates a removed club with the same name)
     * at the end of the ranking and records an audit entry.
     */
    async addClub(input, actor) {
      requireAdminActor(actor);
      if (input.initialPoints !== undefined || input.points !== undefined) {
        throw new HttpError(
          400,
          "Club points are disabled; clubs are ranked manually by admins"
        );
      }

      const db = await getDb();

      const result = await db.$transaction(async (tx) => {
        await lockClubRanking(tx);
        const existing = await tx.club.findUnique({
          where: { name: input.name },
          select: { id: true, isActive: true, deletedAt: true },
        });
        if (existing && existing.isActive && existing.deletedAt === null) {
          throw new HttpError(409, `Club '${input.name}' already exists`);
        }

        const activeClubs = await loadOrderedActiveClubs(tx);
        const nextOrder = activeClubs.length;
        const clubSelect = {
          id: true,
          name: true,
          description: true,
          logoUrl: true,
          tieBreakOrder: true,
        };

        const club = existing
          ? await tx.club.update({
              where: { id: existing.id },
              data: {
                description: input.description,
                logoUrl: input.logoUrl,
                tieBreakOrder: nextOrder,
                isActive: true,
                deletedAt: null,
              },
              select: clubSelect,
            })
          : await tx.club.create({
              data: {
                name: input.name,
                description: input.description,
                logoUrl: input.logoUrl,
                tieBreakOrder: nextOrder,
                isActive: true,
              },
              select: clubSelect,
            });

        const audit = await tx.clubLeaderboardAudit.create({
          data: {
            clubId: club.id,
            adminId: actor.id,
            action: "ADD_CLUB",
            newOrder: nextOrder,
            note: input.note ?? `Added club ${club.name}`,
          },
          select: {
            id: true,
            action: true,
            createdAt: true,
            adminId: true,
          },
        });

        return { club, rank: nextOrder + 1, audit };
      });

      return {
        club: formatClubItem(result.club, result.rank),
        audit: {
          id: result.audit.id,
          adminId: result.audit.adminId,
          action: String(result.audit.action).toLowerCase(),
          createdAt: result.audit.createdAt
            ? result.audit.createdAt.toISOString()
            : now().toISOString(),
        },
      };
    },

    /**
     * Admin-only: removes (soft-deactivates) a club from the leaderboard,
     * compacts remaining ranks, and records an audit entry.
     */
    async removeClub(clubId, { note = null } = {}, actor) {
      requireAdminActor(actor);
      const db = await getDb();

      const currentTime = now();

      const audit = await db.$transaction(async (tx) => {
        await lockClubRanking(tx);
        const club = await tx.club.findUnique({
          where: { id: clubId },
          select: { id: true, name: true, tieBreakOrder: true, isActive: true, deletedAt: true },
        });
        if (!club || !club.isActive || club.deletedAt !== null) {
          throw new HttpError(404, "Club not found");
        }

        await tx.club.update({
          where: { id: clubId },
          data: {
            isActive: false,
            deletedAt: currentTime,
          },
        });

        const removeAudit = await tx.clubLeaderboardAudit.create({
          data: {
            clubId,
            adminId: actor.id,
            action: "REMOVE_CLUB",
            previousOrder: club.tieBreakOrder ?? 0,
            note: note ?? `Removed club ${club.name}`,
          },
          select: {
            id: true,
            action: true,
            createdAt: true,
            adminId: true,
          },
        });

        const remaining = await loadOrderedActiveClubs(tx);
        for (let i = 0; i < remaining.length; i += 1) {
          if ((remaining[i].tieBreakOrder ?? 0) !== i) {
            await tx.club.update({
              where: { id: remaining[i].id },
              data: { tieBreakOrder: i },
            });
          }
        }

        return removeAudit;
      });

      return {
        removed: true,
        clubId,
        audit: {
          id: audit.id,
          adminId: audit.adminId,
          action: String(audit.action).toLowerCase(),
          createdAt: audit.createdAt
            ? audit.createdAt.toISOString()
            : currentTime.toISOString(),
        },
      };
    },

    /**
     * Admin-only: moves a single club up or down in the ranking (or to an explicit
     * 1-based position) and records audit entries for affected ranks.
     */
    async moveClub(clubId, { direction = null, steps = 1, position = null, note = null }, actor) {
      requireAdminActor(actor);
      const db = await getDb();

      const result = await db.$transaction(async (tx) => {
        await lockClubRanking(tx);
        const ordered = await loadOrderedActiveClubs(tx);
        const currentIndex = ordered.findIndex((c) => c.id === clubId);
        if (currentIndex === -1) {
          throw new HttpError(404, "Club not found");
        }

        let targetIndex;
        if (position !== null && position !== undefined) {
          targetIndex = Math.max(0, Math.min(ordered.length - 1, position - 1));
        } else if (direction === "up") {
          targetIndex = Math.max(0, currentIndex - steps);
        } else {
          targetIndex = Math.min(ordered.length - 1, currentIndex + steps);
        }

        const [moved] = ordered.splice(currentIndex, 1);
        ordered.splice(targetIndex, 0, moved);

        const audits = await applyOrderWithAudit(
          tx,
          ordered,
          actor,
          note,
          (club, prevOrder, nextOrder) =>
            `Moved ${club.name} from rank ${prevOrder + 1} to ${nextOrder + 1}`
        );

        return {
          clubId,
          previousRank: currentIndex + 1,
          newRank: targetIndex + 1,
          items: ordered.map((c, idx) => formatClubItem(c, idx + 1)),
          audits,
        };
      });

      return {
        clubId: result.clubId,
        previousRank: result.previousRank,
        newRank: result.newRank,
        items: result.items,
        audits: result.audits.map(formatAuditSummary),
      };
    },

    /**
     * Admin-only: sets explicit club ranking order and records audit entries.
     * Any active clubs omitted from `orderedClubIds` remain after them in their existing order.
     */
    async reorderClubs({ orderedClubIds, note = null }, actor) {
      requireAdminActor(actor);
      const db = await getDb();

      const result = await db.$transaction(async (tx) => {
        await lockClubRanking(tx);
        const activeClubs = await loadOrderedActiveClubs(tx);
        const byId = new Map(activeClubs.map((c) => [c.id, c]));
        for (const id of orderedClubIds) {
          if (!byId.has(id)) {
            throw new HttpError(404, `Club '${id}' not found or inactive`);
          }
        }

        const specifiedSet = new Set(orderedClubIds);
        const ordered = [
          ...orderedClubIds.map((id) => byId.get(id)),
          ...activeClubs.filter((c) => !specifiedSet.has(c.id)),
        ];

        const audits = await applyOrderWithAudit(
          tx,
          ordered,
          actor,
          note,
          (club, _prevOrder, nextOrder) =>
            `Set rank ${nextOrder + 1} for ${club.name}`
        );

        return {
          items: ordered.map((c, idx) => formatClubItem(c, idx + 1)),
          audits,
        };
      });

      return {
        updatedCount: result.audits.length,
        orderedClubIds,
        items: result.items,
        audits: result.audits.map(formatAuditSummary),
      };
    },

    /** Alias kept for backwards compatibility with callers using `reorderTiedClubs`. */
    reorderTiedClubs(input, actor) {
      return this.reorderClubs(input, actor);
    },

    /**
     * Admin-only: lists audit entries showing which admin changed the club leaderboard
     * ranking and when. Points fields and legacy point-edit entries are excluded.
     */
    async getAuditHistory({ limit = DEFAULT_LEADERBOARD_LIMIT, offset = 0 } = {}, actor) {
      requireAdminActor(actor);
      const db = await getDb();

      const items = await db.clubLeaderboardAudit.findMany({
        where: { action: { not: "EDIT_POINTS" } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit,
        skip: offset,
        select: {
          id: true,
          clubId: true,
          adminId: true,
          action: true,
          previousOrder: true,
          newOrder: true,
          note: true,
          createdAt: true,
          club: { select: { name: true } },
          admin: { select: { id: true, name: true, email: true } },
        },
      });

      return {
        items: items.map(formatAuditEntry),
      };
    },
  };
}

const defaultLeaderboardService = createLeaderboardService();

export const getClubsLeaderboard = (...args) =>
  defaultLeaderboardService.getClubsLeaderboard(...args);

export const getStudentsLeaderboard = (...args) =>
  defaultLeaderboardService.getStudentsLeaderboard(...args);
