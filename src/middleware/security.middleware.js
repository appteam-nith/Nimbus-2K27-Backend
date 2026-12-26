/**
 * Production security headers, configurable CORS, and lightweight HTTP request logging
 * with zero external dependencies.
 */

/**
 * Sets baseline HTTP security headers on every response.
 */
export function securityHeaders(_req, res, next) {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("X-Frame-Options", "DENY");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-DNS-Prefetch-Control", "off");
  res.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
}

/**
 * Creates a CORS middleware from a comma-separated origins string.
 * - If `allowedOrigins` contains `*`, allows any origin.
 * - If `allowedOrigins` is empty outside production, reflects the request origin for local dev.
 * - In production with empty `allowedOrigins`, omits `Access-Control-Allow-Origin` (mobile native clients do not need CORS).
 *
 * @param {{ allowedOrigins?: string, isProd?: boolean }} [options]
 */
export function createCorsMiddleware({
  allowedOrigins = process.env.CORS_ALLOWED_ORIGINS ?? "",
  isProd = process.env.NODE_ENV === "production",
} = {}) {
  const list = allowedOrigins
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const allowAll = list.includes("*") || (!isProd && list.length === 0);
  const allowedSet = new Set(list);

  return function corsMiddleware(req, res, next) {
    const origin = req.get?.("origin");
    if (origin) {
      if (allowAll) {
        res.set("Access-Control-Allow-Origin", "*");
      } else if (allowedSet.has(origin)) {
        res.set("Access-Control-Allow-Origin", origin);
        res.set("Vary", "Origin");
      }
    }

    res.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.set(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization,x-device-id,x-nimbus-device-token,x-dev-user-id,x-dev-user-role"
    );

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    next();
  };
}

/**
 * Concise HTTP request logger (disabled when NODE_ENV === "test").
 */
export function requestLogger(req, res, next) {
  if (process.env.NODE_ENV === "test") {
    return next();
  }

  const start = Date.now();
  res.on("finish", () => {
    const durationMs = Date.now() - start;
    console.log(
      `[HTTP] ${req.method} ${req.originalUrl || req.url} ${res.statusCode} ${durationMs}ms`
    );
  });

  next();
}
