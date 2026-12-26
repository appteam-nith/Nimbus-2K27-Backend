import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  decodeCursor,
  encodeCursor,
  validateEventIdParam,
  validateListEventsQuery,
} from "../src/validators/events.validator.js";
import {
  createEventsService,
  deriveAttendanceState,
  deriveDisplayStatus,
} from "../src/services/events.service.js";
import { createEventsController } from "../src/controllers/events.controller.js";
import { HttpError } from "../src/utils/httpError.js";

const FIXED_NOW = new Date("2026-12-21T10:00:00.000Z");
const EVENT_ID_1 = "11111111-1111-4111-8111-111111111111";
const EVENT_ID_2 = "22222222-2222-4222-8222-222222222222";
const CLUB_ID_1 = "33333333-3333-4333-8333-333333333333";
const USER_ID_1 = "44444444-4444-4444-8444-444444444444";

function makeEventRow(overrides = {}) {
  return {
    id: EVENT_ID_1,
    title: "Hackathon Kickoff",
    type: "competition",
    description: "Opening ceremony and team check-in",
    venue: "Main Auditorium",
    startTime: new Date("2026-12-21T09:30:00.000Z"),
    endTime: new Date("2026-12-21T11:30:00.000Z"),
    attendanceOpensAt: null,
    attendanceClosesAt: null,
    status: "PUBLISHED",
    publishedAt: new Date("2026-12-19T08:00:00.000Z"),
    cancelledAt: null,
    club: {
      id: CLUB_ID_1,
      name: "ACM Student Chapter",
      logoUrl: "https://example.com/acm.png",
    },
    qrSessions: [{ id: "55555555-5555-4555-8555-555555555555" }],
    ...overrides,
  };
}

