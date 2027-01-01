/*
 * The access policy compiler (ACCESS-POLICY.md "Compiling"): pure. From the policy and a snapshot of the fleet it
 * finds the problems (which block an apply) and the warnings, each SegAP device's share (`acl` in its
 * configuration) and the grants of the tailnet block. It also answers "can A reach B on port P".
 */
import { createHash } from "node:crypto";
import {
  CAP_ACL, CAP_ESP32, TARGET_PATTERNS, portProblem, targetKind,
  type AclProto, type AclRule, type AclSelector, type AclShare, type AclStatus, type Policy, type PolicyProblem,
  type PolicyRule, type PolicyTestResult, type PolicyWarning, type ShareEnforcement,
} from "@segap/shared";
import { TAILNET_CIDR, cidrContains, isTailnetCidr, networkCidr, normCidr, parseIpv4 } from "./ipv4.js";

/* ---------------------------------------------------------------- the fleet, as the compiler sees it */

export interface FleetGroup {
  id: string;
  name: string;
  gateway: string;
  prefix: number;
  enabled: boolean;
  internet: boolean;
  tailscale: boolean;
  shareSubnet: boolean;
  devicesSeeEachOther: boolean;
  canReach: string[];
  /** ESP32 devices: its subnets on further radios and ports, as the device reported them. */
  more?: string[];
}

export interface FleetLease {
  mac: string;
  groupId: string;
  ip: string;
  label: string;
}

export interface FleetLink {
  id: string;
  serial: string;
  enabled: boolean;
  remoteSubnets: string[];
  /** The board's own address, when the device offers it to the tailnet (`shareBoard`): an address of the device. */
  sharedIp?: string | null;
}

export interface FleetClient {
  mac: string;
  groupId: string;
  ip: string | null;
  hostname: string | null;
}

export interface FleetDevice {
  id: string;
  name: string;
  platform: string;
  caps: string[];
  online: boolean;
  /** The phone's engine ("ROOT", "SHIZUKU"), null for routers or unknown. */
  engine: string | null;
  groups: FleetGroup[];
  staticLeases: FleetLease[];
  usbLinks: FleetLink[];
  clients: FleetClient[];
  /** The device's own tailnet address (its traffic into the tailnet leaves from it). */
  tailnetIp: string | null;
  /** The `rev` of the share in its configuration now (null: none). */
  aclRev: string | null;
  status: AclStatus | null;
}

export interface TailnetMachine {
  name: string;
  ips: string[];
  tags: string[];
  owner: string | null;
}

export interface Fleet {
  devices: FleetDevice[];
  tailnet: {
    machines: TailnetMachine[];
    /** The policy file's `groups` (group:name → members). */
    groups: Record<string, string[]>;
  };
}

/* ---------------------------------------------------------------- results */

export interface TailscaleGrant {
  src: string[];
  dst: string[];
  ip: string[];
  /** For the comment after the grant (not written to Tailscale's JSON). */
  rule: string;
}

export interface DeviceShareResult {
  deviceId: string;
  share: AclShare | null;
  enforcement: ShareEnforcement;
  changed: boolean;
}

export interface Compiled {
  problems: PolicyProblem[];
  warnings: PolicyWarning[];
  shares: DeviceShareResult[];
  grants: TailscaleGrant[];
}

/* ---------------------------------------------------------------- checking the policy */

/** The problems that make a policy unusable (bad targets, ports, sets, duplicate ids). */
export function policyProblems(p: Policy): PolicyProblem[] {
  const out: PolicyProblem[] = [];
  const checkTarget = (t: string, path: string) => {
    const k = targetKind(t);
    if (!k) {
      out.push({ path, message: `"${t}" isn't a target (network:, client:, segap:, board:, internet, tailnet, user:, group:, tag:, autogroup:, host:, set:)` });
    } else if (k === "set" && !(t.slice(4) in p.sets)) {
      out.push({ path, message: `${t}: there is no such set` });
    }
  };
  const ids = new Set<string>();
  p.rules.forEach((r, i) => {
    if (ids.has(r.id)) out.push({ path: `rules[${i}].id`, message: `the rule id ${r.id} is used twice` });
    ids.add(r.id);
    r.src.forEach((t, j) => checkTarget(t, `rules[${i}].src[${j}]`));
    r.dst.forEach((t, j) => checkTarget(t, `rules[${i}].dst[${j}]`));
    r.ports.forEach((port, j) => {
      const m = portProblem(port);
      if (m) out.push({ path: `rules[${i}].ports[${j}]`, message: m });
    });
  });
  for (const [name, list] of Object.entries(p.sets)) {
    list.forEach((t, j) => checkTarget(t, `sets.${name}[${j}]`));
    if (setCycle(p, name)) out.push({ path: `sets.${name}`, message: `set:${name} contains itself (through other sets)` });
  }
  return out;
}

