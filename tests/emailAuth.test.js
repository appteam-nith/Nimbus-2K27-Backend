import { issueDeviceToken, isDeviceTokenValid } from "../src/utils/deviceToken.js";
import { validateVerifyEmailBody } from "../src/validators/auth.validator.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { hashPassword, verifyPassword } from "../src/utils/password.js";
import { loadAuthConfig } from "../src/config/auth.config.js";
import { createAuthService } from "../src/services/auth.service.js";
import { createAuthController } from "../src/controllers/auth.controller.js";
import {
  validateEmailLoginBody,
  validateRegisterBody,
} from "../src/validators/auth.validator.js";
import { HttpError } from "../src/utils/httpError.js";
import { verifyAccessToken } from "../src/utils/jwt.js";

const T0 = new Date("2026-12-22T10:00:00.000Z");
const ADMIN_EMAIL = "points.admin@example.com";
const CONFIG = loadAuthConfig({
  JWT_ACCESS_SECRET: "x".repeat(40),
  POINTS_ADMIN_EMAIL: ADMIN_EMAIL,
  ADMIN_EMAIL: "Owner@Example.com",
});

function makeDb() {
  const users = [];
  const refreshTokens = [];
  const db = {
    _users: users,
    _refreshTokens: refreshTokens,
    async $transaction(fn) {
      return fn(db);
    },
    user: {
      async findUnique({ where }) {
        const u = users.find((x) =>
          where.email
            ? x.email === where.email
            : where.googleSub
              ? x.googleSub === where.googleSub
              : x.id === where.id
        );
        return u ? { ...u } : null;
      },
      async create({ data }) {
        if (users.some((u) => u.email === data.email)) {
          const e = new Error("unique");
          e.code = "P2002";
          throw e;
        }
        const row = {
          id: `00000000-0000-4000-8000-${String(users.length + 1).padStart(12, "0")}`,
          googleSub: null,
          pictureUrl: null,
          tokenVersion: 0,
          deletedAt: null,
          lastLoginAt: null,
          ...data,
        };
        users.push(row);
        return { ...row };
      },
      async update({ where, data }) {
        const u = users.find((x) => x.id === where.id);
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === "object" && "increment" in v) {
            u[k] = (u[k] ?? 0) + v.increment;
          } else {
            u[k] = v;
          }
        }
        return { ...u };
      },
    },
    emailCode: (() => {
      const rows = new Map();
      const key = (r) => `${r.userId}:${r.purpose}`;
      const matchDate = (val, cond) => {
        if (!cond) return true;
        if (cond.gt !== undefined && !(val > cond.gt)) return false;
        if (cond.lte !== undefined && !(val <= cond.lte)) return false;
        return true;
      };
      const matches = (r, w) =>
        r &&
        matchDate(r.expiresAt, w.expiresAt) &&
        matchDate(r.windowStartedAt, w.windowStartedAt) &&
        matchDate(r.sentAt, w.sentAt) &&
        (!w.attempts || r.attempts < w.attempts.lt) &&
        (!w.sendsInWindow || r.sendsInWindow < w.sendsInWindow.lt) &&
        (!w.codeHash || r.codeHash === w.codeHash);
      return {
        async findUnique({ where }) {
          const r = rows.get(key(where.userId_purpose));
          return r ? { ...r } : null;
        },
        async create({ data }) {
          const k = key(data);
          if (rows.has(k)) {
            const e = new Error("unique");
            e.code = "P2002";
            throw e;
          }
          rows.set(k, { ...data });
          return { ...data };
        },
        async upsert({ where, create, update }) {
          const k = key(where.userId_purpose);
          rows.set(k, rows.has(k) ? { ...rows.get(k), ...update } : create);
        },
        async updateMany({ where, data }) {
          const r = rows.get(key(where));
          if (!matches(r, where)) return { count: 0 };
          for (const [k, v] of Object.entries(data)) {
            if (v && typeof v === "object" && "increment" in v) {
              r[k] = (r[k] ?? 0) + v.increment;
            } else {
              r[k] = v;
            }
          }
          return { count: 1 };
        },
        async deleteMany({ where }) {
          const r = rows.get(key(where));
          if (!matches(r, where)) return { count: 0 };
          rows.delete(key(where));
          return { count: 1 };
        },
      };
    })(),
    pointsLedger: { createMany: async () => ({ count: 1 }) },
    refreshToken: {
      async updateMany() {
       return { count: 0 };
     },
     async create({ data }) {
       refreshTokens.push(data);
       return data;
     },
      
    },
  };
  return db;
}

