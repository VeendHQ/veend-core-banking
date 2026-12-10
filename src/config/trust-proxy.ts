/**
 * Which proxies may set the client address (`req.ip`), from TRUST_PROXY (G0 security review, 2026-12-09).
 *
 * `req.ip` decides the Basic and OAuth2 client IP allow-lists (src/platform/iam/clients.ts) and the
 * per-IP rate limit. Express's `trust proxy = true` believes every `X-Forwarded-For` entry, so a caller
 * could name any address, an allow-listed one included. Trust is therefore always bounded:
 *
 *   no | false | (empty)        no proxy: req.ip is the socket address (default)
 *   yes | true                  one proxy hop (a single load balancer in front)
 *   <n>                         n proxy hops (e.g. 2 for CDN + load balancer)
 *   <addr>[,<addr>...]          only these proxies: IPs, CIDRs, or loopback / linklocal / uniquelocal
 */

import { isIP } from 'node:net';

export type TrustProxySetting = false | number | string[];

const NAMED = new Set(['loopback', 'linklocal', 'uniquelocal']);

function isProxyAddress(entry: string): boolean {
  if (NAMED.has(entry)) return true;
  const [address, prefix, extra] = entry.split('/');
  const family = isIP(address);
  if (!family || extra !== undefined) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

export function parseTrustProxy(raw: string | undefined): TrustProxySetting {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'no' || value === 'false') return false;
  if (value === 'yes' || value === 'true') return 1;
  if (/^\d+$/.test(value)) return Number(value) === 0 ? false : Number(value);
  const entries = value.split(',').map((e) => e.trim()).filter(Boolean);
  const bad = entries.filter((e) => !isProxyAddress(e));
  if (bad.length || entries.length === 0) {
    throw new RangeError(`TRUST_PROXY: expected no, yes, a hop count, or proxy addresses/CIDRs; got ${bad.join(', ') || raw}`);
  }
  return entries;
}
