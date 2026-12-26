import {
    deleteMyAccount,
    getMyMemberships,
    getMyProfile,
    updateMyProfile,
} from "./profile.service.js";
import {
    validateAttendanceQuery,
    validateUpdateProfileBody,
} from "./profile.validation.js";

export async function getMe(req, res, next) {
    try {
        const { limit, cursor } = validateAttendanceQuery(req.query);
        const data = await getMyProfile(req.user.id, { limit, cursor });

        return res.status(200).json({
            success: true,
            message: "Profile retrieved successfully",
            data,
        });
    } catch (err) {
        return next(err);
    }
}

export async function patchMe(req, res, next) {
    try {
        const payload = validateUpdateProfileBody(req.body);
        const data = await updateMyProfile(req.user.id, payload);

        return res.status(200).json({
            success: true,
            message: "Profile updated successfully",
            data,
        });
    } catch (err) {
        return next(err);
    }
}

export async function deleteMe(req, res, next) {
    try {
        await deleteMyAccount(req.user.id);

        return res.status(200).json({
            success: true,
            message: "Account deleted",
            data: {},
        });
    } catch (err) {
        return next(err);
    }
}

export async function getMeMemberships(req, res, next) {
    try {
        const memberships = await getMyMemberships(req.user.id);

        return res.status(200).json({
            success: true,
            message: "Memberships retrieved successfully",
            data: { memberships },
        });
    } catch (err) {
        return next(err);
    }
}
