export class AppError extends Error {
    constructor(statusCode, message, errors = []) {
        super(message);
        this.name = "AppError";
        this.statusCode = statusCode;
        this.errors = errors;
    }
}

export const UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Editable student profile fields (explicit whitelist).
export const ALLOWED_PROFILE_UPDATE_FIELDS = [
    "rollNumber",
    "department",
    "yearOfStudy",
];

// Explicit list of identity / privileged fields for clearer rejection messages.
const FORBIDDEN_IDENTITY_FIELDS = new Set([
    "id",
    "userId",
    "email",
    "emailVerified",
    "name",
    "pictureUrl",
    "role",
    "googleSub",
    "verificationStatus",
    "isActive",
    "lastLoginAt",
    "createdAt",
    "updatedAt",
    "deletedAt",
]);

// Proposed validation bounds (see src/modules/profile/README.md for open questions).
// NOTE: DB CHECK constraint currently allows year_of_study BETWEEN 1 AND 8.
export const YEAR_OF_STUDY_MIN = 1;
export const YEAR_OF_STUDY_MAX = 6;
export const DEPARTMENT_MAX_LENGTH = 100;
export const ROLL_NUMBER_MAX_LENGTH = 32;

export const DEFAULT_ATTENDANCE_LIMIT = 10;
export const MAX_ATTENDANCE_LIMIT = 50;

export function validateUpdateProfileBody(body) {
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new AppError(400, "Validation failed", [
            { field: "body", message: "Request body must be a JSON object" },
        ]);
    }

    const keys = Object.keys(body);
    if (keys.length === 0) {
        throw new AppError(400, "Validation failed", [
            {
                field: "body",
                message: `At least one editable field is required (${ALLOWED_PROFILE_UPDATE_FIELDS.join(", ")})`,
            },
        ]);
    }

    const errors = [];
    const allowedSet = new Set(ALLOWED_PROFILE_UPDATE_FIELDS);
    const sanitized = {};

    for (const key of keys) {
        if (!allowedSet.has(key)) {
            errors.push({
                field: key,
                message: FORBIDDEN_IDENTITY_FIELDS.has(key)
                    ? `Field '${key}' cannot be modified`
                    : `Unknown field '${key}' is not allowed`,
            });
            continue;
        }

        const value = body[key];

        if (key === "rollNumber") {
            if (typeof value !== "string") {
                errors.push({
                    field: "rollNumber",
                    message: "rollNumber must be a non-empty string",
                });
                continue;
            }
            const trimmed = value.trim();
            if (!trimmed) {
                errors.push({
                    field: "rollNumber",
                    message: "rollNumber cannot be empty",
                });
                continue;
            }
            if (trimmed.length > ROLL_NUMBER_MAX_LENGTH) {
                errors.push({
                    field: "rollNumber",
                    message: `rollNumber must be at most ${ROLL_NUMBER_MAX_LENGTH} characters`,
                });
                continue;
            }
            sanitized.rollNumber = trimmed.toUpperCase();
        }

        if (key === "department") {
            if (typeof value !== "string") {
                errors.push({
                    field: "department",
                    message: "department must be a non-empty string",
                });
                continue;
            }
            const trimmed = value.trim();
            if (!trimmed) {
                errors.push({
                    field: "department",
                    message: "department cannot be empty",
                });
                continue;
            }
            if (trimmed.length > DEPARTMENT_MAX_LENGTH) {
                errors.push({
                    field: "department",
                    message: `department must be at most ${DEPARTMENT_MAX_LENGTH} characters`,
                });
                continue;
            }
            sanitized.department = trimmed;
        }

        if (key === "yearOfStudy") {
            if (
                typeof value !== "number" ||
                !Number.isInteger(value) ||
                value < YEAR_OF_STUDY_MIN ||
                value > YEAR_OF_STUDY_MAX
            ) {
                errors.push({
                    field: "yearOfStudy",
                    message: `yearOfStudy must be an integer between ${YEAR_OF_STUDY_MIN} and ${YEAR_OF_STUDY_MAX}`,
                });
                continue;
            }
            sanitized.yearOfStudy = value;
        }
    }

    if (errors.length > 0) {
        throw new AppError(400, "Validation failed", errors);
    }

    return sanitized;
}

export function validateAttendanceQuery(query = {}) {
    const errors = [];
    let limit = DEFAULT_ATTENDANCE_LIMIT;
    let cursor = null;

    if (query.limit !== undefined && query.limit !== "") {
        if (typeof query.limit !== "string" || !/^\d+$/.test(query.limit)) {
            errors.push({
                field: "limit",
                message: `limit must be an integer between 1 and ${MAX_ATTENDANCE_LIMIT}`,
            });
        } else {
            const parsed = Number.parseInt(query.limit, 10);
            if (parsed < 1 || parsed > MAX_ATTENDANCE_LIMIT) {
                errors.push({
                    field: "limit",
                    message: `limit must be an integer between 1 and ${MAX_ATTENDANCE_LIMIT}`,
                });
            } else {
                limit = parsed;
            }
        }
    }

    if (query.cursor !== undefined && query.cursor !== "") {
        if (typeof query.cursor !== "string" || !UUID_REGEX.test(query.cursor.trim())) {
            errors.push({
                field: "cursor",
                message: "cursor must be a valid UUID",
            });
        } else {
            cursor = query.cursor.trim();
        }
    }

    if (errors.length > 0) {
        throw new AppError(400, "Invalid query parameters", errors);
    }

    return { limit, cursor };
}
