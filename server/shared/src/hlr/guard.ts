/*
 * Guard rules for changes to a HaLowRouter unit: keys whose change can cut the unit (or the units behind it) off the
 * network, or off the server. A change touching one is refused until the operator acknowledges each rule it hits
 * (the API's `acknowledge`, the UI's warnings), and goes out with a revert timer (`confirm_s`) when the unit has one
 * (HaLowRouter 1.9 commit-confirm): if it cuts the unit off, the unit reverts by itself.
 *
 * Pure and shared: the server enforces it (services/mgmtGuard.ts), the UI warns with the same words before saving.
 */
import { getPath } from "./partial.js";

export interface GuardHit {
  /** The rule's id; `acknowledge` lists these. */
  rule: GuardRule;
  /** The changed key paths it covers. */
  paths: string[];
  /** For people: what can go wrong. */
  reason: string;
}

export const GUARD_RULES = [
  "halow-radio", "halow-bases", "halow-mesh", "halow-ap", "uplinks", "wifi-uplink", "eth-uplink", "sharing", "hostname", "login",
  "remote-admin", "usb", "lora-xiao",
] as const;
export type GuardRule = (typeof GUARD_RULES)[number];

export const GUARD_REASONS: Record<GuardRule, string> = {
  "halow-radio": "changes the HaLow radio (mode, network, region, channel, width or power): the unit, and every unit behind it, can lose its HaLow link",
  "halow-bases": "changes which BASE the unit joins and when it moves: it can end up on no BASE",
  "halow-mesh": "changes the HaLow mesh: the unit can drop out of it, or take the mesh's gateway with it",
  "halow-ap": "changes the HaLow access point every station depends on (beacons, DTIM, station limit, its HaLow LAN)",
  "uplinks": "changes the unit's uplinks (the HaLow uplink, the uplink order): it can lose its way to the server",
  "wifi-uplink": "adds, removes or changes a Wi-Fi uplink: a second uplink changes how the unit routes, and a wrong one can take its traffic",
  "eth-uplink": "adds or removes the Ethernet uplink: a second uplink changes how the unit routes",
  "sharing": "turns client-list sharing on or off: the server finds units behind the USB RC32 through those lists",
  "hostname": "renames the unit: the server tells units apart by their hostname until it knows their factory MAC",
  "login": "changes the unit's admin login: the server, the phone and the unit's own web UI use it",
  "remote-admin": "opens, closes or narrows admin access from the unit's uplink side",
  "usb": "changes the USB link: the phone on the RC32's USB, and the server through it, can lose the unit",
  "lora-xiao": "changes LoRa on a XIAO, which shares the HaLow radio's SPI bus: a wrong setting can stop HaLow",
};

/** What the guard looks at besides the paths: the unit's board and the modes before and after the change. */
export interface GuardContext {
  board: string | null;
  before: unknown;
  after: unknown;
}

const any = (paths: readonly string[], re: RegExp) => paths.filter((p) => re.test(p));
const str = (cfg: unknown, path: string) => {
  const v = getPath(cfg, path);
  return typeof v === "string" ? v : null;
};

/** The rules the change of [paths] hits, each with the paths it covers. */
export function guardHits(paths: readonly string[], ctx: GuardContext): GuardHit[] {
  const out: GuardHit[] = [];
  const hit = (rule: GuardRule, ps: string[]) => {
    if (ps.length) out.push({ rule, paths: ps, reason: GUARD_REASONS[rule] });
  };
  const halowAp = str(ctx.before, "halow.mode") === "ap" || str(ctx.after, "halow.mode") === "ap";
  const wifiUplink = (m: string | null) => m === "sta" || m === "apsta";
  const wifiModes = [str(ctx.before, "wifi.mode"), str(ctx.after, "wifi.mode")];
  hit("halow-radio", any(paths, /^halow\.(mode|ssid|pass|open|region|channel|bw|tx_power_dbm)$/));
  hit("halow-bases", any(paths, /^halow\.(bases|bases_only|failback|fail_s)$/));
  hit("halow-mesh", any(paths, /^halow\.mesh_[a-z_]+(\.|$)/));
  hit("halow-ap", halowAp ? any(paths, /^halow\.(beacon_tu|dtim|max_stas|lan(\..+)?)$/) : []);
  hit("uplinks", any(paths, /^wan\.(order|ifs\.halow(\..+)?)$/));
  hit("wifi-uplink", [
    ...(wifiModes.some(wifiUplink) ? any(paths, /^wifi\.mode$/) : []),
    ...(wifiUplink(str(ctx.after, "wifi.mode")) ? any(paths, /^wifi\.sta_[a-z_]+$/) : []),
  ]);
  hit("eth-uplink", str(ctx.before, "eth.mode") === "wan" || str(ctx.after, "eth.mode") === "wan" ? any(paths, /^eth\.mode$/) : []);
  hit("sharing", any(paths, /^sys\.share_clients$/));
  hit("hostname", any(paths, /^sys\.hostname$/));
  hit("login", any(paths, /^sys\.admin_(user|pass)$/));
  hit("remote-admin", any(paths, /^sys\.remote_admin(_from)?$/));
  hit("usb", any(paths, /^usb(\..+)?$/));
  hit("lora-xiao", (ctx.board ?? "").toLowerCase() === "xiao" ? any(paths, /^lora(\..+)?$/) : []);
  return out;
}

/** The rules of [hits] that [acknowledged] does not list. */
export function unacknowledged(hits: readonly GuardHit[], acknowledged: readonly string[] | undefined): GuardHit[] {
  const ack = new Set(acknowledged ?? []);
  return hits.filter((h) => !ack.has(h.rule));
}

/** Revert timers a unit accepts (POST /api/config?confirm_s=, MGMT.md §8), and the server's default. */
export const CONFIRM_S_MIN = 60;
export const CONFIRM_S_MAX = 900;
export const CONFIRM_S_DEFAULT = 180;
