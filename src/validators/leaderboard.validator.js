import { HttpError } from "../utils/httpError.js";
import { isValidUuid } from "./events.validator.js";

const DEFAULT_LEADERBOARD_LIMIT = 20;
const MAX_LEADERBOARD_LIMIT = 100;
const MAX_CLUB_NAME_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_NOTE_LENGTH = 500;
const MAX_MOVE_STEPS = 1000;
const MAX_OFFSET = 100_000;
const MAX_POSITION = 100_000;

export function validateLeaderboardQuery(query = {}) {
  let limit = DEFAULT_LEADERBOARD_LIMIT;
  if (query.limit !== undefined && query.limit !== "") {
    const parsed = Number(query.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LEADERBOARD_LIMIT) {
      throw new HttpError(
        400,
        `Invalid limit: expected an integer between 1 and ${MAX_LEADERBOARD_LIMIT}`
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

  return { limit, offset };
}

function parseOptionalNote(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new HttpError(400, "Invalid request: 'note' must be a string");
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_NOTE_LENGTH) {
    throw new HttpError(
      400,
      `Invalid request: 'note' must be at most ${MAX_NOTE_LENGTH} characters`
    );
  }
  return trimmed || null;
}

export function validateAddClubBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }

  if (typeof body.name !== "string" || body.name.trim() === "") {
    throw new HttpError(400, "Invalid request: 'name' is required");
  }
  const name = body.name.trim();
  if (name.length > MAX_CLUB_NAME_LENGTH) {
    throw new HttpError(
      400,
      `Invalid request: 'name' must be at most ${MAX_CLUB_NAME_LENGTH} characters`
    );
  }

  let description = null;
  if (body.description !== undefined && body.description !== null && body.description !== "") {
    if (typeof body.description !== "string") {
      throw new HttpError(400, "Invalid request: 'description' must be a string");
    }
    const trimmed = body.description.trim();
    if (trimmed.length > MAX_DESCRIPTION_LENGTH) {
      throw new HttpError(
        400,
        `Invalid request: 'description' must be at most ${MAX_DESCRIPTION_LENGTH} characters`
      );
    }
    description = trimmed || null;
  }

  let logoUrl = null;
  if (body.logoUrl !== undefined && body.logoUrl !== null && body.logoUrl !== "") {
    if (typeof body.logoUrl !== "string") {
      throw new HttpError(400, "Invalid request: 'logoUrl' must be a string");
    }
    logoUrl = body.logoUrl.trim() || null;
  }

  if (body.initialPoints !== undefined || body.points !== undefined) {
    throw new HttpError(
      400,
      "Club points are disabled; clubs are ranked manually by admins"
    );
  }

  const note = parseOptionalNote(body.note);

  return { name, description, logoUrl, note };
}

export function validateMoveClubBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }

  const hasDirection = body.direction !== undefined && body.direction !== null && body.direction !== "";
  const hasPosition = body.position !== undefined && body.position !== null;

  if (hasDirection === hasPosition) {
    throw new HttpError(
      400,
      "Invalid request: provide either 'direction' ('up' or 'down') or 'position' (1-based rank)"
    );
  }

  let direction = null;
  let steps = 1;
  let position = null;

  if (hasDirection) {
    if (typeof body.direction !== "string") {
      throw new HttpError(400, "Invalid request: 'direction' must be 'up' or 'down'");
    }
    const normalized = body.direction.trim().toLowerCase();
    if (normalized !== "up" && normalized !== "down") {
      throw new HttpError(400, "Invalid request: 'direction' must be 'up' or 'down'");
    }
    direction = normalized;

    if (body.steps !== undefined && body.steps !== null) {
      if (
        typeof body.steps !== "number" ||
        !Number.isInteger(body.steps) ||
        body.steps < 1 ||
        body.steps > MAX_MOVE_STEPS
      ) {
        throw new HttpError(
          400,
          `Invalid request: 'steps' must be an integer between 1 and ${MAX_MOVE_STEPS}`
        );
      }
      steps = body.steps;
    }
  } else {
    if (
      typeof body.position !== "number" ||
      !Number.isInteger(body.position) ||
      body.position < 1 ||
      body.position > MAX_POSITION
    ) {
      throw new HttpError(
        400,
        `Invalid request: 'position' must be an integer between 1 and ${MAX_POSITION}`
      );
    }
    position = body.position;
  }

  const note = parseOptionalNote(body.note);
  return { direction, steps, position, note };
}

export function validateRemoveClubBody(body = {}) {
  if (body === undefined || body === null) return { note: null };
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  return { note: parseOptionalNote(body.note) };
}

export function validateTieOrderBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }

  if (!Array.isArray(body.orderedClubIds) || body.orderedClubIds.length < 2) {
    throw new HttpError(
      400,
      "Invalid request: 'orderedClubIds' must be an array of at least 2 club UUIDs"
    );
  }

  const seen = new Set();
  const orderedClubIds = body.orderedClubIds.map((id, index) => {
    if (!isValidUuid(id)) {
      throw new HttpError(
        400,
        `Invalid request: 'orderedClubIds[${index}]' must be a valid UUID`
      );
    }
    const normalized = id.trim().toLowerCase();
    if (seen.has(normalized)) {
      throw new HttpError(
        400,
        `Invalid request: duplicate clubId '${normalized}' in 'orderedClubIds'`
      );
    }
    seen.add(normalized);
    return normalized;
  });

  const note = parseOptionalNote(body.note);
  return { orderedClubIds, note };
}
