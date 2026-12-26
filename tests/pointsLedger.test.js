import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  validateDeclareResultsBody,
  validatePointsHistoryQuery,
  validateReversePointsBody,
} from "../src/validators/points.validator.js";
import {
  ATTENDANCE_POINTS,
  calculateWinnerBonuses,
  createPointsService,
} from "../src/services/points.service.js";
import { createPointsController } from "../src/controllers/points.controller.js";
import { HttpError } from "../src/utils/httpError.js";

const T0 = Date.parse("2026-12-21T10:00:00.000Z");
const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const STUDENT_1 = "33333333-3333-4333-8333-333333333331";
const STUDENT_2 = "33333333-3333-4333-8333-333333333332";
const STUDENT_3 = "33333333-3333-4333-8333-333333333333";
const STUDENT_4 = "33333333-3333-4333-8333-333333333334";
const CLUB_ID = "44444444-4444-4444-8444-444444444444";
const EVENT_ID = "55555555-5555-4555-8555-555555555555";
const DRAFT_EVENT_ID = "55555555-5555-4555-8555-555555555556";

function makePointsDb({ pointTier = "STANDARD", absent = new Set() } = {}) {
  const users = new Map([
    [STUDENT_1, { id: STUDENT_1, name: "Alice", isActive: true, deletedAt: null }],
    [STUDENT_2, { id: STUDENT_2, name: "Bob", isActive: true, deletedAt: null }],
    [STUDENT_3, { id: STUDENT_3, name: "Charlie", isActive: true, deletedAt: null }],
    [STUDENT_4, { id: STUDENT_4, name: "Dana", isActive: true, deletedAt: null }],
  ]);
  const clubs = new Map([
    [CLUB_ID, { id: CLUB_ID, name: "ACM", isActive: true, deletedAt: null }],
  ]);
  const events = new Map([
    [
      EVENT_ID,
      {
        id: EVENT_ID,
        title: "Hackathon",
        status: "PUBLISHED",
        pointTier,
        createdById: ORG_ID,
        organizers: [],
      },
    ],
    [
      DRAFT_EVENT_ID,
      {
        id: DRAFT_EVENT_ID,
        title: "Draft Event",
        status: "DRAFT",
        pointTier,
        createdById: ORG_ID,
        organizers: [],
      },
    ],
  ]);
  const ledger = [];

  const db = {
    _store: { ledger, events },
    user: {
      async findUnique({ where }) {
        return users.get(where.id) ?? null;
      },
      async findMany({ where }) {
        const ids = where?.id?.in ?? [];
        return ids.map((id) => users.get(id)).filter(Boolean);
      },
    },
    attendance: {
      async findMany({ where }) {
        return where.userId.in.filter((id) => !absent.has(id)).map((userId) => ({ userId }));
      },
    },
    eventOrganizer: {
      async findFirst({ where }) {
        const assigned = events.get(where.eventId)?.organizers ?? [];
        return assigned.find((o) => where.userId.in.includes(o.userId)) ?? null;
      },
    },
    club: {
      async findUnique({ where }) {
        return clubs.get(where.id) ?? null;
      },
    },
    event: {
      async findUnique({ where }) {
        return events.get(where.id) ?? null;
      },
    },
    pointsLedger: {
      async findUnique({ where, select }) {
        let row = null;
        if (where.id !== undefined) {
          row = ledger.find((l) => l.id === where.id) ?? null;
        } else if (where.idempotencyKey !== undefined) {
          row = ledger.find((l) => l.idempotencyKey === where.idempotencyKey) ?? null;
        }
        if (!row) return null;
        const out = { ...row };
        if (select?.reversedBy) {
          out.reversedBy =
            ledger.find((l) => l.reversesEntryId === row.id) ?? null;
        }
        return out;
      },
      async findMany({ where, take = 20, skip = 0 }) {
        return ledger
          .filter((l) => {
            if (where?.userId && l.userId !== where.userId) return false;
            if (where?.clubId && l.clubId !== where.clubId) return false;
            if (where?.eventId && l.eventId !== where.eventId) return false;
            if (where?.reason && l.reason !== where.reason) return false;
            if (where?.reversedBy === null) {
              if (ledger.some((rev) => rev.reversesEntryId === l.id)) return false;
            }
            return true;
          })
          .slice(skip, skip + take);
      },
      async create({ data }) {
        if (
          data.idempotencyKey &&
          ledger.some((l) => l.idempotencyKey === data.idempotencyKey)
        ) {
          const err = new Error("Unique violation");
          err.code = "P2002";
          throw err;
        }
        if (
          data.reversesEntryId &&
          ledger.some((l) => l.reversesEntryId === data.reversesEntryId)
        ) {
          const err = new Error("Unique violation");
          err.code = "P2002";
          throw err;
        }
        const row = {
          id: `00000000-0000-4000-8000-${String(ledger.length + 1).padStart(12, "0")}`,
          createdAt: new Date(T0 + ledger.length * 1000),
          event: data.eventId ? { id: data.eventId, title: "Hackathon" } : null,
          ...data,
        };
        ledger.push(row);
        return { ...row };
      },
      async aggregate({ where }) {
        const sum = ledger
          .filter((l) => {
            if (where.userId && l.userId !== where.userId) return false;
            if (where.clubId && l.clubId !== where.clubId) return false;
            return true;
          })
          .reduce((acc, l) => acc + l.amount, 0);
        return { _sum: { amount: sum } };
      },
    },
    async $transaction(fn) {
      return fn(db);
    },
  };

  return db;
}