function makeService(db = makeDb(), config = CONFIG, sent = []) {
  return createAuthService({
    getDb: async () => db,
    now: () => T0,
    getConfig: () => config,
    sendCode: async (mail) => sent.push(mail),
  });
}

/** Register, then confirm the emailed code. */
async function signUp(service, sent, input) {
  await service.registerWithEmail(input);
  return service.verifyEmail({ email: input.email, password: input.password, code: sent.at(-1).code });
}

const is = (status, code) => (e) =>
  e instanceof HttpError && e.statusCode === status && (code === undefined || e.code === code);

describe("password hashing", () => {
  it("round-trips, salts every hash, and never stores the password", async () => {
    const h1 = await hashPassword("correct horse battery");
    const h2 = await hashPassword("correct horse battery");
    assert.notEqual(h1, h2);
    assert.ok(h1.startsWith("scrypt$"));
    assert.ok(!h1.includes("correct horse"));
    assert.equal(await verifyPassword("correct horse battery", h1), true);
    assert.equal(await verifyPassword("correct horse batterY", h1), false);
  });

  it("returns false (never throws) for malformed or hostile stored hashes", async () => {
    for (const bad of [null, undefined, "", "plain", "scrypt$1$2", "scrypt$abc$8$1$AA$BB", "scrypt$99999999999$8$1$AA$BB", "bcrypt$a$b$c$d$e"]) {
      assert.equal(await verifyPassword("whatever", bad), false);
    }
  });
});

describe("reserved admin emails (config)", () => {
  it("collects POINTS_ADMIN_EMAIL and ADMIN_EMAIL, lower-cased, ignoring blanks", () => {
    assert.deepEqual(CONFIG.reservedEmails, [ADMIN_EMAIL, "owner@example.com"]);
    assert.deepEqual(loadAuthConfig({ NODE_ENV: "test" }).reservedEmails, []);
    assert.deepEqual(loadAuthConfig({ NODE_ENV: "test", ADMIN_EMAIL: "  " }).reservedEmails, []);
  });
});

describe("email auth validators", () => {
  it("normalises email and enforces password rules", () => {
    const ok = validateRegisterBody({ email: " Sita@Example.COM ", password: "longenough1", name: " Sita " });
    assert.deepEqual(ok, { email: "sita@example.com", password: "longenough1", name: "Sita" });

    for (const body of [
      null, {}, { email: "nope", password: "longenough1", name: "A" },
      { email: "a@b.co", password: "short", name: "A" },
      { email: "a@b.co", password: " ".repeat(10), name: "A" },
      { email: "a@b.co", password: "x".repeat(129), name: "A" },
      { email: "a@b.co", password: "longenough1", name: "  " },
      { email: "a@b.co", password: 12345678, name: "A" },
    ]) {
      assert.throws(() => validateRegisterBody(body), HttpError);
    }

    assert.deepEqual(validateEmailLoginBody({ email: "A@B.co", password: "x" }), { email: "a@b.co", password: "x", loginAs: "student" });
    assert.equal(validateEmailLoginBody({ email: "a@b.co", password: "x", loginAs: " Admin " }).loginAs, "admin");
    assert.throws(() => validateEmailLoginBody({ email: "a@b.co", password: "x", loginAs: "root" }), HttpError);
    assert.throws(() => validateEmailLoginBody({ email: "a@b.co", password: "x", loginAs: 5 }), HttpError);
    assert.throws(() => validateEmailLoginBody({ email: "a@b.co", password: "" }), HttpError);
  });
});

