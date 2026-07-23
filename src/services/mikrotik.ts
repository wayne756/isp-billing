import { Agent, request as undiciRequest } from 'undici';
import { Router } from '@prisma/client';
import { decryptSecret } from '../lib/crypto';
import { ApiError } from '../lib/errors';
import { logger } from '../lib/logger';

// Minimal RouterOS REST API client.
// RouterOS v7 exposes a REST API under /rest. We use it to manage PPP secrets
// (enable/disable, change profile) and to kick active PPPoE sessions.

export interface PppSecret {
  '.id': string;
  name: string;
  profile?: string;
  disabled?: string;
  service?: string;
  comment?: string;
}

export interface PppActive {
  '.id': string;
  name: string;
  address?: string;
  uptime?: string;
}

interface RouterCredentials {
  host: string;
  apiPort: number;
  useTls: boolean;
  username: string;
  password: string;
}

// Accept self-signed RouterOS certificates on the tunnel; the connection is
// already protected by the WireGuard link.
const insecureTlsAgent = new Agent({
  connect: { rejectUnauthorized: false },
});

function credentialsFromRouter(router: Router): RouterCredentials {
  return {
    host: router.host,
    apiPort: router.apiPort,
    useTls: router.useTls,
    username: router.username,
    password: decryptSecret(router.passwordEnc),
  };
}

function baseUrl(creds: RouterCredentials): string {
  const scheme = creds.useTls ? 'https' : 'http';
  return `${scheme}://${creds.host}:${creds.apiPort}/rest`;
}

function authHeader(creds: RouterCredentials): string {
  const token = Buffer.from(`${creds.username}:${creds.password}`).toString('base64');
  return `Basic ${token}`;
}

async function routerRequest<T>(
  creds: RouterCredentials,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const url = `${baseUrl(creds)}${path}`;
  try {
    const res = await undiciRequest(url, {
      method,
      headers: {
        authorization: authHeader(creds),
        'content-type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      dispatcher: creds.useTls ? insecureTlsAgent : undefined,
      headersTimeout: 10_000,
      bodyTimeout: 10_000,
    });

    const text = await res.body.text();
    if (res.statusCode >= 400) {
      logger.warn('MikroTik request failed', {
        url,
        method,
        status: res.statusCode,
        body: text,
      });
      throw new ApiError(
        502,
        'MIKROTIK_ERROR',
        `RouterOS request failed (${res.statusCode})`,
        text,
      );
    }
    if (!text) {
      return undefined as unknown as T;
    }
    return JSON.parse(text) as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logger.error('MikroTik connection error', {
      url,
      method,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new ApiError(
      502,
      'MIKROTIK_UNREACHABLE',
      'Unable to reach RouterOS device',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export class MikrotikClient {
  private readonly creds: RouterCredentials;

  constructor(router: Router) {
    this.creds = credentialsFromRouter(router);
  }

  async listSecrets(): Promise<PppSecret[]> {
    return routerRequest<PppSecret[]>(this.creds, 'GET', '/ppp/secret');
  }

  async findSecretByName(name: string): Promise<PppSecret | null> {
    const secrets = await routerRequest<PppSecret[]>(
      this.creds,
      'GET',
      `/ppp/secret?name=${encodeURIComponent(name)}`,
    );
    return secrets && secrets.length > 0 ? secrets[0] : null;
  }

  private async requireSecret(name: string): Promise<PppSecret> {
    const secret = await this.findSecretByName(name);
    if (!secret) {
      throw ApiError.notFound(`PPP secret "${name}" not found on router`);
    }
    return secret;
  }

  async setSecretDisabled(name: string, disabled: boolean): Promise<void> {
    const secret = await this.requireSecret(name);
    await routerRequest(this.creds, 'PATCH', `/ppp/secret/${secret['.id']}`, {
      disabled: disabled ? 'true' : 'false',
    });
  }

  async setSecretProfile(name: string, profile: string): Promise<void> {
    const secret = await this.requireSecret(name);
    await routerRequest(this.creds, 'PATCH', `/ppp/secret/${secret['.id']}`, {
      profile,
    });
  }

  // Returns the currently assigned profile so callers can remember it before
  // switching to an "unpaid" profile.
  async getSecretProfile(name: string): Promise<string | undefined> {
    const secret = await this.findSecretByName(name);
    return secret?.profile;
  }

  async listActive(): Promise<PppActive[]> {
    return routerRequest<PppActive[]>(this.creds, 'GET', '/ppp/active');
  }

  // Immediately disconnects an active PPPoE session by username, if present.
  async kickActiveSession(name: string): Promise<boolean> {
    const active = await routerRequest<PppActive[]>(
      this.creds,
      'GET',
      `/ppp/active?name=${encodeURIComponent(name)}`,
    );
    if (!active || active.length === 0) {
      return false;
    }
    for (const session of active) {
      await routerRequest(this.creds, 'DELETE', `/ppp/active/${session['.id']}`);
    }
    return true;
  }

  // Verifies connectivity/credentials by hitting a lightweight endpoint.
  async testConnection(): Promise<boolean> {
    await routerRequest(this.creds, 'GET', '/system/resource');
    return true;
  }
}
