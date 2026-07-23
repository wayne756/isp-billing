import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';

type TxClient = Prisma.TransactionClient | typeof prisma;

// Generates the next per-tenant invoice number, e.g. "INV-000042".
export async function nextInvoiceNumber(tx: TxClient, tenantId: string): Promise<string> {
  const count = await tx.invoice.count({ where: { tenantId } });
  const seq = (count + 1).toString().padStart(6, '0');
  return `INV-${seq}`;
}

// Resolves a customer's effective monthly fee (override or plan price).
export function monthlyFeeFor(customer: {
  priceOverridePhp: number | null;
  plan: { pricePhp: number } | null;
}): number {
  if (customer.priceOverridePhp != null) return customer.priceOverridePhp;
  return customer.plan?.pricePhp ?? 0;
}
