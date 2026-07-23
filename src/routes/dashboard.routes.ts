import { Router } from 'express';
import { CustomerStatus, PaymentStatus, UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { authenticate, requireRole, resolveTenantId } from '../middleware/auth';
import { evaluateSubscriberCap, getTenantWithTier } from '../services/tenant';

const router = Router();
router.use(authenticate, requireRole(UserRole.OPERATOR, UserRole.SUPERADMIN));

// Real-time operator dashboard stats.
router.get(
  '/stats',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const tenant = await getTenantWithTier(tenantId);

    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    const [active, suspended, grace, total, pending, revenueAgg, cap] = await Promise.all([
      prisma.customer.count({ where: { tenantId, status: CustomerStatus.ACTIVE } }),
      prisma.customer.count({ where: { tenantId, status: CustomerStatus.SUSPENDED } }),
      prisma.customer.count({ where: { tenantId, status: CustomerStatus.GRACE } }),
      prisma.customer.count({ where: { tenantId } }),
      prisma.payment.count({ where: { tenantId, status: PaymentStatus.PENDING } }),
      prisma.payment.aggregate({
        _sum: { amountPhp: true },
        where: { tenantId, status: PaymentStatus.PAID, paidAt: { gte: monthStart } },
      }),
      evaluateSubscriberCap(tenant, 0),
    ]);

    res.json({
      tenant: { id: tenant.id, name: tenant.name, tier: tenant.tier.label, status: tenant.status, trialEndsAt: tenant.trialEndsAt },
      customers: { active, suspended, grace, total },
      pendingPayments: pending,
      revenueThisMonthPhp: revenueAgg._sum.amountPhp ?? 0,
      subscriberCap: cap,
    });
  }),
);

export default router;