describe("pointSystem: seniors calculation formulas", () => {
  it("computes Solo, Equal, and Ranked bonuses for Standard (120), Small (60), and Flagship (180) tiers", () => {
    assert.equal(ATTENDANCE_POINTS, 15);

    // Solo: 75% cap
    assert.equal(
      calculateWinnerBonuses({ tier: "STANDARD", mode: "SOLO", winners: [{ userIds: [STUDENT_1] }] })[0].bonus,
      90
    );
    assert.equal(
      calculateWinnerBonuses({ tier: "SMALL", mode: "SOLO", winners: [{ userIds: [STUDENT_1] }] })[0].bonus,
      45
    );
    assert.equal(
      calculateWinnerBonuses({ tier: "FLAGSHIP", mode: "SOLO", winners: [{ userIds: [STUDENT_1] }] })[0].bonus,
      135
    );

    // Equal (Standard = 120): 2->60, 3->40, 4->30, 5->24, 6->20, 7->17, 8+->15 floor
    for (const [count, expected] of [
      [2, 60],
      [3, 40],
      [4, 30],
      [5, 24],
      [6, 20],
      [7, 17],
      [8, 15],
      [10, 15],
    ]) {
      const winners = Array.from({ length: count }, (_, i) => ({ userIds: [`u-${i}`] }));
      const res = calculateWinnerBonuses({ tier: "STANDARD", mode: "EQUAL", winners });
      assert.ok(res.every((r) => r.bonus === expected));
    }

    // Ranked (Standard = 120): Top 2 (80/40), Top 3 (60/40/20), Top 4 (48/36/24/15*)
    const top2 = calculateWinnerBonuses({
      tier: "STANDARD",
      mode: "RANKED",
      winners: [
        { userIds: ["u1"], rank: 1 },
        { userIds: ["u2"], rank: 2 },
      ],
    });
    assert.deepEqual(top2.map((r) => r.bonus), [80, 40]);

    const top4 = calculateWinnerBonuses({
      tier: "STANDARD",
      mode: "RANKED",
      winners: [
        { userIds: ["u1"], rank: 1 },
        { userIds: ["u2"], rank: 2 },
        { userIds: ["u3"], rank: 3 },
        { userIds: ["u4"], rank: 4 },
      ],
    });
    assert.deepEqual(top4.map((r) => r.bonus), [48, 36, 24, 15]);

    // Small tier Top 3: 30 / 20 / 15* (10 raised to 15 floor)
    const smallTop3 = calculateWinnerBonuses({
      tier: "SMALL",
      mode: "RANKED",
      winners: [
        { userIds: ["u1"], rank: 1 },
        { userIds: ["u2"], rank: 2 },
        { userIds: ["u3"], rank: 3 },
      ],
    });
    assert.deepEqual(smallTop3.map((r) => r.bonus), [30, 20, 15]);
  });

  it("applies slot-averaging for ties in Ranked mode", () => {
    // Tie for 1st in Top 3: (60 + 40) / 2 = 50 each, 3rd gets 20
    const tieFirst = calculateWinnerBonuses({
      tier: "STANDARD",
      mode: "RANKED",
      winners: [
        { userIds: ["u1"], rank: 1 },
        { userIds: ["u2"], rank: 1 },
        { userIds: ["u3"], rank: 3 },
      ],
    });
    assert.deepEqual(tieFirst.map((r) => r.bonus), [50, 50, 20]);

    // Tie for 2nd in Top 3: 1st gets 60, tied 2nd get (40 + 20) / 2 = 30 each
    const tieSecond = calculateWinnerBonuses({
      tier: "STANDARD",
      mode: "RANKED",
      winners: [
        { userIds: ["u1"], rank: 1 },
        { userIds: ["u2"], rank: 2 },
        { userIds: ["u3"], rank: 2 },
      ],
    });
    assert.deepEqual(tieSecond.map((r) => r.bonus), [60, 30, 30]);
  });
});

