import crypto from 'crypto';
import { request } from 'undici';
import { prisma } from '../src/lib/prisma';

// End-to-end check: a paid PayMongo webhook reactivates an enforced customer.
async function main(): Promise<void> {
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: 'acme-net' } });

  const customer = await prisma.customer.create({
    data: {
      tenantId: tenant.id,
      fullName: 'Webhook Test',
      pppoeUsername: `wh-${Date.now()}`,
      status: 'SUSPENDED',
      isEnforced: true,
      nextDueAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
    },
  });

  const linkId = `link_${Date.now()}`;
  await prisma.payment.create({
    data: {
      tenantId: tenant.id,
      customerId: customer.id,
      amountPhp: 1499,
      status: 'PENDING',
      paymongoLinkId: linkId,
      referenceNumber: 'REF-WH',
    },
  });

  const payload = JSON.stringify({
    data: {
      attributes: {
        type: 'link.payment.paid',
        data: {
          id: linkId,
          type: 'link',
          attributes: {
            status: 'paid',
            amount: 149900,
            reference_number: 'REF-WH',
            payments: [{ data: { id: 'pay_wh' } }],
          },
        },
      },
    },
  });
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = crypto.createHmac('sha256', 'whsec_abc').update(`${ts}.${payload}`).digest('hex');

  const res = await request('http://localhost:4000/webhooks/paymongo/acme-net', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'paymongo-signature': `t=${ts},li=${sig}` },
    body: payload,
  });
  console.log('webhook status:', res.statusCode, await res.body.text());

  const after = await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } });
  const payment = await prisma.payment.findFirstOrThrow({ where: { paymongoLinkId: linkId } });
  console.log('customer status:', after.status, 'isEnforced:', after.isEnforced, 'lastPaymentAt:', after.lastPaymentAt);
  console.log('payment status:', payment.status, 'paymongoPaymentId:', payment.paymongoPaymentId);

  const ok =
    after.status === 'ACTIVE' && !after.isEnforced && payment.status === 'PAID';
  console.log(ok ? 'PASS' : 'FAIL');

  // cleanup
  await prisma.payment.deleteMany({ where: { customerId: customer.id } });
  await prisma.customer.delete({ where: { id: customer.id } });
  await prisma.$disconnect();
  if (!ok) process.exit(1);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
