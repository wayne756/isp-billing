import { NextFunction, Request, Response } from 'express';
import { UserRole } from '@prisma/client';
import { ApiError } from '../lib/errors';
import { verifyToken, JwtPayload } from '../lib/jwt';

// Verifies the Bearer token and attaches the decoded payload to req.auth.
export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw ApiError.unauthorized('Missing bearer token');
  }
  const token = header.slice('Bearer '.length).trim();
  try {
    req.auth = verifyToken(token);
  } catch {
    throw ApiError.unauthorized('Invalid or expired token');
  }
  next();
}

// Restricts a route to specific roles.
export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      throw ApiError.unauthorized();
    }
    if (!roles.includes(req.auth.role)) {
      throw ApiError.forbidden('Insufficient role');
    }
    next();
  };
}

export function getAuth(req: Request): JwtPayload {
  if (!req.auth) {
    throw ApiError.unauthorized();
  }
  return req.auth;
}

// Resolves the tenant id a request operates on.
// - OPERATOR / CUSTOMER: always their own tenant (from the token).
// - SUPERADMIN: may act on any tenant, supplied via ?tenantId or x-tenant-id.
export function resolveTenantId(req: Request): string {
  const auth = getAuth(req);
  if (auth.role === UserRole.SUPERADMIN) {
    const headerTenant = req.header('x-tenant-id');
    const queryTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
    const tenantId = headerTenant || queryTenant;
    if (!tenantId) {
      throw ApiError.badRequest(
        'Superadmin must specify a tenant via x-tenant-id header or tenantId query param',
      );
    }
    return tenantId;
  }
  if (!auth.tenantId) {
    throw ApiError.forbidden('User is not associated with a tenant');
  }
  return auth.tenantId;
}
