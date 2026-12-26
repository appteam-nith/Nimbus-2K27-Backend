process.env.ALLOW_DEV_AUTH_HEADERS = "true";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { loadQrConfig } from "../src/config/qr.config.js";
import { createQrService } from "../src/services/qr.service.js";
import { createQrScanService } from "../src/services/qrScan.service.js";
import { awardAttendancePoints } from "../src/services/points.service.js";
import { createQrController } from "../src/controllers/qr.controller.js";
import { QrError } from "../src/utils/qrError.js";
import { createRateLimiter } from "../src/middleware/rateLimit.middleware.js";
import {
  createLeaderboardService,
  rankEntries,
  validateLeaderboardQuery,
} from "../src/services/leaderboard.service.js";
import { createLeaderboardController } from "../src/controllers/leaderboard.controller.js";
import { validateMoveClubBody } from "../src/validators/leaderboard.validator.js";
import { validateAttendanceListQuery } from "../src/validators/qr.validator.js";
import { validatePointsHistoryQuery } from "../src/validators/points.validator.js";
import { HttpError } from "../src/utils/httpError.js";

const SECRET = "test-secret-test-secret-test-secret-1234";
const R = 20_000;
const G = 5_000;
const CONFIG = loadQrConfig({
  QR_SIGNING_SECRET: SECRET,
  QR_ROTATION_SECONDS: "20",
  QR_GRACE_SECONDS: "5",
  // Most cases here scan without a device; the default is covered in qr.config tests.
  QR_REQUIRE_DEVICE_ID: "false",
});

const EVENT_ID = "11111111-1111-4111-8111-111111111111";
const ORGANIZER_ID = "22222222-2222-4222-8222-222222222222";
const STUDENT_1 = "33333333-3333-4333-8333-333333333333";
const STUDENT_2 = "44444444-4444-4444-8444-444444444444";
const STUDENT_3 = "55555555-5555-4555-8555-555555555555";
const CLUB_1 = "66666666-6666-4666-8666-666666666666";
const CLUB_2 = "77777777-7777-4777-8777-777777777777";
const T0 = Math.ceil(Date.parse("2026-12-21T10:00:00.000Z") / R) * R;

