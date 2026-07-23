import { Router } from 'express';
import { z } from 'zod';
import { UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody } from '../middleware/validate';
import { authenticate, requireRole, resolveTenantId } from '../middleware/auth';
import { ApiError } from '../lib/errors';
import { encryptSecret } from '../lib/crypto';
import { MikrotikClient } from '../services/mikrotik';

const router = Router();
router.use(authenticate, requireRole(UserRole.OPERATOR, UserRole.SUPERADMIN));

const createRouterSchema = z.object({
  name: z.string().min(1),
  host: z.string().min(1),
  apiPort: z.number().int().positive().default(443),
  useTls: z.boolean().default(true),
  username: z.string().min(1),
  password: z.string().min(1),
  unpaidProfile: z.string().default('UNPAID'),
  isActive: z.boolean().default(true),
});

// Never expose stored credentials.
const routerSelect = {
  id: true,
  name: true,
  host: true,
  apiPort: true,
  useTls: true,
  username: true,
  unpaidProfile: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const routers = await prisma.router.findMany({
      where: { tenantId },
      select: routerSelect,
      orderBy: { createdAt: 'desc' },
    });
    res.json({ routers });
  }),
);

router.post(
  '/',
  validateBody(createRouterSchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const { password, ...rest } = req.body as z.infer<typeof createRouterSchema>;
    const created = await prisma.router.create({
      data: { ...rest, tenantId, passwordEnc: encryptSecret(password) },
      select: routerSelect,
    });
    res.status(201).json({ router: created });
  }),
);

const updateRouterSchema = createRouterSchema.partial();

router.patch(
  '/:id',
  validateBody(updateRouterSchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.router.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Router not found');
    const { password, ...rest } = req.body as z.infer<typeof updateRouterSchema>;
    const data: Record<string, unknown> = { ...rest };
    if (password) data.passwordEnc = encryptSecret(password);
    const updated = await prisma.router.update({
      where: { id: existing.id },
      data,
      select: routerSelect,
    });
    res.json({ router: updated });
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.router.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Router not found');
    await prisma.router.delete({ where: { id: existing.id } });
    res.status(204).send();
  }),
);

// Verify connectivity to the RouterOS device.
router.post(
  '/:id/test',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.router.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Router not found');
    const client = new MikrotikClient(existing);
    await client.testConnection();
    res.json({ ok: true });
  }),
);

// List PPP secrets on the router (debugging).
router.get(
  '/:id/ppp-secrets',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.router.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Router not found');
    const client = new MikrotikClient(existing);
    const secrets = await client.listSecrets();
    res.json({ secrets });
  }),
);

export default router;
