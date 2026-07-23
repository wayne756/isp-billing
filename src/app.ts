import express, { Express, Request, Response } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';

import authRoutes from './routes/auth.routes';
import tenantRoutes from './routes/tenants.routes';
import planRoutes from './routes/plans.routes';
import areaRoutes from './routes/areas.routes';
import routerRoutes from './routes/routers.routes';
import customerRoutes from './routes/customers.routes';
import invoiceRoutes from './routes/invoices.routes';
import paymentRoutes from './routes/payments.routes';
import onuRoutes from './routes/onu.routes';
import overdueRoutes from './routes/overdue.routes';
import dashboardRoutes from './routes/dashboard.routes';
import meRoutes from './routes/me.routes';
import webhookRoutes from './routes/webhooks.routes';
import { errorHandler, notFoundHandler } from './middleware/error';

export function createApp(): Express {
  const app = express();

  app.use(helmet());
  app.use(cors());
  app.use(morgan('dev'));

  // Capture the raw body so webhook signatures can be verified.
  app.use(
    express.json({
      limit: '1mb',
      verify: (req: Request, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    }),
  );

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  // Public webhook receiver (signature-verified).
  app.use('/webhooks', webhookRoutes);

  // Authenticated API.
  app.use('/api/auth', authRoutes);
  app.use('/api/admin', tenantRoutes);
  app.use('/api/plans', planRoutes);
  app.use('/api/areas', areaRoutes);
  app.use('/api/routers', routerRoutes);
  app.use('/api/customers', customerRoutes);
  app.use('/api/invoices', invoiceRoutes);
  app.use('/api/payments', paymentRoutes);
  app.use('/api/onu', onuRoutes);
  app.use('/api/overdue', overdueRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/me', meRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