function makeFullFakeDb({ eventPoints = 50 } = {}) {
  const users = new Map([
    [
      STUDENT_1,
      {
        id: STUDENT_1,
        name: "Alice",
        email: "alice@nith.ac.in",
        pictureUrl: null,
        isActive: true,
        deletedAt: null,
        studentProfile: { rollNumber: "23BCS001", department: "CSE", yearOfStudy: 2 },
      },
    ],
    [
      STUDENT_2,
      {
        id: STUDENT_2,
        name: "Bob",
        email: "bob@nith.ac.in",
        pictureUrl: null,
        isActive: true,
        deletedAt: null,
        studentProfile: { rollNumber: "23BCS002", department: "ECE", yearOfStudy: 2 },
      },
    ],
    [
      STUDENT_3,
      {
        id: STUDENT_3,
        name: "Charlie",
        email: "charlie@nith.ac.in",
        pictureUrl: null,
        isActive: false,
        deletedAt: null,
        studentProfile: null,
      },
    ],
  ]);

  const clubs = new Map([
    [CLUB_1, { id: CLUB_1, name: "ACM", logoUrl: null, isActive: true, deletedAt: null }],
    [CLUB_2, { id: CLUB_2, name: "Robotics", logoUrl: null, isActive: true, deletedAt: null }],
  ]);

  const events = new Map([
    [
      EVENT_ID,
      {
        id: EVENT_ID,
        title: "Hackathon Kickoff",
        pointTier: "STANDARD",
        status: "PUBLISHED",
        createdById: ORGANIZER_ID,
        startTime: new Date(T0 - 60_000),
        endTime: new Date(T0 + 3600_000),
        attendanceOpensAt: null,
        attendanceClosesAt: null,
      },
    ],
  ]);

  const sessions = new Map();
  const attendances = [];
  const ledger = [];

  const db = {
    _store: { users, clubs, events, sessions, attendances, ledger },
    user: {
      async findUnique({ where }) {
        return users.get(where.id) ?? null;
      },
      async findMany({ where }) {
        return [...users.values()].filter(
          (u) => u.isActive === where.isActive && u.deletedAt === where.deletedAt
        );
      },
    },
    club: {
      async findMany({ where }) {
        return [...clubs.values()].filter(
          (c) => c.isActive === where.isActive && c.deletedAt === where.deletedAt
        );
      },
    },
    event: {
      async findUnique({ where }) {
        const e = events.get(where.id);
        return e ? { ...e, organizers: [] } : null;
      },
    },
    qrSession: {
      async findUnique({ where, select }) {
        const s = sessions.get(where.id);
        if (!s) return null;
        const out = { ...s };
        if (select?.event) {
          out.event = { ...events.get(s.eventId), organizers: [] };
        }
        return out;
      },
      async findFirst({ where }) {
        const list = [...sessions.values()]
          .filter(
            (s) =>
              s.eventId === where.eventId &&
              (where.revokedAt !== null || !s.revokedAt) &&
              (!where.expiresAt?.gt || s.expiresAt > where.expiresAt.gt)
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return list[0] ?? null;
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const s of sessions.values()) {
          if (where.id !== undefined && s.id !== where.id) continue;
          if (where.eventId !== undefined && s.eventId !== where.eventId) continue;
          if (where.revokedAt === null && s.revokedAt) continue;
          if (where.expiresAt?.gt && !(s.expiresAt > where.expiresAt.gt)) continue;
          Object.assign(s, data);
          count += 1;
        }
        return { count };
      },
      async create({ data }) {
        const row = { revokedAt: null, revokedById: null, createdAt: new Date(T0), ...data };
        sessions.set(row.id, row);
        return { id: row.id, eventId: row.eventId, expiresAt: row.expiresAt };
      },
    },
    attendance: {
      async count({ where }) {
        return attendances.filter((a) => {
          if (where.eventId && a.eventId !== where.eventId) return false;
          if (where.qrSessionId && a.qrSessionId !== where.qrSessionId) return false;
          return true;
        }).length;
      },
      async findUnique({ where }) {
        const { eventId, userId } = where.eventId_userId;
        return attendances.find((a) => a.eventId === eventId && a.userId === userId) ?? null;
      },
      async findFirst({ where }) {
        return (
          attendances.find((a) => {
            if (where.eventId && a.eventId !== where.eventId) return false;
            if (where.deviceHash && a.deviceHash !== where.deviceHash) return false;
            if (where.userId?.not && a.userId === where.userId.not) return false;
            return true;
          }) ?? null
        );
      },
      async findMany({ where, take = 50, skip = 0 }) {
        let list = attendances.filter((a) => a.eventId === where.eventId);
        if (where.user?.OR) {
          const term = where.user.OR[0].name.contains.toLowerCase();
          list = list.filter((a) => {
            const u = users.get(a.userId);
            return (
              u.name.toLowerCase().includes(term) ||
              u.email.toLowerCase().includes(term) ||
              (u.studentProfile?.rollNumber ?? "").toLowerCase().includes(term)
            );
          });
        }
        return list.slice(skip, skip + take).map((a) => ({
          ...a,
          user: users.get(a.userId),
          points: ledger
            .filter((l) => l.attendanceId === a.id && l.reason === "ATTENDANCE")
            .map((l) => ({ ...l, reversedBy: ledger.find((r) => r.reversesEntryId === l.id) ?? null })),
        }));
      },
      async create({ data }) {
        if (attendances.some((a) => a.eventId === data.eventId && a.userId === data.userId)) {
          const err = new Error("Unique constraint failed");
          err.code = "P2002";
          err.meta = { target: ["event_id", "user_id"] };
          throw err;
        }
        if (
          data.deviceHash &&
          attendances.some((a) => a.eventId === data.eventId && a.deviceHash === data.deviceHash)
        ) {
          const err = new Error("Unique constraint failed");
          err.code = "P2002";
          err.meta = { target: ["event_id", "device_hash"] };
          throw err;
        }
        const row = {
          id: `att-${attendances.length + 1}`,
          markedAt: new Date(T0 + attendances.length * 1000),
          deviceHash: null,
          ...data,
        };
        attendances.push(row);
        return { id: row.id, eventId: row.eventId, markedAt: row.markedAt };
      },
    },
    pointsLedger: {
      async create({ data }) {
        if (data.amount === 0) throw new Error("CHECK violation: amount <> 0");
        if (
          ledger.some(
            (l) =>
              (data.idempotencyKey && l.idempotencyKey === data.idempotencyKey) ||
              (data.attendanceId && l.attendanceId === data.attendanceId && l.reason === "ATTENDANCE")
          )
        ) {
          const err = new Error("Unique constraint failed");
          err.code = "P2002";
          throw err;
        }
        const row = { id: `pts-${ledger.length + 1}`, createdAt: new Date(T0), ...data };
        ledger.push(row);
        return { id: row.id, amount: row.amount };
      },
      async aggregate({ where }) {
        const sum = ledger
          .filter((l) => {
            if (where.userId && l.userId !== where.userId) return false;
            if (where.eventId && l.eventId !== where.eventId) return false;
            if (where.reason && l.reason !== where.reason) return false;
            if (
              where.OR &&
              !where.OR.some((c) =>
                c.reason
                  ? l.reason === c.reason
                  : ledger.find((o) => o.id === l.reversesEntryId)?.reason === c.reversesEntry.is.reason
              )
            )
              return false;
            return true;
          })
          .reduce((acc, l) => acc + l.amount, 0);
        return { _sum: { amount: sum } };
      },
      async groupBy({ by, where }) {
        const field = by[0];
        const map = new Map();
        for (const l of ledger) {
          if (where[field]?.not === null && l[field] == null) continue;
          map.set(l[field], (map.get(l[field]) ?? 0) + l.amount);
        }
        return [...map.entries()].map(([key, total]) => ({
          [field]: key,
          _sum: { amount: total },
        }));
      },
    },
    async $transaction(fn) {
      return fn(db);
    },
  };

  return db;
}

