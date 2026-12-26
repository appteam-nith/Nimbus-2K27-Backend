import { HttpError } from "../utils/httpError.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ALLOWED_DISPLAY_STATUS_FILTERS = Object.freeze([
  "all",
  "upcoming",
  "active",
  "completed",
  "cancelled",
]);

export const DEFAULT_EVENTS_LIMIT = 20;
export const MAX_EVENTS_LIMIT = 50;
const MAX_SEARCH_LENGTH = 100;
const MAX_TYPE_LENGTH = 60;
const MIN_ISO_YEAR = 1970;
const MAX_ISO_YEAR = 9999;
const ISO_WITH_TZ_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-](?:0\d|1\d|2[0-3]):?[0-5]\d)$/;

/**
 * Parses a strict ISO-8601 timestamp that requires an explicit timezone (Z or +/-HH:MM)
 * and a bounded calendar year (1970-9999).
 * @param {string} raw
 * @returns {Date | null}
 */
export function parseIsoTimestampWithTimezone(raw) {
  const trimmed = raw.trim();
  const match = ISO_WITH_TZ_REGEX.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);

  if (year < MIN_ISO_YEAR || year > MAX_ISO_YEAR) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

/**
 * Checks whether a string is a valid UUID.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidUuid(value) {
  return typeof value === "string" && UUID_REGEX.test(value.trim());
}

/**
 * Validates an event UUID route parameter.
 * @param {unknown} id
 * @returns {string}
 */
export function validateEventIdParam(id) {
  if (!isValidUuid(id)) {
    throw new HttpError(400, "Invalid event id: expected a valid UUID");
  }
  return id.trim().toLowerCase();
}

/**
 * Encodes a stable (startTime, id) pagination cursor as base64url.
 * @param {{ startTime: Date, id: string }} item
 * @returns {string}
 */
export function encodeCursor(item) {
  const payload = {
    s: item.startTime.toISOString(),
    i: item.id,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decodes and validates a base64url pagination cursor.
 * @param {unknown} cursor
 * @returns {{ startTime: Date, id: string }}
 */
export function decodeCursor(cursor) {
  if (typeof cursor !== "string" || cursor.trim().length === 0) {
    throw new HttpError(400, "Invalid pagination cursor");
  }

  try {
    const raw = Buffer.from(cursor.trim(), "base64url").toString("utf8");
    const parsed = JSON.parse(raw);

    if (
      !parsed ||
      typeof parsed.s !== "string" ||
      !isValidUuid(parsed.i)
    ) {
      throw new Error("Malformed cursor payload");
    }

    const startTime = parseIsoTimestampWithTimezone(parsed.s);
    if (!startTime) {
      throw new Error("Invalid cursor timestamp");
    }

    return {
      startTime,
      id: parsed.i.toLowerCase(),
    };
  } catch {
    throw new HttpError(400, "Invalid pagination cursor");
  }
}

/**
 * Parses an optional boolean query parameter ("true" / "false").
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {boolean | undefined}
 */
function parseOptionalBoolean(value, fieldName) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HttpError(400, `Invalid ${fieldName}: expected true or false`);
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new HttpError(400, `Invalid ${fieldName}: expected true or false`);
}

/**
 * Parses an optional ISO-8601 date-time query parameter.
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {Date | undefined}
 */
function parseOptionalIsoDate(value, fieldName) {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") {
    throw new HttpError(400, `Invalid ${fieldName}: expected an ISO-8601 timestamp`);
  }
  const parsed = parseIsoTimestampWithTimezone(value);
  if (!parsed) {
    throw new HttpError(
      400,
      `Invalid ${fieldName}: expected a valid ISO-8601 timestamp with timezone (e.g. Z or +05:30)`
    );
  }
  return parsed;
}

/**
 * Parses and validates query parameters for GET /api/v1/events.
 * @param {Record<string, unknown>} query
 */
export function validateListEventsQuery(query = {}) {
  const rawStatus =
    typeof query.status === "string" && query.status.trim() !== ""
      ? query.status.trim().toLowerCase()
      : "all";

  if (!ALLOWED_DISPLAY_STATUS_FILTERS.includes(rawStatus)) {
    throw new HttpError(
      400,
      `Invalid status filter. Allowed values: ${ALLOWED_DISPLAY_STATUS_FILTERS.join(", ")}`
    );
  }

  const includeCancelledParam = parseOptionalBoolean(
    query.includeCancelled,
    "includeCancelled"
  );
  if (rawStatus === "cancelled" && includeCancelledParam === false) {
    throw new HttpError(
      400,
      "Cannot combine status=cancelled with includeCancelled=false"
    );
  }
  const includeCancelled = includeCancelledParam ?? true;

  let clubId;
  if (query.clubId !== undefined && query.clubId !== "") {
    if (!isValidUuid(query.clubId)) {
      throw new HttpError(400, "Invalid clubId: expected a valid UUID");
    }
    clubId = query.clubId.trim().toLowerCase();
  }

  let type;
  if (typeof query.type === "string" && query.type.trim() !== "") {
    const trimmedType = query.type.trim();
    if (trimmedType.length > MAX_TYPE_LENGTH) {
      throw new HttpError(
        400,
        `Invalid type: must be at most ${MAX_TYPE_LENGTH} characters`
      );
    }
    type = trimmedType;
  }

  const rawSearch = query.search ?? query.q;
  let search;
  if (typeof rawSearch === "string" && rawSearch.trim() !== "") {
    const trimmedSearch = rawSearch.trim();
    if (trimmedSearch.length > MAX_SEARCH_LENGTH) {
      throw new HttpError(
        400,
        `Invalid search: must be at most ${MAX_SEARCH_LENGTH} characters`
      );
    }
    search = trimmedSearch;
  }

  const from = parseOptionalIsoDate(query.from, "from");
  const to = parseOptionalIsoDate(query.to, "to");
  if (from && to && from > to) {
    throw new HttpError(400, "'from' must be earlier than or equal to 'to'");
  }

  const rawSort =
    typeof query.sort === "string" && query.sort.trim() !== ""
      ? query.sort.trim().toLowerCase()
      : "asc";
  if (rawSort !== "asc" && rawSort !== "desc") {
    throw new HttpError(400, "Invalid sort: allowed values are asc, desc");
  }

  let limit = DEFAULT_EVENTS_LIMIT;
  if (query.limit !== undefined && query.limit !== "") {
    const parsedLimit = Number(query.limit);
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > MAX_EVENTS_LIMIT
    ) {
      throw new HttpError(
        400,
        `Invalid limit: expected an integer between 1 and ${MAX_EVENTS_LIMIT}`
      );
    }
    limit = parsedLimit;
  }

  const cursor =
    query.cursor !== undefined && query.cursor !== ""
      ? decodeCursor(query.cursor)
      : undefined;

  return {
    status: rawStatus,
    includeCancelled,
    clubId,
    type,
    search,
    from,
    to,
    sort: rawSort,
    limit,
    cursor,
  };
}
