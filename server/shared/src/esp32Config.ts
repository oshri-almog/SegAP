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
import { validatePassword, validateSsid } from "./segapConfig.js";
import { broadcastOf, inSubnet, isPublic, networkCidr, networkOf, normalizeMac, overlaps, parseIpv4 } from "./segapIpv4.js";
import { CAP_CARRIERS, CAP_ESP32, CAP_GPS, CAP_INSTALL, CAP_MQTT, CAP_MULTINET, CAP_RADIO_5G, CAP_RTL433, CAP_STORAGE, CAP_TS_ROUTES, CAP_UPGRADE } from "./protocol.js";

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
/** Who installs new releases by itself: nobody, the device (it asks GitHub), the management server (services/autoupdate.ts). */
export const UPDATE_AUTO = ["off", "github", "server"] as const;
export type UpdateAuto = (typeof UPDATE_AUTO)[number];
/** The local time in which an automatic install may start; `to` before `from`: past midnight. */
export interface UpdateWindow { from: string; to: string }
/** A time of day, "02:30". */
export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** An MQTT topic as the device takes it: letters, digits, - _ /, not "/" at its ends (so no # or + either). */
export const MQTT_TOPIC_RE = /^[A-Za-z0-9_-]([A-Za-z0-9_/-]*[A-Za-z0-9_-])?$/;
/** A broker's name or address as the device takes it: letters, digits, - _ ., not "." or "-" first, not "." last, no "..". */
export const MQTT_HOST_RE = /^(?![.-])(?!.*\.\.)[A-Za-z0-9_.-]*[A-Za-z0-9_-]$/;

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
  /** The MQTT client (cap `mqtt`): one broker, Home Assistant discovery. */
  mqtt: z.looseObject({
    enabled: z.boolean().optional(),
    /** A name or address; a name that is a peer of the device's tailnet is also looked up among its Tailscale peers. */
    host: z.string().max(64).optional(),
    /** 0: 1883, or 8883 with `tls`. */
    port: num(0, 65_535).optional(),
    /** The broker's certificate is checked against ESP-IDF's certificate bundle. */
    tls: z.boolean().optional(),
    username: z.string().max(64).optional(),
    /** Masked; the device keeps it to itself (like `wifi[].password`). */
    password: z.string().max(64).optional(),
    /** "": the device's name. */
    clientId: z.string().max(64).optional(),
    /** The base topic (MQTT_TOPIC_RE). */
    topic: z.string().max(64).optional(),
    /** Home Assistant MQTT discovery. */
    discovery: z.boolean().optional(),
    discoveryPrefix: z.string().max(32).optional(),
    /** The position for a Home Assistant device_tracker: only while `gps.share` is on, rounded as `gps.precisionM` says. */
    location: z.boolean().optional(),
    /** The firmware's command topics below `<topic>/<device>/` are subscribed: whoever may write to the broker can then act on the device. */
    commands: z.boolean().optional(),
  }).nullable().optional(),
  /** The rtl433 app's own settings (cap `rtl433`). */
  rtl433: z.looseObject({
    mqtt: z.looseObject({
      /** Each decoded message. */
      events: z.boolean().optional(),
      /** Also a summary of signals that didn't decode. */
      undecoded: z.boolean().optional(),
      /** Home Assistant entities for decoded sensors (needs `mqtt.discovery`). */
      discovery: z.boolean().optional(),
      /** A sensor gets entities once it was heard this often within 30 minutes. */
      minSeen: num(1, 10).optional(),
      /** At most this many discovered sensors; the one heard longest ago gives way. */
      maxDevices: num(1, 200).optional(),
    }).nullable().optional(),
  }).nullable().optional(),
  /** Firmware updates. */
  update: z.looseObject({
    auto: z.enum(UPDATE_AUTO).optional(),
    /** How often the device asks GitHub (auto "github"). */
    checkH: num(1, 168).optional(),
    /** null: any time. */
    window: z.looseObject({ from: z.string().regex(HHMM_RE), to: z.string().regex(HHMM_RE) }).nullable().optional(),
    /** Pre-releases count too. */
    pre: z.boolean().optional(),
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
  mqtt: {
    enabled: false, host: "", port: 0, tls: false, username: "", password: "", clientId: "", topic: "segap", discovery: true,
    discoveryPrefix: "homeassistant", location: false, commands: false,
  },
  rtl433: { mqtt: { events: true, undecoded: false, discovery: true, minSeen: 2, maxDevices: 50 } },
  update: { auto: "off" as UpdateAuto, checkH: 24, window: null as UpdateWindow | null, pre: false },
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
  /** It has the MQTT client (`esp32.mqtt`). */
  mqtt: boolean;
  /** It runs the rtl433 app (`esp32.rtl433`). */
  rtl433: boolean;
  /** It upgrades itself from a release (`segapd.upgrade`): the Software card, and `esp32.update.auto` "server". */
  upgrade: boolean;
}

/** [chip]: of its own radio, as its telemetry names it. null: not an ESP32 device. */
export function esp32BoardOf(caps: readonly string[], chip: string | null = null): Esp32Board | null {
  if (!caps.includes(CAP_ESP32)) return null;
  return {
    kind: "esp32", carriers: caps.includes(CAP_CARRIERS), multinet: caps.includes(CAP_MULTINET), routes: caps.includes(CAP_TS_ROUTES),
    bands: caps.includes(CAP_RADIO_5G) ? ["2g", "5g"] : ["2g"], chip, gps: caps.includes(CAP_GPS), storage: caps.includes(CAP_STORAGE),
    remote: caps.includes(CAP_INSTALL), mqtt: caps.includes(CAP_MQTT), rtl433: caps.includes(CAP_RTL433), upgrade: caps.includes(CAP_UPGRADE),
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
  carrierOff: (n: string, x: string) => `${n}: ${x} is switched off: choose "Access point" or "Mesh gateway" for it, or take it out`,
  exitNode: (n: string) => `${n}: this device can't use an exit node`,
  clientOnly: (n: string, l: string, board: string) => `${n}: ${l} can't be an access point: ${board} has HaLow client only`,
  sameSsid: (a: string, b: string) => `${a} and ${b} have the same Wi-Fi name on different radios: give one of them its own`,
  reachGone: (n: string) => `${n}: allowed to reach a network that no longer exists`,
  groupUplink: (n: string, x: string) => `${n}: '${x}' is not an uplink of this device`,
  groupUplinkLink: (n: string, l: string) => `${n}: the USB link ${l} is not an internet source`,
  seeEachOther: (n: string, x: string) => `${n}: devices on ${x} can always reach each other - switch "Devices see each other" on`,
  oneOnRadio: (a: string, b: string) => `${a} and ${b} are both on this device's own radio: it carries one network (several come with version 0.3.1)`,
  multiNeedsWpa2: () => "Several networks on the own radio need WPA2",
  boardWpa2: (n: string, x: string) => `${n}: RC32 boards can do WPA2 only: set security to WPA2 + WPA3, or take ${x} out`,

  noBand5: (chip: string) => `The own radio${chip ? ` (${chip})` : ""} has 2.4 GHz only`,
  no5g: (country: string) => `5 GHz is not allowed for a hotspot in ${country}`,
  not5g: (c: number) => `Channel ${c} is not a 5 GHz channel`,
  channel24Country: (c: number) => `Channel ${c} needs a country that allows it (esp32.country)`,
  hotspotIsJoined: (ssid: string) => `The hotspot can't have the name of a Wi-Fi network this device joins (${ssid})`,
  oneBand: () => "The own radio serves one band at a time",
  radarChannel: (c: number) => `Channel ${c} is reserved for radar: this device may not open a hotspot on it`,
  channelCountry: (c: number, country: string) => `Channel ${c} is not allowed in ${country}`,
  channelNeedsCountry: () => "Channels 149 to 165 (5.8 GHz) need a country: choose it first",
  width5: () => "5 GHz width must be 20 or 40",
  radioName: (profile: string, x: string) => `${p(profile)}'${x}' is not a HaLow board's radio`,
  radioChannel: (profile: string, x: string) => `${p(profile)}channel of ${x} must be 1-11, or 0 for automatic`,
  maxClients: () => "Max devices must be 1-10",

  linkTailscale: (l: string) => `${l}: devices behind the RC32 can only use this device's Tailscale while this device is its router`,
  halowMode: (l: string) => `${l}: HaLow mode must be off, ap, sta, mesh_gw or mesh_point`,
  halowGivesInternet: (l: string, mode: "client" | "mesh point") =>
    `${l}: as a HaLow ${mode} the board gives internet to this device: change the direction first`,
  halowGetsInternet: (l: string, mode: "access point" | "mesh gateway") =>
    `${l}: as a HaLow ${mode} the board gets its internet from this device: change the direction first`,
  sameMesh: (a: string, b: string) => `${a} and ${b} are gateways of the same mesh: give them different mesh names`,
  meshLoop: (a: string, b: string) => `${a} and ${b} are gateway and point of the same mesh: that is a loop, use another mesh name`,
  halowName: (l: string, text: string) => `${l}: HaLow name: ${text}`,
  halowPassword: (l: string, text: string) => `${l}: HaLow password: ${text}`,
  halowPasswordMissing: (l: string) => `${l}: HaLow password is missing: type it, or switch "open network" on`,
  linkRegion: (l: string) => `${l}: HaLow region must be two capital letters`,
  halowWidth: (l: string) => `${l}: HaLow width must be 1, 2, 4 or 8 MHz`,
  halowChannel: (l: string) => `${l}: HaLow channel must be 1-255, or 0 for automatic`,
  halowPower: (l: string) => `${l}: HaLow power must be 1-30 dBm, or 0 to leave it`,
  halowStations: (l: string) => `${l}: HaLow devices must be 1-8, or 0 to leave it`,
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
  probeHosts: () => "Uplinks: at most 2 addresses for the internet check",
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
  mqttHost: () => "MQTT: type the broker's name or address",
  mqttHostBad: (x: string) => `MQTT: '${cutBytes(x, 48)}' is not a name or an address`,
  /** what: "the broker's name", "the user name", "the password", "the client id". */
  mqttLong: (what: string, n: number) => `MQTT: ${what} is longer than ${n} characters`,
  mqttPort: () => "MQTT: port must be 0-65535",
  mqttTopic: () => "MQTT: the topic must be 1-64 letters, digits, - _ or /, and can't begin or end with /",
  mqttPrefix: () => "MQTT: the discovery prefix must be 1-32 letters, digits, - _ or /, and can't begin or end with /",
  rtl433MinSeen: () => "MQTT: minSeen must be 1-10",
  rtl433MaxDevices: () => "MQTT: maxDevices must be 1-200",
  /** A warning, not a refusal. */
  mqttNoShare: () => "MQTT: the position isn't published while \"Share my position\" is off",
  updateAuto: () => "Updates: auto must be off, github or server",
  updateCheckH: () => "Updates: checkH must be 1-168 hours",
  updateWindow: () => "Updates: the window needs from and to as times like 02:00",
  updateWindowSame: () => "Updates: the window's from and to can't be the same",
} as const;

/** How a radio, port or uplink is called in a text ("Wi-Fi of RC32 A"). */
export function carrierLabel(config: Json, name: string): string {
  const own: Record<string, string> = {
    radio0: "this device's own radio", wifi: "the Wi-Fi uplink", usb: "the HaLow boards", eth: "Ethernet", usbeth: "the USB Ethernet adapter", usbport: "the main USB port",
  };
  if (own[name]) return own[name];
  const c = parseCarrier(name);
  const id = c?.linkId ?? uplinkName(name)?.slice(4) ?? null;
  const l = objects(config["usbLinks"]).find((x) => x["id"] === id);
  const link = l ? nameOf(l) : id ?? name;
  return c ? `${c.kind === "halow" ? "HaLow" : "Wi-Fi"} of ${link}` : link;
}

const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);
const int = (v: unknown, d: number): number => (typeof v === "number" ? v : d);
const nameOf = (o: Json): string => str(o["name"]).trim() || str(o["id"]) || "?";
const isOn = (o: Json): boolean => o["enabled"] !== false;
const isRouterOf = (l: Json | undefined): boolean => l?.["mode"] === "PHONE_ROUTER";
const isSource = (l: Json): boolean => !isRouterOf(l) && l["internetSource"] === true;
const isRadio = (x: string): boolean => x === "radio0" || x.includes(":");

/** Whether an ESP32 device sets key [path] of a board's configuration itself ([parts]: its `owns`, "wifi" or "wan.ifs.usb"). */
export const ownsPath = (parts: readonly string[], path: string): boolean => parts.some((x) => path === x || path.startsWith(`${x}.`));

/** A network's radios and ports that exist (one whose link is gone is left out, as the device does). */
function carriersHere(config: Json, g: Json): string[] {
  const ids = new Set(objects(config["usbLinks"]).map((l) => l["id"]));
  return carriersOf(g).filter((x) => {
    const c = parseCarrier(x);
    return !!c && (c.linkId === null || ids.has(c.linkId));
  });
}

/** Two networks are on two different radios, not only together on one. */
function onTwoRadios(a: string[], b: string[]): boolean {
  const x = new Set(a.filter(isRadio));
  const y = new Set(b.filter(isRadio));
  return x.size > 0 && y.size > 0 && !(x.size === 1 && y.size === 1 && [...x][0] === [...y][0]);
}

/** A text cut to [max] bytes of UTF-8, never inside a character. */
function cutBytes(text: string, max: number): string {
  let out = "";
  let n = 0;
  for (const ch of text) {
    n += new TextEncoder().encode(ch).length;
    if (n > max) break;
    out += ch;
  }
  return out;
}

/**
 * Each network's Wi-Fi name by id, as the device has them after a save: its own, else the profile's; a network that
 * names its radios and would share the plain name with an earlier one on another radio gets "<plain> <its name>".
 */
export function wifiNames(config: Json): Map<string, string> {
  const plain = str(config["ssid"]);
  const groups = objects(config["groups"]);
  const out = new Map<string, string>();
  const names: string[] = [];
  groups.forEach((g, i) => {
    let name = str(g["ssid"]) || plain;
    if (!str(g["ssid"]) && Array.isArray(g["on"]) && str(g["name"]).trim()
      && groups.slice(0, i).some((o, k) => names[k] === plain && onTwoRadios(carriersHere(config, o), carriersHere(config, g)))) {
      name = cutBytes(`${plain} ${str(g["name"])}`, 32);
    }
    names.push(name);
    out.set(str(g["id"]), name);
  });
  return out;
}

/** 5 GHz channels that need no radar watch, by what a country allows (ESP-IDF's table; not listed: all of them). */
const CHANNELS_5G_LOW = [36, 40, 44, 48];
const CHANNELS_5G_HIGH = [149, 153, 157, 161, 165];
const ONLY_LOW = new Set(("AF AI AN AW AZ BL BT BW BY DZ EG ET FO GE GF GI GL GP IM IR JP KE KH KW LS MA MF MQ MR MW NA OM PF PM QA RE RS "
  + "SA SM SR SX SY TD TN TR TZ UZ VA VC WF WS YT ZA ZW").split(" "));
const ONLY_HIGH = new Set("BD BO BZ EC NG PK".split(" "));
const NOT_165 = new Set("ID KN KP LC".split(" "));
const NO_5G = new Set("AM BH TG YE".split(" "));
/** The 5 GHz channels a hotspot may use in [country] ("": not set). */
export function channels5g(country: string): number[] {
  if (NO_5G.has(country)) return [];
  if (!country || ONLY_LOW.has(country)) return CHANNELS_5G_LOW;
  if (ONLY_HIGH.has(country)) return CHANNELS_5G_HIGH;
  return [...CHANNELS_5G_LOW, ...CHANNELS_5G_HIGH.filter((c) => c !== 165 || !NOT_165.has(country))];
}

const GPS_BAUDS = [0, 4800, 9600, 19_200, 38_400, 57_600, 115_200, 230_400, 460_800, 921_600];
const RADIO_POWERS = [0, 17, 14, 11, 8, 5];
const REGION_RE = /^[A-Z]{2}$/;
const hidden = (v: unknown) => v === SECRET_MASK;

/**
 * What the device would refuse in [config], in its own words (ESP32_TEXTS; esp32/components/segap/CONFIG.md), beside what
 * segapConfig.ts checks for every device (allProblems with these facts has both). What only the device knows it says itself:
 * its free pins, a password it keeps.
 */
export function esp32Problems(config: Json, facts: Esp32Facts = ESP32_FACTS_UNKNOWN): string[] {
  const T = ESP32_TEXTS;
  const out: string[] = [];
  const groups = objects(config["groups"]);
  const links = objects(config["usbLinks"]);
  const esp = isObj(config["esp32"]) ? config["esp32"] : {};
  const sub = (k: string): Json => (isObj(esp[k]) ? esp[k] : {});
  const link = (id: string | null) => links.find((l) => l["id"] === id);
  const label = (x: string) => carrierLabel(config, x);
  const uplinks = Array.isArray(esp["uplinks"]) ? strings(esp["uplinks"]) : ESP32_DEFAULTS.uplinks;
  const isUplink = (port: string) => uplinks.includes(port);
  const networkOn = (x: string) => groups.find((g) => isOn(g) && carriersHere(config, g).includes(x));
  /** null: fine; else the link isn't a source, or the name is none at all. */
  const uplinkWhy = (name: string): { link: Json } | "unknown" | null => {
    const n = uplinkName(name);
    if (!n) return "unknown";
    if (!n.startsWith("usb:")) return null;
    const l = link(n.slice(4));
    return !l ? "unknown" : isSource(l) ? null : { link: l };
  };

  /* the own radio */
  const country = str(esp["country"]);
  const security = str(esp["security"], ESP32_DEFAULTS.security);
  const channel = int(config["channel"], 6);
  if (channel > 11 && channel <= 13 && ["", "US", "CA"].includes(country)) out.push(T.channel24Country(channel));
  const bands = Array.isArray(config["bands"]) ? strings(config["bands"]) : config["band5"] === true ? ["5g"] : ["2g"];
  if (bands.includes("2g") && bands.includes("5g")) out.push(T.oneBand());
  else if (bands.includes("5g")) {
    const ok = channels5g(country);
    const c5 = int(config["channel5"], 0);
    if (!facts.bands.includes("5g")) out.push(T.noBand5(facts.chip ?? ""));
    if (![0, 20, 40].includes(int(config["width5"], 0))) out.push(T.width5());
    if (!ok.length) out.push(T.no5g(country));
    else if (c5 && !ok.includes(c5)) {
      out.push(c5 >= 52 && c5 <= 144 ? T.radarChannel(c5) : country ? T.channelCountry(c5, country)
        : CHANNELS_5G_HIGH.includes(c5) ? T.channelNeedsCountry() : T.not5g(c5));
    }
  }
  const joins = objects(esp["wifi"]).map((w) => str(w["ssid"]));
  if (joins.includes(str(config["ssid"])) && str(config["ssid"])) out.push(T.hotspotIsJoined(str(config["ssid"])));

  /* networks */
  const names = wifiNames(config);
  for (const g of groups) {
    const n = nameOf(g);
    const ssid = str(g["ssid"]);
    if (ssid) {
      const why = validateSsid(ssid);
      if (why) out.push(`${n}: ${why}`);
      else if (joins.includes(ssid)) out.push(T.hotspotIsJoined(ssid));
    }
    if (!isOn(g)) continue;
    const seen = new Set<string>();
    const on = carriersOf(g);
    for (const x of on) {
      const c = parseCarrier(x);
      if (!c) {
        out.push(T.notCarrier(n, x));
        continue;
      }
      const l = link(c.linkId);
      if (c.linkId !== null && !l) continue; // its link is gone: left out
      if (seen.has(x)) out.push(T.carrierTwice(n, label(x)));
      seen.add(x);
      if (isPort(x) && isUplink(x)) out.push(T.carrierIsUplink(n, label(x)));
      if (!l) continue;
      if (!isRouterOf(l)) out.push(T.carrierDirection(n, label(x), nameOf(l)));
      else if (c.kind === "halow") {
        const b = facts.boards.find((v) => v.serial === str(l["serial"]));
        if (b && !b.halowAp) out.push(T.clientOnly(n, nameOf(l), b.wifi ? "this board" : "this XIAO"));
        if (isObj(l["halow"]) && l["halow"]["mode"] === "off") out.push(T.carrierOff(n, label(x)));
      }
      if (c.kind === "wifi" && security === "wpa3") out.push(T.boardWpa2(n, label(x)));
    }
    if (g["devicesSeeEachOther"] === false) {
      for (const x of seen) if (isRadio(x) && !(x === "radio0" && facts.isolate)) out.push(T.seeEachOther(n, label(x)));
    }
    if (str(g["exitNodeIp"]).trim()) out.push(T.exitNode(n));
    const up = str(g["uplink"]);
    if (up && up !== "auto") {
      const why = uplinkWhy(up);
      if (why === "unknown") out.push(T.groupUplink(n, up));
      else if (why) out.push(T.groupUplinkLink(n, nameOf(why.link)));
      else if (isPort(up) && networkOn(up)) out.push(`${T.groupUplink(n, up)}: a network is on it`);
    }
  }
  const active = groups.filter(isOn);
  active.forEach((a, i) => {
    for (const b of active.slice(i + 1)) {
      const x = carriersHere(config, a);
      const y = carriersHere(config, b);
      for (const c of x) if (c !== "radio0" && y.includes(c)) out.push(T.carrierShared(nameOf(a), nameOf(b), label(c)));
      if (x.includes("radio0") && y.includes("radio0")) {
        if (facts.nets < 2) out.push(T.oneOnRadio(nameOf(a), nameOf(b)));
        else if (security !== "wpa2") out.push(T.multiNeedsWpa2());
      }
      if (onTwoRadios(x, y) && names.get(str(a["id"])) === names.get(str(b["id"]))) out.push(T.sameSsid(nameOf(a), nameOf(b)));
    }
  });
  for (const l of objects(config["staticLeases"])) {
    const g = groups.find((x) => x["id"] === l["groupId"]);
    if (!g || !isOn(g)) continue;
    const on = carriersHere(config, g);
    if (on.length && !on.some((x) => !x.includes(":"))) out.push(T.leaseBoardsOnly(str(l["mac"]), nameOf(g)));
  }
  if (objects(config["staticLeases"]).length > MAX_STATIC_LEASES) out.push(`At most ${MAX_STATIC_LEASES} fixed IPs`);

  /* profiles: the boards' radios */
  for (const pr of objects(config["profiles"])) {
    for (const [x, v] of Object.entries(isObj(pr["radios"]) ? pr["radios"] : {})) {
      const c = parseCarrier(x);
      if (c?.kind !== "wifi") {
        out.push(T.radioName(nameOf(pr), x));
        continue;
      }
      if (!link(c.linkId) || !isObj(v)) continue;
      const ch = int(v["channel"], 0);
      if (ch < 0 || ch > 11) out.push(T.radioChannel(nameOf(pr), label(x)));
      if (!RADIO_POWERS.includes(int(v["txPower"], 0))) out.push(`${p(nameOf(pr))}Transmit power ${int(v["txPower"], 0)} dBm isn't one of the choices`);
      const max = int(v["maxClients"], 10);
      if (max < 1 || max > 10) out.push(p(nameOf(pr)) + T.maxClients());
    }
  }

  /* links: direction and HaLow */
  links.forEach((l, i) => {
    const n = nameOf(l);
    if (l["tailscale"] === true && !isRouterOf(l)) out.push(T.linkTailscale(n));
    const h = l["halow"];
    if (!isObj(h)) return;
    const mode = str(h["mode"]);
    if (!(LINK_HALOW_MODES as readonly string[]).includes(mode)) {
      out.push(T.halowMode(n));
      return;
    }
    const ours = mode === "ap" || mode === "mesh_gw";
    if (mode !== "off") {
      if (isRouterOf(l) && !ours) out.push(T.halowGivesInternet(n, mode === "sta" ? "client" : "mesh point"));
      if (!isRouterOf(l) && ours) out.push(T.halowGetsInternet(n, mode === "ap" ? "access point" : "mesh gateway"));
      // an access point takes name and password from its network; while it has none, the device leaves its HaLow off and says so
      const ssidWhy = str(h["ssid"]) || !ours ? validateSsid(str(h["ssid"])) : null;
      if (ssidWhy) out.push(T.halowName(n, ssidWhy));
      const pw = str(h["password"]);
      if (h["open"] !== true && !hidden(pw)) {
        const pwWhy = pw ? validatePassword(pw) : null;
        if (pwWhy) out.push(T.halowPassword(n, pwWhy));
        else if (!pw && !ours) out.push(T.halowPasswordMissing(n));
      }
    }
    if (str(h["region"]) && !REGION_RE.test(str(h["region"]))) out.push(T.linkRegion(n));
    if (![0, ...HALOW_WIDTHS].includes(int(h["bw"], 0))) out.push(T.halowWidth(n));
    for (const [k, max, text] of [["channel", 255, T.halowChannel], ["txPower", 30, T.halowPower], ["maxStations", 8, T.halowStations]] as const) {
      const v = int(h[k], 0);
      if (v < 0 || v > max) out.push(text(n));
    }
    for (const b of strings(h["bases"])) if (!normalizeMac(b)) out.push(T.bssid(n, b));
    if (strings(h["bases"]).length > MAX_HALOW_BASES) out.push(`${n}: at most ${MAX_HALOW_BASES} HaLow addresses (BSSID)`);
    if (!mode.startsWith("mesh_") || !isOn(l) || !str(h["ssid"])) return;
    for (const o of links.slice(i + 1)) {
      const k = isObj(o["halow"]) ? o["halow"] : {};
      if (!str(k["mode"]).startsWith("mesh_") || k["ssid"] !== h["ssid"] || !isOn(o)) continue;
      if (k["mode"] !== mode) out.push(T.meshLoop(n, nameOf(o)));
      else if (mode === "mesh_gw") out.push(T.sameMesh(n, nameOf(o)));
    }
  });

  /* esp32: uplinks */
  if (!uplinks.length) out.push(T.uplinkNone());
  const named = new Set<string>();
  for (const u of uplinks) {
    const why = uplinkWhy(u);
    if (why === "unknown") {
      out.push(T.uplink(u));
      continue;
    }
    if (why) out.push(T.uplinkLink(nameOf(why.link)));
    if (named.has(uplinkName(u)!)) out.push(T.uplinkTwice(u));
    named.add(uplinkName(u)!);
  }
  const back = int(esp["uplinkFailbackS"], 60);
  if (back < 0 || back > 3600) out.push(T.failback());
  for (const [x, v] of Object.entries(sub("uplinkCheck"))) {
    if (v === null) continue;
    if (!uplinkName(x)) out.push(T.uplink(x));
    else if (v !== "internet" && v !== "gateway") out.push(T.uplinkCheck(x));
  }
  const probe = sub("uplinkProbe");
  for (const h of strings(probe["hosts"])) {
    const ip = parseIpv4(h);
    if (ip === null || !isPublic(ip)) out.push(T.probeHost(h));
  }
  if (strings(probe["hosts"]).length > 2) out.push(T.probeHosts());
  for (const [k, d, a, b] of [["everyS", 5, 2, 10], ["failN", 3, 1, 10], ["okN", 2, 1, 10]] as const) {
    const v = int(probe[k], d);
    if (v < a || v > b) out.push(T.probeRange(k, a, b));
  }
  if (joins.length > MAX_ESP32_WIFI) out.push(`At most ${MAX_ESP32_WIFI} Wi-Fi networks to join`);
  objects(esp["wifi"]).forEach((w, i) => {
    const ssid = str(w["ssid"]);
    const why = validateSsid(ssid);
    if (why) {
      out.push(`Wi-Fi to join: ${why}`);
      return;
    }
    if (joins.indexOf(ssid) < i) out.push(`Wi-Fi to join: ${ssid} is named twice`);
    const pw = str(w["password"], SECRET_MASK);
    const pwWhy = !pw || hidden(pw) || /^[0-9a-fA-F]{64}$/.test(pw) ? null : validatePassword(pw);
    if (pwWhy) out.push(`Wi-Fi ${ssid}: ${pwWhy}`);
  });
  if (country && !REGION_RE.test(country)) out.push("Country must be two capital letters, like DE");
  if (!(ESP32_SECURITIES as readonly string[]).includes(security)) out.push("Hotspot security must be wpa2, wpa2wpa3 or wpa3");
  if (str(esp["halowRegion"]) && !REGION_RE.test(str(esp["halowRegion"]))) out.push(T.halowRegion());

  /* esp32: ports */
  const address = (key: string, port: string, title: string) => {
    const a = sub(key)["address"];
    if (!isObj(a) || !isUplink(port)) return;
    const say = (t: string) => out.push(T.portAddress(title, t));
    const ip = parseIpv4(str(a["ip"]));
    const gw = parseIpv4(str(a["gateway"]));
    const prefix = int(a["prefix"], 24);
    const sizeOk = prefix >= 8 && prefix <= 30;
    if (!sizeOk) say("Prefix must be between /8 and /30");
    if (ip === null) say("IP address is not a valid IPv4 address");
    if (gw === null) say("Gateway is not a valid IPv4 address");
    for (const k of ["dns1", "dns2"] as const) if (str(a[k]) && parseIpv4(str(a[k])) === null) say(`DNS ${k.slice(3)} is not a valid IPv4 address`);
    if (!sizeOk || ip === null || gw === null) return;
    const cidr = networkCidr(str(a["ip"]), prefix);
    if (ip === networkOf(ip, prefix) || ip === broadcastOf(ip, prefix)) say("IP address can't be the network or broadcast address");
    if (!inSubnet(gw, ip, prefix)) say(`Gateway must be inside ${cidr}`);
    else if (gw === ip) say("Gateway can't be this device's own address");
    for (const g of groups) {
      const ga = parseIpv4(str(g["gateway"]));
      if (ga !== null && overlaps(ip, prefix, ga, int(g["prefix"], 24))) say(`subnet ${cidr} overlaps ${nameOf(g)}`);
    }
  };
  address("eth", "eth", "Ethernet");
  address("usbeth", "usbeth", "USB Ethernet");
  address("usbPort", "usbport", "USB port");
  const pins: { gpio: number; by: string }[] = [];
  const pin = (v: unknown, by: string, text: (g: number, why: string) => string) => {
    if (typeof v !== "number" || v === -1) return;
    if (v < 0 || v > 54) out.push(text(v, "there is no such pin"));
    else if (pins.some((x) => x.gpio === v)) out.push(T.pinTwice(v, pins.find((x) => x.gpio === v)!.by, by));
    else pins.push({ gpio: v, by });
  };
  const module = sub("eth")["module"];
  if (module !== undefined && module !== null && !(ETH_MODULES as readonly unknown[]).includes(module)) out.push(T.ethModule(String(module)));
  else if (typeof module === "string" && module !== "none" && module !== "rmii") {
    const set = isObj(sub("eth")["pins"]) ? (sub("eth")["pins"] as Json) : {};
    for (const k of ETH_PINS) {
      if (set[k] === -1 && k !== "int" && k !== "rst") out.push(`Ethernet: the module needs a pin for ${k}`);
      pin(set[k], "Ethernet", T.ethPin);
    }
  }
  const mac = str(sub("usbeth")["mac"]);
  if (mac && !normalizeMac(mac)) out.push(T.usbethMac(mac));
  const use = str(sub("usbPort")["use"], "console");
  if (!(USB_PORT_USES as readonly string[]).includes(use)) out.push(T.usbPortUse());
  else {
    if (use !== "console" && !facts.usbMain) out.push(T.usbPortCant());
    if (use !== "network") {
      const g = networkOn("usbport");
      if (g) out.push(T.usbPortNeeded(nameOf(g)));
      if (isUplink("usbport")) out.push("USB port: the uplinks need it as a network port");
    }
  }

  /* esp32: GPS and card */
  const gps = sub("gps");
  const gpsMode = str(gps["mode"], "off");
  if (!(GPS_MODES as readonly string[]).includes(gpsMode)) out.push(T.gpsMode());
  if (gpsMode === "uart") {
    if (int(gps["rx"], -1) === -1) out.push("GPS: choose the pin that the receiver's TX line is on (rx)");
    pin(gps["rx"], "GPS", T.gpsPin);
    pin(gps["tx"], "GPS", T.gpsPin);
  }
  if (!GPS_BAUDS.includes(int(gps["baud"], 0))) out.push(T.gpsBaud(int(gps["baud"], 0)));
  if (!(GPS_PRECISIONS as readonly number[]).includes(int(gps["precisionM"], 0))) out.push(T.gpsPrecision());
  if (!["gps", "fixed"].includes(str(gps["prefer"], "gps"))) out.push(T.gpsPrefer());
  const days = int(sub("storage")["logDays"], 30);
  if (days < 1 || days > 365) out.push(T.logDays());
  out.push(...esp32MqttProblems(config), ...esp32UpdateProblems(config));
  return [...new Set(out)];
}

const utf8 = (s: string) => new TextEncoder().encode(s).length;

/** Characters as the device counts them (code points). */
const runes = (s: string) => [...s].length;

/** What the device would refuse of `esp32.mqtt` and `esp32.rtl433.mqtt` (part of esp32Problems; the editor shows them in its section). */
export function esp32MqttProblems(config: Json): string[] {
  const T = ESP32_TEXTS;
  const out: string[] = [];
  const esp = isObj(config["esp32"]) ? config["esp32"] : {};
  const m = isObj(esp["mqtt"]) ? esp["mqtt"] : {};
  const d = ESP32_DEFAULTS.mqtt;
  const host = str(m["host"]);
  if (!host) {
    if (m["enabled"] === true) out.push(T.mqttHost());
  } else if (utf8(host) > 64) out.push(T.mqttLong("the broker's name", 64));
  else if (!MQTT_HOST_RE.test(host)) out.push(T.mqttHostBad(host));
  const port = int(m["port"], 0);
  if (port < 0 || port > 65_535) out.push(T.mqttPort());
  if (runes(str(m["username"])) > 64) out.push(T.mqttLong("the user name", 64));
  // the one it keeps, or none: what only the device knows it says itself
  const pw = str(m["password"]);
  if (!hidden(pw) && runes(pw) > 64) out.push(T.mqttLong("the password", 64));
  if (runes(str(m["clientId"])) > 64) out.push(T.mqttLong("the client id", 64));
  const topic = str(m["topic"], d.topic);
  if (utf8(topic) > 64 || !MQTT_TOPIC_RE.test(topic)) out.push(T.mqttTopic());
  const prefix = str(m["discoveryPrefix"], d.discoveryPrefix);
  if (utf8(prefix) > 32 || !MQTT_TOPIC_RE.test(prefix)) out.push(T.mqttPrefix());
  const r = isObj(esp["rtl433"]) && isObj(esp["rtl433"]["mqtt"]) ? (esp["rtl433"]["mqtt"] as Json) : {};
  const seen = int(r["minSeen"], 2);
  if (seen < 1 || seen > 10) out.push(T.rtl433MinSeen());
  const most = int(r["maxDevices"], 50);
  if (most < 1 || most > 200) out.push(T.rtl433MaxDevices());
  return out;
}

/** What the device would refuse of `esp32.update` (part of esp32Problems). */
export function esp32UpdateProblems(config: Json): string[] {
  const T = ESP32_TEXTS;
  const out: string[] = [];
  const esp = isObj(config["esp32"]) ? config["esp32"] : {};
  const u = isObj(esp["update"]) ? esp["update"] : {};
  if (!(UPDATE_AUTO as readonly string[]).includes(str(u["auto"], "off"))) out.push(T.updateAuto());
  const h = int(u["checkH"], 24);
  if (h < 1 || h > 168) out.push(T.updateCheckH());
  const w = u["window"];
  if (w === null || w === undefined) return out;
  const clock = (v: unknown) => (typeof v === "string" && HHMM_RE.test(v) ? v : null);
  const [from, to] = isObj(w) ? [clock(w["from"]), clock(w["to"])] : [null, null];
  if (from === null || to === null) out.push(T.updateWindow());
  else if (from === to) out.push(T.updateWindowSame());
  return out;
}

/** Not errors: networks that are on no radio or port, or named a board's link that is gone; a position for MQTT that isn't shared. */
export function esp32Warnings(config: Json): string[] {
  const out: string[] = [];
  const ids = new Set(objects(config["usbLinks"]).map((l) => l["id"]));
  for (const g of objects(config["groups"])) {
    if (!isOn(g)) continue;
    for (const x of carriersOf(g)) {
      const c = parseCarrier(x);
      if (c?.linkId && !ids.has(c.linkId)) out.push(`${nameOf(g)}: the USB link of '${x}' no longer exists, so the network isn't on that board`);
    }
    if (!carriersHere(config, g).length) out.push(`${nameOf(g)} is on no radio or port: choose one under "Radios and ports"`);
  }
  const esp = isObj(config["esp32"]) ? config["esp32"] : {};
  const m = isObj(esp["mqtt"]) ? esp["mqtt"] : {};
  if (m["enabled"] === true && m["location"] === true && isObj(esp["gps"]) && esp["gps"]["share"] === false) out.push(ESP32_TEXTS.mqttNoShare());
  return out;
}

/**
 * The facts for esp32Problems from what the server and the page know of a device: its abilities (esp32BoardOf) and its last
 * report's boards (`rc32[].status.sys.caps`). A board that hasn't reported its caps isn't in it.
 */
export function esp32FactsOf(board: Pick<Esp32Board, "bands" | "chip" | "multinet"> | null, rc32: readonly { serial?: string | null; status?: unknown }[] = []): Esp32Facts {
  const boards = rc32.flatMap((r) => {
    const sys = isObj(r.status) ? r.status["sys"] : undefined;
    const caps = isObj(sys) ? sys["caps"] : undefined;
    if (!r.serial || !isObj(caps)) return [];
    const modes = strings(caps["halow_modes"]);
    const wifi = caps["wifi"] !== false;
    // firmware that doesn't list its HaLow modes: the boards without Wi-Fi (XIAO) are clients only
    const ap = modes.length ? modes.includes("ap") : wifi;
    return [{ serial: r.serial.toUpperCase(), wifi, halowAp: ap, mesh: modes.length ? modes.some((m) => m.startsWith("mesh")) : ap, client: modes.length ? modes.includes("sta") : true }];
  });
  return { ...ESP32_FACTS_UNKNOWN, ...(board ? { bands: board.bands, chip: board.chip, nets: board.multinet ? 8 : 1, isolate: board.multinet } : {}), boards };
}

/* ---------------------------------------------------------------- secrets */

/** Secrets beside `groups[].password`; "*": every element. Entries of `esp32.wifi` have no id: `ssid` names them. */
export const ESP32_SECRET_PATHS: string[][] = [["esp32", "wifi", "*", "password"], ["usbLinks", "*", "halow", "password"], ["esp32", "mqtt", "password"]];

/** Calls [fn] on each of these secrets in [config] and puts its answer there (in place); `key` names the entry it belongs to. */
export function mapEsp32Secrets(config: Json, fn: (value: unknown, key: string) => unknown): void {
  const esp32 = config["esp32"];
  for (const w of isObj(esp32) ? objects(esp32["wifi"]) : []) if ("password" in w) w["password"] = fn(w["password"], `wifi:${String(w["ssid"])}`);
  const mqtt = isObj(esp32) ? esp32["mqtt"] : undefined;
  if (isObj(mqtt) && "password" in mqtt) mqtt["password"] = fn(mqtt["password"], "mqtt");
  for (const l of objects(config["usbLinks"])) {
    const h = l["halow"];
    if (isObj(h) && "password" in h) h["password"] = fn(h["password"], `halow:${String(l["id"])}`);
  }
}

/** Masks them in [config], in place ("" stays: no password). */
export function maskEsp32Secrets(config: Json): void {
  mapEsp32Secrets(config, (v) => (typeof v === "string" && v !== "" ? SECRET_MASK : v));
}

/** Puts the values of [prev] where [config] has the mask, in place; one that isn't stored keeps it (the device says what it lacks). */
export function unmaskEsp32Secrets(config: Json, prev: Json): void {
  const old = new Map<string, unknown>();
  mapEsp32Secrets(structuredClone(prev), (v, key) => (old.set(key, v), v));
  mapEsp32Secrets(config, (v, key) => (v === SECRET_MASK ? old.get(key) ?? v : v));
}
