/**
 * Creates or promotes a seeded account without inheriting anything from whoever may
 * have registered the address first.
 */
const PLACEHOLDER_HASH = "dev-only-replace-before-prod";

export async function promoteUser(prisma, { email, role, name, passwordHash = null, forcePassword = false, extra = {}, create = {} }) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({ where: { email } });
    if (!existing) {
      return tx.user.create({
        data: { email, role, name, passwordHash, emailVerified: true, isActive: true, ...extra, ...create },
      });
    }

    const unproven = !existing.emailVerified;
    const setPassword =
      unproven || existing.passwordHash === PLACEHOLDER_HASH || (forcePassword && passwordHash !== null);

    if (setPassword || existing.role !== role) {
      await tx.refreshToken.updateMany({
        where: { userId: existing.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return tx.user.update({
      where: { id: existing.id },
      data: {
        role,
        isActive: true,
        deletedAt: null,
        emailVerified: true,
        ...(setPassword ? { passwordHash } : {}),
        ...(unproven ? { googleSub: null } : {}),
        ...extra,
      },
    });
  });
}
