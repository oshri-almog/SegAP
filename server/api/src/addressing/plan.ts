/*
 * The address plan (ADDRESS-PLAN.md), pure: a device's block from the pool, a configuration renumbered into its
 * block, and what is wrong with the fleet's networks (outside their block, overlapping another SegAP network).
 */
import { cidrContains, cidrOverlaps, cidrString, formatIpv4, networkCidr, parseCidr, parseIpv4 } from "../policy/ipv4.js";

export const DEFAULT_POOL = "10.192.0.0/12";
export const BLOCK_PREFIX = 21;
export const NET_PREFIX = 24;

type Json = Record<string, unknown>;

/** The lowest [blockPrefix] block of [pool] that overlaps none of [taken]; null when the pool is full. */
export function allocateBlock(pool: string, blockPrefix: number, taken: readonly string[]): string | null {
  const p = parseCidr(pool);
  if (!p || blockPrefix < p.prefix || blockPrefix > 28) return null;
  const size = 2 ** (32 - blockPrefix);
  const count = 2 ** (blockPrefix - p.prefix);
  for (let i = 0; i < count; i++) {
    const c = cidrString({ net: (p.net + i * size) >>> 0, prefix: blockPrefix });
    if (!taken.some((t) => cidrOverlaps(t, c))) return c;
  }
  return null;
}

/** The [netPrefix] subnets of [block], in order. */
export function blockSlots(block: string, netPrefix = NET_PREFIX): string[] {
  const b = parseCidr(block);
  if (!b || netPrefix < b.prefix) return [];
  const size = 2 ** (32 - netPrefix);
  return Array.from({ length: 2 ** (netPrefix - b.prefix) }, (_, i) => cidrString({ net: (b.net + i * size) >>> 0, prefix: netPrefix }));
}

export interface Move {
  groupId: string;
  name: string;
  from: string | null;
  to: string;
}

export interface Renumbered {
  config: Json;
  moves: Move[];
  /** Networks left outside the block because it had no free subnet. */
  full: string[];
}

/** Subnets a new network must not take: the USB links' own subnets and the networks behind their boards. */
function reservedOf(c: Json): string[] {
  const links = Array.isArray(c["usbLinks"]) ? (c["usbLinks"] as unknown[]).filter((l): l is Json => !!l && typeof l === "object") : [];
  const out: string[] = [];
  for (const l of links) {
    const own = networkCidr(s(l["gateway"]), typeof l["prefix"] === "number" ? (l["prefix"] as number) : 24);
    if (own) out.push(own);
    for (const r of Array.isArray(l["remoteSubnets"]) ? (l["remoteSubnets"] as unknown[]) : []) {
      const c2 = typeof r === "string" ? parseCidr(r) : null;
      if (c2) out.push(cidrString(c2));
    }
  }
  return out;
}

const groupsOf = (c: Json): Json[] => (Array.isArray(c["groups"]) ? (c["groups"] as unknown[]).filter((g): g is Json => !!g && typeof g === "object") : []);
const s = (v: unknown) => (typeof v === "string" ? v : "");
const prefixOf = (g: Json) => (typeof g["prefix"] === "number" ? (g["prefix"] as number) : 24);

/** A network's subnet as its gateway and prefix say. */
export function groupCidr(g: Json): string | null {
  return networkCidr(s(g["gateway"]), prefixOf(g));
}

/**
 * [config] with every network inside [block]: networks already in it (each in its own /24) keep their subnet, the
 * others take the free ones in order. The gateway becomes .1; the DHCP range, fixed IPs and a DNS server on the old
 * gateway keep their host numbers when they fit (else the defaults). Sets `addressing`. [segments]: as in nextFreeSubnet.
 */
export function renumber(config: Json, block: string, netPrefix = NET_PREFIX, segments: readonly string[] = []): Renumbered {
  const out: Json = JSON.parse(JSON.stringify(config)) as Json;
  const groups = groupsOf(out);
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
  const leases = Array.isArray(out["staticLeases"]) ? (out["staticLeases"] as unknown[]).filter((l): l is Json => !!l && typeof l === "object") : [];
  const moves: Move[] = [];
  const full: string[] = [];
  for (const g of groups) {
    if (stay.has(g)) continue;
    const to = slots.find((x) => free(x) && !segments.some((r) => cidrOverlaps(r, x))) ?? slots.find(free);
    if (!to) {
      full.push(s(g["id"]));
      continue;
    }
    used.add(to);
    const from = groupCidr(g);
    const oldNet = from ? parseCidr(from) : null;
    const base = parseCidr(to)!.net;
    const top = 2 ** (32 - netPrefix) - 2;
    const hostOf = (ip: unknown): number | null => {
      const n = parseIpv4(s(ip));
      if (n === null || !oldNet || !from || !cidrContains(from, `${s(ip)}/32`)) return null;
      return n - oldNet.net;
    };
    const fits = (h: number | null): h is number => h !== null && h >= 2 && h <= top;
    const at = (h: number) => formatIpv4((base + h) >>> 0);
    const oldGateway = s(g["gateway"]);
    g["gateway"] = at(1);
    g["prefix"] = netPrefix;
    const start = hostOf(g["dhcpStart"]);
    const end = hostOf(g["dhcpEnd"]);
    let a = fits(start) ? start : 100;
    let b = fits(end) ? end : 200;
    if (b < a) [a, b] = [100, 200];
    g["dhcpStart"] = at(a);
    g["dhcpEnd"] = at(b);
    for (const k of ["dns1", "dns2"]) if (s(g[k]) !== "" && s(g[k]) === oldGateway) g[k] = at(1);
    // fixed IPs: the same host number, else the first free one below the DHCP range
    const taken = new Set<number>([1]);
    const mine = leases.filter((l) => s(l["groupId"]) === s(g["id"]));
    for (const l of mine) {
      const h = hostOf(l["ip"]);
      if (fits(h) && !taken.has(h)) {
        taken.add(h);
        l["ip"] = at(h);
        l["_done"] = true;
      }
    }
    for (const l of mine) {
      if (l["_done"]) {
        delete l["_done"];
        continue;
      }
      let h = 2;
      while (taken.has(h) || (h >= a && h <= b)) h += 1;
      if (h > top) continue;
      taken.add(h);
      l["ip"] = at(h);
    }
    moves.push({ groupId: s(g["id"]), name: s(g["name"]), from, to });
  }
  out["addressing"] = { managed: true, block, prefix: netPrefix };
  return { config: out, moves, full };
}

