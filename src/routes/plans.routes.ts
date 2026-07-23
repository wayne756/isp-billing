import { Router } from 'express';
import { z } from 'zod';
import { PlanType, UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody } from '../middleware/validate';
import { authenticate, requireRole, resolveTenantId } from '../middleware/auth';
import { ApiError } from '../lib/errors';

const router = Router();
router.use(authenticate, requireRole(UserRole.OPERATOR, UserRole.SUPERADMIN));

const planSchema = z.object({
  name: z.string().min(1),
  type: z.nativeEnum(PlanType).default(PlanType.POSTPAID_MONTHLY),
  pricePhp: z.number().int().nonnegative(),
  uploadLimit: z.string().optional(),
  downloadLimit: z.string().optional(),
  dataCap: z.string().optional(),
  mikrotikProfile: z.string().optional(),
  isActive: z.boolean().default(true),
});

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const plans = await prisma.plan.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ plans });
  }),
);

router.post(
  '/',
  validateBody(planSchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const plan = await prisma.plan.create({ data: { ...req.body, tenantId } });
    res.status(201).json({ plan });
  }),
);

router.patch(
  '/:id',
  validateBody(planSchema.partial()),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.plan.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Plan not found');
    const plan = await prisma.plan.update({ where: { id: existing.id }, data: req.body });
    res.json({ plan });
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.plan.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Plan not found');
    await prisma.plan.delete({ where: { id: existing.id } });
    res.status(204).send();
  }),
);

export default router;
