/*
 * A simulated SegAP device with an ESP32-P4 (0.3) and four HaLow boards (HaLowRouter 1.11) on its USB: the XIAO gives it
 * internet over HaLow from "halow-depot"; RC32 A carries its network Home on Wi-Fi and HaLow; RC32 B has a login of its own,
 * which the device asks the server for; RC32 C carries Yard cams on HaLow, has a GPS receiver, and went back from a setting.
 *
 * It checks a configuration with the shared rules (esp32Problems), fills in the networks' Wi-Fi names, keeps the passwords
 * of Wi-Fi uplinks and HaLow links to itself (the server gets the mask), gives each network's further radios a /26, and writes
 * names, passwords and channels to the boards. It answers the requests of 0.2.1 and 0.3; its SD card is a list of files. With
 * P4_CAPS_04 it is a 0.4 device: it looks for updates here, takes them when its switch is on, and hears two sensors over ESP-NOW.
 */
import {
  allProblems, CAP_ADDRESSING, CAP_AUTO24, CAP_CARRIERS, CAP_COREDUMP, CAP_CONSOLE, CAP_ESP32, CAP_GPS, CAP_INSTALL, CAP_LOGIN_ASK, CAP_MULTINET,
  CAP_ESPNOW, CAP_STORAGE, CAP_THINGS, CAP_TRIAL, CAP_TS_ROUTES, CAP_UPDATES, CAP_UPLINK_USE, CAP_USB_APPLY, carriersIn, carriersOf, esp32BoardOf, esp32FactsOf, mapEsp32Secrets, parseCarrier,
  readEsp32, readPhoneConfig, SECRET_MASK, segapIpv4, segapVersionCmp, uplinkName, wifiNames, type Thing, type Things, type UpdatesOffer, type UpdatesState,
} from "@segap/shared";
import { MgmtUnit } from "./hlr19.js";
import { SimAgent, type OpAnswer, type SimOptions } from "./sim.js";

type J = Record<string, unknown>;
const objs = (v: unknown): J[] => (Array.isArray(v) ? (v as J[]) : []);
const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);

export const P4_MODEL = "DFRobot FireBeetle 2 ESP32-P4";
/** The boards on its USB, in the order of the links u1 to u4. */
export const P4_BOARDS = { xiao: "0E5EA1000001", a: "0E5EA1000002", b: "0E5EA1000003", c: "0E5EA1000004" } as const;
/** The login of RC32 B, which the device doesn't have at first. */
export const P4_B_LOGIN = { user: "admin", pass: "board-b-pass-1" };
const WHERE: Record<string, string> = { [P4_BOARDS.xiao]: "hub 1", [P4_BOARDS.a]: "hub 2", [P4_BOARDS.b]: "hub 3", [P4_BOARDS.c]: "main" };
const macOf = (hex: string, first = hex.slice(0, 2)) => `${first}${hex.slice(2)}`.match(/../g)!.join(":");
/** What the SegAP 0.3 firmware announces beside a relaying agent's. */
export const P4_CAPS = ["openwrt", "usb-boards", "uplinks", CAP_ESP32, CAP_AUTO24, CAP_ADDRESSING, CAP_CONSOLE, CAP_COREDUMP, CAP_INSTALL, CAP_TRIAL, CAP_CARRIERS,
  CAP_UPLINK_USE, CAP_TS_ROUTES, CAP_LOGIN_ASK, CAP_USB_APPLY, CAP_GPS, CAP_STORAGE];

/** SegAP 0.4 adds these, when its radio has our firmware. */
export const P4_CAPS_04 = [...P4_CAPS, CAP_UPDATES, CAP_THINGS, CAP_ESPNOW];
export const P4_BOARD = "firebeetle2-p4-rev1";

const group = (id: string, name: string, third: number, over: J): J => ({
  id, name, password: `${name.toLowerCase().replace(/ /g, "-")}-pass-1`, gateway: `192.168.${third}.1`, prefix: 24, dhcpStart: `192.168.${third}.100`,
  dhcpEnd: `192.168.${third}.200`, leaseHours: 12, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", tailscale: false, canReach: [],
  exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, ...over,
});

