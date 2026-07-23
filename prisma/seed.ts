import { PlanType, PrismaClient, TenantStatus, UserRole } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

const TIERS = [
  { name: 'Tier1', label: 'Tier 1 - Starter', pricePhp: 499, subscriberLimit: 50, trialDays: 7, allowsPaymongoWebhook: false },
  { name: 'Tier2', label: 'Tier 2 - Growth', pricePhp: 799, subscriberLimit: 200, trialDays: 0, allowsPaymongoWebhook: true },
  { name: 'Tier3', label: 'Tier 3 - Pro', pricePhp: 1499, subscriberLimit: 500, trialDays: 0, allowsPaymongoWebhook: true },
  { name: 'Tier4', label: 'Tier 4 - Business', pricePhp: 2499, subscriberLimit: 1000, trialDays: 0, allowsPaymongoWebhook: true },
  { name: 'Tier5', label: 'Tier 5 - Enterprise', pricePhp: 4999, subscriberLimit: 2500, trialDays: 0, allowsPaymongoWebhook: true },
];

async function main(): Promise<void> {
  const superadminEmail = process.env.SEED_SUPERADMIN_EMAIL ?? 'admin@platform.local';
  const superadminPassword = process.env.SEED_SUPERADMIN_PASSWORD ?? 'ChangeMe123!';
  const operatorPassword = process.env.SEED_OPERATOR_PASSWORD ?? 'Operator123!';

  // Tiers
  for (const tier of TIERS) {
    await prisma.tier.upsert({
      where: { name: tier.name },
      update: tier,
      create: tier,
    });
  }
  console.log(`Seeded ${TIERS.length} tiers`);

  // Superadmin (no tenant)
  const existingAdmin = await prisma.user.findFirst({
    where: { email: superadminEmail, tenantId: null },
  });
  if (!existingAdmin) {
    await prisma.user.create({
      data: {
        email: superadminEmail,
        passwordHash: await bcrypt.hash(superadminPassword, 10),
        role: UserRole.SUPERADMIN,
        fullName: 'Platform Superadmin',
      },
    });
    console.log(`Created superadmin: ${superadminEmail} / ${superadminPassword}`);
  } else {
    console.log('Superadmin already exists, skipping');
  }

  // Demo tenant on Tier1 with a 7-day trial
  const tier1 = await prisma.tier.findUniqueOrThrow({ where: { name: 'Tier1' } });
  const demoSlug = 'demo-isp';
  let tenant = await prisma.tenant.findUnique({ where: { slug: demoSlug } });
  if (!tenant) {
    tenant = await prisma.tenant.create({
      data: {
        name: 'Demo ISP',
        slug: demoSlug,
        tierId: tier1.id,
        status: TenantStatus.TRIAL,
        trialEndsAt: new Date(Date.now() + tier1.trialDays * 24 * 60 * 60 * 1000),
        users: {
          create: {
            email: 'operator@demo-isp.local',
            passwordHash: await bcrypt.hash(operatorPassword, 10),
            role: UserRole.OPERATOR,
            fullName: 'Demo Operator',
          },
        },
        areas: { create: [{ name: 'Poblacion' }, { name: 'Barangay 2' }] },
      },
    });
    console.log(`Created demo tenant "${tenant.slug}" (operator@demo-isp.local / ${operatorPassword})`);

    const plan = await prisma.plan.create({
      data: {
        tenantId: tenant.id,
        name: 'Fiber 50',
        type: PlanType.POSTPAID_MONTHLY,
        pricePhp: 999,
        downloadLimit: '50M',
        uploadLimit: '50M',
        mikrotikProfile: 'fiber-50',
      },
    });

    const area = await prisma.area.findFirst({ where: { tenantId: tenant.id } });
    await prisma.customer.create({
      data: {
        tenantId: tenant.id,
        fullName: 'Juan Dela Cruz',
        pppoeUsername: 'juan.delacruz',
        planId: plan.id,
        areaId: area?.id,
        nextDueAt: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000),
      },
    });
    console.log('Created demo plan and customer');
  } else {
    console.log('Demo tenant already exists, skipping');
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (err) => {
    console.error(err);
    await prisma.$disconnect();
    process.exit(1);
  });
