import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  counterAt,
  deriveSessionKey,
  fingerprintSessionKey,
  parsePayload,
  signCode,
  verifyCode,
  windowFor,
} from "../src/utils/qrToken.js";
import { loadQrConfig } from "../src/config/qr.config.js";
import { QR_ERROR_CODES, QrError, qrError } from "../src/utils/qrError.js";
import {
  buildCodeBundle,
  canManageEvent,
  createQrService,
} from "../src/services/qr.service.js";
import { createQrScanService } from "../src/services/qrScan.service.js";
import { createQrController } from "../src/controllers/qr.controller.js";
import {
  validateAttendanceListQuery,
  validateScanBody,
  validateUuidParam,
} from "../src/validators/qr.validator.js";
import { HttpError } from "../src/utils/httpError.js";

// ---------------------------------------------------------------- fixtures

const SECRET = "test-secret-test-secret-test-secret-1234";
const R = 20_000; // rotation
const G = 5_000; // grace
const CONFIG = loadQrConfig({
  QR_SIGNING_SECRET: SECRET,
  QR_ROTATION_SECONDS: "20",
  QR_GRACE_SECONDS: "5",
  // Most cases here scan without a device; the default is covered in qr.config tests.
  QR_REQUIRE_DEVICE_ID: "false",
});

const EVENT_ID = "11111111-1111-4111-8111-111111111111";
const ORGANIZER_ID = "22222222-2222-4222-8222-222222222222";
const STUDENT_ID = "33333333-3333-4333-8333-333333333333";
const STUDENT_2_ID = "44444444-4444-4444-8444-444444444444";
const OUTSIDER_ID = "55555555-5555-4555-8555-555555555555";
const ASSIGNED_ID = "66666666-6666-4666-8666-666666666666";
const ADMIN_ID = "77777777-7777-4777-8777-777777777777";

// 10:00:00 on a rotation boundary, so tests can reason in whole steps.
const T0 = Math.ceil(Date.parse("2026-12-21T10:00:00.000Z") / R) * R;

const organizer = { id: ORGANIZER_ID, role: "ORGANIZER" };
const admin = { id: ADMIN_ID, role: "ADMIN" };
const outsider = { id: OUTSIDER_ID, role: "STUDENT" };
const assigned = { id: ASSIGNED_ID, role: "ORGANIZER" };

function makeClock(startMs = T0) {
  const clock = { ms: startMs };
  clock.now = () => new Date(clock.ms);
  clock.advance = (ms) => {
    clock.ms += ms;
  };
  return clock;
}

/**
 * Minimal in-memory stand-in for the Prisma client, honouring only what the
 * QR services use, including the unique (eventId, userId) constraint.
 */
function makeFakeDb({ events = [], sessions = [], attendances = [] } = {}) {
  const store = {
    events: new Map(events.map((e) => [e.id, { ...e }])),
    sessions: new Map(sessions.map((s) => [s.id, { ...s }])),
    attendances: [...attendances],
    organizerLinks: new Set(), // "eventId:userId"
  };

  const eventWith = (event, select) => {
    const out = { ...event };
    const orgSelect = select?.organizers;
    if (orgSelect) {
      const uid = orgSelect.where.userId;
      out.organizers = store.organizerLinks.has(`${event.id}:${uid}`)
        ? [{ userId: uid }]
        : [];
    }
    return out;
  };

  const db = {
    _store: store,
    event: {
      async findUnique({ where, select }) {
        const event = store.events.get(where.id);
        return event ? eventWith(event, select) : null;
      },
    },
    qrSession: {
      async findUnique({ where, select }) {
        const session = store.sessions.get(where.id);
        if (!session) return null;
        const out = { ...session };
        if (select?.event) {
          const event = store.events.get(session.eventId);
          out.event = eventWith(event, select.event.select);
        }
        return out;
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const s of store.sessions.values()) {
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
        const row = { revokedAt: null, revokedById: null, createdAt: new Date(), ...data };
        store.sessions.set(row.id, row);
        return { id: row.id, eventId: row.eventId, expiresAt: row.expiresAt };
      },
    },
    attendance: {
      async findUnique({ where }) {
        const { eventId, userId } = where.eventId_userId;
        return (
          store.attendances.find((a) => a.eventId === eventId && a.userId === userId) ??
          null
        );
      },
      async create({ data }) {
        if (db._raceOnNextCreate) {
          db._raceOnNextCreate = false;
          const err = new Error("Unique constraint failed");
          err.code = "P2002";
          throw err;
        }
        const duplicate = store.attendances.some(
          (a) => a.eventId === data.eventId && a.userId === data.userId
        );
        if (duplicate) {
          const err = new Error("Unique constraint failed");
          err.code = "P2002";
          throw err;
        }
        const row = {
          id: `att-${store.attendances.length + 1}`,
          markedAt: new Date(db._clockMs ?? Date.now()),
          ...data,
        };
        store.attendances.push(row);
        return { id: row.id, eventId: row.eventId, markedAt: row.markedAt };
      },
    },
    async $transaction(fn) {
      return fn(db);
    },
  };
  return db;
}

