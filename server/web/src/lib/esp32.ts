/*
 * The configuration of an ESP32 device (SegAP for ESP32-P4 0.3) as its pages see it: the names of radios, ports and
 * uplinks, who is on which, and the changes that touch several places at once. Above all the form "What is this board
 * for?": one choice per HaLow board changes its link, the networks, the channels and the uplinks. The same rules as the
 * device's own setup page (esp32/components/segap_web/page/doc.js). What is allowed is decided by the device and by
 * shared/src/esp32Config.ts; every change here returns a new configuration.
 */
import {
  ESP32_PORTS, SECRET_MASK, carriersIn, carriersOf, esp32FactsOf, esp32Problems, firstCarrier, parseCarrier, readEsp32, roleOf, uplinkName,
  type DeviceSummary, type Esp32Board, type Esp32Config, type Esp32Facts, type Esp32Port, type LinkHalow, type PortRole, type ProfileRadio,
} from "@segap/shared";
import { type HotspotProfile, type PhoneConfig, type PhoneGroup, type UsbLink, effectiveBands, linkLabel, suggestUsbLink, syncedProfiles, withoutLink } from "./phoneConfig";
import { arr, isObj } from "./json";
import type { DeviceTelemetry, Rc32Link, Segment } from "./telemetry";

export const OWN_RADIO = "SegAP's own radio";
export const PORT_LABELS: Record<Esp32Port, string> = { eth: "Ethernet", usbeth: "USB Ethernet", usbport: "Main USB port" };
const isPort = (n: string): n is Esp32Port => (ESP32_PORTS as readonly string[]).includes(n);

/** What the editors of an ESP32 device need beside its configuration. */
export interface EspContext {
  deviceId: string;
  online: boolean;
  board: Esp32Board;
  /** Its latest report: the boards on its USB, the networks' subnets per radio, its ports and its own radio. */
  tel: DeviceTelemetry;
  facts: Esp32Facts;
}

export function espContext(device: DeviceSummary, tel: DeviceTelemetry, raw: unknown): EspContext | null {
  if (!device.board) return null;
  const rc32 = arr(raw, "rc32").filter(isObj) as { serial?: string | null; status?: unknown }[];
  return { deviceId: device.id, online: device.online, board: device.board, tel, facts: esp32FactsOf(device.board, rc32) };
}

/** What a board can do; undefined: it isn't plugged in or hasn't said it, so nothing is known. */
export const boardCan = (ctx: EspContext, l: Pick<UsbLink, "serial">) => ctx.facts.boards.find((b) => b.serial === l.serial.toUpperCase());

/** Its entry in the report. By the serial number first: another board may have taken the link since. */
export const boardOf = (tel: DeviceTelemetry, l: Pick<UsbLink, "id" | "serial">): Rc32Link | undefined =>
  tel.rc32.find((b) => b.serial === l.serial && l.serial !== "") ?? tel.rc32.find((b) => b.linkId === l.id);

/** The report has an entry for each stored link, the boards that aren't plugged in too: those have no place. */
export const pluggedIn = (b: Rc32Link | undefined): b is Rc32Link => !!b && (b.up === true || b.where !== null);

/** What the device would refuse of its own parts (shared/src/esp32Config.ts); before 0.3 it checks them alone. */
export const espProblems = (c: PhoneConfig, ctx: EspContext | null | undefined): string[] => (ctx?.board.carriers ? esp32Problems(c, ctx.facts) : []);

/* ---------------------------------------------------------------- names */

const linkOf = (c: PhoneConfig, id: string | null) => c.usbLinks.find((l) => l.id === id);

/** "wifi:u2" → "RC32 A · Wi-Fi 2.4 GHz". */
export function radioLabel(c: PhoneConfig, name: string): string {
  const x = parseCarrier(name);
  if (!x) return name;
  if (x.linkId === null) return x.kind === "radio0" ? OWN_RADIO : PORT_LABELS[x.kind as Esp32Port];
  const l = linkOf(c, x.linkId);
  return `${l ? linkLabel(l) : x.linkId} · ${x.kind === "wifi" ? "Wi-Fi 2.4 GHz" : "HaLow"}`;
}

