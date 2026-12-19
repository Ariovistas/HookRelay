// Outbound transport with destination enforcement at connection time (capability C006).
//
//  - Resolves the host once per attempt and validates EVERY candidate address; if any candidate is
//    prohibited the attempt is refused (a name that mixes public and internal answers is not trusted).
//  - Connects only to the verified address: the `lookup` hook is pinned to it, so the HTTP client
//    cannot re-resolve to something else between validation and connect (DNS rebinding).
//  - TLS still verifies the certificate against the original host name (SNI + hostname check).
//  - No connection reuse (agent: false), no proxy, no redirects, bounded response read, total and
//    connect timeouts.

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import tls from 'node:tls';
import { checkAddress } from '../domain/policy.ts';
import type { Observed } from '../domain/retry.ts';

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}
export type Resolver = (host: string) => Promise<ResolvedAddress[]>;

export const systemResolver: Resolver = async (host) =>
  (await dns.lookup(host, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family as 4 | 6 }));

export interface TransportRequest {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
  timeoutMs: number;
  connectTimeoutMs?: number;
  maxBytes: number;
  /** Destination is an approved isolated demo target (may resolve to loopback/private). */
  demo: boolean;
}

export type TransportResult = Observed & { retryAfter?: string | null; address?: string };
export type Transport = (req: TransportRequest) => Promise<TransportResult>;

export interface TransportOptions {
  resolver?: Resolver;
  /** Extra trusted CA certificates (PEM), e.g. a private CA for internal receivers. */
  ca?: string | Buffer;
  /** Instrumentation for tests: called with every address a socket is opened to. */
  onConnect?: (address: string) => void;
}

const TLS_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'CERT_NOT_YET_VALID',
]);

export function createTransport(opts: TransportOptions = {}): Transport {
  const resolver = opts.resolver ?? systemResolver;
  return async (req) => {
    let u: URL;
    try {
      u = new URL(req.url);
    } catch {
      return { error: 'policy', detail: 'invalid URL' };
    }
    const host = u.hostname.startsWith('[') ? u.hostname.slice(1, -1) : u.hostname;

    // 1. resolve and validate every candidate address
    let candidates: ResolvedAddress[];
    if (isIP(host)) candidates = [{ address: host, family: isIP(host) as 4 | 6 }];
    else {
      try {
        candidates = await withTimeout(resolver(host), req.connectTimeoutMs ?? 5_000, 'dns timeout');
      } catch (e) {
        return { error: 'network', detail: `dns: ${(e as Error).message}` };
      }
    }
    if (candidates.length === 0) return { error: 'network', detail: 'dns: no addresses' };
    for (const c of candidates) {
      const d = checkAddress(c.address, req.demo);
      if (!d.ok) return { error: 'policy', detail: d.reason };
    }
    const pinned = candidates[0]!;

    // 2. connect only to the pinned address
    const lookup: LookupFunction = (_hostname, options, cb) => {
      if ((options as { all?: boolean }).all) (cb as unknown as (e: null, a: ResolvedAddress[]) => void)(null, [pinned]);
      else cb(null, pinned.address, pinned.family);
    };
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;

    return new Promise<TransportResult>((resolve) => {
      let settled = false;
      const done = (r: TransportResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(total);
        resolve({ ...r, address: pinned.address });
      };
      const request = mod.request(
        {
          protocol: u.protocol,
          host,
          port: u.port || (isHttps ? 443 : 80),
          path: u.pathname + u.search,
          method: 'POST',
          headers: { ...req.headers, 'content-length': String(req.body.byteLength), host: u.host },
          agent: false,
          lookup,
          ...(isHttps ? { servername: isIP(host) ? undefined : host, ca: opts.ca ? [...tls.rootCertificates, opts.ca] : undefined } : {}),
        },
        (res) => {
          // read at most maxBytes of the body, then discard it; it is never stored or echoed
          let seen = 0;
          res.on('data', (chunk: Buffer) => {
            seen += chunk.length;
            if (seen >= req.maxBytes) res.destroy();
          });
          const finish = () => done({ status: res.statusCode, retryAfter: (res.headers['retry-after'] as string | undefined) ?? null });
          res.on('end', finish);
          res.on('close', finish);
          res.on('error', finish);
        },
      );
      const total = setTimeout(() => {
        request.destroy(Object.assign(new Error('timeout'), { code: 'HR_TIMEOUT' }));
      }, req.timeoutMs);
      request.on('socket', (sock) => {
        const ct = setTimeout(() => request.destroy(Object.assign(new Error('connect timeout'), { code: 'HR_TIMEOUT' })), req.connectTimeoutMs ?? 5_000);
        sock.once(isHttps ? 'secureConnect' : 'connect', () => clearTimeout(ct));
        sock.once('close', () => clearTimeout(ct));
        sock.once('connect', () => opts.onConnect?.(sock.remoteAddress ?? pinned.address));
      });
      request.on('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'HR_TIMEOUT') return done({ error: 'timeout' });
        if (e.code && TLS_CODES.has(e.code)) return done({ error: 'tls', detail: e.code });
        if (/certificate|ssl|tls/i.test(e.message)) return done({ error: 'tls', detail: e.code ?? 'tls error' });
        done({ error: 'network', detail: e.code ?? 'network error' });
      });
      request.end(Buffer.from(req.body.buffer, req.body.byteOffset, req.body.byteLength));
    });
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(msg)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
