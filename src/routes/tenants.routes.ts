import { Router } from 'express';
import { z } from 'zod';
import { TenantStatus, UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { hashPassword } from '../lib/password';
import { encryptSecret } from '../lib/crypto';
import { ApiError } from '../lib/errors';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody } from '../middleware/validate';
import { authenticate, requireRole } from '../middleware/auth';
import { getTenantWithTier } from '../services/tenant';

const router = Router();

// All routes here are superadmin-only.
router.use(authenticate, requireRole(UserRole.SUPERADMIN));

// ------------------------------ Tiers -------------------------------------

const tierSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  pricePhp: z.number().int().nonnegative(),
  subscriberLimit: z.number().int().positive(),
  trialDays: z.number().int().nonnegative().default(0),
  allowsPaymongoWebhook: z.boolean().default(false),
});

router.get(
  '/tiers',
  asyncHandler(async (_req, res) => {
    const tiers = await prisma.tier.findMany({ orderBy: { subscriberLimit: 'asc' } });
    res.json({ tiers });
  }),
);

router.post(
  '/tiers',
  validateBody(tierSchema),
  asyncHandler(async (req, res) => {
    const tier = await prisma.tier.create({ data: req.body });
    res.status(201).json({ tier });
  }),
);

router.patch(
  '/tiers/:id',
  validateBody(tierSchema.partial()),
  asyncHandler(async (req, res) => {
    const tier = await prisma.tier.update({ where: { id: req.params.id }, data: req.body });
    res.json({ tier });
  }),
);

// ------------------------------ Tenants -----------------------------------

const createTenantSchema = z.object({
  name: z.string().min(1),
  slug: z
    .string()
    .min(2)
    .regex(/^[a-z0-9-]+$/, 'slug must be lowercase alphanumeric with dashes'),
  tierName: z.string().min(1),
  operator: z.object({
    email: z.string().email(),
    password: z.string().min(8),
    fullName: z.string().optional(),
  }),
});

router.get(
  '/tenants',
  asyncHandler(async (_req, res) => {
    const tenants = await prisma.tenant.findMany({
      include: { tier: true, _count: { select: { customers: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ tenants });
  }),
);

router.post(
  '/tenants',
  validateBody(createTenantSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createTenantSchema>;
    const tier = await prisma.tier.findUnique({ where: { name: body.tierName } });
    if (!tier) throw ApiError.badRequest(`Unknown tier "${body.tierName}"`);

    const trialEndsAt =
      tier.trialDays > 0
        ? new Date(Date.now() + tier.trialDays * 24 * 60 * 60 * 1000)
        : null;

    const passwordHash = await hashPassword(body.operator.password);

    const tenant = await prisma.tenant.create({
      data: {
        name: body.name,
        slug: body.slug,
        tierId: tier.id,
        status: tier.trialDays > 0 ? TenantStatus.TRIAL : TenantStatus.ACTIVE,
        trialEndsAt,
        users: {
          create: {
            email: body.operator.email,
            passwordHash,
            role: UserRole.OPERATOR,
            fullName: body.operator.fullName,
          },
        },
      },
      include: { tier: true },
    });

    res.status(201).json({ tenant });
  }),
);

router.get(
  '/tenants/:id',
  asyncHandler(async (req, res) => {
    const tenant = await prisma.tenant.findUnique({
      where: { id: req.params.id },
      include: { tier: true, _count: { select: { customers: true, users: true } } },
    });
    if (!tenant) throw ApiError.notFound('Tenant not found');
    res.json({ tenant });
  }),
);

const updateTenantSchema = z.object({
  name: z.string().min(1).optional(),
  status: z.nativeEnum(TenantStatus).optional(),
  tierName: z.string().optional(),
  trialEndsAt: z.string().datetime().nullable().optional(),
});

router.patch(
  '/tenants/:id',
  validateBody(updateTenantSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof updateTenantSchema>;
    const data: Record<string, unknown> = {};
    if (body.name !== undefined) data.name = body.name;
    if (body.status !== undefined) data.status = body.status;
    if (body.trialEndsAt !== undefined) {
      data.trialEndsAt = body.trialEndsAt ? new Date(body.trialEndsAt) : null;
    }
    if (body.tierName) {
      const tier = await prisma.tier.findUnique({ where: { name: body.tierName } });
      if (!tier) throw ApiError.badRequest(`Unknown tier "${body.tierName}"`);
      data.tierId = tier.id;
    }
    const tenant = await prisma.tenant.update({
      where: { id: req.params.id },
      data,
      include: { tier: true },
    });
    res.json({ tenant });
  }),
);

// Configure PayMongo credentials for a tenant. Per-tenant webhook secrets are
// only permitted for tiers that allow webhooks (Tier2+).
const paymongoSchema = z.object({
  secretKey: z.string().min(1).optional(),
  webhookSecret: z.string().min(1).optional(),
});

router.patch(
  '/tenants/:id/paymongo',
  validateBody(paymongoSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof paymongoSchema>;
    const tenant = await getTenantWithTier(req.params.id);

    const data: Record<string, unknown> = {};
    if (body.secretKey) {
      data.paymongoSecretKeyEnc = encryptSecret(body.secretKey);
    }
    if (body.webhookSecret) {
      if (!tenant.tier.allowsPaymongoWebhook) {
        throw ApiError.forbidden(
          `Tier "${tenant.tier.label}" does not support per-tenant PayMongo webhooks. Upgrade to enable this.`,
        );
      }
      data.paymongoWebhookSecretEnc = encryptSecret(body.webhookSecret);
    }
    if (Object.keys(data).length === 0) {
      throw ApiError.badRequest('Nothing to update');
    }

    await prisma.tenant.update({ where: { id: tenant.id }, data });
    res.json({ ok: true });
  }),
);

// Create an additional operator user for a tenant.
const operatorSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  fullName: z.string().optional(),
});

router.post(
  '/tenants/:id/operators',
  validateBody(operatorSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof operatorSchema>;
    const tenant = await prisma.tenant.findUnique({ where: { id: req.params.id } });
    if (!tenant) throw ApiError.notFound('Tenant not found');
    const passwordHash = await hashPassword(body.password);
    const user = await prisma.user.create({
      data: {
        email: body.email,
        passwordHash,
        role: UserRole.OPERATOR,
        fullName: body.fullName,
        tenantId: tenant.id,
      },
      select: { id: true, email: true, role: true, fullName: true, tenantId: true },
    });
    res.status(201).json({ user });
  }),
);

export default router;
