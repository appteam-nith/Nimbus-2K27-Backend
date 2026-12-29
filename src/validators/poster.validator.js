import { HttpError } from "../utils/httpError.js";

export const MAX_POSTER_BYTES = 5 * 1024 * 1024;

const JPG = Buffer.from("ffd8ff", "hex");
const PNG = Buffer.from("89504e470d0a1a0a", "hex");

/**
 * Validates the body of PUT /events/:id/poster. Looks at the file itself, because the
 * Content-Type is only what the sender says.
 * @param {unknown} body
 * @returns {Buffer}
 */
export function validatePosterBody(body) {
  const isPicture =
    Buffer.isBuffer(body) && [JPG, PNG].some((start) => body.subarray(0, start.length).equals(start));
  if (!isPicture) {
    throw new HttpError(
      400,
      "Send the poster as a JPG or PNG file with Content-Type image/jpeg or image/png"
    );
  }
  return body;
}

/**
 * @param {unknown} size the `size` query parameter
 * @returns {"large" | "small"}
 */
export function validatePosterSize(size) {
  if (size === undefined || size === "large") return "large";
  if (size === "small") return "small";
  throw new HttpError(400, "'size' must be 'small' or 'large'");
}
