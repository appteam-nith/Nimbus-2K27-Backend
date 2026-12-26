process.env.ALLOW_DEV_AUTH_HEADERS = "true";
import dotenv from "dotenv";
dotenv.config({ path: ".env.test", override: true });

// server.js validates QR_SIGNING_SECRET at import time (added by dynamic QR module).
process.env.QR_SIGNING_SECRET ||=
    "test-only-qr-signing-secret-at-least-32-characters";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";

// Import app and prisma AFTER loading .env.test so DATABASE_URL points to the test DB.
const { default: app } = await import("../../../server.js");
const { prisma } = await import("../../lib/prisma.js");

const RANDOM_UUID = "00000000-0000-4000-8000-000000000001";

// The database NAME must be a test one ("nimbus_test"). Matching the whole URL is not
// enough: a password or host that contains "test" would pass.
function assertTestDatabase() {
    let name = "";
    try {
        name = new URL(process.env.DATABASE_URL ?? "").pathname.slice(1);
    } catch {
        // An unparsable URL is treated as unsafe.
    }
    if (!/(^|[_-])test($|[_-])/i.test(name)) {
        throw new Error(
            "Refusing to run tests: DATABASE_URL must point to a test database (.env.test)"
        );
    }
}

async function cleanDatabase() {
    // Checked here because Vitest still runs afterAll when beforeAll fails.
    assertTestDatabase();
    // Delete in FK-safe order (no triggers, explicit Restrict FKs).
    await prisma.eventFeedback.deleteMany();
    await prisma.pointsLedger.deleteMany();
    await prisma.attendance.deleteMany();
    await prisma.qrSession.deleteMany();
    await prisma.eventOrganizer.deleteMany();
    await prisma.event.deleteMany();
    await prisma.clubMembership.deleteMany();
    await prisma.club.deleteMany();
    await prisma.refreshToken.deleteMany();
    await prisma.studentProfile.deleteMany();
    await prisma.user.deleteMany();
}

async function createUser(overrides = {}) {
    const suffix = Math.random().toString(36).slice(2, 10);
    return prisma.user.create({
        data: {
            googleSub: `google-sub-${suffix}`,
            email: `student-${suffix}@nith.ac.in`,
            emailVerified: true,
            name: `Student ${suffix}`,
            pictureUrl: `https://example.com/${suffix}.png`,
            role: "STUDENT",
            isActive: true,
            ...overrides,
        },
    });
}

