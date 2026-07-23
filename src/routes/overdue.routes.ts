import { Router } from 'express';
import { CustomerStatus, UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { authenticate, requireRole, resolveTenantId } from '../middleware/auth';
import { env } from '../config/env';
import { enforceCustomer, restoreCustomer } from '../services/billing';

const router = Router();
router.use(authenticate, requireRole(UserRole.OPERATOR, UserRole.SUPERADMIN));

type Bucket = 'SUSPENDED' | 'GRACE' | 'ACTIVE_NOT_ENFORCED';

function classify(
  customer: { status: CustomerStatus; isEnforced: boolean; nextDueAt: Date | null; gracePeriodDays: number | null },
  now: Date,
): Bucket | null {
  if (!customer.nextDueAt) return null;
  const isOverdue = customer.nextDueAt.getTime() < now.getTime();
  if (!isOverdue) return null;

  if (customer.isEnforced || customer.status === CustomerStatus.SUSPENDED) {
    return 'SUSPENDED';
  }
  const graceDays = customer.gracePeriodDays ?? env.defaultGraceDays;
  const graceEnd = customer.nextDueAt.getTime() + graceDays * 24 * 60 * 60 * 1000;
  if (now.getTime() < graceEnd) {
    return 'GRACE';
  }
  return 'ACTIVE_NOT_ENFORCED';
}

// Lists overdue customers with summary counts for the enforcement dashboard.
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const now = new Date();
    const customers = await prisma.customer.findMany({
      where: { tenantId, nextDueAt: { lt: now } },
      include: { plan: { select: { name: true, mikrotikProfile: true } }, router: { select: { name: true } } },
      orderBy: { nextDueAt: 'asc' },
    });

    const summary = { totalOverdue: 0, suspended: 0, grace: 0, activeNotEnforced: 0 };
    const list = customers
      .map((c) => {
        const bucket = classify(c, now);
        if (!bucket) return null;
        summary.totalOverdue += 1;
        if (bucket === 'SUSPENDED') summary.suspended += 1;
        if (bucket === 'GRACE') summary.grace += 1;
        if (bucket === 'ACTIVE_NOT_ENFORCED') summary.activeNotEnforced += 1;
        return {
          id: c.id,
          fullName: c.fullName,
          pppoeUsername: c.pppoeUsername,
          status: c.status,
          isEnforced: c.isEnforced,
          nextDueAt: c.nextDueAt,
          knownProfile: c.knownProfile ?? c.plan?.mikrotikProfile ?? null,
          router: c.router?.name ?? null,
          bucket,
        };
      })
      .filter(Boolean);

    res.json({ summary, customers: list });
  }),
);

// Enforce all overdue-and-past-grace customers.
router.post(
  '/enforce-all',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const now = new Date();
    const customers = await prisma.customer.findMany({
      where: { tenantId, isEnforced: false, nextDueAt: { lt: now } },
    });
    let enforced = 0;
    const errors: Array<{ id: string; error: string }> = [];
    for (const c of customers) {
      if (classify(c, now) !== 'ACTIVE_NOT_ENFORCED') continue;
      try {
        await enforceCustomer(c.id);
        enforced += 1;
      } catch (err) {
        errors.push({ id: c.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    res.json({ enforced, errors });
  }),
);

// Restore all currently enforced customers.
router.post(
  '/restore-all',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const customers = await prisma.customer.findMany({
      where: { tenantId, isEnforced: true },
    });
    let restored = 0;
    const errors: Array<{ id: string; error: string }> = [];
    for (const c of customers) {
      try {
        await restoreCustomer(c.id);
        restored += 1;
      } catch (err) {
        errors.push({ id: c.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    res.json({ restored, errors });
  }),
);

export default router;
