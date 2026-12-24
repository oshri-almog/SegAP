/*
 * The address plan (ADDRESS-PLAN.md) on the page's side, the same rules as the server's api/src/addressing/plan.ts:
 * a device's block (`addressing` in its configuration), the free /24 a new network takes, renumbering a
 * configuration into its block, and what is wrong with the fleet's networks. The configuration editor uses
 * nextFreeSubnet; the demo uses the rest.
 */
import { formatIpv4, networkCidr, networkOf, parseCidr, parseIpv4 } from "./ipv4";

export const BLOCK_PREFIX = 21;
export const NET_PREFIX = 24;

type Json = Record<string, unknown>;

/* ---------------------------------------------------------------- CIDRs */

interface Cidr {
  net: number;
  prefix: number;
}

function cidrOf(text: string): Cidr | null {
  const c = parseCidr(text.includes("/") ? text : `${text}/32`);
  return c ? { net: networkOf(c[0], c[1]), prefix: c[1] } : null;
}

export function cidrString(c: Cidr): string {
  return `${formatIpv4(c.net)}/${c.prefix}`;
}

export function cidrOverlaps(a: string, b: string): boolean {
  const x = cidrOf(a);
  const y = cidrOf(b);
  if (!x || !y) return false;
  const p = Math.min(x.prefix, y.prefix);
  return networkOf(x.net, p) === networkOf(y.net, p);
}

export function cidrContains(outer: string, inner: string): boolean {
  const o = cidrOf(outer);
  const i = cidrOf(inner);
  return !!o && !!i && i.prefix >= o.prefix && networkOf(i.net, o.prefix) === o.net;
}

/* ---------------------------------------------------------------- a device's block */

/** The block of a configuration the server numbers (`addressing: { managed, block }`), else null. */
export function addressingBlock(config: Json): string | null {
  const a = config["addressing"];
  if (!a || typeof a !== "object") return null;
  const k = a as Json;
  return k["managed"] === true && typeof k["block"] === "string" && cidrOf(k["block"]) ? (k["block"] as string) : null;
}

/** The [netPrefix] subnets of [block], in order. */
export function blockSlots(block: string, netPrefix = NET_PREFIX): string[] {
  const b = cidrOf(block);
  if (!b || netPrefix < b.prefix || netPrefix > 30) return [];
  const size = 2 ** (32 - netPrefix);
  return Array.from({ length: 2 ** (netPrefix - b.prefix) }, (_, i) => cidrString({ net: (b.net + i * size) >>> 0, prefix: netPrefix }));
}

/** The lowest [blockPrefix] block of [pool] that overlaps none of [taken]; null when the pool is full. */
export function allocateBlock(pool: string, blockPrefix: number, taken: readonly string[]): string | null {
  const p = cidrOf(pool);
  if (!p || blockPrefix < p.prefix || blockPrefix > 28) return null;
  const size = 2 ** (32 - blockPrefix);
  for (let i = 0; i < 2 ** (blockPrefix - p.prefix); i++) {
    const c = cidrString({ net: (p.net + i * size) >>> 0, prefix: blockPrefix });
    if (!taken.some((t) => cidrOverlaps(t, c))) return c;
  }
  return null;
}

const s = (v: unknown) => (typeof v === "string" ? v : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => !!x && typeof x === "object") : []);
const prefixOf = (g: Json) => (typeof g["prefix"] === "number" ? (g["prefix"] as number) : 24);

/** A network's subnet as its gateway and prefix say. */
export function groupCidr(g: Json): string | null {
  return networkCidr(s(g["gateway"]), prefixOf(g)) || null;
}

/** Subnets a new network must not take: the USB links' own subnets and the networks behind their boards. */
function reservedOf(c: Json): string[] {
  const out: string[] = [];
  for (const l of list(c["usbLinks"])) {
    const own = networkCidr(s(l["gateway"]), typeof l["prefix"] === "number" ? (l["prefix"] as number) : 24);
    if (own) out.push(own);
    for (const r of Array.isArray(l["remoteSubnets"]) ? (l["remoteSubnets"] as unknown[]) : []) {
      const c2 = typeof r === "string" ? parseCidr(r) : null;
      if (c2) out.push(cidrString({ net: networkOf(c2[0], c2[1]), prefix: c2[1] }));
    }
  }
  return out;
}

/** The lowest free subnet of [block] for a new network of [config]: no network, USB link or board's subnet in it. */
export function nextFreeSubnet(config: Json, block: string, netPrefix = NET_PREFIX): string | null {
  const used = [...list(config["groups"]).map(groupCidr).filter((c): c is string => c !== null), ...reservedOf(config)];
  return blockSlots(block, netPrefix).find((x) => !used.some((u) => cidrOverlaps(u, x))) ?? null;
}

/** Host [n] of [cidr] ("10.192.8.0/24", 1 → "10.192.8.1"). */
export function hostOf(cidr: string, n: number): string {
  return formatIpv4((cidrOf(cidr)!.net + n) >>> 0);
}

/* ---------------------------------------------------------------- renumbering */