describe("Member 4 — Profile & Club Memberships API", () => {
    beforeAll(async () => {
        assertTestDatabase();
        await prisma.$connect();
    });

    beforeEach(async () => {
        await cleanDatabase();
    });

    afterAll(async () => {
        await cleanDatabase();
        await prisma.$disconnect();
    });

    describe("Authentication & account status checks", () => {
        it("returns 401 when unauthenticated", async () => {
            const res = await request(app).get("/api/v1/profile/me");
            expect(res.status).toBe(401);
            expect(res.body.success).toBe(false);
        });

        it("returns 401 when x-dev-user-id is malformed", async () => {
            const res = await request(app)
                .get("/api/v1/profile/me")
                .set("x-dev-user-id", "not-a-uuid");
            expect(res.status).toBe(401);
            expect(res.body.success).toBe(false);
        });

        it("returns 401 when placeholder auth runs with NODE_ENV=production", async () => {
            const user = await createUser();
            const prev = process.env.NODE_ENV;
            process.env.NODE_ENV = "production";
            try {
                const res = await request(app)
                    .get("/api/v1/profile/me")
                    .set("x-dev-user-id", user.id);
                expect(res.status).toBe(401);
                expect(res.body.success).toBe(false);
            } finally {
                process.env.NODE_ENV = prev;
            }
        });

        it("returns 401 when authenticated user does not exist in DB", async () => {
            const res = await request(app)
                .get("/api/v1/profile/me")
                .set("x-dev-user-id", RANDOM_UUID);
            expect(res.status).toBe(401);
            expect(res.body.success).toBe(false);
        });

        it("returns 403 for inactive user on all profile endpoints", async () => {
            const user = await createUser({ isActive: false });

            const getRes = await request(app)
                .get("/api/v1/profile/me")
                .set("x-dev-user-id", user.id);
            expect(getRes.status).toBe(403);

            const patchRes = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", user.id)
                .send({ department: "CSE" });
            expect(patchRes.status).toBe(403);

            const memRes = await request(app)
                .get("/api/v1/profile/me/memberships")
                .set("x-dev-user-id", user.id);
            expect(memRes.status).toBe(403);
        });

        it("returns 403 for soft-deleted user", async () => {
            const user = await createUser({ deletedAt: new Date() });

            const res = await request(app)
                .get("/api/v1/profile/me")
                .set("x-dev-user-id", user.id);
            expect(res.status).toBe(403);
            expect(res.body.success).toBe(false);
        });
    });

    describe("GET /api/v1/profile/me", () => {
        it("handles user with no StudentProfile row, zero memberships, zero points, and no attendance", async () => {
            const user = await createUser({ name: "Asha Verma" });

            const res = await request(app)
                .get("/api/v1/profile/me")
                .set("x-dev-user-id", user.id);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data).toMatchObject({
                id: user.id,
                name: "Asha Verma",
                email: user.email,
                pictureUrl: user.pictureUrl,
                role: "STUDENT",
                studentProfile: null,
                isProfileComplete: false,
                memberships: [],
                totalPoints: 0,
                attendedCount: 0,
                attendance: {
                    items: [],
                    nextCursor: null,
                },
            });
        });

        it("aggregates profile, filtered memberships, personal points (incl. reversals), and paginated attendance", async () => {
            const user = await createUser({ name: "Rohan Sharma" });
            const otherUser = await createUser({ name: "Other Student" });

            await prisma.studentProfile.create({
                data: {
                    userId: user.id,
                    rollNumber: "24BCS001",
                    department: "Computer Science",
                    yearOfStudy: 3,
                    verificationStatus: "VERIFIED",
                },
            });

            const activeClub = await prisma.club.create({
                data: {
                    name: "App Team",
                    description: "Mobile builders",
                    logoUrl: "https://example.com/appteam.png",
                    isActive: true,
                },
            });
            const pendingClub = await prisma.club.create({
                data: { name: "Robotics", isActive: true },
            });
            const inactiveClub = await prisma.club.create({
                data: { name: "Old Club", isActive: false },
            });

            await prisma.clubMembership.createMany({
                data: [
                    {
                        clubId: activeClub.id,
                        userId: user.id,
                        status: "ACTIVE",
                        memberRole: "LEAD",
                        joinedAt: new Date("2026-01-15T10:00:00Z"),
                    },
                    {
                        clubId: pendingClub.id,
                        userId: user.id,
                        status: "PENDING",
                        memberRole: "MEMBER",
                        joinedAt: new Date("2026-02-01T10:00:00Z"),
                    },
                    {
                        clubId: inactiveClub.id,
                        userId: user.id,
                        status: "ACTIVE",
                        memberRole: "MEMBER",
                    },
                ],
            });

            const createEventWithAttendance = async (title, markedAtIso, targetUser = user) => {
                const event = await prisma.event.create({
                    data: {
                        title,
                        type: "workshop",
                        venue: "Auditorium",
                        startTime: new Date("2026-12-01T10:00:00Z"),
                        endTime: new Date("2026-12-01T12:00:00Z"),
                        status: "PUBLISHED",
                        clubId: activeClub.id,
                        createdById: user.id,
                    },
                });
                const qr = await prisma.qrSession.create({
                    data: {
                        eventId: event.id,
                        tokenHash: `hash-${event.id}`,
                        createdById: user.id,
                        createdAt: new Date("2026-12-01T09:50:00Z"),
                        expiresAt: new Date("2026-12-01T12:00:00Z"),
                    },
                });
                const attendance = await prisma.attendance.create({
                    data: {
                        eventId: event.id,
                        userId: targetUser.id,
                        qrSessionId: qr.id,
                        markedAt: new Date(markedAtIso),
                    },
                });
                return { event, attendance };
            };

            const a1 = await createEventWithAttendance("Event 1", "2026-12-01T10:05:00Z");
            const a2 = await createEventWithAttendance("Event 2", "2026-12-02T10:05:00Z");
            const a3 = await createEventWithAttendance("Event 3", "2026-12-03T10:05:00Z");
            const otherAtt = await createEventWithAttendance(
                "Other Event",
                "2026-12-04T10:05:00Z",
                otherUser
            );

            await prisma.pointsLedger.createMany({
                data: [
                    { userId: user.id, amount: 50, reason: "ATTENDANCE", eventId: a1.event.id, attendanceId: a1.attendance.id },
                    { userId: user.id, amount: 30, reason: "WINNER_BONUS" },
                    { userId: user.id, amount: -10, reason: "CORRECTION" },
                    // Other user's points must NOT be counted.
                    { userId: otherUser.id, amount: 999, reason: "WINNER_BONUS" },
                ],
            });

            const page1 = await request(app)
                .get("/api/v1/profile/me?limit=2")
                .set("x-dev-user-id", user.id);

            expect(page1.status).toBe(200);
            expect(page1.body.data.isProfileComplete).toBe(true);
            expect(page1.body.data.totalPoints).toBe(70);
            expect(page1.body.data.attendedCount).toBe(3);
            expect(page1.body.data.memberships).toHaveLength(2);
            expect(page1.body.data.memberships.map((m) => m.club.name)).toEqual([
                "Robotics",
                "App Team",
            ]);
            expect(page1.body.data.attendance.items.map((i) => i.event.title)).toEqual([
                "Event 3",
                "Event 2",
            ]);
            expect(page1.body.data.attendance.nextCursor).toBe(a2.attendance.id);

            const page2 = await request(app)
                .get(`/api/v1/profile/me?limit=2&cursor=${page1.body.data.attendance.nextCursor}`)
                .set("x-dev-user-id", user.id);

            expect(page2.status).toBe(200);
            expect(page2.body.data.attendance.items.map((i) => i.event.title)).toEqual(["Event 1"]);
            expect(page2.body.data.attendance.nextCursor).toBeNull();

            // Using another user's attendance id as cursor must fail with 400.
            const badCursor = await request(app)
                .get(`/api/v1/profile/me?cursor=${otherAtt.attendance.id}`)
                .set("x-dev-user-id", user.id);
            expect(badCursor.status).toBe(400);

            // Out-of-bounds limit must fail with 400.
            const badLimit = await request(app)
                .get("/api/v1/profile/me?limit=51")
                .set("x-dev-user-id", user.id);
            expect(badLimit.status).toBe(400);
        });
    });

    describe("PATCH /api/v1/profile/me", () => {
        it("upserts a new StudentProfile on first update and trims strings", async () => {
            const user = await createUser();

            const res = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", user.id)
                .send({
                    rollNumber: "  24BCS010  ",
                    department: "  CSE  ",
                    yearOfStudy: 2,
                });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.isProfileComplete).toBe(true);
            expect(res.body.data.studentProfile).toMatchObject({
                rollNumber: "24BCS010",
                department: "CSE",
                yearOfStudy: 2,
                verificationStatus: "UNVERIFIED",
            });
        });

        it("updates existing StudentProfile fields partially", async () => {
            const user = await createUser();
            await prisma.studentProfile.create({
                data: {
                    userId: user.id,
                    rollNumber: "24BCS020",
                    department: "ECE",
                    yearOfStudy: 1,
                },
            });

            const res = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", user.id)
                .send({ yearOfStudy: 2 });

            expect(res.status).toBe(200);
            expect(res.body.data.studentProfile).toMatchObject({
                rollNumber: "24BCS020",
                department: "ECE",
                yearOfStudy: 2,
            });
        });

        it("returns 409 on duplicate rollNumber", async () => {
            const userA = await createUser();
            const userB = await createUser();

            await prisma.studentProfile.create({
                data: {
                    userId: userA.id,
                    rollNumber: "24BCS099",
                    department: "CSE",
                    yearOfStudy: 3,
                },
            });

            const res = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", userB.id)
                .send({ rollNumber: "24BCS099" });

            expect(res.status).toBe(409);
            expect(res.body.success).toBe(false);
            expect(res.body.errors?.[0]?.field).toBe("rollNumber");

            const lowerRes = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", userB.id)
                .send({ rollNumber: "24bcs099" });

            expect(lowerRes.status).toBe(409);
            expect(lowerRes.body.errors?.[0]?.field).toBe("rollNumber");
        });

        it("rejects empty body, invalid values, and unknown fields with 400", async () => {
            const user = await createUser();

            const emptyRes = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", user.id)
                .send({});
            expect(emptyRes.status).toBe(400);
            expect(emptyRes.body.errors?.length).toBeGreaterThan(0);

            const invalidRes = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", user.id)
                .send({
                    rollNumber: "   ",
                    department: "a".repeat(101),
                    yearOfStudy: 7,
                    extraUnknownField: "nope",
                });
            expect(invalidRes.status).toBe(400);
            const fields = invalidRes.body.errors.map((e) => e.field);
            expect(fields).toEqual(
                expect.arrayContaining([
                    "rollNumber",
                    "department",
                    "yearOfStudy",
                    "extraUnknownField",
                ])
            );

            const nonIntRes = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", user.id)
                .send({ yearOfStudy: "3" });
            expect(nonIntRes.status).toBe(400);
        });

        it("rejects attempts to edit forbidden identity or privileged fields", async () => {
            const user = await createUser({ role: "STUDENT", email: "orig@nith.ac.in" });

            const forbiddenPayload = {
                email: "hacked@nith.ac.in",
                role: "ADMIN",
                googleSub: "fake-sub",
                verificationStatus: "VERIFIED",
                isActive: false,
            };

            const res = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", user.id)
                .send(forbiddenPayload);

            expect(res.status).toBe(400);
            expect(res.body.errors.map((e) => e.field)).toEqual(
                expect.arrayContaining(Object.keys(forbiddenPayload))
            );

            const refreshed = await prisma.user.findUnique({ where: { id: user.id } });
            expect(refreshed.email).toBe("orig@nith.ac.in");
            expect(refreshed.role).toBe("STUDENT");
            expect(refreshed.isActive).toBe(true);
        });

        it("prevents one user from reading or modifying another user's profile", async () => {
            const userA = await createUser({ name: "Alice" });
            const userB = await createUser({ name: "Bob" });

            await prisma.studentProfile.create({
                data: {
                    userId: userB.id,
                    rollNumber: "24BOB001",
                    department: "ME",
                    yearOfStudy: 4,
                },
            });

            // Query param userId is ignored — always returns authenticated user A.
            const readRes = await request(app)
                .get(`/api/v1/profile/me?userId=${userB.id}`)
                .set("x-dev-user-id", userA.id);
            expect(readRes.status).toBe(200);
            expect(readRes.body.data.id).toBe(userA.id);
            expect(readRes.body.data.name).toBe("Alice");
            expect(readRes.body.data.studentProfile).toBeNull();

            // Passing userId in body is rejected with 400.
            const patchRes = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", userA.id)
                .send({ userId: userB.id, department: "CSE" });
            expect(patchRes.status).toBe(400);

            const bobProfile = await prisma.studentProfile.findUnique({
                where: { userId: userB.id },
            });
            expect(bobProfile.department).toBe("ME");
        });

        it("returns 400 for malformed JSON body", async () => {
            const user = await createUser();
            const res = await request(app)
                .patch("/api/v1/profile/me")
                .set("x-dev-user-id", user.id)
                .set("Content-Type", "application/json")
                .send("{bad json");
            expect(res.status).toBe(400);
            expect(res.body.success).toBe(false);
        });
    });

    describe("GET /api/v1/profile/me/memberships", () => {
        it("returns empty array when user has zero memberships", async () => {
            const user = await createUser();
            const res = await request(app)
                .get("/api/v1/profile/me/memberships")
                .set("x-dev-user-id", user.id);

            expect(res.status).toBe(200);
            expect(res.body.data.memberships).toEqual([]);
        });

        it("returns ACTIVE and PENDING memberships while excluding INACTIVE and inactive/deleted clubs", async () => {
            const user = await createUser();
            const [cActive, cPending, cInactiveMem, cInactiveClub, cDeletedClub] =
                await Promise.all([
                    prisma.club.create({
                        data: { name: "GDG", description: "Dev club", logoUrl: "https://example.com/gdg.png", isActive: true },
                    }),
                    prisma.club.create({ data: { name: "E-Cell", isActive: true } }),
                    prisma.club.create({ data: { name: "Music", isActive: true } }),
                    prisma.club.create({ data: { name: "Archived", isActive: false } }),
                    prisma.club.create({ data: { name: "Deleted", isActive: true, deletedAt: new Date() } }),
                ]);

            await prisma.clubMembership.createMany({
                data: [
                    { clubId: cActive.id, userId: user.id, status: "ACTIVE", memberRole: "LEAD" },
                    { clubId: cPending.id, userId: user.id, status: "PENDING", memberRole: "MEMBER" },
                    {
                        clubId: cInactiveMem.id,
                        userId: user.id,
                        status: "INACTIVE",
                        memberRole: "MEMBER",
                        joinedAt: new Date("2026-01-01T10:00:00Z"),
                        leftAt: new Date("2026-02-01T10:00:00Z"),
                    },
                    { clubId: cInactiveClub.id, userId: user.id, status: "ACTIVE", memberRole: "MEMBER" },
                    { clubId: cDeletedClub.id, userId: user.id, status: "ACTIVE", memberRole: "MEMBER" },
                ],
            });

            const res = await request(app)
                .get("/api/v1/profile/me/memberships")
                .set("x-dev-user-id", user.id);

            expect(res.status).toBe(200);
            const names = res.body.data.memberships.map((m) => m.club.name).sort();
            expect(names).toEqual(["E-Cell", "GDG"]);
            const gdg = res.body.data.memberships.find((m) => m.club.name === "GDG");
            expect(gdg).toMatchObject({
                status: "ACTIVE",
                memberRole: "LEAD",
                club: {
                    id: cActive.id,
                    name: "GDG",
                    description: "Dev club",
                    logoUrl: "https://example.com/gdg.png",
                },
            });
            expect(gdg.joinedAt).toBeTruthy();
        });
    });
});

