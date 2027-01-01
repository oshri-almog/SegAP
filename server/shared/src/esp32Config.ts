/*
 * What a SegAP device with an ESP32-P4 adds to the router's configuration from version 0.3 on (cap `net.carriers`):
 * the names of its radios and ports, networks on several of them (`groups[].on`), the HaLow settings of the boards on
 * its USB (`usbLinks[].halow`), a hotspot profile's settings per radio (`profiles[].radios`) and the object `esp32`.
 * Types, limits, defaults, the device's own refusal texts and its secrets. The device stays the final validator
 * (esp32/components/segap/CONFIG.md): the web's checks only say the same earlier.
 *
 * In the texts "this device" is the ESP32, "board" a HaLowRouter unit on its USB.
 */
import { z } from "zod";
import { SECRET_MASK } from "./api.js";
import { CAP_CARRIERS, CAP_ESP32, CAP_GPS, CAP_INSTALL, CAP_MULTINET, CAP_RADIO_5G, CAP_STORAGE, CAP_TS_ROUTES } from "./protocol.js";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const objects = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObj) : []);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/* ---------------------------------------------------------------- limits */

export const MAX_ESP32_UPLINKS = 10;
/** Radios and ports one network is on. */
export const MAX_CARRIERS_PER_NETWORK = 12;
export const MAX_ESP32_WIFI = 8;
export const MAX_STATIC_LEASES = 64;
/** 2.4 GHz channels of a HaLow board's Wi-Fi; 0 = chosen by SegAP. */
export const BOARD_WIFI_CHANNELS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;
export const ESP32_WIDTHS_5G = [20, 40] as const;
export const HALOW_WIDTHS = [1, 2, 4, 8] as const;
export const MAX_HALOW_BASES = 4;
export const MAX_HALOW_STATIONS = 8;

/* ---------------------------------------------------------------- names of radios and ports */

/** Network ports: LAN when a network names one in `on`, WAN when `esp32.uplinks` does, else off. */
export const ESP32_PORTS = ["eth", "usbeth", "usbport"] as const;
export type Esp32Port = (typeof ESP32_PORTS)[number];
export type PortRole = "lan" | "wan" | "off";

/** A radio or port a network can be on. */
export type CarrierName = "radio0" | Esp32Port | `wifi:${string}` | `halow:${string}`;
export type Carrier =
  | { kind: "radio0" | Esp32Port; linkId: null }
  | { kind: "wifi" | "halow"; linkId: string };

/** An uplink; `usb`: every board that gives internet, in the order of `usbLinks`. */
export type Esp32UplinkName = "wifi" | "usb" | Esp32Port | `usb:${string}`;

const isPort = (v: string): v is Esp32Port => (ESP32_PORTS as readonly string[]).includes(v);

/** "wifi:u2" → its parts; null: not the name of a radio or port. */
export function parseCarrier(name: string): Carrier | null {
  if (name === "radio0" || isPort(name)) return { kind: name, linkId: null };
  const m = /^(wifi|halow):([a-z0-9]{1,16})$/.exec(name);
  return m ? { kind: m[1] as "wifi" | "halow", linkId: m[2]! } : null;
}

/** An uplink's name as the configuration has it ("usb.<id>", as the telemetry writes it, becomes "usb:<id>"); null: none. */
export function uplinkName(name: string): Esp32UplinkName | null {
  if (name === "wifi" || name === "usb" || isPort(name)) return name;
  const m = /^usb[:.]([a-z0-9]{1,16})$/.exec(name);
  return m ? `usb:${m[1]!}` : null;
}

/** A network's radios and ports; absent: the device's own radio. */
export const carriersOf = (group: Json): string[] => (Array.isArray(group["on"]) ? strings(group["on"]) : ["radio0"]);

/** The radios and ports this configuration offers, in the order that decides which one has a network's own addresses. */
export function carriersIn(config: Json): CarrierName[] {
  const ids = objects(config["usbLinks"]).filter((l) => l["mode"] === "PHONE_ROUTER").map((l) => String(l["id"] ?? ""));
  return ["radio0", ...ESP32_PORTS, ...ids.map((id) => `wifi:${id}` as const), ...ids.map((id) => `halow:${id}` as const)];
}

