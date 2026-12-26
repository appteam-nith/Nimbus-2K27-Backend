import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { HttpError } from "../src/utils/httpError.js";
import {
  validateListUsersQuery,
  validateUpdateUserRoleBody,
  validateUpdateUserStatusBody,
} from "../src/validators/adminUsers.validator.js";
import { createAdminUsersService } from "../src/services/adminUsers.service.js";
import { createAdminUsersController } from "../src/controllers/adminUsers.controller.js";

const NOW = new Date("2026-12-25T12:00:00.000Z");
const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const MISSING_ID = "33333333-3333-4333-8333-333333333333";

function makeDb() {
  const users = new Map([
    [ADMIN_ID, { id: ADMIN_ID, email: "admin@nith.ac.in", name: "Admin", role: "ADMIN", isActive: true, tokenVersion: 0, deletedAt: null, updatedAt: NOW }],
    [USER_ID, { id: USER_ID, email: "stu@nith.ac.in", name: "Stu", role: "STUDENT", isActive: true, tokenVersion: 2, deletedAt: null, updatedAt: NOW }],
  ]);
  const revoked = [];

  const db = {
    _users: users,
    _revoked: revoked,
    async $transaction(fn) { return fn(db); },
    user: {
      async findUnique({ where }) {
        const u = users.get(where.id);
        return u ? { ...u } : null;
      },
      async update({ where, data }) {
        const u = users.get(where.id);
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === "object" && "increment" in v) {
            u[k] += v.increment;
          } else {
            u[k] = v;
          }
        }
        u.updatedAt = NOW;
        return { ...u };
      },
    },
    refreshToken: {
      async updateMany({ where, data }) {
        revoked.push({ userId: where.userId, revokedAt: data.revokedAt });
        return { count: 1 };
      },
    },
  };
  return db;
}

