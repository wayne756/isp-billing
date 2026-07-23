import { Tenant, Tier } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { decryptSecret } from '../lib/crypto';
import { env } from '../config/env';
import { ApiError } from '../lib/errors';

export type TenantWithTier = Tenant & { tier: Tier };

export async function getTenantWithTier(tenantId: string): Promise<TenantWithTier> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    include: { tier: true },
  });
  if (!tenant) {
    throw ApiError.notFound('Tenant not found');
  }
  return tenant;
}

// Resolves the PayMongo secret key a tenant should use.
// - Tenants may configure their own key (required from Tier2 for webhooks).
// - Tier1 tenants without their own key fall back to the platform key if set.
export function resolvePaymongoSecretKey(tenant: TenantWithTier): string {
  if (tenant.paymongoSecretKeyEnc) {
    return decryptSecret(tenant.paymongoSecretKeyEnc);
  }
  if (env.paymongoPlatformSecretKey) {
    return env.paymongoPlatformSecretKey;
  }
  throw ApiError.badRequest(
    'No PayMongo secret key configured for this tenant and no platform key available',
  );
}

// Returns the tenant's webhook signing secret (only meaningful for tiers that
// allow per-tenant webhooks).
export function resolvePaymongoWebhookSecret(tenant: Tenant): string | null {
  if (!tenant.paymongoWebhookSecretEnc) return null;
  return decryptSecret(tenant.paymongoWebhookSecretEnc);
}

export interface CapStatus {
  limit: number;
  current: number;
  atLimit: boolean;
  overLimit: boolean;
  warning: string | null;
}

// Evaluates the tenant subscriber cap for its tier. `additional` is the number
// of customers about to be created (default 1).
export async function evaluateSubscriberCap(
  tenant: TenantWithTier,
  additional = 1,
): Promise<CapStatus> {
  const current = await prisma.customer.count({ where: { tenantId: tenant.id } });
  const limit = tenant.tier.subscriberLimit;
  const projected = current + additional;
  const overLimit = projected > limit;
  const atLimit = projected === limit;

  let warning: string | null = null;
  if (overLimit) {
    warning = `Subscriber limit reached for ${tenant.tier.label} (${limit}). ` +
      `Upgrade the tier to add more than ${limit} subscribers.`;
  } else if (atLimit) {
    warning = `This is the last subscriber allowed on ${tenant.tier.label} (${limit}).`;
  }

  return { limit, current, atLimit, overLimit, warning };
}

// Enforces the cap for a creation attempt, throwing when over the limit.
export async function assertCanAddSubscriber(tenant: TenantWithTier): Promise<CapStatus> {
  const status = await evaluateSubscriberCap(tenant, 1);
  if (status.overLimit) {
    throw ApiError.forbidden(status.warning ?? 'Subscriber limit reached');
  }
  return status;
}
