/*
 * The role of the board's USB port (openwrt/PI-USB-PORT-DESIGN.md): what usb_port_get and usb_port_set carry, the
 * checks before a change, and where this page can be opened after it.
 */
import { jsonEqual } from "@web/lib/json";
import { broadcastOf, inSubnet, isPrivate, isValidIpv4, networkCidr, networkOf, overlaps, parseIpv4 } from "@web/lib/ipv4";

export type UsbRole = "off" | "lan" | "wan";

/** /etc/segap/usbport.json. */
export interface UsbPortConfig {
  role: UsbRole;
  lan: {
    /** Empty: the board picks its address. */
    ip: string;
    offerGateway: boolean;
    internet: boolean;
    homeNetwork: boolean;
    /** Ids of the SegAP networks. */
    canReach: string[];
  };
  wan: { dhcp: boolean; ip: string; prefix: number; gateway: string; dns1: string; dns2: string; prefer: "last" | "first" };
  /** SSH and this page over the cable (LAN and WAN). */
  manage: boolean;
  /** SegAP on the connected phone or router may change the role over the cable's console. */
  hostMaySwitch: boolean;
}

export interface UsbPortState {
  role: UsbRole;
  /** Empty while there is none (WAN before the lease). */
  address: string;
  prefix: number;
  hostName: string;
  hostAddress: string;
  /** The board can't sense an unplug: "now-unknown" is a device that was there. */
  link: "never" | "seen" | "now-unknown";
  /** Of the board's services only SSH (and the console) can be reached over the cable, not this page. */
  sshOnly: boolean;
  internet: "on" | "off" | "stopped" | "none";
  notice: string;
}

/** A change that goes back by itself unless it is kept. */
export interface UsbPending {
  from: string;
  to: string;
  secondsLeft: number;
  /** The board's address on the cable after the change; empty when the connected device gives it. */
  newAddress: string;
}

/** The answer of usb_port_get. Without `supported` only the reason and the hint count. */
export interface UsbPort {
  supported: boolean;
  reason: string;
  hint: string;
  config: UsbPortConfig;
  state: UsbPortState;
  pending: UsbPending | null;
}

/** A SegAP network the connected device can be let into. */
export interface Network {
  id: string;
  name: string;
  gateway: string;
  prefix: number;
}

/** What Off always uses (design, section 6). */
export const RESCUE_ADDRESS = "10.55.0.1";
/** How long a change made on this page waits for Keep (design, section 5). */
export const KEEP_MINUTES = 3;

export const isRole = (x: unknown): x is UsbRole => x === "off" || x === "lan" || x === "wan";
export const ROLE_NAMES: Record<UsbRole, string> = { off: "Off", lan: "LAN", wan: "WAN" };
export const roleName = (role: string): string => (isRole(role) ? ROLE_NAMES[role] : role);

/**
 * What to send for the form [edit] over the [stored] settings: only what the form shows for the chosen role, so a
 * half-typed address of another role can't stop the change. [networks]: null when they could not be loaded.
 */
export function toSend(edit: UsbPortConfig, stored: UsbPortConfig, networks: Network[] | null): UsbPortConfig {
  const { role, lan, wan } = edit;
  const known = (ids: string[]) => (networks ? networks.map((n) => n.id).filter((id) => ids.includes(id)) : ids);
  // the order of the ids, and one of a deleted network, are no edit
  const canReach = jsonEqual(known(lan.canReach), known(stored.lan.canReach)) ? stored.lan.canReach : known(lan.canReach);
  const fixed = { ip: wan.ip.trim(), prefix: wan.prefix, gateway: wan.gateway.trim(), dns1: wan.dns1.trim(), dns2: wan.dns2.trim() };
  return {
    role,
    lan: role === "lan" ? { ...lan, ip: lan.ip.trim(), canReach } : stored.lan,
    wan: role === "wan" ? { ...stored.wan, dhcp: wan.dhcp, prefer: wan.prefer, ...(wan.dhcp ? {} : fixed) } : stored.wan,
    manage: role === "off" ? stored.manage : edit.manage,
    hostMaySwitch: edit.hostMaySwitch,
  };
}

export type Field = "lan.ip" | "wan.ip" | "wan.prefix" | "wan.gateway" | "wan.dns1" | "wan.dns2";