describe("adminUsers", () => {
  it("validates role and status bodies", () => {
    assert.deepEqual(validateUpdateUserRoleBody({ role: "organizer" }), { role: "ORGANIZER", clubId: null });
    assert.throws(() => validateUpdateUserRoleBody({ role: "ROOT" }), HttpError);
    assert.deepEqual(validateUpdateUserStatusBody({ isActive: false }), { isActive: false });
    assert.throws(() => validateUpdateUserStatusBody({ isActive: "false" }), HttpError);
  });

  it("changes roles and deactivates users while invalidating tokens", async () => {
    const db = makeDb();
    const service = createAdminUsersService({ getDb: async () => db, now: () => NOW });
    const admin = { id: ADMIN_ID, role: "ADMIN" };

    // Non-admin blocked
    await assert.rejects(
      service.updateUserRole(USER_ID, "ORGANIZER", { id: USER_ID, role: "STUDENT" }),
      (e) => e.statusCode === 403
    );
    // Self-change blocked
    await assert.rejects(
      service.updateUserRole(ADMIN_ID, "STUDENT", admin),
      (e) => e.statusCode === 409 && e.code === "SELF_MODIFICATION_FORBIDDEN"
    );
    await assert.rejects(
      service.updateUserStatus(ADMIN_ID, false, admin),
      (e) => e.statusCode === 409 && e.code === "SELF_MODIFICATION_FORBIDDEN"
    );
    // Missing user -> 404
    await assert.rejects(
      service.updateUserRole(MISSING_ID, "ORGANIZER", admin),
      (e) => e.statusCode === 404
    );

    // Promote STUDENT -> ORGANIZER bumps tokenVersion and revokes refresh tokens
    const promoted = await service.updateUserRole(USER_ID, "ORGANIZER", admin);
    assert.equal(promoted.user.role, "ORGANIZER");
    assert.equal(db._users.get(USER_ID).tokenVersion, 3);
    assert.equal(db._revoked.length, 1);

    // No-op role change leaves tokenVersion untouched
    await service.updateUserRole(USER_ID, "ORGANIZER", admin);
    assert.equal(db._users.get(USER_ID).tokenVersion, 3);
    assert.equal(db._revoked.length, 1);

    // Deactivate bumps tokenVersion and revokes refresh tokens
    const deactivated = await service.updateUserStatus(USER_ID, false, admin);
    assert.equal(deactivated.user.isActive, false);
    assert.equal(db._users.get(USER_ID).tokenVersion, 4);
    assert.equal(db._revoked.length, 2);

    // Reactivate restores access without extra revocation
    const reactivated = await service.updateUserStatus(USER_ID, true, admin);
    assert.equal(reactivated.user.isActive, true);
    assert.equal(db._users.get(USER_ID).tokenVersion, 4);
    assert.equal(db._revoked.length, 2);

    // Controller smoke check
    const controller = createAdminUsersController(service);
    const res = {
      statusCode: 0,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
    await controller.updateRole(
      { params: { userId: USER_ID }, body: { role: "student" }, user: admin },
      res,
      (e) => { throw e; }
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.user.role, "STUDENT");
  });

  it("validates the user list query and the organizer's club", () => {
    const club = "44444444-4444-4444-8444-444444444444";
    assert.deepEqual(validateListUsersQuery({ search: " asha ", role: "organizer", limit: "5" }), {
      limit: 5, offset: 0, search: "asha", role: "ORGANIZER",
    });
    assert.throws(() => validateListUsersQuery({ role: "root" }), HttpError);
    assert.equal(validateUpdateUserRoleBody({ role: "ORGANIZER", clubId: club }).clubId, club);
    assert.throws(() => validateUpdateUserRoleBody({ role: "ORGANIZER", clubId: "x" }), HttpError);
    assert.throws(() => validateUpdateUserRoleBody({ role: "STUDENT", clubId: club }), HttpError);
  });

  it("links an organizer to a club and signs them out to pick it up", async () => {
    const db = makeDb();
    const calls = [];
    const clubs = { robo: { isActive: true, deletedAt: null }, gone: { isActive: false, deletedAt: NOW } };
    db.club = { findUnique: async ({ where }) => clubs[where.id] ?? null };
    db.clubMembership = {
      updateMany: async (args) => calls.push(["demote", args.where.clubId.not]),
      upsert: async (args) => calls.push(["lead", args.create.clubId, args.update.memberRole]),
    };
    const service = createAdminUsersService({ getDb: async () => db, now: () => NOW });
    const admin = { id: ADMIN_ID, role: "ADMIN" };

    await service.updateUserRole(USER_ID, "ORGANIZER", admin, { clubId: "robo" });
    assert.deepEqual(calls, [["demote", "robo"], ["lead", "robo", "LEAD"]]);
    assert.equal(db._users.get(USER_ID).role, "ORGANIZER");

    // The same role with a club still changes the club and ends the old session.
    await service.updateUserRole(USER_ID, "ORGANIZER", admin, { clubId: "robo" });
    assert.equal(db._users.get(USER_ID).tokenVersion, 4);

    await assert.rejects(
      service.updateUserRole(USER_ID, "ORGANIZER", admin, { clubId: "gone" }),
      (e) => e.statusCode === 404 && e.code === "CLUB_NOT_FOUND"
    );
  });

  it("lists users and their points for admins only", async () => {
    const service = createAdminUsersService({
      getDb: async () => ({
        user: {
          count: async () => 3,
          findMany: async ({ where }) => {
            assert.equal(where.role, "STUDENT");
            assert.equal(where.OR.length, 3);
            return [{ id: USER_ID, name: "Stu", role: "STUDENT", isActive: true, studentProfile: { rollNumber: "24B1" }, memberships: [] }];
          },
          findUnique: async ({ where }) =>
            where.id === USER_ID ? { id: USER_ID, name: "Stu", deletedAt: null } : null,
        },
        pointsLedger: {
          aggregate: async () => ({ _sum: { amount: 15 } }),
          count: async () => 3,
          findMany: async () => [
            { id: "c", amount: -60, reason: "REVERSAL", createdAt: NOW, reversedBy: null },
            { id: "b", amount: 60, reason: "WINNER_BONUS", createdAt: NOW, reversedBy: { id: "c" } },
            { id: "a", amount: 15, reason: "ATTENDANCE", createdAt: NOW, reversedBy: null },
          ],
        },
      }),
    });
    const admin = { id: ADMIN_ID, role: "ADMIN" };
    const page = { limit: 20, offset: 0 };

    const list = await service.listUsers({ ...page, search: "stu", role: "STUDENT" }, admin);
    assert.equal(list.items[0].rollNumber, "24B1");
    assert.equal(list.items[0].club, null);
    assert.equal(list.pagination.hasMore, true);

    const points = await service.getUserPoints(USER_ID, page, admin);
    assert.equal(points.totalPoints, 15);
    // A reversal, and an entry already reversed, cannot be reversed again.
    assert.deepEqual(points.items.map((i) => i.reversible), [false, false, true]);

    const organizer = { id: USER_ID, role: "ORGANIZER" };
    await assert.rejects(service.listUsers(page, organizer), (e) => e.statusCode === 403);
    await assert.rejects(service.getUserPoints(USER_ID, page, organizer), (e) => e.statusCode === 403);
    await assert.rejects(service.getUserPoints(MISSING_ID, page, admin), (e) => e.statusCode === 404);
  });
});
