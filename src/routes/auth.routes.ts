import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { verifyPassword } from '../lib/password';
import { signToken } from '../lib/jwt';
import { ApiError } from '../lib/errors';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody } from '../middleware/validate';
import { authenticate, getAuth } from '../middleware/auth';

const router = Router();

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  // Operators and customers log in within a tenant; superadmin omits this.
  tenantSlug: z.string().optional(),
});

router.post(
  '/login',
  validateBody(loginSchema),
  asyncHandler(async (req, res) => {
    const { email, password, tenantSlug } = req.body as z.infer<typeof loginSchema>;

    let tenantId: string | null = null;
    if (tenantSlug) {
      const tenant = await prisma.tenant.findUnique({ where: { slug: tenantSlug } });
      if (!tenant) throw ApiError.unauthorized('Invalid credentials');
      tenantId = tenant.id;
    }

    const user = await prisma.user.findFirst({
      where: { email, tenantId },
    });
    if (!user || !user.isActive) {
      throw ApiError.unauthorized('Invalid credentials');
    }

    const ok = await verifyPassword(password, user.passwordHash);
    if (!ok) {
      throw ApiError.unauthorized('Invalid credentials');
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const token = signToken({
      sub: user.id,
      role: user.role,
      tenantId: user.tenantId,
      customerId: user.customerId,
    });

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        fullName: user.fullName,
        tenantId: user.tenantId,
        customerId: user.customerId,
      },
    });
  }),
);

router.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const auth = getAuth(req);
    const user = await prisma.user.findUnique({
      where: { id: auth.sub },
      select: {
        id: true,
        email: true,
        role: true,
        fullName: true,
        tenantId: true,
        customerId: true,
        lastLoginAt: true,
      },
    });
    if (!user) throw ApiError.notFound('User not found');
    res.json({ user });
  }),
);

export default router;
