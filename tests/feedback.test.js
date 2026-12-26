import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { HttpError } from "../src/utils/httpError.js";
import {
  validateFeedbackEventId,
  validateSubmitFeedbackBody,
} from "../src/validators/feedback.validator.js";
import { createFeedbackService } from "../src/services/feedback.service.js";
import { createFeedbackController } from "../src/controllers/feedback.controller.js";
import {
  buildAttendanceFeedbackCsv,
  escapeCsvCell,
  formatIstTimestamp,
} from "../src/utils/csv.js";
import { createQrService } from "../src/services/qr.service.js";
import { createQrController } from "../src/controllers/qr.controller.js";

const NOW = new Date("2026-12-25T12:00:00.000Z");
const ENDED_1 = "11111111-1111-4111-8111-111111111111";
const ENDED_2 = "22222222-2222-4222-8222-222222222222";
const ONGOING = "33333333-3333-4333-8333-333333333333";
const DRAFT = "44444444-4444-4444-8444-444444444444";
const CANCELLED = "55555555-5555-4555-8555-555555555555";
const MISSING = "66666666-6666-4666-8666-666666666666";
const STUDENT_1 = "77777777-7777-4777-8777-777777777777";
const STUDENT_2 = "88888888-8888-4888-8888-888888888888";
const ORG_ID = "99999999-9999-4999-8999-999999999999";

function isErr(status, code) {
  return (err) =>
    err instanceof HttpError && err.statusCode === status && err.code === code;
}

function makeDb() {
  const events = new Map([
    [ENDED_1, { id: ENDED_1, title: "Older Event", status: "PUBLISHED", endTime: new Date("2026-12-25T10:00:00.000Z"), createdById: ORG_ID, organizers: [] }],
    [ENDED_2, { id: ENDED_2, title: "Newest Event", status: "PUBLISHED", endTime: new Date("2026-12-25T11:30:00.000Z"), createdById: ORG_ID, organizers: [] }],
    [ONGOING, { id: ONGOING, title: "Live Event", status: "PUBLISHED", endTime: new Date("2026-12-25T13:00:00.000Z"), createdById: ORG_ID, organizers: [] }],
    [DRAFT, { id: DRAFT, title: "Draft Event", status: "DRAFT", endTime: new Date("2026-12-25T10:00:00.000Z"), createdById: ORG_ID, organizers: [] }],
    [CANCELLED, { id: CANCELLED, title: "Cancelled Event", status: "CANCELLED", endTime: new Date("2026-12-25T10:00:00.000Z"), createdById: ORG_ID, organizers: [] }],
  ]);

  const attendances = [
    {
      id: "att-1",
      eventId: ENDED_1,
      userId: STUDENT_1,
      markedAt: new Date("2026-12-25T09:05:00.000Z"),
      user: { name: "=Evil, Asha", email: "asha@nith.ac.in", studentProfile: { rollNumber: "24BCS001", department: "CSE", yearOfStudy: 2 } },
      points: [{ amount: 15, reversedBy: null }],
    },
    {
      id: "att-2",
      eventId: ENDED_1,
      userId: STUDENT_2,
      markedAt: new Date("2026-12-25T09:10:00.000Z"),
      user: { name: "Rohan", email: "rohan@nith.ac.in", studentProfile: { rollNumber: "24BCS002", department: "ECE", yearOfStudy: 3 } },
      points: [{ amount: 15, reversedBy: { amount: -15 } }],
    },
    { id: "att-3", eventId: ENDED_2, userId: STUDENT_1, markedAt: new Date("2026-12-25T10:05:00.000Z") },
    { id: "att-4", eventId: ONGOING, userId: STUDENT_1, markedAt: new Date("2026-12-25T11:55:00.000Z") },
    { id: "att-5", eventId: CANCELLED, userId: STUDENT_1, markedAt: new Date("2026-12-25T09:00:00.000Z") },
  ];

  const feedback = [];
  const ledger = [];
  let seq = 1;

  const db = {
    _feedback: feedback,
    _ledger: ledger,
    $transaction: (run) => run(db),
    pointsLedger: {
      async create({ data }) {
        ledger.push(data);
        return data;
      },
    },
    event: {
      async findUnique({ where }) {
        return events.get(where.id) ?? null;
      },
    },
    attendance: {
      async findUnique({ where }) {
        const { eventId, userId } = where.eventId_userId;
        return attendances.find((a) => a.eventId === eventId && a.userId === userId) ?? null;
      },
      async findMany({ where }) {
        if (where.eventId) {
          return attendances.filter((a) => a.eventId === where.eventId);
        }
        return attendances
          .filter((a) => a.userId === where.userId)
          .map((a) => ({ ...a, event: events.get(a.eventId) }))
          .filter(
            (a) =>
              a.event &&
              a.event.status === "PUBLISHED" &&
              a.event.endTime <= where.event.endTime.lte &&
              !feedback.some((f) => f.eventId === a.eventId && f.userId === where.userId)
          )
          .sort((a, b) => b.event.endTime - a.event.endTime || a.eventId.localeCompare(b.eventId));
      },
    },
    eventFeedback: {
      async create({ data }) {
        if (feedback.some((f) => f.eventId === data.eventId && f.userId === data.userId)) {
          const e = new Error("unique");
          e.code = "P2002";
          throw e;
        }
        const row = {
          id: `fb000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`,
          ...data,
          createdAt: NOW,
        };
        feedback.push(row);
        return row;
      },
      async findMany({ where }) {
        return feedback.filter((f) => f.eventId === where.eventId);
      },
    },
  };
  return db;
}

