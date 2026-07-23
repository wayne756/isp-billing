# Mini-ISP Billing (Backend)

Multi-tenant billing backend for small ISPs. Automatically suspends unpaid PPPoE
subscribers on MikroTik (RouterOS) and reactivates them the moment a PayMongo
payment is confirmed. Built with Node.js + TypeScript + Express + Prisma
(PostgreSQL).

> This repository is the **backend/API only**. A React frontend can be added on
> top of these endpoints.

## Features

- **Multi-tenant SaaS** — each ISP operator is a tenant with isolated data.
- **Three login roles** — platform `SUPERADMIN`, tenant `OPERATOR`, and
  self-service `CUSTOMER`, all JWT-based.
- **Subscription tiers (Tier1–Tier5)** with subscriber caps and 7-day trial:
  - Tier1 — 50 subscribers, ₱499, 7-day trial, **no** PayMongo webhook.
  - Tier2 — 200 subscribers, ₱799, per-tenant PayMongo webhook enabled.
  - Tier3–Tier5 — larger caps (fully configurable by the superadmin).
  - Creating past the cap is blocked; the last allowed slot returns a warning.
- **MikroTik RouterOS REST client** — disable/enable PPP secrets, switch to an
  `UNPAID` profile, kick active sessions, list secrets (over the WireGuard tunnel).
- **PayMongo integration** — create payment links (GCash / Maya / cards / online
  banking) and verify inbound webhooks with HMAC-SHA256; idempotent reactivation.
- **Auto-suspension sweep** — `node-cron` job runs daily at 06:00 Asia/Manila,
  enforcing customers past their due date + grace period.
- **Overdue enforcement dashboard API** — summary counts and bulk enforce/restore.
- **Plans, customers, invoices, areas, routers, and GPON/ONU mapping** CRUD.
- **Encrypted secrets at rest** — router passwords and PayMongo keys are stored
  with AES-256-GCM.

## Stack

| Concern        | Choice                          |
| -------------- | ------------------------------- |
| Runtime        | Node.js 20+, TypeScript         |
| HTTP framework | Express                         |
| ORM / DB       | Prisma / PostgreSQL             |
| Auth           | JWT (`jsonwebtoken`) + bcrypt   |
| Validation     | Zod                             |
| Scheduling     | node-cron                       |
| HTTP client    | undici                          |

## Getting started

### 1. Prerequisites

- Node.js 20+
- PostgreSQL 14+ (a `docker-compose.yml` is provided)

### 2. Install & configure

```bash
npm install
cp .env.example .env
# Generate a 32-byte encryption key and paste it into SECRETS_ENCRYPTION_KEY:
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Set `JWT_SECRET` and `SECRETS_ENCRYPTION_KEY` in `.env` (see comments there).

### 3. Database

```bash
docker compose up -d          # starts PostgreSQL on :5432
npm run prisma:migrate        # applies migrations
npm run seed                  # tiers + a superadmin + a demo tenant
```

Seed output prints the demo credentials (override via `SEED_*` env vars):

- Superadmin: `admin@platform.local` / `ChangeMe123!`
- Demo operator: `operator@demo-isp.local` / `Operator123!` (tenant `demo-isp`)

### 4. Run

```bash
npm run dev      # ts-node-dev with reload
# or
npm run build && npm start
```

The API listens on `http://localhost:4000`. Health check: `GET /health`.

## Scripts

| Command                | Description                              |
| ---------------------- | ---------------------------------------- |
| `npm run dev`          | Dev server with reload                   |
| `npm run build`        | Compile TypeScript to `dist/`            |
| `npm start`            | Run compiled server                      |
| `npm run typecheck`    | `tsc --noEmit`                           |
| `npm run lint`         | ESLint                                   |
| `npm run prisma:migrate` | Create/apply dev migrations            |
| `npm run seed`         | Seed tiers, superadmin, demo tenant      |

`scripts/test-reactivation.ts` is a manual integration check that simulates a
paid PayMongo webhook and asserts the customer is reactivated.

## API overview

Auth: send `Authorization: Bearer <token>` from `POST /api/auth/login`.
Superadmins target a tenant with an `x-tenant-id` header or `?tenantId=`.

| Area        | Routes                                                                 |
| ----------- | --------------------------------------------------------------------- |
| Auth        | `POST /api/auth/login`, `GET /api/auth/me`                             |
| Platform    | `GET/POST/PATCH /api/admin/tiers`, `/api/admin/tenants`, `.../paymongo`, `.../operators` |
| Dashboard   | `GET /api/dashboard/stats`                                             |
| Plans       | `GET/POST/PATCH/DELETE /api/plans`                                     |
| Areas       | `GET/POST/PATCH/DELETE /api/areas`                                     |
| Routers     | `GET/POST/PATCH/DELETE /api/routers`, `POST /api/routers/:id/test`, `GET /api/routers/:id/ppp-secrets` |
| Customers   | `GET/POST/PATCH/DELETE /api/customers`, `GET /api/customers/cap-status`, `POST /api/customers/:id/suspend`, `POST /api/customers/:id/reactivate` |
| Invoices    | `GET/POST /api/invoices`, `GET /api/invoices/:id`, `POST /api/invoices/:id/void` |
| Payments    | `GET /api/payments`, `POST /api/payments/link`, `GET /api/payments/:id` |
| Overdue     | `GET /api/overdue`, `POST /api/overdue/enforce-all`, `POST /api/overdue/restore-all` |
| ONU mapping | `GET/POST/PATCH/DELETE /api/onu`                                       |
| Customer portal | `GET /api/me/profile`, `GET /api/me/invoices`, `GET /api/me/payments`, `POST /api/me/pay` |
| Webhooks    | `POST /webhooks/paymongo/:tenantSlug` (HMAC-verified, public)          |

## How suspension / reactivation works

1. Each customer has a `nextDueAt` and an optional grace period
   (`DEFAULT_GRACE_DAYS`, default 3).
2. The daily cron (`SUSPENSION_CRON`, default `0 6 * * *` in `BILLING_TIMEZONE`)
   enforces any customer whose `nextDueAt + grace` has passed:
   - remembers their current PPP profile,
   - switches the PPP secret to the router's `UNPAID` profile (or disables it),
   - kicks the active PPPoE session.
3. When PayMongo confirms payment (webhook), the matching payment is marked
   `PAID`, `nextDueAt` advances, and the customer's PPP profile is restored.

Operators can also enforce/restore manually via the customers or overdue routes.

## PayMongo configuration

- Set a per-tenant secret + webhook key: `PATCH /api/admin/tenants/:id/paymongo`.
- Per-tenant webhooks require Tier2+ (Tier1 is rejected).
- Point your PayMongo webhook at `POST {PUBLIC_BASE_URL}/webhooks/paymongo/{tenantSlug}`.
- Optionally set `PAYMONGO_PLATFORM_SECRET_KEY` as a fallback for tenants without
  their own key.

## Security notes

- Router passwords and PayMongo keys are encrypted at rest (AES-256-GCM) and
  never returned by the API.
- Webhook payloads are verified with HMAC-SHA256 before any state change.
- RouterOS calls accept self-signed certs since traffic rides the WireGuard tunnel.
