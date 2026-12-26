import { HttpError } from "../utils/httpError.js";
import { isValidUuid } from "./events.validator.js";

const OPTIONS_BY_RATING = [
  { min: 1, max: 3, codes: new Set(["CONTENT", "PACING", "ORGANISATION", "NEEDS_CLEARER_EXPLANATION", "OTHERS"]) },
  { min: 4, max: 6, codes: new Set(["CONTENT", "PACING", "MORE_INTERACTION", "VENUE", "OTHERS"]) },
  { min: 7, max: 10, codes: new Set(["WELL_ORGANISED", "ENGAGING", "USEFUL", "GREAT_VENUE", "OTHERS"]) },
];

export const ALLOWED_FEEDBACK_OPTIONS = Object.freeze([
  // Rating 1-3
  "CONTENT",
  "PACING",
  "ORGANISATION",
  "NEEDS_CLEARER_EXPLANATION",
  // Rating 4-6
  "MORE_INTERACTION",
  "VENUE",
  // Rating 7-10
  "WELL_ORGANISED",
  "ENGAGING",
  "USEFUL",
  "GREAT_VENUE",
  // Shared
  "OTHERS",
]);

const MAX_COMMENT_LENGTH = 500;

function allowedOptionsForRating(rating) {
  return OPTIONS_BY_RATING.find((b) => rating >= b.min && rating <= b.max).codes;
}

/**
 * Validates the :id / :eventId route parameter for feedback endpoints.
 * @param {unknown} id
 * @returns {string}
 */
export function validateFeedbackEventId(id) {
  if (!isValidUuid(id)) {
    throw new HttpError(400, "Invalid event id: expected a valid UUID", "INVALID_FEEDBACK");
  }
  return id.trim().toLowerCase();
}

/**
 * Validates POST /api/v1/events/:eventId/feedback request body.
 * @param {unknown} body
 * @returns {{ rating: number, options: string[], comment: string | null }}
 */
export function validateSubmitFeedbackBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object", "INVALID_FEEDBACK");
  }

  const { rating } = body;
  if (
    typeof rating !== "number" ||
    !Number.isInteger(rating) ||
    rating < 1 ||
    rating > 10
  ) {
    throw new HttpError(
      400,
      "Invalid feedback: 'rating' must be an integer between 1 and 10",
      "INVALID_FEEDBACK"
    );
  }

  let options = [];
  if (body.options !== undefined && body.options !== null) {
    if (!Array.isArray(body.options)) {
      throw new HttpError(
        400,
        "Invalid feedback: 'options' must be an array of valid tag codes",
        "INVALID_FEEDBACK"
      );
    }

    const allowedForRating = allowedOptionsForRating(rating);
    const seen = new Set();
    for (const item of body.options) {
      if (typeof item !== "string" || !allowedForRating.has(item)) {
        throw new HttpError(
          400,
          `Invalid feedback: option '${String(item)}' is not valid for rating ${rating}`,
          "INVALID_FEEDBACK"
        );
      }
      if (seen.has(item)) {
        throw new HttpError(
          400,
          `Invalid feedback: duplicate option '${item}'`,
          "INVALID_FEEDBACK"
        );
      }
      seen.add(item);
    }
    options = [...seen];
  }

  let comment = null;
  if (body.comment !== undefined && body.comment !== null) {
    if (typeof body.comment !== "string") {
      throw new HttpError(
        400,
        "Invalid feedback: 'comment' must be a string",
        "INVALID_FEEDBACK"
      );
    }
    const trimmed = body.comment.trim();
    if (trimmed.length > MAX_COMMENT_LENGTH) {
      throw new HttpError(
        400,
        `Invalid feedback: 'comment' must be at most ${MAX_COMMENT_LENGTH} characters`,
        "INVALID_FEEDBACK"
      );
    }
    comment = trimmed || null;
  }

  return { rating, options, comment };
}