describe("Verified students cannot change their roll number", () => {
    const patch = (user, body) =>
        request(app).patch("/api/v1/profile/me").set("x-dev-user-id", user.id).send(body);
    const make = async (verificationStatus, rollNumber) => {
        const user = await createUser();
        await prisma.studentProfile.create({
            data: { userId: user.id, rollNumber, department: "CSE", yearOfStudy: 2, verificationStatus },
        });
        return user;
    };
    const row = (user) => prisma.studentProfile.findUnique({ where: { userId: user.id } });

    it("rejects a new roll number with 409 and changes nothing", async () => {
        const user = await make("VERIFIED", "24LOCK001");
        const res = await patch(user, { rollNumber: "24LOCK999", yearOfStudy: 3 });
        expect(res.status).toBe(409);
        expect(await row(user)).toMatchObject({ rollNumber: "24LOCK001", yearOfStudy: 2, verificationStatus: "VERIFIED" });
    });

    it("also rejects setting one on a verified profile that has none", async () => {
        const user = await make("VERIFIED", null);
        expect((await patch(user, { rollNumber: "24LOCK002" })).status).toBe(409);
        expect((await row(user)).rollNumber).toBeNull();
    });

    it("allows the unchanged roll number and other fields", async () => {
        const user = await make("VERIFIED", "24LOCK003");
        const res = await patch(user, { rollNumber: " 24LOCK003 ", yearOfStudy: 3 });
        expect(res.status).toBe(200);
        expect(await row(user)).toMatchObject({ yearOfStudy: 3, verificationStatus: "VERIFIED" });
    });

    it("still lets unverified and pending students correct it", async () => {
        for (const [status, roll] of [["UNVERIFIED", "24LOCK004"], ["PENDING", "24LOCK005"]]) {
            const user = await make(status, roll);
            expect((await patch(user, { rollNumber: `${roll}X` })).status).toBe(200);
        }
    });
});

