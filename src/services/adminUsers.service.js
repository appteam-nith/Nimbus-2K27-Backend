import { HttpError } from "../utils/httpError.js";

async function defaultGetDb() {
  const mod = await import("../lib/prisma.js");
  return mod.prisma;
}

const ADMIN_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  isActive: true,
  tokenVersion: true,
  deletedAt: true,
  updatedAt: true,
};

const USER_LIST_SELECT = {
  ...ADMIN_USER_SELECT,
  studentProfile: { select: { rollNumber: true } },
  // The club they run events for, as sign-in picks it.
  memberships: {
    where: { status: "ACTIVE", club: { isActive: true, deletedAt: null } },
    orderBy: [{ memberRole: "desc" }, { joinedAt: "asc" }, { id: "asc" }],
    take: 1,
    select: { club: { select: { id: true, name: true } } },
  },
};

function formatListedUser(user) {
  return {
    ...formatAdminUser(user),
    rollNumber: user.studentProfile?.rollNumber ?? null,
    club: user.memberships?.[0]?.club ?? null,
  };
}

function formatAdminUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    isActive: user.isActive,
    updatedAt: user.updatedAt ? user.updatedAt.toISOString() : null,
  };
}

/**
 * Admin-only user management service (role changes and activation/deactivation).
 * Role changes and deactivations revoke refresh tokens and bump tokenVersion so
 * existing access tokens stop working immediately.
 *
 * @param {{ getDb?: () => Promise<any>, now?: () => Date }} [deps]
 */
