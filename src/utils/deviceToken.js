/**
 * Proof that this device has signed in to (or reset the password of) an account.
 * It grants no access. It only lets the owner past the per-email failure cap,
 * so strangers' failed guesses cannot lock them out.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const DEVICE_TOKEN_HEADER = "x-nimbus-device-token";
const TTL_SECONDS = 180 * 24 * 60 * 60;

const sign = (email, exp, secret) =>
  createHmac("sha256", secret).update(`device:${email}:${exp}`).digest("base64url");

export function issueDeviceToken(email, secret, now = new Date()) {
  const exp = Math.floor(now.getTime() / 1000) + TTL_SECONDS;
  return `${exp}.${sign(email.toLowerCase(), exp, secret)}`;
}

export function isDeviceTokenValid(token, email, secret, now = new Date()) {
  if (typeof token !== "string" || !email) return false;
  const match = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match || Number(match[1]) * 1000 <= now.getTime()) return false;
  const expected = Buffer.from(sign(email.toLowerCase(), Number(match[1]), secret));
  const given = Buffer.from(match[2]);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
