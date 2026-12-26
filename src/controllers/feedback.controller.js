import * as defaultFeedbackService from "../services/feedback.service.js";
import {
  validateFeedbackEventId,
  validateSubmitFeedbackBody,
} from "../validators/feedback.validator.js";

/**
 * Event feedback HTTP controller.
 * @param {Pick<typeof defaultFeedbackService, "submitFeedback" | "listPendingFeedback">} [feedbackService]
 */
export function createFeedbackController(feedbackService = defaultFeedbackService) {
  return {
    async submit(req, res, next) {
      try {
        const eventId = validateFeedbackEventId(req.params?.id ?? req.params?.eventId);
        const input = validateSubmitFeedbackBody(req.body);
        const data = await feedbackService.submitFeedback(eventId, input, req.user);
        res.status(201).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    async listPending(req, res, next) {
      try {
        const data = await feedbackService.listPendingFeedback(req.user);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },
  };
}

const defaultController = createFeedbackController();

export const submitFeedback = defaultController.submit;
export const listPendingFeedback = defaultController.listPending;