export function createAdminUsersService({
  getDb = defaultGetDb,
  now = () => new Date(),
} = {}) {
  function requireAdmin(actor) {
    if (!actor?.id) {
      throw new HttpError(401, "Authentication required", "UNAUTHENTICATED");
    }
    if (String(actor.role ?? "").toUpperCase() !== "ADMIN") {
      throw new HttpError(403, "Only admins can manage users", "FORBIDDEN");
    }
  }

  /** Makes the club the one this organizer leads. */
  async function assignClub(tx, userId, clubId) {
    const club = await tx.club.findUnique({
      where: { id: clubId },
      select: { isActive: true, deletedAt: true },
    });
    if (!club || !club.isActive || club.deletedAt !== null) {
      throw new HttpError(404, "Club not found", "CLUB_NOT_FOUND");
    }
    await tx.clubMembership.updateMany({
      where: { userId, memberRole: "LEAD", clubId: { not: clubId } },
      data: { memberRole: "MEMBER" },
    });
    await tx.clubMembership.upsert({
      where: { clubId_userId: { clubId, userId } },
      update: { status: "ACTIVE", memberRole: "LEAD", leftAt: null },
      create: { clubId, userId, status: "ACTIVE", memberRole: "LEAD" },
    });
  }

  return {
    /** Every account that is not deleted, by name. Search covers name, email and roll number. */
    async listUsers({ limit, offset, search = null, role = null }, actor) {
      requireAdmin(actor);
      const db = await getDb();
      const contains = { contains: search, mode: "insensitive" };
      const where = {
        deletedAt: null,
        ...(role ? { role } : {}),
        ...(search
          ? {
              OR: [
                { name: contains },
                { email: contains },
                { studentProfile: { rollNumber: contains } },
              ],
            }
          : {}),
      };
      const [total, rows] = await Promise.all([
        db.user.count({ where }),
        db.user.findMany({
          where,
          orderBy: [{ name: "asc" }, { id: "asc" }],
          take: limit,
          skip: offset,
          select: USER_LIST_SELECT,
        }),
      ]);
      return {
        items: rows.map(formatListedUser),
        pagination: { limit, offset, total, hasMore: offset + rows.length < total },
      };
    },

    /** One user with their points entries, newest first, for finding one to reverse. */
    async getUserPoints(targetUserId, { limit, offset }, actor) {
      requireAdmin(actor);
      const db = await getDb();
      const user = await db.user.findUnique({
        where: { id: targetUserId },
        select: USER_LIST_SELECT,
      });
      if (!user || user.deletedAt !== null) {
        throw new HttpError(404, "User not found", "USER_NOT_FOUND");
      }
      const where = { userId: targetUserId };
      const [sum, total, rows] = await Promise.all([
        db.pointsLedger.aggregate({ where, _sum: { amount: true } }),
        db.pointsLedger.count({ where }),
        db.pointsLedger.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: limit,
          skip: offset,
          select: {
            id: true,
            amount: true,
            reason: true,
            note: true,
            createdAt: true,
            event: { select: { id: true, title: true } },
            reversedBy: { select: { id: true } },
          },
        }),
      ]);
      return {
        user: formatListedUser(user),
        totalPoints: sum._sum.amount ?? 0,
        items: rows.map((row) => ({
          id: row.id,
          amount: row.amount,
          reason: String(row.reason).toLowerCase(),
          note: row.note ?? null,
          event: row.event ?? null,
          createdAt: row.createdAt.toISOString(),
          reversible: row.reason !== "REVERSAL" && !row.reversedBy,
        })),
        pagination: { limit, offset, total, hasMore: offset + rows.length < total },
      };
    },

    async updateUserRole(targetUserId, role, actor, { clubId = null } = {}) {
      requireAdmin(actor);
      if (targetUserId === actor.id) {
        throw new HttpError(409, "You cannot change your own role", "SELF_MODIFICATION_FORBIDDEN");
      }

      const db = await getDb();
      const currentTime = now();

      const updated = await db.$transaction(async (tx) => {
        const target = await tx.user.findUnique({
          where: { id: targetUserId },
          select: ADMIN_USER_SELECT,
        });
        if (!target || target.deletedAt !== null) {
          throw new HttpError(404, "User not found", "USER_NOT_FOUND");
        }
        if (clubId) {
          await assignClub(tx, targetUserId, clubId);
        } else if (target.role === role) {
          return target;
        }

        await tx.refreshToken.updateMany({
          where: { userId: targetUserId, revokedAt: null },
          data: { revokedAt: currentTime },
        });
        return tx.user.update({
          where: { id: targetUserId },
          data: {
            role,
            tokenVersion: { increment: 1 },
          },
          select: ADMIN_USER_SELECT,
        });
      });

      return { user: formatAdminUser(updated) };
    },

    async updateUserStatus(targetUserId, isActive, actor) {
      requireAdmin(actor);
      if (targetUserId === actor.id) {
        throw new HttpError(
          409,
          "You cannot change your own active status",
          "SELF_MODIFICATION_FORBIDDEN"
        );
      }

      const db = await getDb();
      const currentTime = now();

      const updated = await db.$transaction(async (tx) => {
        const target = await tx.user.findUnique({
          where: { id: targetUserId },
          select: ADMIN_USER_SELECT,
        });
        if (!target || target.deletedAt !== null) {
          throw new HttpError(404, "User not found", "USER_NOT_FOUND");
        }
        if (target.isActive === isActive) {
          return target;
        }

        if (!isActive) {
          await tx.refreshToken.updateMany({
            where: { userId: targetUserId, revokedAt: null },
            data: { revokedAt: currentTime },
          });
        }
        return tx.user.update({
          where: { id: targetUserId },
          data: {
            isActive,
            ...(!isActive ? { tokenVersion: { increment: 1 } } : {}),
          },
          select: ADMIN_USER_SELECT,
        });
      });

      return { user: formatAdminUser(updated) };
    },
  };
}

const defaultAdminUsersService = createAdminUsersService();

export const listUsers = (...args) => defaultAdminUsersService.listUsers(...args);
export const getUserPoints = (...args) => defaultAdminUsersService.getUserPoints(...args);

export const updateUserRole = (...args) =>
  defaultAdminUsersService.updateUserRole(...args);
export const updateUserStatus = (...args) =>
  defaultAdminUsersService.updateUserStatus(...args);
