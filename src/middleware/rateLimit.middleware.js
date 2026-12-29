/**
 * Lightweight in-memory sliding-window rate limiter with zero external dependencies.
 * Suitable for single-instance Express deployments; swap the store for Redis if scaling horizontally.
 */

/**
 * Extracts a client IP identifier from the Express request.
 * @param {import("express").Request} req
 * @returns {string}
 */
export function getClientIp(req) {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

// Above this many callers in one window, the ones that were quiet the longest are dropped.
const MAX_KEYS = 50_000;

/**
 * Creates an Express rate-limiting middleware using a sliding window of timestamps.
 *
 * @param {{
 *   windowMs: number,
 *   max: number,
 *   keyGenerator?: (req: any) => string,
 *   code?: string,
 *   message?: string,
 *   now?: () => number,
 *   skip?: (req: any) => boolean,
 *   countIf?: (res: any) => boolean,
 *   maxKeys?: number,
 * }} options
 */
export function createRateLimiter({
  windowMs,
  max,
  keyGenerator = (req) =>
    req.user?.id ? `user:${req.user.id}` : `ip:${getClientIp(req)}`,
  code = "RATE_LIMITED",
  message = "Too many requests. Please wait a moment before trying again.",
  now = () => Date.now(),
  skip,
  countIf,
  maxKeys = MAX_KEYS,
} = {}) {
  if (!Number.isInteger(windowMs) || windowMs <= 0) {
    throw new Error("windowMs must be a positive integer");
  }
  if (!Number.isInteger(max) || max <= 0) {
    throw new Error("max must be a positive integer");
  }

  /** @type {Map<string, number[]>} */
  const buckets = new Map();

  // Runs on a timer, so no request pays for it.
  setInterval(() => {
    const cutoff = now() - windowMs;
    for (const [key, timestamps] of buckets) {
      if (!(timestamps.at(-1) > cutoff)) buckets.delete(key);
    }
  }, windowMs).unref();

  return function rateLimitMiddleware(req, res, next) {
    if (skip && skip(req)) return next();

    const currentMs = now();

    const key = String(keyGenerator(req) || "anonymous");
    const cutoff = currentMs - windowMs;
    const existing = buckets.get(key) ?? [];
    const recent = existing.filter((t) => t > cutoff);

    if (recent.length >= max) {
      const oldestInWindow = recent[0];
      const retryAfterMs = Math.max(1, oldestInWindow + windowMs - currentMs);
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);

      res.set("Retry-After", String(retryAfterSeconds));
      res.set("X-RateLimit-Limit", String(max));
      res.set("X-RateLimit-Remaining", "0");
      res.set(
        "X-RateLimit-Reset",
        String(Math.ceil((oldestInWindow + windowMs) / 1000))
      );

      res.status(429).json({
        success: false,
        code,
        message,
        retryAfterSeconds,
      });
      return;
    }

    recent.push(currentMs);
    // Added again at the end, so the first key is always the one quiet the longest.
    buckets.delete(key);
    buckets.set(key, recent);
    if (buckets.size > maxKeys) buckets.delete(buckets.keys().next().value);

    // With countIf, the slot is reserved now (so bursts cannot slip through) and
    // returned afterwards if the response turns out not to count.
    if (countIf) {
      res.on("finish", () => {
        if (countIf(res)) return;
        const list = buckets.get(key);
        const i = list ? list.indexOf(currentMs) : -1;
        if (i !== -1) list.splice(i, 1);
      });
    }

    res.set("X-RateLimit-Limit", String(max));
    res.set("X-RateLimit-Remaining", String(Math.max(0, max - recent.length)));
    res.set(
      "X-RateLimit-Reset",
      String(Math.ceil((recent[0] + windowMs) / 1000))
    );

    next();
  };
}

export function readPositiveLimit(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Per-user scan throttle: prevents rapid scan spam from one account. */
export const scanUserRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: readPositiveLimit(process.env.SCAN_USER_RATE_LIMIT, 10),
  keyGenerator: (req) =>
    req.user?.id ? `scan:user:${req.user.id}` : `scan:ip:${getClientIp(req)}`,
  message: "Too many scan attempts from this account. Please wait a minute.",
});

/** Per-IP scan throttle: guards against multiple accounts scanning from one device/network. */
export const scanIpRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: readPositiveLimit(process.env.SCAN_IP_RATE_LIMIT, 300),
  keyGenerator: (req) => `scan:ip:${getClientIp(req)}`,
  message: "Too many scan attempts from this network or device. Please wait a minute.",
});

/** Presenter QR polling throttle. */
export const presenterCodeRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 60,
  keyGenerator: (req) =>
    req.user?.id ? `qr:code:${req.user.id}` : `qr:code:ip:${getClientIp(req)}`,
  message: "Too many QR refresh requests. Please slow down polling.",
});

/** Presenter session start/stop throttle. */
export const presenterSessionRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 20,
  keyGenerator: (req) =>
    req.user?.id
      ? `qr:session:${req.user.id}`
      : `qr:session:ip:${getClientIp(req)}`,
  message: "Too many session management requests. Please wait a moment.",
});

/** Feedback submission and pending-list throttle. */
export const feedbackRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  keyGenerator: (req) =>
    req.user?.id ? `feedback:${req.user.id}` : `feedback:ip:${getClientIp(req)}`,
  message: "Too many feedback requests. Please wait a minute.",
});

const perUser = (name) => (req) =>
  req.user?.id ? `${name}:${req.user.id}` : `${name}:ip:${getClientIp(req)}`;

/** Making a QR image keeps the processor busy, so this one is strict. */
export const qrRenderRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  keyGenerator: perUser("qr:render"),
  message: "Too many QR images requested. Please wait a minute.",
});

/** Students leaderboard. A long scroll in the app asks for one page after another. */
export const studentsBoardRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 60,
  keyGenerator: perUser("board"),
});

/** Club pictures and posters. A whole campus behind one address may open them at once. */
export const pictureRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 6000,
  keyGenerator: (req) => `picture:ip:${getClientIp(req)}`,
});

/** Attendee list. The app loads all pages of an event at once, 100 names on each. */
export const attendeesRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 120,
  keyGenerator: perUser("attendees"),
});

/** Every other signed-in route. */
export const apiRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 120,
  keyGenerator: perUser("api"),
});

const publicUserRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 120,
  skip: (req) => !req.user?.id,
  keyGenerator: perUser("public"),
});

const publicIpRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: readPositiveLimit(process.env.PUBLIC_IP_RATE_LIMIT, 300),
  skip: (req) => Boolean(req.user?.id),
  keyGenerator: (req) => `public:ip:${getClientIp(req)}`,
});

/**
 * Routes that also work without an account. Signed-in callers are counted one by one,
 * because the campus Wi-Fi puts many of them behind one address.
 */
export const publicRateLimiter = [publicUserRateLimiter, publicIpRateLimiter];
