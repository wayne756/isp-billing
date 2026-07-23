import dotenv from 'dotenv';

dotenv.config();

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.trim() !== '' ? value : fallback;
}

function optionalOrUndefined(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() !== '' ? value : undefined;
}

export const env = {
  nodeEnv: optional('NODE_ENV', 'development'),
  port: parseInt(optional('PORT', '4000'), 10),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  jwtExpiresIn: optional('JWT_EXPIRES_IN', '12h'),
  secretsEncryptionKey: required('SECRETS_ENCRYPTION_KEY'),
  billingTimezone: optional('BILLING_TIMEZONE', 'Asia/Manila'),
  suspensionCron: optional('SUSPENSION_CRON', '0 6 * * *'),
  enableCron: optional('ENABLE_CRON', 'true') === 'true',
  defaultGraceDays: parseInt(optional('DEFAULT_GRACE_DAYS', '3'), 10),
  paymongoPlatformSecretKey: optionalOrUndefined('PAYMONGO_PLATFORM_SECRET_KEY'),
  paymongoApiBase: optional('PAYMONGO_API_BASE', 'https://api.paymongo.com/v1'),
  publicBaseUrl: optional('PUBLIC_BASE_URL', 'http://localhost:4000'),
  get isProd(): boolean {
    return this.nodeEnv === 'production';
  },
};

export type Env = typeof env;