/** Of a network's radios and ports the one with its own subnet and fixed addresses (the order of `on` means nothing); null: on none. */
export function firstCarrier(config: Json, on: readonly string[]): string | null {
  return carriersIn(config).find((c) => on.includes(c)) ?? null;
}

/** What a port does: it follows from where it is named (by a network that is switched off too). */
export function roleOf(config: Json, port: Esp32Port): PortRole {
  if (objects(config["groups"]).some((g) => carriersOf(g).includes(port))) return "lan";
  return readEsp32(config).uplinks.includes(port) ? "wan" : "off";
}

/* ---------------------------------------------------------------- schemas (unknown keys stay) */

const num = (min: number, max: number) => z.number().int().min(min).max(max);
const region = z.string().regex(/^([A-Z]{2})?$/);
const gpio = num(-1, 54);

/** `profiles[].radios["wifi:<linkId>"]`: the Wi-Fi of a board while the profile is in use. */
export const profileRadioSchema = z.looseObject({
  on: z.boolean().optional(),
  /** 0: chosen by SegAP. */
  channel: num(0, 11).optional(),
  txPower: z.union([z.literal(0), z.literal(17), z.literal(14), z.literal(11), z.literal(8), z.literal(5)]).optional(),
  hidden: z.boolean().optional(),
  maxClients: num(1, 10).optional(),
});
export type ProfileRadio = z.infer<typeof profileRadioSchema>;
export const PROFILE_RADIO_DEFAULTS = { on: true, channel: 0, txPower: 0, hidden: false, maxClients: 10 } as const satisfies ProfileRadio;

/** sta, mesh_point: the board gives internet (link mode RC32_ROUTER); ap, mesh_gw: it gets it (PHONE_ROUTER). */
export const LINK_HALOW_MODES = ["off", "ap", "sta", "mesh_gw", "mesh_point"] as const;
export type LinkHalowMode = (typeof LINK_HALOW_MODES)[number];

/** `usbLinks[].halow`; absent or null: the device leaves the board's HaLow settings alone. */
export const linkHalowSchema = z.looseObject({
  mode: z.enum(LINK_HALOW_MODES),
  /** "" (ap, mesh_gw with a network on `halow:<id>`): the network's Wi-Fi name + "-HaLow". */
  ssid: z.string().max(32).optional(),
  /** "" likewise: the network's password. Masked. */
  password: z.string().max(63).optional(),
  /** A HaLow network without a password. */
  open: z.boolean().optional(),
  /** "": `esp32.halowRegion`. */
  region: region.optional(),
  /** 0: chosen by SegAP. */
  channel: num(0, 255).optional(),
  bw: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(4), z.literal(8)]).optional(),
  /** 0: as the board has it. */
  txPower: num(0, 30).optional(),
  maxStations: num(0, MAX_HALOW_STATIONS).optional(),
  /** sta: the access points (BSSIDs) it may join. */
  bases: z.array(z.string().max(17)).max(MAX_HALOW_BASES).optional(),
});
export type LinkHalow = z.infer<typeof linkHalowSchema>;

/** A port's fixed address as WAN; null: DHCP. */
export const portAddressSchema = z.looseObject({
  ip: z.string(), prefix: num(1, 30), gateway: z.string(), dns1: z.string().optional(), dns2: z.string().optional(),
});
export type PortAddress = z.infer<typeof portAddressSchema>;

export const ETH_MODULES = ["none", "auto", "w5500", "w6100", "ch390", "dm9051", "ksz8851snl", "rmii"] as const;
export type EthModule = (typeof ETH_MODULES)[number];
export const ETH_PINS = ["sclk", "mosi", "miso", "cs", "int", "rst"] as const;
export const USB_PORT_USES = ["console", "boards", "network"] as const;
export type UsbPortUse = (typeof USB_PORT_USES)[number];
export const GPS_MODES = ["off", "auto", "uart"] as const;
export const GPS_PRECISIONS = [0, 100, 1000] as const;
export const UPLINK_CHECKS = ["internet", "gateway"] as const;
export const ESP32_SECURITIES = ["wpa2", "wpa2wpa3", "wpa3"] as const;
export type Esp32Security = (typeof ESP32_SECURITIES)[number];