export function defaultP4Config(): J {
  const radio = { ssid: "SimP4", channel: 1, hidden: false, maxClients: 10, strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false, bands: ["2g"] };
  const link = (i: number, name: string, serial: string, over: J): J => ({
    id: `u${i}`, name, serial, mode: "PHONE_ROUTER", enabled: true, gateway: `10.48.${10 + i}.1`, prefix: 24, peerIp: `10.48.${10 + i}.2`, dns1: "1.1.1.1", dns2: "8.8.8.8",
    internet: true, tailscale: false, canReach: [], remoteSubnets: [], internetSource: false, otherAppsMayReach: false, ...over,
  });
  return {
    ...radio,
    groups: [
      group("g1", "Home", 44, { on: ["radio0", "wifi:u2", "halow:u2"], tailscale: true, shareSubnet: true, canReach: ["u2"] }),
      group("g2", "Yard cams", 45, { on: ["halow:u4"], internet: false }),
    ],
    staticLeases: [], blockedMacs: [],
    profiles: [{ id: "p1", name: "Default", ...radio, radios: { "wifi:u2": { channel: 3 } } }, { id: "p2", name: "Night", ...radio, txPower: 8 }],
    activeProfile: "p1",
    usbLinks: [
      link(1, "XIAO", P4_BOARDS.xiao, { mode: "RC32_ROUTER", internetSource: true, halow: { mode: "sta", ssid: "DEPOT-HALOW", password: "depot-halow-pass" } }),
      link(2, "RC32 A", P4_BOARDS.a, { shareBoard: true, halow: { mode: "ap" } }),
      link(3, "RC32 B", P4_BOARDS.b, {}),
      link(4, "RC32 C", P4_BOARDS.c, { halow: { mode: "ap", channel: 28, bw: 1 } }),
    ],
    location: null,
    esp32: { uplinks: ["usb:u1", "wifi"], wifi: [{ ssid: "Office", password: "office-pass-1" }], country: "US", security: "wpa2", halowRegion: "US",
      usbPort: { use: "boards" }, storage: { enabled: true } },
  };
}

/** The folders on its SD card. */
const CARD_DIRS = ["logs", "traffic", "reports", "track", "config", "crash", "images"];

/** One network on one radio or port. */
interface Segment { group: string; on: string; cidr: string; gateway: string; ssid: string; first: boolean }

export class Esp32Sim extends SimAgent {
  /** What it sends in hello: tests take some away (an older version) or add `radio.multinet`, `radio.5g`. */
  caps = [...P4_CAPS];
  version = "0.3.0-1";
  /** The passwords it keeps to itself. */
  secrets = new Map<string, string>();
  /** Somebody tries settings on its setup page: the server's changes are answered `busy`. */
  trial = false;
  /** The uplink chosen with uplink.use ("usb:u1"), or null. */
  pinned: string | null = null;
  faults: J[] = [];
  /** Every usb.apply (tests), and the answers to logins it didn't get. */
  applied: J[] = [];
  loginNone: J[] = [];
  /** Boards whose login the server said no to: not asked any more, until the next connection. */
  private none = new Set<string>();
  /** Why a board doesn't have its settings, by serial. */
  failed: Record<string, string> = { [P4_BOARDS.c]: "HaLow power 30 dBm: the board allows at most 24 dBm in US" };
  /** Its own receiver's position ("gps.look", telemetry source gps); null: none (RC32 C's counts). */
  gps: { lat: number; lon: number } | null = null;
  card: "READY" | "EJECTED" = "READY";
  /* 0.4: what the server offers, the switch "Firmware from the management server", what it asked for and what became of it. */
  offer: UpdatesOffer | null = null;
  serverAllowed = false;
  wanted: { what: "device" | "radio"; sha256: string } | null = null;
  /** Every updates.image: the error, or "version" or "build n" that it took. */
  installed: string[] = [];
  radioBuild = 1;
  things: Thing[] = [
    { id: "n:0e5ea1000051", via: "espnow", name: "Garden", listed: true, format: "segap", secure: true, key: true, send: true, everyMin: 10, silent: false, rssi: -61, battery: 88, lastS: 12,
      heard: 120, lost: 1, values: [{ name: "temp", value: 21.5, unit: "°C", ageS: 12 }, { name: "valve", value: false, ageS: 12 }] },
    { id: "n:0e5ea1000052", via: "espnow", name: null, listed: false, format: "raw", secure: false, key: false, send: false, everyMin: 0, silent: false, rssi: -80, battery: null, lastS: 40,
      heard: 3, lost: 0, values: [] },
  ];
  files = new Map<string, Buffer>([
    ["logs/2026-12-31.log", Buffer.from("log line\n".repeat(60_000))],
    ["logs/2027-01-01.log", Buffer.from("start\n")],
    ["track/2026-12-31.csv", Buffer.from("time,lat,lon\n")],
  ]);