describe("points + device guard + live count + records integration", () => {
  it("awards flat 15 attendance points strictly once on successful scan and never on repeat scan", async () => {
    const db = makeFullFakeDb();
    const clock = { ms: T0, now: () => new Date(clock.ms) };
    const deps = { getDb: async () => db, now: clock.now, getConfig: () => CONFIG };
    const qr = createQrService(deps);
    const scanner = createQrScanService({
      ...deps,
      onAttendanceRecorded: awardAttendancePoints,
    });

    const started = await qr.startSession(EVENT_ID, { id: ORGANIZER_ID, role: "ORGANIZER" });
    assert.equal(started.attendanceCount, 0);

    const scanRes = await scanner.scan({
      payload: started.code.payload,
      userId: STUDENT_1,
      deviceId: "device-alpha-001",
    });
    assert.equal(scanRes.pointsAwarded, 15);
    assert.equal(scanRes.totalPoints, 15);
    assert.equal(db._store.ledger.length, 1);
    assert.equal(db._store.ledger[0].idempotencyKey, `attendance:${scanRes.attendance.id}`);

    await assert.rejects(
      scanner.scan({
        payload: started.code.payload,
        userId: STUDENT_1,
        deviceId: "device-alpha-001",
      }),
      (err) => err instanceof QrError && err.code === "ALREADY_MARKED"
    );
    assert.equal(db._store.ledger.length, 1);
  });

  it("blocks a second account from scanning on the same device for the same event", async () => {
    const db = makeFullFakeDb({ eventPoints: 25 });
    const deps = { getDb: async () => db, now: () => new Date(T0), getConfig: () => CONFIG };
    const qr = createQrService(deps);
    const scanner = createQrScanService({
      ...deps,
      onAttendanceRecorded: awardAttendancePoints,
    });

    const started = await qr.startSession(EVENT_ID, { id: ORGANIZER_ID, role: "ORGANIZER" });
    await scanner.scan({
      payload: started.code.payload,
      userId: STUDENT_1,
      deviceId: "shared-phone-999",
    });

    await assert.rejects(
      scanner.scan({
        payload: started.code.payload,
        userId: STUDENT_2,
        deviceId: "shared-phone-999",
      }),
      (err) => err instanceof QrError && err.code === "DEVICE_ALREADY_USED"
    );
    assert.equal(db._store.attendances.length, 1);
    assert.equal(db._store.ledger.length, 1);
  });

  it("enforces QR_REQUIRE_DEVICE_ID when enabled and blocks inactive users", async () => {
    const strictConfig = loadQrConfig({
      QR_SIGNING_SECRET: SECRET,
      QR_REQUIRE_DEVICE_ID: "true",
    });
    assert.equal(strictConfig.requireDeviceId, true);

    const db = makeFullFakeDb({ eventPoints: 20 });
    const deps = { getDb: async () => db, now: () => new Date(T0), getConfig: () => strictConfig };
    const qr = createQrService(deps);
    const scanner = createQrScanService(deps);
    const started = await qr.startSession(EVENT_ID, { id: ORGANIZER_ID, role: "ORGANIZER" });

    await assert.rejects(
      scanner.scan({ payload: started.code.payload, userId: STUDENT_1 }),
      (err) => err instanceof QrError && err.code === "DEVICE_ID_REQUIRED"
    );

    await assert.rejects(
      scanner.scan({
        payload: started.code.payload,
        userId: STUDENT_3,
        deviceId: "device-charlie",
      }),
      (err) => err instanceof QrError && err.code === "USER_INACTIVE"
    );
  });

  it("returns live count on code polling, active session resume, and admin attendee records", async () => {
    const db = makeFullFakeDb({ eventPoints: 40 });
    const deps = { getDb: async () => db, now: () => new Date(T0), getConfig: () => CONFIG };
    const qr = createQrService(deps);
    const scanner = createQrScanService({
      ...deps,
      onAttendanceRecorded: awardAttendancePoints,
    });

    const beforeStart = await qr.getActiveSession(EVENT_ID, {
      id: ORGANIZER_ID,
      role: "ORGANIZER",
    });
    assert.equal(beforeStart.active, false);
    assert.equal(beforeStart.attendanceCount, 0);

    const started = await qr.startSession(EVENT_ID, { id: ORGANIZER_ID, role: "ORGANIZER" });
    await scanner.scan({
      payload: started.code.payload,
      userId: STUDENT_1,
      deviceId: "device-1",
    });
    await scanner.scan({
      payload: started.code.payload,
      userId: STUDENT_2,
      deviceId: "device-2",
    });

    const liveCode = await qr.getCurrentCode(started.session.id, {
      id: ORGANIZER_ID,
      role: "ORGANIZER",
    });
    assert.equal(liveCode.attendanceCount, 2);
    assert.equal(liveCode.sessionAttendanceCount, 2);

    const countOnly = await qr.getEventAttendanceCount(EVENT_ID, {
      id: ORGANIZER_ID,
      role: "ORGANIZER",
    });
    assert.equal(countOnly.attendanceCount, 2);
    assert.equal(countOnly.activeSessionId, started.session.id);

    const records = await qr.getEventAttendees(
      EVENT_ID,
      { id: ORGANIZER_ID, role: "ORGANIZER" },
      { limit: 10, offset: 0, search: "23BCS001" }
    );
    assert.equal(records.summary.totalAttendees, 2);
    assert.equal(records.summary.totalPointsAwarded, 30);
    assert.equal(records.items.length, 1);
    assert.equal(records.items[0].user.name, "Alice");
    assert.equal(records.items[0].pointsAwarded, 15);

    // Reversing Alice's award removes it from her row and from the event total.
    const award = db._store.ledger[0];
    db._store.ledger.push({
      ...award,
      id: "pts-reversal",
      reason: "REVERSAL",
      amount: -award.amount,
      reversesEntryId: award.id,
      idempotencyKey: null,
    });
    const after = await qr.getEventAttendees(
      EVENT_ID,
      { id: ORGANIZER_ID, role: "ORGANIZER" },
      { limit: 10, offset: 0, search: "23BCS001" }
    );
    assert.equal(after.summary.totalPointsAwarded, 15);
    assert.equal(after.items[0].pointsAwarded, 0);
    assert.equal("points" in after.event, false);
  });

  it("controller scan forwards deviceId only when provided", async () => {
    const seen = [];
    const controller = createQrController({
      qrService: {},
      qrScanService: {
        async scan(input) {
          seen.push(input);
          return { ok: true };
        },
      },
    });
    const res = {
      headers: {},
      set(k, v) {
        this.headers[k] = v;
        return this;
      },
      status() {
        return this;
      },
      json() {
        return this;
      },
    };
    await controller.scan(
      { user: { id: STUDENT_1 }, body: { payload: "abc", deviceId: "dev-9999" } },
      res,
      () => {}
    );
    assert.deepEqual(seen[0], {
      payload: "abc",
      userId: STUDENT_1,
      deviceId: "dev-9999",
    });
  });
});

