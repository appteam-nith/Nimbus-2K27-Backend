import sharp from "sharp";

import { HttpError } from "../utils/httpError.js";

/** Enough for a picture straight from a phone or a design tool, and not for a "zip bomb". */
const MAX_PIXELS = 40_000_000;

// One poster at a time, so that uploads leave memory and processor time for the API.
sharp.concurrency(1);
sharp.cache(false);

const fit = (source, width, height, quality) =>
  source
    .clone()
    .resize({ width, height, fit: "inside", withoutEnlargement: true })
    .webp({ quality })
    .toBuffer();

/**
 * Makes the two files of a poster, one for the event page and one for lists. Writing them
 * again also drops what the file knew about the camera, such as the place of a photo.
 * @param {Buffer} file a JPG or PNG
 * @returns {Promise<{ large: Buffer, small: Buffer }>}
 */
export async function makePoster(file) {
  try {
    const source = sharp(file, { limitInputPixels: MAX_PIXELS })
      .autoOrient()
      .flatten({ background: "#fff" });
    return {
      large: await fit(source, 1080, 1920, 82),
      small: await fit(source, 320, 400, 78),
    };
  } catch {
    throw new HttpError(400, "This picture cannot be read. Send another JPG or PNG file");
  }
}