describe("points.validator", () => {
  it("validates event result declarations, team entries, ties, and rejects invalid payloads", () => {
    const solo = validateDeclareResultsBody({
      mode: "solo",
      winners: [{ userId: STUDENT_1 }],
    });
    assert.equal(solo.mode, "SOLO");

    const rankedTie = validateDeclareResultsBody({
      mode: "RANKED",
      winners: [
        { userIds: [STUDENT_1, STUDENT_2], teamName: "Team Alpha", rank: 1 },
        { userId: STUDENT_3, rank: 1 },
        { userId: STUDENT_4, rank: 3 },
      ],
    });
    assert.equal(rankedTie.winners.length, 3);

    // Rejects duplicate user across winners
    assert.throws(
      () =>
        validateDeclareResultsBody({
          mode: "EQUAL",
          winners: [{ userId: STUDENT_1 }, { userId: STUDENT_1 }],
        }),
      HttpError
    );

    // Rejects non-contiguous ranks (e.g. two rank 1s followed by rank 2 instead of rank 3)
    assert.throws(
      () =>
        validateDeclareResultsBody({
          mode: "RANKED",
          winners: [
            { userId: STUDENT_1, rank: 1 },
            { userId: STUDENT_2, rank: 1 },
            { userId: STUDENT_3, rank: 2 },
          ],
        }),
      HttpError
    );

    assert.deepEqual(validateReversePointsBody({ note: " Mistake " }), {
      note: "Mistake",
    });
    assert.deepEqual(validatePointsHistoryQuery({}), { limit: 20, offset: 0 });
  });
});