/** A Wi-Fi network to join; `password`: 8-63 characters or 64 hex digits, "" = open. */
export const esp32WifiSchema = z.looseObject({ ssid: z.string().max(32), password: z.string().max(64).optional() });
export type Esp32Wifi = z.infer<typeof esp32WifiSchema>;

/** The object `esp32` as it is stored: every key may be absent (ESP32_DEFAULTS, readEsp32). */
export const esp32Schema = z.looseObject({
  uplinks: z.array(z.string().max(32)).min(1).max(MAX_ESP32_UPLINKS).optional(),
  /** Seconds a better uplink must work before it is used again; 0: never by itself. */
  uplinkFailbackS: num(0, 3600).optional(),
  /** By uplink: what shows that it works (gateway: for networks that block ping). */
  uplinkCheck: z.record(z.string().max(32), z.enum(UPLINK_CHECKS)).optional(),
  uplinkProbe: z.looseObject({
    hosts: z.array(z.string().max(15)).max(2).optional(),
    everyS: num(2, 10).optional(),
    failN: num(1, 10).optional(),
    okN: num(1, 10).optional(),
  }).optional(),
  wifi: z.array(esp32WifiSchema).max(MAX_ESP32_WIFI).optional(),
  country: z.string().max(2).optional(),
  security: z.enum(ESP32_SECURITIES).optional(),
  hotspotFallback: z.boolean().optional(),
  halowRegion: region.optional(),
  eth: z.looseObject({
    /** Absent: the on-board Ethernet, when the device has one. */
    module: z.enum(ETH_MODULES).optional(),
    /** Absent: the device's own set; int, rst -1: not wired. */
    pins: z.looseObject({
      sclk: gpio.optional(), mosi: gpio.optional(), miso: gpio.optional(), cs: gpio.optional(), int: gpio.optional(), rst: gpio.optional(),
    }).optional(),
    address: portAddressSchema.nullable().optional(),
  }).nullable().optional(),
  usbeth: z.looseObject({
    /** "": the first adapter found. */
    mac: z.string().max(17).optional(),
    address: portAddressSchema.nullable().optional(),
  }).nullable().optional(),
  /** The main USB-C port: one job at a time; a change restarts the device. */
  usbPort: z.looseObject({
    use: z.enum(USB_PORT_USES).optional(),
    address: portAddressSchema.nullable().optional(),
    /** LAN: false = a computer there keeps its own internet. */
    offerGateway: z.boolean().optional(),
  }).nullable().optional(),
  gps: z.looseObject({
    /** The receiver on the device's own pins; the keys from setClock on count also without one. */
    mode: z.enum(GPS_MODES).optional(),
    rx: gpio.optional(),
    tx: gpio.optional(),
    /** 0: found by itself. */
    baud: num(0, 921_600).optional(),
    setClock: z.boolean().optional(),
    useBoards: z.boolean().optional(),
    giveBoards: z.boolean().optional(),
    /** false: no live position leaves the device, the boards' neither. */
    share: z.boolean().optional(),
    precisionM: z.union([z.literal(0), z.literal(100), z.literal(1000)]).optional(),
    /** fixed: the typed `location` always counts. */
    prefer: z.enum(["gps", "fixed"]).optional(),
  }).nullable().optional(),
  /** The SD card. */
  storage: z.looseObject({
    enabled: z.boolean().optional(),
    logs: z.boolean().optional(),
    reports: z.boolean().optional(),
    traffic: z.boolean().optional(),
    backups: z.boolean().optional(),
    track: z.boolean().optional(),
    logDays: num(1, 365).optional(),
  }).nullable().optional(),
});
export type Esp32Config = z.infer<typeof esp32Schema>;

/* ---------------------------------------------------------------- defaults */

