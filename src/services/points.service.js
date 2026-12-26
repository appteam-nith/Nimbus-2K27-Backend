import { HttpError } from "../utils/httpError.js";
import { canManageEvent } from "./qr.service.js";

export const ATTENDANCE_POINTS = 15;
export const FEEDBACK_POINTS = 10;
export const SIGN_IN_POINTS = 10;
export const MINIMUM_WINNER_FLOOR = 15;
export const SOLO_CAP_RATIO = 0.75;

export const EVENT_POINT_TIERS = Object.freeze({
  SMALL: Object.freeze({ tier: "SMALL", pool: 60, soloCap: 45 }),
  STANDARD: Object.freeze({ tier: "STANDARD", pool: 120, soloCap: 90 }),
  FLAGSHIP: Object.freeze({ tier: "FLAGSHIP", pool: 180, soloCap: 135 }),
});

/**
 * Returns the pool and solo-cap configuration for an event tier.
 * @param {string} [tier]
 */
export function getTierConfig(tier = "STANDARD") {
  const key = String(tier ?? "STANDARD").trim().toUpperCase();
  return EVENT_POINT_TIERS[key] ?? EVENT_POINT_TIERS.STANDARD;
}

/**
 * Pure calculation engine for the Club Event & Workshop Point System.
 *
 * Formulas:
 * - Solo Winner (N = 1): min(P, C) where C = 75% of P
 * - Equal Winners (N >= 2): max(F, round(P / N))
 * - Ranked Winners (K ranks, r in 1..K): max(F, round(P * (K - r + 1) / [K(K + 1) / 2]))
 * - Ties in Ranked mode: slot averaging over occupied rank slots, rounded to nearest integer, floored at F
 * - Team events: every member of a winning team receives the full bonus for the team's standing
 *
 * @param {{
 *   tier?: "SMALL" | "STANDARD" | "FLAGSHIP",
 *   mode: "SOLO" | "EQUAL" | "RANKED",
 *   winners: Array<{ userIds: string[], teamName?: string | null, rank?: number | null }>,
 * }} params
 */
export function calculateWinnerBonuses({ tier = "STANDARD", mode, winners }) {
  const { pool, soloCap } = getTierConfig(tier);
  const F = MINIMUM_WINNER_FLOOR;

  if (mode === "SOLO") {
    const bonus = Math.min(pool, soloCap);
    return winners.map((entry) => ({
      ...entry,
      rank: 1,
      bonus,
    }));
  }

  if (mode === "EQUAL") {
    const n = winners.length;
    const bonus = Math.max(F, Math.round(pool / n));
    return winners.map((entry) => ({
      ...entry,
      rank: null,
      bonus,
    }));
  }

  // RANKED mode with slot-averaging for ties
  const K = winners.length;
  const denominator = (K * (K + 1)) / 2;
  const slotBonus = (slot) =>
    Math.max(F, Math.round((pool * (K - slot + 1)) / denominator));

  const byRank = new Map();
  for (const entry of winners) {
    if (!byRank.has(entry.rank)) byRank.set(entry.rank, []);
    byRank.get(entry.rank).push(entry);
  }

  const sortedRanks = [...byRank.keys()].sort((a, b) => a - b);
  const results = [];
  let currentSlot = 1;

  for (const rank of sortedRanks) {
    const group = byRank.get(rank);
    let slotSum = 0;
    for (let i = 0; i < group.length; i += 1) {
      slotSum += slotBonus(currentSlot + i);
    }
    const bonus = Math.max(F, Math.round(slotSum / group.length));
    for (const entry of group) {
      results.push({
        ...entry,
        rank,
        bonus,
      });
    }
    currentSlot += group.length;
  }

  return results;
}

async function defaultGetDb() {
  const mod = await import("../lib/prisma.js");
  return mod.prisma;
}

function formatLedgerEntry(row) {
  return {
    id: row.id,
    userId: row.userId ?? null,
    amount: row.amount,
    reason: String(row.reason).toLowerCase(),
    note: row.note ?? null,
    eventId: row.eventId ?? null,
    attendanceId: row.attendanceId ?? null,
    awardedById: row.awardedById ?? null,
    reversesEntryId: row.reversesEntryId ?? null,
    idempotencyKey: row.idempotencyKey ?? null,
    event: row.event ?? null,
    createdAt: row.createdAt ? row.createdAt.toISOString() : null,
  };
}