  constructor(opts: SimOptions) {
    super({ fw: "1.11.0", ...opts, platform: "openwrt", managedStations: 0, network: false });
    const board = (hostname: string, wifi: boolean, halow: J): J => ({
      sys: { hostname, admin_user: "admin", admin_pass: "", remote_admin: false }, halow: { region: "US", bw: 1, bases: [], open: false, ...halow },
      ...(wifi ? { wifi: { mode: "off", ap_ssid: "RC32", ap_pass: "rescue-pass-1", ap_channel: 6, ap_open: false } } : {}), usb: { mode: "wan" },
      wan: { ifs: { usb: { dhcp: false } } },
    });
    this.boardConfigs = {
      [P4_BOARDS.xiao]: { ...board("halow-yard", false, { mode: "sta", ssid: "DEPOT-HALOW", pass: "depot-halow-pass" }), usb: { mode: "lan" } },
      [P4_BOARDS.a]: board("halow-bench-a", true, { mode: "ap", ssid: "x", pass: "factory-pass", channel: 44 }),
      [P4_BOARDS.b]: board("halow-bench-b", true, { mode: "off", ssid: "RC32-NEW", pass: "factory-pass", channel: 44 }),
      [P4_BOARDS.c]: board("halow-bench-c", true, { mode: "ap", ssid: "x", pass: "factory-pass", channel: 28 }),
    };
    (this.boardConfigs[P4_BOARDS.b]!["sys"] as J)["admin_pass"] = P4_B_LOGIN.pass;
    this.runningLogins = { [P4_BOARDS.xiao]: null, [P4_BOARDS.a]: null, [P4_BOARDS.b]: P4_B_LOGIN, [P4_BOARDS.c]: null };
    this.units = {};
    for (const [name, fm] of Object.entries(P4_BOARDS)) {
      const u = new MgmtUnit({ fm, board: name === "xiao" ? "xiao" : "rc32", fw: this.fw, usb: true, scaleMs: this.opts.scaleMs ?? 1000, rebootMs: this.opts.rebootMs ?? 300 });
      u.onReboot = () => this.restartBoard(fm);
      this.units[fm] = u;
    }
    this.running = structuredClone(this.boardConfigs);
    this.take(defaultP4Config());
    this.helloHook = (h) => ({ ...h, app: { version: this.version, code: 0 }, device: { model: P4_MODEL, name: this.opts.name ?? "Simulated P4", platform: "openwrt",
      os: "ESP-IDF 5.5.5", arch: "esp32p4", mac: "0e:5e:a1:00:00:f4" }, caps: [...(h["caps"] as string[]).filter((c) => !["openwrt", "tailscale-nodes", "usb-boards", "uplinks"].includes(c)), ...this.caps] });
  }

  /* ---------------------------------------------------------------- the configuration */

  /** [c] as the device stores it: names filled in, the passwords it keeps taken out; then the boards get what it sets. */
  private take(c: J) {
    const next = structuredClone(c);
    const names = wifiNames(next);
    for (const g of objs(next["groups"])) {
      const name = names.get(str(g["id"]));
      if (!str(g["ssid"]) && name && name !== next["ssid"]) g["ssid"] = name;
    }
    mapEsp32Secrets(next, (v, key) => {
      if (typeof v !== "string" || v === "") return v;
      if (v !== SECRET_MASK) this.secrets.set(key, v);
      return SECRET_MASK;
    });
    this.config = next;
    this.state.profileId = str(next["activeProfile"], "p1");
    for (const s of this.segments()) {
      const c2 = parseCarrier(s.on)!;
      const serial = this.link(c2.linkId)?.["serial"];
      const cfg = typeof serial === "string" ? this.boardConfigs[serial] : undefined;
      if (!cfg || !this.loginOk(serial as string)) continue;
      const g = objs(next["groups"]).find((x) => x["id"] === s.group)!;
      if (c2.kind === "wifi") Object.assign(cfg["wifi"] as J, { mode: "ap", ap_ssid: s.ssid, ap_pass: g["password"], ap_channel: this.boardChannel(s.on) });
      else Object.assign(cfg["halow"] as J, { mode: str((this.link(c2.linkId)!["halow"] as J | undefined)?.["mode"], "ap"), ssid: s.ssid, pass: g["password"] });
      this.running[serial as string] = structuredClone(cfg);
    }
  }

  private link(id: string | null): J | undefined {
    return objs(this.config["usbLinks"]).find((l) => l["id"] === id);
  }

  private boardChannel(on: string): number {
    const p = objs(this.config["profiles"]).find((x) => x["id"] === this.config["activeProfile"]);
    return Number(((p?.["radios"] as J | undefined)?.[on] as J | undefined)?.["channel"]) || 11;
  }

  private channelOf(on: string): number | null {
    if (on === "radio0") return Number(objs(this.config["profiles"]).find((x) => x["id"] === this.config["activeProfile"])?.["channel"]) || 1;
    if (on.startsWith("wifi:")) return this.boardChannel(on);
    return Number((this.running[str(this.link(on.slice(6))?.["serial"])]?.["halow"] as J | undefined)?.["channel"]) || null;
  }

  private problems(c: J): string[] {
    const board = esp32BoardOf(this.caps, "ESP32-C6");
    const facts = esp32FactsOf(board, Object.values(P4_BOARDS).map((serial) => ({ serial, status: this.boardStatus(serial) })));
    return allProblems(readPhoneConfig(c), "openwrt", facts);
  }

