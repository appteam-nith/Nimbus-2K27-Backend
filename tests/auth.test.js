import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";

import { loadAuthConfig } from "../src/config/auth.config.js";
import {
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
  verifyAccessToken,
  verifyFirebaseIdToken,
  verifyGoogleIdToken,
  getFirebaseJwks,
  resetFirebaseJwksCache,
} from "../src/utils/jwt.js";
import { AuthError, createAuthService } from "../src/services/auth.service.js";
import {
  createOptionalAuth,
  createRequireAuth,
  requireRole,
} from "../src/middleware/auth.middleware.js";
import {
  validateGoogleLoginBody,
  validateRefreshTokenBody,
} from "../src/validators/auth.validator.js";
import { createAuthController } from "../src/controllers/auth.controller.js";
import { HttpError } from "../src/utils/httpError.js";

const JWT_SECRET = "auth-test-secret-auth-test-secret-1234";
const CLIENT_ID = "1234567890-test.apps.googleusercontent.com";
const T0 = Date.parse("2026-12-21T10:00:00.000Z");

const CONFIG = loadAuthConfig({
  NODE_ENV: "test",
  JWT_ACCESS_SECRET: JWT_SECRET,
  JWT_ACCESS_EXPIRES_SECONDS: "900",
  JWT_REFRESH_EXPIRES_DAYS: "30",
  GOOGLE_CLIENT_IDS: CLIENT_ID,
});

// Generate a real RSA keypair once for Google ID token RS256 signature tests.
const { privateKey: GOOGLE_PRIV, publicKey: GOOGLE_PUB } = generateKeyPairSync(
  "rsa",
  { modulusLength: 2048 }
);
const GOOGLE_JWK = {
  ...GOOGLE_PUB.export({ format: "jwk" }),
  kid: "key-1",
  alg: "RS256",
  use: "sig",
};