export const ESP32_DEFAULTS = {
  uplinks: ["usb", "wifi", "eth"] as string[],
  uplinkFailbackS: 60,
  uplinkCheck: {} as Record<string, (typeof UPLINK_CHECKS)[number]>,
  uplinkProbe: { hosts: ["1.1.1.1", "8.8.8.8"], everyS: 5, failN: 3, okN: 2 },
  wifi: [] as Esp32Wifi[],
  country: "",
  security: "wpa2" as Esp32Security,
  hotspotFallback: false,
  halowRegion: "",
  eth: { pins: {} as Partial<Record<(typeof ETH_PINS)[number], number>>, address: null as PortAddress | null },
  usbeth: { mac: "", address: null as PortAddress | null },
  usbPort: { use: "console" as UsbPortUse, address: null as PortAddress | null, offerGateway: true },
  gps: {
    mode: "off" as (typeof GPS_MODES)[number], rx: -1, tx: -1, baud: 0, setClock: true, useBoards: true, giveBoards: true, share: true,
    precisionM: 0 as (typeof GPS_PRECISIONS)[number], prefer: "gps" as "gps" | "fixed",
  },
  storage: { enabled: false, logs: true, reports: true, traffic: true, backups: true, track: false, logDays: 30 },
};
/** `esp32` with every default filled in, for showing (`eth.module` stays absent: the device's own Ethernet). */
export type Esp32Settings = Omit<typeof ESP32_DEFAULTS, "eth"> & { eth: (typeof ESP32_DEFAULTS)["eth"] & { module?: EthModule } };

/** A configuration's `esp32` with the defaults; a value of the wrong type counts as absent. Never save this: absent keys stay absent. */
export function readEsp32(config: Json): Esp32Settings {
  const fill = (def: unknown, v: unknown): unknown => {
    if (isObj(def)) {
      const o = isObj(v) ? v : {};
      const known = Object.fromEntries(Object.entries(def).map(([k, d]) => [k, fill(d, o[k])]));
      return { ...o, ...known };
    }
    if (def === null) return isObj(v) ? v : null;
    if (Array.isArray(def)) return Array.isArray(v) ? v : def;
    return typeof v === typeof def ? v : def;
  };
  return structuredClone(fill(ESP32_DEFAULTS, config["esp32"])) as Esp32Settings;
}

/* ---------------------------------------------------------------- what the rules need to know about the device */

/** The device's last known abilities; a board or radio that isn't known is not in it, and nothing is refused because of it. */
export interface Esp32Facts {
  /** Of its own radio. */
  bands: ("2g" | "5g")[];
  chip: string | null;
  /** How many networks its own radio carries. */
  nets: number;
  /** Its own radio can keep the devices of a network apart. */
  isolate: boolean;
  hasPhy: boolean;
  spiEth: boolean;
  /** Its main USB-C port can take boards or be a network port. */
  usbMain: boolean;
  boards: { serial: string; wifi: boolean; halowAp: boolean; mesh: boolean; client: boolean }[];
}

/** An unknown device: 2.4 GHz, one network on its radio. */
export const ESP32_FACTS_UNKNOWN: Esp32Facts = {
  bands: ["2g"], chip: null, nets: 1, isolate: false, hasPhy: false, spiEth: true, usbMain: true, boards: [],
};

/** DeviceSummary.board: what kind of SegAP board a device is and what it can do (from its caps). */
export interface Esp32Board {
  kind: "esp32";
  /** Networks on several radios and ports (0.3). */
  carriers: boolean;
  /** Several networks on its own radio (0.3.1). */
  multinet: boolean;
  /** It shares subnets on Tailscale. */
  routes: boolean;
  bands: ("2g" | "5g")[];
  chip: string | null;
  gps: boolean;
  storage: boolean;
  /** "Remote access for tests" is on there: console, crash dump, images from the server. */
  remote: boolean;
}

/** [chip]: of its own radio, as its telemetry names it. null: not an ESP32 device. */
export function esp32BoardOf(caps: readonly string[], chip: string | null = null): Esp32Board | null {
  if (!caps.includes(CAP_ESP32)) return null;
  return {
    kind: "esp32", carriers: caps.includes(CAP_CARRIERS), multinet: caps.includes(CAP_MULTINET), routes: caps.includes(CAP_TS_ROUTES),
    bands: caps.includes(CAP_RADIO_5G) ? ["2g", "5g"] : ["2g"], chip, gps: caps.includes(CAP_GPS), storage: caps.includes(CAP_STORAGE),
    remote: caps.includes(CAP_INSTALL),
  };
}

/* ---------------------------------------------------------------- the device's refusals, word for word */

const p = (name: string) => `Profile ${name}: `;