/** An uplink's name for people; takes "usb.<id>" of the telemetry too. */
export function uplinkLabel(c: PhoneConfig, name: string): string {
  const n = uplinkName(name) ?? name;
  if (n === "wifi") return "Wi-Fi";
  if (n === "usb") return "Every board that gives internet";
  if (n.startsWith("usb:")) {
    const l = linkOf(c, n.slice(4));
    return l ? linkLabel(l) : n.slice(4);
  }
  return isPort(n) ? PORT_LABELS[n] : n;
}

/* ---------------------------------------------------------------- networks on radios and ports */

const clone = (c: PhoneConfig): PhoneConfig => structuredClone(c);

/** The network on a radio or port: the one that is switched on first. */
export function networkOn(c: PhoneConfig, name: string): PhoneGroup | undefined {
  const all = c.groups.filter((g) => carriersOf(g).includes(name));
  return all.find((g) => g.enabled) ?? (name === "radio0" ? undefined : all[0]);
}

export interface CarrierChoice { name: string; label: string; /** Why a network can't be put there; "": it can. */ why: string }

/** Every radio and port of the device, in the order that decides which one has a network's own addresses. */
export function carrierChoices(c: PhoneConfig, ctx: EspContext): CarrierChoice[] {
  const port = (p: Esp32Port): string => {
    const r = roleOf(c, p);
    return r === "lan" ? "" : `It is ${r === "wan" ? "an uplink" : "off"} now: set it to LAN under Hardware`;
  };
  const radio = (l: UsbLink, kind: "wifi" | "halow"): string => {
    const can = boardCan(ctx, l);
    if (can && !(kind === "wifi" ? can.wifi : can.halowAp)) return kind === "wifi" ? "This board has no 2.4 GHz Wi-Fi" : "This board has HaLow client only";
    if (l.mode !== "PHONE_ROUTER") return `First make ${linkLabel(l)} an access point, under USB links`;
    return kind === "halow" && l.halow && !["ap", "mesh_gw"].includes(l.halow.mode) ? "Its HaLow is off: switch it on under USB links" : "";
  };
  return [
    { name: "radio0", label: OWN_RADIO, why: "" },
    ...ESP32_PORTS.map((p) => ({ name: p, label: PORT_LABELS[p], why: port(p) })),
    ...(["wifi", "halow"] as const).flatMap((k) => c.usbLinks.map((l) => ({ name: `${k}:${l.id}`, label: radioLabel(c, `${k}:${l.id}`), why: radio(l, k) }))),
  ];
}

/** Puts network [net] ("" = none) on a radio or port and takes the others off. A switched-off network may keep the own radio's name. */
function putOn(c: PhoneConfig, name: string, net: string): void {
  for (const g of c.groups) {
    const on = carriersOf(g);
    if (g.id === net) {
      if (!on.includes(name)) g.on = [...on, name];
    } else if (on.includes(name) && !(net && name === "radio0" && !g.enabled)) g.on = on.filter((x) => x !== name);
  }
}

export function setCarrier(c: PhoneConfig, name: string, net: string): PhoneConfig {
  const next = clone(c);
  putOn(next, name, net);
  return next;
}

/**
 * Why a network can't be switched on: another one that is on holds one of its radios (one radio carries one network;
 * the own radio several where its firmware can). null: nothing in the way.
 */
export function enableConflict(c: PhoneConfig, g: PhoneGroup, multinet: boolean): string | null {
  for (const name of carriersOf(g)) {
    if (name === "radio0" && multinet) continue;
    const other = c.groups.find((x) => x.id !== g.id && x.enabled && carriersOf(x).includes(name));
    if (other) return `${other.name} is on ${radioLabel(c, name)}, which carries one network: switch ${other.name} off, or put ${g.name} on another radio`;
  }
  return null;
}

