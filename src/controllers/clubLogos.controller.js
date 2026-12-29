import { createClubLogosService } from "../services/clubLogos.service.js";
import { validateLogoBody } from "../validators/clubLogo.validator.js";
import { validateUuidParam } from "../validators/qr.validator.js";

export function createClubLogosController(service = createClubLogosService()) {
  return {
    async setLogo(req, res, next) {
      try {
        const clubId = validateUuidParam(req.params?.clubId, "clubId");
        const data = await service.setLogo(clubId, validateLogoBody(req.body), req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async removeLogo(req, res, next) {
      try {
        const clubId = validateUuidParam(req.params?.clubId, "clubId");
        const data = await service.removeLogo(clubId, req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async getLogo(req, res, next) {
      try {
        const clubId = validateUuidParam(req.params?.clubId, "clubId");
        const data = await service.getLogo(clubId);
        // A new picture gets a new address (?v=), so this one never changes.
        res.set("Cache-Control", "public, max-age=31536000, immutable");
        res.type("png").send(data);
      } catch (err) {
        next(err);
      }
    },
  };
}

const defaultController = createClubLogosController();

export const setLogo = defaultController.setLogo;
export const removeLogo = defaultController.removeLogo;
export const getLogo = defaultController.getLogo;
