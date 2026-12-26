import { HttpError } from "../utils/httpError.js";
import { isValidUuid } from "./events.validator.js";
import { validatePointsHistoryQuery } from "./points.validator.js";

const VALID_ROLES = new Set(["STUDENT", "ORGANIZER", "ADMIN"]);
const MAX_SEARCH_LENGTH = 100;

/**
 * Validates GET /api/v1/admin/users query.
 * @param {Record<string, unknown>} [query]
 */
export function validateListUsersQuery(query = {}) {
  const { limit, offset } = validatePointsHistoryQuery(query);

  let search = null;
  if (typeof query.search === "string" && query.search.trim() !== "") {
    search = query.search.trim();
    if (search.length > MAX_SEARCH_LENGTH) {
      throw new HttpError(400, `Invalid search: must be at most ${MAX_SEARCH_LENGTH} characters`);
    }
  }

  let role = null;
  if (query.role !== undefined && query.role !== "") {
    role = String(query.role).trim().toUpperCase();
    if (!VALID_ROLES.has(role)) {
      throw new HttpError(400, "Invalid role: expected 'STUDENT', 'ORGANIZER', or 'ADMIN'");
    }
  }

  return { limit, offset, search, role };
}

/**
 * Validates PATCH /api/v1/admin/users/:userId/role body.
 * @param {unknown} body
 * `clubId` is optional and only for organizers: the club they run events for.
 * @returns {{ role: "STUDENT" | "ORGANIZER" | "ADMIN", clubId: string | null }}
 */
export function validateUpdateUserRoleBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  if (typeof body.role !== "string") {
    throw new HttpError(
      400,
      "Invalid request: 'role' must be 'STUDENT', 'ORGANIZER', or 'ADMIN'"
    );
  }
  const role = body.role.trim().toUpperCase();
  if (!VALID_ROLES.has(role)) {
    throw new HttpError(
      400,
      "Invalid request: 'role' must be 'STUDENT', 'ORGANIZER', or 'ADMIN'"
    );
  }
  let clubId = null;
  if (body.clubId !== undefined && body.clubId !== null) {
    if (!isValidUuid(body.clubId)) {
      throw new HttpError(400, "Invalid request: 'clubId' must be a valid UUID");
    }
    if (role !== "ORGANIZER") {
      throw new HttpError(400, "Invalid request: 'clubId' is only allowed with role 'ORGANIZER'");
    }
    clubId = body.clubId.trim().toLowerCase();
  }
  return { role, clubId };
}

/**
 * Validates PATCH /api/v1/admin/users/:userId/status body.
 * @param {unknown} body
 * @returns {{ isActive: boolean }}
 */
export function validateUpdateUserStatusBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  if (typeof body.isActive !== "boolean") {
    throw new HttpError(400, "Invalid request: 'isActive' must be a boolean");
  }
  return { isActive: body.isActive };
}
