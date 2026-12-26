import * as defaultEventsService from "../services/events.service.js";
import {
  validateEventIdParam,
  validateListEventsQuery,
} from "../validators/events.validator.js";

/**
 * Creates the Events HTTP controller with an injectable service layer.
 * @param {Pick<typeof defaultEventsService, "listEvents" | "getEventById">} [eventsService]
 */
export function createEventsController(eventsService = defaultEventsService) {
  return {
    /**
     * GET /api/v1/events
     * Returns chronological, paginated timeline of published & cancelled events.
     */
    async listEvents(req, res, next) {
      try {
        const filters = validateListEventsQuery(req.query);
        const userId = req.user?.id ?? null;
        const result = await eventsService.listEvents(filters, { userId });

        res.status(200).json({
          success: true,
          data: result,
        });
      } catch (err) {
        next(err);
      }
    },

    /**
     * GET /api/v1/events/:id
     * Returns full details and attendance CTA state for a single visible event.
     */
    async getEventById(req, res, next) {
      try {
        const eventId = validateEventIdParam(req.params?.id);
        const userId = req.user?.id ?? null;
        const result = await eventsService.getEventById(eventId, { userId });

        res.status(200).json({
          success: true,
          data: result,
        });
      } catch (err) {
        next(err);
      }
    },
  };
}

const defaultController = createEventsController();

export const listEvents = defaultController.listEvents;
export const getEventById = defaultController.getEventById;
