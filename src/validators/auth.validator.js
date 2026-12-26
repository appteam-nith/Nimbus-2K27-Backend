import { HttpError } from "../utils/httpError.js";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "../utils/password.js";

const MAX_ID_TOKEN_LENGTH = 8192;
const MAX_REFRESH_TOKEN_LENGTH = 512;
const MAX_EMAIL_LENGTH = 254;
const MAX_NAME_LENGTH = 100;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validates POST /api/v1/auth/google request body.
 * @param {unknown} body
 * @returns {{ idToken: string }}
 */
export function validateGoogleLoginBody(body) {
  const idToken =
    body && typeof body === "object" ? body.idToken : undefined;

  if (typeof idToken !== "string" || idToken.trim() === "") {
    throw new HttpError(400, "Invalid request: 'idToken' is required");
  }

  const trimmed = idToken.trim();
  if (trimmed.length > MAX_ID_TOKEN_LENGTH) {
    throw new HttpError(
      400,
      `Invalid request: 'idToken' must be at most ${MAX_ID_TOKEN_LENGTH} characters`
    );
  }

  let loginAs = "student";
  if (body && typeof body === "object" && body.loginAs !== undefined && body.loginAs !== null && body.loginAs !== "") {
    if (typeof body.loginAs !== "string") {
      throw new HttpError(400, "Invalid request: 'loginAs' must be 'student' or 'admin'");
    }
    const normalized = body.loginAs.trim().toLowerCase();
    if (normalized !== "student" && normalized !== "admin") {
      throw new HttpError(400, "Invalid request: 'loginAs' must be 'student' or 'admin'");
    }
    loginAs = normalized;
  }

  return { idToken: trimmed, loginAs };
}

/**
 * Validates POST /api/v1/auth/refresh and POST /api/v1/auth/logout request body.
 * @param {unknown} body
 * @returns {{ refreshToken: string }}
 */
export function validateRefreshTokenBody(body) {
  const refreshToken =
    body && typeof body === "object" ? body.refreshToken : undefined;

  if (typeof refreshToken !== "string" || refreshToken.trim() === "") {
    throw new HttpError(400, "Invalid request: 'refreshToken' is required");
  }

  const trimmed = refreshToken.trim();
  if (trimmed.length > MAX_REFRESH_TOKEN_LENGTH) {
    throw new HttpError(
      400,
      `Invalid request: 'refreshToken' must be at most ${MAX_REFRESH_TOKEN_LENGTH} characters`
    );
  }

  return { refreshToken: trimmed };
}

function readEmail(body) {
  const raw = body && typeof body === "object" ? body.email : undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new HttpError(400, "Invalid request: 'email' is required");
  }
  const email = raw.trim().toLowerCase();
  if (email.length > MAX_EMAIL_LENGTH || CONTROL_CHARS.test(email) || !EMAIL_REGEX.test(email)) {
    throw new HttpError(400, "Invalid request: 'email' must be a valid email address");
  }
  return email;
}

function readLoginAs(body) {
  const v = body.loginAs;
  if (v === undefined || v === null || v === "") return "student";
  const normalized = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (normalized !== "student" && normalized !== "admin") {
    throw new HttpError(400, "Invalid request: 'loginAs' must be 'student' or 'admin'");
  }
  return normalized;
}

/**
 * Validates POST /api/v1/auth/register. Email is trimmed and lower-cased.
 * @param {unknown} body
 * @returns {{ email: string, password: string, name: string }}
 */
export function validateRegisterBody(body) {
  const email = readEmail(body);

  const password = readNewPassword(body.password);

  const name = readName(body.name);

  return { email, password, name };
}

/**
 * Validates POST /api/v1/auth/login. No strength rules here, only size limits.
 * @param {unknown} body
 * @returns {{ email: string, password: string, loginAs: "student" | "admin" }}
 */
export function validateEmailLoginBody(body) {
  const email = readEmail(body);
  const password = body.password;
  if (
    typeof password !== "string" ||
    password === "" ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    throw new HttpError(400, "Invalid request: 'password' is required");
  }
  return { email, password, loginAs: readLoginAs(body) };
}

function readName(raw) {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (name === "" || name.length > MAX_NAME_LENGTH || CONTROL_CHARS.test(name)) {
    throw new HttpError(
      400,
      `Invalid request: 'name' is required (at most ${MAX_NAME_LENGTH} characters)`
    );
  }
  return name;
}

function readNewPassword(password, field = "password") {
  if (
    typeof password !== "string" ||
    password.length < MIN_PASSWORD_LENGTH ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    throw new HttpError(
      400,
      `Invalid request: '${field}' must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters`
    );
  }
  if (password.trim() === "") {
    throw new HttpError(400, `Invalid request: '${field}' cannot be only spaces`);
  }
  return password;
}

function readCode(body) {
  // Case, spaces and hyphens do not matter.
  const code =
    typeof body.code === "string" ? body.code.replace(/[\s-]/g, "").toUpperCase() : "";
  if (!/^[A-HJ-NP-Z2-9]{8}$/.test(code)) {
    throw new HttpError(400, "Invalid request: 'code' must be the 8-character code from the email");
  }
  return code;
}

export function validateEmailOnlyBody(body) {
  return { email: readEmail(body) };
}

export function validateVerifyEmailBody(body) {
  const email = readEmail(body);
  const password = readNewPassword(body.password);
  const input = { email, password, code: readCode(body) };
  // Optional: lets the person verifying replace a name typed by someone else.
  if (body.name !== undefined && body.name !== null) input.name = readName(body.name);
  return input;
}

export function validateResetPasswordBody(body) {
  const email = readEmail(body);
  return { email, code: readCode(body), password: readNewPassword(body.password) };
}

export function validateChangePasswordBody(body) {
  const currentPassword = body?.currentPassword;
  if (
    typeof currentPassword !== "string" ||
    currentPassword === "" ||
    currentPassword.length > MAX_PASSWORD_LENGTH
  ) {
    throw new HttpError(400, "Invalid request: 'currentPassword' is required");
  }
  return { currentPassword, newPassword: readNewPassword(body.newPassword, "newPassword") };
}
