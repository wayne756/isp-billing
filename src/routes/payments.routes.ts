import { Router } from 'express';
import { z } from 'zod';
import { PaymentStatus, Prisma, UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody, validateQuery } from '../middleware/validate';
import { authenticate, requireRole, resolveTenantId } from '../middleware/auth';
import { ApiError } from '../lib/errors';
import { getTenantWithTier, resolvePaymongoSecretKey } from '../services/tenant';
import { monthlyFeeFor } from '../services/invoice';
import { createPaymentLink } from '../services/paymongo';

const router = Router();
router.use(authenticate, requireRole(UserRole.OPERATOR, UserRole.SUPERADMIN));

const listQuerySchema = z.object({
  status: z.nativeEnum(PaymentStatus).optional(),
  customerId: z.string().optional(),
  tenantId: z.string().optional(),
});

router.get(
  '/',
  validateQuery(listQuerySchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const q = req.query as z.infer<typeof listQuerySchema>;
    const where: Prisma.PaymentWhereInput = { tenantId };
    if (q.status) where.status = q.status;
    if (q.customerId) where.customerId = q.customerId;
    const payments = await prisma.payment.findMany({
      where,
      include: { customer: { select: { id: true, fullName: true, pppoeUsername: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ payments });
  }),
);

const createLinkSchema = z.object({
  customerId: z.string().min(1),
  // If omitted, the customer's monthly fee (or the invoice total) is used.
  amountPhp: z.number().int().positive().optional(),
  invoiceId: z.string().optional(),
  description: z.string().optional(),
});

// Creates a PayMongo payment link for a customer and records a PENDING payment.
router.post(
  '/link',
  validateBody(createLinkSchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const body = req.body as z.infer<typeof createLinkSchema>;
    const tenant = await getTenantWithTier(tenantId);

    const customer = await prisma.customer.findFirst({
      where: { id: body.customerId, tenantId },
      include: { plan: true },
    });
    if (!customer) throw ApiError.badRequest('customerId does not belong to this tenant');

    let invoice = null;
    if (body.invoiceId) {
      invoice = await prisma.invoice.findFirst({
        where: { id: body.invoiceId, tenantId, customerId: customer.id },
      });
      if (!invoice) throw ApiError.badRequest('invoiceId does not belong to this customer');
    }

    const amountPhp = body.amountPhp ?? invoice?.totalPhp ?? monthlyFeeFor(customer);
    if (!amountPhp || amountPhp <= 0) {
      throw ApiError.badRequest('Unable to determine a positive amount to charge');
    }

    const secretKey = resolvePaymongoSecretKey(tenant);
    const description =
      body.description ?? `Payment for ${customer.fullName} (${customer.pppoeUsername})`;

    const link = await createPaymentLink(secretKey, {
      amountPhp,
      description,
      remarks: tenant.slug,
    });

    const payment = await prisma.payment.create({
      data: {
        tenantId,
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

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const payment = await prisma.payment.findFirst({
      where: { id: req.params.id, tenantId },
      include: { customer: true, invoice: true },
    });
    if (!payment) throw ApiError.notFound('Payment not found');
    res.json({ payment });
  }),
);

export default router;