function setCycle(p: Policy, start: string): boolean {
  const seen = new Set<string>();
  const walk = (name: string): boolean => {
    if (seen.has(name)) return name === start;
    seen.add(name);
    for (const t of p.sets[name] ?? []) {
      if (t.startsWith("set:")) {
        const n = t.slice(4);
        if (n === start || walk(n)) return true;
      }
    }
    return false;
  };
  for (const t of p.sets[start] ?? []) {
    if (t.startsWith("set:") && (t.slice(4) === start || walk(t.slice(4)))) return true;
  }
  return false;
}

/** A rule's targets with the sets replaced by their contents (deduplicated, in order). */
export function expandTargets(p: Policy, targets: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (t: string, depth: number) => {
    if (t.startsWith("set:")) {
      if (depth > 8) return;
      for (const x of p.sets[t.slice(4)] ?? []) add(x, depth + 1);
      return;
    }
    const key = t.startsWith("client:") ? t.toLowerCase() : t;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  };
  for (const t of targets) add(t, 0);
  return out;
}

/* ---------------------------------------------------------------- the fleet's names */

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

interface NetRef {
  device: FleetDevice;
  group: FleetGroup;
}

function networksOf(f: Fleet, t: string): NetRef[] {
  const on = TARGET_PATTERNS.networkOn.exec(t);
  const out: NetRef[] = [];
  for (const d of f.devices) {
    for (const g of d.groups) {
      if (!g.enabled) continue;
      if (on ? d.id === on[1] && g.id === on[2] : sameName(g.name, t.slice("network:".length))) out.push({ device: d, group: g });
    }
  }
  return out;
}

/** A network's subnets: its own, and those on further radios and ports of an ESP32 device. */
const cidrsOf = (g: FleetGroup): string[] => [networkCidr(g.gateway, g.prefix), ...(g.more ?? [])].filter((c): c is string => !!c);
/** The boards on [d]'s USB that the tailnet reaches through it. */
const sharedBoards = (d: FleetDevice, serial?: string): string[] =>
  d.usbLinks.filter((l) => l.enabled && l.sharedIp && (!serial || l.serial.toUpperCase() === serial)).map((l) => l.sharedIp!);

/** Where a client is known: its fixed IP's network, and the networks it was seen on. */
function clientNetworks(f: Fleet, mac: string): { ref: NetRef; ip: string | null }[] {
  const out: { ref: NetRef; ip: string | null }[] = [];
  const seen = new Set<string>();
  for (const d of f.devices) {
    const add = (groupId: string, ip: string | null) => {
      const g = d.groups.find((x) => x.id === groupId && x.enabled);
      const key = `${d.id}/${groupId}`;
      if (!g || seen.has(key)) return;
      seen.add(key);
      out.push({ ref: { device: d, group: g }, ip });
    };
    for (const l of d.staticLeases) if (l.mac.toLowerCase() === mac) add(l.groupId, l.ip || null);
    for (const c of d.clients) if (c.mac.toLowerCase() === mac) add(c.groupId, null);
  }
  return out;
}