/** n, a, b: names of networks; l: of a link; x: a radio, port or uplink; port: "Ethernet", "USB Ethernet" or "USB port". */
export const ESP32_TEXTS = {
  notCarrier: (n: string, x: string) => `${n}: '${x}' is not a radio or port of this device`,
  carrierTwice: (n: string, x: string) => `${n}: ${x} is named twice`,
  carrierShared: (a: string, b: string, x: string) => `${a} and ${b} are both on ${x}: one radio or port carries one network`,
  carrierDirection: (n: string, x: string, l: string) => `${n}: ${x} needs the USB link ${l} to get its internet from this device`,
  carrierIsUplink: (n: string, x: string) => `${n}: ${x} is an uplink: take it out of the uplinks first`,
  clientOnly: (n: string, l: string, board: string) => `${n}: ${l} can't be an access point: ${board} has HaLow client only`,
  sameSsid: (a: string, b: string) => `${a} and ${b} have the same Wi-Fi name on different radios: give one of them its own`,
  reachGone: (n: string) => `${n}: allowed to reach a network that no longer exists`,
  groupUplink: (n: string, x: string) => `${n}: '${x}' is not an uplink of this device`,
  groupUplinkLink: (n: string, l: string) => `${n}: the USB link ${l} is not an internet source`,
  seeEachOther: (n: string, x: string) => `${n}: devices on ${x} can always reach each other - switch "Devices see each other" on`,
  oneOnRadio: (a: string, b: string) => `${a} and ${b} are both on this device's own radio: it carries one network (several come with version 0.3.1)`,
  multiNeedsWpa2: () => "Several networks on the own radio need WPA2",
  boardWpa2: (n: string, x: string) => `${n}: RC32 boards can do WPA2 only: set security to WPA2 + WPA3, or take ${x} out`,

  noBand5: (chip: string) => `The own radio (${chip}) has 2.4 GHz only`,
  oneBand: () => "The own radio serves one band at a time",
  radarChannel: (c: number) => `Channel ${c} is reserved for radar: this device may not open a hotspot on it`,
  channelCountry: (c: number, country: string) => `Channel ${c} is not allowed in ${country}`,
  channelNeedsCountry: () => "Channels 149 to 165 (5.8 GHz) need a country: choose it first",
  width5: () => "5 GHz width must be 20 or 40",
  radioName: (profile: string, x: string) => `${p(profile)}'${x}' is not a HaLow board's radio`,
  radioChannel: (profile: string, x: string) => `${p(profile)}channel of ${x} must be 1-11, or 0 for automatic`,
  maxClients: () => "Max devices must be 1-10",

  linkTailscale: (l: string) => `${l}: only while this device is its router`,
  halowMode: (l: string) => `${l}: HaLow mode must be off, ap, sta, mesh_gw or mesh_point`,
  halowGivesInternet: (l: string, mode: "client" | "mesh point") =>
    `${l}: as a HaLow ${mode} the board gives internet to this device: change the direction first`,
  halowGetsInternet: (l: string, mode: "access point" | "mesh gateway") =>
    `${l}: as a HaLow ${mode} the board gets internet from this device: change the direction first`,
  sameMesh: (a: string, b: string) => `${a} and ${b} are gateways of the same mesh: give them different mesh names`,
  meshLoop: (a: string, b: string) => `${a} and ${b} are gateway and point of the same mesh: that is a loop, use another mesh name`,
  halowName: (l: string, text: string) => `${l}: HaLow name: ${text}`,
  halowPassword: (l: string, text: string) => `${l}: HaLow password: ${text}`,
  halowPasswordMissing: (l: string) => `${l}: HaLow password is missing: type it, or switch "open network" on`,
  linkRegion: (l: string) => `${l}: HaLow region must be two capital letters`,
  halowWidth: (l: string) => `${l}: HaLow width must be 1, 2, 4 or 8 MHz`,
  bssid: (l: string, x: string) => `${l}: '${x}' is not a HaLow address (BSSID)`,

  leaseNetworkGone: (mac: string) => `Fixed IP for ${mac}: its network no longer exists`,
  leaseIp: (mac: string, ip: string) => `Fixed IP for ${mac}: '${ip}' is not valid`,
  leaseOutside: (ip: string, n: string, cidr: string) => `Fixed IP ${ip} is outside ${n} (${cidr})`,
  leaseGateway: (ip: string, n: string) => `Fixed IP ${ip} is the gateway of ${n}`,
  leaseTwice: (ip: string) => `Fixed IP ${ip} is used twice`,
  leaseMacTwice: (mac: string) => `Device ${mac} has more than one fixed IP`,
  leaseBoardsOnly: (mac: string, n: string) => `Fixed IP for ${mac}: ${n} is only on HaLow boards now, which can't give fixed IPs`,

  uplink: (x: string) => `Uplinks: '${x}' is not an uplink of this device`,
  uplinkTwice: (x: string) => `Uplinks: ${x} is named twice`,
  uplinkNone: () => "Uplinks: name at least one",
  uplinkLink: (l: string) => `Uplinks: the USB link ${l} is not an internet source`,
  failback: () => "Uplinks: the time before going back must be 0-3600 seconds",
  uplinkCheck: (x: string) => `Uplinks: the check for ${x} must be internet or gateway`,
  probeHost: (x: string) => `Uplinks: '${x}' is not a public address`,
  probeRange: (key: string, a: number, b: number) => `Uplinks: ${key} must be ${a}-${b}`,
  halowRegion: () => "HaLow region must be two capital letters",
  ethModule: (x: string) => `Ethernet: '${x}' is not a module this device knows`,
  ethPin: (g: number, why: string) => `Ethernet: GPIO${g} can't be used: ${why}`,
  pinTwice: (g: number, a: string, b: string) => `GPIO${g} is used by ${a} and ${b}`,
  portAddress: (port: string, text: string) => `${port}: ${text}`,
  usbethMac: (x: string) => `USB Ethernet: '${x}' is not a MAC address`,
  usbPortUse: () => "USB port: use must be console, boards or network",
  usbPortCant: () => "USB port: this device's connector can't do that",
  /** n: a network's name, or "the uplinks". */
  usbPortNeeded: (n: string) => `USB port: ${n} needs it as a network port`,
  gpsMode: () => "GPS: mode must be off, auto or uart",
  gpsPin: (g: number, why: string) => `GPS: GPIO${g} can't be used: ${why}`,
  gpsBaud: (b: number) => `GPS: ${b} is not a bit rate a receiver uses`,
  gpsPrecision: () => "GPS: precision must be 0, 100 or 1000 m",
  gpsPrefer: () => "GPS: prefer must be gps or fixed",
  logDays: () => "SD card: days must be 1-365",
} as const;