/** The radio with the network's own addresses changes with this edit: what the page says before saving (null: it doesn't). */
export function movesAddresses(before: PhoneConfig, after: PhoneConfig, id: string): string | null {
  const first = (c: PhoneConfig) => {
    const g = c.groups.find((x) => x.id === id);
    return g ? firstCarrier(c, carriersOf(g)) : null;
  };
  const [a, b] = [first(before), first(after)];
  const g = after.groups.find((x) => x.id === id);
  if (!a || !b || a === b || !g) return null;
  return `The addresses of ${g.gateway}/${g.prefix} move from ${radioLabel(before, a)} to ${radioLabel(after, b)}. Devices there get new addresses; fixed IPs hold on ${radioLabel(after, b)} only.`;
}

/* ---------------------------------------------------------------- uplinks and ports */

/** Every uplink this configuration offers. */
export function uplinkChoices(c: PhoneConfig, ctx: Pick<EspContext, "board">): string[] {
  if (!ctx.board.carriers) return ["usb", "wifi", "eth"];
  return ["wifi", "usb", ...c.usbLinks.filter((l) => l.internetSource && l.mode !== "PHONE_ROUTER").map((l) => `usb:${l.id}`), ...ESP32_PORTS.filter((p) => roleOf(c, p) !== "lan")];
}

/** Networks that use an uplink which goes: they use all of them again. */
function freeUplink(c: PhoneConfig, name: string): void {
  for (const g of c.groups) {
    if (!g.uplink || uplinkName(g.uplink) !== name) continue;
    g.uplink = "auto";
    delete g.uplinkStrict;
  }
}
/** The names of the networks that go out through [name] only or first. */
export const pinnedTo = (c: PhoneConfig, name: string): string[] => c.groups.filter((g) => g.uplink && uplinkName(g.uplink) === name).map((g) => g.name);

function putUplinks(c: PhoneConfig, next: string[]): void {
  const gone = readEsp32(c).uplinks.filter((x) => !next.includes(x));
  const e: Esp32Config = (c.esp32 ??= {});
  e.uplinks = next.length > 0 ? next : ["wifi"];
  for (const x of gone) {
    if (e.uplinkCheck) delete e.uplinkCheck[x];
    freeUplink(c, x);
  }
}
export function setUplinks(c: PhoneConfig, next: string[]): PhoneConfig {
  const out = clone(c);
  putUplinks(out, next);
  return out;
}

/** Ethernet is an uplink as it comes, but without a module, or a connector on the device, nothing is switched on. */
export const noEthernet = (c: PhoneConfig, tel: DeviceTelemetry): boolean => {
  const module = readEsp32(c).eth.module;
  return (!module || module === "none") && !tel.router?.ports.some((x) => x.name === "eth" && x.present);
};

/** LAN with its network, WAN or off. */
export function setPort(c: PhoneConfig, port: Esp32Port, role: PortRole, net = ""): PhoneConfig {
  const next = clone(c);
  const ups = readEsp32(next).uplinks;
  putOn(next, port, role === "lan" ? net : "");
  if (role === "wan" && !ups.includes(port)) putUplinks(next, [...ups, port]);
  if (role !== "wan" && ups.includes(port)) putUplinks(next, ups.filter((x) => x !== port));
  return next;
}

/** [c] with `esp32.<path>` set; undefined takes the key away (the device's default counts then). */
export function setEsp32(c: PhoneConfig, path: string, value: unknown): PhoneConfig {
  const next = clone(c);
  const steps = path.split(".");
  let o = (next.esp32 ??= {}) as Record<string, unknown>;
  for (const s of steps.slice(0, -1)) {
    const inner = o[s];
    o = (o[s] = typeof inner === "object" && inner !== null && !Array.isArray(inner) ? inner : {}) as Record<string, unknown>;
  }
  const last = steps[steps.length - 1]!;
  if (value === undefined) delete o[last];
  else o[last] = value;
  return next;
}

/* ---------------------------------------------------------------- what a board is for */

