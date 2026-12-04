/**
 * Refuse internal destinations for fetches of model-supplied URLs.
 *
 * A prompt injection in any page the model reads can name the next URL, so a
 * tool that fetches "whatever URL the model gives it" must not reach the LAN,
 * loopback or cloud metadata. Mirrors agentlens's ssrf_guard.py (_FORBIDDEN_V4/V6
 * plus the ranges its is_reserved / is_private fallback catches).
 *
 * Known gap: the name is resolved here and again by fetch() when it connects,
 * so a DNS-rebinding host with a near-zero TTL can answer differently the
 * second time. Closing that needs a pinned connection (undici dispatcher or
 * http.request with a `lookup`), which global fetch does not offer.
 */
import { lookup } from 'dns/promises';
import { BlockList, isIP } from 'net';

// Two lists: a BlockList also matches an IPv4 address against IPv6 rules
// (via ::ffff:a.b.c.d), so the ::/3 catch-all below would refuse all of IPv4.
const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED_V4.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 96],            // unspecified, loopback, IPv4-compatible
  ['64:ff9b::', 96],     // NAT64
  ['64:ff9b:1::', 48],   // local-use NAT64
  ['100::', 64],         // discard
  ['2001::', 32],        // Teredo
  ['2001:db8::', 32],    // documentation
  ['3fff::', 20],        // documentation (RFC 9637)
  ['2002::', 16],        // 6to4
  ['fc00::', 7],         // unique local
  ['fe80::', 10],        // link-local
  ['fec0::', 10],        // site-local
  ['ff00::', 8],         // multicast
  ['2001::', 23],        // IETF protocol assignments (Python's is_private)
  // Everything outside global unicast 2000::/3. agentlens gets this from
  // Python's is_reserved; it also covers SIIT ::ffff:0:0:0/96 and other
  // addresses that embed an IPv4 one.
  ['::', 3], ['4000::', 2], ['8000::', 1],
] as const) BLOCKED_V6.addSubnet(net, bits, 'ipv6');

export const MAX_REDIRECTS = 5;

/** True for any address a model-supplied URL must not reach. Unparseable: true. */
export function isForbiddenAddress(ip: string): boolean {
  let addr = ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const v = isIP(addr);
  if (v === 0) return true;
  if (v === 6) {
    // ::ffff:10.0.0.1 and ::ffff:a00:1 both reach 10.0.0.1: judge the v4 address.
    const canon = new URL(`http://[${addr}]/`).hostname.slice(1, -1);
    const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canon);
    if (m) {
      const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16);
      addr = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
      return BLOCKED_V4.check(addr, 'ipv4');
    }
    return BLOCKED_V6.check(canon, 'ipv6');
  }
  return BLOCKED_V4.check(addr, 'ipv4');
}

/** Throw `Blocked: <reason>` unless `url` is http(s) to a public address. */
export async function assertPublicUrl(url: string): Promise<URL> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`Blocked: unparseable URL ${url}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Blocked: refusing URL scheme ${u.protocol}`);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('Blocked: URL has no host');
  if (isIP(host)) {
    if (isForbiddenAddress(host)) throw new Error(`Blocked: refusing to fetch internal address ${host}`);
    return u;
  }
  let addrs: Array<{ address: string }>;
  try { addrs = await lookup(host, { all: true }); } catch { throw new Error(`Blocked: could not resolve ${host}`); }
  if (addrs.length === 0) throw new Error(`Blocked: could not resolve ${host}`);
  const bad = addrs.find((a) => isForbiddenAddress(a.address));
  if (bad) throw new Error(`Blocked: ${host} resolves to internal address ${bad.address}`);
  return u;
}

/** GET-style fetch that checks the URL and every redirect hop (max 5). */
export async function guardedFetch(url: string, init: RequestInit = {}, maxRedirects = MAX_REDIRECTS): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop++) {
    await assertPublicUrl(current);
    const res = await fetch(current, { ...init, redirect: 'manual' });
    const loc = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !loc) return res;
    try { await res.body?.cancel(); } catch { /* nothing to drain */ }
    if (hop >= maxRedirects) throw new Error(`too many redirects (more than ${maxRedirects}) from ${url}`);
    current = new URL(loc, current).href;
  }
}
