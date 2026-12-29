import { createEventPostersService } from "../services/eventPosters.service.js";
import { validateEventIdParam } from "../validators/events.validator.js";
import { validatePosterBody, validatePosterSize } from "../validators/poster.validator.js";

export function createEventPostersController(service = createEventPostersService()) {
  return {
    async setPoster(req, res, next) {
      try {
        const eventId = validateEventIdParam(req.params?.id);
        const data = await service.setPoster(eventId, validatePosterBody(req.body), req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async removePoster(req, res, next) {
      try {
        const eventId = validateEventIdParam(req.params?.id);
        const data = await service.removePoster(eventId, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async getPoster(req, res, next) {
      try {
        const eventId = validateEventIdParam(req.params?.id);
        const data = await service.getPoster(eventId, validatePosterSize(req.query?.size));
        // A new poster gets a new address (?v=), so this one never changes.
        res.set("Cache-Control", "public, max-age=31536000, immutable");
        res.type("webp").send(data);
      } catch (err) {
        next(err);
      }
    },
  };
}

const defaultController = createEventPostersController();

export const setPoster = defaultController.setPoster;
export const removePoster = defaultController.removePoster;
export const getPoster = defaultController.getPoster;