describe("events.validator", () => {
  it("applies defaults for empty query", () => {
    const parsed = validateListEventsQuery({});
    assert.deepEqual(parsed, {
      status: "all",
      includeCancelled: true,
      clubId: undefined,
      type: undefined,
      search: undefined,
      from: undefined,
      to: undefined,
      sort: "asc",
      limit: 20,
      cursor: undefined,
    });
  });

  it("rejects draft status filter and unknown status filters", () => {
    assert.throws(
      () => validateListEventsQuery({ status: "draft" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateListEventsQuery({ status: "archived" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
  });

  it("rejects conflicting cancelled filter combination", () => {
    assert.throws(
      () =>
        validateListEventsQuery({
          status: "cancelled",
          includeCancelled: "false",
        }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
  });

  it("validates UUIDs, limits, dates, sort, and cursors", () => {
    assert.throws(
      () => validateEventIdParam("not-a-uuid"),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.equal(validateEventIdParam(EVENT_ID_1.toUpperCase()), EVENT_ID_1);

    assert.throws(
      () => validateListEventsQuery({ clubId: "bad-uuid" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateListEventsQuery({ limit: "0" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateListEventsQuery({ limit: "51" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateListEventsQuery({ limit: "1.5" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateListEventsQuery({ sort: "random" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () =>
        validateListEventsQuery({
          from: "2026-12-22T00:00:00.000Z",
          to: "2026-12-21T00:00:00.000Z",
        }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateListEventsQuery({ cursor: "not-valid-base64-json" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateListEventsQuery({ from: "2026-12-21T10:00:00" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateListEventsQuery({ to: "200000-01-01T00:00:00Z" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );

    const encoded = encodeCursor({ startTime: FIXED_NOW, id: EVENT_ID_1 });
    const decoded = decodeCursor(encoded);
    assert.equal(decoded.startTime.toISOString(), FIXED_NOW.toISOString());
    assert.equal(decoded.id, EVENT_ID_1);
  });

  it("supports q alias for search and valid filter options", () => {
    const parsed = validateListEventsQuery({
      status: "upcoming",
      clubId: CLUB_ID_1,
      type: " workshop ",
      q: " robotics ",
      limit: "50",
      sort: "desc",
    });

    assert.equal(parsed.status, "upcoming");
    assert.equal(parsed.clubId, CLUB_ID_1);
    assert.equal(parsed.type, "workshop");
    assert.equal(parsed.search, "robotics");
    assert.equal(parsed.limit, 50);
    assert.equal(parsed.sort, "desc");
  });
});

describe("events.service displayStatus & attendance CTA derivation", () => {
  it("derives displayStatus across boundaries", () => {
    assert.equal(
      deriveDisplayStatus(
        {
          status: "DRAFT",
          startTime: new Date("2026-12-21T09:00:00.000Z"),
          endTime: new Date("2026-12-21T11:00:00.000Z"),
        },
        FIXED_NOW
      ),
      "draft"
    );

    assert.equal(
      deriveDisplayStatus(
        {
          status: "CANCELLED",
          startTime: new Date("2026-12-21T09:00:00.000Z"),
          endTime: new Date("2026-12-21T11:00:00.000Z"),
        },
        FIXED_NOW
      ),
      "cancelled"
    );

    assert.equal(
      deriveDisplayStatus(
        {
          status: "PUBLISHED",
          startTime: new Date("2026-12-21T10:00:01.000Z"),
          endTime: new Date("2026-12-21T11:00:00.000Z"),
        },
        FIXED_NOW
      ),
      "upcoming"
    );

    assert.equal(
      deriveDisplayStatus(
        {
          status: "PUBLISHED",
          startTime: FIXED_NOW,
          endTime: new Date("2026-12-21T11:00:00.000Z"),
        },
        FIXED_NOW
      ),
      "active"
    );

    assert.equal(
      deriveDisplayStatus(
        {
          status: "PUBLISHED",
          startTime: new Date("2026-12-21T08:00:00.000Z"),
          endTime: FIXED_NOW,
        },
        FIXED_NOW
      ),
      "active"
    );

    assert.equal(
      deriveDisplayStatus(
        {
          status: "PUBLISHED",
          startTime: new Date("2026-12-21T08:00:00.000Z"),
          endTime: new Date("2026-12-21T09:59:59.000Z"),
        },
        FIXED_NOW
      ),
      "completed"
    );
  });

  it("derives attendance CTA state for open, not-open, closed, cancelled, and already-marked events", () => {
    const activeEvent = makeEventRow();
    const openAnon = deriveAttendanceState(activeEvent, FIXED_NOW, null);
    assert.equal(openAnon.canMarkAttendance, true);
    assert.equal(openAnon.isWindowOpen, true);
    assert.equal(openAnon.hasActiveQrSession, true);
    assert.equal(openAnon.hasMarked, null);
    assert.equal(openAnon.unavailableReason, null);

    const markedAt = new Date("2026-12-21T09:45:00.000Z");
    const alreadyMarked = deriveAttendanceState(
      makeEventRow({
        attendances: [{ id: "att-1", markedAt }],
      }),
      FIXED_NOW,
      USER_ID_1
    );
    assert.equal(alreadyMarked.canMarkAttendance, false);
    assert.equal(alreadyMarked.hasMarked, true);
    assert.equal(alreadyMarked.markedAt, markedAt.toISOString());
    assert.equal(alreadyMarked.unavailableReason, "ALREADY_MARKED");

    const notMarked = deriveAttendanceState(
      makeEventRow({ attendances: [] }),
      FIXED_NOW,
      USER_ID_1
    );
    assert.equal(notMarked.canMarkAttendance, true);
    assert.equal(notMarked.hasMarked, false);
    assert.equal(notMarked.markedAt, null);

    const earlyWindow = deriveAttendanceState(
      makeEventRow({
        startTime: new Date("2026-12-21T10:30:00.000Z"),
        endTime: new Date("2026-12-21T12:30:00.000Z"),
        attendanceOpensAt: new Date("2026-12-21T10:00:00.000Z"),
        attendanceClosesAt: new Date("2026-12-21T11:00:00.000Z"),
      }),
      FIXED_NOW,
      USER_ID_1
    );
    assert.equal(earlyWindow.canMarkAttendance, true);

    const notOpenYet = deriveAttendanceState(
      makeEventRow({
        startTime: new Date("2026-12-21T11:00:00.000Z"),
        endTime: new Date("2026-12-21T12:00:00.000Z"),
      }),
      FIXED_NOW,
      null
    );
    assert.equal(notOpenYet.canMarkAttendance, false);
    assert.equal(notOpenYet.unavailableReason, "ATTENDANCE_NOT_OPEN_YET");

    const closed = deriveAttendanceState(
      makeEventRow({
        startTime: new Date("2026-12-21T08:00:00.000Z"),
        endTime: new Date("2026-12-21T09:59:00.000Z"),
      }),
      FIXED_NOW,
      null
    );
    assert.equal(closed.canMarkAttendance, false);
    assert.equal(closed.unavailableReason, "ATTENDANCE_CLOSED");

    const cancelled = deriveAttendanceState(
      makeEventRow({
        status: "CANCELLED",
        cancelledAt: new Date("2026-12-20T12:00:00.000Z"),
      }),
      FIXED_NOW,
      null
    );
    assert.equal(cancelled.canMarkAttendance, false);
    assert.equal(cancelled.hasActiveQrSession, false);
    assert.equal(cancelled.unavailableReason, "EVENT_CANCELLED");
  });
});

describe("events.service queries and pagination", () => {
  it("handles empty timeline cleanly", async () => {
    let capturedArgs = null;
    const mockDb = {
      event: {
        async findMany(args) {
          capturedArgs = args;
          return [];
        },
      },
    };

    const service = createEventsService({
      getDb: async () => mockDb,
      now: () => FIXED_NOW,
    });

    const result = await service.listEvents(validateListEventsQuery({}));
    assert.equal(result.serverTime, FIXED_NOW.toISOString());
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.pagination, {
      limit: 20,
      hasMore: false,
      nextCursor: null,
    });
    assert.equal(capturedArgs.take, 21);
    assert.deepEqual(capturedArgs.orderBy, [{ startTime: "asc" }, { id: "asc" }]);
    assert.equal("attendances" in capturedArgs.select, false);
    assert.equal("tokenHash" in capturedArgs.select.qrSessions.select, false);
  });

  it("handles pagination boundaries and emits deterministic cursor", async () => {
    const row1 = makeEventRow({
      id: EVENT_ID_1,
      startTime: new Date("2026-12-21T10:00:00.000Z"),
    });
    const row2 = makeEventRow({
      id: EVENT_ID_2,
      title: "Cancelled Workshop",
      status: "CANCELLED",
      cancelledAt: new Date("2026-12-20T09:00:00.000Z"),
      startTime: new Date("2026-12-21T10:00:00.000Z"),
    });

    let callCount = 0;
    let secondCallArgs = null;
    const mockDb = {
      event: {
        async findMany(args) {
          callCount += 1;
          if (callCount === 1) {
            return [row1, row2];
          }
          secondCallArgs = args;
          return [row2];
        },
      },
    };

    const service = createEventsService({
      getDb: async () => mockDb,
      now: () => FIXED_NOW,
    });

    const page1 = await service.listEvents(
      validateListEventsQuery({ limit: "1" })
    );
    assert.equal(page1.items.length, 1);
    assert.equal(page1.pagination.hasMore, true);
    assert.ok(page1.pagination.nextCursor);

    const page2 = await service.listEvents(
      validateListEventsQuery({
        limit: "1",
        cursor: page1.pagination.nextCursor,
        search: "workshop",
      }),
      { userId: USER_ID_1 }
    );
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0].displayStatus, "cancelled");
    assert.equal(page2.items[0].attendance.canMarkAttendance, false);
    assert.equal(page2.pagination.hasMore, false);
    assert.equal(page2.pagination.nextCursor, null);

    // Ensure search OR and cursor OR are both preserved inside AND
    const andClauses = secondCallArgs.where.AND;
    assert.equal(andClauses.length, 3);
    assert.ok(secondCallArgs.select.attendances);
  });

  it("getEventById returns published/cancelled events and throws 404 for missing or draft", async () => {
    let capturedWhere = null;
    const mockDb = {
      event: {
        async findFirst(args) {
          capturedWhere = args.where;
          if (args.where.id === EVENT_ID_1) {
            return makeEventRow();
          }
          return null;
        },
      },
    };

    const service = createEventsService({
      getDb: async () => mockDb,
      now: () => FIXED_NOW,
    });

    const found = await service.getEventById(EVENT_ID_1, { userId: USER_ID_1 });
    assert.equal(found.event.id, EVENT_ID_1);
    assert.deepEqual(capturedWhere, {
      id: EVENT_ID_1,
      status: { in: ["PUBLISHED", "CANCELLED"] },
    });

    await assert.rejects(
      () => service.getEventById(EVENT_ID_2),
      (err) => err instanceof HttpError && err.statusCode === 404
    );
  });
});

describe("events.controller", () => {
  it("returns 200 payload and passes req.user.id when present", async () => {
    let capturedUserId = null;
    const controller = createEventsController({
      async listEvents(_filters, ctx) {
        capturedUserId = ctx.userId;
        return { items: [], pagination: { limit: 20, hasMore: false, nextCursor: null } };
      },
      async getEventById(id, ctx) {
        capturedUserId = ctx.userId;
        return { event: { id } };
      },
    });

    const res = {
      statusCode: 0,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    };

    let nextErr = null;
    await controller.listEvents(
      { query: {}, user: { id: USER_ID_1 } },
      res,
      (err) => {
        nextErr = err;
      }
    );

    assert.equal(nextErr, null);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(capturedUserId, USER_ID_1);

    await controller.getEventById(
      { params: { id: "bad-id" } },
      res,
      (err) => {
        nextErr = err;
      }
    );
    assert.ok(nextErr instanceof HttpError);
    assert.equal(nextErr.statusCode, 400);
  });
});