  /** Each network's own subnet on its first radio or port, a /26 from the top of the block on every other one. */
  segments(): Segment[] {
    const c = this.config;
    const names = wifiNames(c);
    const block = segapIpv4.parseCidr(str((c["addressing"] as J | undefined)?.["block"], "10.49.128.0/24")) ?? [0, 24];
    const top = block[0] + 2 ** (32 - block[1]);
    let n = 0;
    const out: Segment[] = [];
    for (const g of objs(c["groups"])) {
      if (g["enabled"] === false) continue;
      const on = carriersIn(c).filter((x) => carriersOf(g).includes(x));
      on.forEach((x, i) => {
        const halow = x.startsWith("halow:") ? str((this.link(x.slice(6))?.["halow"] as J | undefined)?.["ssid"]) || `${names.get(str(g["id"]))}-HaLow` : null;
        const ssid = halow ?? names.get(str(g["id"])) ?? "";
        if (i === 0) {
          out.push({ group: str(g["id"]), on: x, ssid, first: true, gateway: str(g["gateway"]), cidr: segapIpv4.networkCidr(str(g["gateway"]), Number(g["prefix"]) || 24) });
          return;
        }
        const net = top - 64 * ++n;
        out.push({ group: str(g["id"]), on: x, ssid, first: false, gateway: segapIpv4.formatIpv4(net + 1), cidr: `${segapIpv4.formatIpv4(net)}/26` });
      });
    }
    return out;
  }

  /* ---------------------------------------------------------------- the boards */

  protected override boardKey(a: J): string | null {
    const t = (a["target"] ?? {}) as { serial?: string; ip?: string };
    if (t.serial) return t.serial in this.units ? t.serial : null;
    return str(objs(this.config["usbLinks"]).find((l) => l["peerIp"] === t.ip)?.["serial"]) || null;
  }

  /** The board takes the login the device has (none stored: the factory's). */
  loginOk(serial: string): boolean {
    const want = this.runningLogins[serial];
    const have = this.boardLogins[serial] ?? { user: "admin", pass: "admin" };
    return !want || (want.user === have.user && want.pass === have.pass);
  }

  override boardStatus(serial: string, now = Date.now()): J {
    const cfg = this.boardConfigs[serial];
    if (!cfg) return super.boardStatus(serial, now);
    const xiao = serial === P4_BOARDS.xiao;
    const halow = this.running[serial]?.["halow"] as J;
    const seg = this.segments().find((s) => s.on.startsWith("halow:") && this.link(s.on.slice(6))?.["serial"] === serial);
    const gps = serial === P4_BOARDS.c;
    const st = this.with19(serial, {
      sys: { hostname: (cfg["sys"] as J)["hostname"], heap_free: 104_000, temp_c: 39, mac: macOf(serial), board: xiao ? "xiao" : "rc32", halow_backend: xiao ? "morse" : "heltec" },
      halow: { mode: halow["mode"], mac: macOf(serial, "0A"), ssid: halow["ssid"], channel: xiao ? 40 : halow["channel"], connected: true, clients: [],
        ip: xiao ? "192.168.165.30" : seg?.gateway ?? null, ...(xiao ? { rssi: -66, bssid: "0E:5E:A1:00:00:D0" } : {}) },
      gps: gps ? { enabled: true, state: "fix", fix: true, lat: this.centre.lat, lon: this.centre.lon, sats_used: 9, hdop: 0.9, fix_age_s: 1 } : { enabled: false },
      battery: { enabled: false, state: "off" },
      usb: { mode: xiao ? "lan" : "wan", ip: xiao ? "192.168.171.1" : objs(this.config["usbLinks"]).find((l) => l["serial"] === serial)?.["peerIp"] },
    }, now);
    const caps = (st["sys"] as J)["caps"] as J;
    Object.assign(caps, xiao ? { halow_modes: ["off", "sta"], wifi: false, eth: false, usb_modes: ["lan"] } : { usb_modes: ["lan", "wan"], gps_set: true, lan_isolate: true });
    return st;
  }

