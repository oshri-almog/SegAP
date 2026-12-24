/* IPv4 helpers for the access policy (the web has its own in web/src/lib/ipv4.ts). */

export const TAILNET_CIDR = "100.64.0.0/10";

export function parseIpv4(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s.trim());
  if (!m) return null;
  const [a, b, c, d] = m.slice(1).map(Number) as [number, number, number, number];
  if ([a, b, c, d].some((x) => x > 255)) return null;
  return ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;
}

export function formatIpv4(n: number): string {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

function mask(prefix: number): number {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

export interface Cidr {
  net: number;
  prefix: number;
}

/** "a.b.c.d" (a /32) or "a.b.c.d/n", normalized to its network. */
export function parseCidr(s: string): Cidr | null {
  const [ip, p] = s.trim().split("/");
  const n = parseIpv4(ip ?? "");
  if (n === null) return null;
  const prefix = p === undefined ? 32 : /^\d{1,2}$/.test(p) ? Number(p) : NaN;
  if (!(prefix >= 0 && prefix <= 32)) return null;
  return { net: (n & mask(prefix)) >>> 0, prefix };
}

export function cidrString(c: Cidr): string {
  return `${formatIpv4(c.net)}/${c.prefix}`;
}

/** The normalized form of a CIDR or address ("10.1.2.3" → "10.1.2.3/32"), or null. */
export function normCidr(s: string): string | null {
  const c = parseCidr(s);
  return c ? cidrString(c) : null;
}

/** A network's subnet from its gateway and prefix. */
export function networkCidr(gateway: string, prefix: number): string | null {
  const n = parseIpv4(gateway);
  if (n === null || !(prefix >= 1 && prefix <= 32)) return null;
  return cidrString({ net: (n & mask(prefix)) >>> 0, prefix });
}

/** [outer] contains all of [inner]. */
export function cidrContains(outer: string, inner: string): boolean {
  const a = parseCidr(outer);
  const b = parseCidr(inner);
  if (!a || !b || b.prefix < a.prefix) return false;
  return ((b.net & mask(a.prefix)) >>> 0) === a.net;
}

export function cidrOverlaps(x: string, y: string): boolean {
  return cidrContains(x, y) || cidrContains(y, x);
}

export function isTailnetCidr(s: string): boolean {
  return cidrContains(TAILNET_CIDR, s);
}