function lanIpProblem(text: string, networks: Network[]): string | null {
  if (text === "") return null;
  const ip = parseIpv4(text);
  if (ip === null) return "Not a valid IPv4 address";
  if (!isPrivate(ip)) return "Use a private address (10.x, 172.16-31.x, 192.168.x)";
  const last = ip & 255;
  if (last === 0 || last === 255) return "That is the network or broadcast address";
  if (last >= 100 && last <= 199) return "The board hands out .100 to .199: pick an address outside";
  const clash = networks.find((n) => {
    const gateway = parseIpv4(n.gateway);
    return gateway !== null && overlaps(ip, 24, gateway, n.prefix);
  });
  return clash ? `Overlaps the network ${clash.name} (${networkCidr(clash.gateway, clash.prefix)})` : null;
}

/** The problems of [c], by field; none: it can be sent. The board checks again, with what only it knows. */
export function fieldProblems(c: UsbPortConfig, networks: Network[] | null): Partial<Record<Field, string>> {
  const p: Partial<Record<Field, string>> = {};
  if (c.role === "lan") {
    const lan = lanIpProblem(c.lan.ip, networks ?? []);
    if (lan) p["lan.ip"] = lan;
  }
  if (c.role !== "wan" || c.wan.dhcp) return p;
  const { ip: address, prefix, gateway } = c.wan;
  const goodPrefix = Number.isInteger(prefix) && prefix >= 8 && prefix <= 30;
  if (!goodPrefix) p["wan.prefix"] = "8 to 30";
  const ip = parseIpv4(address);
  const gw = parseIpv4(gateway);
  const edge = (x: number) => x === networkOf(x, prefix) || x === broadcastOf(x, prefix);
  if (ip === null) p["wan.ip"] = "Not a valid IPv4 address";
  else if (goodPrefix && edge(ip)) p["wan.ip"] = "That is the network or broadcast address";
  if (gw === null) p["wan.gateway"] = "Not a valid IPv4 address";
  else if (gw === ip) p["wan.gateway"] = "That is the board's own address";
  else if (ip !== null && goodPrefix && !inSubnet(gw, ip, prefix)) p["wan.gateway"] = `Must be inside ${networkCidr(address, prefix)}`;
  else if (goodPrefix && edge(gw)) p["wan.gateway"] = "That is the network or broadcast address";
  for (const key of ["dns1", "dns2"] as const) if (c.wan[key] !== "" && !isValidIpv4(c.wan[key])) p[`wan.${key}`] = "Not a valid IPv4 address";
  return p;
}

/** Whether this page, opened at [host], came over the cable. A name or a tunnel does not tell. */
export function overCable(host: string, state: UsbPortState): "yes" | "no" | "unknown" {
  if (state.address !== "" && host === state.address) return "yes";
  if (isValidIpv4(host) && !host.startsWith("127.")) return "no";
  return state.sshOnly && !["localhost", "127.0.0.1"].includes(host) ? "no" : "unknown";
}

/**
 * Where this page can be opened over the cable after a change to [next]: an address; "picked" by the board, which says
 * it in its answer; "given" by the connected device, not known in advance; or "closed" to this page.
 */
export function pageAfter(next: UsbPortConfig, now: Pick<UsbPort, "config" | "state">): { address: string } | "picked" | "given" | "closed" {
  if (next.role === "off" || !next.manage) return "closed";
  if (next.role === "wan") return next.wan.dhcp ? "given" : { address: next.wan.ip };
  if (next.lan.ip !== "") return { address: next.lan.ip };
  const automaticNow = now.state.role === "lan" && now.config.lan.ip === "" && now.state.address !== "";
  return automaticNow ? { address: now.state.address } : "picked";
}

/** This page at another address of the board. */
export function pageUrl(address: string, at: Pick<Location, "protocol" | "port" | "hash"> = window.location): string {
  return `${at.protocol}//${address}${at.port ? `:${at.port}` : ""}/${at.hash}`;
}

/** What this page knows of a change under way. */
export interface Watch {
  /** The settings before it; null when the change was already waiting when the page was opened. */
  before: UsbPortConfig | null;
  /** The board has it: it answered, or was seen waiting for Keep. */
  taken: boolean;
  /** The change as last seen waiting, with the settings then. */
  seen: { pending: UsbPending; config: UsbPortConfig } | null;
  /** The user asked to go back. */
  goBack: boolean;
}

export type Outcome = "kept" | "back" | "not-taken";

/** What came of the change once the board no longer waits, by the settings it has [now]. */
export function outcomeOf(w: Watch, now: UsbPortConfig): Outcome {
  if (w.before) return !jsonEqual(now, w.before) ? "kept" : w.taken ? "back" : "not-taken";
  if (!w.seen) return "kept";
  const { from, to } = w.seen.pending;
  return (from === to ? jsonEqual(now, w.seen.config) : now.role === to) ? "kept" : "back";
}

/** 161 → "2:41". */
export const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