  protected override clientsOf(serial: string): J {
    const host = str((this.boardConfigs[serial]?.["sys"] as J | undefined)?.["hostname"]);
    const segs = this.segments().filter((s) => this.link(parseCarrier(s.on)?.linkId ?? null)?.["serial"] === serial);
    const self: J = { name: host, self: true, mac: macOf(serial, "0A"), fw: this.fw, fm: serial, mg: this.units[serial]?.paired ? 2 : 1, age_s: 0, battery: null, uptime_s: 900,
      ifs: serial === P4_BOARDS.xiao ? [["halow", "sta", true], ["usb", "lan", true]] : [...segs.map((s) => [s.on.split(":")[0], "ap", true]), ["usb", "wan", true]] };
    if (serial !== P4_BOARDS.xiao) {
      // a device on each of its radios
      return { self: host, share: true, units: [self], devices: segs.map((s, i) => ({ mac: `0E:5E:A1:${serial.slice(-2)}:0${i}:10`, unit: host, iface: s.on.split(":")[0],
        ip: s.gateway.replace(/\d+$/, (x) => String(Number(x) + 9)), name: `sensor-${serial.slice(-1)}${i}`, kind: "device", rssi: -60, active: true, last_seen_s: 1 })) };
    }
    // the access point its HaLow is on, with a position of its own
    return { self: host, share: true, units: [
      { ...self, ip: "192.168.165.30", parent: "halow-depot", gw: "192.168.165.1", up_rssi: -66, up_rtt_ms: 21, up_loss: 0 },
      { name: "halow-depot", mac: "0E:5E:A1:00:00:D0", fw: "1.10.2", fm: "0E5EA10000D1", mg: 1, age_s: 3, ip: "192.168.165.1", ifs: [["halow", "ap", true], ["eth", "wan", true]],
        uptime_s: 90_000, battery: null, lat: this.centre.lat + 0.01, lon: this.centre.lon, fix_s: 20 },
    ], devices: [{ mac: macOf(P4_BOARDS.xiao, "0A"), unit: "halow-depot", iface: "halow", ip: "192.168.165.30", name: host, kind: "router", rssi: -68, active: true, last_seen_s: 2 }] };
  }

  /* ---------------------------------------------------------------- telemetry */

  override snapshot(now = Date.now()): J {
    const c = this.config;
    const esp = readEsp32(c);
    const segs = this.segments();
    const prof = objs(c["profiles"]).find((p) => p["id"] === c["activeProfile"]);
    const typed = c["location"] as { lat: number; lon: number } | null | undefined;
    const live = this.telemetry.location && esp.gps.share;
    const fixed = typed ? { ...typed, source: "fixed", time: null } : null;
    const receiver = this.gps ? { ...this.gps, source: "gps", hdop: 0.8, sats: 11, time: now }
      : esp.gps.useBoards && this.loginOk(P4_BOARDS.c) ? { ...this.centre, source: "board", from: P4_BOARDS.c, hdop: 0.9, sats: 9, time: now } : null;
    const current = this.pinned ?? "usb:u1";
    const owns = (id: string): string[] => {
      const on = segs.filter((s) => s.on.endsWith(`:${id}`)).map((s) => s.on.split(":")[0]!);
      const halow = this.link(id)?.["halow"] ? ["halow"] : [];
      return ["usb", ...(this.link(id)?.["mode"] === "PHONE_ROUTER" ? ["wan.ifs.usb"] : []), ...new Set([...on.filter((x) => x === "wifi"), ...(halow.length ? halow : on.includes("halow") ? ["halow.lan"] : [])])];
    };
    return {
      time: now,
      watch: now < this.watchUntil,
      phone: {
        configRev: this.configRev,
        engine: { state: this.state.engine, backend: "segapd", profileId: this.state.profileId, ssid: str(c["ssid"]), channel: prof?.["channel"] ?? 1, iface: "radio0",
          upstream: current.replace(":", "."), reason: "" },
        clients: segs.some((s) => s.on === "radio0") && this.state.engine === "RUNNING"
          ? [{ mac: "3C:22:FB:10:7A:02", groupId: segs.find((s) => s.on === "radio0")!.group, ip: "192.168.44.101", hostname: "laptop", rssi: -52, on: "radio0", connectedSince: now - 60_000 }] : [],
        battery: null,
        location: esp.gps.prefer === "fixed" && fixed ? fixed : live && receiver ? receiver : fixed,
      },
      // an entry per stored link, plugged in or not, and one per board without a link
      rc32: [...objs(c["usbLinks"]), ...Object.keys(this.units).filter((s) => !objs(c["usbLinks"]).some((l) => l["serial"] === s)).map((serial) => ({ id: "", serial, name: `RC32 ${serial.slice(-4)}` } as J))].map((l) => {
        const serial = str(l["serial"]);
        if (!(serial in this.units)) return { linkId: l["id"], serial, name: l["name"], mode: l["mode"], up: false, error: "not plugged in" };
        if (!l["id"]) return { linkId: "", serial, name: l["name"], up: false, where: WHERE[serial], error: null };
        const ok = this.loginOk(serial);
        const down = this.units[serial]!.down;
        return {
          linkId: l["id"], serial, name: l["name"], mode: l["mode"], iface: `usb${String(l["id"]).slice(1)}`, ip: l["peerIp"], phoneIp: l["gateway"], up: !down,
          error: ok ? null : "wrong RC32 password: type the board's password",
          ...(ok && !down ? { statusAt: now, status: this.boardStatus(serial, now), clientsAt: now, clients: this.clientsOf(serial) } : {}),
          where: WHERE[serial], owns: owns(str(l["id"])), login: ok ? "ok" : this.none.has(serial) ? "refused" : "asked", pending: !ok, failed: this.failed[serial] ?? null, factoryLogin: false,
        };
      }),
      router: {
        uptimeS: 7200, memAvailMB: 21, flashFreeKB: 1480,
        storage: { path: "/sd", freeMB: this.card === "READY" ? 28_904 : null, totalMB: 29_810, state: this.card },
        radios: [{ name: "radio0", id: "radio0", band: "2g", channel: prof?.["channel"] ?? 1, up: true, chip: this.caps.includes("radio.5g") ? "ESP32-C5" : "ESP32-C6", fw: "2.13.1",
          bands: this.caps.includes("radio.5g") ? ["2g", "5g"] : ["2g"], nets: this.caps.includes(CAP_MULTINET) ? 8 : 1 },
        ...segs.filter((s) => s.on.startsWith("wifi:")).map((s) => ({ name: s.on, id: s.on, band: "2g", channel: this.boardChannel(s.on), up: true }))],
        segments: this.caps.includes(CAP_CARRIERS) ? segs.map((s) => ({ ...s, channel: this.channelOf(s.on), up: true, clients: 1, problem: null })) : undefined,
        ports: [
          { name: "eth", present: false, up: false, role: "off", error: null }, { name: "usbeth", present: false, up: false, role: "off", error: null },
          { name: "usbport", present: true, up: null, role: "off", use: esp.usbPort.use, error: null },
        ],
        gps: this.gps ? { state: "fix", sats: 11, hdop: 0.8, fixAgeS: 1 } : { state: "none" }, safeMode: 0, crash: null,
        ...(this.caps.includes(CAP_UPDATES) ? { update: { board: P4_BOARD, radio: { chip: "esp32c6", build: this.radioBuild, wanted: 1, needed: this.radioBuild < 1, problem: null },
          auto: esp.update.auto, serverAllowed: this.serverAllowed, blocked: null, newer: null, last: null } } : {}),
        ...(this.caps.includes(CAP_THINGS) ? { things: { ...this.thingList(), ...(now < this.watchUntil ? {} : { devices: this.things.map(({ values: _v, ...t }) => t) }) } } : {}),
      },
      uplinks: [
        { name: "usb.u1", link: "u1", label: "XIAO", up: true, gateway: "192.168.171.1", metric: 10, internet: true, ip: "192.168.171.2", state: current === "usb:u1" ? "ACTIVE" : "STANDBY", current: current === "usb:u1",
          pinned: this.pinned === "usb:u1", rttMs: 31, sinceS: 600 },
        { name: "wifi", label: "Wi-Fi", up: true, gateway: "192.168.1.1", metric: 20, internet: true, ip: "192.168.1.77", state: current === "wifi" ? "ACTIVE" : "STANDBY", current: current === "wifi", pinned: this.pinned === "wifi",
          rttMs: 12, sinceS: 600 },
      ],
      ts: [{ group: "router", state: "Running", hostname: "segap-simulated-p4", ip: "100.64.7.40", authUrl: null, version: "ml", memMB: 1,
        routes: [...segs.filter((s) => objs(c["groups"]).find((g) => g["id"] === s.group)?.["shareSubnet"]).map((s) => ({ cidr: s.cidr })),
          ...objs(c["usbLinks"]).filter((l) => l["shareBoard"]).map((l) => ({ cidr: `${str(l["peerIp"])}/32` }))] }],
    };
  }

