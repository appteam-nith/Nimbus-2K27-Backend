import { getAuthConfig } from "../config/auth.config.js";
import { isDevOrTest } from "../config/runtimeEnv.js";
import { verifyAccessToken } from "../utils/jwt.js";

/**
 * Authentication & Authorization Middleware (Member 3)
 *
 * Contract for all downstream modules:
 *   req.user = { id: string (UUID), role: "STUDENT" | "ORGANIZER" | "ADMIN" }
 *
 * Primary authentication:
 *   `Authorization: Bearer <accessToken>` (verified HS256 JWT in all environments).
 *
 * Development / test fallback. Needs ALLOW_DEV_AUTH_HEADERS=true and is active
 * only when NODE_ENV is "development" or "test":
 *   `x-dev-user-id: <user-uuid>` and optional `x-dev-user-role`.
 */

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_ROLES = new Set(["STUDENT", "ORGANIZER", "ADMIN"]);

function tryDevHeaderAuth(req) {
  if (!isDevOrTest()) return null;
  if (process.env.ALLOW_DEV_AUTH_HEADERS !== "true") return null;

  const rawUserId = req.get?.("x-dev-user-id")?.trim();
  if (!rawUserId) return null;

  if (!UUID_REGEX.test(rawUserId)) {
    return { error: { status: 401, code: "INVALID_ACCESS_TOKEN", message: "Invalid authentication credentials" } };
  }

  const rawRole = req.get?.("x-dev-user-role")?.trim().toUpperCase();
  const role = rawRole && VALID_ROLES.has(rawRole) ? rawRole : "STUDENT";
  return { user: { id: rawUserId, role } };
}

function verifyBearerHeader(authHeader, { getConfig = getAuthConfig, nowMs } = {}) {
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) {
    return {
      error: {
        status: 401,
        code: "INVALID_ACCESS_TOKEN",
        message: "Invalid Authorization header format",
      },
    };
  }

  const config = getConfig();
  const verified = verifyAccessToken(match[1].trim(), {
    secret: config.accessSecret,
    issuer: config.issuer,
    ...(nowMs !== undefined ? { nowMs } : {}),
  });

  if (!verified.ok) {
    return {
      error:
        verified.reason === "EXPIRED"
          ? {
              status: 401,
              code: "ACCESS_TOKEN_EXPIRED",
              message: "Access token has expired",
            }
          : {
              status: 401,
              code: "INVALID_ACCESS_TOKEN",
              message: "Invalid authentication credentials",
            },
    };
  }

  const role = String(verified.payload.role).toUpperCase();
  if (!UUID_REGEX.test(verified.payload.sub) || !VALID_ROLES.has(role)) {
    return {
      error: {
        status: 401,
        code: "INVALID_ACCESS_TOKEN",
        message: "Invalid authentication credentials",
      },
    };
  }

  return {
    user: { id: verified.payload.sub, role },
    tokenVersion: typeof verified.payload.tv === "number" ? verified.payload.tv : undefined,
  };
}

/** Rejects a still-valid token whose account has since been deactivated, deleted, or reset. */
async function checkAccount(findUser, req, res, next, tokenVersion) {
  try {
    const user = await findUser(req.user.id);
    if (user && (!user.isActive || user.deletedAt !== null)) {
      return res.status(403).json({
        success: false,
        code: "USER_INACTIVE",
        message: "User account is inactive or deleted",
      });
    }
    if (
      user &&
      typeof tokenVersion === "number" &&
      typeof user.tokenVersion === "number" &&
      user.tokenVersion !== tokenVersion
    ) {
      return res.status(401).json({
        success: false,
        code: "INVALID_ACCESS_TOKEN",
        message: "Session has been invalidated; please sign in again",
      });
    }
    // The database decides the role, so a change applies to tokens already issued.
    if (user?.role) req.user.role = user.role;
    return next();
  } catch (err) {
    return next(err);
  }
}

async function findAccount(id) {
  const { prisma } = await import("../lib/prisma.js");
  return prisma.user.findUnique({
    where: { id },
    select: { isActive: true, deletedAt: true, tokenVersion: true, role: true },
  });
}

/**
 * Factory for requireAuth so unit tests can inject config/clock.
 * @param {{ getConfig?: typeof getAuthConfig, now?: () => number }} [deps]
 */
export function createRequireAuth({ getConfig = getAuthConfig, now, findUser } = {}) {
  return function requireAuth(req, res, next) {
    const authHeader = req.get?.("authorization");
    if (authHeader && authHeader.trim() !== "") {
      const result = verifyBearerHeader(authHeader, {
        getConfig,
        nowMs: now ? now() : undefined,
      });
      if (result.error) {
        return res.status(result.error.status).json({
          success: false,
          code: result.error.code,
          message: result.error.message,
        });
      }
      req.user = result.user;
      return findUser ? checkAccount(findUser, req, res, next, result.tokenVersion) : next();
    }

    const devResult = tryDevHeaderAuth(req);
    if (devResult?.error) {
      return res.status(devResult.error.status).json({
        success: false,
        code: devResult.error.code,
        message: devResult.error.message,
      });
    }
    if (devResult?.user) {
      req.user = devResult.user;
      return next();
    }

    return res.status(401).json({
      success: false,
      code: "UNAUTHENTICATED",
      message: "Authentication required",
    });
  };
}

/**
 * Factory for optionalAuth (attaches req.user if present, otherwise proceeds unauthenticated).
 * @param {{ getConfig?: typeof getAuthConfig, now?: () => number }} [deps]
 */
export function createOptionalAuth({ getConfig = getAuthConfig, now, findUser } = {}) {
  return function optionalAuth(req, res, next) {
    const authHeader = req.get?.("authorization");
    if (authHeader && authHeader.trim() !== "") {
      const result = verifyBearerHeader(authHeader, {
        getConfig,
        nowMs: now ? now() : undefined,
      });
      if (result.error) {
        return res.status(result.error.status).json({
          success: false,
          code: result.error.code,
          message: result.error.message,
        });
      }
      req.user = result.user;
      return findUser ? checkAccount(findUser, req, res, next, result.tokenVersion) : next();
    }

    const devResult = tryDevHeaderAuth(req);
    if (devResult?.user) {
      req.user = devResult.user;
    }

    return next();
  };
}

/**
 * Reusable role-based authorization middleware.
 * @param {...("STUDENT" | "ORGANIZER" | "ADMIN")} allowedRoles
 */
export function requireRole(...allowedRoles) {
  const normalized = new Set(allowedRoles.map((r) => String(r).toUpperCase()));

  return function roleMiddleware(req, res, next) {
    if (!req.user?.id) {
      return res.status(401).json({
        success: false,
        code: "UNAUTHENTICATED",
        message: "Authentication required",
      });
    }

    const userRole = String(req.user.role ?? "").toUpperCase();
    if (!normalized.has(userRole)) {
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN",
        message: "Insufficient permissions",
      });
    }

    return next();
  };
}

export const requireAuth = createRequireAuth({ findUser: findAccount });
export const optionalAuth = createOptionalAuth({ findUser: findAccount });

export default requireAuth;
