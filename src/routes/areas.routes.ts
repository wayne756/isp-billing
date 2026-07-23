import { Router } from 'express';
import { z } from 'zod';
import { UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody } from '../middleware/validate';
import { authenticate, requireRole, resolveTenantId } from '../middleware/auth';
import { ApiError } from '../lib/errors';

const router = Router();
router.use(authenticate, requireRole(UserRole.OPERATOR, UserRole.SUPERADMIN));

const areaSchema = z.object({ name: z.string().min(1) });

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const areas = await prisma.area.findMany({ where: { tenantId }, orderBy: { name: 'asc' } });
    res.json({ areas });
  }),
);

router.post(
  '/',
  validateBody(areaSchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const area = await prisma.area.create({ data: { ...req.body, tenantId } });
    res.status(201).json({ area });
  }),
);

router.patch(
  '/:id',
  validateBody(areaSchema.partial()),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.area.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Area not found');
    const area = await prisma.area.update({ where: { id: existing.id }, data: req.body });
    res.json({ area });
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.area.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Area not found');
    await prisma.area.delete({ where: { id: existing.id } });
    res.status(204).send();
  }),
);

export default router;