  /** The boards whose login it doesn't have: asked for after each connection (and when its user asks again). */
  askLogins() {
    if (!this.caps.includes(CAP_LOGIN_ASK)) return;
    this.none.clear();
    for (const serial of Object.values(P4_BOARDS)) {
      if (!this.loginOk(serial)) this.event("rc32.login.wanted", { serial, linkId: objs(this.config["usbLinks"]).find((l) => l["serial"] === serial)?.["id"], tried: this.boardLogins[serial] ? "stored" : "none" });
    }
  }

  override async connect() {
    const w = await super.connect();
    if (w.server?.features.includes("login.ask")) this.askLogins();
    if (w.server?.features.includes("updates") && this.caps.includes(CAP_UPDATES)) this.look();
    return w;
  }

  /** Asks the server what it has for this device. */
  look() {
    this.event("updates.look", { board: P4_BOARD, project: "segap", version: this.version, test: readEsp32(this.config).update.test, radio: { chip: "esp32c6", build: this.radioBuild, wanted: 1 } });
  }

  /** Asks for the file it was offered: by itself ([automatic]), or because somebody pressed Install. */
  want(what: "device" | "radio", automatic: boolean) {
    const o = this.offer?.[what];
    if (!o) return;
    this.wanted = { what, sha256: o.sha256 };
    this.event("updates.wanted", { ...this.wanted, automatic });
  }