function makeEvent(overrides = {}) {
  return {
    id: EVENT_ID,
    status: "PUBLISHED",
    createdById: ORGANIZER_ID,
    startTime: new Date(T0 - 60 * 60_000),
    endTime: new Date(T0 + 60 * 60_000),
    attendanceOpensAt: null,
    attendanceClosesAt: null,
    ...overrides,
  };
}

function setup({ eventOverrides, clock = makeClock(), onAttendanceRecorded } = {}) {
  const db = makeFakeDb({ events: [makeEvent(eventOverrides)] });
  db._clockMs = clock.ms;
  const deps = { getDb: async () => db, now: clock.now, getConfig: () => CONFIG };
  return {
    db,
    clock,
    qr: createQrService(deps),
    scanner: createQrScanService({ ...deps, onAttendanceRecorded }),
  };
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof QrError, `expected QrError, got ${err}`);
    assert.equal(err.code, code);
    return true;
  });
}

// ---------------------------------------------------------------- token module

describe("qrToken: signing and the time window", () => {
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const key = deriveSessionKey(SECRET, sessionId);
  const counter = counterAt(T0, R);
  const code = signCode(key, sessionId, counter);
  const verify = (nowMs, payload = code, secret = SECRET) =>
    verifyCode({ secret, payload, nowMs, rotationMs: R, graceMs: G });

  it("produces a compact, parseable payload", () => {
    assert.match(code, /^v1\.[0-9a-f-]{36}\.\d+\.[A-Za-z0-9_-]{22}$/);
    assert.ok(code.length < 80, "payload stays small enough for a low-density QR");
    assert.deepEqual(parsePayload(code), {
      sessionId,
      counter,
      mac: code.split(".")[3],
    });
  });

  it("accepts a code from the first millisecond of its step", () => {
    assert.equal(verify(T0).ok, true);
  });

  it("accepts it through the whole step and then through the grace period", () => {
    assert.equal(verify(T0 + R - 1).ok, true);
    assert.equal(verify(T0 + R).ok, true, "just rotated: grace starts");
    assert.equal(verify(T0 + R + G - 1).ok, true, "last millisecond of grace");
  });

  it("rejects it once the grace period is over", () => {
    const result = verify(T0 + R + G);
    assert.deepEqual(result, { ok: false, reason: "EXPIRED" });
    assert.equal(verify(T0 + 10 * R).reason, "EXPIRED");
  });

  it("rejects a code from the future", () => {
    assert.deepEqual(verify(T0 - 1), { ok: false, reason: "NOT_YET_VALID" });
  });

  it("never has more than two valid codes at one instant", () => {
    for (let t = T0; t < T0 + 6 * R; t += 997) {
      let valid = 0;
      for (let c = counterAt(t, R) - 3; c <= counterAt(t, R) + 3; c += 1) {
        if (verify(t, signCode(key, sessionId, c)).ok) valid += 1;
      }
      assert.ok(valid >= 1 && valid <= 2, `t=${t - T0}ms had ${valid} valid codes`);
    }
  });

  it("with zero grace, a rotated code is rejected immediately", () => {
    const strict = verifyCode({
      secret: SECRET,
      payload: code,
      nowMs: T0 + R,
      rotationMs: R,
      graceMs: 0,
    });
    assert.equal(strict.reason, "EXPIRED");
  });

  it("windowFor exposes the three instants", () => {
    assert.deepEqual(windowFor(counter, { rotationMs: R, graceMs: G }), {
      validFromMs: T0,
      rotatesAtMs: T0 + R,
      acceptedUntilMs: T0 + R + G,
    });
  });
});

