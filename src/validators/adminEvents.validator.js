import { HttpError } from "../utils/httpError.js";
import { isValidUuid, parseIsoTimestampWithTimezone } from "./events.validator.js";

const MAX_TITLE_LENGTH = 150;
const MAX_TYPE_LENGTH = 60;
const MAX_VENUE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2000;
const VALID_POINT_TIERS = new Set(["SMALL", "STANDARD", "FLAGSHIP"]);

function parseRequiredString(value, field, maxLen) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(400, `Invalid request: '${field}' is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new HttpError(
      400,
      `Invalid request: '${field}' must be at most ${maxLen} characters`
    );
  }
  return trimmed;
}

function parseOptionalNullableString(value, field, maxLen) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new HttpError(400, `Invalid request: '${field}' must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new HttpError(
      400,
      `Invalid request: '${field}' must be at most ${maxLen} characters`
    );
  }
  return trimmed || null;
}

function parseIsoDate(value, field, { required = false, nullable = false } = {}) {
  if (value === undefined) {
    if (required) {
      throw new HttpError(400, `Invalid request: '${field}' is required`);
    }
    return undefined;
  }
  if (value === null || value === "") {
    if (nullable) return null;
    throw new HttpError(400, `Invalid request: '${field}' is required`);
  }
  if (typeof value !== "string") {
    throw new HttpError(
      400,
      `Invalid request: '${field}' must be an ISO-8601 timestamp`
    );
  }
  const date = parseIsoTimestampWithTimezone(value);
  if (!date) {
    throw new HttpError(
      400,
      `Invalid request: '${field}' must be a valid ISO-8601 timestamp with timezone (e.g. Z or +05:30)`
    );
  }
  return date;
}

function parseOptionalPointTier(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HttpError(
      400,
      "Invalid request: 'pointTier' must be 'small', 'standard', or 'flagship'"
    );
  }
  const normalized = value.trim().toUpperCase();
  if (!VALID_POINT_TIERS.has(normalized)) {
    throw new HttpError(
      400,
      "Invalid request: 'pointTier' must be 'small', 'standard', or 'flagship'"
    );
  }
  return normalized;
}

function parseOptionalClubId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (!isValidUuid(value)) {
    throw new HttpError(400, "Invalid request: 'clubId' must be a valid UUID");
  }
  return value.trim().toLowerCase();
}

/**
 * Validates POST /api/v1/events body.
 * @param {unknown} body
 */
export function validateCreateEventBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }

  const title = parseRequiredString(body.title, "title", MAX_TITLE_LENGTH);
  const type = parseOptionalNullableString(body.type, "type", MAX_TYPE_LENGTH);
  const description = parseOptionalNullableString(
    body.description,
    "description",
    MAX_DESCRIPTION_LENGTH
  );
  const venue = parseOptionalNullableString(body.venue, "venue", MAX_VENUE_LENGTH);
  const startTime = parseIsoDate(body.startTime, "startTime", { required: true });
  const endTime = parseIsoDate(body.endTime, "endTime", { required: true });
  const attendanceOpensAt = parseIsoDate(body.attendanceOpensAt, "attendanceOpensAt", {
    nullable: true,
  });
  const attendanceClosesAt = parseIsoDate(body.attendanceClosesAt, "attendanceClosesAt", {
    nullable: true,
  });
  const pointTier = parseOptionalPointTier(body.pointTier) ?? "STANDARD";
  const clubId = parseOptionalClubId(body.clubId);

  if (endTime <= startTime) {
    throw new HttpError(400, "'endTime' must be after 'startTime'");
  }
  const effectiveOpens = attendanceOpensAt ?? startTime;
  const effectiveCloses = attendanceClosesAt ?? endTime;
  if (effectiveCloses <= effectiveOpens) {
    throw new HttpError(
      400,
      "'attendanceClosesAt' must be after 'attendanceOpensAt' (defaults: 'startTime' to 'endTime')"
    );
  }

  return {
    title,
    ...(type !== undefined ? { type } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(venue !== undefined ? { venue } : {}),
    startTime,
    endTime,
    ...(attendanceOpensAt !== undefined ? { attendanceOpensAt } : {}),
    ...(attendanceClosesAt !== undefined ? { attendanceClosesAt } : {}),
    pointTier,
    ...(clubId !== undefined ? { clubId } : {}),
  };
}

/**
 * Validates PATCH /api/v1/events/:id body.
 * Status cannot be mutated directly; use /publish or /cancel.
 * @param {unknown} body
 */
export function validateUpdateEventBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  if ("status" in body) {
    throw new HttpError(
      400,
      "Cannot change 'status' via PATCH; use /publish or /cancel"
    );
  }

  const updates = {};
  if ("title" in body) {
    updates.title = parseRequiredString(body.title, "title", MAX_TITLE_LENGTH);
  }
  if ("type" in body) {
    updates.type = parseOptionalNullableString(body.type, "type", MAX_TYPE_LENGTH);
  }
  if ("description" in body) {
    updates.description = parseOptionalNullableString(
      body.description,
      "description",
      MAX_DESCRIPTION_LENGTH
    );
  }
  if ("venue" in body) {
    updates.venue = parseOptionalNullableString(body.venue, "venue", MAX_VENUE_LENGTH);
  }
  if ("startTime" in body) {
    updates.startTime = parseIsoDate(body.startTime, "startTime", { required: true });
  }
  if ("endTime" in body) {
    updates.endTime = parseIsoDate(body.endTime, "endTime", { required: true });
  }
  if ("attendanceOpensAt" in body) {
    updates.attendanceOpensAt = parseIsoDate(
      body.attendanceOpensAt,
      "attendanceOpensAt",
      { nullable: true }
    );
  }
  if ("attendanceClosesAt" in body) {
    updates.attendanceClosesAt = parseIsoDate(
      body.attendanceClosesAt,
      "attendanceClosesAt",
      { nullable: true }
    );
  }
  if ("pointTier" in body) {
    updates.pointTier = parseOptionalPointTier(body.pointTier);
  }
  if ("clubId" in body) {
    updates.clubId = parseOptionalClubId(body.clubId);
  }

  if (Object.keys(updates).length === 0) {
    throw new HttpError(400, "At least one editable event field is required");
  }

  return updates;
}

/**
 * Validates POST /api/v1/events/:id/organizers body.
 * @param {unknown} body
 */
export function validateAssignOrganizerBody(body) {
  const userId = body && typeof body === "object" ? body.userId : undefined;
  if (!isValidUuid(userId)) {
    throw new HttpError(400, "Invalid request: 'userId' must be a valid UUID");
  }
  return { userId: userId.trim().toLowerCase() };
}