  private updates(): UpdatesState {
    const e = readEsp32(this.config).update;
    const d = this.offer?.device;
    return {
      running: { version: this.version, board: P4_BOARD, trial: false },
      radio: { chip: "esp32c6", version: "2.13.1", running: this.radioBuild, stored: this.radioBuild, wanted: 1, needed: this.radioBuild < 1, problem: null },
      now: { state: "NONE", what: "device", source: "github", automatic: false, version: "", build: 0, done: 0, size: 0, message: "" },
      auto: { mode: e.auto, hour: e.hour, test: e.test, zone: "server", utcOffsetMin: this.offer?.utcOffsetMin ?? 0, nextAt: null, blocked: null },
      github: { possible: true, checkedAt: null, error: null, newer: null, versions: [] },
      server: { possible: true, allowed: this.serverAllowed, checkedAt: null, error: this.offer?.reason ?? null,
        device: d ? { version: d.version, test: d.test, size: d.size, notes: d.notes ?? "", newer: segapVersionCmp(d.version, this.version) > 0 } : null,
        radio: this.offer?.radio ? { build: this.offer.radio.build, version: this.offer.radio.version, size: this.offer.radio.size } : null },
      last: null, givenUp: [],
    };
  }

  private thingList(): Things {
    return { services: [{ via: "espnow", title: "ESP-NOW", mode: readEsp32(this.config).espnow.mode, state: "running", why: null, pairingS: 0, mac: "0e:5e:a1:00:00:01", channel: 1,
      formats: ["raw", "json", "segap"], heard: 123, lost: 1, sent: 0, failed: 0, clientKey: false }], devices: this.things, more: false };
  }

  private updateOp(op: string, args: J): OpAnswer {
    const no = (code: string, message: string): OpAnswer => ({ err: { code, message } });
    const what = args["what"] === "radio" ? "radio" : "device";
    switch (op) {
      case "updates.offer":
        this.offer = args as unknown as UpdatesOffer;
        return { ok: {} };
      case "updates.get": return { ok: this.updates() };
      case "updates.check":
        if (args["source"] === "server") this.look();
        return { ok: {} };
      case "updates.install":
        if (args["source"] !== "server") return { ok: {} };
        if (!this.serverAllowed) return no("forbidden", "Firmware from the management server is not allowed on this device's own page");
        if (!this.offer?.[what]) return no("unavailable", "The management server has none");
        this.want(what, false);
        return { ok: {} };
      default: {
        const w = this.wanted;
        if (!w || w.what !== what || (!args["error"] && w.sha256 !== args["sha256"])) return no("forbidden", "This device hasn't asked for that firmware");
        this.wanted = null;
        const blob = this.blobs.get(str(args["blobId"]));
        if (!args["error"] && (!blob?.complete || blob.sha256 !== w.sha256)) return no("invalid", "No such image");
        this.installed.push(str(args["error"]) || (what === "radio" ? `build ${String(args["build"])}` : str(args["version"])));
        return { ok: {} };
      }
    }
  }

  private thingOp(op: string, args: J): OpAnswer {
    if (op === "things.list") return { ok: this.thingList() };
    if (op === "things.pair") return { ok: {} };
    const t = this.things.find((x) => x.id === args["id"]);
    if (op === "things.add") {
      if (t) Object.assign(t, { name: args["name"], listed: true });
      else this.things.push({ id: str(args["id"]), via: "espnow", name: str(args["name"]), listed: true, format: str(args["format"], "raw"), values: [] });
      return { ok: {} };
    }
    if (!t) return { err: { code: "invalid", message: "No such device" } };
    if (op === "things.forget") this.things = this.things.filter((x) => x !== t);
    else if (op === "things.set") Object.assign(t, args);
    else if (!t.send) return { err: { code: "forbidden", message: "Switching this device is allowed only on this device's own page" } };
    else t.values = (t.values ?? []).map((v) => (v.name === args["name"] ? { ...v, value: args["value"] as boolean, ageS: 0 } : v));
    return { ok: {} };
  }

  /** A change made on its setup page: what follows reaches the server as `config.changed`. */
  changeHere(change: (c: J) => void) {
    const c = structuredClone(this.config);
    change(c);
    this.take(c);
    this.event("config.changed", { rev: this.configRev, config: this.config });
  }

  /* ---------------------------------------------------------------- requests */