/**
 * The lowest free subnet of [block] for a new network of [config] (null: the block is full). [segments]: the subnets an
 * ESP32 device gave its networks on further radios (its telemetry): used only when nothing else is left (they move then).
 */
export function nextFreeSubnet(config: Json, block: string, netPrefix = NET_PREFIX, segments: readonly string[] = []): string | null {
  const used = [...groupsOf(config).map(groupCidr).filter((c): c is string => c !== null), ...reservedOf(config)];
  const free = blockSlots(block, netPrefix).filter((x) => !used.some((u) => cidrOverlaps(u, x)));
  return free.find((x) => !segments.some((u) => cidrOverlaps(u, x))) ?? free[0] ?? null;
}

export interface FleetNetworks {
  deviceId: string;
  name: string;
  block: string | null;
  networks: { id: string; name: string; cidr: string | null; enabled: boolean; segments?: { on: string; cidr: string }[] }[];
  /** HaLow boards it shares with the tailnet: each is a /32 route of its own. */
  boards?: { name: string; ip: string }[];
}

export interface NetworkIssue {
  deviceId: string;
  /** "" = a shared board's. */
  groupId: string;
  kind: "outside-block" | "overlap" | "no-subnet" | "same-board";
  message: string;
}

/**
 * What is wrong with the fleet's networks: outside their device's block, overlapping another SegAP network. A network's
 * further subnets on an ESP32 device (`segments`) count as its own; outside the block they aren't named (the device moves
 * them when it gets one).
 */
export function fleetIssues(devices: readonly FleetNetworks[]): NetworkIssue[] {
  const out: NetworkIssue[] = [];
  const all = devices.flatMap((d) => d.networks.map((n) => ({ d, n })));
  for (const { d, n } of all) {
    if (!n.cidr) {
      out.push({ deviceId: d.deviceId, groupId: n.id, kind: "no-subnet", message: `${n.name} on ${d.name} has no valid subnet` });
      continue;
    }
    if (d.block && !cidrContains(d.block, n.cidr)) {
      out.push({ deviceId: d.deviceId, groupId: n.id, kind: "outside-block", message: `${n.name} on ${d.name} (${n.cidr}) is outside the device's block ${d.block}` });
    }
    const cidrs = (x: FleetNetworks["networks"][number]) => [...(x.cidr ? [x.cidr] : []), ...(x.segments ?? []).map((g) => g.cidr)];
    for (const o of all) {
      if (o.n === n) continue;
      for (const a of cidrs(n)) {
        for (const b of cidrs(o.n)) {
          if (!cidrOverlaps(a, b)) continue;
          const where = o.d === d ? `${o.n.name} on the same device` : `${o.n.name} on ${o.d.name}`;
          out.push({ deviceId: d.deviceId, groupId: n.id, kind: "overlap", message: `${n.name} on ${d.name} (${a}) overlaps ${where} (${b})` });
        }
      }
    }
  }
  for (const d of devices) {
    for (const b of d.boards ?? []) {
      for (const o of devices) {
        const same = o === d ? undefined : o.boards?.find((x) => x.ip === b.ip);
        if (same) {
          out.push({ deviceId: d.deviceId, groupId: "", kind: "same-board", message: `${b.name} on ${d.name} and ${same.name} on ${o.name} are both shared with the tailnet as ${b.ip}: give one of the two USB links other addresses` });
        }
      }
    }
  }
  return out;
}

/** Where an ESP32 device puts a network's further subnets when it has no block, or its block is full (plan_build.c). */
const DEVICE_RANGES = ["10.49.0.0/16", "172.29.0.0/16"];

/**
 * The subnets devices report for their networks, as far as a rule for the tailnet may name them: a device that somebody
 * has taken over must not widen anybody's rights. Each at most a /24, in the device's own block or in the ranges the
 * firmware uses, and nothing that is also another device's network or is reported by another one.
 */
export function soundSegments<S extends { cidr: string }>(
  devices: readonly { id: string; block: string | null; networks: readonly string[]; segments: readonly S[] }[],
): Map<string, S[]> {
  return new Map(devices.map((d) => [d.id, d.segments.filter((s) => {
    const c = parseCidr(s.cidr);
    return !!c && c.prefix >= 24 && [...(d.block ? [d.block] : []), ...DEVICE_RANGES].some((r) => cidrContains(r, s.cidr))
      && !devices.some((o) => o.id !== d.id && [...o.networks, ...o.segments.map((x) => x.cidr)].some((x) => cidrOverlaps(x, s.cidr)));
  })]));
}

/** Whether a configuration needs renumbering into [block] (a network outside it, or two in one subnet). */
export function needsRenumber(config: Json, block: string, netPrefix = NET_PREFIX): boolean {
  const r = renumber(config, block, netPrefix);
  const a = (config["addressing"] ?? null) as Json | null;
  return r.moves.length > 0 || !a || a["block"] !== block || a["managed"] !== true;
}