describe("feedback.validator", () => {
  it("validates event id and feedback payload with INVALID_FEEDBACK code", () => {
    assert.equal(validateFeedbackEventId(ENDED_1.toUpperCase()), ENDED_1);
    assert.throws(() => validateFeedbackEventId("not-a-uuid"), isErr(400, "INVALID_FEEDBACK"));

    assert.deepEqual(
      validateSubmitFeedbackBody({ rating: 8, options: ["ENGAGING", "OTHERS"], comment: "  Great!  " }),
      { rating: 8, options: ["ENGAGING", "OTHERS"], comment: "Great!" }
    );
    assert.deepEqual(validateSubmitFeedbackBody({ rating: 5 }), {
      rating: 5,
      options: [],
      comment: null,
    });
    assert.deepEqual(validateSubmitFeedbackBody({ rating: 2, comment: "   " }), {
      rating: 2,
      options: [],
      comment: null,
    });
    assert.deepEqual(
      validateSubmitFeedbackBody({ rating: 2, options: ["NEEDS_CLEARER_EXPLANATION", "OTHERS"] }),
      { rating: 2, options: ["NEEDS_CLEARER_EXPLANATION", "OTHERS"], comment: null }
    );
    assert.deepEqual(
      validateSubmitFeedbackBody({ rating: 5, options: ["MORE_INTERACTION", "VENUE"] }),
      { rating: 5, options: ["MORE_INTERACTION", "VENUE"], comment: null }
    );

    for (const bad of [
      null,
      {},
      { rating: 0 },
      { rating: 11 },
      { rating: 7.5 },
      { rating: "8" },
      { rating: 8, options: "ENGAGING" },
      { rating: 8, options: ["UNKNOWN_TAG"] },
      { rating: 8, options: ["ENGAGING", "ENGAGING"] },
      { rating: 10, options: ["CONTENT"] },
      { rating: 2, options: ["GREAT_VENUE"] },
      { rating: 5, options: ["WELL_ORGANISED"] },
      { rating: 8, comment: 123 },
      { rating: 8, comment: "x".repeat(501) },
    ]) {
      assert.throws(() => validateSubmitFeedbackBody(bad), isErr(400, "INVALID_FEEDBACK"));
    }
  });
});

describe("feedback.service", () => {
  it("submits feedback, enforces every error code, and updates pending list", async () => {
    const db = makeDb();
    const service = createFeedbackService({ getDb: async () => db, now: () => NOW });

    // Pending before submission: newest ended first, excludes ongoing/cancelled/draft
    const before = await service.listPendingFeedback({ id: STUDENT_1 });
    assert.deepEqual(before.items.map((i) => i.eventId), [ENDED_2, ENDED_1]);

    // Missing and draft -> 404 EVENT_NOT_FOUND
    await assert.rejects(
      service.submitFeedback(MISSING, { rating: 8, options: [], comment: null }, { id: STUDENT_1 }),
      isErr(404, "EVENT_NOT_FOUND")
    );
    await assert.rejects(
      service.submitFeedback(DRAFT, { rating: 8, options: [], comment: null }, { id: STUDENT_1 }),
      isErr(404, "EVENT_NOT_FOUND")
    );

    // Cancelled -> 409 EVENT_CANCELLED
    await assert.rejects(
      service.submitFeedback(CANCELLED, { rating: 8, options: [], comment: null }, { id: STUDENT_1 }),
      isErr(409, "EVENT_CANCELLED")
    );

    // Not ended -> 409 EVENT_NOT_ENDED
    await assert.rejects(
      service.submitFeedback(ONGOING, { rating: 8, options: [], comment: null }, { id: STUDENT_1 }),
      isErr(409, "EVENT_NOT_ENDED")
    );

    // Not attended -> 403 NOT_ATTENDED
    await assert.rejects(
      service.submitFeedback(ENDED_2, { rating: 8, options: [], comment: null }, { id: STUDENT_2 }),
      isErr(403, "NOT_ATTENDED")
    );

    // Valid submit -> 201 payload
    const created = await service.submitFeedback(
      ENDED_1,
      { rating: 9, options: ["USEFUL", "OTHERS"], comment: "Loved it" },
      { id: STUDENT_1 }
    );
    assert.equal(created.eventId, ENDED_1);
    assert.equal(created.submittedAt, NOW.toISOString());
    assert.equal(created.pointsAwarded, 10);

    // Duplicate -> 409 FEEDBACK_ALREADY_SUBMITTED
    await assert.rejects(
      service.submitFeedback(ENDED_1, { rating: 7, options: [], comment: null }, { id: STUDENT_1 }),
      isErr(409, "FEEDBACK_ALREADY_SUBMITTED")
    );

    // Only the one accepted feedback earned points
    assert.deepEqual(
      db._ledger.map((e) => [e.userId, e.eventId, e.amount, e.reason]),
      [[STUDENT_1, ENDED_1, 10, "FEEDBACK"]]
    );

    // Pending after submission no longer includes ENDED_1
    const after = await service.listPendingFeedback({ id: STUDENT_1 });
    assert.deepEqual(after.items.map((i) => i.eventId), [ENDED_2]);
  });

  it("feedback.controller returns 201 on submit and 200 on pending", async () => {
    const controller = createFeedbackController({
      async submitFeedback(eventId, input) {
        return { id: "fb-1", eventId, submittedAt: NOW.toISOString(), rating: input.rating };
      },
      async listPendingFeedback() {
        return { items: [] };
      },
    });
    const res = {
      statusCode: 0,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
    await controller.submit({ params: { id: ENDED_1 }, body: { rating: 10 }, user: { id: STUDENT_1 } }, res, (e) => { throw e; });
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);

    await controller.listPending({ user: { id: STUDENT_1 } }, res, (e) => { throw e; });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.items, []);
  });
});

