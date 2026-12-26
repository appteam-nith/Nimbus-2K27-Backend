import { HttpError } from "../utils/httpError.js";
import { isValidUuid } from "./events.validator.js";

const MAX_NOTE_LENGTH = 500;
const MAX_TEAM_NAME_LENGTH = 100;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const DEFAULT_HISTORY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 100;
const MAX_OFFSET = 100_000;

const VALID_RESULT_MODES = new Set(["SOLO", "EQUAL", "RANKED"]);

function parseWinnerEntry(entry, index, mode) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new HttpError(400, `Invalid request: 'winners[${index}]' must be an object`);
  }

  let userIds;
  if (Array.isArray(entry.userIds)) {
    if (entry.userIds.length === 0) {
      throw new HttpError(
        400,
        `Invalid request: 'winners[${index}].userIds' must contain at least one user ID`
      );
    }
    userIds = entry.userIds.map((id, memberIdx) => {
      if (!isValidUuid(id)) {
        throw new HttpError(
          400,
          `Invalid request: 'winners[${index}].userIds[${memberIdx}]' must be a valid UUID`
        );
      }
      return id.trim().toLowerCase();
    });
  } else if (entry.userId !== undefined) {
    if (!isValidUuid(entry.userId)) {
      throw new HttpError(
        400,
        `Invalid request: 'winners[${index}].userId' must be a valid UUID`
      );
    }
    userIds = [entry.userId.trim().toLowerCase()];
  } else {
    throw new HttpError(
      400,
      `Invalid request: 'winners[${index}]' must provide 'userId' or 'userIds'`
    );
  }

  let teamName = null;
  if (entry.teamName !== undefined && entry.teamName !== null && entry.teamName !== "") {
    if (typeof entry.teamName !== "string") {
      throw new HttpError(
        400,
        `Invalid request: 'winners[${index}].teamName' must be a string`
      );
    }
    const trimmed = entry.teamName.trim();
    if (trimmed.length > MAX_TEAM_NAME_LENGTH) {
      throw new HttpError(
        400,
        `Invalid request: 'winners[${index}].teamName' must be at most ${MAX_TEAM_NAME_LENGTH} characters`
      );
    }
    teamName = trimmed || null;
  }

  let rank = null;
  if (mode === "RANKED") {
    if (
      typeof entry.rank !== "number" ||
      !Number.isInteger(entry.rank) ||
      entry.rank < 1
    ) {
      throw new HttpError(
        400,
        `Invalid request: 'winners[${index}].rank' must be a positive integer in RANKED mode`
      );
    }
    rank = entry.rank;
  } else if (entry.rank !== undefined && entry.rank !== null) {
    throw new HttpError(
      400,
      `Invalid request: 'rank' is only allowed in RANKED mode`
    );
  }

  return {
    userIds,
    teamName,
    rank,
  };
}

/**
 * Validates POST/PUT /api/v1/points/events/:eventId/results request body.
 * @param {unknown} body
 */
export function validateDeclareResultsBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }

  const mode =
    typeof body.mode === "string" ? body.mode.trim().toUpperCase() : "";
  if (!VALID_RESULT_MODES.has(mode)) {
    throw new HttpError(
      400,
      "Invalid request: 'mode' must be 'SOLO', 'EQUAL', or 'RANKED'"
    );
  }

  if (!Array.isArray(body.winners) || body.winners.length === 0) {
    throw new HttpError(
      400,
      "Invalid request: 'winners' must be a non-empty array"
    );
  }

  if (mode === "SOLO" && body.winners.length !== 1) {
    throw new HttpError(
      400,
      "Invalid request: 'SOLO' mode requires exactly 1 winner (or 1 winning team)"
    );
  }

  if ((mode === "EQUAL" || mode === "RANKED") && body.winners.length < 2) {
    throw new HttpError(
      400,
      `Invalid request: '${mode}' mode requires at least 2 winners (use 'SOLO' for 1 winner)`
    );
  }

  const winners = body.winners.map((entry, idx) =>
    parseWinnerEntry(entry, idx, mode)
  );

  // Ensure no user appears multiple times across winner entries or within a team.
  const seenUsers = new Set();
  for (const entry of winners) {
    for (const userId of entry.userIds) {
      if (seenUsers.has(userId)) {
        throw new HttpError(
          400,
          `Invalid request: duplicate winner userId '${userId}'`
        );
      }
      seenUsers.add(userId);
    }
  }

  if (mode === "RANKED") {
    const K = winners.length;
    const rankCounts = new Map();
    for (const entry of winners) {
      if (entry.rank > K) {
        throw new HttpError(
          400,
          `Invalid request: rank ${entry.rank} exceeds total ranked entries (${K})`
        );
      }
      rankCounts.set(entry.rank, (rankCounts.get(entry.rank) ?? 0) + 1);
    }

    const sortedRanks = [...rankCounts.keys()].sort((a, b) => a - b);
    let expectedRank = 1;
    for (const rank of sortedRanks) {
      if (rank !== expectedRank) {
        throw new HttpError(
          400,
          `Invalid request: ranked positions must be contiguous with tie-skipping (expected rank ${expectedRank}, got ${rank})`
        );
      }
      expectedRank += rankCounts.get(rank);
    }
  }

  let note = null;
  if (body.note !== undefined && body.note !== null && body.note !== "") {
    if (typeof body.note !== "string") {
      throw new HttpError(400, "Invalid request: 'note' must be a string");
    }
    const trimmed = body.note.trim();
    if (trimmed.length > MAX_NOTE_LENGTH) {
      throw new HttpError(
        400,
        `Invalid request: 'note' must be at most ${MAX_NOTE_LENGTH} characters`
      );
    }
    note = trimmed || null;
  }

  let idempotencyKey = null;
  if (
    body.idempotencyKey !== undefined &&
    body.idempotencyKey !== null &&
    body.idempotencyKey !== ""
  ) {
    if (typeof body.idempotencyKey !== "string" || body.idempotencyKey.trim() === "") {
      throw new HttpError(
        400,
        "Invalid request: 'idempotencyKey' must be a non-empty string"
      );
    }
    const trimmedKey = body.idempotencyKey.trim();
    if (trimmedKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new HttpError(
        400,
        `Invalid request: 'idempotencyKey' must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`
      );
    }
    idempotencyKey = trimmedKey;
  }

  return {
    mode,
    winners,
    note,
    idempotencyKey,
  };
}

/**
 * Validates POST /api/v1/points/:entryId/reverse request body.
 * @param {unknown} body
 */
export function validateReversePointsBody(body = {}) {
  if (body === undefined || body === null) return { note: null };
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  if (body.note === undefined || body.note === null || body.note === "") {
    return { note: null };
  }
  if (typeof body.note !== "string") {
    throw new HttpError(400, "Invalid request: 'note' must be a string");
  }
  const trimmed = body.note.trim();
  if (trimmed.length > MAX_NOTE_LENGTH) {
    throw new HttpError(
      400,
      `Invalid request: 'note' must be at most ${MAX_NOTE_LENGTH} characters`
    );
  }
  return { note: trimmed || null };
}

/**
 * Validates pagination query for points history endpoints.
 * @param {Record<string, unknown>} [query]
 */
export function validatePointsHistoryQuery(query = {}) {
  let limit = DEFAULT_HISTORY_LIMIT;
  if (query.limit !== undefined && query.limit !== "") {
    const parsed = Number(query.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_HISTORY_LIMIT) {
      throw new HttpError(
        400,
        `Invalid limit: expected an integer between 1 and ${MAX_HISTORY_LIMIT}`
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