function signFakeGoogleIdToken(claims, { kid = "key-1", priv = GOOGLE_PRIV } = {}) {
  const headerSeg = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid }),
    "utf8"
  ).toString("base64url");
  const payloadSeg = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url"
  );
  const input = `${headerSeg}.${payloadSeg}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input);
  signer.end();
  const sigSeg = signer.sign(priv).toString("base64url");
  return `${input}.${sigSeg}`;
}

function makeAuthDb() {
  let seq = 1;
  const users = [];
  const refreshTokens = [];
  const ledger = [];

  const db = {
    _store: { users, refreshTokens, ledger },
    // Like the database: a repeated key adds nothing.
    pointsLedger: {
      async createMany({ data }) {
        const rows = data.filter((r) => !ledger.some((l) => l.idempotencyKey === r.idempotencyKey));
        ledger.push(...rows);
        return { count: rows.length };
      },
    },
    user: {
      async findUnique({ where }) {
        if (where.id !== undefined) {
          return users.find((u) => u.id === where.id) ?? null;
        }
        if (where.googleSub !== undefined) {
          return users.find((u) => u.googleSub === where.googleSub) ?? null;
        }
        if (where.email !== undefined) {
          return users.find((u) => u.email === where.email) ?? null;
        }
        return null;
      },
      async create({ data }) {
        const row = {
          id: `00000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`,
          deletedAt: null,
          ...data,
        };
        users.push(row);
        return { ...row };
      },
      async update({ where, data }) {
        const user = users.find((u) => u.id === where.id);
        Object.assign(user, data);
        return { ...user };
      },
    },
    refreshToken: {
      async findUnique({ where, select }) {
        const row =
          refreshTokens.find((t) => t.tokenHash === where.tokenHash) ?? null;
        if (!row) return null;
        const out = { ...row };
        if (select?.user) {
          out.user = users.find((u) => u.id === row.userId) ?? null;
        }
        return out;
      },
      async create({ data }) {
        const row = {
          id: `rt-${refreshTokens.length + 1}`,
          revokedAt: null,
          ...data,
        };
        refreshTokens.push(row);
        return { ...row };
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const t of refreshTokens) {
          if (where.id !== undefined && t.id !== where.id) continue;
          if (where.userId !== undefined && t.userId !== where.userId) continue;
          if (where.tokenHash !== undefined && t.tokenHash !== where.tokenHash)
            continue;
          if (where.revokedAt === null && t.revokedAt !== null) continue;
          Object.assign(t, data);
          count += 1;
        }
        return { count };
      },
    },
    async $transaction(fn) {
      return fn(db);
    },
  };

  return db;
}

describe("Google sign-in with a student address", () => {
  it("saves the roll number from the email", async () => {
    const db = makeAuthDb();
    const profiles = [];
    db.studentProfile = {
      findUnique: async () => null,
      createMany: async ({ data }) => profiles.push(...data),
    };
    const service = createAuthService({
      getDb: async () => db,
      getConfig: () => loadAuthConfig({ NODE_ENV: "test", GOOGLE_CLIENT_IDS: "id1" }),
      verifyGoogleToken: async () => ({
        ok: true,
        claims: {
          googleSub: "g-roll",
          email: "21bce001@nith.ac.in",
          emailVerified: true,
          name: "Asha",
          pictureUrl: null,
        },
      }),
    });
    await service.loginWithGoogle({ idToken: "t" });
    assert.equal(profiles[0].rollNumber, "21BCE001");
    assert.equal(profiles[0].userId, db._store.users[0].id);
  });

  it("gives 10 points for the first sign-in only", async () => {
    const db = makeAuthDb();
    db.studentProfile = { findUnique: async () => null, createMany: async () => ({ count: 1 }) };
    let person = "g-1";
    const service = createAuthService({
      getDb: async () => db,
      getConfig: () => loadAuthConfig({ NODE_ENV: "test", GOOGLE_CLIENT_IDS: "id1" }),
      verifyGoogleToken: async () => ({
        ok: true,
        claims: { googleSub: person, email: `${person}@nith.ac.in`, emailVerified: true, name: "Asha", pictureUrl: null },
      }),
    });
    await service.loginWithGoogle({ idToken: "t" });
    await service.loginWithGoogle({ idToken: "t" });
    person = "g-2";
    await service.loginWithGoogle({ idToken: "t" });
    assert.deepEqual(
      db._store.ledger.map((l) => [l.userId, l.amount, l.reason]),
      db._store.users.map((u) => [u.id, 10, "SIGN_IN"])
    );
    assert.equal(db._store.ledger.length, 2);
  });
});

describe("check-email", () => {
  it("lets the college domain and single addresses in, and nobody else", async () => {
    const service = createAuthService({
      getConfig: () => ({
        allowedEmailDomains: ["nith.ac.in"],
        allowedEmails: ["reviewer@example.com"],
      }),
    });
    const allowed = async (email) => (await service.checkEmail({ email })).allowed;
    assert.equal(await allowed("a@nith.ac.in"), true);
    assert.equal(await allowed("reviewer@example.com"), true);
    assert.equal(await allowed("a@gmail.com"), false);
    assert.equal(await allowed("a@evil-nith.ac.in"), false);
  });
});

describe("auth.config", () => {
  it("uses dev fallback when JWT_ACCESS_SECRET is unset outside production", () => {
    const cfg = loadAuthConfig({ NODE_ENV: "development" });
    assert.ok(cfg.accessSecret.length >= 32);
    assert.equal(cfg.accessExpiresSeconds, 900);
    assert.equal(cfg.refreshExpiresDays, 30);
  });

  it("requires a secret unless NODE_ENV is explicitly development or test", () => {
    for (const env of [{}, { NODE_ENV: "" }, { NODE_ENV: "staging" }, { NODE_ENV: "Production" }]) {
      assert.throws(() => loadAuthConfig(env), /JWT_ACCESS_SECRET/);
    }
  });

  it("requires strong JWT_ACCESS_SECRET in production", () => {
    assert.throws(
      () => loadAuthConfig({ NODE_ENV: "production" }),
      /JWT_ACCESS_SECRET/
    );
    assert.throws(
      () => loadAuthConfig({ NODE_ENV: "production", JWT_ACCESS_SECRET: "short" }),
      /JWT_ACCESS_SECRET/
    );
  });

  it("parses comma-separated GOOGLE_CLIENT_IDS and ALLOWED_EMAIL_DOMAINS", () => {
    const cfg = loadAuthConfig({
      NODE_ENV: "production",
      JWT_ACCESS_SECRET: JWT_SECRET,
      GOOGLE_CLIENT_IDS: " id1 , id2 ",
      ALLOWED_EMAIL_DOMAINS: " NITH.AC.IN , gmail.com ",
    });
    assert.deepEqual(cfg.googleClientIds, ["id1", "id2"]);
    assert.deepEqual(cfg.allowedEmailDomains, ["nith.ac.in", "gmail.com"]);
    assert.deepEqual(cfg.allowedEmails, []);
    assert.deepEqual(loadAuthConfig({ NODE_ENV: "test", ALLOWED_EMAILS: " A@gmail.com, " }).allowedEmails, ["a@gmail.com"]);
  });
});

describe("jwt & Google ID token verification", () => {
  it("signs and verifies access tokens and rejects expired or tampered tokens", () => {
    const issued = signAccessToken({
      sub: "11111111-1111-4111-8111-111111111111",
      role: "STUDENT",
      secret: JWT_SECRET,
      expiresInSeconds: 60,
      nowMs: T0,
    });

    const ok = verifyAccessToken(issued.token, {
      secret: JWT_SECRET,
      nowMs: T0 + 59_000,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.payload.sub, "11111111-1111-4111-8111-111111111111");
    assert.equal(ok.payload.role, "STUDENT");

    const expired = verifyAccessToken(issued.token, {
      secret: JWT_SECRET,
      nowMs: T0 + 60_000,
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, "EXPIRED");

    const wrongSecret = verifyAccessToken(issued.token, {
      secret: "other-secret-other-secret-other-secret-1234",
      nowMs: T0,
    });
    assert.equal(wrongSecret.reason, "BAD_SIGNATURE");
  });

  it("verifies valid Google ID tokens and rejects expired, wrong-aud, wrong-iss, unverified, and bad-sig tokens", async () => {
    const nowSec = Math.floor(T0 / 1000);
    const baseClaims = {
      iss: "https://accounts.google.com",
      aud: CLIENT_ID,
      sub: "google-sub-123",
      email: "Student@NITH.AC.IN",
      email_verified: true,
      name: "Akhil",
      picture: "https://example.com/p.png",
      iat: nowSec,
      exp: nowSec + 3600,
    };

    let forceRefreshed = false;
    const getJwks = async ({ forceRefresh } = {}) => {
      if (forceRefresh) forceRefreshed = true;
      return [GOOGLE_JWK];
    };

    const valid = await verifyGoogleIdToken(signFakeGoogleIdToken(baseClaims), {
      clientIds: [CLIENT_ID],
      allowedEmailDomains: ["nith.ac.in"],
      getJwks,
      nowMs: T0,
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.claims.googleSub, "google-sub-123");
    assert.equal(valid.claims.email, "student@nith.ac.in");

    const expired = await verifyGoogleIdToken(
      signFakeGoogleIdToken({ ...baseClaims, exp: nowSec - 1 }),
      { clientIds: [CLIENT_ID], getJwks, nowMs: T0 }
    );
    assert.equal(expired.reason, "EXPIRED");

    const wrongAud = await verifyGoogleIdToken(
      signFakeGoogleIdToken({ ...baseClaims, aud: "wrong-client-id" }),
      { clientIds: [CLIENT_ID], getJwks, nowMs: T0 }
    );
    assert.equal(wrongAud.reason, "INVALID_AUDIENCE");

    const wrongIss = await verifyGoogleIdToken(
      signFakeGoogleIdToken({ ...baseClaims, iss: "https://evil.example.com" }),
      { clientIds: [CLIENT_ID], getJwks, nowMs: T0 }
    );
    assert.equal(wrongIss.reason, "INVALID_ISSUER");

    const unverified = await verifyGoogleIdToken(
      signFakeGoogleIdToken({ ...baseClaims, email_verified: false }),
      { clientIds: [CLIENT_ID], getJwks, nowMs: T0 }
    );
    assert.equal(unverified.reason, "EMAIL_NOT_VERIFIED");

    const wrongDomain = await verifyGoogleIdToken(
      signFakeGoogleIdToken({ ...baseClaims, email: "someone@gmail.com" }),
      {
        clientIds: [CLIENT_ID],
        allowedEmailDomains: ["nith.ac.in"],
        getJwks,
        nowMs: T0,
      }
    );
    assert.equal(wrongDomain.reason, "DISALLOWED_DOMAIN");

    // One address can be let in from outside the domains, and nobody else.
    for (const [email, ok] of [["Reviewer@gmail.com", true], ["reviewer@gmail.com.evil.com", false], ["xreviewer@gmail.com", false]]) {
      const res = await verifyGoogleIdToken(signFakeGoogleIdToken({ ...baseClaims, email }), {
        clientIds: [CLIENT_ID],
        allowedEmailDomains: ["nith.ac.in"],
        allowedEmails: ["reviewer@gmail.com"],
        getJwks,
        nowMs: T0,
      });
      assert.equal(res.ok, ok, email);
    }

    const unknownKid = await verifyGoogleIdToken(
      signFakeGoogleIdToken(baseClaims, { kid: "rotated-kid" }),
      { clientIds: [CLIENT_ID], getJwks, nowMs: T0 }
    );
    assert.equal(forceRefreshed, true);
    assert.equal(unknownKid.reason, "BAD_SIGNATURE");

    const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const badSig = await verifyGoogleIdToken(
      signFakeGoogleIdToken(baseClaims, { priv: otherKey.privateKey }),
      { clientIds: [CLIENT_ID], getJwks, nowMs: T0 }
    );
    assert.equal(badSig.reason, "BAD_SIGNATURE");
  });

  it("generates opaque refresh tokens and hashes them deterministically", () => {
    const rt = generateRefreshToken();
    assert.ok(rt.token.startsWith("rt_"));
    assert.equal(rt.tokenHash, hashRefreshToken(rt.token));
    assert.match(rt.tokenHash, /^[0-9a-f]{64}$/);
  });
});

describe("auth.service: login, refresh rotation, reuse detection, and logout", () => {
  it("creates a new STUDENT on first Google sign-in and updates returning user by googleSub", async () => {
    const db = makeAuthDb();
    let clockMs = T0;
    const service = createAuthService({
      getDb: async () => db,
      now: () => new Date(clockMs),
      getConfig: () => CONFIG,
      verifyGoogleToken: async (idToken) => ({
        ok: true,
        claims: {
          googleSub: "sub-001",
          email: idToken === "t2" ? "newemail@nith.ac.in" : "a@nith.ac.in",
          emailVerified: true,
          name: idToken === "t2" ? "Akhil Updated" : "Akhil",
          pictureUrl: null,
        },
      }),
    });

    const first = await service.loginWithGoogle({ idToken: "t1", userAgent: "Flutter" });
    assert.equal(first.isNewUser, true);
    assert.equal(first.user.role, "STUDENT");
    assert.equal(db._store.users.length, 1);
    assert.equal(db._store.refreshTokens.length, 1);
    assert.notEqual(db._store.refreshTokens[0].tokenHash, first.refreshToken);

    clockMs += 10_000;
    const second = await service.loginWithGoogle({ idToken: "t2" });
    assert.equal(second.isNewUser, false);
    assert.equal(second.user.id, first.user.id);
    assert.equal(second.user.name, "Akhil Updated");
    assert.equal(db._store.users.length, 1);
  });

  it("rotates refresh tokens and revokes all user sessions on refresh token reuse", async () => {
    const db = makeAuthDb();
    let clockMs = T0;
    const service = createAuthService({
      getDb: async () => db,
      now: () => new Date(clockMs),
      getConfig: () => CONFIG,
      verifyGoogleToken: async () => ({
        ok: true,
        claims: {
          googleSub: "sub-002",
          email: "b@nith.ac.in",
          emailVerified: true,
          name: "Student B",
          pictureUrl: null,
        },
      }),
    });

    const login = await service.loginWithGoogle({ idToken: "t1" });
    clockMs += 5_000;
    const refreshed = await service.refreshSession({
      refreshToken: login.refreshToken,
    });
    assert.notEqual(refreshed.refreshToken, login.refreshToken);
    assert.ok(refreshed.accessToken);

    // Replaying the already-rotated old refresh token triggers reuse detection.
    await assert.rejects(
      service.refreshSession({ refreshToken: login.refreshToken }),
      (err) => err instanceof AuthError && err.code === "REFRESH_TOKEN_REVOKED"
    );

    // Even the newly issued token should now be revoked.
    await assert.rejects(
      service.refreshSession({ refreshToken: refreshed.refreshToken }),
      (err) => err instanceof AuthError && err.code === "REFRESH_TOKEN_REVOKED"
    );
  });

  it("rejects expired refresh tokens, inactive users, and supports logout + logoutAll", async () => {
    const db = makeAuthDb();
    let clockMs = T0;
    const service = createAuthService({
      getDb: async () => db,
      now: () => new Date(clockMs),
      getConfig: () => CONFIG,
      verifyGoogleToken: async () => ({
        ok: true,
        claims: {
          googleSub: "sub-003",
          email: "c@nith.ac.in",
          emailVerified: true,
          name: "Student C",
          pictureUrl: null,
        },
      }),
    });

    const s1 = await service.loginWithGoogle({ idToken: "t1" });
    const s2 = await service.loginWithGoogle({ idToken: "t1" });

    await service.logout({ refreshToken: s1.refreshToken });

    const allOut = await service.logoutAll({ userId: s1.user.id });
    assert.equal(allOut.revokedSessions, 1);

    await assert.rejects(
      service.refreshSession({ refreshToken: s1.refreshToken }),
      (err) => err instanceof AuthError && err.code === "REFRESH_TOKEN_REVOKED"
    );
    await assert.rejects(
      service.refreshSession({ refreshToken: s2.refreshToken }),
      (err) => err instanceof AuthError && err.code === "REFRESH_TOKEN_REVOKED"
    );

    // Fresh login that expires
    const s3 = await service.loginWithGoogle({ idToken: "t1" });
    clockMs += CONFIG.refreshExpiresMs + 1000;
    await assert.rejects(
      service.refreshSession({ refreshToken: s3.refreshToken }),
      (err) => err instanceof AuthError && err.code === "REFRESH_TOKEN_EXPIRED"
    );

    // Inactive user rejected on getMe & login
    db._store.users[0].isActive = false;
    await assert.rejects(
      service.getMe(s2.user.id),
      (err) => err instanceof AuthError && err.code === "USER_INACTIVE"
    );
  });
});

describe("dev auth headers", () => {
  it("work only when NODE_ENV is development or test", () => {
    const before = { env: process.env.NODE_ENV, allow: process.env.ALLOW_DEV_AUTH_HEADERS };
    const id = "11111111-1111-4111-8111-111111111111";
    const allowed = (nodeEnv) => {
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;
      let passed = false;
      const res = { status: () => res, json: () => res };
      createRequireAuth()({ get: (h) => (h === "x-dev-user-id" ? id : undefined) }, res, () => {
        passed = true;
      });
      return passed;
    };
    try {
      process.env.ALLOW_DEV_AUTH_HEADERS = "true";
      assert.equal(allowed("test"), true);
      assert.equal(allowed("development"), true);
      assert.equal(allowed("production"), false);
      assert.equal(allowed("staging"), false);
      assert.equal(allowed(undefined), false);
    } finally {
      process.env.NODE_ENV = before.env;
      if (before.allow === undefined) delete process.env.ALLOW_DEV_AUTH_HEADERS;
      else process.env.ALLOW_DEV_AUTH_HEADERS = before.allow;
    }
  });
});

describe("auth.middleware: Bearer JWT, dev fallback, optionalAuth, requireRole", () => {
  function runMiddleware(mw, headers = {}, user) {
    let nextCalled = false;
    const req = {
      user,
      get(name) {
        return headers[name.toLowerCase()];
      },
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
    mw(req, res, () => {
      nextCalled = true;
    });
    return { nextCalled, req, res };
  }

  it("authenticates valid Bearer JWT even in production and blocks x-dev-user-id in production", () => {
    const uid = "11111111-1111-4111-8111-111111111111";
    const { token } = signAccessToken({
      sub: uid,
      role: "ORGANIZER",
      secret: JWT_SECRET,
      expiresInSeconds: 60,
      nowMs: T0,
    });

    const requireAuth = createRequireAuth({
      getConfig: () => CONFIG,
      now: () => T0 + 1000,
    });

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const ok = runMiddleware(requireAuth, { authorization: `Bearer ${token}` });
      assert.equal(ok.nextCalled, true);
      assert.deepEqual(ok.req.user, { id: uid, role: "ORGANIZER" });

      const devBlocked = runMiddleware(requireAuth, { "x-dev-user-id": uid });
      assert.equal(devBlocked.nextCalled, false);
      assert.equal(devBlocked.res.statusCode, 401);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }

    const expiredMw = createRequireAuth({
      getConfig: () => CONFIG,
      now: () => T0 + 61_000,
    });
    const expired = runMiddleware(expiredMw, { authorization: `Bearer ${token}` });
    assert.equal(expired.res.statusCode, 401);
    assert.equal(expired.res.body.code, "ACCESS_TOKEN_EXPIRED");
  });

  it("optionalAuth proceeds unauthenticated when no credentials and requireRole enforces roles", () => {
    const optionalAuth = createOptionalAuth({ getConfig: () => CONFIG, now: () => T0 });
    const anon = runMiddleware(optionalAuth, {});
    assert.equal(anon.nextCalled, true);
    assert.equal(anon.req.user, undefined);

    const adminOnly = requireRole("ADMIN", "ORGANIZER");
    assert.equal(runMiddleware(adminOnly, {}, undefined).res.statusCode, 401);
    assert.equal(
      runMiddleware(adminOnly, {}, { id: "u1", role: "STUDENT" }).res.statusCode,
      403
    );
    assert.equal(
      runMiddleware(adminOnly, {}, { id: "u1", role: "ORGANIZER" }).nextCalled,
      true
    );
  });
});

describe("auth.validator & auth.controller", () => {
  it("validates google login and refresh bodies", () => {
    assert.deepEqual(validateGoogleLoginBody({ idToken: " tok " }), {
      idToken: "tok",
      loginAs: "student",
    });
    assert.deepEqual(validateGoogleLoginBody({ idToken: " tok ", loginAs: "ADMIN" }), {
      idToken: "tok",
      loginAs: "admin",
    });
    assert.deepEqual(validateRefreshTokenBody({ refreshToken: " rt_1 " }), {
      refreshToken: "rt_1",
    });
    assert.throws(() => validateGoogleLoginBody({}), HttpError);
    assert.throws(() => validateGoogleLoginBody({ idToken: "tok", loginAs: "superuser" }), HttpError);
    assert.throws(() => validateRefreshTokenBody({ refreshToken: "" }), HttpError);
  });

  it("rejects student accounts attempting Admin Login and returns redirectTo by role", async () => {
    const users = new Map([
      [
        "admin-1",
        {
          id: "admin-1",
          googleSub: "sub-admin",
          email: "admin@nimbus.local",
          emailVerified: true,
          name: "Admin",
          pictureUrl: null,
          role: "ADMIN",
          isActive: true,
          deletedAt: null,
          lastLoginAt: null,
        },
      ],
    ]);
    const refreshTokens = [];
    const db = {
      user: {
        async findUnique({ where }) {
          if (where.googleSub) {
            return [...users.values()].find((u) => u.googleSub === where.googleSub) ?? null;
          }
          if (where.email) {
            return [...users.values()].find((u) => u.email === where.email) ?? null;
          }
          return users.get(where.id) ?? null;
        },
        async create({ data }) {
          const u = { id: `u-${users.size + 1}`, ...data, deletedAt: null };
          users.set(u.id, u);
          return u;
        },
        async update({ where, data }) {
          const u = { ...users.get(where.id), ...data };
          users.set(where.id, u);
          return u;
        },
      },
      refreshToken: {
        async create({ data }) {
          refreshTokens.push(data);
          return data;
        },
      },
      pointsLedger: { createMany: async () => ({ count: 1 }) },
      async $transaction(fn) {
        return fn(db);
      },
    };

    const { createAuthService } = await import("../src/services/auth.service.js");
    const service = createAuthService({
      getDb: async () => db,
      getConfig: () => ({
        googleClientIds: ["client-1"],
        allowedEmailDomains: [],
        accessSecret: "test-secret-that-is-at-least-32-chars-long",
        emailCodeSecret: "test-code-secret-that-is-at-least-32-chars",
        deviceTokenSecret: "test-device-secret-that-is-at-least-32-chars",
        issuer: "nimbus",
        accessExpiresSeconds: 900,
        refreshExpiresMs: 86400_000,
      }),
      verifyGoogleToken: async (token) => ({
        ok: true,
        claims:
          token === "admin-tok"
            ? {
                googleSub: "sub-admin",
                email: "admin@nimbus.local",
                emailVerified: true,
                name: "Admin",
                pictureUrl: null,
              }
            : {
                googleSub: "sub-student",
                email: "student@nimbus.local",
                emailVerified: true,
                name: "Student",
                pictureUrl: null,
              },
      }),
    });

    // Student signing in via Student Login -> STUDENT role & student_home
    const studentLogin = await service.loginWithGoogle({
      idToken: "student-tok",
      loginAs: "student",
    });
    assert.equal(studentLogin.user.role, "STUDENT");
    assert.equal(studentLogin.user.redirectTo, "student_home");

    // Student attempting Admin Login -> 403 ADMIN_ACCESS_DENIED
    await assert.rejects(
      service.loginWithGoogle({ idToken: "student-tok", loginAs: "admin" }),
      (e) => e.statusCode === 403 && e.code === "ADMIN_ACCESS_DENIED"
    );

    // Admin signing in via Admin Login -> ADMIN role & admin_dashboard
    const adminLogin = await service.loginWithGoogle({
      idToken: "admin-tok",
      loginAs: "admin",
    });
    assert.equal(adminLogin.user.role, "ADMIN");
    assert.equal(adminLogin.user.redirectTo, "admin_dashboard");
  });

  it("returns 200 with Cache-Control: no-store on auth controller responses", async () => {
    const controller = createAuthController({
      async loginWithGoogle(input) {
        return { accessToken: "a", input };
      },
      async refreshSession(input) {
        return { accessToken: "b", input };
      },
      async logout(input) {
        return { loggedOut: true, input };
      },
      async logoutAll(input) {
        return { loggedOut: true, input };
      },
      async getMe(uid) {
        return { user: { id: uid } };
      },
    });

    const res = {
      headers: {},
      statusCode: 0,
      body: null,
      set(k, v) {
        this.headers[k] = v;
      },
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(b) {
        this.body = b;
        return this;
      },
    };

    await controller.googleLogin(
      { body: { idToken: "gid" }, get: () => "Dart/3.0" },
      res,
      () => {}
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(res.body.data.input.userAgent, "Dart/3.0");
  });
});

describe("auth.middleware: the database decides whether a token still counts", () => {
  const USER_ID = "11111111-1111-4111-8111-111111111111";

  async function run(account) {
    const { createRequireAuth } = await import("../src/middleware/auth.middleware.js");
    const { signAccessToken } = await import("../src/utils/jwt.js");
    const config = loadAuthConfig({ JWT_ACCESS_SECRET: "y".repeat(40) });
    const signed = signAccessToken({
      sub: USER_ID,
      role: "ADMIN",
      tokenVersion: 0,
      secret: config.accessSecret,
      issuer: config.issuer,
      expiresInSeconds: 900,
    });
    const token = typeof signed === "string" ? signed : signed.token;
    const requireAuth = createRequireAuth({
      getConfig: () => config,
      findUser: async () => account,
    });
    const req = { get: (h) => (h.toLowerCase() === "authorization" ? `Bearer ${token}` : null) };
    const out = { status: 200, req };
    const res = { status(c) { out.status = c; return this; }, json() { return this; } };
    await requireAuth(req, res, () => {});
    return out;
  }

  const account = { isActive: true, deletedAt: null, tokenVersion: 0, role: "ADMIN" };

  it("uses the current role, so a demotion applies at once", async () => {
    const out = await run({ ...account, role: "STUDENT" });
    assert.equal(out.req.user.role, "STUDENT");
  });

  it("rejects a token issued before the version was raised", async () => {
    assert.equal((await run({ ...account, tokenVersion: 1 })).status, 401);
  });
});

describe("Firebase Auth ID token verification & JWKS hardening", () => {
  const PROJECT_ID = "nimbus-2k27-test";
  const nowSec = Math.floor(T0 / 1000);
  const validClaims = {
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    auth_time: nowSec - 60,
    iat: nowSec - 60,
    exp: nowSec + 3600,
    sub: "firebase-uid-123",
    email: "firebase.student@nith.ac.in",
    email_verified: true,
    name: "Firebase Student",
    picture: "https://example.com/fb.png",
    firebase: { sign_in_provider: "google.com" },
  };

  it("verifies valid Firebase ID tokens and rejects wrong issuer, audience, provider, auth_time, and expiry", async () => {
    const getJwks = async () => [GOOGLE_JWK];
    const ok = await verifyFirebaseIdToken(signFakeGoogleIdToken(validClaims), {
      projectId: PROJECT_ID,
      allowedEmailDomains: ["nith.ac.in"],
      getJwks,
      nowMs: T0,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.claims.googleSub, "firebase-uid-123");
    assert.equal(ok.claims.email, "firebase.student@nith.ac.in");

    const badCases = [
      [{ ...validClaims, iss: "https://accounts.google.com" }, "INVALID_ISSUER"],
      [{ ...validClaims, aud: "wrong-project" }, "INVALID_AUDIENCE"],
      [{ ...validClaims, exp: nowSec - 1 }, "EXPIRED"],
      [{ ...validClaims, iat: nowSec + 120 }, "NOT_YET_VALID"],
      [{ ...validClaims, auth_time: nowSec + 120 }, "NOT_YET_VALID"],
      [{ ...validClaims, firebase: { sign_in_provider: "password" } }, "DISALLOWED_PROVIDER"],
      [{ ...validClaims, email_verified: false }, "EMAIL_NOT_VERIFIED"],
      [{ ...validClaims, email: "outsider@gmail.com" }, "DISALLOWED_DOMAIN"],
      [{ ...validClaims, sub: "x".repeat(129) }, "MISSING_CLAIMS"],
    ];

    for (const [claims, expectedReason] of badCases) {
      const res = await verifyFirebaseIdToken(signFakeGoogleIdToken(claims), {
        projectId: PROJECT_ID,
        allowedEmailDomains: ["nith.ac.in"],
        getJwks,
        nowMs: T0,
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, expectedReason);
    }
  });

  it("throttles forceRefresh and falls back to stale cache when JWKS fetch fails", async () => {
    resetFirebaseJwksCache();
    let calls = 0;
    let shouldFail = false;
    const fetchImpl = async () => {
      calls += 1;
      if (shouldFail) throw new Error("network down");
      return {
        ok: true,
        headers: { get: () => "public, max-age=60" },
        json: async () => ({ keys: [GOOGLE_JWK] }),
      };
    };

    const k1 = await getFirebaseJwks({ fetchImpl, nowMs: T0 });
    assert.equal(k1.length, 1);
    assert.equal(calls, 1);

    // Within 30s cooldown, forceRefresh does not refetch
    await getFirebaseJwks({ fetchImpl, forceRefresh: true, nowMs: T0 + 5_000 });
    assert.equal(calls, 1);

    // After cache expiry + fetch failure, stale keys are returned
    shouldFail = true;
    const stale = await getFirebaseJwks({ fetchImpl, nowMs: T0 + 120_000 });
    assert.equal(stale.length, 1);
    assert.equal(calls, 2);
    resetFirebaseJwksCache();
  });

  it("routes /auth/google to Firebase verifier when FIREBASE_PROJECT_ID is configured", async () => {
    const db = makeAuthDb();
    let calledFirebase = false;
    let calledGoogle = false;
    const fbConfig = loadAuthConfig({
      NODE_ENV: "test",
      JWT_ACCESS_SECRET: JWT_SECRET,
      FIREBASE_PROJECT_ID: PROJECT_ID,
    });
    const service = createAuthService({
      getDb: async () => db,
      now: () => new Date(T0),
      getConfig: () => fbConfig,
      verifyFirebaseToken: async () => {
        calledFirebase = true;
        return {
          ok: true,
          claims: {
            googleSub: "fb-uid-9",
            email: "fb@nith.ac.in",
            emailVerified: true,
            name: "FB User",
            pictureUrl: null,
          },
        };
      },
      verifyGoogleToken: async () => {
        calledGoogle = true;
        return { ok: false, reason: "BAD_SIGNATURE" };
      },
    });

    const out = await service.loginWithGoogle({ idToken: "fake-fb-token" });
    assert.equal(calledFirebase, true);
    assert.equal(calledGoogle, false);
    assert.equal(out.isNewUser, true);
    assert.equal(out.user.email, "fb@nith.ac.in");
    assert.ok(out.deviceToken);
  });
});