const LEDGER_ENTRY_SELECT = {
  id: true,
  userId: true,
  amount: true,
  reason: true,
  note: true,
  eventId: true,
  attendanceId: true,
  awardedById: true,
  reversesEntryId: true,
  idempotencyKey: true,
  createdAt: true,
  event: {
    select: {
      id: true,
      title: true,
    },
  },
};

/**
 * Awards flat +15 attendance points strictly once inside an active Prisma transaction.
 *
 * @param {any} tx
 * @param {{
 *   attendance: { id: string, eventId: string, markedAt: Date },
 *   userId: string,
 *   eventId: string,
 *   event?: { id?: string, title?: string } | null,
 * }} ctx
 * @returns {Promise<{ pointsAwarded: number, ledgerEntryId: string | null }>}
 */
export async function awardAttendancePoints(tx, { attendance, userId, eventId, event }) {
  if (!tx.pointsLedger?.create) {
    return { pointsAwarded: 0, ledgerEntryId: null };
  }

  let title = event?.title;
  if (!title && tx.event?.findUnique) {
    const row = await tx.event.findUnique({
      where: { id: eventId },
      select: { id: true, title: true },
    });
    title = row?.title;
  }

  const entry = await tx.pointsLedger.create({
    data: {
      userId,
      amount: ATTENDANCE_POINTS,
      reason: "ATTENDANCE",
      note: title ? `Attendance: ${title}` : "Event attendance",
      eventId,
      attendanceId: attendance.id,
      idempotencyKey: `attendance:${attendance.id}`,
    },
    select: { id: true, amount: true },
  });

  return {
    pointsAwarded: entry.amount,
    ledgerEntryId: entry.id,
  };
}

/**
 * Awards the feedback points inside the transaction that saves the feedback.
 * One feedback per event and user means the points come once too.
 *
 * @param {any} tx
 * @param {{ userId: string, event: { id: string, title: string } }} ctx
 * @returns {Promise<number>} the points awarded
 */
export async function awardFeedbackPoints(tx, { userId, event }) {
  await tx.pointsLedger.create({
    data: {
      userId,
      amount: FEEDBACK_POINTS,
      reason: "FEEDBACK",
      note: `Feedback: ${event.title}`,
      eventId: event.id,
      idempotencyKey: `feedback:${event.id}:${userId}`,
    },
  });
  return FEEDBACK_POINTS;
}

/**
 * Awards the points for the first sign-in. The key makes later sign-ins, also two at
 * the same moment, add nothing.
 *
 * @param {any} tx
 * @param {string} userId
 */
export async function awardSignInPoints(tx, userId) {
  await tx.pointsLedger.createMany({
    data: [
      {
        userId,
        amount: SIGN_IN_POINTS,
        reason: "SIGN_IN",
        note: "First sign-in",
        idempotencyKey: `sign-in:${userId}`,
      },
    ],
    skipDuplicates: true,
  });
}

/**
 * Returns the user's total points balance summed from the append-only ledger.
 *
 * @param {string} userId
 * @param {any} [client]
 * @returns {Promise<number>}
 */
export async function getUserTotalPoints(userId, client) {
  const db = client ?? (await defaultGetDb());
  const result = await db.pointsLedger.aggregate({
    where: { userId },
    _sum: { amount: true },
  });
  return result._sum.amount ?? 0;
}

/**
 * Returns paginated points history entries for a user.
 *
 * @param {string} userId
 * @param {{ limit?: number, offset?: number }} [options]
 * @param {any} [client]
 */
