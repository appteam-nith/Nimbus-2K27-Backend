import * as defaultLeaderboardService from "../services/leaderboard.service.js";
import { validateUuidParam } from "../validators/qr.validator.js";
import {
  validateAddClubBody,
  validateLeaderboardQuery,
  validateMoveClubBody,
  validateRemoveClubBody,
  validateTieOrderBody,
} from "../validators/leaderboard.validator.js";

/**
 * Creates the Club Leaderboard HTTP controller.
 */
export function createLeaderboardController(
  leaderboardService = defaultLeaderboardService.createLeaderboardService()
) {
  return {
    async getStudents(req, res, next) {
      try {
        const { limit, offset } = validateLeaderboardQuery(req.query);
        const data = await leaderboardService.getStudentsLeaderboard({
          limit,
          offset,
          userId: req.user.id,
        });
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async getClubs(req, res, next) {
      try {
        const { limit, offset } = validateLeaderboardQuery(req.query);
        const data = await leaderboardService.getClubsLeaderboard({
          limit,
          offset,
        });
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async addClub(req, res, next) {
      try {
        const input = validateAddClubBody(req.body);
        const data = await leaderboardService.addClub(input, req.user);
        res.status(201).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async removeClub(req, res, next) {
      try {
        const clubId = validateUuidParam(req.params?.clubId, "clubId");
        const { note } = validateRemoveClubBody(req.body);
        const data = await leaderboardService.removeClub(clubId, { note }, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async moveClub(req, res, next) {
      try {
        const clubId = validateUuidParam(req.params?.clubId, "clubId");
        const input = validateMoveClubBody(req.body);
        const data = await leaderboardService.moveClub(clubId, input, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async reorderClubs(req, res, next) {
      try {
        const input = validateTieOrderBody(req.body);
        const data = await leaderboardService.reorderClubs(input, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async reorderTiedClubs(req, res, next) {
      try {
        const input = validateTieOrderBody(req.body);
        const data = await leaderboardService.reorderClubs(input, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async getAuditHistory(req, res, next) {
      try {
        const { limit, offset } = validateLeaderboardQuery(req.query);
        const data = await leaderboardService.getAuditHistory(
          { limit, offset },
          req.user
        );
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },
  };
}

const defaultController = createLeaderboardController();

export const getClubsLeaderboard = defaultController.getClubs;
export const getStudentsLeaderboard = defaultController.getStudents;
export const addClub = defaultController.addClub;
export const removeClub = defaultController.removeClub;
export const moveClub = defaultController.moveClub;
export const reorderClubs = defaultController.reorderClubs;
export const reorderTiedClubs = defaultController.reorderTiedClubs;
export const getAuditHistory = defaultController.getAuditHistory;