export interface Move {
  groupId: string;
  name: string;
  from: string | null;
  to: string;
}

/**
 * [config] with every network inside [block] (the server's renumber): networks already in it, each in its own /24,
 * keep their subnet; the others take the free ones in order. The gateway becomes .1; the DHCP range, fixed IPs
 * and a DNS server on the old gateway keep their host numbers when they fit. Sets `addressing`.
 */
export function renumber(config: Json, block: string, netPrefix = NET_PREFIX): { config: Json; moves: Move[]; full: string[] } {
  const out = JSON.parse(JSON.stringify(config)) as Json;
  const groups = list(out["groups"]);
  const slots = blockSlots(block, netPrefix);
  const used = new Set<string>();
  const stay = new Set<Json>();
  for (const g of groups) {
    const c = groupCidr(g);
    if (c && prefixOf(g) === netPrefix && cidrContains(block, c) && !used.has(c)) {
      used.add(c);
      stay.add(g);
    }
  }
  const reserved = reservedOf(out);
  const free = (x: string) => !used.has(x) && !reserved.some((r) => cidrOverlaps(r, x));
  const leases = list(out["staticLeases"]);
  const moves: Move[] = [];
  const full: string[] = [];
  for (const g of groups) {
    if (stay.has(g)) continue;
    const to = slots.find(free);
    if (!to) {
      full.push(s(g["id"]));
      continue;
    }
    used.add(to);
    const from = groupCidr(g);
    const oldNet = from ? cidrOf(from) : null;
    const top = 2 ** (32 - netPrefix) - 2;
    const host = (ip: unknown): number | null => {
      const n = parseIpv4(s(ip));
      if (n === null || !oldNet || !from || !cidrContains(from, s(ip))) return null;
      return n - oldNet.net;
    };
    const fits = (h: number | null): h is number => h !== null && h >= 2 && h <= top;
    const oldGateway = s(g["gateway"]);
    g["gateway"] = hostOf(to, 1);
    g["prefix"] = netPrefix;
    let a = host(g["dhcpStart"]);
    let b = host(g["dhcpEnd"]);
    a = fits(a) ? a : 100;
    b = fits(b) ? b : 200;
    if (b < a) [a, b] = [100, 200];
    g["dhcpStart"] = hostOf(to, a);
    g["dhcpEnd"] = hostOf(to, b);
    for (const k of ["dns1", "dns2"]) if (s(g[k]) !== "" && s(g[k]) === oldGateway) g[k] = hostOf(to, 1);
    const taken = new Set<number>([1]);
    const mine = leases.filter((l) => s(l["groupId"]) === s(g["id"]));
    const done = new Set<Json>();
    for (const l of mine) {
      const h = host(l["ip"]);
      if (fits(h) && !taken.has(h)) {
        taken.add(h);
        l["ip"] = hostOf(to, h);
        done.add(l);
      }
    }
    for (const l of mine) {
      if (done.has(l)) continue;
      let h = 2;
      while (taken.has(h) || (h >= a && h <= b)) h += 1;
      if (h > top) continue;
      taken.add(h);
      l["ip"] = hostOf(to, h);
    }
    moves.push({ groupId: s(g["id"]), name: s(g["name"]), from, to });
  }
  out["addressing"] = { managed: true, block, prefix: netPrefix };
  return { config: out, moves, full };
}

/* ---------------------------------------------------------------- the fleet */

export interface FleetNetworks {
  deviceId: string;
  name: string;
  block: string | null;
  networks: { id: string; name: string; cidr: string | null; enabled: boolean }[];
}

/** What is wrong with each network: outside its device's block, overlapping another SegAP network (the server's words). */
export function fleetIssues(devices: readonly FleetNetworks[]): { deviceId: string; groupId: string; message: string }[] {
  const out: { deviceId: string; groupId: string; message: string }[] = [];
  const all = devices.flatMap((d) => d.networks.map((n) => ({ d, n })));
  for (const { d, n } of all) {
    if (!n.cidr) {
      out.push({ deviceId: d.deviceId, groupId: n.id, message: `${n.name} on ${d.name} has no valid subnet` });
      continue;
    }
    if (d.block && !cidrContains(d.block, n.cidr)) {
      out.push({ deviceId: d.deviceId, groupId: n.id, message: `${n.name} on ${d.name} (${n.cidr}) is outside the device's block ${d.block}` });
    }
    for (const o of all) {
      if (o.n === n || !o.n.cidr || !cidrOverlaps(o.n.cidr, n.cidr)) continue;
      const where = o.d === d ? `${o.n.name} on the same device` : `${o.n.name} on ${o.d.name}`;
      out.push({ deviceId: d.deviceId, groupId: n.id, message: `${n.name} on ${d.name} (${n.cidr}) overlaps ${where} (${o.n.cidr})` });
    }
  }
  return out;
}

/** "Home 192.168.44.0/24 → 10.192.0.0/24" */
export function moveText(m: Move): string {
  return `${m.name} ${m.from ?? "?"} → ${m.to}`;
}
