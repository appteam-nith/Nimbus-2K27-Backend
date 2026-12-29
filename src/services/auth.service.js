import { getDb as defaultGetDb } from "../lib/db.js";
import { saveRollNumber } from "./rollNumber.service.js";
import { createHmac, randomInt } from "node:crypto";
import { getAuthConfig } from "../config/auth.config.js";
import { HttpError } from "../utils/httpError.js";
import {
  generateRefreshToken,
  hashRefreshToken,
  isEmailAllowed,
  signAccessToken,
  verifyFirebaseIdToken,
  verifyGoogleIdToken,
} from "../utils/jwt.js";
import { burnPasswordCheck, hashPassword, verifyPassword } from "../utils/password.js";
import { sendCodeEmail } from "../utils/mailer.js";
import { accountChanged } from "./accountCache.js";
import { awardSignInPoints } from "./points.service.js";
import { pointsChanged } from "./pointsChanges.js";
import { issueDeviceToken } from "../utils/deviceToken.js";

// The TTL must not be shorter than the send window: once the hourly sends are used up
// (by anyone), the owner still holds a working code in their inbox.
const CODE_TTL_MS = 60 * 60_000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I
const CODE_LENGTH = 8;
const CODE_COOLDOWN_MS = 60_000;
const CODE_WINDOW_MS = 60 * 60_000;
const CODE_MAX_SENDS = 5;
const CODE_MAX_ATTEMPTS = 5;

/**
 * HttpError carrying a machine-readable auth error code for Flutter.
 */
export class AuthError extends HttpError {
  /**
   * @param {number} statusCode
   * @param {string} code
   * @param {string} message
   */
  constructor(statusCode, code, message) {
    super(statusCode, message);
    this.name = "AuthError";
    this.code = code;
  }
}

const GOOGLE_FAILURE_MAP = Object.freeze({
  EXPIRED: [401, "GOOGLE_TOKEN_EXPIRED", "Google ID token has expired"],
  INVALID_ISSUER: [401, "INVALID_GOOGLE_ISSUER", "Invalid Google token issuer"],
  INVALID_AUDIENCE: [
    401,
    "INVALID_GOOGLE_AUDIENCE",
    "Google token was not issued for this app",
  ],
  EMAIL_NOT_VERIFIED: [
    403,
    "EMAIL_NOT_VERIFIED",
    "Google account email must be verified",
  ],
  DISALLOWED_DOMAIN: [
    403,
    "DISALLOWED_EMAIL_DOMAIN",
    "This email domain is not allowed to sign in",
  ],
  DISALLOWED_PROVIDER: [
    403,
    "DISALLOWED_AUTH_PROVIDER",
    "This sign-in provider is not allowed on this endpoint",
  ],
  NOT_YET_VALID: [
    401,
    "INVALID_GOOGLE_TOKEN",
    "Google ID token is not valid yet",
  ],
});

/** Clubs run their events from the app's admin side, so organizers use it too. */
function usesAdminSide(role) {
  return ["ADMIN", "ORGANIZER"].includes(String(role ?? "").toUpperCase());
}

function formatAuthUser(user) {
  const club = user.memberships?.[0]?.club;
  return {
    id: user.id,
    email: user.email,
    emailVerified: Boolean(user.emailVerified),
    name: user.name,
    pictureUrl: user.pictureUrl ?? null,
    role: user.role,
    redirectTo: usesAdminSide(user.role) ? "admin_dashboard" : "student_home",
    club: club ? { id: club.id, name: club.name } : null,
    lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
  };
}

const USER_AUTH_SELECT = {
  id: true,
  googleSub: true,
  email: true,
  emailVerified: true,
  name: true,
  pictureUrl: true,
  role: true,
  isActive: true,
  tokenVersion: true,
  deletedAt: true,
  lastLoginAt: true,
  // The club shown on the admin side: one the user leads, else the first they joined.
  memberships: {
    where: { status: "ACTIVE", club: { isActive: true, deletedAt: null } },
    orderBy: [{ memberRole: "desc" }, { joinedAt: "asc" }, { id: "asc" }],
    take: 1,
    select: { club: { select: { id: true, name: true } } },
  },
};