export async function getUserPointsHistory(
  userId,
  { limit = 20, offset = 0 } = {},
  client
) {
  const db = client ?? (await defaultGetDb());
  const [items, totalPoints] = await Promise.all([
    db.pointsLedger.findMany({
      where: { userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
      skip: offset,
      select: LEDGER_ENTRY_SELECT,
    }),
    getUserTotalPoints(userId, db),
  ]);

  return {
    totalPoints,
    items: items.map(formatLedgerEntry),
  };
}

function buildWinnerNote({ mode, rank, teamName, eventTitle, customNote }) {
  let label;
  if (mode === "SOLO") {
    label = "Solo winner";
  } else if (mode === "EQUAL") {
    label = "Equal winner";
  } else {
    label = `Rank ${rank} winner`;
  }
  const teamPart = teamName ? ` (${teamName})` : "";
  const base = `${label}${teamPart} — ${eventTitle}`;
  return customNote ? `${base}: ${customNote}` : base;
}

/** Serialises result changes for one event until the transaction ends. */
async function lockEvent(tx, eventId) {
  if (tx.$queryRaw) {
    await tx.$queryRaw`SELECT id FROM events WHERE id = ${eventId}::uuid FOR UPDATE`;
  }
}

/**
 * Member 8 — Points Service with injectable dependencies.
 * Implements the Club Event & Workshop Point System.
 * @param {{ getDb?: () => Promise<any> }} [deps]
 */
export function createPointsService({ getDb = defaultGetDb, now = () => new Date() } = {}) {
  async function loadAndValidateForResults(db, eventId, winners, actor) {
    if (!actor?.id) throw new HttpError(401, "Authentication required");
    const actorRole = String(actor.role ?? "").toUpperCase();
    if (actorRole !== "ADMIN" && actorRole !== "ORGANIZER") {
      throw new HttpError(403, "Only admins or organizers can declare event results");
    }

    const event = await db.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        status: true,
        endTime: true,
        pointTier: true,
        createdById: true,
        organizers: {
          where: { userId: actor.id },
          take: 1,
          select: { userId: true },
        },
      },
    });

    if (!event) {
      throw new HttpError(404, "Event not found");
    }

    if (actorRole !== "ADMIN" && !canManageEvent(actor, event)) {
      throw new HttpError(403, "You are not allowed to declare results for this event");
    }

    if (event.status !== "PUBLISHED") {
      throw new HttpError(
        409,
        `Cannot declare results for an event with status '${String(event.status).toLowerCase()}'`
      );
    }

    // Point system, section 5: results are declared after the event concludes.
    if (event.endTime > now()) {
      throw new HttpError(409, "Cannot declare results before the event has ended", "EVENT_NOT_ENDED");
    }

    const allUserIds = winners.flatMap((w) => w.userIds);

    // Nobody awards themselves, and whoever runs the event cannot win it (otherwise
    // two organizers could simply award each other).
    if (allUserIds.includes(actor.id)) {
      throw new HttpError(403, "You cannot award winner points to yourself");
    }
    const staffWinner =
      allUserIds.includes(event.createdById) ||
      (await db.eventOrganizer.findFirst({
        where: { eventId, userId: { in: allUserIds } },
        select: { userId: true },
      }));
    if (staffWinner) {
      throw new HttpError(403, "The event's creator and organizers cannot be its winners");
    }

    // Verify all winning users exist and are active.
    const users = await db.user.findMany({
      where: { id: { in: allUserIds } },
      select: { id: true, name: true, isActive: true, deletedAt: true },
    });
    const activeById = new Map(
      users
        .filter((u) => u.isActive && u.deletedAt === null)
        .map((u) => [u.id, u])
    );
    for (const userId of allUserIds) {
      if (!activeById.has(userId)) {
        throw new HttpError(404, `Winner user '${userId}' not found or inactive`);
      }
    }

    const attended = await db.attendance.findMany({
      where: { eventId, userId: { in: allUserIds } },
      select: { userId: true },
    });
    const present = new Set(attended.map((a) => a.userId));
    const absent = allUserIds.filter((id) => !present.has(id));
    if (absent.length > 0) {
      const names = absent.map((id) => activeById.get(id).name).join(", ");
      throw new HttpError(
        409,
        `Only students who checked in can win. Not checked in: ${names}`,
        "WINNER_NOT_CHECKED_IN"
      );
    }

    return event;
  }

  return {
    /**
     * The winners of an event that still hold their bonus, best first. An empty
     * list means results are not declared yet.
     * @param {string} eventId
     * @param {{ id: string, role?: string }} actor
     */
    async getEventResults(eventId, actor) {
      if (!actor?.id) throw new HttpError(401, "Authentication required");
      const db = await getDb();
      const event = await db.event.findUnique({
        where: { id: eventId },
        select: {
          id: true,
          pointTier: true,
          createdById: true,
          organizers: { where: { userId: actor.id }, take: 1, select: { userId: true } },
        },
      });
      if (!event) throw new HttpError(404, "Event not found");
      if (!canManageEvent(actor, event)) {
        throw new HttpError(403, "You are not allowed to see results for this event");
      }
      const rows = await db.pointsLedger.findMany({
        where: { eventId, reason: "WINNER_BONUS", reversedBy: null },
        orderBy: [{ amount: "desc" }, { createdAt: "asc" }, { id: "asc" }],
        select: { userId: true, amount: true, note: true, user: { select: { name: true } } },
      });
      return {
        eventId: event.id,
        tier: String(event.pointTier ?? "STANDARD").toLowerCase(),
        winners: rows.map((row) => ({
          userId: row.userId,
          name: row.user.name,
          amount: row.amount,
          note: row.note ?? null,
        })),
      };
    },

    /**
     * Declares event results and credits computed winner bonuses into the ledger.
     * Rejects if active (unreversed) WINNER_BONUS entries already exist for the event.
     *
     * @param {string} eventId
     * @param {ReturnType<import("../validators/points.validator.js").validateDeclareResultsBody>} input
     * @param {{ id: string, role?: string }} actor
     */
    async declareEventResults(eventId, input, actor) {
      const db = await getDb();
      const event = await loadAndValidateForResults(db, eventId, input.winners, actor);

      const calculated = calculateWinnerBonuses({
        tier: event.pointTier ?? "STANDARD",
        mode: input.mode,
        winners: input.winners,
      });

      const declare = async (tx) => {
        await lockEvent(tx, event.id);
        const existingBonuses = await tx.pointsLedger.findMany({
          where: { eventId, reason: "WINNER_BONUS", reversedBy: null },
          select: { id: true },
        });
        if (existingBonuses.length > 0) {
          throw new HttpError(
            409,
            "Results have already been declared for this event; use PUT to revise results"
          );
        }

        const created = [];
        for (const item of calculated) {
          const note = buildWinnerNote({
            mode: input.mode,
            rank: item.rank,
            teamName: item.teamName,
            eventTitle: event.title,
            customNote: input.note,
          });
          for (const userId of item.userIds) {
            const row = await tx.pointsLedger.create({
              data: {
                userId,
                amount: item.bonus,
                reason: "WINNER_BONUS",
                note,
                eventId: event.id,
                awardedById: actor.id,
                ...(input.idempotencyKey
                  ? { idempotencyKey: `${input.idempotencyKey}:${event.id}:${userId}` }
                  : {}),
              },
              select: LEDGER_ENTRY_SELECT,
            });
            created.push(formatLedgerEntry(row));
          }
        }
        return created;
      };

      let entries;
      try {
        entries = await db.$transaction(declare);
      } catch (err) {
        // Keys stay used after a reversal, because ledger rows are never removed.
        if (err?.code === "P2002") {
          throw new HttpError(409, "This idempotencyKey has already been used for this event");
        }
        throw err;
      }

      return {
        eventId: event.id,
        tier: String(event.pointTier ?? "STANDARD").toLowerCase(),
        mode: input.mode.toLowerCase(),
        awardsCount: entries.length,
        entries,
      };
    },

    /**
     * Revises previously declared event results by appending REVERSAL entries for
     * active WINNER_BONUS entries and recording the new results atomically.
     * Attendance points are never affected.
     *
     * @param {string} eventId
     * @param {ReturnType<import("../validators/points.validator.js").validateDeclareResultsBody>} input
     * @param {{ id: string, role?: string }} actor
     */
    async reviseEventResults(eventId, input, actor) {
      const db = await getDb();
      const event = await loadAndValidateForResults(db, eventId, input.winners, actor);

      const calculated = calculateWinnerBonuses({
        tier: event.pointTier ?? "STANDARD",
        mode: input.mode,
        winners: input.winners,
      });

      const result = await db.$transaction(async (tx) => {
        await lockEvent(tx, event.id);
        const activeBonuses = await tx.pointsLedger.findMany({
          where: {
            eventId,
            reason: "WINNER_BONUS",
            reversedBy: null,
          },
          select: LEDGER_ENTRY_SELECT,
        });

        const reversals = [];
        for (const original of activeBonuses) {
          const rev = await tx.pointsLedger.create({
            data: {
              userId: original.userId,
              amount: -original.amount,
              reason: "REVERSAL",
              note: input.note
                ? `Result revision: ${input.note}`
                : `Result revision for event ${event.title}`,
              eventId: original.eventId,
              awardedById: actor.id,
              reversesEntryId: original.id,
            },
            select: LEDGER_ENTRY_SELECT,
          });
          reversals.push(formatLedgerEntry(rev));
        }

        const entries = [];
        for (const item of calculated) {
          const note = buildWinnerNote({
            mode: input.mode,
            rank: item.rank,
            teamName: item.teamName,
            eventTitle: event.title,
            customNote: input.note,
          });
          for (const userId of item.userIds) {
            const row = await tx.pointsLedger.create({
              data: {
                userId,
                amount: item.bonus,
                reason: "WINNER_BONUS",
                note,
                eventId: event.id,
                awardedById: actor.id,
              },
              select: LEDGER_ENTRY_SELECT,
            });
            entries.push(formatLedgerEntry(row));
          }
        }

        return { reversals, entries };
      });

      return {
        eventId: event.id,
        tier: String(event.pointTier ?? "STANDARD").toLowerCase(),
        mode: input.mode.toLowerCase(),
        reversedCount: result.reversals.length,
        awardsCount: result.entries.length,
        entries: result.entries,
      };
    },

    /**
     * Creates an append-only REVERSAL entry negating an existing ledger entry.
     * Never mutates or deletes history. ADMIN only.
     *
     * @param {string} entryId
     * @param {{ note?: string | null }} options
     * @param {{ id: string, role?: string }} actor
     */
    async reversePointsEntry(entryId, { note = null } = {}, actor) {
      if (!actor?.id) throw new HttpError(401, "Authentication required");
      if (String(actor.role ?? "").toUpperCase() !== "ADMIN") {
        throw new HttpError(403, "Only admins can reverse points entries");
      }

      const db = await getDb();
      const original = await db.pointsLedger.findUnique({
        where: { id: entryId },
        select: {
          ...LEDGER_ENTRY_SELECT,
          reversedBy: { select: { id: true } },
        },
      });

      if (!original) {
        throw new HttpError(404, "Points ledger entry not found");
      }

      if (original.reason === "REVERSAL") {
        throw new HttpError(409, "Cannot reverse a reversal entry");
      }

      if (original.reversedBy) {
        throw new HttpError(409, "This points entry has already been reversed");
      }

      try {
        const reversal = await db.pointsLedger.create({
          data: {
            userId: original.userId,
            amount: -original.amount,
            reason: "REVERSAL",
            note: note ?? `Reversal of entry ${original.id}`,
            eventId: original.eventId,
            attendanceId: original.attendanceId,
            awardedById: actor.id,
            reversesEntryId: original.id,
          },
          select: LEDGER_ENTRY_SELECT,
        });

        const totalPoints = await getUserTotalPoints(original.userId, db);

        return {
          reversal: formatLedgerEntry(reversal),
          reversedEntryId: original.id,
          totalPoints,
        };
      } catch (err) {
        if (err?.code === "P2002") {
          throw new HttpError(409, "This points entry has already been reversed");
        }
        throw err;
      }
    },

    getUserPointsHistory: (userId, opts) =>
      getDb().then((db) => getUserPointsHistory(userId, opts, db)),
  };
}

const defaultPointsService = createPointsService();

export const declareEventResults = (...args) =>
  defaultPointsService.declareEventResults(...args);
export const reviseEventResults = (...args) =>
  defaultPointsService.reviseEventResults(...args);
export const reversePointsEntry = (...args) =>
  defaultPointsService.reversePointsEntry(...args);
