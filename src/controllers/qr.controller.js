import * as defaultQrService from "../services/qr.service.js";
import * as defaultQrScanService from "../services/qrScan.service.js";
import { QrError, qrError } from "../utils/qrError.js";
import { renderQrSvg, renderQrSvgDataUri } from "../utils/qrSvg.js";
import { HttpError } from "../utils/httpError.js";
import {
  validateAttendanceListQuery,
  validateScanBody,
  validateUuidParam,
} from "../validators/qr.validator.js";

/**
 * Creates the QR HTTP controller with injectable service layers.
 *
 * `req.user` ({ id, role }) is expected from Member 3's auth middleware.
 *
 * QR errors are answered here with the extra stable `code` field Flutter needs:
 *   { "success": false, "code": "QR_CODE_EXPIRED", "message": "..." }
 * Anything else is passed to the shared error middleware untouched.
 *
 * @param {{
 *   qrService?: Pick<typeof defaultQrService, "startSession" | "getActiveSession" | "getCurrentCode" | "revokeSession" | "getEventAttendanceCount" | "getEventAttendees">,
 *   qrScanService?: Pick<typeof defaultQrScanService, "scan">,
 * }} [deps]
 */
export function createQrController({
  qrService = defaultQrService,
  qrScanService = defaultQrScanService,
} = {}) {
  function requireUser(req) {
    if (!req.user?.id) throw qrError("UNAUTHENTICATED");
    return req.user;
  }

  /** Wraps an async handler with the shared error handling. */
  function handle(fn) {
    return async (req, res, next) => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err instanceof QrError) {
          res.status(err.statusCode).json({
            success: false,
            code: err.code,
            message: err.message,
          });
          return;
        }
        next(err);
      }
    };
  }

  /** QR codes must never be cached by the app, a proxy or the browser. */
  function noStore(res) {
    res.set("Cache-Control", "no-store");
  }

  return {
    /**
     * POST /api/v1/events/:eventId/qr-sessions
     * Starts a session and returns its first code.
     */
    startSession: handle(async (req, res) => {
      const actor = requireUser(req);
      const eventId = validateUuidParam(req.params?.eventId, "eventId");
      const data = await qrService.startSession(eventId, actor);

      noStore(res);
      res.status(201).json({ success: true, data });
    }),

    /**
     * GET /api/v1/events/:eventId/qr-sessions/active
     * Fetches the active QR session for the presenter without revoking it.
     */
    getActiveSession: handle(async (req, res) => {
      const actor = requireUser(req);
      const eventId = validateUuidParam(req.params?.eventId, "eventId");
      const data = await qrService.getActiveSession(eventId, actor);

      noStore(res);
      res.status(200).json({ success: true, data });
    }),

    /**
     * GET /api/v1/qr-sessions/:sessionId/code
     * The code the presenter screen should show now (plus the next one and live count).
     */
    getCode: handle(async (req, res) => {
      const actor = requireUser(req);
      const sessionId = validateUuidParam(req.params?.sessionId, "sessionId");
      const data = await qrService.getCurrentCode(sessionId, actor);

      noStore(res);
      res.status(200).json({ success: true, data });
    }),

    /**
     * POST /api/v1/qr-sessions/:sessionId/revoke
     */
    revokeSession: handle(async (req, res) => {
      const actor = requireUser(req);
      const sessionId = validateUuidParam(req.params?.sessionId, "sessionId");
      const data = await qrService.revokeSession(sessionId, actor);

      noStore(res);
      res.status(200).json({ success: true, data });
    }),

    /**
     * GET /api/v1/events/:eventId/attendance/count
     * Live attendance count for the presenter screen.
     */
    getAttendanceCount: handle(async (req, res) => {
      const actor = requireUser(req);
      const eventId = validateUuidParam(req.params?.eventId, "eventId");
      const data = await qrService.getEventAttendanceCount(eventId, actor);

      noStore(res);
      res.status(200).json({ success: true, data });
    }),

    /**
     * GET /api/v1/events/:eventId/attendance
     * Admin / organizer view of attendees and points awarded for an event.
     */
    getEventAttendees: handle(async (req, res) => {
      const actor = requireUser(req);
      const eventId = validateUuidParam(req.params?.eventId, "eventId");
      const filters = validateAttendanceListQuery(req.query);
      const data = await qrService.getEventAttendees(eventId, actor, filters);

      res.status(200).json({ success: true, data });
    }),

    /**
     * GET /api/v1/events/:eventId/attendance/export
     * Exports every attendee joined with optional feedback as a CSV download.
     */
    exportEventAttendanceCsv: handle(async (req, res) => {
      const actor = requireUser(req);
      const eventId = validateUuidParam(req.params?.eventId, "eventId");
      const { filename, csv } = await qrService.exportEventAttendanceCsv(
        eventId,
        actor
      );

      noStore(res);
      res.set("Content-Type", "text/csv; charset=utf-8");
      res.set("Content-Disposition", `attachment; filename="${filename}"`);
      res.status(200).send(csv);
    }),

    /**
     * POST /api/v1/attendance/scan   body: { "payload": "<scanned QR text>", "deviceId"?: "...", "eventId"?: "<uuid>" }
     * Student identity comes from req.user, never from the body.
     */
    scan: handle(async (req, res) => {
      const user = requireUser(req);
      const headerDeviceId =
        typeof req.get === "function" ? req.get("x-device-id") : undefined;
      const { payload, deviceId, eventId } = validateScanBody(req.body, headerDeviceId);
      const data = await qrScanService.scan({
        payload,
        userId: user.id,
        ...(deviceId ? { deviceId } : {}),
        ...(eventId ? { eventId } : {}),
      });

      noStore(res);
      res.status(201).json({ success: true, data });
    }),

    /**
     * GET /api/v1/qr/render?text=...&format=svg|json&size=256
     * Converts any QR string into a visual SVG QR code (or JSON with svg + dataUri).
     */
    renderQr: handle(async (req, res) => {
      requireUser(req);
      const text = typeof req.query?.text === "string" ? req.query.text.trim() : "";
      if (!text) {
        throw new HttpError(400, "Query parameter 'text' is required");
      }

      let size = 256;
      if (req.query?.size !== undefined && req.query.size !== "") {
        const parsed = Number(req.query.size);
        if (!Number.isInteger(parsed) || parsed < 64 || parsed > 1024) {
          throw new HttpError(400, "Query parameter 'size' must be an integer between 64 and 1024");
        }
        size = parsed;
      }

      const format = String(req.query?.format ?? "svg").trim().toLowerCase();
      if (format !== "svg" && format !== "json") {
        throw new HttpError(400, "Query parameter 'format' must be 'svg' or 'json'");
      }

      const svg = renderQrSvg(text, { size });
      noStore(res);

      if (format === "json") {
        res.status(200).json({
          success: true,
          data: {
            text,
            svg,
            dataUri: renderQrSvgDataUri(text, { size }),
          },
        });
        return;
      }

      res.set("Content-Type", "image/svg+xml; charset=utf-8");
      res.status(200).send(svg);
    }),
  };
}

const defaultController = createQrController();

export const startSession = defaultController.startSession;
export const getActiveSession = defaultController.getActiveSession;
export const getCurrentCode = defaultController.getCurrentCode;
export const getCode = defaultController.getCode;
export const revokeSession = defaultController.revokeSession;
export const getAttendanceCount = defaultController.getAttendanceCount;
export const getEventAttendees = defaultController.getEventAttendees;
export const exportEventAttendanceCsv = defaultController.exportEventAttendanceCsv;
export const scan = defaultController.scan;
export const renderQr = defaultController.renderQr;
