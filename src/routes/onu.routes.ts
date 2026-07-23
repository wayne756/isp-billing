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

// GPON / ONU terminal network location mapping.
const onuSchema = z.object({
  customerId: z.string().optional(),
  customerIdentity: z.string().min(1),
  onuMac: z.string().min(1),
  gponPort: z.string().optional(),
  rxSignalDbm: z.number().optional(),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
});

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const devices = await prisma.onuDevice.findMany({
      where: { tenantId },
      include: { customer: { select: { id: true, fullName: true, pppoeUsername: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ devices });
  }),
);

router.post(
  '/',
  validateBody(onuSchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const body = req.body as z.infer<typeof onuSchema>;
    if (body.customerId) {
      const customer = await prisma.customer.findFirst({
        where: { id: body.customerId, tenantId },
      });
      if (!customer) throw ApiError.badRequest('customerId does not belong to this tenant');
    }
    const device = await prisma.onuDevice.create({ data: { ...body, tenantId } });
    res.status(201).json({ device });
  }),
);

router.patch(
  '/:id',
  validateBody(onuSchema.partial()),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.onuDevice.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('ONU device not found');
    const device = await prisma.onuDevice.update({ where: { id: existing.id }, data: req.body });
    res.json({ device });
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.onuDevice.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('ONU device not found');
    await prisma.onuDevice.delete({ where: { id: existing.id } });
    res.status(204).send();
  }),
);

export default router;
