import { Router } from 'express';
import { z } from 'zod';
import { PaymentStatus, UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody } from '../middleware/validate';
import { authenticate, getAuth, requireRole } from '../middleware/auth';
import { ApiError } from '../lib/errors';
import { getTenantWithTier, resolvePaymongoSecretKey } from '../services/tenant';
import { monthlyFeeFor } from '../services/invoice';
import { createPaymentLink } from '../services/paymongo';

const router = Router();
// Customer self-service portal (separate login from operators/superadmin).
router.use(authenticate, requireRole(UserRole.CUSTOMER));

function customerId(req: Parameters<typeof getAuth>[0]): string {
  const auth = getAuth(req);
  if (!auth.customerId) throw ApiError.forbidden('No customer linked to this account');
  return auth.customerId;
}

router.get(
  '/profile',
  asyncHandler(async (req, res) => {
    const id = customerId(req);
    const customer = await prisma.customer.findUnique({
      where: { id },
      include: { plan: true, area: true },
    });
    if (!customer) throw ApiError.notFound('Customer not found');
    res.json({ customer });
  }),
);

router.get(
  '/invoices',
  asyncHandler(async (req, res) => {
    const id = customerId(req);
    const invoices = await prisma.invoice.findMany({
      where: { customerId: id },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ invoices });
  }),
);

router.get(
  '/payments',
  asyncHandler(async (req, res) => {
    const id = customerId(req);
    const payments = await prisma.payment.findMany({
      where: { customerId: id },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ payments });
  }),
);

const paySchema = z.object({
  amountPhp: z.number().int().positive().optional(),
  invoiceId: z.string().optional(),
});

// Customer initiates their own PayMongo payment link.
router.post(
  '/pay',
  validateBody(paySchema),
  asyncHandler(async (req, res) => {
    const id = customerId(req);
    const body = req.body as z.infer<typeof paySchema>;
    const customer = await prisma.customer.findUnique({
      where: { id },
      include: { plan: true },
    });
    if (!customer) throw ApiError.notFound('Customer not found');

    const tenant = await getTenantWithTier(customer.tenantId);

    let invoice = null;
    if (body.invoiceId) {
      invoice = await prisma.invoice.findFirst({
        where: { id: body.invoiceId, customerId: id },
      });
      if (!invoice) throw ApiError.badRequest('Invoice not found');
    }

    const amountPhp = body.amountPhp ?? invoice?.totalPhp ?? monthlyFeeFor(customer);
    if (!amountPhp || amountPhp <= 0) {
      throw ApiError.badRequest('Unable to determine a positive amount to charge');
    }

    const secretKey = resolvePaymongoSecretKey(tenant);
    const description = `Payment for ${customer.fullName} (${customer.pppoeUsername})`;
    const link = await createPaymentLink(secretKey, {
      amountPhp,
      description,
      remarks: tenant.slug,
    });

    const payment = await prisma.payment.create({
      data: {
        tenantId: customer.tenantId,
        customerId: customer.id,
        amountPhp,
        status: PaymentStatus.PENDING,
        paymongoLinkId: link.linkId,
        checkoutUrl: link.checkoutUrl,
        referenceNumber: link.referenceNumber,
        description,
        invoiceId: invoice?.id,
      },
    });

    res.status(201).json({ payment, checkoutUrl: link.checkoutUrl });
  }),
);

export default router;
