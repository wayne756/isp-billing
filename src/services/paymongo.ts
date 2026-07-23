import crypto from 'crypto';
import { request as undiciRequest } from 'undici';
import { env } from '../config/env';
import { ApiError } from '../lib/errors';
import { logger } from '../lib/logger';

// PayMongo integration: create payment links (GCash / Maya / cards / online
// banking) and verify inbound webhook signatures.
// Docs: https://developers.paymongo.com/

export interface CreateLinkResult {
  linkId: string;
  checkoutUrl: string;
  referenceNumber: string;
  amountPhp: number;
}

function authHeader(secretKey: string): string {
  // PayMongo uses HTTP Basic auth with the secret key as the username.
  const token = Buffer.from(`${secretKey}:`).toString('base64');
  return `Basic ${token}`;
}

// Creates a PayMongo payment link. amountPhp is in whole pesos; PayMongo expects
// centavos (minimum PHP 20.00).
export async function createPaymentLink(
  secretKey: string,
  params: { amountPhp: number; description: string; remarks?: string },
): Promise<CreateLinkResult> {
  if (params.amountPhp < 20) {
    throw ApiError.badRequest('PayMongo minimum amount is PHP 20.00');
  }
  const url = `${env.paymongoApiBase}/links`;
  const body = {
    data: {
      attributes: {
        amount: Math.round(params.amountPhp * 100),
        description: params.description,
        remarks: params.remarks,
      },
    },
  };

  const res = await undiciRequest(url, {
    method: 'POST',
    headers: {
      authorization: authHeader(secretKey),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    headersTimeout: 15_000,
    bodyTimeout: 15_000,
  });

  const text = await res.body.text();
  if (res.statusCode >= 400) {
    logger.warn('PayMongo create link failed', {
      status: res.statusCode,
      body: text,
    });
    throw new ApiError(
      502,
      'PAYMONGO_ERROR',
      `PayMongo link creation failed (${res.statusCode})`,
      safeJson(text),
    );
  }

  const parsed = JSON.parse(text) as {
    data: {
      id: string;
      attributes: {
        checkout_url: string;
        reference_number: string;
        amount: number;
      };
    };
  };

  return {
    linkId: parsed.data.id,
    checkoutUrl: parsed.data.attributes.checkout_url,
    referenceNumber: parsed.data.attributes.reference_number,
    amountPhp: Math.round(parsed.data.attributes.amount / 100),
  };
}

// Verifies a PayMongo webhook signature.
// The Paymongo-Signature header looks like: "t=<ts>,te=<testSig>,li=<liveSig>".
// The signed payload is `${t}.${rawBody}` hashed with HMAC-SHA256 using the
// webhook signing secret.
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  webhookSecret: string,
): boolean {
  if (!signatureHeader) return false;

  const parts = signatureHeader.split(',').reduce<Record<string, string>>((acc, part) => {
    const [key, value] = part.split('=');
    if (key && value) acc[key.trim()] = value.trim();
    return acc;
  }, {});

  const timestamp = parts.t;
  const provided = parts.li || parts.te;
  if (!timestamp || !provided) return false;

  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected);
  const providedBuf = Buffer.from(provided);
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export interface ParsedWebhookEvent {
  type: string;
  linkId?: string;
  paymentId?: string;
  referenceNumber?: string;
  status?: string;
  amountPhp?: number;
}

// Extracts the fields we care about from a PayMongo webhook event body.
export function parseWebhookEvent(rawBody: string): ParsedWebhookEvent {
  const parsed = JSON.parse(rawBody) as {
    data?: {
      attributes?: {
        type?: string;
        data?: {
          id?: string;
          type?: string;
          attributes?: {
            status?: string;
            amount?: number;
            reference_number?: string;
            payments?: Array<{ data?: { id?: string } }>;
          };
        };
      };
    };
  };

  const event = parsed.data?.attributes;
  const resource = event?.data;
  const attrs = resource?.attributes;

  // For link events the resource is the link (with nested payments); for
  // payment events the resource is the payment itself.
  const isLink = resource?.type === 'link';
  const paymentId = isLink
    ? attrs?.payments?.[0]?.data?.id
    : resource?.id;

  return {
    type: event?.type ?? 'unknown',
    linkId: isLink ? resource?.id : undefined,
    paymentId,
    referenceNumber: attrs?.reference_number,
    status: attrs?.status,
    amountPhp: attrs?.amount ? Math.round(attrs.amount / 100) : undefined,
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