/** The tailnet machines a tailnet identity names (user:, group:, tag:, autogroup:). */
export function tailnetMachines(f: Fleet, t: string): TailnetMachine[] {
  const ms = f.tailnet.machines;
  if (t.startsWith("tag:")) return ms.filter((m) => m.tags.includes(t));
  if (t.startsWith("user:")) {
    const login = t.slice(5).toLowerCase();
    return ms.filter((m) => m.tags.length === 0 && (m.owner ?? "").toLowerCase() === login);
  }
  if (t.startsWith("group:")) {
    const members = (f.tailnet.groups[t] ?? []).map((x) => x.toLowerCase());
    return ms.filter((m) => m.tags.length === 0 && members.includes((m.owner ?? "").toLowerCase()));
  }
  if (t === "autogroup:member") return ms.filter((m) => m.tags.length === 0);
  if (t === "autogroup:tagged") return ms.filter((m) => m.tags.length > 0);
  return [];
}

const v4 = (ips: string[]) => ips.filter((ip) => parseIpv4(ip) !== null);

/* ---------------------------------------------------------------- a device's share */

interface Resolved {
  /** Selectors of this device's own networks, clients, links and itself. */
  local: AclSelector[];
  /** Addresses elsewhere (tailnet, other subnets, the internet). */
  remote: AclSelector[];
}

function resolveOn(f: Fleet, d: FleetDevice, t: string, side: "src" | "dst", unknownClients: Set<string>): Resolved {
  const r: Resolved = { local: [], remote: [] };
  const kind = targetKind(t);
  switch (kind) {
    case "network": {
      for (const { device, group } of networksOf(f, t)) {
        if (device.id === d.id) r.local.push({ group: group.id });
        else if (side === "dst" && group.shareSubnet) r.remote.push(...cidrsOf(group).map((cidr) => ({ cidr })));
        else if (side === "src" && group.tailscale && device.tailnetIp) {
          r.remote.push({ tailnet: `${device.tailnetIp}/32` });
        }
      }
      break;
    }
    case "client": {
      const mac = t.slice("client:".length).toLowerCase();
      const known = clientNetworks(f, mac);
      if (known.length === 0) {
        unknownClients.add(mac);
        for (const g of d.groups) if (g.enabled) r.local.push({ group: g.id, mac });
        break;
      }
      for (const { ref, ip } of known) {
        if (ref.device.id === d.id) r.local.push({ group: ref.group.id, mac });
        else if (side === "dst" && ref.group.shareSubnet && ip) r.remote.push({ cidr: `${ip}/32` });
        else if (side === "src" && ref.group.tailscale && ref.device.tailnetIp) r.remote.push({ tailnet: `${ref.device.tailnetIp}/32` });
      }
      break;
    }
    case "segap": {
      const id = t.slice("segap:".length);
      if (id === d.id) r.local.push({ self: true });
      else {
        const other = f.devices.find((x) => x.id === id);
        if (other?.tailnetIp) r.remote.push({ tailnet: `${other.tailnetIp}/32` });
        if (other && side === "dst") r.remote.push(...sharedBoards(other).map((ip) => ({ cidr: `${ip}/32` })));
      }
      break;
    }
    case "board": {
      const serial = t.slice("board:".length).toUpperCase();
      if (side === "dst") for (const o of f.devices) if (o.id !== d.id) r.remote.push(...sharedBoards(o, serial).map((ip) => ({ cidr: `${ip}/32` })));
      for (const l of d.usbLinks) {
        if (!l.enabled || l.serial.toUpperCase() !== serial) continue;
        r.local.push({ link: l.id });
        for (const s of l.remoteSubnets) {
          const c = normCidr(s);
          if (c) r.local.push({ link: l.id, cidr: c });
        }
      }
      break;
    }
    case "internet":
      r.remote.push({ internet: true });
      break;
    case "tailnet":
      r.remote.push({ tailnet: TAILNET_CIDR });
      break;
    case "host": {
      const c = normCidr(t.slice("host:".length));
      if (c) r.remote.push(isTailnetCidr(c) ? { tailnet: c } : { cidr: c });
      break;
    }
    case "autogroup":
      if (t === "autogroup:internet") {
        r.remote.push({ internet: true });
        break;
      }
    // falls through: the other autogroups resolve to machines
    case "user":
    case "group":
    case "tag":
      for (const m of tailnetMachines(f, t)) for (const ip of v4(m.ips)) r.remote.push({ tailnet: `${ip}/32` });
      break;
    default:
      break;
  }
  return r;
}

