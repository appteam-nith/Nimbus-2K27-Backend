import * as defaultAdminEventsService from "../services/adminEvents.service.js";
import { validateEventIdParam } from "../validators/events.validator.js";
import { validateUuidParam } from "../validators/qr.validator.js";
import {
  validateAssignOrganizerBody,
  validateCreateEventBody,
  validateUpdateEventBody,
} from "../validators/adminEvents.validator.js";

/**
 * Member 6 — Admin & Organizer Event Management Controller.
 * @param {Pick<typeof defaultAdminEventsService, "listManageableEvents" | "createEvent" | "updateEvent" | "publishEvent" | "cancelEvent" | "assignOrganizer" | "removeOrganizer">} [service]
 */
export function createAdminEventsController(service = defaultAdminEventsService) {
  return {
    async listManageable(req, res, next) {
      try {
        const data = await service.listManageableEvents(req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async create(req, res, next) {
      try {
        const input = validateCreateEventBody(req.body);
        const data = await service.createEvent(input, req.user);
        res.status(201).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async update(req, res, next) {
      try {
        const eventId = validateEventIdParam(req.params?.id);
        const updates = validateUpdateEventBody(req.body);
        const data = await service.updateEvent(eventId, updates, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async publish(req, res, next) {
      try {
        const eventId = validateEventIdParam(req.params?.id);
        const data = await service.publishEvent(eventId, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async cancel(req, res, next) {
      try {
        const eventId = validateEventIdParam(req.params?.id);
        const data = await service.cancelEvent(eventId, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async assignOrganizer(req, res, next) {
      try {
        const eventId = validateEventIdParam(req.params?.id);
        const { userId } = validateAssignOrganizerBody(req.body);
        const data = await service.assignOrganizer(eventId, userId, req.user);
        res.status(201).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async removeOrganizer(req, res, next) {
      try {
        const eventId = validateEventIdParam(req.params?.id);
        const userId = validateUuidParam(req.params?.userId, "userId");
        const data = await service.removeOrganizer(eventId, userId, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },
  };
}

const defaultController = createAdminEventsController();

export const listManageableEvents = defaultController.listManageable;
export const createEvent = defaultController.create;
export const updateEvent = defaultController.update;
export const publishEvent = defaultController.publish;
export const cancelEvent = defaultController.cancel;
export const assignOrganizer = defaultController.assignOrganizer;
export const removeOrganizer = defaultController.removeOrganizer;