describe("attendance CSV export", () => {
  it("formats IST timestamps, escapes formulas and quotes cells safely", () => {
    assert.equal(formatIstTimestamp(new Date("2026-12-25T09:05:00.000Z")), "2026-12-25 14:35:00 IST");
    assert.equal(escapeCsvCell("=SUM(A1)"), "'=SUM(A1)");
    assert.equal(escapeCsvCell("+1+1"), "'+1+1");
    assert.equal(escapeCsvCell("-foo"), "'-foo");
    assert.equal(escapeCsvCell("@cmd"), "'@cmd");
    assert.equal(escapeCsvCell('He said "hi", ok'), '"He said ""hi"", ok"');

    const csv = buildAttendanceFeedbackCsv([
      {
        name: "=Evil, Asha",
        email: "asha@nith.ac.in",
        rollNumber: "24BCS001",
        department: "CSE",
        yearOfStudy: 2,
        markedAt: new Date("2026-12-25T09:05:00.000Z"),
        points: 15,
        rating: 9,
        feedbackOptions: ["ENGAGING", "OTHERS"],
        comment: "Great, thanks",
      },
    ]);
    assert.ok(csv.startsWith("name,email,roll_number,department,year_of_study,marked_at,points,rating,feedback_options,comment\r\n"));
    assert.ok(csv.includes('"\'=Evil, Asha"'));
    assert.ok(csv.includes("2026-12-25 14:35:00 IST"));
    assert.ok(csv.includes("ENGAGING;OTHERS"));
    assert.ok(csv.includes('"Great, thanks"'));
  });

  it("exports all attendees including skipped feedback and reversed points, organizer/admin only", async () => {
    const db = makeDb();
    db._feedback.push({
      eventId: ENDED_1,
      userId: STUDENT_1,
      rating: 8,
      options: ["ENGAGING", "USEFUL"],
      comment: "Nice",
    });

    const qr = createQrService({
      getDb: async () => db,
      now: () => NOW,
      getConfig: () => ({ secret: "x".repeat(40), rotationSeconds: 10, graceSeconds: 5, requireDeviceId: true }),
    });

    // Unauthorized student -> 403
    await assert.rejects(
      qr.exportEventAttendanceCsv(ENDED_1, { id: STUDENT_1, role: "STUDENT" }),
      (e) => e.statusCode === 403
    );

    const { filename, csv } = await qr.exportEventAttendanceCsv(ENDED_1, { id: ORG_ID, role: "ORGANIZER" });
    assert.equal(filename, `attendance-${ENDED_1}.csv`);
    const lines = csv.trim().split("\r\n");
    assert.equal(lines.length, 3);
    assert.ok(lines[1].includes("ENGAGING;USEFUL,Nice"));
    // Student 2 skipped feedback and had points reversed to 0
    assert.equal(lines[2], "Rohan,rohan@nith.ac.in,24BCS002,ECE,3,2026-12-25 14:40:00 IST,0,,,");

    // Controller sets text/csv headers and sends raw CSV
    const headers = {};
    let sent = null;
    const res = {
      statusCode: 0,
      set(k, v) { headers[k] = v; },
      status(c) { this.statusCode = c; return this; },
      send(body) { sent = body; return this; },
    };
    const controller = createQrController({ qrService: qr });
    await controller.exportEventAttendanceCsv(
      { params: { eventId: ENDED_1 }, user: { id: ORG_ID, role: "ORGANIZER" } },
      res,
      (e) => { throw e; }
    );
    assert.equal(res.statusCode, 200);
    assert.equal(headers["Content-Type"], "text/csv; charset=utf-8");
    assert.ok(headers["Content-Disposition"].includes(filename));
    assert.equal(sent, csv);
  });
});
