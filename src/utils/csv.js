const IST_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/**
 * Formats a Date in IST (Asia/Kolkata) as "YYYY-MM-DD HH:mm:ss IST".
 * @param {Date} date
 * @returns {string}
 */
export function formatIstTimestamp(date) {
  const parts = Object.fromEntries(
    IST_FORMATTER.formatToParts(date).map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} IST`;
}

/**
 * Quotes a CSV cell safely and neutralizes spreadsheet formulas starting with =, +, -, or @.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeCsvCell(value) {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export const ATTENDANCE_CSV_HEADERS = Object.freeze([
  "name",
  "email",
  "roll_number",
  "department",
  "year_of_study",
  "marked_at",
  "points",
  "rating",
  "feedback_options",
  "comment",
]);

/**
 * Serializes attendance rows joined with optional feedback into CSV text.
 * @param {Array<{
 *   name: string | null,
 *   email: string | null,
 *   rollNumber: string | null,
 *   department: string | null,
 *   yearOfStudy: number | null,
 *   markedAt: Date,
 *   points: number,
 *   rating?: number | null,
 *   feedbackOptions?: string[] | null,
 *   comment?: string | null,
 * }>} rows
 * @returns {string}
 */
export function buildAttendanceFeedbackCsv(rows) {
  const lines = [ATTENDANCE_CSV_HEADERS.join(",")];
  for (const row of rows) {
    const options = Array.isArray(row.feedbackOptions)
      ? row.feedbackOptions.join(";")
      : "";
    lines.push(
      [
        row.name,
        row.email,
        row.rollNumber,
        row.department,
        row.yearOfStudy,
        formatIstTimestamp(row.markedAt),
        row.points,
        row.rating ?? "",
        options,
        row.comment ?? "",
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}
