import * as defaultAdminUsersService from "../services/adminUsers.service.js";
import { validateUuidParam } from "../validators/qr.validator.js";
import { validatePointsHistoryQuery } from "../validators/points.validator.js";
import {
  validateListUsersQuery,
  validateUpdateUserRoleBody,
  validateUpdateUserStatusBody,
} from "../validators/adminUsers.validator.js";

/**
 * Admin-only user management HTTP controller.
 * @param {Pick<typeof defaultAdminUsersService, "listUsers" | "getUserPoints" | "updateUserRole" | "updateUserStatus">} [service]
 */
export function createAdminUsersController(service = defaultAdminUsersService) {
  return {
    async list(req, res, next) {
      try {
        const data = await service.listUsers(validateListUsersQuery(req.query), req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async points(req, res, next) {
      try {
        const userId = validateUuidParam(req.params?.userId, "userId");
        const page = validatePointsHistoryQuery(req.query);
        const data = await service.getUserPoints(userId, page, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async updateRole(req, res, next) {
      try {
        const userId = validateUuidParam(req.params?.userId, "userId");
        const { role, clubId } = validateUpdateUserRoleBody(req.body);
        const data = await service.updateUserRole(userId, role, req.user, { clubId });
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async updateStatus(req, res, next) {
      try {
        const userId = validateUuidParam(req.params?.userId, "userId");
        const { isActive } = validateUpdateUserStatusBody(req.body);
        const data = await service.updateUserStatus(userId, isActive, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },
  };
}

const defaultController = createAdminUsersController();

export const listUsers = defaultController.list;
export const getUserPoints = defaultController.points;
export const updateUserRole = defaultController.updateRole;
export const updateUserStatus = defaultController.updateStatus;
