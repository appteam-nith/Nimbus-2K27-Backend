import { HttpError } from "../utils/httpError.js";

export const MAX_LOGO_BYTES = 128 * 1024;
const MAX_LOGO_SIDE = 512;
const PNG_START = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

/**
 * Validates the body of PUT /leaderboards/clubs/:clubId/logo: a small PNG file. The size
 * in pixels is checked too, because a tiny file can unpack to a picture that fills the
 * memory of a phone.
 * @param {unknown} body
 * @returns {Buffer}
 */
export function validateLogoBody(body) {
  if (
    !Buffer.isBuffer(body) ||
    body.length < 33 ||
    !body.subarray(0, PNG_START.length).equals(PNG_START)
  ) {
    throw new HttpError(400, "Send the picture as a PNG file with Content-Type image/png");
  }
  const width = body.readUInt32BE(16);
  const height = body.readUInt32BE(20);
  if (width < 1 || height < 1 || width > MAX_LOGO_SIDE || height > MAX_LOGO_SIDE) {
    throw new HttpError(400, `The picture must be at most ${MAX_LOGO_SIDE} x ${MAX_LOGO_SIDE} pixels`);
  }
  return body;
}
