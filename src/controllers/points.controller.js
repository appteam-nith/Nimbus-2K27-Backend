import * as defaultPointsService from "../services/points.service.js";
import { validateUuidParam } from "../validators/qr.validator.js";
import {
  validateDeclareResultsBody,
  validatePointsHistoryQuery,
  validateReversePointsBody,
} from "../validators/points.validator.js";

/**
 * Member 8 — Points & Ledger HTTP Controller.
 * @param {Pick<ReturnType<typeof defaultPointsService.createPointsService>, "getEventResults" | "declareEventResults" | "reviseEventResults" | "reversePointsEntry" | "getUserPointsHistory" | "getClubPointsHistory">} [pointsService]
 */
export function createPointsController(
  pointsService = defaultPointsService.createPointsService()
) {
  return {
    async getMyPoints(req, res, next) {
      try {
        const opts = validatePointsHistoryQuery(req.query);
        const data = await pointsService.getUserPointsHistory(req.user.id, opts);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async getResults(req, res, next) {
      try {
        const eventId = validateUuidParam(req.params?.eventId, "eventId");
        const data = await pointsService.getEventResults(eventId, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async declareResults(req, res, next) {
      try {
        const eventId = validateUuidParam(req.params?.eventId, "eventId");
        const input = validateDeclareResultsBody(req.body);
        const data = await pointsService.declareEventResults(
          eventId,
          input,
          req.user
        );
        res.status(201).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async reviseResults(req, res, next) {
      try {
        const eventId = validateUuidParam(req.params?.eventId, "eventId");
        const input = validateDeclareResultsBody(req.body);
        const data = await pointsService.reviseEventResults(
          eventId,
          input,
          req.user
        );
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async reverseEntry(req, res, next) {
      try {
        const entryId = validateUuidParam(req.params?.entryId, "entryId");
        const { note } = validateReversePointsBody(req.body);
        const data = await pointsService.reversePointsEntry(
          entryId,
          { note },
          req.user
        );
        res.status(201).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },
  };
}

const defaultController = createPointsController();

export const getMyPoints = defaultController.getMyPoints;
export const getResults = defaultController.getResults;
export const declareResults = defaultController.declareResults;
export const reviseResults = defaultController.reviseResults;
export const reverseEntry = defaultController.reverseEntry;