/**
 * What the device would refuse in [config], in its own words (ESP32_TEXTS), beside segapConfig.ts's allProblems.
 * NOT WRITTEN YET (package SRV, part B): finds nothing. Until then the device's answer to the save shows its texts.
 */
export function esp32Problems(_config: Json, _facts: Esp32Facts = ESP32_FACTS_UNKNOWN): string[] {
  return [];
}

/* ---------------------------------------------------------------- secrets */

/** Secrets beside `groups[].password`; "*": every element. Entries of `esp32.wifi` have no id: `ssid` names them. */
export const ESP32_SECRET_PATHS: string[][] = [["esp32", "wifi", "*", "password"], ["usbLinks", "*", "halow", "password"]];

/** Calls [fn] on each of these secrets in [config] and puts its answer there (in place); `key` names the entry it belongs to. */
export function mapEsp32Secrets(config: Json, fn: (value: unknown, key: string) => unknown): void {
  const esp32 = config["esp32"];
  for (const w of isObj(esp32) ? objects(esp32["wifi"]) : []) if ("password" in w) w["password"] = fn(w["password"], `wifi:${String(w["ssid"])}`);
  for (const l of objects(config["usbLinks"])) {
    const h = l["halow"];
    if (isObj(h) && "password" in h) h["password"] = fn(h["password"], `halow:${String(l["id"])}`);
  }
}

/** Masks them in [config], in place ("" stays: no password). */
export function maskEsp32Secrets(config: Json): void {
  mapEsp32Secrets(config, (v) => (typeof v === "string" && v !== "" ? SECRET_MASK : v));
}

/** Puts the values of [prev] where [config] has the mask, in place; one that isn't stored becomes "". */
export function unmaskEsp32Secrets(config: Json, prev: Json): void {
  const old = new Map<string, unknown>();
  mapEsp32Secrets(structuredClone(prev), (v, key) => (old.set(key, v), v));
  mapEsp32Secrets(config, (v, key) => (v === SECRET_MASK ? old.get(key) ?? "" : v));
}
