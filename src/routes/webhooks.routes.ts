import { Router } from 'express';
import { PaymentStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { ApiError } from '../lib/errors';
import { logger } from '../lib/logger';
import { resolvePaymongoWebhookSecret } from '../services/tenant';
import { parseWebhookEvent, verifyWebhookSignature } from '../services/paymongo';
import { markPaymentPaidAndReactivate } from '../services/billing';

const router = Router();

const PAID_EVENT_TYPES = new Set(['link.payment.paid', 'payment.paid']);

// PayMongo webhook receiver, scoped per tenant via slug.
// This route is public; authenticity is verified via HMAC signature.
router.post(
  '/paymongo/:tenantSlug',
  asyncHandler(async (req, res) => {
    const tenant = await prisma.tenant.findUnique({
      where: { slug: req.params.tenantSlug },
    });
    if (!tenant) throw ApiError.notFound('Unknown tenant');

    const webhookSecret = resolvePaymongoWebhookSecret(tenant);
    if (!webhookSecret) {
      // Tier1 (or unconfigured) tenants cannot receive verified webhooks.
      throw ApiError.forbidden('Webhooks are not enabled for this tenant');
    }

    const rawBody = req.rawBody ?? '';
    const signature = req.header('paymongo-signature');
    if (!verifyWebhookSignature(rawBody, signature, webhookSecret)) {
      throw ApiError.unauthorized('Invalid webhook signature');
    }

    const event = parseWebhookEvent(rawBody);
    logger.info('PayMongo webhook received', {
      tenant: tenant.slug,
      type: event.type,
      linkId: event.linkId,
      referenceNumber: event.referenceNumber,
    });

    if (!PAID_EVENT_TYPES.has(event.type) && event.status !== 'paid') {
      // Acknowledge non-payment events so PayMongo stops retrying.
      res.json({ received: true, ignored: true });
      return;
    }

    // Locate the pending payment by link id or reference number.
    const payment = await prisma.payment.findFirst({
      where: {
        tenantId: tenant.id,
        OR: [
          event.linkId ? { paymongoLinkId: event.linkId } : undefined,
          event.referenceNumber ? { referenceNumber: event.referenceNumber } : undefined,
        ].filter(Boolean) as object[],
      },
    });

    if (!payment) {
      logger.warn('Webhook payment not matched', {
        tenant: tenant.slug,
        linkId: event.linkId,
        referenceNumber: event.referenceNumber,
      });
      // Acknowledge to avoid infinite retries; nothing to reconcile.
      res.json({ received: true, matched: false });
      return;
    }

    if (payment.status !== PaymentStatus.PAID) {
      await markPaymentPaidAndReactivate(payment.id, event.paymentId);
    }

    res.json({ received: true, matched: true });
  }),
);

export default router;
