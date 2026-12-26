import { HttpError } from "../utils/httpError.js";
import { isValidUuid } from "./events.validator.js";

const MAX_PAYLOAD_LENGTH = 200;
const MIN_DEVICE_ID_LENGTH = 4;
const MAX_DEVICE_ID_LENGTH = 128;
const DEFAULT_ATTENDEES_LIMIT = 50;
const MAX_ATTENDEES_LIMIT = 100;
const MAX_OFFSET = 100_000;
const MAX_SEARCH_LENGTH = 100;

/**
 * Validates a UUID route parameter.
 * @param {unknown} value
 * @param {string} name  parameter name used in the error message
 * @returns {string} lower-cased UUID
 */
export function validateUuidParam(value, name) {
  if (!isValidUuid(value)) {
    throw new HttpError(400, `Invalid ${name}: expected a valid UUID`);
  }
  return value.trim().toLowerCase();
}

/**
 * Validates the body of POST /attendance/scan.
 * Only the payload (and optional deviceId and eventId) are accepted from the client. Any userId
 * in the body is ignored on purpose: the student comes from the authenticated session.
 * @param {unknown} body
 * @param {unknown} [headerDeviceId]
 * @returns {{ payload: string, deviceId: string | null, eventId: string | null }}
 */
export function validateScanBody(body, headerDeviceId) {
  const payload = body && typeof body === "object" ? body.payload : undefined;

  if (typeof payload !== "string" || payload.trim() === "") {
    throw new HttpError(400, "Invalid request: 'payload' is required");
  }

  const trimmed = payload.trim();
  if (trimmed.length > MAX_PAYLOAD_LENGTH) {
    throw new HttpError(
      400,
      `Invalid request: 'payload' must be at most ${MAX_PAYLOAD_LENGTH} characters`
    );
  }

  const rawDeviceId =
    body && typeof body === "object" && body.deviceId !== undefined
      ? body.deviceId
      : headerDeviceId;

  let deviceId = null;
  if (rawDeviceId !== undefined && rawDeviceId !== null) {
    if (typeof rawDeviceId !== "string" || rawDeviceId.trim() === "") {
      throw new HttpError(
        400,
        "Invalid request: 'deviceId' must be a non-empty string"
      );
    }
    const trimmedDevice = rawDeviceId.trim();
    if (
      trimmedDevice.length < MIN_DEVICE_ID_LENGTH ||
      trimmedDevice.length > MAX_DEVICE_ID_LENGTH
    ) {
      throw new HttpError(
        400,
        `Invalid request: 'deviceId' must be between ${MIN_DEVICE_ID_LENGTH} and ${MAX_DEVICE_ID_LENGTH} characters`
      );
    }
    deviceId = trimmedDevice;
  }

  const eventId =
    body.eventId === undefined || body.eventId === null
      ? null
      : validateUuidParam(body.eventId, "eventId");

  return { payload: trimmed, deviceId, eventId };
}

/**
 * Validates query parameters for GET /api/v1/events/:eventId/attendance.
 * @param {Record<string, unknown>} [query]
 */
export function validateAttendanceListQuery(query = {}) {
  let limit = DEFAULT_ATTENDEES_LIMIT;
  if (query.limit !== undefined && query.limit !== "") {
    const parsed = Number(query.limit);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_ATTENDEES_LIMIT
    ) {
      throw new HttpError(
        400,
        `Invalid limit: expected an integer between 1 and ${MAX_ATTENDEES_LIMIT}`
      );
    }
    limit = parsed;
  }

  let offset = 0;
  if (query.offset !== undefined && query.offset !== "") {
    const parsed = Number(query.offset);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_OFFSET) {
      throw new HttpError(
        400,
        `Invalid offset: expected an integer between 0 and ${MAX_OFFSET}`
      );
    }
    offset = parsed;
  }

  let search;
  const rawSearch = query.search ?? query.q;
  if (typeof rawSearch === "string" && rawSearch.trim() !== "") {
    const trimmed = rawSearch.trim();
    if (trimmed.length > MAX_SEARCH_LENGTH) {
      throw new HttpError(
        400,
        `Invalid search: must be at most ${MAX_SEARCH_LENGTH} characters`
      );
    }
    search = trimmed;
  }

  return { limit, offset, search };
}