export type BoardJob = "internet" | "ap" | "gateway" | "point" | "none";
export const JOBS: Record<BoardJob, { label: string; line: string }> = {
  internet: { label: "Internet", line: "Gives internet to SegAP" },
  ap: { label: "Access point", line: "Gets internet from SegAP and carries its networks" },
  gateway: { label: "Mesh gateway", line: "Gets internet from SegAP and feeds a HaLow mesh" },
  point: { label: "Mesh point", line: "Gives internet to SegAP, from a HaLow mesh" },
  none: { label: "Not used", line: "Stays connected, its radios are off" },
};

/** "hand": it gets internet from SegAP and its radios were set up on the board itself; "": nobody has said yet. */
export function jobOf(c: PhoneConfig, l: UsbLink): BoardJob | "hand" | "" {
  const mode = l.halow?.mode;
  if (!l.enabled) return "none";
  if (l.mode === "PHONE_ROUTER") {
    if (mode === "mesh_gw") return "gateway";
    if (mode === "ap" || networkOn(c, `wifi:${l.id}`) || networkOn(c, `halow:${l.id}`)) return "ap";
    return mode === "off" ? "none" : "hand";
  }
  if (l.internetSource) return mode === "mesh_point" ? "point" : "internet";
  return mode === "off" ? "none" : "";
}

export function jobText(c: PhoneConfig, l: UsbLink): string {
  const job = jobOf(c, l);
  const [wifi, halow] = [networkOn(c, `wifi:${l.id}`), networkOn(c, `halow:${l.id}`)];
  if (job === "") return "Not chosen yet";
  if (job === "hand") return "Gets internet from SegAP; its radios are set up on the board itself";
  if (job === "internet") return `Internet${l.halow?.mode === "sta" ? ` over HaLow, from ${l.halow.ssid ?? "?"}` : ", as the board is set up"}`;
  if (job === "point") return `Mesh point in ${l.halow?.ssid ?? "?"}`;
  if (job === "none") return JOBS.none.label;
  const nets = [wifi && `${wifi.name} on Wi-Fi 2.4 GHz`, halow && `${halow.name} ${job === "ap" ? "on HaLow" : "in the mesh"}`].filter(Boolean);
  return `${JOBS[job].label}: ${nets.join(", ") || "no network"}`;
}

type HalowForm = Partial<Pick<LinkHalow, "ssid" | "password" | "open" | "region" | "channel" | "bw" | "txPower" | "maxStations" | "bases">>;
/** The form "What is this board for?". */
export interface JobForm {
  /** null: nobody has chosen yet, or its radios were set up by hand; the form then leaves it as it is. */
  job: BoardJob | null;
  /** internet: over HaLow (the access point is chosen here), or as the board is set up now. */
  over: "halow" | "asis";
  /** ap, gateway: the networks' ids; "": none, "keep": as the board has it. */
  wifiNet: string;
  /** 0: chosen by SegAP. */
  wifiChannel: number;
  halowNet: string;
  /** ap, gateway: the HaLow network has the network's own name and password. */
  ownName: boolean;
  halow: HalowForm;
}

/** The form as the configuration has it now. */
export function formOf(c: PhoneConfig, l: UsbLink, tel: DeviceTelemetry): JobForm {
  const job = jobOf(c, l);
  const wifi = networkOn(c, `wifi:${l.id}`);
  const halow = networkOn(c, `halow:${l.id}`);
  const mode = l.halow?.mode;
  const h: HalowForm & Record<string, unknown> = { ...l.halow };
  delete h["mode"];
  const radio = activeProfile(c)?.radios?.[`wifi:${l.id}`];
  return {
    job: job === "hand" || job === "" ? null : job,
    over: mode === "sta" || job !== "internet" ? "halow" : "asis",
    wifiNet: wifi?.id ?? "",
    wifiChannel: wifi || radio?.channel !== undefined ? (radio?.channel ?? 0) : (freeChannels(c, tel, 1)[0] ?? 0),
    halowNet: halow?.id ?? (l.halow ? "" : "keep"),
    ownName: !h.ssid,
    halow: h,
  };
}

