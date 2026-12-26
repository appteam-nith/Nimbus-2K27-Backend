export const DEFAULT_QR_ROTATION_SECONDS = 10;
export const DEFAULT_QR_GRACE_SECONDS = 5;
export const MIN_QR_ROTATION_SECONDS = 5;
export const MAX_QR_ROTATION_SECONDS = 300;
export const MIN_QR_SECRET_LENGTH = 32;

/**
 * Parses an optional integer environment variable.
 * @param {string | undefined} raw
 * @param {string} name
 * @param {number} fallback
 */
function readInteger(raw, name, fallback) {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a whole number of seconds`);
  }
  return Number(raw.trim());
}

/**
 * Loads and validates the dynamic-QR settings.
 *
 *  QR_SIGNING_SECRET      required, >= 32 chars, never commit it
 *  QR_ROTATION_SECONDS    how often the code on screen changes (default 10)
 *  QR_GRACE_SECONDS       extra time an old code is still accepted (default 5)
 *
 * The grace period may not exceed the rotation period, which guarantees at most
 * two codes are ever valid at the same time.
 *
 * @param {Record<string, string | undefined>} [env]
 */
export function loadQrConfig(env = process.env) {
  const secret = env.QR_SIGNING_SECRET;
  if (typeof secret !== "string" || secret.length < MIN_QR_SECRET_LENGTH) {
    throw new Error(
      `QR_SIGNING_SECRET must be set to at least ${MIN_QR_SECRET_LENGTH} characters`
    );
  }

  const rotationSeconds = readInteger(
    env.QR_ROTATION_SECONDS,
    "QR_ROTATION_SECONDS",
    DEFAULT_QR_ROTATION_SECONDS
  );
  if (
    rotationSeconds < MIN_QR_ROTATION_SECONDS ||
    rotationSeconds > MAX_QR_ROTATION_SECONDS
  ) {
    throw new Error(
      `QR_ROTATION_SECONDS must be between ${MIN_QR_ROTATION_SECONDS} and ${MAX_QR_ROTATION_SECONDS}`
    );
  }

  const graceSeconds = readInteger(
    env.QR_GRACE_SECONDS,
    "QR_GRACE_SECONDS",
    DEFAULT_QR_GRACE_SECONDS
  );
  if (graceSeconds > rotationSeconds) {
    throw new Error("QR_GRACE_SECONDS must not exceed QR_ROTATION_SECONDS");
  }

  const rawRequireDevice = env.QR_REQUIRE_DEVICE_ID?.trim().toLowerCase();
  if (
    rawRequireDevice !== undefined &&
    rawRequireDevice !== "" &&
    rawRequireDevice !== "true" &&
    rawRequireDevice !== "false"
  ) {
    throw new Error("QR_REQUIRE_DEVICE_ID must be true or false");
  }
  // On unless explicitly disabled: without a device ID the same-phone guard cannot run.
  const requireDeviceId = rawRequireDevice !== "false";

  return Object.freeze({
    secret,
    rotationSeconds,
    graceSeconds,
    rotationMs: rotationSeconds * 1000,
    graceMs: graceSeconds * 1000,
    requireDeviceId,
  });
}

let cachedConfig;

/**
 * Process-wide config, validated once. Call it at startup so a missing secret
 * fails the boot instead of the first request.
 */
export function getQrConfig() {
  if (!cachedConfig) cachedConfig = loadQrConfig();
  return cachedConfig;
}
