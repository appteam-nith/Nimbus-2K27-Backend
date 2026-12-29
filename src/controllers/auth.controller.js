import * as defaultAuthService from "../services/auth.service.js";
import {
  validateChangePasswordBody,
  validateEmailLoginBody,
  validateEmailOnlyBody,
  validateResetPasswordBody,
  validateVerifyEmailBody,
  validateGoogleLoginBody,
  validateRefreshTokenBody,
  validateRegisterBody,
} from "../validators/auth.validator.js";

/**
 * Creates the Auth HTTP controller (Member 3).
 * @param {Pick<typeof defaultAuthService, "loginWithGoogle" | "registerWithEmail" | "loginWithEmail" | "refreshSession" | "logout" | "logoutAll" | "getMe">} [authService]
 */
export function createAuthController(authService = defaultAuthService) {
  function noStore(res) {
    res.set("Cache-Control", "no-store");
  }

  function handle(validate, method, { withUser = false } = {}) {
    return async (req, res, next) => {
      try {
        const input = validate(req.body);
        const data = await authService[method]({
          ...input,
          ...(withUser ? { userId: req.user?.id } : {}),
          userAgent: req.get?.("user-agent") ?? null,
          clientIp: req.ip ?? null,
        });
        noStore(res);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    };
  }

  return {
    checkEmail: handle(validateEmailOnlyBody, "checkEmail"),
    verifyEmail: handle(validateVerifyEmailBody, "verifyEmail"),
    resendVerification: handle(validateEmailOnlyBody, "resendVerification"),
    forgotPassword: handle(validateEmailOnlyBody, "forgotPassword"),
    resetPassword: handle(validateResetPasswordBody, "resetPassword"),
    changePassword: handle(validateChangePasswordBody, "changePassword", { withUser: true }),

    /**
     * POST /api/v1/auth/google
     * Verifies a Google ID token and returns access + refresh tokens.
     */
    async googleLogin(req, res, next) {
      try {
        const { idToken, loginAs } = validateGoogleLoginBody(req.body);
        const userAgent = req.get?.("user-agent") ?? null;
        const data = await authService.loginWithGoogle({ idToken, loginAs, userAgent });

        noStore(res);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    /**
     * POST /api/v1/auth/register
     * Email sign-up. Emails a verification code (201).
     */
    async register(req, res, next) {
      try {
        const input = validateRegisterBody(req.body);
        const userAgent = req.get?.("user-agent") ?? null;
        const data = await authService.registerWithEmail({ ...input, userAgent });

        noStore(res);
        res.status(201).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    /**
     * POST /api/v1/auth/login
     * Email sign-in. Returns access + refresh tokens.
     */
    async login(req, res, next) {
      try {
        const input = validateEmailLoginBody(req.body);
        const userAgent = req.get?.("user-agent") ?? null;
        const data = await authService.loginWithEmail({ ...input, userAgent });

        noStore(res);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    /**
     * POST /api/v1/auth/refresh
     * Rotates a refresh token and returns a new access + refresh token pair.
     */
    async refresh(req, res, next) {
      try {
        const { refreshToken } = validateRefreshTokenBody(req.body);
        const userAgent = req.get?.("user-agent") ?? null;
        const data = await authService.refreshSession({
          refreshToken,
          userAgent,
        });

        noStore(res);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    /**
     * POST /api/v1/auth/logout
     * Revokes the given refresh token.
     */
    async logout(req, res, next) {
      try {
        const { refreshToken } = validateRefreshTokenBody(req.body);
        const data = await authService.logout({ refreshToken });

        noStore(res);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    /**
     * POST /api/v1/auth/logout-all
     * Revokes all active refresh tokens for the signed-in user.
     */
    async logoutAll(req, res, next) {
      try {
        const data = await authService.logoutAll({ userId: req.user?.id });

        noStore(res);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },

    /**
     * GET /api/v1/auth/me
     * Returns the current authenticated user's identity & role.
     */
    async me(req, res, next) {
      try {
        const data = await authService.getMe(req.user?.id);

        noStore(res);
        res.status(200).json({ success: true, data });
      } catch (err) {
        next(err);
      }
    },
  };
}

const defaultController = createAuthController();

export const googleLogin = defaultController.googleLogin;
export const checkEmail = defaultController.checkEmail;
export const register = defaultController.register;
export const login = defaultController.login;
export const refresh = defaultController.refresh;
export const logout = defaultController.logout;
export const logoutAll = defaultController.logoutAll;
export const me = defaultController.me;
export const verifyEmail = defaultController.verifyEmail;
export const resendVerification = defaultController.resendVerification;
export const forgotPassword = defaultController.forgotPassword;
export const resetPassword = defaultController.resetPassword;
export const changePassword = defaultController.changePassword;