/** The form asks for the name and password of a HaLow network (else the board keeps its own, or the network's count). */
export const asksHalow = (f: JobForm): boolean =>
  (f.job === "internet" && f.over === "halow") || f.job === "point" || ((f.job === "ap" || f.job === "gateway") && !f.ownName && f.halowNet !== "" && f.halowNet !== "keep");

/** What the form doesn't accept (the rest is the device's business). */
export function formProblems(l: UsbLink, f: JobForm): string[] {
  const out: string[] = [];
  const takes = f.job === "ap" || f.job === "gateway";
  const named = asksHalow(f);
  if (takes && !f.wifiNet && !f.halowNet) out.push("Choose a network for its Wi-Fi or its HaLow radio.");
  if (f.job === "gateway" && (!f.halowNet || f.halowNet === "keep")) out.push("Choose the network in the mesh.");
  if (named && !f.halow.ssid) out.push(f.job === "internet" || f.job === "ap" ? "Type the HaLow network's name." : "Type the mesh's name.");
  if (named && !f.halow.open && !f.halow.password) out.push("Type the HaLow password, or switch \"Open network\" on.");
  else if (named && !f.halow.open && f.halow.password === SECRET_MASK && f.halow.ssid !== l.halow?.ssid) out.push("Another HaLow network: type its password.");
  return out;
}

const HALOW_KEYS = ["ssid", "password", "open", "region", "txPower"] as const;

/** The form as one change of the configuration. */
export function setJob(c: PhoneConfig, id: string, f: JobForm): PhoneConfig {
  const next = clone(syncedProfiles(c));
  const l = linkOf(next, id);
  if (!l || !f.job) return c;
  const up = `usb:${id}`;
  const gives = f.job === "internet" || f.job === "point";
  const takes = f.job === "ap" || f.job === "gateway";
  const old = l.halow ?? null;
  const pick = (mode: LinkHalow["mode"], ...more: ("channel" | "bw" | "maxStations" | "bases")[]) => {
    const o: LinkHalow = { mode };
    for (const k of [...HALOW_KEYS, ...more]) {
      const v = f.halow[k];
      // a default that was never stored stays away: an absent key is the same
      if (v !== undefined && v !== null && !((v === "" || v === 0 || v === false || (Array.isArray(v) && v.length === 0)) && old?.[k] === undefined)) o[k] = v as never;
    }
    if (takes && f.ownName) for (const k of ["ssid", "password", "open"] as const) delete o[k];
    if (o.open) delete o.password;
    l.halow = o;
  };
  l.enabled = true;
  if (gives) {
    l.mode = "RC32_ROUTER";
    l.internetSource = true;
    l.tailscale = false;
    l.remoteSubnets = [];
    l.canReach = [];
    if (f.job === "point") pick("mesh_point", "channel", "bw");
    else if (f.over === "halow") pick("sta", "bases");
    else delete l.halow;
    const ups = readEsp32(next).uplinks;
    if (!ups.includes("usb") && !ups.includes(up)) putUplinks(next, [...ups.filter((x) => x.startsWith("usb:")), up, ...ups.filter((x) => !x.startsWith("usb:"))]);
  } else {
    l.internetSource = false;
    const ups = readEsp32(next).uplinks;
    if (ups.includes(up)) putUplinks(next, ups.filter((x) => x !== up));
    freeUplink(next, up);
    if (takes) {
      l.mode = "PHONE_ROUTER";
      // the device stores a new board without addresses; the same ones as it would choose
      if (!l.gateway.trim() && !l.peerIp.trim()) {
        const { gateway, prefix, peerIp } = suggestUsbLink(next, l.serial, l.name);
        Object.assign(l, { gateway, prefix, peerIp });
      }
    }
    const keep = f.halowNet === "keep" && old?.mode !== "sta" && old?.mode !== "mesh_point";
    if (takes && f.halowNet && f.halowNet !== "keep") pick(f.job === "gateway" ? "mesh_gw" : "ap", "channel", "bw", "maxStations");
    else if (!(takes && keep)) l.halow = { mode: "off", ...(old?.region ? { region: old.region } : {}) };
  }
  putOn(next, `wifi:${id}`, takes ? f.wifiNet : "");
  if (!(takes && f.halowNet === "keep")) putOn(next, `halow:${id}`, takes ? f.halowNet : "");
  if (takes && f.wifiNet) {
    const p = activeProfile(next);
    if (p) {
      const r: ProfileRadio = ((p.radios ??= {})[`wifi:${id}`] ??= {});
      r.channel = f.wifiChannel;
      if (r.on === false) r.on = true;
    }
  }
  return next;
}

