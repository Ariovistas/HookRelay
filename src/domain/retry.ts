// Pure delivery policy: outcome classification, backoff with full jitter, Retry-After parsing.
// No database or network imports here.

import type { Random } from './clock.ts';

export type OutcomeClass = 'SUCCESS' | 'TRANSIENT' | 'PERMANENT';

export interface Observed {
  /** HTTP status if a response arrived. */
  status?: number;
  /**
   * Set when no response arrived. `timeout` and `network` may hide a request the receiver already
   * processed (uncertain). `policy` (destination refused before connecting) and `tls` (certificate
   * validation failed before any byte of the request was sent) are certain and terminal.
   */
  error?: 'timeout' | 'network' | 'policy' | 'tls';
  detail?: string;
}

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** Plan S04 page 11: 2xx success; 408/429/500/502/503/504/timeouts/network retry; everything else terminal. */
export function classify(o: Observed): { cls: OutcomeClass; uncertain: boolean; reason: string } {
  if (o.error === 'timeout') return { cls: 'TRANSIENT', uncertain: true, reason: 'timeout: no response within the deadline' };
  if (o.error === 'network') return { cls: 'TRANSIENT', uncertain: true, reason: `network error before a response${o.detail ? ` (${o.detail})` : ''}` };
  if (o.error === 'policy') return { cls: 'PERMANENT', uncertain: false, reason: `destination policy: ${o.detail ?? 'refused'}` };
  if (o.error === 'tls') return { cls: 'PERMANENT', uncertain: false, reason: `TLS validation failed${o.detail ? ` (${o.detail})` : ''}` };
  const s = o.status;
  if (s === undefined) return { cls: 'TRANSIENT', uncertain: true, reason: 'no response' };
  if (s >= 200 && s <= 299) return { cls: 'SUCCESS', uncertain: false, reason: `HTTP ${s}` };
  if (TRANSIENT_STATUSES.has(s)) return { cls: 'TRANSIENT', uncertain: false, reason: `HTTP ${s} (retryable)` };
  if (s >= 300 && s <= 399) return { cls: 'PERMANENT', uncertain: false, reason: `HTTP ${s}: redirects are not followed` };
  return { cls: 'PERMANENT', uncertain: false, reason: `HTTP ${s} (not retryable)` };
}

/**
 * Parse Retry-After as delay-seconds or an HTTP-date. Returns milliseconds from `now`,
 * or undefined when the header is absent or malformed.
 */
export function parseRetryAfter(value: string | null | undefined, now: Date): number | undefined {
  if (value == null) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  if (Number.isNaN(t) || !/[a-z]/i.test(v)) return undefined;
  return Math.max(0, t - now.getTime());
}

export interface RetryPolicy {
  maxAttempts: number; // automatic attempts per generation
  baseDelayMs: number;
  maxDelayMs: number;
  maxHintMs: number; // largest Retry-After we are willing to honour
  windowMs: number; // elapsed budget per generation
}

export const RETRY_POLICY_VERSION = 'v1';

export const DEFAULT_POLICY: RetryPolicy = {
  maxAttempts: 8,
  baseDelayMs: 2_000,
  maxDelayMs: 15 * 60_000,
  maxHintMs: 60 * 60_000,
  windowMs: 24 * 60 * 60_000,
};

/** delay = max(random(0, min(cap, base * 2^(n-1))), hint) — "full jitter", n = attempts made so far. */
export function backoffMs(attemptsMade: number, policy: RetryPolicy, random: Random): number {
  const exp = policy.baseDelayMs * 2 ** Math.max(0, attemptsMade - 1);
  const ceiling = Math.min(policy.maxDelayMs, exp);
  return Math.floor(random() * ceiling);
}

export type RetryDecision =
  | { kind: 'retry'; dueAt: Date; delayMs: number }
  | { kind: 'terminal'; reason: string };

/** Decide what happens after a TRANSIENT (or unknown) outcome. */
export function decideRetry(args: {
  attemptsMade: number;
  now: Date;
  deadline: Date;
  hintMs?: number;
  policy: RetryPolicy;
  random: Random;
}): RetryDecision {
  const { attemptsMade, now, deadline, hintMs, policy, random } = args;
  if (attemptsMade >= policy.maxAttempts) {
    return { kind: 'terminal', reason: `retry budget exhausted after ${attemptsMade} attempts` };
  }
  if (hintMs !== undefined && hintMs > policy.maxHintMs) {
    return { kind: 'terminal', reason: `Retry-After of ${Math.round(hintMs / 1000)}s exceeds the hint cap` };
  }
  const delayMs = Math.max(backoffMs(attemptsMade, policy, random), hintMs ?? 0);
  const dueAt = new Date(now.getTime() + delayMs);
  if (dueAt.getTime() > deadline.getTime()) {
    return {
      kind: 'terminal',
      reason: hintMs !== undefined ? 'Retry-After falls beyond the delivery deadline' : 'next attempt would fall beyond the delivery deadline',
    };
  }
  return { kind: 'retry', dueAt, delayMs };
}
