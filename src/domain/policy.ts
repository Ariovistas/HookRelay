// Destination policy (plan ADR-007, capability C006).
//
// Two layers, both checked at registration AND again before every send:
//  1. checkDestination(): the URL itself. Only administrator-approved exact host:port pairs, HTTPS
//     only, no credentials or fragments in the URL.
//  2. checkAddress(): every address the host resolves to at connection time. Loopback, private,
//     link-local (cloud metadata), CGNAT, multicast and reserved ranges are refused, so an approved
//     name that later resolves somewhere internal is still blocked.
//
// The isolated demo exception: host:port pairs listed in HOOKRELAY_DEMO_DESTINATIONS (or loopback
// hosts when HOOKRELAY_ALLOW_INSECURE_LOOPBACK=1) may use plain http and may resolve to loopback or
// private addresses. It is refused in production mode.

import { BlockList, isIP } from 'node:net';

export interface DestinationPolicy {
  /** Exact "host:port" entries, lower-case. */
  allowed: Set<string>;
  /** Isolated demo exception: allow http:// to 127.0.0.1 / ::1 / localhost. */
  allowInsecureLoopback: boolean;
  /** Isolated demo exception for named hosts (for example a receiver container): exact host:port. */
  demo: Set<string>;
}

export function parseAllowlist(s: string | undefined): Set<string> {
  return new Set(
    (s ?? '')
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean),
  );
}

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export type PolicyResult = { ok: true; hostPort: string; host: string; port: number; demo: boolean } | { ok: false; reason: string };

export function isDemoDestination(host: string, hostPort: string, policy: DestinationPolicy): boolean {
  return policy.demo.has(hostPort) || (policy.allowInsecureLoopback && LOOPBACK_NAMES.has(host));
}

export function checkDestination(rawUrl: string, policy: DestinationPolicy): PolicyResult {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'not a valid absolute URL' };
  }
  if (u.username || u.password) return { ok: false, reason: 'credentials in the URL are not allowed' };
  if (u.hash) return { ok: false, reason: 'URL fragments are not allowed' };
  const host = u.hostname.toLowerCase();
  const port = u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '');
  const hostPort = `${host}:${port}`;
  const demo = isDemoDestination(host, hostPort, policy);
  if (u.protocol === 'http:') {
    if (!demo) return { ok: false, reason: 'plain http is only allowed for the isolated demo receiver' };
  } else if (u.protocol !== 'https:') {
    return { ok: false, reason: `scheme ${u.protocol} is not allowed` };
  }
  if (!policy.allowed.has(hostPort)) return { ok: false, reason: `${hostPort} is not on the approved destination list` };
  return { ok: true, hostPort, host, port: Number(port), demo };
}

// ---------- address classes ----------

export type AddressClass =
  | 'public'
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'cgnat'
  | 'multicast'
  | 'unspecified'
  | 'reserved'
  | 'documentation'
  | 'unique-local'
  | 'invalid';

const ranges: [AddressClass, string, number, 'ipv4' | 'ipv6'][] = [
  ['unspecified', '0.0.0.0', 8, 'ipv4'],
  ['private', '10.0.0.0', 8, 'ipv4'],
  ['cgnat', '100.64.0.0', 10, 'ipv4'],
  ['loopback', '127.0.0.0', 8, 'ipv4'],
  ['link-local', '169.254.0.0', 16, 'ipv4'], // includes cloud metadata 169.254.169.254
  ['private', '172.16.0.0', 12, 'ipv4'],
  ['reserved', '192.0.0.0', 24, 'ipv4'],
  ['documentation', '192.0.2.0', 24, 'ipv4'],
  ['private', '192.168.0.0', 16, 'ipv4'],
  ['reserved', '198.18.0.0', 15, 'ipv4'], // benchmarking
  ['documentation', '198.51.100.0', 24, 'ipv4'],
  ['documentation', '203.0.113.0', 24, 'ipv4'],
  ['multicast', '224.0.0.0', 4, 'ipv4'],
  ['reserved', '240.0.0.0', 4, 'ipv4'], // includes 255.255.255.255
  ['unspecified', '::', 128, 'ipv6'],
  ['loopback', '::1', 128, 'ipv6'],
  ['reserved', '64:ff9b::', 96, 'ipv6'], // NAT64 can reach internal IPv4
  ['reserved', '100::', 64, 'ipv6'],
  ['documentation', '2001:db8::', 32, 'ipv6'],
  ['reserved', '2002::', 16, 'ipv6'], // 6to4 embeds IPv4
  ['unique-local', 'fc00::', 7, 'ipv6'],
  ['link-local', 'fe80::', 10, 'ipv6'],
  ['multicast', 'ff00::', 8, 'ipv6'],
];

const lists = new Map<AddressClass, BlockList>();
for (const [cls, net, prefix, type] of ranges) {
  if (!lists.has(cls)) lists.set(cls, new BlockList());
  lists.get(cls)!.addSubnet(net, prefix, type);
}

/** Classify one literal IP address. IPv4-mapped IPv6 (::ffff:a.b.c.d) is classified as the IPv4 inside it. */
export function classifyAddress(address: string): AddressClass {
  let a = address.trim().toLowerCase();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const v = isIP(a);
  if (v === 0) return 'invalid';
  if (v === 6) {
    // Normalise (0:0:0:0:0:ffff:7f00:1 -> ::ffff:7f00:1) and unwrap IPv4-mapped addresses.
    const norm = new URL(`http://[${a}]/`).hostname.slice(1, -1);
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(norm);
    if (dotted) return classifyAddress(dotted[1]!);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(norm);
    if (hex) {
      const hi = parseInt(hex[1]!, 16);
      const lo = parseInt(hex[2]!, 16);
      return classifyAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    a = norm;
  }
  const type = v === 4 ? 'ipv4' : 'ipv6';
  for (const [cls, list] of lists) if (list.check(a, type)) return cls;
  return 'public';
}

export type AddressDecision = { ok: true; cls: AddressClass } | { ok: false; cls: AddressClass; reason: string };

/**
 * May the worker connect to `address` for this destination? Public addresses always; anything
 * else only under the isolated demo exception (and even then never multicast/unspecified).
 */
export function checkAddress(address: string, demo: boolean): AddressDecision {
  const cls = classifyAddress(address);
  if (cls === 'public') return { ok: true, cls };
  if (demo && (cls === 'loopback' || cls === 'private' || cls === 'unique-local')) return { ok: true, cls };
  return { ok: false, cls, reason: `resolved to a ${cls} address, which is not an allowed delivery target` };
}
