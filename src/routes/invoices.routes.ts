import { Router } from 'express';
import { z } from 'zod';
import { InvoiceStatus, Prisma, UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { validateBody, validateQuery } from '../middleware/validate';
import { authenticate, requireRole, resolveTenantId } from '../middleware/auth';
import { ApiError } from '../lib/errors';
import { nextInvoiceNumber } from '../services/invoice';

const router = Router();
router.use(authenticate, requireRole(UserRole.OPERATOR, UserRole.SUPERADMIN));

const createInvoiceSchema = z.object({
  customerId: z.string().min(1),
  netMonthlyFeePhp: z.number().int().nonnegative().default(0),
  balanceFromPrevPhp: z.number().int().nonnegative().default(0),
  installationFeePhp: z.number().int().nonnegative().default(0),
  reconnectionFeePhp: z.number().int().nonnegative().default(0),
  otherFeePhp: z.number().int().nonnegative().default(0),
  dueDate: z.string().datetime(),
  periodStart: z.string().datetime().optional(),
  periodEnd: z.string().datetime().optional(),
});

const listQuerySchema = z.object({
  status: z.nativeEnum(InvoiceStatus).optional(),
  customerId: z.string().optional(),
  tenantId: z.string().optional(),
});

router.get(
  '/',
  validateQuery(listQuerySchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const q = req.query as z.infer<typeof listQuerySchema>;
    const where: Prisma.InvoiceWhereInput = { tenantId };
    if (q.status) where.status = q.status;
    if (q.customerId) where.customerId = q.customerId;
    const invoices = await prisma.invoice.findMany({
      where,
      include: { customer: { select: { id: true, fullName: true, pppoeUsername: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ invoices });
  }),
);

router.post(
  '/',
  validateBody(createInvoiceSchema),
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const body = req.body as z.infer<typeof createInvoiceSchema>;

    const customer = await prisma.customer.findFirst({
      where: { id: body.customerId, tenantId },
    });
    if (!customer) throw ApiError.badRequest('customerId does not belong to this tenant');

    const totalPhp =
      body.netMonthlyFeePhp +
      body.balanceFromPrevPhp +
      body.installationFeePhp +
      body.reconnectionFeePhp +
      body.otherFeePhp;

    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: body.customerId,
        number: await nextInvoiceNumber(prisma, tenantId),
        netMonthlyFeePhp: body.netMonthlyFeePhp,
        balanceFromPrevPhp: body.balanceFromPrevPhp,
        installationFeePhp: body.installationFeePhp,
        reconnectionFeePhp: body.reconnectionFeePhp,
        otherFeePhp: body.otherFeePhp,
        totalPhp,
        dueDate: new Date(body.dueDate),
        periodStart: body.periodStart ? new Date(body.periodStart) : undefined,
        periodEnd: body.periodEnd ? new Date(body.periodEnd) : undefined,
      },
    });
    res.status(201).json({ invoice });
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const invoice = await prisma.invoice.findFirst({
      where: { id: req.params.id, tenantId },
      include: { customer: true, payment: true },
    });
    if (!invoice) throw ApiError.notFound('Invoice not found');
    res.json({ invoice });
  }),
);

router.post(
  '/:id/void',
  asyncHandler(async (req, res) => {
    const tenantId = resolveTenantId(req);
    const existing = await prisma.invoice.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw ApiError.notFound('Invoice not found');
    const invoice = await prisma.invoice.update({
      where: { id: existing.id },
      data: { status: InvoiceStatus.VOID },
    });
    res.json({ invoice });
  }),
);

export default router;