describe("qrToken: tampering and malformed input", () => {
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const key = deriveSessionKey(SECRET, sessionId);
  const counter = counterAt(T0, R);
  const code = signCode(key, sessionId, counter);
  const [v, id, c, mac] = code.split(".");
  const verify = (payload, secret = SECRET) =>
    verifyCode({ secret, payload, nowMs: T0 + 1000, rotationMs: R, graceMs: G });

  it("rejects a changed counter, session id, or signature", () => {
    assert.equal(verify([v, id, Number(c) + 1, mac].join(".")).reason, "BAD_SIGNATURE");
    assert.equal(
      verify([v, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", c, mac].join(".")).reason,
      "BAD_SIGNATURE"
    );
    const flipped = mac.slice(0, -2) + (mac.at(-2) === "A" ? "B" : "A") + mac.at(-1);
    assert.equal(verify([v, id, c, flipped].join(".")).reason, "BAD_SIGNATURE");
  });

  it("rejects a non-canonical spelling of a valid signature", () => {
    // The last base64url character carries 4 unused bits; varying them decodes to the same bytes.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const variants = [...alphabet]
      .map((ch) => mac.slice(0, -1) + ch)
      .filter((m) => m !== mac && Buffer.from(m, "base64url").equals(Buffer.from(mac, "base64url")));
    assert.ok(variants.length > 0, "test needs at least one alias spelling");
    for (const alias of variants) {
      assert.equal(verify([v, id, c, alias].join(".")).ok, false);
    }
  });

  it("rejects a code signed with a different server secret", () => {
    assert.equal(verify(code, "another-secret-another-secret-12345678").reason, "BAD_SIGNATURE");
  });

  it("does not let one session's code be replayed as another's", () => {
    const otherId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const crossed = signCode(key, otherId, counter); // right counter, wrong session key
    assert.equal(verify(crossed).reason, "BAD_SIGNATURE");
  });

  it("rejects malformed payloads of every shape", () => {
    const bad = [
      "",
      " ",
      "hello",
      "v2." + [id, c, mac].join("."),
      [v, id, c].join("."),
      [v, id, c, mac, "extra"].join("."),
      [v, "not-a-uuid", c, mac].join("."),
      [v, id, "-1", mac].join("."),
      [v, id, "1".repeat(16), mac].join("."),
      [v, id, c, mac.slice(1)].join("."),
      code + "\n",
      "x".repeat(500),
      null,
      undefined,
      42,
      {},
      [],
    ];
    for (const payload of bad) {
      assert.equal(verify(payload).reason, "MALFORMED", `payload: ${JSON.stringify(payload)}`);
    }
  });

  it("stores only a one-way fingerprint of the key", () => {
    const fingerprint = fingerprintSessionKey(key);
    assert.match(fingerprint, /^[0-9a-f]{64}$/);
    assert.notEqual(fingerprint, key.toString("hex"));
    assert.notEqual(
      fingerprint,
      fingerprintSessionKey(deriveSessionKey(SECRET, "cccccccc-cccc-4ccc-8ccc-cccccccccccc"))
    );
  });
});

describe("qr.config", () => {
  const base = { QR_SIGNING_SECRET: SECRET };

  it("applies defaults", () => {
    const cfg = loadQrConfig(base);
    assert.equal(cfg.rotationSeconds, 10);
    assert.equal(cfg.graceSeconds, 5);
    assert.equal(cfg.rotationMs, 10_000);
    assert.equal(cfg.graceMs, 5_000);
    assert.equal(cfg.requireDeviceId, true);
    assert.equal(loadQrConfig({ ...base, QR_REQUIRE_DEVICE_ID: "false" }).requireDeviceId, false);
  });

  it("accepts overrides", () => {
    const cfg = loadQrConfig({ ...base, QR_ROTATION_SECONDS: "30", QR_GRACE_SECONDS: "10" });
    assert.equal(cfg.rotationMs, 30_000);
    assert.equal(cfg.graceMs, 10_000);
  });

  it("refuses a missing or short secret", () => {
    assert.throws(() => loadQrConfig({}), /QR_SIGNING_SECRET/);
    assert.throws(() => loadQrConfig({ QR_SIGNING_SECRET: "" }), /QR_SIGNING_SECRET/);
    assert.throws(() => loadQrConfig({ QR_SIGNING_SECRET: "short" }), /QR_SIGNING_SECRET/);
  });

  it("refuses bad timing values", () => {
    assert.throws(() => loadQrConfig({ ...base, QR_ROTATION_SECONDS: "4" }), /between 5 and 300/);
    assert.throws(() => loadQrConfig({ ...base, QR_ROTATION_SECONDS: "301" }), /between 5 and 300/);
    assert.throws(() => loadQrConfig({ ...base, QR_ROTATION_SECONDS: "abc" }), /whole number/);
    assert.throws(() => loadQrConfig({ ...base, QR_GRACE_SECONDS: "-1" }), /whole number/);
    assert.throws(
      () => loadQrConfig({ ...base, QR_ROTATION_SECONDS: "10", QR_GRACE_SECONDS: "11" }),
      /must not exceed/
    );
  });

  it("allows grace to be zero or equal to the rotation", () => {
    assert.equal(loadQrConfig({ ...base, QR_GRACE_SECONDS: "0" }).graceMs, 0);
    assert.equal(
      loadQrConfig({ ...base, QR_ROTATION_SECONDS: "10", QR_GRACE_SECONDS: "10" }).graceMs,
      10_000
    );
  });
});

// ---------------------------------------------------------------- presenter service

describe("qr.service: starting a session", () => {
  it("creates a session that lasts until attendance closes and returns a usable code", async () => {
    const { qr, db } = setup();
    const out = await qr.startSession(EVENT_ID, organizer);

    const row = db._store.sessions.get(out.session.id);
    assert.equal(row.expiresAt.getTime(), T0 + 60 * 60_000, "ends with the event");
    assert.equal(row.createdById, ORGANIZER_ID);
    assert.match(row.tokenHash, /^[0-9a-f]{64}$/);
    assert.equal(
      row.tokenHash,
      fingerprintSessionKey(deriveSessionKey(SECRET, out.session.id))
    );

    const check = verifyCode({
      secret: SECRET,
      payload: out.code.payload,
      nowMs: T0,
      rotationMs: R,
      graceMs: G,
    });
    assert.equal(check.ok, true);
    assert.equal(out.rotationSeconds, 20);
    assert.equal(out.graceSeconds, 5);
  });

  it("uses attendanceClosesAt when it is set", async () => {
    const closes = new Date(T0 + 30 * 60_000);
    const { qr, db } = setup({ eventOverrides: { attendanceClosesAt: closes } });
    const out = await qr.startSession(EVENT_ID, organizer);
    assert.equal(db._store.sessions.get(out.session.id).expiresAt.getTime(), closes.getTime());
  });

  it("revokes the previous active session so only one stays live", async () => {
    const { qr, db } = setup();
    const first = await qr.startSession(EVENT_ID, organizer);
    const second = await qr.startSession(EVENT_ID, organizer);

    assert.notEqual(first.session.id, second.session.id);
    assert.ok(db._store.sessions.get(first.session.id).revokedAt);
    assert.equal(db._store.sessions.get(first.session.id).revokedById, ORGANIZER_ID);
    assert.equal(db._store.sessions.get(second.session.id).revokedAt, null);
  });

  it("allows the creator, an assigned organizer and an admin, but nobody else", async () => {
    const { qr, db } = setup();
    db._store.organizerLinks.add(`${EVENT_ID}:${ASSIGNED_ID}`);

    await qr.startSession(EVENT_ID, organizer);
    await qr.startSession(EVENT_ID, assigned);
    await qr.startSession(EVENT_ID, admin);
    await rejectsWith(qr.startSession(EVENT_ID, outsider), "FORBIDDEN");
  });

  it("refuses unknown, draft, cancelled and already-closed events", async () => {
    await rejectsWith(
      setup().qr.startSession("99999999-9999-4999-8999-999999999999", organizer),
      "EVENT_NOT_FOUND"
    );
    await rejectsWith(
      setup({ eventOverrides: { status: "DRAFT" } }).qr.startSession(EVENT_ID, organizer),
      "EVENT_NOT_PUBLISHED"
    );
    await rejectsWith(
      setup({ eventOverrides: { status: "CANCELLED" } }).qr.startSession(EVENT_ID, organizer),
      "EVENT_CANCELLED"
    );
    await rejectsWith(
      setup({ eventOverrides: { endTime: new Date(T0 - 1) } }).qr.startSession(EVENT_ID, organizer),
      "ATTENDANCE_CLOSED"
    );
  });

  it("requires a signed-in user", async () => {
    await rejectsWith(setup().qr.startSession(EVENT_ID, undefined), "UNAUTHENTICATED");
    await rejectsWith(setup().qr.startSession(EVENT_ID, {}), "UNAUTHENTICATED");
  });

  it("canManageEvent covers the three roles", () => {
    assert.equal(canManageEvent({ id: "x", role: "admin" }, { createdById: "y" }), true);
    const org = { id: "x", role: "ORGANIZER" };
    assert.equal(canManageEvent(org, { createdById: "x" }), true);
    assert.equal(canManageEvent(org, { createdById: "y", organizers: [{}] }), true);
    assert.equal(canManageEvent(org, { createdById: "y", organizers: [] }), false);

    // A demoted creator or assigned organizer loses access.
    const demoted = { id: "x", role: "STUDENT" };
    assert.equal(canManageEvent(demoted, { createdById: "x" }), false);
    assert.equal(canManageEvent(demoted, { createdById: "y", organizers: [{}] }), false);
  });
});

describe("qr.service: the presenter's rotating code", () => {
  it("returns the same code within a step and a new one at the boundary", async () => {
    const { qr, clock } = setup();
    const { session } = await qr.startSession(EVENT_ID, organizer);

    const a = await qr.getCurrentCode(session.id, organizer);
    clock.advance(R - 1);
    const b = await qr.getCurrentCode(session.id, organizer);
    assert.equal(a.code.payload, b.code.payload, "stable inside one step");

    clock.advance(1);
    const c = await qr.getCurrentCode(session.id, organizer);
    assert.notEqual(c.code.payload, a.code.payload, "changes at the boundary");
    assert.equal(c.code.payload, a.next.payload, "the prefetched next code is exactly what appears");
  });

  it("tells the screen how long to wait using server time", async () => {
    const { qr, clock } = setup();
    const { session } = await qr.startSession(EVENT_ID, organizer);

    clock.advance(7_500);
    const out = await qr.getCurrentCode(session.id, organizer);
    assert.equal(out.refreshInMs, R - 7_500);
    assert.equal(out.serverTime, new Date(clock.ms).toISOString());
    assert.equal(out.code.rotatesAt, new Date(T0 + R).toISOString());
    assert.equal(out.code.acceptedUntil, new Date(T0 + R + G).toISOString());
    assert.equal(out.next.validFrom, out.code.rotatesAt, "next begins exactly when this rotates");
  });

  it("omits `next` when it would start after the session ends", () => {
    const session = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", eventId: EVENT_ID, expiresAt: new Date(T0 + R - 1) };
    assert.equal(buildCodeBundle(session, CONFIG, new Date(T0)).next, null);
  });

  it("refuses revoked, ended, unknown and unauthorized requests", async () => {
    const { qr, clock, db } = setup();
    const { session } = await qr.startSession(EVENT_ID, organizer);

    await rejectsWith(qr.getCurrentCode(session.id, outsider), "FORBIDDEN");
    await rejectsWith(
      qr.getCurrentCode("88888888-8888-4888-8888-888888888888", organizer),
      "QR_SESSION_NOT_FOUND"
    );

    await qr.revokeSession(session.id, organizer);
    await rejectsWith(qr.getCurrentCode(session.id, organizer), "QR_SESSION_REVOKED");

    const fresh = await qr.startSession(EVENT_ID, organizer);
    clock.advance(2 * 60 * 60_000);
    await rejectsWith(qr.getCurrentCode(fresh.session.id, organizer), "QR_SESSION_EXPIRED");
    assert.ok(db._store.sessions.size >= 2);
  });

  it("revoke records who and when, and is idempotent", async () => {
    const { qr, clock, db } = setup();
    const { session } = await qr.startSession(EVENT_ID, organizer);

    clock.advance(1000);
    const first = await qr.revokeSession(session.id, admin);
    assert.equal(first.session.revokedAt, new Date(clock.ms).toISOString());
    assert.equal(db._store.sessions.get(session.id).revokedById, ADMIN_ID);

    clock.advance(5000);
    const again = await qr.revokeSession(session.id, organizer);
    assert.equal(again.session.revokedAt, first.session.revokedAt, "second call changes nothing");
    assert.equal(db._store.sessions.get(session.id).revokedById, ADMIN_ID);

    await rejectsWith(qr.revokeSession(session.id, outsider), "FORBIDDEN");
  });
});

// ---------------------------------------------------------------- scanning + grace

describe("qrScan.service: the grace period", () => {
  it("accepts a scan of the code currently on screen", async () => {
    const { qr, scanner, db } = setup();
    const { code } = await qr.startSession(EVENT_ID, organizer);

    const result = await scanner.scan({ payload: code.payload, userId: STUDENT_ID });
    assert.equal(result.attendance.eventId, EVENT_ID);
    assert.equal(db._store.attendances.length, 1);
    assert.equal(db._store.attendances[0].userId, STUDENT_ID);
  });

  it("accepts the OLD code during grace, so a scan right as it rotates is not rejected", async () => {
    const { qr, scanner, clock } = setup();
    const { code: oldCode } = await qr.startSession(EVENT_ID, organizer);

    clock.advance(R + 1_000); // screen already shows the new code; student scanned the old one
    const result = await scanner.scan({ payload: oldCode.payload, userId: STUDENT_ID });
    assert.ok(result.attendance.id);
  });

  it("accepts the NEW code at the same moment too", async () => {
    const { qr, scanner, clock } = setup();
    const { session } = await qr.startSession(EVENT_ID, organizer);

    clock.advance(R + 1_000);
    const { code: newCode } = await qr.getCurrentCode(session.id, organizer);
    const result = await scanner.scan({ payload: newCode.payload, userId: STUDENT_2_ID });
    assert.ok(result.attendance.id);
  });

  it("rejects the old code from the exact end of the grace period", async () => {
    const { qr, scanner, clock } = setup();
    const { code: oldCode } = await qr.startSession(EVENT_ID, organizer);

    clock.advance(R + G - 1);
    await scanner.scan({ payload: oldCode.payload, userId: STUDENT_ID }); // last good ms

    clock.advance(1); // now == acceptedUntil
    await rejectsWith(
      scanner.scan({ payload: oldCode.payload, userId: STUDENT_2_ID }),
      "QR_CODE_EXPIRED"
    );
  });

  it("a screenshot shared later is useless once its window has passed", async () => {
    const { qr, scanner, clock } = setup();
    const { code } = await qr.startSession(EVENT_ID, organizer);
    clock.advance(10 * R);
    await rejectsWith(scanner.scan({ payload: code.payload, userId: STUDENT_ID }), "QR_CODE_EXPIRED");
  });

  it("grace never outlives the session: a code still in grace is refused once the session has ended", async () => {
    // Session (and attendance) ends exactly when the first code rotates.
    const closes = new Date(T0 + R);
    const { qr, scanner, clock } = setup({ eventOverrides: { attendanceClosesAt: closes } });
    const { code } = await qr.startSession(EVENT_ID, organizer);

    clock.advance(R + 1_000); // the code is inside its grace window...
    const stillInGrace = verifyCode({
      secret: SECRET,
      payload: code.payload,
      nowMs: clock.ms,
      rotationMs: R,
      graceMs: G,
    });
    assert.equal(stillInGrace.ok, true, "precondition: the code itself is still accepted");

    // ...but the session has ended, so the scan is refused.
    await rejectsWith(
      scanner.scan({ payload: code.payload, userId: STUDENT_ID }),
      "QR_SESSION_EXPIRED"
    );
  });
});

describe("qrScan.service: rules and error cases", () => {
  it("rejects a forged, malformed or unknown-session code with the same error", async () => {
    const { scanner, clock } = setup();
    const ghost = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const validButUnknown = signCode(deriveSessionKey(SECRET, ghost), ghost, counterAt(clock.ms, R));

    await rejectsWith(scanner.scan({ payload: "garbage", userId: STUDENT_ID }), "INVALID_QR");
    await rejectsWith(scanner.scan({ payload: validButUnknown, userId: STUDENT_ID }), "INVALID_QR");

    const forged = validButUnknown.slice(0, -3) + "AAA";
    await rejectsWith(scanner.scan({ payload: forged, userId: STUDENT_ID }), "INVALID_QR");
  });

  it("takes the student from the session, and requires one", async () => {
    const { qr, scanner } = setup();
    const { code } = await qr.startSession(EVENT_ID, organizer);
    await rejectsWith(scanner.scan({ payload: code.payload, userId: undefined }), "UNAUTHENTICATED");
    await rejectsWith(scanner.scan({ payload: code.payload, userId: "" }), "UNAUTHENTICATED");
  });

  it("returns WRONG_EVENT, and marks nothing, when the code is for another event", async () => {
    const { qr, scanner, db } = setup();
    const { code } = await qr.startSession(EVENT_ID, organizer);
    const other = "99999999-9999-4999-8999-999999999999";

    await rejectsWith(
      scanner.scan({ payload: code.payload, userId: STUDENT_ID, eventId: other }),
      "WRONG_EVENT"
    );
    assert.equal(db._store.attendances.length, 0);

    await scanner.scan({ payload: code.payload, userId: STUDENT_ID, eventId: EVENT_ID });
    assert.equal(db._store.attendances.length, 1);
  });

  it("returns ALREADY_MARKED on a repeat scan and keeps a single row", async () => {
    const { qr, scanner, db } = setup();
    const { code } = await qr.startSession(EVENT_ID, organizer);

    await scanner.scan({ payload: code.payload, userId: STUDENT_ID });
    await rejectsWith(scanner.scan({ payload: code.payload, userId: STUDENT_ID }), "ALREADY_MARKED");
    assert.equal(db._store.attendances.length, 1);
  });

  it("turns a database unique-violation race into ALREADY_MARKED", async () => {
    const { qr, scanner, db } = setup();
    const { code } = await qr.startSession(EVENT_ID, organizer);
    db._raceOnNextCreate = true; // the pre-check passed, but a parallel scan won the insert
    await rejectsWith(scanner.scan({ payload: code.payload, userId: STUDENT_ID }), "ALREADY_MARKED");
  });

  it("lets unexpected database errors through unchanged", async () => {
    const { qr, scanner, db } = setup();
    const { code } = await qr.startSession(EVENT_ID, organizer);
    db.attendance.create = async () => {
      throw new Error("connection lost");
    };
    await assert.rejects(
      scanner.scan({ payload: code.payload, userId: STUDENT_ID }),
      (err) => !(err instanceof QrError) && /connection lost/.test(err.message)
    );
  });

  it("rejects revoked sessions immediately, even inside the grace period", async () => {
    const { qr, scanner, clock } = setup();
    const { session, code } = await qr.startSession(EVENT_ID, organizer);
    await qr.revokeSession(session.id, organizer);
    clock.advance(1_000);
    await rejectsWith(scanner.scan({ payload: code.payload, userId: STUDENT_ID }), "QR_SESSION_REVOKED");
  });

  it("rejects when the event gets cancelled or unpublished after the session started", async () => {
    for (const [status, code] of [
      ["CANCELLED", "EVENT_CANCELLED"],
      ["DRAFT", "EVENT_NOT_PUBLISHED"],
    ]) {
      const { qr, scanner, db } = setup();
      const started = await qr.startSession(EVENT_ID, organizer);
      db._store.events.get(EVENT_ID).status = status;
      await rejectsWith(scanner.scan({ payload: started.code.payload, userId: STUDENT_ID }), code);
    }
  });

  it("enforces the attendance window: not open yet", async () => {
    const opens = new Date(T0 + 5 * 60_000);
    const { qr, scanner } = setup({ eventOverrides: { attendanceOpensAt: opens } });
    const { code } = await qr.startSession(EVENT_ID, organizer);
    await rejectsWith(
      scanner.scan({ payload: code.payload, userId: STUDENT_ID }),
      "ATTENDANCE_NOT_OPEN_YET"
    );
  });

  it("enforces the attendance window: closed even though the session row is still valid", async () => {
    const { qr, scanner, db, clock } = setup();
    const { session } = await qr.startSession(EVENT_ID, organizer);
    db._store.events.get(EVENT_ID).attendanceClosesAt = new Date(T0 + 10_000);
    clock.advance(15_000);
    const { code } = await qr.getCurrentCode(session.id, organizer);
    await rejectsWith(
      scanner.scan({ payload: code.payload, userId: STUDENT_ID }),
      "ATTENDANCE_CLOSED"
    );
  });

  it("runs the points hook inside the transaction with the new attendance", async () => {
    const seen = [];
    const { qr, scanner, db } = setup({
      onAttendanceRecorded: async (tx, ctx) => {
        seen.push({ sameTx: tx === db, ...ctx });
      },
    });
    const { code } = await qr.startSession(EVENT_ID, organizer);
    await scanner.scan({ payload: code.payload, userId: STUDENT_ID });

    assert.equal(seen.length, 1);
    assert.equal(seen[0].sameTx, true);
    assert.equal(seen[0].userId, STUDENT_ID);
    assert.equal(seen[0].eventId, EVENT_ID);
    assert.ok(seen[0].attendance.id);
  });

  it("does not swallow an error thrown by the points hook", async () => {
    const { qr, scanner } = setup({
      onAttendanceRecorded: async () => {
        throw new Error("points failed");
      },
    });
    const { code } = await qr.startSession(EVENT_ID, organizer);
    await assert.rejects(scanner.scan({ payload: code.payload, userId: STUDENT_ID }), /points failed/);
  });
});

// ---------------------------------------------------------------- errors + validators

describe("qrError / validators", () => {
  it("every code maps to an HTTP status and message", () => {
    for (const code of QR_ERROR_CODES) {
      const err = qrError(code);
      assert.ok(err instanceof HttpError);
      assert.equal(err.code, code);
      assert.ok(err.statusCode >= 400 && err.statusCode < 500);
      assert.ok(err.message.length > 0);
    }
    assert.throws(() => qrError("NOPE"), /Unknown QR error code/);
  });

  it("expired and revoked map to 410, duplicates and event state to 409", () => {
    assert.equal(qrError("QR_CODE_EXPIRED").statusCode, 410);
    assert.equal(qrError("QR_SESSION_REVOKED").statusCode, 410);
    assert.equal(qrError("ALREADY_MARKED").statusCode, 409);
    assert.equal(qrError("EVENT_CANCELLED").statusCode, 409);
    assert.equal(qrError("INVALID_QR").statusCode, 400);
  });

  it("validates uuid params and the scan body", () => {
    assert.equal(validateUuidParam(` ${EVENT_ID.toUpperCase()} `, "eventId"), EVENT_ID);
    assert.throws(() => validateUuidParam("nope", "eventId"), (e) => e instanceof HttpError && e.statusCode === 400);

    assert.deepEqual(validateScanBody({ payload: "  abc  " }), {
      payload: "abc",
      deviceId: null,
      eventId: null,
    });
    assert.deepEqual(
      validateScanBody({ payload: "abc", deviceId: "  dev-1234  " }),
      { payload: "abc", deviceId: "dev-1234", eventId: null }
    );
    assert.deepEqual(validateScanBody({ payload: "abc" }, "hdr-device-99"), {
      payload: "abc",
      deviceId: "hdr-device-99",
      eventId: null,
    });
    for (const bad of [undefined, null, {}, { payload: "" }, { payload: "   " }, { payload: 5 }, { payload: "x".repeat(201) }]) {
      assert.throws(() => validateScanBody(bad), (e) => e instanceof HttpError && e.statusCode === 400);
    }
    for (const badDevice of ["", "abc", "x".repeat(129), 123]) {
      assert.throws(
        () => validateScanBody({ payload: "abc", deviceId: badDevice }),
        (e) => e instanceof HttpError && e.statusCode === 400
      );
    }
  });

  it("ignores any userId a client sneaks into the scan body", () => {
    assert.deepEqual(validateScanBody({ payload: "abc", userId: OUTSIDER_ID }), {
      payload: "abc",
      deviceId: null,
      eventId: null,
    });
  });

  it("validates attendance list query parameters", () => {
    assert.deepEqual(validateAttendanceListQuery({}), {
      limit: 50,
      offset: 0,
      search: undefined,
    });
    assert.deepEqual(
      validateAttendanceListQuery({ limit: "10", offset: "20", q: " alice " }),
      { limit: 10, offset: 20, search: "alice" }
    );
    assert.throws(() => validateAttendanceListQuery({ limit: "101" }), HttpError);
    assert.throws(() => validateAttendanceListQuery({ offset: "-1" }), HttpError);
  });
});

// ---------------------------------------------------------------- controller

function makeRes() {
  const res = { headers: {}, statusCode: undefined, body: undefined };
  res.set = (k, v) => {
    res.headers[k] = v;
    return res;
  };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

describe("qr.controller", () => {
  const okService = {
    startSession: async () => ({ marker: "start" }),
    getCurrentCode: async () => ({ marker: "code" }),
    revokeSession: async () => ({ marker: "revoke" }),
  };
  const okScan = { scan: async (input) => ({ marker: "scan", input }) };
  const controller = createQrController({ qrService: okService, qrScanService: okScan });

  it("returns 201 with the success envelope and never allows caching", async () => {
    const res = makeRes();
    await controller.startSession({ user: organizer, params: { eventId: EVENT_ID } }, res, () => {});
    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.body, { success: true, data: { marker: "start" } });
    assert.equal(res.headers["Cache-Control"], "no-store");

    const res2 = makeRes();
    await controller.getCode({ user: organizer, params: { sessionId: EVENT_ID } }, res2, () => {});
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.headers["Cache-Control"], "no-store");
  });

  it("scan passes the authenticated user's id, not one from the body", async () => {
    const res = makeRes();
    await controller.scan(
      { user: { id: STUDENT_ID }, body: { payload: "abc", userId: OUTSIDER_ID } },
      res,
      () => {}
    );
    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.body.data.input, { payload: "abc", userId: STUDENT_ID });
  });

  it("answers QR errors with a stable `code`", async () => {
    const failing = createQrController({
      qrService: okService,
      qrScanService: { scan: async () => { throw qrError("QR_CODE_EXPIRED"); } },
    });
    const res = makeRes();
    await failing.scan({ user: { id: STUDENT_ID }, body: { payload: "abc" } }, res, () => {
      assert.fail("QR errors must not reach the shared error middleware");
    });
    assert.equal(res.statusCode, 410);
    assert.deepEqual(res.body, {
      success: false,
      code: "QR_CODE_EXPIRED",
      message: qrError("QR_CODE_EXPIRED").message,
    });
  });

  it("answers 401 without a signed-in user on every route", async () => {
    const calls = [
      [controller.startSession, { params: { eventId: EVENT_ID } }],
      [controller.getCode, { params: { sessionId: EVENT_ID } }],
      [controller.revokeSession, { params: { sessionId: EVENT_ID } }],
      [controller.scan, { body: { payload: "abc" } }],
    ];
    for (const [handler, req] of calls) {
      const res = makeRes();
      await handler(req, res, () => assert.fail("should answer directly"));
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.code, "UNAUTHENTICATED");
    }
  });

  it("hands validation and unexpected errors to the shared middleware", async () => {
    let received;
    await controller.getCode({ user: organizer, params: { sessionId: "nope" } }, makeRes(), (e) => (received = e));
    assert.ok(received instanceof HttpError);
    assert.equal(received.statusCode, 400);

    const boom = new Error("db down");
    const broken = createQrController({
      qrService: { ...okService, getCurrentCode: async () => { throw boom; } },
      qrScanService: okScan,
    });
    received = undefined;
    await broken.getCode({ user: organizer, params: { sessionId: EVENT_ID } }, makeRes(), (e) => (received = e));
    assert.equal(received, boom);
  });

  it("renderQr converts QR strings to visual SVG and JSON dataUri", async () => {
    const { generateQrMatrix, renderQrSvg, renderQrSvgDataUri } = await import(
      "../src/utils/qrSvg.js"
    );

    const payload = `v1.${EVENT_ID}.88200.AbCdEfGhIjKlMnOpQrStUv`;
    const matrix = generateQrMatrix(payload);
    assert.ok(matrix.length >= 29);
    assert.equal(matrix.length, matrix[0].length);

    const svg = renderQrSvg(payload, { size: 300 });
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.includes('width="300"'));
    assert.ok(svg.includes("<path "));

    const uri = renderQrSvgDataUri(payload);
    assert.ok(uri.startsWith("data:image/svg+xml;base64,"));

    const svgRes = makeRes();
    let sentBody = null;
    svgRes.send = (b) => {
      sentBody = b;
      return svgRes;
    };
    await controller.renderQr(
      { user: organizer, query: { text: payload, size: "200" } },
      svgRes,
      () => assert.fail("should not error")
    );
    assert.equal(svgRes.statusCode, 200);
    assert.equal(svgRes.headers["Content-Type"], "image/svg+xml; charset=utf-8");
    assert.ok(sentBody.startsWith("<svg "));

    const jsonRes = makeRes();
    await controller.renderQr(
      { user: organizer, query: { text: payload, format: "json" } },
      jsonRes,
      () => assert.fail("should not error")
    );
    assert.equal(jsonRes.statusCode, 200);
    assert.equal(jsonRes.body.success, true);
    assert.ok(jsonRes.body.data.dataUri.startsWith("data:image/svg+xml;base64,"));
  });
});