describe("rateLimit.middleware", () => {
  it("allows requests within window, rejects with 429 when exceeded, and resets after window", () => {
    let clockMs = 100_000;
    const limiter = createRateLimiter({
      windowMs: 60_000,
      max: 2,
      now: () => clockMs,
    });

    const run = (req) => {
      let nextCalled = false;
      const res = {
        headers: {},
        statusCode: 200,
        body: null,
        set(k, v) {
          this.headers[k] = v;
        },
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(body) {
          this.body = body;
          return this;
        },
      };
      limiter(req, res, () => {
        nextCalled = true;
      });
      return { nextCalled, res };
    };

    const reqA = { user: { id: STUDENT_1 }, ip: "1.2.3.4" };
    const reqB = { user: { id: STUDENT_2 }, ip: "1.2.3.4" };

    assert.equal(run(reqA).nextCalled, true);
    assert.equal(run(reqA).nextCalled, true);

    const blocked = run(reqA);
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.res.statusCode, 429);
    assert.equal(blocked.res.body.code, "RATE_LIMITED");
    assert.equal(blocked.res.headers["Retry-After"], "60");

    // Separate user bucket is unaffected
    assert.equal(run(reqB).nextCalled, true);

    // Window expires
    clockMs += 60_001;
    assert.equal(run(reqA).nextCalled, true);
  });
});

