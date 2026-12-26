/**
 * HTTP error carrying a status code for Member 1's centralized error middleware.
 */
export class HttpError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} message
   * @param {string} [code]
   */
  constructor(statusCode, message, code) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    if (typeof code === "string" && code) {
      this.code = code;
    }
  }
}
