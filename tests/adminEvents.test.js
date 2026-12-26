import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  validateAssignOrganizerBody,
  validateCreateEventBody,
  validateUpdateEventBody,
} from "../src/validators/adminEvents.validator.js";
import { createAdminEventsService } from "../src/services/adminEvents.service.js";
import { createAdminEventsController } from "../src/controllers/adminEvents.controller.js";
import { HttpError } from "../src/utils/httpError.js";

const T0 = Date.parse("2026-12-21T10:00:00.000Z");
const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const ASSIGNED_ID = "33333333-3333-4333-8333-333333333333";
const STUDENT_ID = "44444444-4444-4444-8444-444444444444";
const CLUB_ID = "55555555-5555-4555-8555-555555555555";

function makeAdminEventsDb() {
  let seq = 1;
  const users = new Map([
    [ADMIN_ID, { id: ADMIN_ID, name: "Admin", email: "admin@nith.ac.in", role: "ADMIN", isActive: true, deletedAt: null }],
    [ORG_ID, { id: ORG_ID, name: "Org", email: "org@nith.ac.in", role: "ORGANIZER", isActive: true, deletedAt: null }],
    [ASSIGNED_ID, { id: ASSIGNED_ID, name: "Helper", email: "helper@nith.ac.in", role: "ORGANIZER", isActive: true, deletedAt: null }],
    [STUDENT_ID, { id: STUDENT_ID, name: "Stu", email: "stu@nith.ac.in", role: "STUDENT", isActive: true, deletedAt: null }],
  ]);
  const clubs = new Map([
    [CLUB_ID, { id: CLUB_ID, name: "ACM", isActive: true, deletedAt: null }],
  ]);
  const events = new Map();
  const memberships = [{ userId: ORG_ID, clubId: CLUB_ID }];
  const organizerLinks = [];
  const qrSessions = [];

  const db = {
    _store: { users, clubs, events, organizerLinks, qrSessions },
    club: {
      async findUnique({ where }) {
        return clubs.get(where.id) ?? null;
      },
    },
    user: {
      async findUnique({ where }) {
        return users.get(where.id) ?? null;
      },
    },
    clubMembership: {
      async findMany({ where }) {
        assert.equal(where.memberRole, "LEAD");
        assert.equal(where.status, "ACTIVE");
        return memberships.filter((m) => m.userId === where.userId);
      },
    },
    eventOrganizer: {
      async upsert({ create }) {
        const existing = organizerLinks.find(
          (l) => l.eventId === create.eventId && l.userId === create.userId
        );
        if (existing) return existing;
        const row = { ...create, createdAt: new Date(T0) };
        organizerLinks.push(row);
        return row;
      },
      async deleteMany({ where }) {
        const before = organizerLinks.length;
        for (let i = organizerLinks.length - 1; i >= 0; i -= 1) {
          if (
            organizerLinks[i].eventId === where.eventId &&
            organizerLinks[i].userId === where.userId
          ) {
            organizerLinks.splice(i, 1);
          }
        }
        return { count: before - organizerLinks.length };
      },
    },
    qrSession: {
      async updateMany({ where, data }) {
        let count = 0;
        for (const s of qrSessions) {
          if (s.eventId === where.eventId && s.revokedAt === null) {
            Object.assign(s, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    event: {
      async findUnique({ where, select }) {
        const ev = events.get(where.id);
        if (!ev) return null;
        const out = { ...ev };
        if (select?.organizers) {
          const uid = select.organizers.where.userId;
          out.organizers = organizerLinks.filter(
            (l) => l.eventId === ev.id && l.userId === uid
          );
        }
        return out;
      },
      async findMany({ where }) {
        return [...events.values()].filter((ev) => {
          if (!where?.OR) return true;
          return (
            ev.createdById === ORG_ID ||
            organizerLinks.some((l) => l.eventId === ev.id && l.userId === ORG_ID)
          );
        });
      },
      async create({ data }) {
        const row = {
          id: `10000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`,
          type: null,
          description: null,
          venue: null,
          attendanceOpensAt: null,
          attendanceClosesAt: null,
          clubId: null,
          publishedAt: null,
          cancelledAt: null,
          createdAt: new Date(T0),
          updatedAt: new Date(T0),
          ...data,
        };
        events.set(row.id, row);
        return { ...row };
      },
      async update({ where, data }) {
        const ev = events.get(where.id);
        Object.assign(ev, data, { updatedAt: new Date(T0 + 1000) });
        return { ...ev };
      },
      async updateMany({ where, data }) {
        const ev = events.get(where.id);
        if (!ev) return { count: 0 };
        const s = where.status;
        if (typeof s === "string" && ev.status !== s) return { count: 0 };
        if (s && typeof s === "object" && "not" in s && ev.status === s.not) {
          return { count: 0 };
        }
        Object.assign(ev, data, { updatedAt: new Date(T0 + 1000) });
        return { count: 1 };
      },
    },
    async $transaction(fn) {
      return fn(db);
    },
  };

  return db;
}

describe("adminEvents.validator", () => {
  it("validates create, update, and organizer assignment payloads", () => {
    const created = validateCreateEventBody({
      title: " Workshop ",
      startTime: "2026-12-21T10:00:00.000Z",
      endTime: "2026-12-21T12:00:00.000Z",
      pointTier: "small",
      clubId: CLUB_ID,
    });
    assert.equal(created.title, "Workshop");
    assert.equal(created.pointTier, "SMALL");

    assert.throws(
      () =>
        validateCreateEventBody({
          title: "Bad",
          startTime: "2026-12-21T12:00:00.000Z",
          endTime: "2026-12-21T10:00:00.000Z",
        }),
      HttpError
    );

    assert.throws(
      () => validateUpdateEventBody({ status: "PUBLISHED" }),
      HttpError
    );
    assert.throws(() => validateUpdateEventBody({}), HttpError);
    assert.deepEqual(validateAssignOrganizerBody({ userId: ASSIGNED_ID }), {
      userId: ASSIGNED_ID,
    });

    // Requires explicit timezone offset (Z or +/-HH:MM) and valid bounded year
    assert.throws(
      () =>
        validateCreateEventBody({
          title: "No TZ",
          startTime: "2026-12-21T10:00:00",
          endTime: "2026-12-21T12:00:00Z",
        }),
      HttpError
    );
    assert.throws(
      () =>
        validateCreateEventBody({
          title: "Huge Year",
          startTime: "200000-01-01T10:00:00Z",
          endTime: "200000-01-01T12:00:00Z",
        }),
      HttpError
    );
    assert.throws(
      () =>
        validateCreateEventBody({
          title: "Bad Calendar Date",
          startTime: "2026-02-30T10:00:00Z",
          endTime: "2026-03-01T12:00:00Z",
        }),
      HttpError
    );
    // Offset timestamps are accepted
    const offsetEvent = validateCreateEventBody({
      title: "IST Event",
      startTime: "2026-12-21T15:30:00+05:30",
      endTime: "2026-12-21T17:30:00+05:30",
    });
    assert.equal(offsetEvent.startTime.toISOString(), "2026-12-21T10:00:00.000Z");

    // Impossible attendance windows (using default startTime/endTime when omitted)
    assert.throws(
      () =>
        validateCreateEventBody({
          title: "Opens After End",
          startTime: "2026-12-21T10:00:00Z",
          endTime: "2026-12-21T12:00:00Z",
          attendanceOpensAt: "2026-12-21T13:00:00Z",
        }),
      HttpError
    );
    assert.throws(
      () =>
        validateCreateEventBody({
          title: "Closes Before Start",
          startTime: "2026-12-21T10:00:00Z",
          endTime: "2026-12-21T12:00:00Z",
          attendanceClosesAt: "2026-12-21T09:00:00Z",
        }),
      HttpError
    );
    assert.throws(
      () =>
        validateCreateEventBody({
          title: "Zero Window",
          startTime: "2026-12-21T10:00:00Z",
          endTime: "2026-12-21T12:00:00Z",
          attendanceOpensAt: "2026-12-21T10:30:00Z",
          attendanceClosesAt: "2026-12-21T10:30:00Z",
        }),
      HttpError
    );
  });
});

describe("adminEvents.service", () => {
  it("creates draft events, enforces organizer permissions, publishes, and cancels with QR revocation", async () => {
    const db = makeAdminEventsDb();
    let clockMs = T0;
    const service = createAdminEventsService({
      getDb: async () => db,
      now: () => new Date(clockMs),
    });

    const org = { id: ORG_ID, role: "ORGANIZER" };
    const student = { id: STUDENT_ID, role: "STUDENT" };
    const assigned = { id: ASSIGNED_ID, role: "ORGANIZER" };

    await assert.rejects(
      service.createEvent(
        validateCreateEventBody({
          title: "Hack",
          startTime: "2026-12-21T10:00:00.000Z",
          endTime: "2026-12-21T12:00:00.000Z",
        }),
        student
      ),
      (e) => e instanceof HttpError && e.statusCode === 403
    );

    const { event: created } = await service.createEvent(
      validateCreateEventBody({
        title: "Hack",
        startTime: "2026-12-21T10:00:00.000Z",
        endTime: "2026-12-21T12:00:00.000Z",
        pointTier: "standard",
      }),
      org
    );
    assert.equal(created.status, "draft");

    // Assigned organizer cannot edit before assignment
    await assert.rejects(
      service.updateEvent(created.id, { title: "Hijack" }, assigned),
      (e) => e instanceof HttpError && e.statusCode === 403
    );

    // Assign helper organizer -> now allowed to edit title & publish, but NOT pointTier or cancel
    await service.assignOrganizer(created.id, ASSIGNED_ID, org);
    const { event: updated } = await service.updateEvent(
      created.id,
      { title: "Hack 2.0" },
      assigned
    );
    assert.equal(updated.title, "Hack 2.0");
    await assert.rejects(
      service.updateEvent(created.id, { pointTier: "FLAGSHIP" }, assigned),
      (e) => e instanceof HttpError && e.statusCode === 403
    );
    const { event: tierUpdated } = await service.updateEvent(
      created.id,
      { pointTier: "FLAGSHIP" },
      org
    );
    assert.equal(tierUpdated.pointTier, "flagship");

    clockMs += 5000;
    const { event: published } = await service.publishEvent(created.id, org);
    assert.equal(published.status, "published");
    assert.ok(published.publishedAt);

    // Simulate active QR session and verify cancelEvent revokes it
    db._store.qrSessions.push({
      id: "qr-1",
      eventId: created.id,
      revokedAt: null,
      revokedById: null,
    });
    // Assigned helper cannot cancel event (only creator or admin)
    await assert.rejects(
      service.cancelEvent(created.id, assigned),
      (e) => e instanceof HttpError && e.statusCode === 403
    );
    clockMs += 5000;
    const { event: cancelled } = await service.cancelEvent(created.id, {
      id: ADMIN_ID,
      role: "ADMIN",
    });
    assert.equal(cancelled.status, "cancelled");
    assert.ok(db._store.qrSessions[0].revokedAt);

    // Cancelled events cannot be edited or published
    await assert.rejects(
      service.updateEvent(created.id, { title: "After cancel" }, org),
      (e) => e instanceof HttpError && e.statusCode === 409
    );
    await assert.rejects(
      service.publishEvent(created.id, org),
      (e) => e instanceof HttpError && e.statusCode === 409
    );

    const row = [...db._store.events.values()][0];
    row.club = { id: "club-1", name: "Robotics Club", isActive: true };
    row._count = { attendances: 62 };
    const listed = await service.listManageableEvents(org);
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].attendanceCount, 62);
    assert.deepEqual(listed.items[0].club, { id: "club-1", name: "Robotics Club" });
  });

  it("adminEvents.controller handles create and status codes", async () => {
    const controller = createAdminEventsController({
      async listManageableEvents() {
        return { items: [] };
      },
      async createEvent(input) {
        return { event: input };
      },
      async updateEvent() {
        return {};
      },
      async publishEvent() {
        return {};
      },
      async cancelEvent() {
        return {};
      },
      async assignOrganizer() {
        return {};
      },
      async removeOrganizer() {
        return {};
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

    await controller.create(
      {
        user: { id: ORG_ID, role: "ORGANIZER" },
        body: {
          title: "Meetup",
          startTime: "2026-12-21T10:00:00.000Z",
          endTime: "2026-12-21T11:00:00.000Z",
        },
      },
      res,
      () => {}
    );
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
  });
  describe("hardening", () => {
    const org = { id: ORG_ID, role: "ORGANIZER" };
    const assigned = { id: ASSIGNED_ID, role: "ORGANIZER" };
    const admin = { id: ADMIN_ID, role: "ADMIN" };

    async function setup() {
      const db = makeAdminEventsDb();
      const service = createAdminEventsService({
        getDb: async () => db,
        now: () => new Date(T0),
      });
      const { event } = await service.createEvent(
        validateCreateEventBody({
          title: "Talk",
          startTime: "2026-12-21T10:00:00.000Z",
          endTime: "2026-12-21T12:00:00.000Z",
        }),
        org
      );
      return { db, service, event };
    }
    const is = (code) => (e) => e instanceof HttpError && e.statusCode === code;

    it("a publish that loses the race to a cancel does not resurrect the event", async () => {
      const { db, service, event } = await setup();
      // Simulate: publish read DRAFT, then a cancel committed before its write.
      const realFind = db.event.findUnique;
      let first = true;
      db.event.findUnique = async (args) => {
        const row = await realFind(args);
        if (first && row) {
          first = false;
          db._store.events.get(event.id).status = "CANCELLED";
          return { ...row }; // stale DRAFT snapshot, as the publish saw it
        }
        return realFind(args);
      };
      await assert.rejects(service.publishEvent(event.id, org), is(409));
      assert.equal(db._store.events.get(event.id).status, "CANCELLED");
      assert.equal(db._store.events.get(event.id).publishedAt, null);
    });

    it("an edit that loses the race to a cancel is rejected, not applied", async () => {
      const { db, service, event } = await setup();
      const realFind = db.event.findUnique;
      let first = true;
      db.event.findUnique = async (args) => {
        const row = await realFind(args);
        if (first && row) {
          first = false;
          db._store.events.get(event.id).status = "CANCELLED";
          return { ...row };
        }
        return realFind(args);
      };
      await assert.rejects(service.updateEvent(event.id, { title: "Late edit" }, org), is(409));
      assert.equal(db._store.events.get(event.id).title, "Talk");
    });

    it("refuses to publish an event that has already ended", async () => {
      const { db } = await setup();
      const late = createAdminEventsService({
        getDb: async () => db,
        now: () => new Date("2026-12-22T00:00:00.000Z"),
      });
      const id = [...db._store.events.keys()][0];
      await assert.rejects(late.publishEvent(id, org), is(409));
    });

    it("publishing twice is idempotent and keeps the first publishedAt", async () => {
      const { service, event } = await setup();
      const a = await service.publishEvent(event.id, org);
      const b = await service.publishEvent(event.id, org);
      assert.equal(b.event.publishedAt, a.event.publishedAt);
      assert.equal(b.event.status, "published");
    });

    it("cancelling twice is idempotent and keeps the first cancelledAt", async () => {
      const { service, event } = await setup();
      const a = await service.cancelEvent(event.id, org);
      const b = await service.cancelEvent(event.id, admin);
      assert.equal(b.event.cancelledAt, a.event.cancelledAt);
    });

    it("cancel revokes sessions and records who revoked them", async () => {
      const { db, service, event } = await setup();
      db._store.qrSessions.push(
        { id: "s1", eventId: event.id, revokedAt: null, revokedById: null },
        { id: "s2", eventId: "other-event", revokedAt: null, revokedById: null }
      );
      await service.cancelEvent(event.id, admin);
      assert.ok(db._store.qrSessions[0].revokedAt);
      assert.equal(db._store.qrSessions[0].revokedById, ADMIN_ID);
      assert.equal(db._store.qrSessions[1].revokedAt, null);
    });

    it("an assigned organizer cannot add or remove organizers", async () => {
      const { service, event } = await setup();
      await service.assignOrganizer(event.id, ASSIGNED_ID, org);
      await assert.rejects(service.assignOrganizer(event.id, STUDENT_ID, assigned), is(403));
      await assert.rejects(service.removeOrganizer(event.id, ASSIGNED_ID, assigned), is(403));
      // creator and admin still can
      await service.removeOrganizer(event.id, ASSIGNED_ID, org);
      await service.assignOrganizer(event.id, ASSIGNED_ID, admin);
    });

    it("only organizer/admin-role users can be assigned, and not on cancelled events", async () => {
      const { service, event } = await setup();
      await assert.rejects(service.assignOrganizer(event.id, STUDENT_ID, org), is(400));
      await service.cancelEvent(event.id, org);
      await assert.rejects(service.assignOrganizer(event.id, ASSIGNED_ID, org), is(409));
    });

    it("an unrelated organizer cannot edit, publish or cancel someone else's event", async () => {
      const { service, event } = await setup();
      const other = { id: ASSIGNED_ID, role: "ORGANIZER" };
      await assert.rejects(service.updateEvent(event.id, { title: "x" }, other), is(403));
      await assert.rejects(service.publishEvent(event.id, other), is(403));
      await assert.rejects(service.cancelEvent(event.id, other), is(403));
      await assert.rejects(service.cancelEvent(event.id, undefined), is(401));
    });

    it("can move times consistently on partial updates", async () => {
      const { service, event } = await setup();
      await assert.rejects(
        service.updateEvent(event.id, { endTime: new Date("2026-12-21T09:00:00.000Z") }, org),
        is(400)
      );
      await assert.rejects(
        service.updateEvent(event.id, { startTime: new Date("2026-12-21T13:00:00.000Z") }, org),
        is(400)
      );
      await assert.rejects(
        service.updateEvent(event.id, { attendanceOpensAt: new Date("2026-12-21T12:30:00.000Z") }, org),
        is(400)
      );
      await assert.rejects(
        service.updateEvent(event.id, { attendanceClosesAt: new Date("2026-12-21T09:30:00.000Z") }, org),
        is(400)
      );
    });

    it("refuses moving a published event into the past", async () => {
      const { db, service, event } = await setup();
      await service.publishEvent(event.id, org);
      await assert.rejects(
        service.updateEvent(
          event.id,
          {
            startTime: new Date("2026-12-21T08:00:00.000Z"),
            endTime: new Date("2026-12-21T09:00:00.000Z"),
          },
          org
        ),
        is(409)
      );
      // Non-time edits remain allowed on published events
      const renamed = await service.updateEvent(event.id, { title: "Still valid" }, org);
      assert.equal(renamed.event.title, "Still valid");

      // Admin END EVENT flow: setting endTime to ~now on an ongoing published event is allowed
      const midEvent = createAdminEventsService({
        getDb: async () => db,
        now: () => new Date(T0 + 30 * 60_000),
      });
      const endNow = new Date(T0 + 30 * 60_000 - 5000);
      const ended = await midEvent.updateEvent(event.id, { endTime: endNow }, org);
      assert.equal(ended.event.endTime, endNow.toISOString());
    });

    it("cancelling an event reverses unreversed attendance and winner points once", async () => {
      const { db, service, event } = await setup();
      const createdReversals = [];
      const awards = [
        { id: "led-1", eventId: event.id, userId: STUDENT_ID, amount: 15, reason: "ATTENDANCE", reversedBy: null },
        { id: "led-2", eventId: event.id, userId: STUDENT_ID, amount: 60, reason: "WINNER_BONUS", reversedBy: null },
      ];
      db.pointsLedger = {
        async findMany() { return awards; },
        async create({ data }) {
          createdReversals.push(data);
          return { id: `rev-${createdReversals.length}`, ...data };
        },
      };
      await service.cancelEvent(event.id, org);
      await service.cancelEvent(event.id, admin);
      assert.equal(createdReversals.length, 2);
      assert.deepEqual(
        createdReversals.map((r) => [r.reversesEntryId, r.amount, r.reason]),
        [
          ["led-1", -15, "REVERSAL"],
          ["led-2", -60, "REVERSAL"],
        ]
      );
    });

    it("locks pointTier after winner results are declared", async () => {
      const { db, service, event } = await setup();
      db.pointsLedger = {
        async findFirst() { return { id: "win-1" }; },
      };
      await assert.rejects(
        service.updateEvent(event.id, { pointTier: "FLAGSHIP" }, org),
        is(409)
      );
    });

    it("END EVENT clamps attendanceClosesAt and revokes live QR sessions immediately", async () => {
      const { db, service, event } = await setup();
      await service.updateEvent(
        event.id,
        { attendanceClosesAt: new Date(T0 + 90 * 60_000) },
        org
      );
      await service.publishEvent(event.id, org);
      const qr = { id: "qr-live", eventId: event.id, revokedAt: null, expiresAt: new Date(T0 + 90 * 60_000) };
      db._store.qrSessions.push(qr);
      const mid = createAdminEventsService({ getDb: async () => db, now: () => new Date(T0 + 30 * 60_000) });
      const endNow = new Date(T0 + 30 * 60_000 - 1000);
      const res = await mid.updateEvent(event.id, { endTime: endNow }, org);
      assert.equal(res.event.attendanceClosesAt, endNow.toISOString());
      assert.ok(qr.revokedAt);
    });
  });

  it("qr.routes attaches requireAuth per route, never router-wide", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../src/routes/qr.routes.js", import.meta.url), "utf8");
    assert.doesNotMatch(src, /router\.use\(\s*requireAuth/);
    const routes = src.match(/router\.(get|post)\(/g) ?? [];
    const guarded = src.match(/requireAuth,/g) ?? [];
    assert.equal(guarded.length, routes.length);
  });
});

describe("adminEvents.service: live QR sessions follow the attendance window", () => {
  const admin = { id: ADMIN_ID, role: "ADMIN" };
  const at = (minutes) => new Date(T0 + minutes * 60_000);

  async function setup() {
    const db = makeAdminEventsDb();
    const service = createAdminEventsService({ getDb: async () => db, now: () => new Date(T0) });
    const { event } = await service.createEvent(
      validateCreateEventBody({
        title: "Window",
        startTime: at(-30).toISOString(),
        endTime: at(60).toISOString(),
      }),
      admin
    );
    const session = { id: "qr", eventId: event.id, revokedAt: null, expiresAt: at(60) };
    db._store.qrSessions.push(session);
    const update = (patch) => service.updateEvent(event.id, patch, admin);
    return { session, update };
  }

  it("extends and shortens the session with the end time", async () => {
    const { session, update } = await setup();
    await update({ endTime: at(180) });
    assert.equal(session.expiresAt.getTime(), at(180).getTime());
    await update({ endTime: at(20) });
    assert.equal(session.expiresAt.getTime(), at(20).getTime());
  });

  it("prefers attendanceClosesAt, and falls back to the end time when it is cleared", async () => {
    const { session, update } = await setup();
    await update({ attendanceClosesAt: at(10) });
    assert.equal(session.expiresAt.getTime(), at(10).getTime());
    await update({ attendanceClosesAt: null });
    assert.equal(session.expiresAt.getTime(), at(60).getTime());
  });

  it("revokes the session when the new window is already over", async () => {
    const { session, update } = await setup();
    await update({ endTime: at(-1) });
    assert.ok(session.revokedAt);
    assert.equal(session.revokedById, ADMIN_ID);
    assert.equal(session.expiresAt.getTime(), at(60).getTime());
  });

  it("leaves the session alone when the window did not change", async () => {
    const { session, update } = await setup();
    await update({ title: "Renamed" });
    assert.equal(session.revokedAt, null);
    assert.equal(session.expiresAt.getTime(), at(60).getTime());
  });
});

describe("adminEvents.service: an organizer works for their own club", () => {
  const OTHER = "66666666-6666-4666-8666-666666666666";
  const org = { id: ORG_ID, role: "ORGANIZER" };
  const admin = { id: ADMIN_ID, role: "ADMIN" };
  const input = (clubId) =>
    validateCreateEventBody({
      title: "Talk",
      startTime: "2026-12-21T10:00:00.000Z",
      endTime: "2026-12-21T12:00:00.000Z",
      ...(clubId ? { clubId } : {}),
    });
  const refused = (code) => (e) => e instanceof HttpError && e.statusCode === 403 && e.code === code;

  function setup(led = [CLUB_ID]) {
    const db = makeAdminEventsDb();
    db.club.findUnique = async () => ({ id: "any", isActive: true, deletedAt: null });
    db.clubMembership.findMany = async () => led.map((clubId) => ({ clubId }));
    return createAdminEventsService({ getDb: async () => db, now: () => new Date(T0) });
  }

  it("refuses another club on create and on edit, but not for an admin", async () => {
    const service = setup();
    await assert.rejects(service.createEvent(input(OTHER), org), refused("NOT_YOUR_CLUB"));
    const { event } = await service.createEvent(input(CLUB_ID), org);
    await assert.rejects(service.updateEvent(event.id, { clubId: OTHER }, org), refused("NOT_YOUR_CLUB"));
    await service.updateEvent(event.id, { clubId: CLUB_ID, title: "Same club" }, org);
    await service.updateEvent(event.id, { clubId: OTHER }, admin);
    await service.createEvent(input(OTHER), admin);
  });

  it("fills in the only club, and asks when there are several or none", async () => {
    const one = setup();
    const { event } = await one.createEvent(input(), org);
    assert.equal(event.clubId ?? event.club?.id, CLUB_ID);

    const two = setup([CLUB_ID, OTHER]);
    await two.createEvent(input(OTHER), org);
    await assert.rejects(two.createEvent(input(), org), (e) => e.statusCode === 400);

    await assert.rejects(setup([]).createEvent(input(CLUB_ID), org), refused("NO_CLUB"));
  });
});