describe("leaderboard.service & controller (clubs have no points)", () => {
  it("assigns sequential ranks strictly by admin tieBreakOrder (no points)", () => {
    const ranked = rankEntries([
      { id: "b", name: "Beta", tieBreakOrder: 1 },
      { id: "a", name: "Alpha", tieBreakOrder: 2 },
      { id: "c", name: "Gamma", tieBreakOrder: 0 },
      { id: "d", name: "Delta", tieBreakOrder: 3 },
    ]);

    assert.deepEqual(
      ranked.map((r) => ({ id: r.id, rank: r.rank })),
      [
        { id: "c", rank: 1 },
        { id: "b", rank: 2 },
        { id: "a", rank: 3 },
        { id: "d", rank: 4 },
      ]
    );
  });

  it("hides club points even from admins and lets admins move/reorder clubs with audit log", async () => {
    const ADMIN_ID = "88888888-8888-4888-8888-888888888888";
    const clubs = new Map([
      [CLUB_1, { id: CLUB_1, name: "ACM", description: null, logoUrl: null, tieBreakOrder: 0, isActive: true, deletedAt: null }],
      [CLUB_2, { id: CLUB_2, name: "Robotics", description: null, logoUrl: null, tieBreakOrder: 1, isActive: true, deletedAt: null }],
    ]);
    const audits = [];

    const db = {
      club: {
        async findMany({ where }) {
          return [...clubs.values()].filter((c) => {
            if (where?.id?.in && !where.id.in.includes(c.id)) return false;
            if (where?.isActive !== undefined && c.isActive !== where.isActive) return false;
            if (where?.deletedAt === null && c.deletedAt !== null) return false;
            return true;
          });
        },
        async findUnique({ where }) {
          if (where.id) return clubs.get(where.id) ?? null;
          if (where.name) return [...clubs.values()].find((c) => c.name === where.name) ?? null;
          return null;
        },
        async create({ data }) {
          const id = "99999999-9999-4999-8999-999999999999";
          const row = { id, deletedAt: null, ...data };
          clubs.set(id, row);
          return row;
        },
        async update({ where, data }) {
          const updated = { ...clubs.get(where.id), ...data };
          clubs.set(where.id, updated);
          return updated;
        },
      },
      clubLeaderboardAudit: {
        async create({ data }) {
          const row = {
            id: `aud-${audits.length + 1}`,
            createdAt: new Date(T0 + audits.length * 1000),
            ...data,
          };
          audits.push(row);
          return row;
        },
        async findMany({ where, take = 20, skip = 0 }) {
          return [...audits]
            .filter((a) => (where?.action?.not ? a.action !== where.action.not : true))
            .reverse()
            .slice(skip, skip + take)
            .map((a) => ({
              ...a,
              club: { name: clubs.get(a.clubId)?.name ?? null },
              admin: { id: ADMIN_ID, name: "Admin", email: "admin@nimbus.local" },
            }));
        },
      },
      async $transaction(fn) {
        return fn(db);
      },
    };

    const leaderboard = createLeaderboardService({ getDb: async () => db, now: () => new Date(T0) });
    const student = { id: STUDENT_1, role: "STUDENT" };
    const admin = { id: ADMIN_ID, role: "ADMIN" };

    // Student cannot modify leaderboard via service
    await assert.rejects(
      leaderboard.addClub({ name: "AI Club" }, student),
      (e) => e instanceof HttpError && e.statusCode === 403
    );
    await assert.rejects(
      leaderboard.moveClub(CLUB_2, { direction: "up" }, student),
      (e) => e instanceof HttpError && e.statusCode === 403
    );

    // Even admin cannot pass points when adding a club
    await assert.rejects(
      leaderboard.addClub({ name: "AI Club", initialPoints: 100 }, admin),
      (e) => e instanceof HttpError && e.statusCode === 400
    );

    // Admin adds a new club (placed at rank 3, no points field)
    const added = await leaderboard.addClub(
      { name: "AI Club", note: "New club" },
      admin
    );
    assert.equal(added.club.rank, 3);
    assert.equal("totalPoints" in added.club, false);
    assert.equal(added.audit.adminId, ADMIN_ID);

    // Admin moves AI Club up 2 positions -> rank 1
    const movedUp = await leaderboard.moveClub(
      added.club.id,
      { direction: "up", steps: 2, note: "Great fest" },
      admin
    );
    assert.equal(movedUp.previousRank, 3);
    assert.equal(movedUp.newRank, 1);
    assert.deepEqual(
      movedUp.items.map((c) => ({ id: c.id, rank: c.rank })),
      [
        { id: added.club.id, rank: 1 },
        { id: CLUB_1, rank: 2 },
        { id: CLUB_2, rank: 3 },
      ]
    );
    assert.ok(movedUp.items.every((c) => !("totalPoints" in c)));

    // Admin moves AI Club down 1 position -> rank 2
    const movedDown = await leaderboard.moveClub(
      added.club.id,
      { direction: "down" },
      admin
    );
    assert.equal(movedDown.previousRank, 1);
    assert.equal(movedDown.newRank, 2);

    // Admin moves Robotics directly to position 1
    const movedPos = await leaderboard.moveClub(
      CLUB_2,
      { position: 1 },
      admin
    );
    assert.equal(movedPos.newRank, 1);
    assert.deepEqual(
      movedPos.items.map((c) => c.id),
      [CLUB_2, CLUB_1, added.club.id]
    );

    // Admin removes CLUB_1 -> remaining ranks compact to 1, 2
    await leaderboard.removeClub(CLUB_1, { note: "Inactive" }, admin);

    const board = await leaderboard.getClubsLeaderboard();
    assert.deepEqual(
      board.items.map((c) => ({ id: c.id, name: c.name, rank: c.rank })),
      [
        { id: CLUB_2, name: "Robotics", rank: 1 },
        { id: added.club.id, name: "AI Club", rank: 2 },
      ]
    );
    assert.ok(board.items.every((c) => !("totalPoints" in c)));

    // Audit log excludes legacy EDIT_POINTS rows and never exposes points fields
    audits.push({
      id: "aud-legacy-pts",
      clubId: CLUB_2,
      adminId: ADMIN_ID,
      action: "EDIT_POINTS",
      previousPoints: 10,
      newPoints: 50,
      createdAt: new Date(T0 + 999_000),
    });
    const history = await leaderboard.getAuditHistory({}, admin);
    assert.ok(history.items.length > 0);
    assert.ok(history.items.every((item) => item.action !== "edit_points"));
    assert.ok(history.items.every((item) => !("previousPoints" in item) && !("newPoints" in item)));
    assert.ok(history.items.every((item) => item.adminId === ADMIN_ID && item.createdAt));

    // Admin can re-add a previously removed club with the same name (placed at end)
    const readded = await leaderboard.addClub(
      { name: "ACM", note: "Reactivated" },
      admin
    );
    assert.equal(readded.club.id, CLUB_1);
    assert.equal(readded.club.rank, 3);
    assert.equal("totalPoints" in readded.club, false);
    const boardAfterReadd = await leaderboard.getClubsLeaderboard();
    assert.ok(boardAfterReadd.items.some((c) => c.id === CLUB_1 && c.rank === 3));
  });

  it("locks the club ranking before every change", async () => {
    const calls = [];
    const stop = new Error("stop after first read");
    const read = async () => {
      calls.push("read");
      throw stop;
    };
    const tx = {
      async $executeRaw() {
        calls.push("lock");
      },
      club: { findUnique: read, findMany: read },
    };
    const service = createLeaderboardService({
      getDb: async () => ({ $transaction: (fn) => fn(tx) }),
    });
    const admin = { id: STUDENT_1, role: "ADMIN" };

    for (const change of [
      () => service.addClub({ name: "AI Club" }, admin),
      () => service.removeClub(CLUB_1, {}, admin),
      () => service.moveClub(CLUB_1, { direction: "up" }, admin),
      () => service.reorderClubs({ orderedClubIds: [CLUB_1, CLUB_2] }, admin),
    ]) {
      calls.length = 0;
      await assert.rejects(change(), stop);
      assert.deepEqual(calls, ["lock", "read"]);
    }
  });

  it("enforces 401/403 on leaderboard write endpoints, protects the students route", async () => {
    const { readFile } = await import("node:fs/promises");
    const { requireAuth, requireRole } = await import("../src/middleware/auth.middleware.js");

    const routesSrc = await readFile(
      new URL("../src/routes/leaderboard.routes.js", import.meta.url),
      "utf8"
    );
    // Students route needs sign-in; club points routes stay removed
    assert.match(routesSrc, /router\.get\(\s*"\/students",\s*requireAuth,\s*getStudentsLeaderboard/);
    assert.doesNotMatch(routesSrc, /\/points/);

    // Every write/audit route uses requireAuth and requireRole("ADMIN")
    assert.match(routesSrc, /router\.post\(\s*"\/clubs",\s*requireAuth,\s*requireRole\("ADMIN"\)/);
    assert.match(routesSrc, /router\.put\(\s*"\/clubs\/order",\s*requireAuth,\s*requireRole\("ADMIN"\)/);
    assert.match(routesSrc, /router\.put\(\s*"\/clubs\/tie-order",\s*requireAuth,\s*requireRole\("ADMIN"\)/);
    assert.match(routesSrc, /router\.get\(\s*"\/clubs\/audit",\s*requireAuth,\s*requireRole\("ADMIN"\)/);
    assert.match(routesSrc, /router\.patch\(\s*"\/clubs\/:clubId\/move",\s*requireAuth,\s*requireRole\("ADMIN"\)/);
    assert.match(routesSrc, /router\.delete\(\s*"\/clubs\/:clubId",\s*requireAuth,\s*requireRole\("ADMIN"\)/);

    const runGuard = (headers = {}) => {
      const req = {
        get: (name) => headers[name.toLowerCase()] ?? undefined,
      };
      const res = {
        statusCode: 200,
        body: null,
        status(c) {
          this.statusCode = c;
          return this;
        },
        json(b) {
          this.body = b;
          return this;
        },
      };
      let nextCalled = false;
      requireAuth(req, res, () => {
        requireRole("ADMIN")(req, res, () => {
          nextCalled = true;
        });
      });
      return { res, nextCalled };
    };

    // Unauthenticated -> 401
    const unauth = runGuard();
    assert.equal(unauth.nextCalled, false);
    assert.equal(unauth.res.statusCode, 401);

    // Authenticated STUDENT -> 403
    const studentAttempt = runGuard({
      "x-dev-user-id": STUDENT_1,
      "x-dev-user-role": "STUDENT",
    });
    assert.equal(studentAttempt.nextCalled, false);
    assert.equal(studentAttempt.res.statusCode, 403);

    // Authenticated ADMIN -> allowed
    const adminAttempt = runGuard({
      "x-dev-user-id": ORGANIZER_ID,
      "x-dev-user-role": "ADMIN",
    });
    assert.equal(adminAttempt.nextCalled, true);
  });

  it("validates query params and controller responses", async () => {
    assert.throws(() => validateLeaderboardQuery({ limit: "0" }), HttpError);
    assert.throws(() => validateLeaderboardQuery({ offset: "-1" }), HttpError);
    assert.throws(() => validateLeaderboardQuery({ offset: "1e30" }), HttpError);
    assert.throws(() => validateAttendanceListQuery({ offset: "1e30" }), HttpError);
    assert.throws(() => validatePointsHistoryQuery({ offset: "1e30" }), HttpError);
    assert.throws(() => validateMoveClubBody({ position: 1e30 }), HttpError);

    // Student leaderboard includes promoted organizers (excludes admins)
    let capturedRoleFilter = null;
    const lbSvc = createLeaderboardService({
      getDb: async () => ({
        $transaction: async (fn) => fn({
          pointsLedger: {
            groupBy: async ({ where }) => { capturedRoleFilter = where.user.role; return []; },
            findMany: async () => [],
          },
        }),
        user: { findMany: async () => [] },
      }),
    });
    await lbSvc.getStudentsLeaderboard();
    assert.deepEqual(capturedRoleFilter, { in: ["STUDENT", "ORGANIZER"] });

    const controller = createLeaderboardController({
      async getClubsLeaderboard(opts) {
        return { mode: "clubs", ...opts };
      },
    });

    const res = {
      statusCode: 0,
      body: null,
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(b) {
        this.body = b;
        return this;
      },
    };

    await controller.getClubs({ query: { limit: "5" } }, res, () => {});
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.mode, "clubs");
    assert.equal(res.body.data.limit, 5);
  });
});
