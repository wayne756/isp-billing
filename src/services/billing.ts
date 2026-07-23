import { BillingDayType, Customer, CustomerStatus, PaymentStatus, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { env } from '../config/env';
import { MikrotikClient } from './mikrotik';

type CustomerWithRelations = Prisma.CustomerGetPayload<{
  include: { router: true; plan: true };
}>;

// ---------------------------------------------------------------------------
// Billing dates
// ---------------------------------------------------------------------------

function billingDayOfMonth(customer: Pick<Customer, 'billingDayType' | 'billingDay'>): number {
  switch (customer.billingDayType) {
    case BillingDayType.DAY_15:
      return 15;
    case BillingDayType.DAY_30:
      return 30;
    case BillingDayType.SPECIFIC:
      return customer.billingDay ?? 1;
    default:
      return 1;
  }
}

// Computes the next due date strictly after `from`, clamped to valid days.
export function computeNextDueDate(
  customer: Pick<Customer, 'billingDayType' | 'billingDay'>,
  from: Date = new Date(),
): Date {
  const day = billingDayOfMonth(customer);
  const candidate = clampDay(from.getUTCFullYear(), from.getUTCMonth(), day);
  if (candidate.getTime() > from.getTime()) {
    return candidate;
  }
  // Otherwise roll to next month.
  return clampDay(from.getUTCFullYear(), from.getUTCMonth() + 1, day);
}

function clampDay(year: number, month: number, day: number): Date {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const safeDay = Math.min(day, lastDay);
  return new Date(Date.UTC(year, month, safeDay, 0, 0, 0));
}

function graceDaysFor(customer: Pick<Customer, 'gracePeriodDays'>): number {
  return customer.gracePeriodDays ?? env.defaultGraceDays;
}

// ---------------------------------------------------------------------------
// MikroTik enforcement
// ---------------------------------------------------------------------------

// Applies enforcement on the router: remember the current profile, switch the
// PPP secret to the router's UNPAID profile (or disable it), then kick any
// active session. Safe to call when no router is assigned (DB-only update).
export async function enforceCustomer(customerId: string): Promise<void> {
  const customer = await prisma.customer.findUniqueOrThrow({
    where: { id: customerId },
    include: { router: true, plan: true },
  });

  if (customer.router && customer.router.isActive) {
    await applyRouterEnforcement(customer);
  } else {
    logger.warn('Enforcing customer without an active router (DB-only)', {
      customerId,
    });
  }

  await prisma.customer.update({
    where: { id: customerId },
    data: { status: CustomerStatus.SUSPENDED, isEnforced: true },
  });
  await log(customer.tenantId, customerId, 'ENFORCE', 'Suspended for non-payment');
}

async function applyRouterEnforcement(customer: CustomerWithRelations): Promise<void> {
  const router = customer.router;
  if (!router) return;
  const client = new MikrotikClient(router);

  // Remember the profile currently applied so we can restore it on payment.
  const currentProfile = await client.getSecretProfile(customer.pppoeUsername);
  const knownProfile = currentProfile && currentProfile !== router.unpaidProfile
    ? currentProfile
    : customer.knownProfile ?? customer.plan?.mikrotikProfile ?? undefined;

  if (router.unpaidProfile) {
    await client.setSecretProfile(customer.pppoeUsername, router.unpaidProfile);
  } else {
    await client.setSecretDisabled(customer.pppoeUsername, true);
  }
  await client.kickActiveSession(customer.pppoeUsername);

  if (knownProfile && knownProfile !== customer.knownProfile) {
    await prisma.customer.update({
      where: { id: customer.id },
      data: { knownProfile },
    });
  }
}

// Restores a customer's connection: switch the PPP secret back to its known
// profile (or plan profile) and re-enable it.
export async function restoreCustomer(customerId: string): Promise<void> {
  const customer = await prisma.customer.findUniqueOrThrow({
    where: { id: customerId },
    include: { router: true, plan: true },
  });

  if (customer.router && customer.router.isActive) {
    const client = new MikrotikClient(customer.router);
    const targetProfile =
      customer.knownProfile ?? customer.plan?.mikrotikProfile ?? undefined;
    if (targetProfile) {
      await client.setSecretProfile(customer.pppoeUsername, targetProfile);
    }
    await client.setSecretDisabled(customer.pppoeUsername, false);
  } else {
    logger.warn('Restoring customer without an active router (DB-only)', {
      customerId,
    });
  }

  await prisma.customer.update({
    where: { id: customerId },
    data: { status: CustomerStatus.ACTIVE, isEnforced: false },
  });
  await log(customer.tenantId, customerId, 'RESTORE', 'Reactivated');
}

// ---------------------------------------------------------------------------
// Payment reactivation
// ---------------------------------------------------------------------------

// Marks a payment paid (idempotent) and reactivates the subscriber.
export async function markPaymentPaidAndReactivate(
  paymentId: string,
  paymongoPaymentId?: string,
): Promise<void> {
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });

  if (payment.status === PaymentStatus.PAID) {
    logger.info('Payment already marked paid; skipping', { paymentId });
    return;
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.payment.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.PAID,
        paidAt: now,
        paymongoPaymentId: paymongoPaymentId ?? payment.paymongoPaymentId,
      },
    });

    if (payment.invoiceId) {
      await tx.invoice.update({
        where: { id: payment.invoiceId },
        data: { status: 'PAID' },
      });
    }

    const customer = await tx.customer.findUnique({ where: { id: payment.customerId } });
    if (customer) {
      await tx.customer.update({
        where: { id: customer.id },
        data: {
          lastPaymentAt: now,
          nextDueAt: computeNextDueDate(customer, now),
        },
      });
    }
  });

  await log(payment.tenantId, payment.customerId, 'PAYMENT_PAID', `Payment ${paymentId} paid`);

  // Restore connectivity if the customer was enforced.
  const customer = await prisma.customer.findUnique({ where: { id: payment.customerId } });
  if (customer && customer.isEnforced) {
    try {
      await restoreCustomer(customer.id);
    } catch (err) {
      logger.error('Failed to restore customer after payment', {
        customerId: customer.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Daily suspension sweep
// ---------------------------------------------------------------------------

export interface SweepResult {
  checked: number;
  enforced: number;
  errors: number;
}

// Enforces every customer whose due date + grace period has passed and who is
// not already enforced. Runs across all tenants.
export async function runSuspensionSweep(now: Date = new Date()): Promise<SweepResult> {
  const result: SweepResult = { checked: 0, enforced: 0, errors: 0 };

  const candidates = await prisma.customer.findMany({
    where: {
      isEnforced: false,
      status: { in: [CustomerStatus.ACTIVE, CustomerStatus.GRACE] },
      plan: { type: { not: 'FREE' } },
      nextDueAt: { not: null },
    },
  });

  for (const customer of candidates) {
    result.checked += 1;
    if (!customer.nextDueAt) continue;
    const graceMs = graceDaysFor(customer) * 24 * 60 * 60 * 1000;
    const enforceAfter = customer.nextDueAt.getTime() + graceMs;
    if (now.getTime() < enforceAfter) {
      continue;
    }
    try {
      await enforceCustomer(customer.id);
      result.enforced += 1;
    } catch (err) {
      result.errors += 1;
      logger.error('Suspension sweep failed for customer', {
        customerId: customer.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  logger.info('Suspension sweep complete', { ...result });
  return result;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function log(
  tenantId: string,
  customerId: string | null,
  action: string,
  detail?: string,
): Promise<void> {
  await prisma.billingLog.create({
    data: { tenantId, customerId, action, detail },
  });
}
