// HookRelay v1 signing contract (plan S04 page 11):
//   signed content = UTF-8(delivery_id) "." UTF-8(timestamp) "." exact body bytes
//   HookRelay-Signature: v1=<base64 HMAC-SHA256(secret, signed content)>
// This is a project contract, not a claim of Standard Webhooks compatibility.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const HEADER = {
  deliveryId: 'hookrelay-delivery-id',
  eventId: 'hookrelay-event-id',
  timestamp: 'hookrelay-timestamp',
  keyId: 'hookrelay-key-id',
  signature: 'hookrelay-signature',
} as const;

export const DEFAULT_SKEW_SECONDS = 300;

export function newSigningSecret(): string {
  return 'whsec_' + randomBytes(32).toString('base64');
}

function secretBytes(secret: string): Buffer {
  if (!secret.startsWith('whsec_')) throw new Error('signing secret must start with whsec_');
  const raw = Buffer.from(secret.slice('whsec_'.length), 'base64');
  if (raw.length < 16) throw new Error('signing secret too short');
  return raw;
}

export function sign(secret: string, deliveryId: string, timestamp: number, body: Uint8Array): string {
  const mac = createHmac('sha256', secretBytes(secret));
  mac.update(`${deliveryId}.${timestamp}.`, 'utf8');
  mac.update(body);
  return 'v1=' + mac.digest('base64');
}

export interface SignedHeaders {
  deliveryId: string;
  eventId: string;
  timestamp: number;
  keyId: string;
  signature: string;
}

export function buildHeaders(h: SignedHeaders): Record<string, string> {
  return {
    'content-type': 'application/json',
    [HEADER.deliveryId]: h.deliveryId,
    [HEADER.eventId]: h.eventId,
    [HEADER.timestamp]: String(h.timestamp),
    [HEADER.keyId]: h.keyId,
    [HEADER.signature]: h.signature,
    'user-agent': 'HookRelay/1.0',
  };
}

export type VerifyResult =
  | { ok: true; deliveryId: string; eventId: string; keyId: string; timestamp: number }
  | { ok: false; reason: string };

/**
 * Receiver-side verification. Verifies over the raw bytes *before* any JSON parsing,
 * checks the timestamp window and uses a constant-time comparison of equal-length digests.
 * `keys` is the receiver's own configured key set (key id -> secret), never taken from the request.
 */
export function verify(args: {
  headers: Record<string, string | string[] | undefined>;
  body: Uint8Array;
  keys: Record<string, string>;
  nowSeconds: number;
  skewSeconds?: number;
}): VerifyResult {
  const get = (k: string) => {
    const v = args.headers[k];
    return Array.isArray(v) ? v[0] : v;
  };
  const deliveryId = get(HEADER.deliveryId);
  const eventId = get(HEADER.eventId);
  const ts = get(HEADER.timestamp);
  const keyId = get(HEADER.keyId);
  const sig = get(HEADER.signature);
  if (!deliveryId || !eventId || !ts || !keyId || !sig) return { ok: false, reason: 'missing signature headers' };
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'malformed timestamp' };
  const timestamp = Number(ts);
  const skew = args.skewSeconds ?? DEFAULT_SKEW_SECONDS;
  if (Math.abs(args.nowSeconds - timestamp) > skew) return { ok: false, reason: 'timestamp outside the allowed window' };
  const secret = Object.prototype.hasOwnProperty.call(args.keys, keyId) ? args.keys[keyId] : undefined;
  if (!secret) return { ok: false, reason: 'unknown key id' };
  if (!sig.startsWith('v1=')) return { ok: false, reason: 'unsupported signature version' };
  const expected = Buffer.from(sign(secret, deliveryId, timestamp, args.body).slice(3), 'base64');
  let given: Buffer;
  try {
    given = Buffer.from(sig.slice(3), 'base64');
  } catch {
    return { ok: false, reason: 'malformed signature' };
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'signature mismatch' };
  }
  return { ok: true, deliveryId, eventId, keyId, timestamp };
}
