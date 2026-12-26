import { prisma } from "../../lib/prisma.js";
import {
    getAttendanceHistoryForUser,
    getAttendedCountForUser,
    getTotalPointsForUser,
} from "./profile.adapters.js";
import { withStudyDetails } from "../../services/rollNumber.service.js";
import { AppError } from "./profile.validation.js";

/**
 * Default membership visibility rule for the Profile screen:
 *   - Include ACTIVE and PENDING memberships.
 *   - Exclude INACTIVE memberships and clubs that are inactive or soft-deleted.
 */
export const PROFILE_VISIBLE_MEMBERSHIP_STATUSES = ["ACTIVE", "PENDING"];

const USER_PROFILE_SELECT = {
    id: true,
    name: true,
    email: true,
    emailVerified: true,
    pictureUrl: true,
    role: true,
    isActive: true,
    deletedAt: true,
    studentProfile: {
        select: {
            rollNumber: true,
            department: true,
            yearOfStudy: true,
            verificationStatus: true,
            createdAt: true,
            updatedAt: true,
        },
    },
};

const STUDENT_PROFILE_SELECT = {
    rollNumber: true,
    department: true,
    yearOfStudy: true,
    verificationStatus: true,
    createdAt: true,
    updatedAt: true,
};

async function getActiveUserOrThrow(userId, client = prisma) {
    const user = await client.user.findUnique({
        where: { id: userId },
        select: USER_PROFILE_SELECT,
    });

    if (!user) {
        throw new AppError(401, "Authenticated user not found");
    }

    if (!user.isActive || user.deletedAt !== null) {
        throw new AppError(403, "User account is inactive or deleted");
    }

    return user;
}

function formatProfile(user) {
    const sp = withStudyDetails(user.studentProfile);

    return {
        id: user.id,
        name: user.name,
        email: user.email,
        emailVerified: user.emailVerified,
        pictureUrl: user.pictureUrl,
        role: user.role,
        studentProfile: sp
            ? {
                  rollNumber: sp.rollNumber,
                  department: sp.department,
                  yearOfStudy: sp.yearOfStudy,
                  verificationStatus: sp.verificationStatus,
                  createdAt: sp.createdAt,
                  updatedAt: sp.updatedAt,
              }
            : null,
        isProfileComplete: Boolean(
            sp &&
                sp.rollNumber &&
                sp.department &&
                sp.yearOfStudy !== null
        ),
    };
}

async function queryVisibleMemberships(userId, client = prisma) {
    const rows = await client.clubMembership.findMany({
        where: {
            userId,
            status: { in: PROFILE_VISIBLE_MEMBERSHIP_STATUSES },
            club: {
                isActive: true,
                deletedAt: null,
            },
        },
        orderBy: [{ joinedAt: "desc" }, { id: "asc" }],
        select: {
            id: true,
            status: true,
            memberRole: true,
            joinedAt: true,
            club: {
                select: {
                    id: true,
                    name: true,
                    description: true,
                    logoUrl: true,
                },
            },
        },
    });

    return rows.map((row) => ({
        id: row.id,
        status: row.status,
        memberRole: row.memberRole,
        joinedAt: row.joinedAt,
        club: row.club,
    }));
}

export async function getMyProfile(userId, { limit, cursor } = {}) {
    const user = await getActiveUserOrThrow(userId);

    const [memberships, totalPoints, attendedCount, attendance] = await Promise.all([
        queryVisibleMemberships(userId),
        getTotalPointsForUser(userId),
        getAttendedCountForUser(userId),
        getAttendanceHistoryForUser(userId, { limit, cursor }),
    ]);

    return {
        ...formatProfile(user),
        memberships,
        totalPoints,
        attendedCount,
        attendance,
    };
}

export async function updateMyProfile(userId, data) {
    try {
        const result = await prisma.$transaction(async (tx) => {
            const user = await getActiveUserOrThrow(userId, tx);

            // Verification vouches for the roll number, so it is locked once VERIFIED.
            // The row lock stops a verification landing between this check and the write.
            if (data.rollNumber !== undefined) {
                await tx.$queryRaw`SELECT user_id FROM student_profiles WHERE user_id = ${userId}::uuid FOR UPDATE`;
                const current = await tx.studentProfile.findUnique({
                    where: { userId },
                    select: { rollNumber: true, verificationStatus: true },
                });
                if (
                    current?.verificationStatus === "VERIFIED" &&
                    data.rollNumber.toUpperCase() !== (current.rollNumber?.toUpperCase() ?? null)
                ) {
                    throw new AppError(409, "Roll number cannot be changed after verification", [
                        {
                            field: "rollNumber",
                            message: "Contact an admin to correct a verified roll number",
                        },
                    ]);
                }
            }

            const studentProfile = await tx.studentProfile.upsert({
                where: { userId },
                create: {
                    userId,
                    ...data,
                },
                update: {
                    ...data,
                },
                select: STUDENT_PROFILE_SELECT,
            });

            return {
                ...user,
                studentProfile,
            };
        });

        return formatProfile(result);
    } catch (err) {
        if (err?.code === "P2002") {
            throw new AppError(409, "Roll number is already in use", [
                {
                    field: "rollNumber",
                    message: "This roll number is already registered to another student",
                },
            ]);
        }

        throw err;
    }
}

/**
 * Deletes the account for good. Everything that says who the person is goes away.
 * Attendance and points stay without a name, so that event totals remain correct.
 * The same person can sign in again later and starts from zero.
 */
export async function deleteMyAccount(userId) {
    await prisma.$transaction(async (tx) => {
        const user = await getActiveUserOrThrow(userId, tx);

        if (user.role === "ADMIN") {
            // Locked, so two last admins cannot both leave at the same moment.
            const admins = await tx.$queryRaw`
                SELECT id FROM users
                WHERE role = 'admin' AND is_active AND deleted_at IS NULL
                ORDER BY id FOR UPDATE`;
            if (admins.length < 2) {
                throw new AppError(409, "You are the only admin. Make someone else an admin first");
            }
        }

        const where = { userId };
        await tx.refreshToken.deleteMany({ where });
        await tx.emailCode.deleteMany({ where });
        await tx.studentProfile.deleteMany({ where });
        await tx.clubMembership.deleteMany({ where });
        await tx.eventOrganizer.deleteMany({ where });
        await tx.eventFeedback.deleteMany({ where });
        await tx.attendance.updateMany({ where, data: { deviceHash: null } });
        await tx.user.update({
            where: { id: userId },
            data: {
                name: "Deleted user",
                email: `deleted-${userId}@deleted.invalid`,
                emailVerified: false,
                googleSub: null,
                passwordHash: null,
                pictureUrl: null,
                role: "STUDENT",
                isActive: false,
                lastLoginAt: null,
                deletedAt: new Date(),
                tokenVersion: { increment: 1 },
            },
        });
    });
}

export async function getMyMemberships(userId) {
    await getActiveUserOrThrow(userId);
    return queryVisibleMemberships(userId);
}