const selKey = (s: AclSelector) => JSON.stringify([s.group ?? "", s.mac ?? "", s.link ?? "", s.cidr ?? "", s.self ? 1 : 0, s.internet ? 1 : 0, s.tailnet ?? ""]);

function uniqSel(list: AclSelector[]): AclSelector[] {
  const seen = new Set<string>();
  return list.filter((s) => {
    const k = selKey(s);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The policy's ports as device protocols: one entry per protocol, its ports (empty: all). */
export function protoParts(ports: string[]): { proto: AclProto; ports: string[] }[] {
  if (ports.includes("*")) return [{ proto: "any", ports: [] }];
  const tcp = new Set<string>();
  const udp = new Set<string>();
  let tcpAll = false;
  let udpAll = false;
  let icmp = false;
  for (const p of ports) {
    if (p === "icmp") {
      icmp = true;
      continue;
    }
    const [proto, port = "*"] = p.split(":");
    const all = port === "*";
    if (proto === "tcp" || proto === "tcp+udp") {
      if (all) tcpAll = true;
      else tcp.add(port);
    }
    if (proto === "udp" || proto === "tcp+udp") {
      if (all) udpAll = true;
      else udp.add(port);
    }
  }
  const out: { proto: AclProto; ports: string[] }[] = [];
  const tcpPorts = tcpAll ? [] : [...tcp];
  const udpPorts = udpAll ? [] : [...udp];
  const hasTcp = tcpAll || tcp.size > 0;
  const hasUdp = udpAll || udp.size > 0;
  if (hasTcp && hasUdp && tcpAll === udpAll && tcpPorts.join(" ") === udpPorts.join(" ")) out.push({ proto: "tcp udp", ports: tcpPorts });
  else {
    if (hasTcp) out.push({ proto: "tcp", ports: tcpPorts });
    if (hasUdp) out.push({ proto: "udp", ports: udpPorts });
  }
  if (icmp) out.push({ proto: "icmp", ports: [] });
  return out;
}

function shareRev(rules: AclRule[]): string {
  return createHash("sha256").update(JSON.stringify(rules)).digest("hex").slice(0, 12);
}

function enforcementOf(d: FleetDevice, share: AclShare | null): ShareEnforcement {
  if (!share) return "nothing";
  if (!d.caps.includes(CAP_ACL)) return "no-cap";
  if (d.platform !== "openwrt" && (d.engine ?? "").toUpperCase() === "SHIZUKU") return "no-firewall";
  return "yes";
}

function deviceShare(p: Policy, f: Fleet, d: FleetDevice, warn: (rule: string | null, m: string) => void, unknownClients: Set<string>): AclShare | null {
  const rules: AclRule[] = [];
  for (const r of p.rules) {
    if (!r.enabled) continue;
    const src: Resolved = { local: [], remote: [] };
    const dst: Resolved = { local: [], remote: [] };
    for (const t of expandTargets(p, r.src)) {
      const x = resolveOn(f, d, t, "src", unknownClients);
      src.local.push(...x.local);
      src.remote.push(...x.remote);
    }
    for (const t of expandTargets(p, r.dst)) {
      const x = resolveOn(f, d, t, "dst", unknownClients);
      dst.local.push(...x.local);
      dst.remote.push(...x.remote);
    }
    // The device can't enforce on its own traffic out (self as a source) or on traffic from the internet.
    const srcLocal = uniqSel(src.local.filter((s) => !s.self));
    const srcRemote = uniqSel(src.remote.filter((s) => !s.internet));
    const dstLocal = uniqSel(dst.local);
    const dstAll = uniqSel([...dst.local, ...dst.remote]);

    // Part A: from this device's networks, to anything; a network's own devices are skipped (the access point
    // decides), grouped by the destinations left.
    const parts: { src: AclSelector[]; dst: AclSelector[] }[] = [];
    const byDst = new Map<string, { src: AclSelector[]; dst: AclSelector[] }>();
    for (const s of srcLocal) {
      const ds = dstAll.filter((x) => {
        const same = s.group !== undefined && x.group === s.group;
        if (same) {
          const g = d.groups.find((gg) => gg.id === s.group);
          warn(r.id, `${r.name || r.id}: devices on the same network (${g?.name ?? s.group} on ${d.name}) reach each other through the access point: "devices see each other" decides there, not the rule`);
        }
        return !same && !(s.link !== undefined && x.link === s.link);
      });
      if (ds.length === 0) continue;
      const k = ds.map(selKey).join("|");
      const e = byDst.get(k);
      if (e) e.src.push(s);
      else byDst.set(k, { src: [s], dst: ds });
    }
    parts.push(...byDst.values());
    // Part B: from elsewhere into this device's networks.
    if (srcRemote.length > 0 && dstLocal.length > 0) parts.push({ src: srcRemote, dst: dstLocal });

    let n = 0;
    for (const part of parts) {
      for (const pp of protoParts(r.ports)) {
        n += 1;
        rules.push({ id: `${r.id}#${n}`, action: r.action, src: part.src, dst: part.dst, proto: pp.proto, ports: pp.ports });
      }
    }
  }
  return rules.length === 0 ? null : { rev: shareRev(rules), rules };
}

/* ---------------------------------------------------------------- the tailnet's grants */

interface Expr {
  expr: string;
  /** The SegAP device the address belongs to (null: a tailnet identity or an address). */
  device: string | null;
}

function tailnetSide(f: Fleet, t: string, side: "src" | "dst", warn: (m: string) => void): Expr[] {
  const out: Expr[] = [];
  const kind = targetKind(t);
  switch (kind) {
    case "user":
      out.push({ expr: t.slice(5), device: null });
      break;
    case "group":
    case "tag":
      out.push({ expr: t, device: null });
      break;
    case "autogroup":
      if (t === "autogroup:internet") {
        if (side === "dst") out.push({ expr: t, device: null });
      } else out.push({ expr: t, device: null });
      break;
    case "tailnet":
      out.push({ expr: TAILNET_CIDR, device: null });
      break;
    case "host": {
      const c = normCidr(t.slice(5));
      if (c) out.push({ expr: c.endsWith("/32") ? c.slice(0, -3) : c, device: null });
      break;
    }
    case "internet":
      if (side === "dst") out.push({ expr: "autogroup:internet", device: null });
      break;
    case "network":
      for (const { device, group } of networksOf(f, t)) {
        if (side === "src") {
          if (group.tailscale && device.tailnetIp) out.push({ expr: device.tailnetIp, device: device.id });
        } else if (group.shareSubnet) out.push(...cidrsOf(group).map((c) => ({ expr: c, device: device.id })));
        else warn(`${group.name} on ${device.name} isn't shared into the tailnet (share subnet is off): the tailnet can't reach it`);
      }
      break;
    case "client": {
      const mac = t.slice(7).toLowerCase();
      for (const { ref, ip } of clientNetworks(f, mac)) {
        if (side === "src") {
          if (ref.group.tailscale && ref.device.tailnetIp) out.push({ expr: ref.device.tailnetIp, device: ref.device.id });
        } else if (ref.group.shareSubnet && ip) out.push({ expr: ip, device: ref.device.id });
      }
      break;
    }
    case "segap": {
      const d = f.devices.find((x) => x.id === t.slice(6));
      if (d?.tailnetIp) out.push({ expr: d.tailnetIp, device: d.id });
      // a board it offers to the tailnet is an address of the device: who may open the device's page may open the board's
      if (d && side === "dst") out.push(...sharedBoards(d).map((ip) => ({ expr: ip, device: d.id })));
      break;
    }
    case "board":
      if (side === "dst") for (const d of f.devices) out.push(...sharedBoards(d, t.slice(6).toUpperCase()).map((ip) => ({ expr: ip, device: d.id })));
      break;
    default:
      break;
  }
  return out;
}

const TAILNETISH = new Set(["user", "group", "tag", "autogroup", "tailnet"]);

/** The grant `ip` list for a rule's ports. */
export function grantIp(ports: string[]): string[] {
  if (ports.includes("*")) return ["*"];
  const out: string[] = [];
  for (const p of ports) {
    if (p === "icmp") out.push("icmp:*");
    else if (p.startsWith("tcp+udp:")) out.push(`tcp:${p.slice(8)}`, `udp:${p.slice(8)}`);
    else out.push(p);
  }
  return [...new Set(out)];
}

function grantsOf(p: Policy, f: Fleet, warn: (rule: string | null, m: string) => void): TailscaleGrant[] {
  const grants: TailscaleGrant[] = [];
  for (const r of p.rules) {
    if (!r.enabled) continue;
    const srcT = expandTargets(p, r.src);
    const dstT = expandTargets(p, r.dst);
    const kinds = [...srcT, ...dstT].map((t) => targetKind(t) ?? "");
    const touchesTailnet =
      kinds.some((k) => TAILNETISH.has(k)) ||
      [...srcT, ...dstT].some((t) => t.startsWith("host:") && isTailnetCidr(t.slice(5)));
    if (r.action === "deny") {
      if (touchesTailnet) warn(r.id, `${r.name || r.id}: Tailscale's policy can't deny; SegAP devices enforce this rule where they forward the traffic, but the tailnet's own grants may still allow it elsewhere`);
      continue;
    }
    const src: Expr[] = [];
    const dst: Expr[] = [];
    const quiet = () => {};
    for (const t of srcT) src.push(...tailnetSide(f, t, "src", quiet));
    for (const t of dstT) dst.push(...tailnetSide(f, t, "dst", touchesTailnet ? (m) => warn(r.id, `${r.name || r.id}: ${m}`) : quiet));
    // Pairs inside one SegAP device need no grant (the device decides); the rest, grouped by source.
    const bySrc = new Map<string, Set<string>>();
    for (const s of src) {
      for (const x of dst) {
        if (s.device !== null && s.device === x.device) continue;
        // Without a tailnet target, only traffic between two SegAP devices crosses the tailnet.
        const crossDevice = s.device !== null && x.device !== null;
        if (!touchesTailnet && !crossDevice) continue;
        const set = bySrc.get(s.expr) ?? new Set<string>();
        set.add(x.expr);
        bySrc.set(s.expr, set);
      }
    }
    // Sources with the same destinations share one grant.
    const byDst = new Map<string, { src: string[]; dst: string[] }>();
    for (const [s, ds] of bySrc) {
      const list = [...ds].sort();
      const k = list.join(" ");
      const e = byDst.get(k);
      if (e) e.src.push(s);
      else byDst.set(k, { src: [s], dst: list });
    }
    for (const g of byDst.values()) grants.push({ src: g.src, dst: g.dst, ip: grantIp(r.ports), rule: r.name || r.id });
  }
  return grants;
}

/* ---------------------------------------------------------------- the whole */

export function compile(p: Policy, f: Fleet): Compiled {
  const problems = policyProblems(p);
  const warnings: PolicyWarning[] = [];
  const seen = new Set<string>();
  const warn = (rule: string | null, message: string) => {
    const k = `${rule}\u0000${message}`;
    if (seen.has(k)) return;
    seen.add(k);
    warnings.push({ rule, message });
  };
  if (problems.length > 0) return { problems, warnings, shares: [], grants: [] };

  // Targets that name nothing in the fleet or the tailnet now.
  for (const r of p.rules) {
    if (!r.enabled) continue;
    for (const t of expandTargets(p, [...r.src, ...r.dst])) {
      const k = targetKind(t);
      if (k === "network" && networksOf(f, t).length === 0) warn(r.id, `${r.name || r.id}: ${t} matches no enabled network now`);
      if (k === "segap" && !f.devices.some((d) => d.id === t.slice(6))) warn(r.id, `${r.name || r.id}: ${t} is no SegAP device of this server`);
      if (k === "board" && !f.devices.some((d) => d.usbLinks.some((l) => l.serial.toUpperCase() === t.slice(6).toUpperCase()))) {
        warn(r.id, `${r.name || r.id}: ${t} is on no SegAP device's USB now`);
      }
      if ((k === "tag" || k === "user" || k === "group") && tailnetMachines(f, t).length === 0) {
        warn(r.id, `${r.name || r.id}: ${t} matches no tailnet machine now (SegAP devices enforce nothing for it until one appears)`);
      }
    }
    // a deny to a SegAP device itself comes before its own DHCP/DNS rules: it can cut its networks off
    if (r.action === "deny" && expandTargets(p, r.dst).some((t) => t.startsWith("segap:")) && (portCovered(r.ports, "udp:67") || portCovered(r.ports, "udp:53"))) {
      warn(r.id, `${r.name || r.id}: denying DHCP or DNS to a SegAP device cuts the devices of its source networks off (they get no address): narrow the ports`);
    }
    if (r.src.some((t) => t === "internet" || t === "autogroup:internet")) {
      warn(r.id, `${r.name || r.id}: the internet as a source never matches (devices on SegAP networks are behind NAT)`);
    }
  }

  const unknownClients = new Set<string>();
  const shares: DeviceShareResult[] = f.devices.map((d) => {
    const share = deviceShare(p, f, d, warn, unknownClients);
    return { deviceId: d.id, share, enforcement: enforcementOf(d, share), changed: (share?.rev ?? null) !== d.aclRev };
  });
  for (const mac of unknownClients) warn(null, `client:${mac} has no fixed IP and hasn't been seen on a SegAP network: its rules apply on every network until it is`);
  for (const s of shares) {
    const d = f.devices.find((x) => x.id === s.deviceId)!;
    if (s.enforcement === "no-cap") {
      warn(null, d.caps.includes(CAP_ESP32)
        ? `${d.name} doesn't enforce access rules: a deny rule doesn't hold for what goes through it, only its networks' own settings and the tailnet's grants do`
        : `${d.name} doesn't enforce access rules yet (update its SegAP)`);
    }
    if (s.enforcement === "no-firewall") warn(null, `${d.name} runs the Shizuku engine, which has no firewall: its share isn't enforced (use the root engine)`);
  }
  return { problems, warnings, shares, grants: grantsOf(p, f, warn) };
}

/* ---------------------------------------------------------------- who reaches what */

type Atom =
  | { k: "net"; device: string; group: string }
  | { k: "mac"; mac: string }
  | { k: "self"; device: string }
  | { k: "link"; device: string; link: string }
  | { k: "ip"; cidr: string }
  | { k: "internet" };

function atomsOf(p: Policy, f: Fleet, targets: string[]): Atom[] {
  const out: Atom[] = [];
  for (const t of expandTargets(p, targets)) {
    switch (targetKind(t)) {
      case "network":
        for (const { device, group } of networksOf(f, t)) out.push({ k: "net", device: device.id, group: group.id });
        break;
      case "client":
        out.push({ k: "mac", mac: t.slice(7).toLowerCase() });
        break;
      case "segap":
        out.push({ k: "self", device: t.slice(6) });
        break;
      case "board":
        for (const d of f.devices) for (const l of d.usbLinks) if (l.serial.toUpperCase() === t.slice(6).toUpperCase()) out.push({ k: "link", device: d.id, link: l.id });
        break;
      case "internet":
        out.push({ k: "internet" });
        break;
      case "tailnet":
        out.push({ k: "ip", cidr: TAILNET_CIDR });
        break;
      case "host": {
        const c = normCidr(t.slice(5));
        if (c) out.push({ k: "ip", cidr: c });
        break;
      }
      case "autogroup":
        if (t === "autogroup:internet") {
          out.push({ k: "internet" });
          break;
        }
      // falls through
      case "user":
      case "group":
      case "tag":
        for (const m of tailnetMachines(f, t)) for (const ip of v4(m.ips)) out.push({ k: "ip", cidr: `${ip}/32` });
        break;
      default:
        break;
    }
  }
  return out;
}

/** [a] (a queried atom) lies within [b] (a rule's atom). */
function within(f: Fleet, a: Atom, b: Atom): boolean {
  switch (b.k) {
    case "net":
      if (a.k === "net") return a.device === b.device && a.group === b.group;
      if (a.k === "mac") return clientNetworks(f, a.mac).some((c) => c.ref.device.id === b.device && c.ref.group.id === b.group);
      return false;
    case "mac":
      return a.k === "mac" && a.mac === b.mac;
    case "self":
      return a.k === "self" && a.device === b.device;
    case "link":
      return a.k === "link" && a.device === b.device && a.link === b.link;
    case "ip":
      return a.k === "ip" && cidrContains(b.cidr, a.cidr);
    case "internet":
      return a.k === "internet";
  }
}

/** Does a rule's port list cover the queried port ("*", "icmp", "tcp:22", "udp:53")? */
export function portCovered(rulePorts: string[], q: string): boolean {
  if (rulePorts.includes("*")) return true;
  if (q === "*") return false;
  if (q === "icmp") return rulePorts.includes("icmp");
  const [qp, qn] = q.split(":");
  const n = Number(qn);
  return rulePorts.some((rp) => {
    if (rp === "icmp") return false;
    const [proto = "", range = "*"] = rp.split(":");
    const protos = proto === "tcp+udp" ? ["tcp", "udp"] : [proto];
    if (!protos.includes(qp ?? "") && !(qp === "tcp+udp" && protos.length === 2)) return false;
    if (range === "*") return true;
    const [lo = 0, hi = lo] = range.split("-").map(Number);
    return n >= lo && n <= hi;
  });
}

function describe(f: Fleet, t: string): string {
  const k = targetKind(t);
  if (k === "segap") return f.devices.find((d) => d.id === t.slice(6))?.name ?? t;
  return t;
}

export function testAccess(p: Policy, f: Fleet, srcT: string, dstT: string, port: string): PolicyTestResult {
  const sa = atomsOf(p, f, [srcT]);
  const da = atomsOf(p, f, [dstT]);
  for (const r of p.rules) {
    if (!r.enabled) continue;
    const rs = atomsOf(p, f, r.src);
    const rd = atomsOf(p, f, r.dst);
    const srcHit = sa.some((a) => rs.some((b) => within(f, a, b)));
    const dstHit = da.some((a) => rd.some((b) => within(f, a, b)));
    if (!srcHit || !dstHit || !portCovered(r.ports, port)) continue;
    const enforcedBy = new Set<string>();
    for (const a of [...sa, ...da]) {
      const dev = a.k === "net" || a.k === "self" || a.k === "link" ? a.device : null;
      if (dev) enforcedBy.add(f.devices.find((d) => d.id === dev)?.name ?? dev);
      if (a.k === "mac") for (const c of clientNetworks(f, a.mac)) enforcedBy.add(c.ref.device.name);
    }
    if (r.action === "allow" && [srcT, dstT].some((t) => TAILNETISH.has(targetKind(t) ?? ""))) enforcedBy.add("the tailnet policy");
    return {
      decision: r.action,
      rule: { id: r.id, name: r.name },
      explanation: `${r.action === "allow" ? "Allowed" : "Denied"} by "${r.name || r.id}" (rule ${p.rules.indexOf(r) + 1}).`,
      enforcedBy: [...enforcedBy],
    };
  }
  // No rule: the networks' own settings decide.
  const s = sa.find((a): a is Extract<Atom, { k: "net" }> => a.k === "net");
  const d = da.find((a): a is Extract<Atom, { k: "net" }> => a.k === "net");
  let explanation = `No rule matches: the networks' own settings decide between ${describe(f, srcT)} and ${describe(f, dstT)}.`;
  if (s && d && s.device === d.device) {
    const dev = f.devices.find((x) => x.id === s.device)!;
    const g = dev.groups.find((x) => x.id === s.group)!;
    const h = dev.groups.find((x) => x.id === d.group)!;
    explanation = s.group === d.group
      ? `No rule matches: on ${dev.name}, "devices see each other" is ${g.devicesSeeEachOther ? "on" : "off"} for ${g.name}.`
      : `No rule matches: on ${dev.name}, ${g.name} ${g.canReach.includes(h.id) ? "can" : "can't"} reach ${h.name} (its "can reach" setting).`;
  } else if (s && da.some((a) => a.k === "internet")) {
    const dev = f.devices.find((x) => x.id === s.device)!;
    const g = dev.groups.find((x) => x.id === s.group)!;
    explanation = `No rule matches: on ${dev.name}, ${g.name}'s internet is ${g.internet ? "on" : "off"}.`;
  }
  return { decision: "settings", rule: null, explanation, enforcedBy: [] };
}

export type { PolicyRule };
