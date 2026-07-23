import { Router } from 'express';
import { z } from 'zod';
import { BillingDayType, ConnectionType, CustomerStatus, Prisma, UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody, validateQuery } from '../middleware/validate';
import { authenticate, requireRole, resolveTenantId } from '../middleware/auth';
import { ApiError } from '../lib/errors';
import { hashPassword } from '../lib/password';
import {
  assertCanAddSubscriber,
  evaluateSubscriberCap,
  getTenantWithTier,
} from '../services/tenant';
import { computeNextDueDate, enforceCustomer, restoreCustomer } from '../services/billing';
import { nextInvoiceNumber } from '../services/invoice';

const router = Router();
router.use(authenticate, requireRole(UserRole.OPERATOR, UserRole.SUPERADMIN));

const createCustomerSchema = z.object({
  fullName: z.string().min(1),
  pppoeUsername: z.string().min(1),
  connectionType: z.nativeEnum(ConnectionType).default(ConnectionType.PPPOE),
  planId: z.string().optional(),
  priceOverridePhp: z.number().int().nonnegative().optional(),
  installationFeePhp: z.number().int().nonnegative().optional(),
  routerId: z.string().optional(),
  areaId: z.string().optional(),
  billingDayType: z.nativeEnum(BillingDayType).default(BillingDayType.DAY_15),
  billingDay: z.number().int().min(1).max(28).optional(),
  gracePeriodDays: z.number().int().min(0).max(60).optional(),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
  address: z.string().optional(),
  contactNumber: z.string().optional(),
  // Optional self-service login for the customer.
  login: z
    .object({ email: z.string().email(), password: z.string().min(8) })
    .optional(),
});

// Validates that referenced plan/router/area belong to the tenant.
async function assertReferencesBelongToTenant(
  tenantId: string,
  refs: { planId?: string; routerId?: string; areaId?: string },
): Promise<void> {
  if (refs.planId) {
    const plan = await prisma.plan.findFirst({ where: { id: refs.planId, tenantId } });
    if (!plan) throw ApiError.badRequest('planId does not belong to this tenant');
  }
  if (refs.routerId) {
    const r = await prisma.router.findFirst({ where: { id: refs.routerId, tenantId } });
    if (!r) throw ApiError.badRequest('routerId does not belong to this tenant');
  }
  if (refs.areaId) {
    const a = await prisma.area.findFirst({ where: { id: refs.areaId, tenantId } });
    if (!a) throw ApiError.badRequest('areaId does not belong to this tenant');
  }
}

const listQuerySchema = z.object({
  status: z.nativeEnum(CustomerStatus).optional(),
  areaId: z.string().optional(),
  search: z.string().optional(),
  tenantId: z.string().optional(),
});

router.get(
  '/',
  validateQuery(listQuerySchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const q = req.query as z.infer<typeof listQuerySchema>;
    const where: Prisma.CustomerWhereInput = { tenantId };
    if (q.status) where.status = q.status;
    if (q.areaId) where.areaId = q.areaId;
    if (q.search) {
      where.OR = [
        { fullName: { contains: q.search, mode: 'insensitive' } },
        { pppoeUsername: { contains: q.search, mode: 'insensitive' } },
      ];
    }
    const customers = await prisma.customer.findMany({
      where,
      include: { plan: true, area: true, router: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ customers });
  }),
);

// Reports current subscriber-cap usage for the tenant.
router.get(
  '/cap-status',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const tenant = await getTenantWithTier(tenantId);
    const status = await evaluateSubscriberCap(tenant, 0);
    res.json({ tier: tenant.tier.label, ...status });
  }),
);

router.post(
  '/',
  validateBody(createCustomerSchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const body = req.body as z.infer<typeof createCustomerSchema>;
    const tenant = await getTenantWithTier(tenantId);

    // Enforce the tier subscriber cap (warning at last slot, block beyond).
    await assertCanAddSubscriber(tenant);
    await assertReferencesBelongToTenant(tenantId, body);

    const now = new Date();
    const nextDueAt = computeNextDueDate(
      { billingDayType: body.billingDayType, billingDay: body.billingDay ?? null },
      now,
    );

    const result = await prisma.$transaction(async (tx) => {
      const customer = await tx.customer.create({
        data: {
          tenantId,
          fullName: body.fullName,
          pppoeUsername: body.pppoeUsername,
          connectionType: body.connectionType,
          planId: body.planId,
          priceOverridePhp: body.priceOverridePhp,
          installationFeePhp: body.installationFeePhp,
          routerId: body.routerId,
          areaId: body.areaId,
          billingDayType: body.billingDayType,
          billingDay: body.billingDay,
          gracePeriodDays: body.gracePeriodDays,
          latitude: body.latitude,
          longitude: body.longitude,
          address: body.address,
          contactNumber: body.contactNumber,
          status: CustomerStatus.ACTIVE,
          nextDueAt,
        },
      });

      // Auto-create an installation fee invoice when a fee is set.
      if (body.installationFeePhp && body.installationFeePhp > 0) {
        await tx.invoice.create({
          data: {
            tenantId,
            customerId: customer.id,
            number: await nextInvoiceNumber(tx, tenantId),
            installationFeePhp: body.installationFeePhp,
            totalPhp: body.installationFeePhp,
            dueDate: nextDueAt,
          },
        });
      }

      // Optional customer self-service login.
      if (body.login) {
        await tx.user.create({
          data: {
            email: body.login.email,
            passwordHash: await hashPassword(body.login.password),
            role: UserRole.CUSTOMER,
            tenantId,
            customerId: customer.id,
            fullName: body.fullName,
          },
        });
      }

      return customer;
    });

    const capAfter = await evaluateSubscriberCap(tenant, 0);
    res.status(201).json({ customer: result, capWarning: capAfter.warning });
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const customer = await prisma.customer.findFirst({
      where: { id: req.params.id, tenantId },
      include: {
        plan: true,
        area: true,
        router: { select: { id: true, name: true } },
        invoices: { orderBy: { createdAt: 'desc' }, take: 20 },
        payments: { orderBy: { createdAt: 'desc' }, take: 20 },
      },
    });
    if (!customer) throw ApiError.notFound('Customer not found');
    res.json({ customer });
  }),
);

const updateCustomerSchema = createCustomerSchema.partial().omit({ login: true });

router.patch(
  '/:id',
  validateBody(updateCustomerSchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.customer.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Customer not found');
    const body = req.body as z.infer<typeof updateCustomerSchema>;
    await assertReferencesBelongToTenant(tenantId, body);
    const customer = await prisma.customer.update({ where: { id: existing.id }, data: body });
    res.json({ customer });
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.customer.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Customer not found');
    await prisma.customer.delete({ where: { id: existing.id } });
    res.status(204).send();
  }),
);

// Manual enforcement (switch to UNPAID / disable + kick).
router.post(
  '/:id/suspend',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.customer.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Customer not found');
    await enforceCustomer(existing.id);
    const customer = await prisma.customer.findUnique({ where: { id: existing.id } });
    res.json({ customer });
  }),
);

// Manual restore.
router.post(
  '/:id/reactivate',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.customer.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Customer not found');
    await restoreCustomer(existing.id);
    const customer = await prisma.customer.findUnique({ where: { id: existing.id } });
    res.json({ customer });
  }),
);

export default router;
