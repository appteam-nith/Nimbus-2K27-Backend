import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Rotating QR codes without a database write per rotation.
 *
 * Each qr_sessions row owns a secret key that is DERIVED, never stored:
 *
 *   sessionKey = HMAC-SHA256(QR_SIGNING_SECRET, "session-key:" + sessionId)
 *
 * Time is cut into fixed steps of `rotationMs`. The code shown during step
 * `counter = floor(now / rotationMs)` is:
 *
 *   v1.<sessionId>.<counter>.<mac>
 *   mac = first 16 bytes of HMAC-SHA256(sessionKey, "v1.<sessionId>.<counter>"), base64url
 *
 * A code is accepted by the server while
 *
 *   counter * rotationMs  <=  now  <  (counter + 1) * rotationMs + graceMs
 *
 * i.e. for its own step PLUS a short grace period after it has been replaced on
 * screen. Because graceMs <= rotationMs, at most two codes are valid at any instant.
 * All time comparisons use SERVER time; device clocks never matter.
 *
 * Only node:crypto is used, so this module is pure and trivially unit-testable.
 */

export const QR_TOKEN_VERSION = "v1";

const MAC_BYTES = 16;

const PAYLOAD_REGEX =
  /^v1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d{1,15})\.([A-Za-z0-9_-]{22})$/i;

/**
 * Derives the per-session signing key from the server secret.
 * @param {string} secret QR_SIGNING_SECRET
 * @param {string} sessionId
 * @returns {Buffer}
 */
export function deriveSessionKey(secret, sessionId) {
  return createHmac("sha256", secret)
    .update(`session-key:${String(sessionId).toLowerCase()}`)
    .digest();
}

/**
 * One-way fingerprint of a session key. This is what goes into
 * qr_sessions.token_hash, so a database leak never exposes a usable key.
 * @param {Buffer} sessionKey
 * @returns {string} 64-char hex SHA-256
 */
export function fingerprintSessionKey(sessionKey) {
  return createHash("sha256").update(sessionKey).digest("hex");
}

/**
 * Hashes a client-reported device identifier using HMAC-SHA256 so raw device IDs
 * are never stored in the database and cannot be reversed if leaked.
 * @param {string} secret QR_SIGNING_SECRET
 * @param {string} deviceId
 * @returns {string} 64-char hex HMAC-SHA256
 */
export function hashDeviceId(secret, deviceId) {
  return createHmac("sha256", secret)
    .update(`device:${String(deviceId).trim()}`)
    .digest("hex");
}

/**
 * Index of the rotation step that contains `nowMs`.
 * @param {number} nowMs
 * @param {number} rotationMs
 * @returns {number}
 */
export function counterAt(nowMs, rotationMs) {
  return Math.floor(nowMs / rotationMs);
}

/**
 * Time window of one code.
 *  - validFromMs:      first instant the code is accepted (and shown)
 *  - rotatesAtMs:      instant the presenter must replace it on screen
 *  - acceptedUntilMs:  first instant the server rejects it (rotatesAt + grace)
 * @param {number} counter
 * @param {{ rotationMs: number, graceMs: number }} timing
 */
export function windowFor(counter, { rotationMs, graceMs }) {
  const validFromMs = counter * rotationMs;
  const rotatesAtMs = (counter + 1) * rotationMs;
  return {
    validFromMs,
    rotatesAtMs,
    acceptedUntilMs: rotatesAtMs + graceMs,
  };
}

function computeMac(sessionKey, sessionId, counter) {
  return createHmac("sha256", sessionKey)
    .update(`${QR_TOKEN_VERSION}.${sessionId}.${counter}`)
    .digest()
    .subarray(0, MAC_BYTES);
}

/**
 * Builds the QR payload string for one step of one session.
 * @param {Buffer} sessionKey
 * @param {string} sessionId
 * @param {number} counter
 * @returns {string}
 */
export function signCode(sessionKey, sessionId, counter) {
  const id = String(sessionId).toLowerCase();
  const mac = computeMac(sessionKey, id, counter).toString("base64url");
  return `${QR_TOKEN_VERSION}.${id}.${counter}.${mac}`;
}

/**
 * Splits a payload into its parts without checking the signature.
 * @param {unknown} payload
 * @returns {{ sessionId: string, counter: number, mac: string } | null}
 */
export function parsePayload(payload) {
  if (typeof payload !== "string" || payload.length > 200) return null;
  const match = PAYLOAD_REGEX.exec(payload);
  if (!match) return null;

  const counter = Number(match[2]);
  if (!Number.isSafeInteger(counter)) return null;

  return { sessionId: match[1].toLowerCase(), counter, mac: match[3] };
}

/**
 * Verifies a scanned payload: integrity first, then the time window.
 * Integrity needs no database lookup, so forged codes are rejected cheaply and
 * a forged code cannot be used to probe which sessions exist.
 *
 * @param {{
 *   secret: string,
 *   payload: unknown,
 *   nowMs: number,
 *   rotationMs: number,
 *   graceMs: number,
 * }} input
 * @returns {{ ok: true, sessionId: string, counter: number, window: ReturnType<typeof windowFor> }
 *   | { ok: false, reason: "MALFORMED" | "BAD_SIGNATURE" | "NOT_YET_VALID" | "EXPIRED" }}
 */
export function verifyCode({ secret, payload, nowMs, rotationMs, graceMs }) {
  const parsed = parsePayload(payload);
  if (!parsed) return { ok: false, reason: "MALFORMED" };

  const key = deriveSessionKey(secret, parsed.sessionId);
  const expected = computeMac(key, parsed.sessionId, parsed.counter);
  const given = Buffer.from(parsed.mac, "base64url");

  // Re-encoding rejects non-canonical base64url spellings of the same bytes.
  if (
    given.length !== MAC_BYTES ||
    given.toString("base64url") !== parsed.mac ||
    !timingSafeEqual(given, expected)
  ) {
    return { ok: false, reason: "BAD_SIGNATURE" };
  }

  const window = windowFor(parsed.counter, { rotationMs, graceMs });
  if (nowMs < window.validFromMs) return { ok: false, reason: "NOT_YET_VALID" };
  if (nowMs >= window.acceptedUntilMs) return { ok: false, reason: "EXPIRED" };

  return {
    ok: true,
    sessionId: parsed.sessionId,
    counter: parsed.counter,
    window,
  };
}