describe("points.service: event results, team awards, revisions, and reversals", () => {
  it("awards full team bonus to every member, prevents duplicate declarations, and revises without affecting attendance", async () => {
    const db = makePointsDb({ pointTier: "STANDARD" });
    const service = createPointsService({ getDb: async () => db });
    const admin = { id: ADMIN_ID, role: "ADMIN" };
    const org = { id: ORG_ID, role: "ORGANIZER" };
    const student = { id: STUDENT_1, role: "STUDENT" };

    // Pre-existing attendance entry (+15) must never be touched by result revisions
    db._store.ledger.push({
      id: "att-ledger-1",
      userId: STUDENT_1,
      amount: 15,
      reason: "ATTENDANCE",
      eventId: EVENT_ID,
      attendanceId: "att-1",
      createdAt: new Date(T0 - 5000),
    });

    // Students cannot declare results
    await assert.rejects(
      service.declareEventResults(
        EVENT_ID,
        validateDeclareResultsBody({ mode: "SOLO", winners: [{ userId: STUDENT_1 }] }),
        student
      ),
      (e) => e instanceof HttpError && e.statusCode === 403
    );

    // Cannot declare results for DRAFT events
    await assert.rejects(
      service.declareEventResults(
        DRAFT_EVENT_ID,
        validateDeclareResultsBody({ mode: "SOLO", winners: [{ userId: STUDENT_1 }] }),
        org
      ),
      (e) => e instanceof HttpError && e.statusCode === 409
    );

    // Declare Top 3 with a winning 2-person team at Rank 1 (+60 each!), Rank 2 (+40), Rank 3 (+20)
    const declared = await service.declareEventResults(
      EVENT_ID,
      validateDeclareResultsBody({
        mode: "RANKED",
        winners: [
          { userIds: [STUDENT_1, STUDENT_2], teamName: "Binary Beasts", rank: 1 },
          { userId: STUDENT_3, rank: 2 },
          { userId: STUDENT_4, rank: 3 },
        ],
      }),
      org
    );
    assert.equal(declared.awardsCount, 4);
    assert.deepEqual(
      declared.entries.map((e) => e.amount),
      [60, 60, 40, 20]
    );
    assert.equal(
      (await service.getUserPointsHistory(STUDENT_1)).totalPoints,
      75 // 15 attendance + 60 winner bonus
    );

    // Second POST without PUT is rejected
    await assert.rejects(
      service.declareEventResults(
        EVENT_ID,
        validateDeclareResultsBody({ mode: "SOLO", winners: [{ userId: STUDENT_1 }] }),
        org
      ),
      (e) => e instanceof HttpError && e.statusCode === 409
    );

    // Revise results to Solo Winner = STUDENT_3 (+90) via PUT -> reverses the 4 bonuses, keeps attendance intact
    const revised = await service.reviseEventResults(
      EVENT_ID,
      validateDeclareResultsBody({ mode: "SOLO", winners: [{ userId: STUDENT_3 }] }),
      admin
    );
    assert.equal(revised.reversedCount, 4);
    assert.equal(revised.awardsCount, 1);
    assert.equal(revised.entries[0].amount, 90);
    assert.equal((await service.getUserPointsHistory(STUDENT_1)).totalPoints, 15);
    assert.equal((await service.getUserPointsHistory(STUDENT_3)).totalPoints, 90);
  });

  it("refuses self-awards and awards to the event's own creator or organizers", async () => {
    const db = makePointsDb();
    const service = createPointsService({ getDb: async () => db });
    const org = { id: ORG_ID, role: "ORGANIZER" };
    const admin = { id: ADMIN_ID, role: "ADMIN" };
    const solo = (userId) => validateDeclareResultsBody({ mode: "SOLO", winners: [{ userId }] });
    const forbidden = (e) => e instanceof HttpError && e.statusCode === 403;
    db._store.events.get(EVENT_ID).organizers = [{ userId: STUDENT_2 }];

    for (const method of ["declareEventResults", "reviseEventResults"]) {
      // Self, including hidden inside a team.
      await assert.rejects(service[method](EVENT_ID, solo(ORG_ID), org), forbidden);
      const team = validateDeclareResultsBody({
        mode: "SOLO",
        winners: [{ userIds: [STUDENT_1, ORG_ID] }],
      });
      await assert.rejects(service[method](EVENT_ID, team, org), forbidden);
      await assert.rejects(service[method](EVENT_ID, solo(ADMIN_ID), admin), forbidden);
      // Creator and assigned organizer, even when someone else declares.
      await assert.rejects(service[method](EVENT_ID, solo(ORG_ID), admin), forbidden);
      await assert.rejects(service[method](EVENT_ID, solo(STUDENT_2), org), forbidden);
    }
    assert.equal(db._store.ledger.length, 0);
    const ok = await service.declareEventResults(EVENT_ID, solo(STUDENT_1), org);
    assert.equal(ok.awardsCount, 1);
  });

  it("points.controller returns 201 on declareResults and 200 on reviseResults", async () => {
    const controller = createPointsController({
      async declareEventResults() {
        return { awardsCount: 1, entries: [] };
      },
      async reviseEventResults() {
        return { reversedCount: 1, awardsCount: 1, entries: [] };
      },
      async reversePointsEntry() {
        return { reversal: { id: "r1" } };
      },
      async getUserPointsHistory() {
        return { totalPoints: 0, items: [] };
      },
      async getClubPointsHistory() {
        return { totalPoints: 0, items: [] };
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

    const req = {
      params: { eventId: EVENT_ID },
      user: { id: ADMIN_ID, role: "ADMIN" },
      body: { mode: "SOLO", winners: [{ userId: STUDENT_1 }] },
    };

    await controller.declareResults(req, res, () => {});
    assert.equal(res.statusCode, 201);

    await controller.reviseResults(req, res, () => {});
    assert.equal(res.statusCode, 200);
  });
});

describe("points.service: results wait for the event to end", () => {
  it("rejects declare and revise before the end time, and allows them from it", async () => {
    const db = makePointsDb();
    db._store.events.get(EVENT_ID).endTime = new Date(T0);
    let clock = T0 - 1;
    const service = createPointsService({ getDb: async () => db, now: () => new Date(clock) });
    const admin = { id: ADMIN_ID, role: "ADMIN" };
    const body = validateDeclareResultsBody({ mode: "SOLO", winners: [{ userId: STUDENT_1 }] });

    for (const method of ["declareEventResults", "reviseEventResults"]) {
      await assert.rejects(
        service[method](EVENT_ID, body, admin),
        (e) => e instanceof HttpError && e.statusCode === 409
      );
    }
    assert.equal(db._store.ledger.length, 0);

    clock = T0;
    assert.equal((await service.declareEventResults(EVENT_ID, body, admin)).awardsCount, 1);
  });
});

describe("points.service: winners must have checked in", () => {
  it("refuses declare and revise, and names who is missing", async () => {
    const db = makePointsDb({ absent: new Set([STUDENT_2]) });
    const service = createPointsService({ getDb: async () => db });
    const admin = { id: ADMIN_ID, role: "ADMIN" };
    const body = validateDeclareResultsBody({
      mode: "EQUAL",
      winners: [{ userId: STUDENT_1 }, { userId: STUDENT_2 }],
    });
    for (const method of ["declareEventResults", "reviseEventResults"]) {
      await assert.rejects(
        service[method](EVENT_ID, body, admin),
        (e) => e.statusCode === 409 && e.code === "WINNER_NOT_CHECKED_IN" && e.message.endsWith(": Bob")
      );
    }
    assert.equal(db._store.ledger.length, 0);
  });
});

describe("points.service: idempotency keys", () => {
  const admin = { id: ADMIN_ID, role: "ADMIN" };
  const body = () =>
    validateDeclareResultsBody({
      mode: "SOLO",
      winners: [{ userId: STUDENT_1 }],
      idempotencyKey: "abc",
    });

  it("scopes the stored key to the event and the winner", async () => {
    const db = makePointsDb();
    const service = createPointsService({ getDb: async () => db });
    await service.declareEventResults(EVENT_ID, body(), admin);
    assert.equal(db._store.ledger[0].idempotencyKey, `abc:${EVENT_ID}:${STUDENT_1}`);
  });

  it("answers 409, not 500, when the key was already used", async () => {
    const db = makePointsDb();
    db.pointsLedger.create = async () => {
      throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    };
    const service = createPointsService({ getDb: async () => db });
    await assert.rejects(
      service.declareEventResults(EVENT_ID, body(), admin),
      (e) => e instanceof HttpError && e.statusCode === 409
    );
  });
});

describe("event results", () => {
  const admin = { id: ADMIN_ID, role: "ADMIN" };

  it("lists the winners that still hold their bonus, for whoever runs the event", async () => {
    const service = createPointsService({
      getDb: async () => ({
        event: {
          findUnique: async ({ where }) =>
            where.id === EVENT_ID
              ? { id: EVENT_ID, pointTier: "SMALL", createdById: "someone", organizers: [] }
              : null,
        },
        pointsLedger: {
          findMany: async ({ where }) => {
            assert.deepEqual(where, { eventId: EVENT_ID, reason: "WINNER_BONUS", reversedBy: null });
            return [{ userId: STUDENT_1, amount: 45, note: "Solo winner", user: { name: "Asha" } }];
          },
        },
      }),
    });
    assert.deepEqual(await service.getEventResults(EVENT_ID, admin), {
      eventId: EVENT_ID,
      tier: "small",
      winners: [{ userId: STUDENT_1, name: "Asha", amount: 45, note: "Solo winner" }],
    });
    await assert.rejects(
      service.getEventResults(EVENT_ID, { id: STUDENT_1, role: "ORGANIZER" }),
      (e) => e.statusCode === 403
    );
    await assert.rejects(service.getEventResults(STUDENT_1, admin), (e) => e.statusCode === 404);
  });
});