describe("auth.service: email register + login", () => {
  it("registers a pending STUDENT and issues tokens only after the code is confirmed", async () => {
    const db = makeDb();
    const sent = [];
    const service = makeService(db, CONFIG, sent);
    const input = { email: "sita@example.com", password: "longenough1", name: "Sita" };
    const pending = await service.registerWithEmail(input);

    assert.equal(pending.verificationRequired, true);
    assert.ok(!("accessToken" in pending));
    assert.equal(db._refreshTokens.length, 0);
    assert.ok(db._users[0].passwordHash.startsWith("scrypt$"));
    await assert.rejects(service.loginWithEmail(input), is(403, "EMAIL_NOT_VERIFIED"));

    const out = await service.verifyEmail({ ...input, code: sent[0].code });
    assert.equal(out.user.emailVerified, true);
    const verified = verifyAccessToken(out.accessToken, { secret: CONFIG.accessSecret, issuer: CONFIG.issuer, nowMs: T0.getTime() });
    assert.equal(verified.payload.sub, db._users[0].id);
  });

  it("limits guesses per code", async () => {
    const sent = [];
    const service = makeService(makeDb(), CONFIG, sent);
    const input = { email: "a@b.co", password: "longenough1", name: "A" };
    await service.registerWithEmail(input);
    const code = sent[0].code;
    const wrongCode = code === "AAAAAAAA" ? "BBBBBBBB" : "AAAAAAAA";
    for (let i = 0; i < 5; i++) {
      await assert.rejects(service.verifyEmail({ ...input, code: wrongCode }), is(400, "INVALID_CODE"));
    }
    await assert.rejects(service.verifyEmail({ ...input, code }), is(400, "INVALID_CODE"));
  });

  it("rejects a duplicate of a verified email with 409", async () => {
    const sent = [];
    const service = makeService(makeDb(), CONFIG, sent);
    await signUp(service, sent, { email: "a@b.co", password: "longenough1", name: "A" });
    await assert.rejects(
      service.registerWithEmail({ email: "a@b.co", password: "otherpass12", name: "B" }),
      is(409, "EMAIL_ALREADY_REGISTERED")
    );
  });

  it("refuses to self-register a reserved admin email, so nobody can claim it first", async () => {
    const db = makeDb();
    for (const email of [ADMIN_EMAIL, "owner@example.com"]) {
      await assert.rejects(
        makeService(db).registerWithEmail({ email, password: "longenough1", name: "Mallory" }),
        is(403, "RESERVED_EMAIL")
      );
    }
    assert.equal(db._users.length, 0);
  });

  it("an ORGANIZER can use loginAs=admin and gets the club they lead", async () => {
    const db = makeDb();
    const sent = [];
    const service = makeService(db, CONFIG, sent);
    await signUp(service, sent, { email: "org@b.co", password: "longenough1", name: "O" });
    db._users[0].role = "ORGANIZER";
    db._users[0].memberships = [{ club: { id: "club-1", name: "Robotics Club" } }];
    const out = await service.loginWithEmail({ email: "org@b.co", password: "longenough1", loginAs: "admin" });
    assert.equal(out.user.redirectTo, "admin_dashboard");
    assert.deepEqual(out.user.club, { id: "club-1", name: "Robotics Club" });
  });

  it("admin login: an ADMIN with a password can use loginAs=admin; a student cannot", async () => {
    const db = makeDb();
    const sent = [];
    const service = makeService(db, CONFIG, sent);
    await signUp(service, sent, { email: "stu@b.co", password: "longenough1", name: "S" });
    await assert.rejects(
      service.loginWithEmail({ email: "stu@b.co", password: "longenough1", loginAs: "admin" }),
      is(403, "ADMIN_ACCESS_DENIED")
    );
    db._users[0].role = "ADMIN";
    const out = await service.loginWithEmail({ email: "stu@b.co", password: "longenough1", loginAs: "admin" });
    assert.equal(out.user.redirectTo, "admin_dashboard");
    // wrong password is still a 401 before any role information is revealed
    db._users[0].role = "STUDENT";
    await assert.rejects(
      service.loginWithEmail({ email: "stu@b.co", password: "wrongwrong1", loginAs: "admin" }),
      is(401, "INVALID_CREDENTIALS")
    );
  });

  it("linking Google to an unverified email account drops the password set at sign-up", async () => {
    const db = makeDb();
    const service = createAuthService({
      sendCode: async () => {},
      getDb: async () => db,
      now: () => T0,
      getConfig: () => loadAuthConfig({ JWT_ACCESS_SECRET: "x".repeat(40), GOOGLE_CLIENT_IDS: "cid" }),
      verifyGoogleToken: async () => ({
        ok: true,
        claims: { googleSub: "g-sub", email: "victim@b.co", emailVerified: true, name: "Victim", pictureUrl: null },
      }),
    });
    // attacker pre-registers the victim's address with their own password
    await service.registerWithEmail({ email: "victim@b.co", password: "attacker-pass1", name: "Attacker" });
    assert.ok(db._users[0].passwordHash);
    // the real owner later signs in with Google; the account is linked
    db.user.findUnique = (orig => async (args) => {
      if (args.where.googleSub) return null;
      return orig(args);
    })(db.user.findUnique);
    let revocations = 0;
    db.refreshToken.updateMany = async () => ({ count: ++revocations });
    await service.loginWithGoogle({ idToken: "t" });
    assert.equal(db._users[0].googleSub, "g-sub");
    assert.equal(db._users[0].passwordHash, null, "attacker password must not survive");
    assert.equal(revocations, 1, "earlier sessions must be revoked");
  });

  it("enforces ALLOWED_EMAIL_DOMAINS when configured", async () => {
    const config = loadAuthConfig({ JWT_ACCESS_SECRET: "x".repeat(40), ALLOWED_EMAIL_DOMAINS: "nith.ac.in" });
    const service = makeService(makeDb(), config);
    await assert.rejects(service.registerWithEmail({ email: "a@gmail.com", password: "longenough1", name: "A" }), is(403, "DISALLOWED_EMAIL_DOMAIN"));
    await service.registerWithEmail({ email: "a@nith.ac.in", password: "longenough1", name: "A" });
  });

  it("logs in with the right password and gives the SAME generic error for unknown email and wrong password", async () => {
    const db = makeDb();
    const sent = [];
    const service = makeService(db, CONFIG, sent);
    await signUp(service, sent, { email: "a@b.co", password: "longenough1", name: "A" });

    const ok = await service.loginWithEmail({ email: "a@b.co", password: "longenough1" });
    assert.equal(ok.isNewUser, false);
    assert.equal(db._users[0].lastLoginAt.toISOString(), T0.toISOString());
    assert.equal(db._refreshTokens.length, 2);

    const wrong = await service.loginWithEmail({ email: "a@b.co", password: "WRONGwrong1" }).catch((e) => e);
    const unknown = await service.loginWithEmail({ email: "nobody@b.co", password: "longenough1" }).catch((e) => e);
    for (const e of [wrong, unknown]) {
      assert.ok(is(401, "INVALID_CREDENTIALS")(e));
      assert.equal(e.message, "Invalid email or password");
    }
  });

  it("does not let a Google-only or passwordless account log in by email", async () => {
    const db = makeDb();
    db._users.push({ id: "00000000-0000-4000-8000-0000000000aa", email: "g@b.co", googleSub: "sub", passwordHash: null, isActive: true, deletedAt: null, role: "STUDENT" });
    await assert.rejects(makeService(db).loginWithEmail({ email: "g@b.co", password: "anything123" }), is(401, "INVALID_CREDENTIALS"));
  });

  it("blocks inactive accounts only after the password is proven", async () => {
    const db = makeDb();
    const sent = [];
    const service = makeService(db, CONFIG, sent);
    await signUp(service, sent, { email: "a@b.co", password: "longenough1", name: "A" });
    db._users[0].isActive = false;
    await assert.rejects(service.loginWithEmail({ email: "a@b.co", password: "longenough1" }), is(403, "USER_INACTIVE"));
    await assert.rejects(service.loginWithEmail({ email: "a@b.co", password: "wrongwrong1" }), is(401, "INVALID_CREDENTIALS"));
  });

  it("Bug 1: parallel resendVerification / forgotPassword calls send only one email", async () => {
    const db = makeDb();
    const sent = [];
    let clock = T0;
    const service = createAuthService({
      getDb: async () => db,
      now: () => clock,
      getConfig: () => CONFIG,
      sendCode: async (mail) => sent.push(mail),
    });
    await signUp(service, sent, { email: "a@b.co", password: "longenough1", name: "A" });
    sent.length = 0;

    await Promise.all(
      Array.from({ length: 10 }, () => service.forgotPassword({ email: "a@b.co" }))
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 1);
  });

  it("Bug 2: failed email send rolls back cooldown so immediate retry succeeds", async () => {
    const db = makeDb();
    const sent = [];
    let fail = true;
    const service = createAuthService({
      getDb: async () => db,
      now: () => T0,
      getConfig: () => CONFIG,
      sendCode: async (mail) => {
        if (fail) throw new Error("SMTP down");
        sent.push(mail);
      },
    });
    const input = { email: "a@b.co", password: "longenough1", name: "A" };
    await assert.rejects(service.registerWithEmail(input), /SMTP down/);

    fail = false;
    await service.registerWithEmail(input);
    assert.equal(sent.length, 1);
    const session = await service.verifyEmail({ ...input, code: sent[0].code });
    assert.equal(session.user.emailVerified, true);
  });

  it("Bug 3: 5 wrong reset guesses from one IP do not block the owner from another IP", async () => {
    const db = makeDb();
    const sent = [];
    const service = makeService(db, CONFIG, sent);
    await signUp(service, sent, { email: "a@b.co", password: "longenough1", name: "A" });
    await service.forgotPassword({ email: "a@b.co" });
    await new Promise((r) => setTimeout(r, 20));
    const resetCode = sent.at(-1).code;
    const wrongCode = resetCode === "AAAAAAAA" ? "BBBBBBBB" : "AAAAAAAA";

    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        service.resetPassword({ email: "a@b.co", code: wrongCode, password: "newpassword1", clientIp: "1.2.3.4" }),
        is(400, "INVALID_CODE")
      );
    }
    // Attacker IP is blocked even with the real code
    await assert.rejects(
      service.resetPassword({ email: "a@b.co", code: resetCode, password: "newpassword1", clientIp: "1.2.3.4" }),
      is(400, "INVALID_CODE")
    );
    // Real owner from another IP succeeds
    const res = await service.resetPassword({ email: "a@b.co", code: resetCode, password: "newpassword1", clientIp: "5.6.7.8" });
    assert.equal(res.passwordReset, true);
  });

  it("sign-up squatting: the person holding the code sets the password and name", async () => {
    const sent = [];
    const service = makeService(makeDb(), CONFIG, sent);
    const email = "a@b.co";
    await service.registerWithEmail({ email, password: "strangerpass1", name: "Stranger" });
    await service.registerWithEmail({ email, password: "ownerpassword1", name: "Owner" });

    // The second register is inside the cooldown, so the code already in the inbox is used.
    assert.equal(sent.length, 1);
    const out = await service.verifyEmail({ email, password: "ownerpassword1", code: sent[0].code });
    assert.equal(out.user.name, "Owner");
    await service.loginWithEmail({ email, password: "ownerpassword1" });
    await assert.rejects(service.loginWithEmail({ email, password: "strangerpass1" }), is(401));
  });

  it("sign-up squatting: a later register by a stranger does not survive verification", async () => {
    const sent = [];
    const service = makeService(makeDb(), CONFIG, sent);
    const email = "a@b.co";
    await service.registerWithEmail({ email, password: "ownerpassword1", name: "Owner" });
    await service.registerWithEmail({ email, password: "strangerpass1", name: "Stranger" });

    const out = await service.verifyEmail({ email, password: "ownerpassword1", name: "Owner", code: sent[0].code });
    assert.equal(out.user.name, "Owner");
    await assert.rejects(service.loginWithEmail({ email, password: "strangerpass1" }), is(401));
  });

  it("Bug 5: loginWithGoogle maps P2002 email conflict to 409 ACCOUNT_CONFLICT", async () => {
    const db = makeDb();
    db._users.push({
      id: "00000000-0000-4000-8000-0000000000bb",
      email: "old@b.co",
      googleSub: "g-sub",
      role: "STUDENT",
      isActive: true,
      deletedAt: null,
      tokenVersion: 0,
    });
    db.user.update = async () => {
      const e = new Error("unique");
      e.code = "P2002";
      throw e;
    };
    const service = createAuthService({
      getDb: async () => db,
      now: () => T0,
      getConfig: () => loadAuthConfig({ JWT_ACCESS_SECRET: "x".repeat(40), GOOGLE_CLIENT_IDS: "cid" }),
      verifyGoogleToken: async () => ({
        ok: true,
        claims: { googleSub: "g-sub", email: "taken@b.co", emailVerified: true, name: "U", pictureUrl: null },
      }),
    });
    await assert.rejects(service.loginWithGoogle({ idToken: "t" }), is(409, "ACCOUNT_CONFLICT"));
  });

  it("Bug 6: resetPassword increments tokenVersion and invalidates old access tokens", async () => {
    const { createRequireAuth } = await import("../src/middleware/auth.middleware.js");
    const db = makeDb();
    const sent = [];
    const service = makeService(db, CONFIG, sent);
    const session = await signUp(service, sent, { email: "a@b.co", password: "longenough1", name: "A" });

    const requireAuth = createRequireAuth({
      getConfig: () => CONFIG,
      now: () => T0.getTime(),
      findUser: (id) => db.user.findUnique({ where: { id } }),
    });

    await service.forgotPassword({ email: "a@b.co" });
    await new Promise((r) => setTimeout(r, 20));
    await service.resetPassword({ email: "a@b.co", code: sent.at(-1).code, password: "newpassword1" });

    let statusCode = 200;
    let body = null;
    const req = { get: (h) => (h.toLowerCase() === "authorization" ? `Bearer ${session.accessToken}` : null) };
    const res = {
      status(c) { statusCode = c; return this; },
      json(b) { body = b; return this; },
    };
    let nextCalled = false;
    await requireAuth(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 401);
    assert.equal(body.code, "INVALID_ACCESS_TOKEN");
  });
});

