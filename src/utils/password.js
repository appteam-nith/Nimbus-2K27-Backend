import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/**
 * Password hashing for email sign-in, using Node's built-in scrypt (no extra dependency).
 * Stored format:  scrypt$N$r$p$<salt base64url>$<hash base64url>
 * The parameters travel with the hash, so they can be raised later without breaking old users.
 */

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128; // scrypt cost grows with input size; cap it

const N = 16384;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;
const MAX_N = 1 << 20; // never trust a stored cost beyond this

function derive(password, salt, n, r, p, keyLength) {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize("NFKC"),
      salt,
      keyLength,
      { N: n, r, p, maxmem: 256 * n * r },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
}

/** @param {string} password */
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt, N, R, P, KEY_LENGTH);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/**
 * Constant-time check. Returns false (never throws) for a malformed stored hash.
 * @param {string} password
 * @param {string | null | undefined} stored
 */
export async function verifyPassword(password, stored) {
  if (typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (![n, r, p].every(Number.isInteger) || n < 2 || n > MAX_N || r < 1 || p < 1) {
    return false;
  }

  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  if (salt.length === 0 || expected.length === 0) return false;

  try {
    const actual = await derive(password, salt, n, r, p, expected.length);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

let dummyHash;
/**
 * Verifies against a throwaway hash so "unknown email" costs the same time as
 * "wrong password" (stops account enumeration through response timing).
 */
export async function burnPasswordCheck(password) {
  dummyHash ??= await hashPassword("nimbus-timing-equaliser");
  await verifyPassword(password, dummyHash);
  return false;
}
