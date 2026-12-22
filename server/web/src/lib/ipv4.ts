/*
 * IPv4 and MAC helpers, ported from the SegAP app (model/Ipv4.kt): addresses as unsigned 32-bit numbers.
 */

export function parseIpv4(text: string | null | undefined): number | null {
  if (typeof text !== "string") return null;
  const parts = text.trim().split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const p of parts) {
    if (p === "" || p.length > 3 || !/^\d+$/.test(p)) return null;
    if (p.length > 1 && p[0] === "0") return null;
    const n = Number(p);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

export function formatIpv4(value: number): string {
  const v = value >>> 0;
  return `${(v >>> 24) & 255}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`;
}

export function isValidIpv4(text: string | null | undefined): boolean {
  return parseIpv4(text) !== null;
}

export function maskOf(prefix: number): number {
  if (prefix <= 0) return 0;
  if (prefix >= 32) return 0xffffffff;
  return (0xffffffff << (32 - prefix)) >>> 0;
}

export function networkOf(ip: number, prefix: number): number {
  return (ip & maskOf(prefix)) >>> 0;
}

export function broadcastOf(ip: number, prefix: number): number {
  return (networkOf(ip, prefix) | (~maskOf(prefix) >>> 0)) >>> 0;
}

export function inSubnet(ip: number, net: number, prefix: number): boolean {
  return networkOf(ip, prefix) === networkOf(net, prefix);
}

/** RFC 1918 private ranges. */
export function isPrivate(ip: number): boolean {
  const a = (ip >>> 24) & 255;
  const b = (ip >>> 16) & 255;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const NOT_PUBLIC: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
];

/** Reachable through a Tailscale exit node (not private, tailnet, loopback, link-local, benchmark, multicast...). */
export function isPublic(ip: number): boolean {
  return NOT_PUBLIC.every(([net, p]) => !inSubnet(ip, parseIpv4(net) ?? 0, p));
}

/** "a.b.c.d/p" as [address, prefix]; the address need not be the network address. */
export function parseCidr(text: string | null | undefined): [number, number] | null {
  if (typeof text !== "string") return null;
  const parts = text.trim().split("/");
  if (parts.length !== 2) return null;
  const ip = parseIpv4(parts[0]);
  const ps = parts[1] ?? "";
  if (ip === null || ps === "" || ps.length > 2 || !/^\d+$/.test(ps)) return null;
  const p = Number(ps);
  return p >= 0 && p <= 32 ? [ip, p] : null;
}

export function overlaps(a: number, aPrefix: number, b: number, bPrefix: number): boolean {
  const p = Math.min(aPrefix, bPrefix);
  return networkOf(a, p) === networkOf(b, p);
}

/** "192.168.10.0/24" for a gateway and prefix, "" when the gateway isn't valid. */
export function networkCidr(gateway: string, prefix: number): string {
  const gw = parseIpv4(gateway);
  if (gw === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return "";
  return `${formatIpv4(networkOf(gw, prefix))}/${prefix}`;
}

export function netmaskText(prefix: number): string {
  return formatIpv4(maskOf(Math.min(32, Math.max(0, prefix))));
}

/* ---------------------------------------------------------------- MAC */

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

/** "AA-BB-CC-DD-EE-FF" → "aa:bb:cc:dd:ee:ff"; null if not a MAC address. */
export function normalizeMac(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const t = text.trim().toLowerCase().replace(/-/g, ":");
  return MAC_RE.test(t) ? t : null;
}

function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/** A random locally administered unicast MAC (the hotspot's BSSID in "Random" mode). */
export function randomLocalMac(): string {
  const b = randomBytes(6);
  b[0] = ((b[0] ?? 0) & 0xfc) | 0x02;
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join(":");
}

const PW_ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** A Wi-Fi password like the app generates (no look-alike characters). */
export function generatePassword(length = 12): string {
  const out: string[] = [];
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % PW_ALPHABET.length);
  while (out.length < length) {
    for (const x of randomBytes(length * 2)) {
      if (x < limit && out.length < length) out.push(PW_ALPHABET[x % PW_ALPHABET.length] ?? "a");
    }
  }
  return out.join("");
}

/** An RC32 serial (its factory STA MAC) as 12 uppercase hex digits; null if not one. */
export function normalizeSerial(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const s = text.trim().toUpperCase().replace(/[:-]/g, "");
  return /^[0-9A-F]{12}$/.test(s) ? s : null;
}