/** The board with [serial] takes the place (job, networks, name) of the one in link [id]; a link it has itself goes. */
export function replaceBoard(c: PhoneConfig, id: string, serial: string): PhoneConfig {
  const own = c.usbLinks.find((l) => l.serial === serial && l.id !== id);
  const next = own ? withoutLink(c, own.id) : clone(c);
  return { ...next, usbLinks: next.usbLinks.map((l) => (l.id === id ? { ...l, serial } : l)) };
}

/* ---------------------------------------------------------------- channels */

export const activeProfile = (c: PhoneConfig): HotspotProfile | undefined => c.profiles.find((p) => p.id === c.activeProfile) ?? c.profiles[0];
const segmentOn = (tel: DeviceTelemetry, on: string): Segment | undefined => tel.router?.segments.find((s) => s.on === on);

/** The device's 2.4 GHz radios that carry a network, with the channel of [p] or the one they use now (0: not known). */
export function radios24(c: PhoneConfig, tel: DeviceTelemetry, p = activeProfile(c)): { name: string; channel: number }[] {
  const out: { name: string; channel: number }[] = [];
  const now = p?.id === activeProfile(c)?.id;
  const seen = (on: string) => (now ? (segmentOn(tel, on)?.channel ?? 0) : 0);
  if (p && networkOn(c, "radio0") && !effectiveBands(p).includes("5g")) out.push({ name: "radio0", channel: p.channel || seen("radio0") });
  for (const l of c.usbLinks) {
    const name = `wifi:${l.id}`;
    const r = p?.radios?.[name];
    if (networkOn(c, name) && r?.on !== false) out.push({ name, channel: r?.channel || seen(name) });
  }
  return out;
}

export function channelWarnings(c: PhoneConfig, tel: DeviceTelemetry, p?: HotspotProfile): string[] {
  const r = radios24(c, tel, p).filter((x) => x.channel > 0);
  return r.flatMap((a, i) => r.slice(i + 1).filter((b) => Math.abs(a.channel - b.channel) < 5)
    .map((b) => `${radioLabel(c, b.name)} (channel ${b.channel}) and ${radioLabel(c, a.name)} (channel ${a.channel}) disturb each other: use 1, 6 and 11.`));
}

/** Channels for [n] boards that become hotspots: 3 and 9 while nothing else of the device is on 2.4 GHz, else what is left of 1, 6, 11 (0: automatic). */
export function freeChannels(c: PhoneConfig, tel: DeviceTelemetry, n: number): number[] {
  const used = radios24(c, tel);
  const left = used.length ? [1, 6, 11].filter((ch) => !used.some((u) => u.channel > 0 && Math.abs(u.channel - ch) < 3)) : [3, 9];
  return Array.from({ length: n }, (_, i) => left[i] ?? 0);
}

/** A network on two radios: devices there don't find each other by themselves. */
export const spreadWarning = (on: readonly string[]): string | null =>
  on.length > 1 ? "Devices on different radios reach each other by address, but don't find each other by themselves (casting, printers)." : null;

/** Where a network's addresses are: one line per radio, as the device reports them. */
export const segmentsOf = (tel: DeviceTelemetry, group: string): Segment[] => tel.router?.segments.filter((s) => s.group === group) ?? [];

export { carriersIn, carriersOf, firstCarrier, readEsp32, roleOf };