describe("DELETE /api/v1/profile/me", () => {
    beforeEach(cleanDatabase);
    afterAll(cleanDatabase);
    const remove = (user) =>
        request(app).delete("/api/v1/profile/me").set("x-dev-user-id", user.id);

    it("removes everything personal and keeps the event totals", async () => {
        const host = await createUser({ role: "ORGANIZER" });
        const user = await createUser({ passwordHash: "hash", lastLoginAt: new Date() });
        const club = await prisma.club.create({ data: { name: `Club ${Date.now()}` } });
        const event = await prisma.event.create({
            data: {
                title: "Talk",
                createdById: host.id,
                status: "PUBLISHED",
                startTime: new Date(Date.now() - 7200_000),
                endTime: new Date(Date.now() - 3600_000),
            },
        });
        const userId = user.id;
        await prisma.studentProfile.create({ data: { userId, rollNumber: "25BCS999" } });
        await prisma.clubMembership.create({ data: { userId, clubId: club.id } });
        await prisma.eventOrganizer.create({ data: { userId, eventId: event.id } });
        await prisma.refreshToken.create({
            data: { userId, tokenHash: "t".repeat(64), expiresAt: new Date(Date.now() + 1e6), userAgent: "Phone" },
        });
        await prisma.eventFeedback.create({ data: { userId, eventId: event.id, rating: 9, comment: "Hi" } });
        const qr = await prisma.qrSession.create({
            data: { eventId: event.id, tokenHash: `hash-${event.id}`, createdById: host.id, expiresAt: event.endTime, createdAt: event.startTime },
        });
        await prisma.attendance.create({
            data: { userId, eventId: event.id, qrSessionId: qr.id, deviceHash: "device" },
        });

        expect((await remove(user)).status).toBe(200);

        const row = await prisma.user.findUnique({
            where: { id: userId },
            include: { studentProfile: true, memberships: true, organizerOf: true, refreshTokens: true, feedback: true, attendances: true },
        });
        expect(row).toMatchObject({
            name: "Deleted user",
            googleSub: null,
            passwordHash: null,
            pictureUrl: null,
            lastLoginAt: null,
            isActive: false,
            studentProfile: null,
            memberships: [],
            organizerOf: [],
            refreshTokens: [],
            feedback: [],
        });
        expect(row.deletedAt).not.toBeNull();
        expect(JSON.stringify(row)).not.toContain(user.email);
        expect(row.attendances).toHaveLength(1);
        expect(row.attendances[0].deviceHash).toBeNull();

        // The account is over, and the same person can start again.
        expect((await remove(user)).status).toBe(403);
        await createUser({ email: user.email, googleSub: user.googleSub });
    });

    it("keeps the last admin", async () => {
        const first = await createUser({ role: "ADMIN" });
        const blocked = await remove(first);
        expect(blocked.status).toBe(409);
        expect(blocked.body.message).toContain("only admin");

        await createUser({ role: "ADMIN" });
        expect((await remove(first)).status).toBe(200);
    });

    it("needs a signed-in user", async () => {
        expect((await request(app).delete("/api/v1/profile/me")).status).toBe(401);
    });
});