/**
 * Authentication & session service (Member 3):
 * Google ID token verification, user provisioning/lookup by googleSub,
 * short-lived JWT access tokens, and hashed/rotating refresh tokens.
 *
 * @param {{
 *   getDb?: () => Promise<any>,
 *   now?: () => Date,
 *   getConfig?: () => ReturnType<typeof getAuthConfig>,
 *   verifyGoogleToken?: typeof verifyGoogleIdToken,
 * }} [deps]
 */
export function createAuthService({
  getDb = defaultGetDb,
  now = () => new Date(),
  getConfig = getAuthConfig,
  verifyGoogleToken = verifyGoogleIdToken,
  verifyFirebaseToken = verifyFirebaseIdToken,
  sendCode = sendCodeEmail,
} = {}) {
  const invalidCode = () => new AuthError(400, "INVALID_CODE", "Invalid or expired code");
  const hashCode = (userId, purpose, code) =>
    createHmac("sha256", getConfig().emailCodeSecret).update(`${userId}:${purpose}:${code}`).digest("hex");
  const guessBuckets = new Map();

  function getGuessBucket(key, codeHash, currentTime) {
    const bucket = guessBuckets.get(key);
    if (!bucket || bucket.codeHash !== codeHash || bucket.expiresAt <= currentTime) {
      return null;
    }
    return bucket;
  }

  function recordFailedGuess(key, codeHash, expiresAt, purpose, currentTime) {
    if (guessBuckets.size > 10_000) {
      for (const [k, b] of guessBuckets.entries()) {
        if (b.expiresAt <= currentTime) guessBuckets.delete(k);
      }
      // If still oversized after pruning expired entries, drop oldest entries only.
      while (guessBuckets.size > 10_000) {
        const oldestKey = guessBuckets.keys().next().value;
        guessBuckets.delete(oldestKey);
      }
    }
    const prev = guessBuckets.get(key);
    const count = prev && prev.codeHash === codeHash ? prev.count + 1 : 1;
    guessBuckets.delete(key);
    guessBuckets.set(key, { codeHash, count, expiresAt });
    if (count >= CODE_MAX_ATTEMPTS && purpose === "reset") {
      console.warn(`Password reset attempts limit reached for ${key}`);
    }
  }

  /** Stores and sends a new code atomically, at most once a minute and 5 times an hour. */
  async function issueCode(db, user, purpose, currentTime, { background = false } = {}) {
    const where = { userId_purpose: { userId: user.id, purpose } };
    const prev = await db.emailCode.findUnique({ where });
    const cooldownCutoff = new Date(currentTime.getTime() - CODE_COOLDOWN_MS);
    const windowCutoff = new Date(currentTime.getTime() - CODE_WINDOW_MS);

    const code = Array.from(
      { length: CODE_LENGTH },
      () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
    ).join("");
    const codeHash = hashCode(user.id, purpose, code);
    const expiresAt = new Date(currentTime.getTime() + CODE_TTL_MS);

    if (!prev) {
      try {
        await db.emailCode.create({
          data: {
            userId: user.id,
            purpose,
            codeHash,
            expiresAt,
            attempts: 0,
            sentAt: currentTime,
            windowStartedAt: currentTime,
            sendsInWindow: 1,
          },
        });
      } catch (err) {
        if (err?.code === "P2002") return;
        throw err;
      }
    } else {
      const newWindow = await db.emailCode.updateMany({
        where: {
          userId: user.id,
          purpose,
          windowStartedAt: { lte: windowCutoff },
          sentAt: { lte: cooldownCutoff },
        },
        data: {
          codeHash,
          expiresAt,
          attempts: 0,
          sentAt: currentTime,
          windowStartedAt: currentTime,
          sendsInWindow: 1,
        },
      });
      if (newWindow.count === 0) {
        const sameWindow = await db.emailCode.updateMany({
          where: {
            userId: user.id,
            purpose,
            windowStartedAt: { gt: windowCutoff },
            sentAt: { lte: cooldownCutoff },
            sendsInWindow: { lt: CODE_MAX_SENDS },
          },
          data: {
            codeHash,
            expiresAt,
            attempts: 0,
            sentAt: currentTime,
            sendsInWindow: { increment: 1 },
          },
        });
        if (sameWindow.count === 0) return;
      }
    }

    const undoClaim = async () => {
      if (!prev) {
        await db.emailCode.deleteMany({
          where: { userId: user.id, purpose, sentAt: currentTime },
        });
      } else {
        await db.emailCode.updateMany({
          where: { userId: user.id, purpose, sentAt: currentTime },
          data: {
            codeHash: prev.codeHash,
            expiresAt: prev.expiresAt,
            attempts: prev.attempts,
            sentAt: prev.sentAt,
            windowStartedAt: prev.windowStartedAt,
            sendsInWindow: prev.sendsInWindow,
          },
        });
      }
    };

    const sending = sendCode({ to: user.email, code, purpose });
    // Not awaited for "forgot"/"resend", so response time does not reveal the account.
    if (background) {
      sending.catch(async (err) => {
        console.error("Email send failed:", err.message);
        await undoClaim().catch(() => {});
      });
    } else {
      try {
        await sending;
      } catch (err) {
        await undoClaim().catch(() => {});
        throw err;
      }
    }
  }

  /**
   * Answers before it looks up the account, so neither the answer nor the time it takes
   * tells whether the address exists.
   */
  function sendCodeLater(email, purpose, wants = () => true) {
    Promise.resolve()
      .then(async () => {
        const db = await getDb();
        const user = await db.user.findUnique({ where: { email }, select: USER_AUTH_SELECT });
        if (user && user.isActive && user.deletedAt === null && wants(user)) {
          await issueCode(db, user, purpose, now(), { background: true });
        }
      })
      .catch((err) => console.error(`Sending a ${purpose} code failed:`, err.message));
    return { sent: true };
  }

  /** Uses up a code, or throws. Limits guesses per source so strangers cannot lock out the owner. */
  async function consumeCode(db, userId, purpose, code, currentTime, clientIp = null) {
    const row = await db.emailCode.findUnique({
      where: { userId_purpose: { userId, purpose } },
      select: { codeHash: true, expiresAt: true },
    });
    if (!row || row.expiresAt <= currentTime) throw invalidCode();

    const bucketKey = `${userId}:${purpose}:${clientIp ?? "default"}`;
    const bucket = getGuessBucket(bucketKey, row.codeHash, currentTime);
    if (bucket && bucket.count >= CODE_MAX_ATTEMPTS) throw invalidCode();

    // Expiring the row (not deleting it) keeps the hourly send count.
    const used = await db.emailCode.updateMany({
      where: { userId, purpose, codeHash: hashCode(userId, purpose, code), expiresAt: { gt: currentTime } },
      data: { expiresAt: currentTime },
    });
    if (used.count === 0) {
      recordFailedGuess(bucketKey, row.codeHash, row.expiresAt, purpose, currentTime);
      throw invalidCode();
    }
    guessBuckets.delete(bucketKey);
  }

  function issueSessionTokens(user, config, currentTime) {
    const access = signAccessToken({
      sub: user.id,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
      secret: config.accessSecret,
      expiresInSeconds: config.accessExpiresSeconds,
      issuer: config.issuer,
      nowMs: currentTime.getTime(),
    });
    const refresh = generateRefreshToken();
    const refreshExpiresAt = new Date(
      currentTime.getTime() + config.refreshExpiresMs
    );

    return { access, refresh, refreshExpiresAt };
  }

  async function startSession(tx, user, config, currentTime, userAgent) {
    await saveRollNumber(tx, user);
    const firstSignIn = await awardSignInPoints(tx, user.id);
    const { access, refresh, refreshExpiresAt } = issueSessionTokens(
      user,
      config,
      currentTime
    );
    await tx.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: refresh.tokenHash,
        expiresAt: refreshExpiresAt,
        userAgent: userAgent ? String(userAgent).slice(0, 512) : null,
      },
    });
    return { user, access, refresh, refreshExpiresAt, firstSignIn };
  }

  function sessionResponse(result, isNewUser) {
    if (result.firstSignIn) pointsChanged(result.user.id);
    return {
      tokenType: "Bearer",
      accessToken: result.access.token,
      expiresIn: result.access.expiresIn,
      expiresAt: result.access.expiresAt.toISOString(),
      refreshToken: result.refresh.token,
      refreshExpiresAt: result.refreshExpiresAt.toISOString(),
      isNewUser,
      // Send back as the x-nimbus-device-token header on later sign-ins.
      deviceToken: issueDeviceToken(result.user, getConfig().deviceTokenSecret, now()),
      user: formatAuthUser(result.user),
    };
  }

  function requireAdminIfAsked(user, loginAs) {
    if (loginAs === "admin" && !usesAdminSide(user.role)) {
      throw new AuthError(
        403,
        "ADMIN_ACCESS_DENIED",
        "Only admin and organizer accounts can sign in via Admin Login"
      );
    }
  }

  return {
    /**
     * Whether an address may sign in at all. The app asks before the slow Google steps,
     * so that a wrong account is refused at once. Sign-in itself checks again.
     */
    async checkEmail({ email }) {
      return { allowed: isEmailAllowed(email, getConfig()) };
    },

    /**
     * Verifies a Flutter Google Sign-In ID token, creates or updates the user
     * keyed by stable `googleSub`, and issues access + refresh tokens.
     *
     * @param {{ idToken: string, loginAs?: "student" | "admin", userAgent?: string | null }} input
     */
    async loginWithGoogle({ idToken, loginAs = "student", userAgent = null }) {
      const config = getConfig();
      const useFirebase = Boolean(config.firebaseProjectId);
      if (!useFirebase && config.googleClientIds.length === 0) {
        throw new AuthError(
          503,
          "GOOGLE_AUTH_NOT_CONFIGURED",
          "Google Sign-In is not configured on this server"
        );
      }

      const currentTime = now();
      const verified = useFirebase
        ? await verifyFirebaseToken(idToken, {
            projectId: config.firebaseProjectId,
            allowedEmailDomains: config.allowedEmailDomains,
            allowedEmails: config.allowedEmails,
            nowMs: currentTime.getTime(),
          })
        : await verifyGoogleToken(idToken, {
            clientIds: config.googleClientIds,
            allowedEmailDomains: config.allowedEmailDomains,
            allowedEmails: config.allowedEmails,
            nowMs: currentTime.getTime(),
          });

      if (!verified.ok) {
        const mapped = GOOGLE_FAILURE_MAP[verified.reason] ?? [
          401,
          "INVALID_GOOGLE_TOKEN",
          "Invalid Google ID token",
        ];
        throw new AuthError(mapped[0], mapped[1], mapped[2]);
      }

      const { claims } = verified;
      const db = await getDb();

      const result = await db.$transaction(async (tx) => {
        let isNewUser = false;
        let user = await tx.user.findUnique({
          where: { googleSub: claims.googleSub },
          select: USER_AUTH_SELECT,
        });

        if (!user) {
          const byEmail = await tx.user.findUnique({
            where: { email: claims.email },
            select: USER_AUTH_SELECT,
          });

          if (byEmail) {
            if (byEmail.googleSub && byEmail.googleSub !== claims.googleSub) {
              throw new AuthError(
                409,
                "ACCOUNT_CONFLICT",
                "This email is already linked to another Google account"
              );
            }
            if (!byEmail.isActive || byEmail.deletedAt !== null) {
              throw new AuthError(403, "USER_INACTIVE", "User account is inactive or deleted");
            }
            if (!byEmail.emailVerified) {
              // Sessions opened before anyone proved ownership of this address must end.
              await tx.refreshToken.updateMany({
                where: { userId: byEmail.id, revokedAt: null },
                data: { revokedAt: currentTime },
              });
            }
            user = await tx.user.update({
              where: { id: byEmail.id },
              data: {
                googleSub: claims.googleSub,
                emailVerified: claims.emailVerified,
                name: claims.name,
                pictureUrl: claims.pictureUrl,
                lastLoginAt: currentTime,
                // An email-registered account never proved it owns this address, so a
                // password set earlier must not survive Google linking (prevents
                // pre-registration account takeover).
                ...(byEmail.emailVerified ? {} : { passwordHash: null }),
              },
              select: USER_AUTH_SELECT,
            });
          } else {
            isNewUser = true;
            user = await tx.user.create({
              data: {
                googleSub: claims.googleSub,
                email: claims.email,
                emailVerified: claims.emailVerified,
                name: claims.name,
                pictureUrl: claims.pictureUrl,
                role: "STUDENT",
                isActive: true,
                lastLoginAt: currentTime,
              },
              select: USER_AUTH_SELECT,
            });
          }
        } else {
          if (!user.isActive || user.deletedAt !== null) {
            throw new AuthError(
              403,
              "USER_INACTIVE",
              "User account is inactive or deleted"
            );
          }

          try {
            user = await tx.user.update({
              where: { id: user.id },
              data: {
                email: claims.email,
                emailVerified: claims.emailVerified,
                name: claims.name,
                pictureUrl: claims.pictureUrl,
                lastLoginAt: currentTime,
              },
              select: USER_AUTH_SELECT,
            });
          } catch (err) {
            if (err?.code === "P2002") {
              throw new AuthError(
                409,
                "ACCOUNT_CONFLICT",
                "This email is already linked to another account"
              );
            }
            throw err;
          }
        }

        requireAdminIfAsked(user, loginAs);
        const session = await startSession(tx, user, config, currentTime, userAgent);
        return { ...session, isNewUser };
      });

      return sessionResponse(result, result.isNewUser);
    },

    /**
     * Email sign-up: creates a pending STUDENT account and emails a verification code.
     * Admin addresses (POINTS_ADMIN_EMAIL / ADMIN_EMAIL) cannot be self-registered.
     *
     * @param {{ email: string, password: string, name: string, userAgent?: string | null }} input
     */
    async registerWithEmail({ email, password, name, userAgent = null }) {
      const config = getConfig();

      if (config.reservedEmails.includes(email)) {
        throw new AuthError(
          403,
          "RESERVED_EMAIL",
          "This email address cannot be registered here"
        );
      }

      if (!isEmailAllowed(email, config)) {
        throw new AuthError(
          403,
          "DISALLOWED_EMAIL_DOMAIN",
          "This email domain is not allowed to sign up"
        );
      }

      const passwordHash = await hashPassword(password);
      const currentTime = now();
      const db = await getDb();
      const taken = () =>
        new AuthError(409, "EMAIL_ALREADY_REGISTERED", "An account with this email already exists");

      const existing = await db.user.findUnique({ where: { email }, select: USER_AUTH_SELECT });
      let user;
      if (existing) {
        // An unverified sign-up does not own the address yet, so it can be redone.
        const reusable =
          !existing.emailVerified &&
          !existing.googleSub &&
          existing.isActive &&
          existing.deletedAt === null &&
          String(existing.role).toUpperCase() === "STUDENT";
        if (!reusable) throw taken();
        user = await db.user.update({
          where: { id: existing.id },
          data: { passwordHash, name },
          select: USER_AUTH_SELECT,
        });
      } else {
        try {
          user = await db.user.create({
            data: { email, emailVerified: false, passwordHash, name, role: "STUDENT", isActive: true },
            select: USER_AUTH_SELECT,
          });
        } catch (err) {
          if (err?.code === "P2002") throw taken();
          throw err;
        }
      }

      await issueCode(db, user, "verify", currentTime);
      return { verificationRequired: true, email: user.email };
    },

    /**
     * Confirms the emailed code and signs the user in. Only the code proves who owns the
     * address, so the password (and name) sent with it replace whatever a pending sign-up
     * stored. A stranger who registered the address first leaves nothing behind.
     */
    async verifyEmail({ email, password, code, name = null, userAgent = null, clientIp = null }) {
      const config = getConfig();
      const passwordHash = await hashPassword(password);
      const currentTime = now();
      const db = await getDb();
      const found = await db.user.findUnique({ where: { email }, select: USER_AUTH_SELECT });
      if (!found || found.emailVerified || !found.isActive || found.deletedAt !== null) {
        throw invalidCode();
      }
      const result = await db.$transaction(async (tx) => {
        await consumeCode(tx, found.id, "verify", code, currentTime, clientIp);
        const user = await tx.user.update({
          where: { id: found.id },
          data: {
            emailVerified: true,
            passwordHash,
            ...(name ? { name } : {}),
            lastLoginAt: currentTime,
          },
          select: USER_AUTH_SELECT,
        });
        return startSession(tx, user, config, currentTime, userAgent);
      });
      return sessionResponse(result, true);
    },

    async resendVerification({ email }) {
      return sendCodeLater(email, "verify", (user) => !user.emailVerified);
    },

    async forgotPassword({ email }) {
      return sendCodeLater(email, "reset");
    },

    async resetPassword({ email, code, password, clientIp = null }) {
      const passwordHash = await hashPassword(password);
      const currentTime = now();
      const db = await getDb();
      const user = await db.user.findUnique({ where: { email }, select: USER_AUTH_SELECT });
      if (!user || !user.isActive || user.deletedAt !== null) throw invalidCode();
      const updated = await db.$transaction(async (tx) => {
        await consumeCode(tx, user.id, "reset", code, currentTime, clientIp);
        // Receiving the code proves ownership of the address.
        const row = await tx.user.update({
          where: { id: user.id },
          data: { passwordHash, emailVerified: true, tokenVersion: { increment: 1 } },
          select: { email: true, tokenVersion: true },
        });
        await tx.refreshToken.updateMany({
          where: { userId: user.id, revokedAt: null },
          data: { revokedAt: currentTime },
        });
        return row;
      });
      accountChanged(user.id);
      return {
        passwordReset: true,
        // The code proved ownership, so this device can sign in even during an attack.
        deviceToken: issueDeviceToken(updated, getConfig().deviceTokenSecret, currentTime),
      };
    },

    /** Ends every other session and returns a fresh one for this device. */
    async changePassword({ userId, currentPassword, newPassword, userAgent = null }) {
      const config = getConfig();
      const currentTime = now();
      const db = await getDb();
      const found = await db.user.findUnique({
        where: { id: userId },
        select: { ...USER_AUTH_SELECT, passwordHash: true },
      });
      if (!found || !found.isActive || found.deletedAt !== null) {
        throw new AuthError(403, "USER_INACTIVE", "User account is inactive or deleted");
      }
      if (!(await verifyPassword(currentPassword, found.passwordHash))) {
        throw new AuthError(401, "INVALID_CREDENTIALS", "Current password is incorrect");
      }
      const passwordHash = await hashPassword(newPassword);

      const result = await db.$transaction(async (tx) => {
        const user = await tx.user.update({
          where: { id: found.id },
          data: { passwordHash, tokenVersion: { increment: 1 } },
          select: USER_AUTH_SELECT,
        });
        await tx.refreshToken.updateMany({
          where: { userId: found.id, revokedAt: null },
          data: { revokedAt: currentTime },
        });
        return startSession(tx, user, config, currentTime, userAgent);
      });
      accountChanged(found.id);
      return sessionResponse(result, false);
    },

    /**
     * Email sign-in. Unknown email and wrong password return the same generic error and
     * cost the same time (no account enumeration). `loginAs: "admin"` additionally
     * requires an ADMIN or ORGANIZER account, matching the Google flow.
     *
     * @param {{ email: string, password: string, loginAs?: "student" | "admin", userAgent?: string | null }} input
     */
    async loginWithEmail({ email, password, loginAs = "student", userAgent = null }) {
      const config = getConfig();
      const currentTime = now();
      const db = await getDb();

      const found = await db.user.findUnique({
        where: { email },
        select: { ...USER_AUTH_SELECT, passwordHash: true },
      });

      const valid = found
        ? await verifyPassword(password, found.passwordHash)
        : await burnPasswordCheck(password);
      if (!found || !valid) {
        throw new AuthError(401, "INVALID_CREDENTIALS", "Invalid email or password");
      }
      if (!found.isActive || found.deletedAt !== null) {
        throw new AuthError(403, "USER_INACTIVE", "User account is inactive or deleted");
      }
      if (!found.emailVerified) {
        throw new AuthError(403, "EMAIL_NOT_VERIFIED", "Verify your email before signing in");
      }
      requireAdminIfAsked(found, loginAs);

      const result = await db.$transaction(async (tx) => {
        const user = await tx.user.update({
          where: { id: found.id },
          data: { lastLoginAt: currentTime },
          select: USER_AUTH_SELECT,
        });
        return startSession(tx, user, config, currentTime, userAgent);
      });

      return sessionResponse(result, false);
    },

    /**
     * Rotates a valid refresh token and issues a fresh access + refresh pair.
     * Detects reuse of already-revoked tokens and revokes the user's sessions.
     *
     * @param {{ refreshToken: string, userAgent?: string | null }} input
     */
    async refreshSession({ refreshToken, userAgent = null }) {
      const config = getConfig();
      const currentTime = now();
      const db = await getDb();
      const tokenHash = hashRefreshToken(refreshToken);

      const stored = await db.refreshToken.findUnique({
        where: { tokenHash },
        select: {
          id: true,
          userId: true,
          expiresAt: true,
          revokedAt: true,
          rotatedAt: true,
          user: { select: USER_AUTH_SELECT },
        },
      });

      if (!stored) {
        throw new AuthError(401, "INVALID_REFRESH_TOKEN", "Invalid refresh token");
      }

      if (stored.revokedAt) {
        // Replay of a rotated token suggests theft: end every session. A token revoked
        // by logout or a password change is simply rejected.
        if (stored.rotatedAt) {
          await db.refreshToken.updateMany({
            where: { userId: stored.userId, revokedAt: null },
            data: { revokedAt: currentTime },
          });
        }
        throw new AuthError(
          401,
          "REFRESH_TOKEN_REVOKED",
          "Refresh token has been revoked"
        );
      }

      if (stored.expiresAt <= currentTime) {
        throw new AuthError(
          401,
          "REFRESH_TOKEN_EXPIRED",
          "Refresh token has expired"
        );
      }

      if (
        !stored.user ||
        !stored.user.isActive ||
        stored.user.deletedAt !== null
      ) {
        throw new AuthError(
          403,
          "USER_INACTIVE",
          "User account is inactive or deleted"
        );
      }

      const rotated = await db.$transaction(async (tx) => {
        const revoked = await tx.refreshToken.updateMany({
          where: { id: stored.id, revokedAt: null },
          data: { revokedAt: currentTime, rotatedAt: currentTime },
        });

        if (revoked.count === 0) {
          throw new AuthError(
            401,
            "REFRESH_TOKEN_REVOKED",
            "Refresh token has already been used"
          );
        }

        const tokens = issueSessionTokens(stored.user, config, currentTime);
        await tx.refreshToken.create({
          data: {
            userId: stored.user.id,
            tokenHash: tokens.refresh.tokenHash,
            expiresAt: tokens.refreshExpiresAt,
            userAgent: userAgent ? String(userAgent).slice(0, 512) : null,
          },
        });

        return tokens;
      });

      return {
        tokenType: "Bearer",
        accessToken: rotated.access.token,
        expiresIn: rotated.access.expiresIn,
        expiresAt: rotated.access.expiresAt.toISOString(),
        refreshToken: rotated.refresh.token,
        refreshExpiresAt: rotated.refreshExpiresAt.toISOString(),
        user: formatAuthUser(stored.user),
      };
    },

    /**
     * Revokes a single refresh token (idempotent logout).
     * @param {{ refreshToken: string }} input
     */
    async logout({ refreshToken }) {
      const db = await getDb();
      const currentTime = now();
      const tokenHash = hashRefreshToken(refreshToken);

      await db.refreshToken.updateMany({
        where: { tokenHash, revokedAt: null },
        data: { revokedAt: currentTime },
      });

      return { loggedOut: true };
    },

    /**
     * Revokes all active refresh tokens for the authenticated user.
     * @param {{ userId: string }} input
     */
    async logoutAll({ userId }) {
      if (!userId) {
        throw new AuthError(401, "UNAUTHENTICATED", "Authentication required");
      }
      const db = await getDb();
      const currentTime = now();

      const res = await db.$transaction(async (tx) => {
        // Raising the version rejects every access token already issued.
        await tx.user.update({
          where: { id: userId },
          data: { tokenVersion: { increment: 1 } },
        });
        return tx.refreshToken.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: currentTime },
        });
      });

      accountChanged(userId);
      return { loggedOut: true, revokedSessions: res.count };
    },

    /**
     * Returns the current authenticated user's identity record.
     * @param {string} userId
     */
    async getMe(userId) {
      if (!userId) {
        throw new AuthError(401, "UNAUTHENTICATED", "Authentication required");
      }
      const db = await getDb();
      const user = await db.user.findUnique({
        where: { id: userId },
        select: USER_AUTH_SELECT,
      });

      if (!user) {
        throw new AuthError(401, "UNAUTHENTICATED", "Authenticated user not found");
      }
      if (!user.isActive || user.deletedAt !== null) {
        throw new AuthError(
          403,
          "USER_INACTIVE",
          "User account is inactive or deleted"
        );
      }

      return { user: formatAuthUser(user) };
    },
  };
}

const defaultAuthService = createAuthService();

export const loginWithGoogle = (...args) =>
  defaultAuthService.loginWithGoogle(...args);
export const checkEmail = (...args) => defaultAuthService.checkEmail(...args);
export const refreshSession = (...args) =>
  defaultAuthService.refreshSession(...args);
export const logout = (...args) => defaultAuthService.logout(...args);
export const logoutAll = (...args) => defaultAuthService.logoutAll(...args);
export const getMe = (...args) => defaultAuthService.getMe(...args);
export const registerWithEmail = (...args) => defaultAuthService.registerWithEmail(...args);
export const loginWithEmail = (...args) => defaultAuthService.loginWithEmail(...args);
export const verifyEmail = (...args) => defaultAuthService.verifyEmail(...args);
export const resendVerification = (...args) => defaultAuthService.resendVerification(...args);
export const forgotPassword = (...args) => defaultAuthService.forgotPassword(...args);
export const resetPassword = (...args) => defaultAuthService.resetPassword(...args);
export const changePassword = (...args) => defaultAuthService.changePassword(...args);