describe("auth.controller: register + login", () => {
  const res = () => ({
    statusCode: 0, body: null, headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  });

  it("returns 201 on register and 200 on login with no-store, and validates input", async () => {
    const calls = [];
    const controller = createAuthController({
      async registerWithEmail(i) { calls.push(["register", i]); return { accessToken: "t" }; },
      async loginWithEmail(i) { calls.push(["login", i]); return { accessToken: "t" }; },
    });
    const r1 = res();
    await controller.register({ body: { email: "A@B.co", password: "longenough1", name: "A" }, get: () => "ua" }, r1, (e) => { throw e; });
    assert.equal(r1.statusCode, 201);
    assert.equal(r1.headers["Cache-Control"], "no-store");
    assert.equal(calls[0][1].email, "a@b.co");

    const r2 = res();
    await controller.login({ body: { email: "a@b.co", password: "x" }, get: () => "ua" }, r2, (e) => { throw e; });
    assert.equal(r2.statusCode, 200);

    let err;
    await controller.login({ body: { email: "bad" }, get: () => null }, res(), (e) => { err = e; });
    assert.ok(err instanceof HttpError && err.statusCode === 400);
    assert.equal(calls.length, 2);
  });
});

describe("auth routes", () => {
  it("expose /register and /login with rate limits, and keep Google behind its own route", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../src/routes/auth.routes.js", import.meta.url), "utf8");
    assert.match(src, /router\.post\("\/register", authRateLimiter, register\)/);
    assert.match(src, /router\.post\("\/login", authRateLimiter, emailLoginRateLimiter, login\)/);
    assert.match(src, /router\.post\("\/refresh", refreshRateLimiter, refresh\)/);
    assert.match(src, /router\.post\("\/google"/);
  });
});

describe("lockout resistance", () => {
  const SECRET = "s".repeat(48);

  it("accepts a device token only for its own email, until it expires", () => {
    const token = issueDeviceToken("Owner@b.co", SECRET, T0);
    assert.ok(isDeviceTokenValid(token, "owner@b.co", SECRET, T0));
    assert.ok(!isDeviceTokenValid(token, "other@b.co", SECRET, T0));
    assert.ok(!isDeviceTokenValid(token, "owner@b.co", "x".repeat(48), T0));
    assert.ok(!isDeviceTokenValid(token, "owner@b.co", SECRET, new Date(T0.getTime() + 181 * 864e5)));
    assert.ok(!isDeviceTokenValid("junk", "owner@b.co", SECRET, T0));
  });

  it("reads codes regardless of case, spaces and hyphens, and rejects 6 digits", () => {
    const body = { email: "a@b.co", password: "longenough1" };
    assert.equal(validateVerifyEmailBody({ ...body, code: "abcd-2345" }).code, "ABCD2345");
    assert.throws(() => validateVerifyEmailBody({ ...body, code: "123456" }));
  });
});
