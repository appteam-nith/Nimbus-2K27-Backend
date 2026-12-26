import { HttpError } from "./httpError.js";

/**
 * Stable machine-readable error codes for the QR flow, so Flutter can show the
 * right message without parsing text. Names for the event/attendance cases match
 * `attendance.unavailableReason` from the Events API.
 */
const DEFINITIONS = Object.freeze({
  UNAUTHENTICATED: [401, "Authentication required"],
  FORBIDDEN: [403, "You are not allowed to manage this event"],
  USER_INACTIVE: [403, "User account is inactive or deleted"],
  EVENT_NOT_FOUND: [404, "Event not found"],
  QR_SESSION_NOT_FOUND: [404, "QR session not found"],
  INVALID_QR: [400, "Invalid QR code"],
  DEVICE_ID_REQUIRED: [400, "Device identifier is required to mark attendance"],
  QR_CODE_EXPIRED: [
    410,
    "This QR code has expired. Scan the code currently shown on the screen",
  ],
  QR_SESSION_REVOKED: [410, "This QR session has been revoked"],
  QR_SESSION_EXPIRED: [410, "This QR session has ended"],
  EVENT_NOT_PUBLISHED: [409, "Attendance is not available for this event"],
  EVENT_CANCELLED: [409, "This event has been cancelled"],
  ATTENDANCE_NOT_OPEN_YET: [409, "Attendance has not opened yet"],
  ATTENDANCE_CLOSED: [409, "Attendance is closed for this event"],
  WRONG_EVENT: [409, "This QR code belongs to a different event"],
  ALREADY_MARKED: [409, "Attendance already marked for this event"],
  DEVICE_ALREADY_USED: [
    409,
    "Attendance for this event has already been marked from this device",
  ],
});

export const QR_ERROR_CODES = Object.freeze(Object.keys(DEFINITIONS));

/**
 * HttpError that also carries a stable `code`.
 */
export class QrError extends HttpError {
  /**
   * @param {number} statusCode
   * @param {string} code
   * @param {string} message
   */
  constructor(statusCode, code, message) {
    super(statusCode, message);
    this.name = "QrError";
    this.code = code;
  }
}

/**
 * Builds a QrError from one of the known codes.
 * @param {keyof typeof DEFINITIONS} code
 */
export function qrError(code) {
  const definition = DEFINITIONS[code];
  if (!definition) throw new Error(`Unknown QR error code: ${code}`);
  return new QrError(definition[0], code, definition[1]);
}