  protected override answer(op: string, args: J): OpAnswer | null {
    const no = (code: string, message: string, details?: unknown): OpAnswer => ({ err: { code, message, details } });
    const changes = ["config.put", "profile.select", "network.enable"].includes(op);
    if (changes && this.trial) return no("busy", "New settings are being tried out on the device's own page: try again in 120 s");
    switch (op) {
      case "config.put": {
        if (args["baseRev"] !== this.configRev) return no("conflict", "changed on the device", { config: this.config, rev: this.configRev });
        const c = args["config"] as J;
        const problems = this.problems(c);
        if (problems.length) return no("invalid", problems.join("; "), problems);
        this.take(c);
        return { ok: { rev: this.configRev, applied: true, config: this.config } };
      }
      case "network.enable": {
        const c = structuredClone(this.config);
        const g = objs(c["groups"]).find((x) => x["id"] === args["groupId"]);
        if (!g) return no("invalid", "That network no longer exists");
        g["enabled"] = args["on"] === true;
        const problems = this.problems(c);
        if (problems.length) return no("invalid", problems.join("; "), problems);
        this.take(c);
        return { ok: { rev: this.configRev, config: this.config } };
      }
      case "diag.console": return { ok: { output: `> ${str(args["line"])}\nok\n`, truncated: false } };
      case "diag.coredump": return { ok: args["erase"] ? {} : { size: 0 } };
      case "segapd.confirm": case "segapd.back": return { ok: {} };
      case "uplink.use": {
        const name = str(args["name"]);
        if (name !== "auto" && !["usb:u1", "wifi"].includes(uplinkName(name) ?? "")) return no("invalid", `'${name}' is not an uplink of this device`);
        this.pinned = name === "auto" ? null : name;
        this.sendTel();
        return { ok: {} };
      }
      case "uplink.fault":
        this.faults.push(args);
        return { ok: {} };
      case "port.look": return { ok: { state: "NONE", model: null, error: "No Ethernet module answers: check its wires" } };
      case "radio.survey":
        if (args["band"] === "5g" && !this.caps.includes("radio.5g")) return no("invalid", "The own radio (ESP32-C6) has 2.4 GHz only");
        return { ok: { channels: [1, 6, 11].map((channel, i) => ({ channel, networks: 4 - i, strongest: -50 - 10 * i, best: i === 2 })) } };
      case "gps.look": return { ok: this.gps ? { state: "fix", sats: 11, hdop: 0.8, fixAgeS: 1 } : { state: "none", error: "No receiver answers on GPIO 32 and 33" } };
      case "usb.apply":
        this.applied.push(args);
        for (const s of Object.keys(this.failed)) if (!args["serial"] || args["serial"] === s) delete this.failed[s];
        return { ok: {} };
      case "rc32.login.none":
        this.loginNone.push(args);
        if (args["code"] !== "click") this.none.add(str(args["serial"]));
        return { ok: {} };
      case "rc32.login.set": {
        const serial = str(args["serial"]);
        this.boardLogins[serial] = { user: str(args["user"]), pass: str(args["pass"]) };
        // the board gets its settings now
        this.take(this.config);
        setTimeout(() => this.sendTel(), 20);
        return { ok: {} };
      }
      case "storage.list": case "storage.read": case "storage.delete": case "storage.eject": case "storage.mount": case "storage.format": return this.cardOp(op, args);
      default: return op.startsWith("updates.") ? this.updateOp(op, args) : op.startsWith("things.") ? this.thingOp(op, args) : null;
    }
  }

  private cardOp(op: string, args: J): OpAnswer {
    const no = (message: string): OpAnswer => ({ err: { code: "unavailable", message } });
    if (op === "storage.mount" || op === "storage.eject") {
      this.card = op === "storage.mount" ? "READY" : "EJECTED";
      return { ok: {} };
    }
    if (this.card !== "READY") return no("The SD card was removed safely: put it in and press \"Use the card\"");
    // as the firmware has it: folders of one level, "folder/name" without "/" at the ends
    const path = str(args["path"]);
    const file = this.files.get(path);
    const wrong: OpAnswer = { err: { code: "invalid", message: "Not a file on the card: folder/name with letters, digits, dot, dash and underscore" } };
    if (["storage.read", "storage.delete"].includes(op) && !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(path)) return wrong;
    switch (op) {
      case "storage.list": {
        const dir = str(args["dir"]);
        if (!/^([\w-][\w.-]*)?$/.test(dir)) return wrong;
        const time = 1_767_000_000;
        const inDir = (d: string) => [...this.files].filter(([p]) => p.startsWith(`${d}/`)).map(([p, b]) => ({ name: p.slice(d.length + 1), size: b.length, time }));
        const all = dir ? inDir(dir) : CARD_DIRS.map((name) => {
          const f = inDir(name);
          return { name, size: f.reduce((n, x) => n + x.size, 0), time: f.length ? time : null, files: f.length };
        });
        const from = Number(args["from"]) || 0;
        const max = Number(args["max"]) || 200;
        return { ok: { files: all.slice(from, from + max), more: all.length > from + max } };
      }
      case "storage.read": {
        if (!file) return { err: { code: "invalid", message: `${path} isn't on the card` } };
        const at = Number(args["offset"]) || 0;
        return { ok: { size: file.length, data: file.subarray(at, at + Number(args["length"])).toString("base64") } };
      }
      case "storage.delete":
        return this.files.delete(path) ? { ok: {} } : { err: { code: "invalid", message: `${path} isn't on the card` } };
      default:
        if (args["confirm"] !== "format") return { err: { code: "invalid", message: "confirm must be format" } };
        this.files.clear();
        return { ok: {} };
    }
  }
}
