/*
 * A simulated SegAP phone: enrolls, keeps the agent WebSocket open, sends telemetry with a simulated RC32
 * (a HaLow AP on the phone's USB) and a remote unit that moves around it (signal follows distance), and answers
 * every op of server/PROTOCOL.md, relaying node.http to simulated HaLowRouter boards (firmware 1.8.1: their
 * clients list has each unit's interfaces, battery, GPS and uptime, and each device's kind).
 *
 * With `fw: "1.9.0"` (--fw 1.9.0) the boards run HaLowRouter 1.9 signed management (hlr19.ts: pairing, signed calls,
 * masked secrets, commit-confirm, firmware verify) and the phone relays signed calls (the capability "node.sign":
 * X-HLR-Auth through, X-HLR-* reply headers back, dangerous paths only when the server marks the call); the remote
 * unit then refuses unsigned admin calls from its uplink side, as a 1.9 station with remote admin off does.
 *
 * With `fw: "1.10.0"` the boards also report `sys.boot` and take signed uploads of a firmware image (`caps.mgmt.ota`), and
 * the phone holds images the server hands it in pieces (the capability "node.blob": node.blob.put / node.blob.drop, and
 * node.http with `bodyBlob`, sent as multipart/form-data).
 *
 * In a simulated HaLow network, the boards can also form an 802.11s mesh (HaLowRouter "Mesh with several gateways"):
 * once the USB board runs a mesh mode, a board is on the mesh while it runs a mesh mode with the same mesh ID, password,
 * region, channel and width and reaches the USB board over peers that allow each other; a gateway k is reached at its
 * HaLow LAN address (.k), a point at its usual one; their status has `halow.mesh` (role, the gateways heard, the
 * selection, duplicate-number conflicts) and a point takes POST /api/mesh/use until it restarts.
 *
 * With `platform: "openwrt"` (--platform openwrt) it is a SegAP router (segapd, P5) instead: it enrolls with its
 * board name, OS and architecture, its config has the router fields (bands, width5, per-network uplink, location,
 * tailscaleStorage), its telemetry has no battery, its fixed position, the router's uptime, memory, flash, storage
 * and radios, its uplinks and one network's Tailscale node, and it answers ts.authkey and ts.logout.
 *
 * With `linux: true` (--platform linux) that router is a Linux board (the capability "linux"): it also reports SegAP's two
 * accounts and takes passwords for them (linuxboard.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import WebSocket from "ws";
import { BLOB_ID_RE, BLOB_MAX_BYTES, BLOB_MAX_HELD, BLOB_PIECE_BYTES, regionChannels, type EnrollResponse, type LinuxPasswdSetArgs, type LinuxUser, type Platform, type Welcome } from "@segap/shared";
import { MgmtUnit, unitRev, type HttpAnswer } from "./hlr19.js";
import { LinuxBoard } from "./linuxboard.js";

export interface SimOptions {
  server: string;
  token?: string;
  deviceId?: string;
  name?: string;
  /** Overrides the server's telemetry interval (seconds). */
  intervalS?: number;
  /** Centre of the simulated network. */
  lat?: number;
  lon?: number;
  /**
   * How many stations the AP on the USB lists (default 1: the remote unit "halow-router-ddc4", the only one that
   * answers node.http; the others, "halow-sta-2"…, are listed only).
   */
  stations?: number;
  /** "openwrt": a SegAP router (default "android", a phone). */
  platform?: Platform;
  /** With platform "openwrt": a Linux board with SegAP's accounts; "server": it also runs a management server. */
  linux?: boolean | "server";
  /** P5b: enroll with needsTailnet (a router without Tailscale asks for a key to join the tailnet). */
  needsTailnet?: boolean;
  /** Where to enroll instead of <server>/agent/v1/enroll: the public enrollment URL (Tailscale Funnel). */
  enrollUrl?: string;
  /** Headers on the enrollment request and the WebSocket upgrade (tests: X-Forwarded-For, the Funnel mark). */
  headers?: Record<string, string>;
  log?: (msg: string) => void;
  /** The boards' firmware: "1.8.1" (default) or "1.9.0" and later (signed management, hlr19.ts). */
  fw?: string;
  /** The phone relays signed calls (hello caps "node.sign"); default: with 1.9 boards. */
  sign?: boolean;
  /** 1.9 boards: milliseconds per unit second of their timers (revert timer, firmware verify); default 1000. */
  scaleMs?: number;
  /** 1.9 boards: how long a restart keeps a board from answering (ms); default 300. */
  rebootMs?: number;
  /** 1.9 boards: how long a firmware download and flash take (ms); default 500. */
  fwInstallMs?: number;
  /** The phone prepares its USB board over the console (hello caps "usb.pair", the op usb.pair); default: when it signs. */
  usbPair?: boolean;
  /**
   * 1.9 boards: more stations that are real 1.9 units answering node.http ("halow-sta-2"…, keys "sta2"…), beside the
   * remote unit. With them the network is simulated (`network`).
   */
  managedStations?: number;
  /**
   * A HaLow network: a station is associated with the AP (listed in its status and clients list, reachable through it)
   * only while both are up and its running HaLow SSID, password, open flag and region match the AP's; the stations'
   * addresses follow the AP's HaLow LAN. Default: with managed stations.
   */
  network?: boolean;
  /** node.http by address only inside the subnets the phone's USB link routes (its own subnet, remoteSubnets): else "forbidden". */
  enforceRoutes?: boolean;
  /** The USB board opens tunnels (caps.mgmt.tunnel, POST /api/mgmt/tunnel) and the phone relays through them (cap "node.tunnel"). */
  tunnel?: boolean;
  /** The phone holds pre-signed confirms (cap "node.confirm", node.confirm.arm/cancel); default: when it signs. */
  confirmArm?: boolean;
  /** The phone holds firmware images from the server (cap "node.blob"); default: with 1.10 boards when it signs. */
  blob?: boolean;
  /** The boards take signed uploads of an image (caps.mgmt.ota) and report sys.boot; default: with 1.10 boards. */
  ota?: boolean;
}

/** A firmware image the simulated phone holds (node.blob.put). */
interface SimBlob {
  size: number;
  sha256: string;
  pieces: Buffer[];
  received: number;
  complete: boolean;
  at: number;
}

/** A pre-signed confirm the simulated phone holds (node.confirm.arm). */
interface SimArm {
  armId: string;
  downMs: number;
  validMs: number;
  armedAt: number;
  confirms: J[];
  started: boolean;
  delivered: number;
}

/** What a simulated device answers a request with. */
export interface OpAnswer {
  ok?: J;
  err?: { code: string; message: string; details?: unknown };
}

/** Paths a relaying agent refuses unless the server marks the call dangerous (MGMT.md §11). */
const DANGEROUS = ["/api/factory", "/api/usb/flashmode", "/api/mgmt/unpair"];
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** Whether [fw] has signed management (1.9 or later). */
const fw19 = (fw: string) => {
  const [a = 0, b = 0] = fw.split(".").map((x) => Number.parseInt(x, 10) || 0);
  return a > 1 || (a === 1 && b >= 9);
};
/** Whether [fw] has 1.10's additions (sys.boot, signed uploads). */
const fw110 = (fw: string) => {
  const [a = 0, b = 0] = fw.split(".").map((x) => Number.parseInt(x, 10) || 0);
  return a > 1 || (a === 1 && b >= 10);
};

type J = Record<string, unknown>;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** JSON with sorted keys: like the app's ConfigStore.toJson, the same config always gives the same text. */
const canonical = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as J;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
};

export function defaultConfig(): J {
  return {
    ssid: "SimNet", channel: 6, hidden: false, maxClients: 10, bssid: "", iface: "wlan1", wifiMode: "KEEP", strictIsolation: true,
    groups: [
      { id: "g1", name: "Home", password: "home-pass-1", gateway: "192.168.44.1", prefix: 24, dhcpStart: "192.168.44.100",
        dhcpEnd: "192.168.44.200", leaseHours: 12, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "",
        tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true },
      { id: "g2", name: "Guests", password: "guest-pass-2", gateway: "192.168.45.1", prefix: 24, dhcpStart: "192.168.45.100",
        dhcpEnd: "192.168.45.200", leaseHours: 4, internet: true, devicesSeeEachOther: false, dns1: "1.1.1.1", dns2: "",
        tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true },
    ],
    staticLeases: [{ mac: "AA:BB:CC:00:00:01", groupId: "g1", ip: "192.168.44.10", label: "printer" }],
    blockedMacs: [],
    band5: false, channel5: 0, txPower: 0, bandwidth40: false, macMode: "RANDOM",
    profiles: [
      { id: "p1", name: "Default", ssid: "SimNet", channel: 6, hidden: false, maxClients: 10, bssid: "", iface: "wlan1",
        wifiMode: "KEEP", strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false, macMode: "RANDOM" },
      { id: "p2", name: "Field", ssid: "SimField", channel: 11, hidden: false, maxClients: 10, bssid: "", iface: "wlan1",
        wifiMode: "KEEP", strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false, macMode: "RANDOM" },
    ],
    activeProfile: "p1",
    usbLinks: [{ id: "u1", name: "RC32 DD60", serial: "0E5EA100DD60", mode: "PHONE_ROUTER", enabled: true, gateway: "10.48.2.1",
      prefix: 24, peerIp: "10.48.2.2", dns1: "1.1.1.1", dns2: "8.8.8.8", internet: true, tailscale: false, canReach: [],
      remoteSubnets: ["192.168.150.0/24"], internetSource: false, otherAppsMayReach: false }],
  };
}

/** A SegAP router's config: the phone's, plus the router fields (segapd's config package). */
export function defaultRouterConfig(): J {
  const c = defaultConfig();
  const groups = c["groups"] as J[];
  groups[0]!["uplink"] = "auto";
  // the guests' own Tailscale node shares their subnet; they go out through the Wi-Fi uplink only
  Object.assign(groups[1]!, { uplink: "wwan", uplinkStrict: true, shareSubnet: true });
  const radio = { bands: ["2g", "5g"], width5: 80, channel5: 36 };
  Object.assign(c, radio, { ssid: "DepotNet", location: { lat: 32.0861, lon: 34.7795 }, tailscaleStorage: "/mnt/sda1" });
  for (const p of c["profiles"] as J[]) Object.assign(p, radio, { ssid: p["id"] === "p1" ? "DepotNet" : p["ssid"] });
  return c;
}

export const ROUTER_MODEL = "GL.iNet GL-MT1300";
export const ROUTER_OS = "OpenWrt 22.03.4 r20123 / GL 4.3.31";
export const ROUTER_ARCH = "mipsel_24kc";
export const LINUX_MODEL = "Raspberry Pi 5 Model B";
export const LINUX_OS = "Debian GNU/Linux 13 (trixie)";
export const LINUX_ARCH = "arm64";

/** Distance in metres between two lat/lon points (equirectangular: fine for a few km). */
function metres(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const x = ((b.lon - a.lon) * Math.PI / 180) * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  const y = (b.lat - a.lat) * Math.PI / 180;
  return Math.sqrt(x * x + y * y) * 6_371_000;
}

/** The phone's own end of its USB link to the RC32, which the board lists as a USB device. */
export const SIM_PHONE_USB_MAC = "AE:3C:5F:10:48:01";

/** A simple log-distance path loss for sub-GHz: -40 dBm at 1 m, exponent 2.7, with noise. */
function rssiAt(d: number, rnd: () => number): number {
  return Math.round(-40 - 27 * Math.log10(Math.max(1, d)) + (rnd() - 0.5) * 6);
}

export class SimAgent {
  ws: WebSocket | null = null;
  config: J;
  state = { engine: "RUNNING" as string, profileId: "p1" };
  watchUntil = 0;
  seq = 0;
  telemetry = { intervalS: 60, watchIntervalS: 5, location: true };
  received: J[] = [];
  /** Set: the board stopped answering at this time and the phone keeps sending its last answer. */
  boardFrozenAt: number | null = null;
  /** Boards that do not answer node.http (the op fails with "unavailable"): "0E5EA100DD60" (USB) or "remote". */
  unreachable = new Set<string>();
  /** The board logins the server gave the app (`rc32.login.set`), by serial. */
  boardLogins: Record<string, { user: string; pass: string }> = {};
  /** Every node.http call the server made through this phone (its args: target, method, path, body, auth…). */
  httpCalls: J[] = [];
  /**
   * For tests of a phone that is not what it says: rewrites each telemetry snapshot before it is sent (e.g. its
   * USB board reported as another unit), and answers node.http calls before the simulated boards do (null: they
   * answer).
   */
  telHook: ((snap: J) => J) | null = null;
  httpHook: ((args: J) => J | null) | null = null;
  /** Paths whose next answer is lost after the unit handled the request (tests: a reply cut off by the unit's restart). */
  loseAnswerOf = new Set<string>();
  /**
   * Each board's running admin login, which its web server checks (null: none, every call is let in). Like the
   * firmware, a saved config's login runs once it is applied (a reboot).
   */
  runningLogins: Record<string, { user: string; pass: string } | null> = { "0E5EA100DD60": null, remote: null };
  private timer: NodeJS.Timeout | null = null;
  private t0 = Date.now();
  private seed = 42;
  protected boardConfigs: Record<string, J> = {
    "0E5EA100DD60": { sys: { hostname: "halow-router-dd60", admin_user: "admin", admin_pass: "", remote_admin: false },
      halow: { mode: "ap", ssid: "halow-lab", pass: "halow-secret", channel: 28, bases: [] }, wifi: { mode: "off", ap_pass: "wifi-ap-pass" } },
    "remote": { sys: { hostname: "halow-router-ddc4", admin_user: "admin", admin_pass: "", remote_admin: true },
      halow: { mode: "sta", ssid: "halow-lab", pass: "halow-secret", bases: ["0E:5E:A1:00:DD:60"] }, wifi: { mode: "ap", ap_pass: "wifi-ap-pass" } },
  };
  log: (m: string) => void;
  /** Router: each network's Tailscale node state (networks with a node only). */
  tsState: Record<string, string> = { g2: "NeedsLogin" };
  /** Router: the keys ts.authkey brought, per network (tests check them; never printed). */
  tsKeys: { group: string; key: string }[] = [];
  /** Router: ts.authkey answers this error code (e.g. "failed": the key was refused). */
  tsRefuse: string | null = null;
  /** Router: every ts.logout's group. */
  tsLogouts: string[] = [];
  /** Router: ts.authkey is never answered (the server times out). */
  tsHang = false;
  /** Router: ts.authkey is answered this much later. */
  tsDelayMs = 0;
  /** For tests of a device that claims to be what it is not: rewrites its hello before it is sent. */
  helloHook: ((hello: J) => J) | null = null;
  /** A phone that runs network nodes with server keys (NODE-NAMING.md): it takes ts.authkey / ts.logout like a router. */
  phoneTsNodes = false;
  /** The hostnames ts.authkey asked for. */
  tsHostnames: { group: string; hostname: string }[] = [];
  /** Answers an op before the built-in handlers (tests): {ok: data} or {err: {code, message}}; null: not handled. */
  opHook: ((op: string, args: J) => OpAnswer | null) | null = null;

  /** A Linux board's accounts (`linux`); null: none, or a SegAP too old to report them (tests set it). */
  accounts: LinuxBoard | null = null;
  /** Linux board: `linux.passwd.set` is carried out but its answer is lost (the connection drops). */
  loseLinuxAnswer = false;

  /** 1.9 boards (`fw` 1.9+): their signed management, by board key ("0E5EA100DD60" on USB, "remote", "sta2"…). */
  units: Record<string, MgmtUnit> = {};
  /** Each board's running configuration (the saved one as of its last restart or live apply): what it runs on the air. */
  running: Record<string, J> = {};
  /** Pre-signed confirms held (node.confirm.arm), by arm id. */
  arms = new Map<string, SimArm>();
  /** Mesh points' gateway chosen with Use (POST /api/mesh/use), by board key, until the board restarts. */
  meshPins: Record<string, number> = {};
  /** When a frame from the server last arrived (the arms deliver after downMs of silence). */
  lastServerFrameAt = Date.now();
  /** Events waiting for a connection (node.confirm.delivered). */
  queuedEvents: J[] = [];
  /** Every arm delivered: its id and the results (tests). */
  deliveries: { armId: string; results: J[] }[] = [];
  /** Every node.http through a tunnel (tests). */
  tunnelCalls: J[] = [];
  private armTimer: NodeJS.Timeout | null = null;
  /** Tests: the phone hears nothing from the server (a connection that went silent): frames are dropped, requests unanswered. */
  deaf = false;
  /** Firmware images held (node.blob.put), by blob id. */
  blobs = new Map<string, SimBlob>();
  /** Every node.blob.put and node.blob.drop the server sent (without the data; tests). */
  blobOps: { op: string; blobId: string; offset?: number; bytes?: number; size?: number }[] = [];
  /** Tests: changes the image on its way to the unit (a relay that corrupts it: the unit must refuse it). */
  uploadTamper: ((image: Buffer) => Buffer) | null = null;

  constructor(public opts: SimOptions) {
    this.log = opts.log ?? (() => {});
    this.config = this.router ? defaultRouterConfig() : defaultConfig();
    if (opts.linux) this.accounts = new LinuxBoard({ managesServer: opts.linux === "server" });
    if (fw19(this.fw)) {
      const unit = (fm: string, usb: boolean) => new MgmtUnit({ fm, board: "rc32", fw: this.fw, usb, scaleMs: opts.scaleMs ?? 1000, rebootMs: opts.rebootMs ?? 300 });
      this.units = { "0E5EA100DD60": unit("0E5EA100DD60", true), remote: unit("0E5EA100DDC4", false) };
      for (const i of this.extraNumbers()) {
        const key = `sta${i}`;
        this.boardConfigs[key] = {
          sys: { hostname: `halow-sta-${i}`, admin_user: "admin", admin_pass: "", remote_admin: false },
          halow: { mode: "sta", ssid: "halow-lab", pass: "halow-secret", bases: ["0E:5E:A1:00:DD:60"] }, wifi: { mode: "ap", ap_pass: "wifi-ap-pass" },
        };
        this.runningLogins[key] = null;
        this.units[key] = unit(`2884859DDE${i.toString(16).toUpperCase().padStart(2, "0")}`, false);
      }
      for (const [k, u] of Object.entries(this.units)) u.onReboot = () => this.restartBoard(k);
      // a 1.9 station: remote admin off (the server manages it signed), the open-network flags
      (this.boardConfigs["remote"]!["sys"] as J)["remote_admin"] = false;
      for (const c of Object.values(this.boardConfigs)) {
        (c["halow"] as J)["open"] = false;
        (c["wifi"] as J)["ap_open"] = false;
      }
    }
    if (this.network) {
      // a managed HaLow network: the AP's HaLow LAN without NAT (SegAP's "managed HaLow network")
      Object.assign(this.boardConfigs["0E5EA100DD60"]!["halow"] as J, { region: "US", bw: 8 });
      (this.boardConfigs["0E5EA100DD60"]!["halow"] as J)["lan"] = { ip: "192.168.150.1", mask: "255.255.255.0", nat: false, dhcp: true,
        dhcp_start: "192.168.150.100", dhcp_end: "192.168.150.199", lease_min: 120 };
    }
    this.running = structuredClone(this.boardConfigs);
    this.startArmWatch();
  }

  private startArmWatch() {
    if (this.armTimer) return;
    this.armTimer = setInterval(() => this.checkArms(), 100);
    this.armTimer.unref?.();
  }

  /** The numbers of the managed stations beyond the remote unit (2, 3, …). */
  private extraNumbers(): number[] {
    return Array.from({ length: Math.max(0, this.opts.managedStations ?? 0) }, (_, i) => i + 2);
  }

  /** The HaLow network is simulated (association, addresses from the AP's HaLow LAN). */
  get network(): boolean {
    return this.opts.network ?? (this.opts.managedStations ?? 0) > 0;
  }

  /** The station boards that answer (the remote unit and the managed stations). */
  stationKeys(): string[] {
    return ["remote", ...this.extraNumbers().map((i) => `sta${i}`)];
  }

  /** The AP's HaLow LAN prefix ("192.168.150") as it runs. */
  private lanPrefix(): string {
    const lan = ((this.running["0E5EA100DD60"]?.["halow"] as J | undefined)?.["lan"] ?? {}) as J;
    const ip = typeof lan["ip"] === "string" ? lan["ip"] : "192.168.150.1";
    return ip.split(".").slice(0, 3).join(".");
  }

  /** A station board's address: in the network, its host number in the AP's HaLow LAN; else as set. */
  ipOf(key: string): string {
    const host = key === "remote" ? 100 : 100 + Number(key.slice(3));
    if (this.network && this.runMode(key) === "mesh_gw") {
      // a mesh gateway: its HaLow LAN address (.k on the mesh's /24)
      const ip = (((this.running[key]?.["halow"] ?? {}) as J)["lan"] as J | undefined)?.["ip"];
      if (typeof ip === "string" && ip) return ip;
    }
    if (this.network) return `${this.lanPrefix()}.${host}`;
    return key === "remote" ? this.remoteIp : `192.168.150.${host}`;
  }

  /** A station's HaLow MAC. */
  private halowMacOf(key: string): string {
    return key === "remote" ? "0C:5E:A1:00:DD:C4" : `0C:5E:A1:00:DE:${(0xd0 + Number(key.slice(3))).toString(16).toUpperCase()}`;
  }

  /** Whether station [key] is on the AP now (always, outside a simulated network); in a mesh, whether it is on the mesh. */
  associated(key: string): boolean {
    if (!this.network || key === "0E5EA100DD60") return true;
    if (this.units["0E5EA100DD60"]?.down || this.units[key]?.down) return false;
    if (this.meshMode("0E5EA100DD60")) return this.meshMembers().has(key);
    const a = (this.running["0E5EA100DD60"]?.["halow"] ?? {}) as J;
    const b = (this.running[key]?.["halow"] ?? {}) as J;
    if (b["mode"] !== "sta") return false;
    const norm = (h: J) => JSON.stringify([h["ssid"], h["open"] === true ? "" : h["pass"], h["open"] === true, h["region"] ?? "US"]);
    return norm(a) === norm(b);
  }

  /** The HaLow mode board [key] runs, or null. */
  runMode(key: string): string | null {
    const m = ((this.running[key]?.["halow"] ?? {}) as J)["mode"];
    return typeof m === "string" ? m : null;
  }

  /** Board [key] runs a mesh mode (mesh_gw or mesh_point). */
  meshMode(key: string): boolean {
    const m = this.runMode(key);
    return m === "mesh_gw" || m === "mesh_point";
  }

  /** A board's HaLow MAC as mesh peers list it (the USB board's is its own MAC). */
  meshMacOf(key: string): string {
    return key === "0E5EA100DD60" ? "0E:5E:A1:00:DD:60" : this.halowMacOf(key);
  }

  /**
   * The boards on the simulated mesh (the USB board runs a mesh mode): those up and running a mesh mode with the USB
   * board's mesh ID, password, region, channel and width, that reach the USB board over peer links both ends allow (an
   * empty halow.mesh_peers allows any peer).
   */
  meshMembers(): Set<string> {
    const out = new Set<string>();
    const usb = "0E5EA100DD60";
    if (!this.network || !this.meshMode(usb) || this.units[usb]?.down) return out;
    const sig = (k: string) => {
      const h = (this.running[k]?.["halow"] ?? {}) as J;
      return JSON.stringify([h["ssid"], h["open"] === true ? "" : h["pass"], h["open"] === true, h["region"] ?? "US", h["channel"] ?? null, h["bw"] ?? null]);
    };
    const peers = (k: string) => (Array.isArray(((this.running[k]?.["halow"] ?? {}) as J)["mesh_peers"]) ? (((this.running[k]!["halow"] as J)["mesh_peers"]) as unknown[]) : [])
      .filter((x): x is string => typeof x === "string" && x !== "").map((x) => x.toUpperCase());
    const allows = (a: string, b: string) => {
      const p = peers(a);
      return !p.length || p.includes(this.meshMacOf(b));
    };
    const want = sig(usb);
    const cands = this.stationKeys().filter((k) => this.meshMode(k) && !this.units[k]?.down && sig(k) === want);
    out.add(usb);
    for (let grew = true; grew;) {
      grew = false;
      for (const k of cands) {
        if (out.has(k)) continue;
        if ([...out].some((m) => allows(k, m) && allows(m, k))) {
          out.add(k);
          grew = true;
        }
      }
    }
    return out;
  }

  /** `halow.mesh` of board [key] (meshgwStatusJson): its role, the gateways it hears on the mesh, a point's selection. */
  meshStatusOf(key: string): J {
    const h = (this.running[key]?.["halow"] ?? {}) as J;
    const members = this.meshMembers();
    const name = (k: string) => String(((this.boardConfigs[k]?.["sys"] ?? {}) as J)["hostname"] ?? k);
    const heard = !members.has(key) ? [] : [...members].filter((k) => k !== key && this.runMode(k) === "mesh_gw" && Number(((this.running[k]!["halow"]) as J)["mesh_gw_id"]) >= 1)
      .map((k) => {
        const g = this.running[k]!["halow"] as J;
        const id = Number(g["mesh_gw_id"]);
        return { id, name: name(k), ip: this.ipOf(k), mac: this.meshMacOf(k), prio: Number(g["mesh_prio"] ?? 5), inet: true as boolean | null,
          pool: [100 + 25 * (id - 1), 124 + 25 * (id - 1)], age_s: 1, up_s: 3600, rx: 720, loss_pct: 0, reboots: 0, state: "fresh", conflict: "" } as J;
      });
    const dup = (list: J[]) => list.filter((g, i) => list.some((x, j) => j !== i && x["id"] === g["id"]));
    if (this.runMode(key) === "mesh_gw") {
      const k = Number(h["mesh_gw_id"] ?? 0);
      if (!(k >= 1)) return { role: "gw", multi: false };
      const oct = (ip: unknown) => Number(String(ip ?? "").split(".")[3]) || 0;
      const lan = (h["lan"] ?? {}) as J;
      const conflicts = heard.filter((g) => g["id"] === k).map((g) => ({ kind: "id", text: `${String(g["name"])} announces gateway number ${k}, this unit's`, since_s: 1 }));
      for (const g of heard) if (g["id"] === k) g["state"] = "conflict";
      return { role: "gw", multi: true, gw_id: k, prio: Number(h["mesh_prio"] ?? 5), share: [100 + 25 * (k - 1), 124 + 25 * (k - 1)],
        pool: [oct(lan["dhcp_start"]), oct(lan["dhcp_end"])], inet: true, inet_basis: "probe", listening: true, error: "", gws: heard,
        conflict: conflicts[0]?.text ?? "", conflicts };
    }
    const select = String(h["mesh_select"] ?? "auto");
    if (select === "off") return { role: "point", multi: false, select: "off" };
    const pin = this.meshPins[key] ?? 0;
    const best = [...heard].sort((a, b) => Number(a["prio"]) - Number(b["prio"]) || Number(a["id"]) - Number(b["id"]))[0];
    const pick = heard.find((g) => pin && g["id"] === pin) ?? (/^[1-4]$/.test(select) ? heard.find((g) => String(g["id"]) === select) : undefined) ?? best ?? null;
    for (const g of heard) {
      g["tier"] = 3;
      g["state"] = g === pick ? "selected" : "standby";
    }
    const conflicts = dup(heard).map((g) => ({ kind: "id", text: `two gateways announce number ${String(g["id"])}`, since_s: 1 }));
    return { role: "point", multi: !!pick, select, listening: true, active: !!pick, error: "", failback_s: Number(h["mesh_failback_s"] ?? 60), fail_s: Number(h["fail_s"] ?? 40),
      selected: pick ? pick["ip"] : null, selected_id: pick ? pick["id"] : 0, selected_name: pick ? pick["name"] : "", pinned: pick && pick["id"] === pin ? pin : 0,
      switches: pick ? 1 : 0, gws: heard, conflict: conflicts[0]?.text ?? "", conflicts };
  }

  /** Whether the phone routes [ip] (its USB link's own subnet or its remoteSubnets). */
  private routed(ip: string): boolean {
    const links = Array.isArray(this.config["usbLinks"]) ? (this.config["usbLinks"] as J[]) : [];
    const link = links.find((l) => l["serial"] === "0E5EA100DD60");
    if (!link) return false;
    const inNet = (cidr: string) => {
      const [net, len] = cidr.split("/");
      const n = (x: string) => x.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
      const m = Number(len) === 0 ? 0 : (~0 << (32 - Number(len))) >>> 0;
      return !!net && ((n(ip) & m) >>> 0) === ((n(net) & m) >>> 0);
    };
    const own = typeof link["gateway"] === "string" ? `${String(link["gateway"]).split(".").slice(0, 3).join(".")}.0/${Number(link["prefix"] ?? 24)}` : null;
    const remote = Array.isArray(link["remoteSubnets"]) ? (link["remoteSubnets"] as string[]) : [];
    return (!!own && inNet(own)) || remote.some(inNet);
  }

  /** The boards' firmware version. */
  get fw(): string {
    return this.opts.fw ?? "1.8.1";
  }

  /** The phone relays signed calls (node.sign). */
  get signs(): boolean {
    return this.opts.sign ?? fw19(this.fw);
  }

  /** The phone holds firmware images (node.blob). */
  get holdsBlobs(): boolean {
    return this.opts.blob ?? (this.signs && fw110(this.fw));
  }

  /** The boards take signed uploads and report sys.boot (1.10). */
  get ota(): boolean {
    return this.opts.ota ?? fw110(this.fw);
  }

  get router(): boolean {
    return this.opts.platform === "openwrt";
  }

  /** What a router or Linux board says it is. */
  private get board() {
    return this.opts.linux ? { model: LINUX_MODEL, os: LINUX_OS, arch: LINUX_ARCH } : { model: ROUTER_MODEL, os: ROUTER_OS, arch: ROUTER_ARCH };
  }

  /** Linux board: the capabilities it adds, and its accounts, as they are now. */
  private get linuxHello(): { caps: string[]; fields: J } {
    if (!this.opts.linux) return { caps: [], fields: {} };
    const a = this.accounts;
    return { caps: ["linux", ...(a && !a.refused ? ["linux.passwd"] : [])], fields: a ? { linuxUsers: a.report() } : {} };
  }

  /** Linux board: a password changed on the board itself, reported when connected. */
  changeLinuxPassword(user: LinuxUser, by = "board"): void {
    this.accounts?.change(user, by);
    this.sendLinuxUsers();
  }

  /** Linux board: the event about its accounts (after a change, or when it starts or stops taking passwords). */
  sendLinuxUsers(): void {
    if (this.accounts && this.ws?.readyState === WebSocket.OPEN) this.send({ t: "evt", time: Date.now(), kind: "linux.users.changed", data: { linuxUsers: this.accounts.report() } });
  }

  private rnd = () => {
    this.seed = (this.seed * 1103515245 + 12345) & 0x7fffffff;
    return this.seed / 0x7fffffff;
  };

  /** The app's rev: a hash of its config text (the same after a rollback to the same config). */
  get configRev() {
    return sha(canonical(this.config));
  }

  async enroll(code: string): Promise<EnrollResponse> {
    const res = await fetch(this.opts.enrollUrl ?? `${this.opts.server}/agent/v1/enroll`, {
      method: "POST",
      headers: { ...this.opts.headers, "content-type": "application/json" },
      body: JSON.stringify({ code, device: this.router
        ? { name: this.opts.name ?? "Simulated router", ...this.board, appVersion: "0.5.0-sim", appCode: 0, platform: "openwrt" }
        : { name: this.opts.name ?? "Simulated phone", model: "SIM-1", android: "14", appVersion: "1.5-sim", appCode: 99, root: true },
      ...(this.opts.needsTailnet ? { needsTailnet: true } : {}) }),
    });
    if (!res.ok) throw new Error(`enroll failed: ${res.status} ${await res.text()}`);
    const out = (await res.json()) as EnrollResponse;
    this.opts.token = out.token;
    this.opts.deviceId = out.deviceId;
    return out;
  }

  connect(): Promise<Welcome> {
    this.startArmWatch();
    const url = this.opts.server.replace(/^http/, "ws") + "/agent/v1/ws";
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers: { ...this.opts.headers, authorization: `Bearer ${this.opts.token}` } });
      this.ws = ws;
      let welcomed = false;
      ws.on("unexpected-response", (_req, res) => reject(new Error(`ws refused: ${res.statusCode}`)));
      ws.on("error", (e) => { if (!welcomed) reject(e); });
      ws.on("open", () => {
        const caps = ["config", "hotspot", "rc32", "node.http", "diag.ping", "logs", "location", "watch", ...(this.signs ? ["node.sign"] : []),
          ...((this.opts.usbPair ?? this.signs) ? ["usb.pair"] : []), ...(this.opts.tunnel && this.signs ? ["node.tunnel"] : []),
          ...((this.opts.confirmArm ?? this.signs) ? ["node.confirm"] : []), ...(this.holdsBlobs ? ["node.blob"] : [])];
        this.lastServerFrameAt = Date.now();
        const hook = this.helloHook ?? ((h: J) => h);
        this.send(hook(this.router
          ? { t: "hello", proto: 1, time: Date.now(), app: { version: "0.5.0-sim", code: 0 },
            device: { ...this.board, name: this.opts.name ?? "Simulated router", platform: "openwrt" },
            caps: [...caps, "openwrt", "tailscale-nodes", "usb-boards", "uplinks", ...this.linuxHello.caps], configRev: this.configRev,
            ...this.linuxHello.fields }
          : { t: "hello", proto: 1, time: Date.now(), app: { version: "1.5-sim", code: 99 },
            device: { model: "SIM-1", android: "14", root: true, name: this.opts.name ?? "Simulated phone" },
            caps, configRev: this.configRev }));
      });
      ws.on("ping", () => {
        if (!this.deaf) this.lastServerFrameAt = Date.now();
      });
      ws.on("message", (raw) => {
        if (this.ws !== ws || this.deaf) return;
        this.lastServerFrameAt = Date.now();
        const m = JSON.parse(raw.toString()) as J;
        this.received.push(m);
        if (m["t"] === "welcome") {
          welcomed = true;
          this.telemetry = m["telemetry"] as typeof this.telemetry;
          this.sendTel();
          this.schedule();
          // what waited for a connection (the confirms delivered while the server was out of reach)
          for (const e of this.queuedEvents.splice(0)) this.send(e);
          resolve(m as unknown as Welcome);
        } else if (m["t"] === "req") void this.onReq(m);
      });
      ws.on("close", (code, reason) => {
        this.log(`closed ${code} ${reason}`);
        if (this.timer) clearTimeout(this.timer);
      });
    });
  }

  close() {
    if (this.timer) clearTimeout(this.timer);
    for (const u of Object.values(this.units)) u.close();
    if (this.armTimer) clearInterval(this.armTimer);
    this.armTimer = null;
    this.ws?.close();
  }

  /** The connection to the server drops at once (no close handshake): the server sees it go; the boards run on. */
  dropConnection() {
    if (this.timer) clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.terminate();
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    const watched = Date.now() < this.watchUntil;
    const s = this.opts.intervalS ?? (watched ? this.telemetry.watchIntervalS : this.telemetry.intervalS);
    this.timer = setTimeout(() => {
      this.sendTel();
      this.schedule();
    }, s * 1000);
  }

  send(m: unknown) {
    this.ws?.send(JSON.stringify(m));
  }

  /* ---------------------------------------------------------------- the simulated world */

  get centre() {
    return { lat: this.opts.lat ?? 32.0853, lon: this.opts.lon ?? 34.7818 };
  }

  /** The remote unit drives a 600 m circle around the AP, one lap per 10 minutes. */
  remotePos(now = Date.now()) {
    const a = ((now - this.t0) / 600_000) * 2 * Math.PI;
    const c = this.centre;
    return { lat: c.lat + (600 / 111_320) * Math.sin(a), lon: c.lon + (600 / (111_320 * Math.cos(c.lat * Math.PI / 180))) * Math.cos(a) };
  }

  /** A board's GET /api/status: "usb" (the board on the USB), "remote", or a managed station's key ("sta2"…). */
  boardStatus(which: string, now = Date.now()): J {
    const key = which === "usb" ? "0E5EA100DD60" : which;
    const st = which === "usb" || which === "remote" ? this.boardStatus18(which, now) : this.stationStatus18(which);
    if (this.network) {
      const h = st["halow"] as J;
      const run = (this.running[key]?.["halow"] ?? {}) as J;
      const apRun = (this.running["0E5EA100DD60"]?.["halow"] ?? {}) as J;
      if (key === "0E5EA100DD60") {
        Object.assign(h, { mode: run["mode"] ?? h["mode"], ssid: run["ssid"] ?? h["ssid"], channel: run["channel"] ?? h["channel"], ip: `${this.lanPrefix()}.1`,
          clients: this.stationKeys().filter((k) => this.associated(k)).map((k) => ({ mac: this.halowMacOf(k), rssi: -62, state: "authorized" })) });
      } else {
        const on = this.associated(key);
        Object.assign(h, { mode: run["mode"] ?? h["mode"], ssid: run["ssid"] ?? h["ssid"], connected: on, ip: on ? this.ipOf(key) : null,
          channel: on ? apRun["channel"] ?? 28 : null });
      }
      if (this.meshMode(key)) h["mesh"] = this.meshStatusOf(key);
    }
    return this.with19(key, st, now);
  }

  /** [st] with what board [key]'s signed management (HaLowRouter 1.9) adds. */
  protected with19(key: string, st: J, now: number): J {
    const u = this.units[key];
    if (!u) return st;
    // HaLowRouter 1.9: its firmware, uptime since its own boot, signed management and what waits for a confirm
    const sys = st["sys"] as J;
    const login = this.runningLogins[key];
    Object.assign(sys, {
      fw: u.fw, uptime: u.uptimeS(now), default_pass: !login || login.pass === "admin",
      ...(this.ota ? { boot: u.boot } : {}),
      caps: { halow_modes: ["off", "ap", "sta", "mesh_gw", "mesh_point"], regions: null, wifi: true, eth: true, max_uplinks: 4, mesh_gw_max: 4,
        mgmt: { api: 1, sign: true, enc: true, confirm: true, check: true, rev: true, mask: true, fw_verify: true,
          tunnel: key === "0E5EA100DD60" && !!this.opts.tunnel, ...(this.ota ? { ota: true } : {}) } },
      mgmt: { paired: u.paired, kid: u.kid, auth_fail: u.authFail, last_ok_s: u.lastOkAt ? Math.round((now - u.lastOkAt) / 1000) : null },
      config_pending: u.pendingJson(now),
    });
    return st;
  }

  /** A managed station's status before 1.9's additions. */
  private stationStatus18(key: string): J {
    const fm = this.units[key]?.opts.fm ?? "000000000000";
    const sys = (this.boardConfigs[key]?.["sys"] ?? {}) as J;
    return {
      sys: { fw: "1.8.1", hostname: String(sys["hostname"] ?? key), uptime: 5000, heap_free: 99000, temp_c: 40, mac: fm.match(/../g)!.join(":"), board: "rc32",
        halow_backend: "heltec" },
      halow: { mode: "sta", connected: true, mac: this.halowMacOf(key), ip: this.ipOf(key), ssid: "halow-lab", bssid: "0E:5E:A1:00:DD:60", channel: 28, rssi: -61,
        clients: [] },
      battery: { enabled: false, state: "off" },
      gps: { enabled: false },
    };
  }

  private boardStatus18(which: "usb" | "remote", now: number): J {
    const pos = which === "usb" ? this.centre : this.remotePos(now);
    const d = metres(this.centre, this.remotePos(now));
    const r = rssiAt(d, this.rnd);
    if (which === "usb") {
      return {
        sys: { fw: "1.8.1", hostname: "halow-router-dd60", uptime: this.usbUptimeS(now), heap_free: 105000 + Math.round(this.rnd() * 5000),
          temp_c: 35 + this.rnd() * 3, mac: "0E:5E:A1:00:DD:60", board: "rc32", halow_backend: "heltec" },
        halow: { mode: "ap", started: true, connected: true, mac: "0E:5E:A1:00:DD:60", ip: "192.168.150.1", ssid: "halow-lab",
          bssid: "0E:5E:A1:00:DD:60", channel: 28, bw: 8, freq_khz: 916000, clients: [{ mac: "0C:5E:A1:00:DD:C4", rssi: r - 2, state: "authorized" }] },
        battery: { enabled: true, state: "ok", voltage: 3.9, percent: 70 },
        gps: { enabled: true, state: "fix", fix: true, lat: pos.lat, lon: pos.lon, alt_m: 30, sats_used: 9, hdop: 0.9, fix_age_s: 1 },
        usb: { mode: "wan", ip: "10.48.2.2" },
      };
    }
    return {
      sys: { fw: "1.8.1", hostname: "halow-router-ddc4", uptime: 7200, heap_free: 98000, temp_c: 42, mac: "0E:5E:A1:00:DD:C4", board: "rc32", halow_backend: "heltec" },
      halow: { mode: "sta", connected: true, mac: "0C:5E:A1:00:DD:C4", ip: "192.168.150.100", ssid: "halow-lab", bssid: "0E:5E:A1:00:DD:60", channel: 28, rssi: r, clients: [] },
      battery: { enabled: true, state: "ok", voltage: 4.1, percent: 95 },
      gps: { enabled: true, state: "fix", fix: true, lat: pos.lat, lon: pos.lon, alt_m: 25, sats_used: 8, hdop: 1.1, fix_age_s: 1 },
    };
  }

  /** The USB board's uptime (seconds) at [now]. */
  private usbUptimeS(now: number) {
    return Math.round((now - this.t0) / 1000) + 3600;
  }

  boardClients(now = Date.now()): J {
    const c = this.boardClients18(now);
    const usb = this.units["0E5EA100DD60"];
    const remote = this.units["remote"];
    if (!usb || !remote) return c;
    if (this.network) {
      // the AP's network as it is: itself and the stations on it now, at their addresses in its HaLow LAN
      const self = (c["units"] as J[]).find((x) => x["self"] === true)!;
      Object.assign(self, { fm: usb.opts.fm, mg: usb.paired ? 2 : 1, fw: usb.fw, uptime_s: usb.uptimeS(now) });
      // a mesh member's HaLow role, as the firmware's clients list names it: gate (a mesh gateway) or mesh (a point)
      const role = (k: string) => (this.runMode(k) === "mesh_gw" ? "gate" : this.runMode(k) === "mesh_point" ? "mesh" : k === "0E5EA100DD60" ? "ap" : "sta");
      if (this.meshMode("0E5EA100DD60")) self["ifs"] = [["halow", role("0E5EA100DD60"), true], ["usb", "wan", true]];
      const on = this.stationKeys().filter((k) => this.associated(k));
      const name = (k: string) => String(((this.boardConfigs[k]?.["sys"] ?? {}) as J)["hostname"] ?? k);
      return {
        self: "halow-router-dd60", share: true,
        units: [self, ...on.map((k) => {
          const u = this.units[k]!;
          return { name: name(k), ip: this.ipOf(k), mac: this.halowMacOf(k), parent: "halow-router-dd60", gw: `${this.lanPrefix()}.1`, fw: u.fw, self: false,
            age_s: 2, up_rssi: -60, up_rtt_ms: 12, up_loss: 0, up_age_s: 2, ifs: [["halow", role(k), true]], battery: null, gps: null,
            uptime_s: u.uptimeS(now), fm: u.opts.fm, mg: u.paired ? 2 : 1 };
        })],
        devices: [
          ...on.map((k) => ({ mac: this.halowMacOf(k), ip: this.ipOf(k), name: name(k), iface: "halow", unit: "halow-router-dd60", rssi: -62,
            state: "authorized", kind: "router", active: true, last_seen_s: 1, rtt_ms: 12, loss: 0 })),
          { mac: SIM_PHONE_USB_MAC, ip: "10.48.2.1", name: "", iface: "usb", unit: "halow-router-dd60", rssi: null, kind: "client", active: true, last_seen_s: 0,
            rtt_ms: null, loss: null },
        ],
      };
    }
    // HaLowRouter 1.9 shares each unit's factory MAC and whether it can be (or is) managed signed
    for (const x of c["units"] as J[]) {
      const u = x["self"] === true ? usb : x["name"] === "halow-router-ddc4" ? remote : null;
      if (!u) continue;
      Object.assign(x, { fm: u.opts.fm, mg: u.paired ? 2 : 1, fw: u.fw, uptime_s: u.uptimeS(now), ...(u === remote ? { ip: this.remoteIp } : {}) });
    }
    for (const x of c["devices"] as J[]) if (x["mac"] === "0C:5E:A1:00:DD:C4") x["ip"] = this.remoteIp;
    return c;
  }

  /** The remote unit's address on the HaLow LAN (tests move it). */
  remoteIp = "192.168.150.100";

  private boardClients18(now: number): J {
    const d = metres(this.centre, this.remotePos(now));
    const r = rssiAt(d, this.rnd);
    const rtt = Math.round(8 + d / 40 + this.rnd() * 10);
    const loss = r < -95 ? 50 : r < -88 ? 12 : 0;
    // further stations, still at fixed places around the AP
    const more = Array.from({ length: Math.max(0, (this.opts.stations ?? 1) - 1) }, (_, i) => {
      const n = i + 2;
      const hex = (0xd0 + n).toString(16).toUpperCase();
      return { name: `halow-sta-${n}`, ip: `192.168.150.${100 + n}`, mac: `0C:5E:A1:00:DE:${hex}`, parent: "halow-router-dd60",
        gw: "192.168.150.1", fw: "1.8.1", self: false, age_s: 4, up_rssi: -60 - n, up_rtt_ms: 10 + n, up_loss: 0, up_age_s: 2,
        ifs: [["halow", "sta", true]], battery: null, gps: null, uptime_s: 5000 + 100 * n + 4 };
    });
    return {
      self: "halow-router-dd60", share: true,
      units: [
        { name: "halow-router-dd60", ip: "10.48.2.2", mac: "", parent: "", gw: "10.48.2.1", fw: "1.8.1", self: true, age_s: 0,
          up_rssi: null, up_rtt_ms: 2, up_loss: 0, up_age_s: 1,
          ifs: [["halow", "ap", true], ["usb", "wan", true]], battery: 70, gps: { state: "fix", sats: 9 }, uptime_s: this.usbUptimeS(now) },
        { name: "halow-router-ddc4", ip: "192.168.150.100", mac: "0C:5E:A1:00:DD:C4", parent: "halow-router-dd60", gw: "192.168.150.1",
          fw: "1.8.1", self: false, age_s: 3, up_rssi: r, up_rtt_ms: rtt, up_loss: loss, up_age_s: 2,
          ifs: [["halow", "sta", true], ["wifi", "ap", true], ["eth", "lan", true]], battery: 95, gps: { state: "fix", sats: 8 }, uptime_s: 7203 },
        ...more,
      ],
      devices: [
        { mac: "0C:5E:A1:00:DD:C4", ip: "192.168.150.100", name: "halow-router-ddc4", iface: "halow", unit: "halow-router-dd60",
          rssi: r - 2, state: "authorized", kind: "router", active: true, last_seen_s: 1, rtt_ms: rtt + 3, loss },
        { mac: SIM_PHONE_USB_MAC, ip: "10.48.2.1", name: "", iface: "usb", unit: "halow-router-dd60",
          rssi: null, kind: "client", active: true, last_seen_s: 0, rtt_ms: null, loss: null },
        { mac: "02:1A:7D:30:44:11", ip: "192.168.120.20", name: "camera", iface: "eth", unit: "halow-router-ddc4",
          rssi: null, kind: "client", active: true, last_seen_s: 2, rtt_ms: 1, loss: 0 },
        { mac: "5E:21:9A:0B:C3:77", ip: "192.168.105.100", name: "tablet", iface: "wifi", unit: "halow-router-ddc4",
          rssi: -54, kind: "client", active: true, last_seen_s: 4, rtt_ms: 3, loss: 0 },
      ],
    };
  }

  snapshot(now = Date.now()): J {
    const groups = (this.config["groups"] as J[]) ?? [];
    const clients = [
      { mac: "3C:22:FB:10:7A:02", groupId: groups[0]?.["id"] ?? "g1", ip: "192.168.44.101", hostname: "laptop", rssi: -55 + Math.round(this.rnd() * 6),
        linkDownKbps: 72200, linkUpKbps: 65000, uploadBytes: 1_000_000, downloadBytes: 9_000_000, uploadRate: Math.round(this.rnd() * 20000),
        downloadRate: Math.round(this.rnd() * 200000), connectedSince: this.t0 },
      { mac: "DA:64:0C:CC:51:6F", groupId: groups[1]?.["id"] ?? "g2", ip: "192.168.45.100", hostname: "phone", rssi: -67 + Math.round(this.rnd() * 6),
        linkDownKbps: 24000, linkUpKbps: 18000, uploadBytes: 200_000, downloadBytes: 3_000_000, uploadRate: 300, downloadRate: 4000, connectedSince: this.t0 },
    ];
    const prof = (this.config["profiles"] as J[]).find((p) => p["id"] === this.state.profileId);
    if (this.router) return this.routerSnapshot(now, clients, prof);
    return {
      time: now,
      watch: now < this.watchUntil,
      phone: {
        configRev: this.configRev,
        engine: { state: this.state.engine, backend: "ROOT", profileId: this.state.profileId, ssid: prof?.["ssid"] ?? "SimNet",
          channel: prof?.["channel"] ?? 6, frequencyMhz: 0, iface: "wlan1", upstream: "wlan0", reason: "" },
        clients: this.state.engine === "RUNNING" ? clients : [],
        battery: { pct: 80 - Math.round((now - this.t0) / 600_000), charging: false, tempC: 31.5 },
        location: this.telemetry.location ? { lat: this.centre.lat, lon: this.centre.lon, accM: 8, altM: 30, time: now } : null,
      },
      rc32: [{
        linkId: "u1", serial: "0E5EA100DD60", name: "RC32 DD60", mode: "PHONE_ROUTER", iface: "usb0", ip: "10.48.2.2", phoneIp: "10.48.2.1",
        up: true, error: null,
        statusAt: this.boardFrozenAt ?? now, status: this.boardStatus("usb", this.boardFrozenAt ?? now),
        clientsAt: this.boardFrozenAt ?? now, clients: this.boardClients(this.boardFrozenAt ?? now),
      }],
    };
  }

  /** The rc32 part of a snapshot: the board on the USB. */
  private rc32Snapshot(now: number): J[] {
    return [{
      linkId: "u1", serial: "0E5EA100DD60", name: "RC32 DD60", mode: "PHONE_ROUTER", iface: "usb0", ip: "10.48.2.2",
      phoneIp: "10.48.2.1", up: true, error: null,
      statusAt: this.boardFrozenAt ?? now, status: this.boardStatus("usb", this.boardFrozenAt ?? now),
      clientsAt: this.boardFrozenAt ?? now, clients: this.boardClients(this.boardFrozenAt ?? now),
    }];
  }

  /** A router's telemetry (P5): no battery, its fixed position, and the router's own parts. */
  private routerSnapshot(now: number, clients: J[], prof: J | undefined): J {
    const loc = this.config["location"] as { lat: number; lon: number } | null | undefined;
    const groups = (this.config["groups"] as J[]) ?? [];
    return {
      time: now,
      watch: now < this.watchUntil,
      phone: {
        configRev: this.configRev,
        engine: { state: this.state.engine, backend: "segapd", profileId: this.state.profileId, ssid: prof?.["ssid"] ?? "DepotNet",
          channel: prof?.["channel"] ?? 6, frequencyMhz: 2437, iface: "br-sg-g1", upstream: "wan", reason: "" },
        clients: this.state.engine === "RUNNING" ? clients : [],
        battery: null,
        location: loc ? { lat: loc.lat, lon: loc.lon, accM: null, altM: null, time: null, source: "fixed" } : null,
      },
      rc32: this.rc32Snapshot(now),
      router: {
        uptimeS: Math.round((now - this.t0) / 1000) + 86_400, memAvailMB: 142, flashFreeKB: 3_112,
        storage: { path: "/mnt/sda1", freeMB: 28_904 },
        radios: [
          { name: "radio0", band: "2g", channel: prof?.["channel"] ?? 6, sharedWithUplink: false, up: true },
          { name: "radio1", band: "5g", channel: 36, sharedWithUplink: true, up: true },
        ],
      },
      uplinks: [
        { name: "wan", device: "eth0.2", up: true, gateway: "192.168.1.1", metric: 10, internet: true, ip: "192.168.1.23" },
        { name: "wwan", device: "apcli0", up: true, gateway: "192.168.8.1", metric: 20, internet: true, ip: "192.168.8.140" },
        { name: "tethering", device: "usb1", up: false, gateway: null, metric: 30, internet: false, ip: null },
      ],
      ts: Object.entries(this.tsState).filter(([g]) => groups.some((x) => x["id"] === g)).map(([g, state]) => {
        const grp = groups.find((x) => x["id"] === g)!;
        return {
          group: g, state, hostname: `segap-${String(grp["name"]).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          ip: state === "Running" ? "100.64.7.20" : null,
          authUrl: state === "NeedsLogin" ? "https://login.tailscale.com/a/" + "51mr0u7er" : null,
          exit: null, subnet: grp["shareSubnet"] ? { cidr: "192.168.45.0/24", approved: false } : null, version: "1.106.6", memMB: 24,
        };
      }),
    };
  }

  sendTel() {
    const snap = this.snapshot();
    this.send({ t: "tel", seq: ++this.seq, ...(this.telHook ? this.telHook(snap) : snap) });
  }

  /**
   * Uploads telemetry "buffered while offline" (`tel.batch`) for the past [times], as if the phone (and the
   * RC32 on its USB, with its GPS) had been at [at] then.
   */
  sendBatch(times: number[], at?: { lat: number; lon: number }) {
    const { lat, lon } = this.opts;
    if (at) Object.assign(this.opts, at);
    try {
      this.send({ t: "tel.batch", items: times.map((time) => ({ seq: ++this.seq, ...this.snapshot(time) })) });
    } finally {
      this.opts.lat = lat;
      this.opts.lon = lon;
    }
  }

  /* ---------------------------------------------------------------- ops */

  private ok(id: unknown, data: unknown = {}) {
    this.send({ t: "res", id, ok: true, data });
  }

  private err(id: unknown, code: string, message: string, details?: unknown) {
    this.send({ t: "res", id, ok: false, error: { code, message, details } });
  }

  /** What a special kind of device answers itself (esp32.ts); null: as below. */
  protected answer(_op: string, _args: J): OpAnswer | null {
    return null;
  }

  /** GET /api/clients of board [key]. */
  protected clientsOf(_key: string): J {
    return this.boardClients();
  }

  private async onReq(m: J) {
    const id = m["id"];
    const args = (m["args"] ?? {}) as J;
    try {
      const hooked = this.opHook?.(String(m["op"]), args) ?? this.answer(String(m["op"]), args);
      if (hooked?.err) return this.err(id, hooked.err.code, hooked.err.message, hooked.err.details);
      if (hooked) return this.ok(id, hooked.ok ?? {});
      switch (m["op"]) {
        case "config.get":
          return this.ok(id, { config: this.config, rev: this.configRev });
        case "config.put": {
          if (args["baseRev"] !== this.configRev) return this.err(id, "conflict", "changed on the phone", { config: this.config, rev: this.configRev });
          const c = args["config"] as J;
          const problems: string[] = [];
          for (const g of (c["groups"] as J[]) ?? []) {
            const p = String(g["password"] ?? "");
            if (p.length < 8 || p.length > 63) problems.push(`${g["name"]}: the password needs 8-63 characters`);
          }
          if (problems.length) return this.err(id, "invalid", problems.join("; "), problems);
          // like the app, fill in what the input left out (the server must store what was saved)
          for (const g of (c["groups"] as J[]) ?? []) if (g["leaseHours"] === undefined) g["leaseHours"] = 12;
          this.config = c;
          return this.ok(id, { rev: this.configRev, applied: this.state.engine !== "RUNNING", config: this.config });
        }
        case "profile.select": {
          const pid = String(args["id"]);
          if (!(this.config["profiles"] as J[]).some((p) => p["id"] === pid)) return this.err(id, "invalid", "no such profile");
          this.state.profileId = pid;
          this.config = { ...this.config, activeProfile: pid };
          this.sendTel();
          return this.ok(id, { rev: this.configRev, config: this.config });
        }
        case "hotspot.start":
          this.state.engine = "RUNNING";
          this.sendTel();
          return this.ok(id, { state: "RUNNING" });
        case "hotspot.stop":
          this.state.engine = "STOPPED";
          this.sendTel();
          return this.ok(id, { state: "STOPPED" });
        case "network.enable": {
          const g = (this.config["groups"] as J[]).find((x) => x["id"] === args["groupId"]);
          if (!g) return this.err(id, "invalid", "no such network");
          g["enabled"] = args["on"] === true;
          return this.ok(id, { rev: this.configRev, config: this.config });
        }
        case "status.get": {
          const snap = this.snapshot();
          return this.ok(id, this.telHook ? this.telHook(snap) : snap);
        }
        case "watch.set": {
          const s = Math.max(0, Math.min(300, Number(args["seconds"]) || 0));
          this.watchUntil = s ? Date.now() + s * 1000 : 0;
          this.schedule();
          return this.ok(id, { until: this.watchUntil });
        }
        case "logs.get":
          return this.ok(id, { text: `simulated ${args["kind"]} log\nline 2\n` });
        case "diag.ping": {
          const n = Number(args["count"]) || 4;
          return this.ok(id, { sent: n, received: n, lossPct: 0, rttMinMs: 1.2, rttAvgMs: 2.5, rttMaxMs: 4.1, output: `PING ${args["target"]}: ${n} packets` });
        }
        case "node.http": {
          this.httpCalls.push(structuredClone(args));
          const hooked = this.httpHook?.(args);
          if (hooked) return this.ok(id, hooked);
          // an agent with node.sign refuses the destructive paths unless the server marks the call dangerous
          if (this.signs && DANGEROUS.includes(String(args["path"])) && args["dangerous"] !== true) {
            return this.err(id, "forbidden", `${String(args["path"])} needs the server to mark the call dangerous`);
          }
          if (this.signs && isObj(args["headers"])) {
            // the relay's checks: one header only, at most 512 characters, never with a Basic login
            const h = args["headers"] as J;
            if (Object.keys(h).some((k) => k !== "X-HLR-Auth") || String(h["X-HLR-Auth"] ?? "").length > 512) return this.err(id, "invalid", "headers: X-HLR-Auth only");
            if (args["auth"]) return this.err(id, "invalid", "X-HLR-Auth and auth together");
          }
          const r = this.relayHttp(args);
          if ("err" in r) return this.err(id, r.err.code, r.err.message, r.err.details);
          if (this.loseAnswerOf.delete(String(args["path"]))) return this.err(id, "unavailable", "Can't reach the board: reading the answer: connection reset by peer");
          return this.ok(id, r.ok);
        }
        case "usb.pair":
          return this.usbPair(id, args);
        case "node.blob.put":
        case "node.blob.drop": {
          if (!this.holdsBlobs) return this.err(id, "unknown_op", `unknown op ${String(m["op"])}`);
          const r = m["op"] === "node.blob.put" ? this.blobPut(args) : this.blobDrop(args);
          if ("err" in r) return this.err(id, r.err.code, r.err.message, r.err.details);
          return this.ok(id, r.ok);
        }
        case "node.confirm.arm":
          return this.armConfirms(id, args);
        case "node.confirm.cancel": {
          const arm = this.arms.get(String(args["armId"] ?? ""));
          if (!arm) return this.ok(id, { cancelled: false, delivered: null });
          if (arm.started) return this.ok(id, { cancelled: false, delivered: arm.delivered });
          this.arms.delete(arm.armId);
          return this.ok(id, { cancelled: true });
        }
        case "ts.authkey": {
          if (!this.router && !this.phoneTsNodes) return this.err(id, "unknown_op", "unknown op ts.authkey");
          const group = String(args["group"] ?? "");
          if (!(group in this.tsState)) return this.err(id, "invalid", `network ${group} has no Tailscale node`);
          const key = String(args["key"] ?? "");
          if (!/^tskey-auth-/.test(key)) return this.err(id, "invalid", "not an auth key");
          this.tsKeys.push({ group, key });
          if (typeof args["hostname"] === "string") this.tsHostnames.push({ group, hostname: args["hostname"] });
          if (this.tsHang) return;
          if (this.tsDelayMs) await new Promise((r) => setTimeout(r, this.tsDelayMs));
          if (this.tsRefuse) return this.err(id, this.tsRefuse, "tailscale up: invalid key: unable to validate API key");
          this.tsState[group] = "Running";
          this.sendTel();
          return this.ok(id, { state: "Running" });
        }
        case "ts.logout": {
          if (!this.router && !this.phoneTsNodes) return this.err(id, "unknown_op", "unknown op ts.logout");
          const group = String(args["group"] ?? "");
          if (!(group in this.tsState)) return this.err(id, "invalid", `network ${group} has no Tailscale node`);
          this.tsLogouts.push(group);
          this.tsState[group] = "NeedsLogin";
          this.sendTel();
          return this.ok(id, { state: "NeedsLogin" });
        }
        case "linux.passwd.set": {
          if (!this.accounts) return this.err(id, "unknown_op", "unknown op linux.passwd.set");
          const a = args as unknown as LinuxPasswdSetArgs;
          const r = this.accounts.set(a);
          this.log(`linux.passwd.set ${a.user}: ${"ok" in r ? "set" : r.err.code}`);
          if (this.loseLinuxAnswer) return this.dropConnection();
          return "ok" in r ? this.ok(id, r.ok) : this.err(id, r.err.code, r.err.message, r.err.details);
        }
        case "rc32.login.set":
          this.boardLogins[String(args["serial"])] = { user: String(args["user"] ?? ""), pass: String(args["pass"] ?? "") };
          return this.ok(id);
        default:
          return this.err(id, "unknown_op", `unknown op ${String(m["op"])}`);
      }
    } catch (e) {
      return this.err(id, "failed", (e as Error).message);
    }
  }

  /**
   * The board [key] ("0E5EA100DD60" or "remote") restarts: like the firmware, it then runs the admin login of
   * its saved config (a config saved with apply=0 included).
   */
  restartBoard(key: string) {
    if (this.boardConfigs[key]) this.running[key] = structuredClone(this.boardConfigs[key]!);
    delete this.meshPins[key];
    const sys = (this.boardConfigs[key]?.["sys"] ?? {}) as J;
    if (typeof sys["admin_pass"] === "string" && sys["admin_pass"] !== "") {
      this.runningLogins[key] = { user: String(sys["admin_user"] ?? "admin"), pass: sys["admin_pass"] };
    }
  }

  /** Which simulated board a node.http call is for: "0E5EA100DD60" (the USB board), "remote", or null. */
  protected boardKey(a: J): string | null {
    const target = (a["target"] ?? {}) as { serial?: string; ip?: string };
    if (target.serial === "0E5EA100DD60") return "0E5EA100DD60";
    if (!target.ip) return null;
    if (!this.network && target.ip === this.remoteIp) return "remote";
    return this.stationKeys().find((k) => this.ipOf(k) === target.ip && (k !== "remote" || this.network || target.ip === this.remoteIp)) ?? null;
  }

  /**
   * node.http as the phone relays it (after its header and dangerous-path checks): a tunnel target through the USB board
   * (cap node.tunnel: the lease's token, an allowed destination, a signed request), an address only when the phone routes
   * it (`enforceRoutes`), a station only while it is on the AP (`network`), a board that is restarting or made
   * unreachable answers nothing.
   */
  relayHttp(args: J): { ok: J } | { err: { code: string; message: string; details?: unknown } } {
    if (args["bodyBlob"] !== undefined) {
      const up = this.blobUpload(args);
      if ("err" in up) return up;
      args = { ...args, _upload: up };
    }
    const target = (args["target"] ?? {}) as { serial?: string; ip?: string; via?: { serial?: string; port?: number; token?: string }; port?: number };
    if (target.via) {
      if (!this.opts.tunnel || !this.signs) return { err: { code: "invalid", message: "this phone has no tunnels" } };
      const h = isObj(args["headers"]) ? (args["headers"] as J) : {};
      if (typeof h["X-HLR-Auth"] !== "string") return { err: { code: "invalid", message: "a tunnelled request must carry X-HLR-Auth" } };
      if (args["auth"]) return { err: { code: "invalid", message: "no Basic login through a tunnel" } };
      if (target.via.serial !== "0E5EA100DD60" || typeof target.via.token !== "string" || !/^[0-9a-f]{32}$/.test(target.via.token)) {
        return { err: { code: "invalid", message: "via: not a board on this phone's USB, or a bad token" } };
      }
      const via = this.units["0E5EA100DD60"];
      if (!via || via.down) return { err: { code: "unavailable", message: "the via unit does not answer", details: { tunnel: "via" } } };
      this.tunnelCalls.push(structuredClone(args));
      const refused = via.leaseProblem(target.via.token);
      if (refused) return { err: { code: "unavailable", message: "HLRT1 ERR token no such lease", details: { tunnel: "token" } } };
      const key = this.stationKeys().find((k) => this.ipOf(k) === target.ip);
      if (!key || (target.port ?? 80) !== 80) return { err: { code: "unavailable", message: "HLRT1 ERR dest not allowed", details: { tunnel: "dest" } } };
      if (this.unreachable.has(key) || this.units[key]?.down || !this.associated(key)) {
        return { err: { code: "unavailable", message: "HLRT1 ERR connect the destination did not accept", details: { tunnel: "connect" } } };
      }
      return { ok: this.nodeHttp({ ...args, target: { ip: target.ip } }) };
    }
    if (target.ip && this.opts.enforceRoutes && !this.routed(target.ip)) {
      return { err: { code: "forbidden", message: `${target.ip} is not in a subnet this phone routes to the RC32` } };
    }
    const key = this.boardKey(args);
    if (key && this.unreachable.has(key)) return { err: { code: "unavailable", message: "the board does not answer" } };
    if (key && this.units[key]?.down) return { err: { code: "unavailable", message: "the board does not answer (restarting)" } };
    if (key && !this.units[key]?.opts.usb && key !== "0E5EA100DD60" && !this.associated(key)) return { err: { code: "timeout", message: "no answer (not on the AP's network)" } };
    return { ok: this.nodeHttp(args) };
  }

  /**
   * `node.blob.put` (PROTOCOL.md "Firmware images from the server"): a piece at `offset`, in order (else `invalid` with
   * `details.received`); complete once `received == size` and the SHA-256 matched (a mismatch drops it: `invalid`).
   * At most 2 blobs of at most 8 MiB, pieces of at most 192 KiB.
   */
  blobPut(args: J): { ok: J } | { err: { code: string; message: string; details?: unknown } } {
    const blobId = String(args["blobId"] ?? "");
    const size = Number(args["size"]);
    const sha = String(args["sha256"] ?? "");
    const offset = Number(args["offset"]);
    const data = typeof args["data"] === "string" ? Buffer.from(args["data"], "base64") : null;
    this.blobOps.push({ op: "put", blobId, offset, bytes: data?.length ?? 0, size });
    if (!BLOB_ID_RE.test(blobId) || !Number.isInteger(size) || size < 1 || size > BLOB_MAX_BYTES || !/^[0-9a-f]{64}$/.test(sha) || !Number.isInteger(offset)
      || !data || data.length > BLOB_PIECE_BYTES || (data.length === 0 && size > 0)) {
      return { err: { code: "invalid", message: "bad blob piece" } };
    }
    let b = this.blobs.get(blobId);
    if (!b) {
      if (this.blobs.size >= BLOB_MAX_HELD) return { err: { code: "busy", message: "two blobs held already" } };
      b = { size, sha256: sha, pieces: [], received: 0, complete: false, at: Date.now() };
      this.blobs.set(blobId, b);
    }
    if (b.size !== size || b.sha256 !== sha) return { err: { code: "invalid", message: "size or sha256 differ from the blob's", details: { received: b.received } } };
    if (offset !== b.received || b.received + data.length > size) {
      return { err: { code: "invalid", message: `the next piece starts at ${b.received}`, details: { received: b.received } } };
    }
    b.pieces.push(data);
    b.received += data.length;
    b.at = Date.now();
    if (b.received === size) {
      const whole = Buffer.concat(b.pieces);
      if (createHash("sha256").update(whole).digest("hex") !== sha) {
        this.blobs.delete(blobId);
        return { err: { code: "invalid", message: "the blob's SHA-256 does not match: dropped" } };
      }
      b.pieces = [whole];
      b.complete = true;
    }
    return { ok: { blobId, received: b.received, complete: b.complete } };
  }

  blobDrop(args: J): { ok: J } | { err: { code: string; message: string; details?: unknown } } {
    const blobId = String(args["blobId"] ?? "");
    this.blobOps.push({ op: "drop", blobId });
    return { ok: { dropped: this.blobs.delete(blobId) } };
  }

  /**
   * node.http with `bodyBlob`: POST /api/ota only, a complete blob, X-HLR-Auth, no body; the image goes as the file part
   * of multipart/form-data with the phone's own boundary (the unit is given the image and the content type it would see).
   */
  private blobUpload(args: J): { image: Buffer; contentType: string } | { err: { code: string; message: string } } {
    const bb = isObj(args["bodyBlob"]) ? (args["bodyBlob"] as J) : null;
    if (!bb) return { err: { code: "invalid", message: "no bodyBlob" } };
    if (!this.holdsBlobs) return { err: { code: "invalid", message: "this phone holds no blobs" } };
    const h = isObj(args["headers"]) ? (args["headers"] as J) : {};
    if (args["method"] !== "POST" || args["path"] !== "/api/ota" || typeof h["X-HLR-Auth"] !== "string" || args["body"] !== undefined) {
      return { err: { code: "invalid", message: "bodyBlob: a signed POST to /api/ota without a body" } };
    }
    const b = this.blobs.get(String(bb["blobId"] ?? ""));
    if (!b || !b.complete) return { err: { code: "invalid", message: "no such complete blob" } };
    if (typeof bb["field"] !== "string" || typeof bb["filename"] !== "string") return { err: { code: "invalid", message: "bodyBlob needs field and filename" } };
    b.at = Date.now();
    const image = this.uploadTamper ? this.uploadTamper(Buffer.from(b.pieces[0]!)) : b.pieces[0]!;
    return { image, contentType: `multipart/form-data; boundary=----segapsim${randomBytes(6).toString("hex")}` };
  }

  /** `node.confirm.arm`: keeps the confirms; they are delivered after `downMs` without a frame from the server. */
  private armConfirms(id: unknown, args: J) {
    const armId = String(args["armId"] ?? "");
    const confirms = Array.isArray(args["confirms"]) ? (args["confirms"] as J[]) : [];
    const downMs = Number(args["downMs"]);
    const validMs = Number(args["validMs"]);
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(armId) || !confirms.length || confirms.length > 16 || !(downMs >= 1000 && downMs <= 60_000) || !(validMs >= 1000 && validMs <= 120_000)) {
      return this.err(id, "invalid", "bad arm");
    }
    for (const cf of confirms) {
      const h = isObj(cf["headers"]) ? (cf["headers"] as J) : {};
      if (cf["method"] !== "POST" || !["/api/config/confirm", "/api/fwup/confirm"].includes(String(cf["path"])) || typeof h["X-HLR-Auth"] !== "string" || cf["auth"]) {
        return this.err(id, "invalid", "an armed confirm must be a signed POST to a confirm path");
      }
    }
    if (!this.arms.has(armId) && this.arms.size >= 8) return this.err(id, "busy", "too many arms");
    this.arms.set(armId, { armId, downMs, validMs, armedAt: Date.now(), confirms: structuredClone(confirms), started: false, delivered: 0 });
    return this.ok(id, { armId, armed: confirms.length });
  }

  /** The arms' watch: one past its validity is dropped; one whose server has been silent for downMs is delivered. */
  private checkArms() {
    const now = Date.now();
    for (const arm of [...this.arms.values()]) {
      if (arm.started) continue;
      if (now > arm.armedAt + arm.validMs) {
        this.arms.delete(arm.armId);
        continue;
      }
      if (now - this.lastServerFrameAt >= arm.downMs) void this.deliverArm(arm);
    }
  }

  /** Delivers [arm]'s confirms in order, stopping at the first that fails or is not 2xx; then reports them (queued while offline). */
  private async deliverArm(arm: SimArm) {
    arm.started = true;
    const results: J[] = [];
    for (let i = 0; i < arm.confirms.length; i++) {
      const r = this.relayHttp(arm.confirms[i]!);
      arm.delivered = i + 1;
      if ("err" in r) {
        results.push({ index: i, status: null, error: { code: r.err.code, message: r.err.message } });
        break;
      }
      const res = r.ok as { status: number; body?: string; headers?: Record<string, string> };
      results.push({ index: i, status: res.status, body: res.body ?? "", headers: res.headers ?? {} });
      if (res.status < 200 || res.status >= 300) break;
    }
    this.arms.delete(arm.armId);
    this.deliveries.push({ armId: arm.armId, results });
    // the connection that went silent counts as dead: the report goes out after the next welcome
    this.queuedEvents.push({ t: "evt", time: Date.now(), kind: "node.confirm.delivered", data: { armId: arm.armId, reason: "silent", results } });
  }

  /** The simulated boards' API: /api/status, /api/clients, /api/config (GET/POST), /api/ping, /api/log, /api/reboot, scan, fwup. */
  nodeHttp(a: J): J {
    const target = a["target"] as { serial?: string; ip?: string };
    const key = this.boardKey(a);
    if (!key) return { status: 502, contentType: "text/plain", body: "no route to that board" };
    const u = this.units[key];
    if (u) return this.nodeHttp19(a, key, u) as unknown as J;
    if (!this.basicOk(a, key, target)) return { status: 401, contentType: "text/plain", body: "unauthorized" };
    return this.routes18(a, key);
  }

  /** Basic auth like the app sends it: the call's own login, else the one the app keeps for a USB board, else admin/admin. */
  private basicOk(a: J, key: string, target: { serial?: string }): boolean {
    const running = this.runningLogins[key];
    if (!running) return true;
    const auth = (a["auth"] as { user: string; pass: string } | undefined)
      ?? (target.serial ? this.boardLogins[target.serial] : undefined) ?? { user: "admin", pass: "admin" };
    return auth.user === running.user && auth.pass === running.pass;
  }

  /**
   * A HaLowRouter 1.9 board: the open GET /api/mgmt; a request with X-HLR-Auth is checked as the unit does and its
   * answer signed; an unsigned one is let in from the USB host (Basic) or, on the remote unit, only with remote admin on
   * (else 403, like the firmware's WAN refusal), parent pairing excepted. An agent without node.sign drops the header
   * on the way and returns no reply headers.
   */
  private nodeHttp19(a: J, key: string, u: MgmtUnit): HttpAnswer {
    const target = a["target"] as { serial?: string; ip?: string };
    const method = String(a["method"] ?? "GET").toUpperCase();
    const path = String(a["path"]);
    const query = isObj(a["query"]) ? (a["query"] as J) : {};
    const body = method === "POST" ? String(a["body"] ?? "") : "";
    // the relays send Content-Type on every POST (application/json unless the call names one), none on a GET
    const contentType = method === "POST" ? (typeof a["contentType"] === "string" ? a["contentType"] : "application/json") : "";
    const headers = this.signs && isObj(a["headers"]) ? (a["headers"] as J) : {};
    const auth = typeof headers["X-HLR-Auth"] === "string" ? headers["X-HLR-Auth"] : null;
    const out = (r: HttpAnswer): HttpAnswer => (this.signs ? { ...r, headers: r.headers ?? {} } : { status: r.status, contentType: r.contentType, body: r.body });
    if (method === "GET" && path === "/api/mgmt") return out(u.mgmtAnswer(query));
    const upload = a["_upload"] as { image: Buffer; contentType: string } | undefined;
    if (upload || (method === "POST" && path === "/api/ota")) {
      // HaLowRouter 1.10: a signed upload (MGMT.md §12); 1.9 has no such route for a signed caller
      if (!this.ota || !upload || !auth) return out({ status: upload && auth ? 404 : 403, contentType: "application/json", body: JSON.stringify({ ok: false, error: "signed uploads only" }) });
      const adm = u.admitUpload(path, query, upload.contentType, auth);
      if ("status" in adm) return out(adm);
      return out(u.signReply(adm.nonce, adm.key, u.uploadImage(upload.image, query)));
    }
    let signed: { nonce: string; key: Buffer } | null = null;
    if (auth) {
      const adm = u.admit(method, path, query, contentType, body, auth);
      if ("status" in adm) return out(adm);
      signed = adm;
    } else {
      const sys = (this.boardConfigs[key]?.["sys"] ?? {}) as J;
      if (!u.opts.usb && sys["remote_admin"] !== true && path !== "/api/mgmt/pair") {
        return { status: 403, contentType: "application/json", body: JSON.stringify({ ok: false, error: "Admin access from the WAN is disabled" }) };
      }
      if (!this.basicOk(a, key, target)) return { status: 401, contentType: "text/plain", body: "unauthorized" };
    }
    const r = this.routes19(a, key, u, { method, path, query, body, signed: !!auth });
    return out(signed ? u.signReply(signed.nonce, signed.key, r) : r);
  }

  private routes19(a: J, key: string, u: MgmtUnit, q: { method: string; path: string; query: J; body: string; signed: boolean }): HttpAnswer {
    const json = (o: unknown, status = 200): HttpAnswer => ({ status, contentType: "application/json", body: JSON.stringify(o) });
    const soon = (fn: () => void) => setTimeout(fn, 20);
    const cfg = this.boardConfigs[key]!;
    const parse = (): J | null => {
      try {
        const v = JSON.parse(q.body || "{}") as unknown;
        return isObj(v) ? v : null;
      } catch {
        return null;
      }
    };
    const invalid = (doc: J): string | null => {
      const h = doc["halow"];
      return isObj(h) && typeof h["channel"] === "number" && h["channel"] > 100 ? "halow.channel out of range" : null;
    };
    if (q.path === "/api/config" && q.method === "GET") return json(u.publicConfig(cfg));
    if (q.path === "/api/config" && q.method === "POST") {
      const posted = parse();
      if (!posted) return json({ ok: false, error: "the body is not a JSON object" }, 400);
      const dec = u.decodeSecrets(posted);
      if ("error" in dec) return json({ ok: false, error: dec.error }, 400);
      const bad = invalid(dec.doc);
      if (bad) return json({ ok: false, error: bad }, 400);
      const ifRev = typeof q.query["if_rev"] === "string" ? q.query["if_rev"] : null;
      if (ifRev && ifRev !== unitRev(cfg)) return json({ ok: false, error: "conflict", rev: unitRev(cfg) }, 409);
      if (u.pending) return json({ ok: false, error: "a change waits for its confirm" }, 409);
      const confirmS = q.query["confirm_s"] !== undefined ? Number(q.query["confirm_s"]) : null;
      if (confirmS !== null && !(Number.isInteger(confirmS) && confirmS >= 60 && confirmS <= 900)) return json({ ok: false, error: "confirm_s must be 60-900" }, 400);
      const apply = q.query["apply"] !== "0";
      const next = u.apply(cfg, dec.doc);
      this.boardConfigs[key] = next;
      const rev = unitRev(next);
      // what is outside sys needs a restart (sys applies live)
      const reboot = apply && Object.keys(dec.doc).some((k) => k !== "sys");
      if (confirmS !== null) {
        u.startPending(rev, cfg, confirmS, reboot, (prev, rb) => {
          this.boardConfigs[key] = prev;
          if (rb) u.reboot();
          else this.restartBoard(key);
        }, !apply);
      }
      if (reboot) soon(() => u.reboot());
      else if (apply) this.restartBoard(key);
      return json({ ok: true, msg: apply ? "saved" : "saved, applies at next reboot", reboot, rev });
    }
    if (q.path === "/api/config/check" && q.method === "POST") {
      const posted = parse();
      if (!posted) return json({ ok: false, errors: ["the body is not a JSON object"], warnings: [] });
      const dec = u.decodeSecrets(posted);
      const errors = "error" in dec ? [dec.error] : [invalid(dec.doc)].filter((x): x is string => !!x);
      return json({ ok: !errors.length, errors, warnings: [] });
    }
    if (q.path === "/api/config/confirm" && q.method === "POST") {
      // a repeated confirm of the kept revision answers 200 (MGMT.md §8)
      if (!u.pending && unitRev(cfg) === q.query["rev"]) return json({ ok: true, msg: "already confirmed" });
      if (!u.pending || u.pending.rev !== q.query["rev"]) return json({ ok: false, error: "no change of that revision waits for its confirm" }, 409);
      u.pending = null;
      u.lastConfirmedRev = String(q.query["rev"]);
      return json({ ok: true });
    }
    if (q.path === "/api/mgmt/tunnel" && q.method === "POST") {
      if (!this.opts.tunnel || key !== "0E5EA100DD60") return { status: 404, contentType: "text/plain", body: "not found" };
      if (!q.signed) return json({ ok: false, error: "signed only" }, 403);
      return u.openTunnel(q.body);
    }
    if (q.path === "/api/config/revert" && q.method === "POST") {
      const p = u.pending;
      if (!p) return json({ ok: false, error: "nothing to revert" }, 409);
      u.pending = null;
      this.boardConfigs[key] = structuredClone(p.prevConfig);
      if (!p.live) soon(() => u.reboot());
      return json({ ok: true, msg: "reverted", reboot: !p.live });
    }
    if (q.path === "/api/mgmt/pair" && q.method === "POST") {
      if (!q.signed && !u.opts.usb) {
        const login = this.runningLogins[key];
        const h = (cfg["halow"] ?? {}) as J;
        const defaultCreds = h["ssid"] === "HaLowRouter" || h["pass"] === "halowrouter";
        if (!u.parentOpen() || !login || login.pass === "admin" || defaultCreds) {
          return json({ ok: false, error: "pairing from the uplink side is not open" }, 403);
        }
      }
      return u.pair(q.body);
    }
    if (q.path === "/api/mgmt/unpair" && q.method === "POST") {
      if (!q.signed && !u.opts.usb) return json({ ok: false, error: "unpair: signed or from the LAN" }, 403);
      u.unpair();
      return json({ ok: true });
    }
    if (q.path === "/api/factory" && q.method === "POST") {
      // the key is erased with the settings (MGMT.md §2)
      u.unpair();
      soon(() => u.reboot());
      return json({ ok: true, msg: "factory defaults restored", reboot: true });
    }
    if (q.path === "/api/fwup" && q.method === "GET") return json(u.fwupJson());
    if (q.path === "/api/fwup/check") {
      u.checkRelease();
      return json(u.fwupJson());
    }
    if (q.path === "/api/fwup/install" && q.method === "POST") {
      const force = q.query["force"] === "1";
      const confirmS = q.query["confirm_s"] !== undefined ? Number(q.query["confirm_s"]) : null;
      if ((force || confirmS !== null) && !q.signed) return json({ ok: false, error: "force and confirm_s are for signed callers" }, 403);
      return u.install(typeof q.query["version"] === "string" ? q.query["version"] : "1.9.1", force, confirmS, this.opts.fwInstallMs ?? 500);
    }
    if (q.path === "/api/fwup/confirm" && q.method === "POST") return u.confirmFirmware();
    if (q.path === "/api/reboot" && q.method === "POST") {
      soon(() => u.reboot());
      return json({ ok: true, msg: "rebooting", reboot: true });
    }
    if (q.path === "/api/mesh/use" && q.method === "POST" && this.network) {
      // a mesh point uses gateway 1-4 until it restarts, or chooses by itself again (auto)
      if (this.runMode(key) !== "mesh_point") return json({ ok: false, error: "not a mesh point" }, 409);
      const gw = String(q.query["gw"] ?? "auto");
      if (gw === "auto") {
        delete this.meshPins[key];
        return json({ ok: true, msg: "automatic gateway choice" });
      }
      if (!/^[1-4]$/.test(gw)) return json({ ok: false, error: "gw: 1-4 or auto" }, 400);
      this.meshPins[key] = Number(gw);
      return json({ ok: true, msg: `using gateway ${gw}` });
    }
    return this.routes18(a, key) as unknown as HttpAnswer;
  }

  /** Every usb.pair the server asked for (its args; tests). */
  usbPairs: J[] = [];

  /**
   * `usb.pair`: prepares the RC32 on the USB over its console, as a rooted SegAP does: pairs it with the server's key
   * (1.9 boards), sets the admin and rescue AP passwords and automatic updates, and keeps the new login itself.
   */
  private usbPair(id: unknown, args: J) {
    this.usbPairs.push(structuredClone(args));
    const serial = String(args["serial"]);
    if (serial !== "0E5EA100DD60" && !this.units[serial]?.opts.usb) return this.err(id, "unavailable", "no such board on this phone's USB");
    const cfg = this.boardConfigs[serial]!;
    const sys = cfg["sys"] as J;
    const wifi = cfg["wifi"] as J;
    const u = this.units[serial];
    const serverPub = typeof args["serverPub"] === "string" ? args["serverPub"] : null;
    let pair: J | null = null;
    let pairSkipped: string | null = null;
    if (!u) pairSkipped = "unsupported";
    else if (!serverPub) pairSkipped = "no_server_pub";
    else {
      const r = JSON.parse(u.pair(JSON.stringify({ pub: serverPub })).body) as J;
      pair = { pub: r["pub"], kid: r["kid"], fm: r["fm"], proof: r["proof"] };
    }
    const keys: string[] = [];
    let login: { user: string; pass: string } | null = null;
    let apPass: string | null = null;
    if (args["setAdminPass"] !== false) {
      const pass = typeof args["adminPass"] === "string" ? args["adminPass"] : "sim-admin-pass";
      sys["admin_pass"] = pass;
      login = { user: String(sys["admin_user"] ?? "admin"), pass };
      keys.push("sys.admin_pass");
    }
    if (args["setApPass"] !== false) {
      apPass = typeof args["apPass"] === "string" ? args["apPass"] : "sim-ap-pass-1";
      wifi["ap_pass"] = apPass;
      keys.push("wifi.ap_pass");
    }
    if (args["autoUpdate"] !== null) {
      sys["auto_update"] = args["autoUpdate"] !== false;
      keys.push("sys.auto_update");
    }
    this.restartBoard(serial);
    if (login) this.boardLogins[serial] = login;
    return this.ok(id, { serial, fw: u?.fw ?? this.fw, board: "rc32", mgmt: !!u, pair, pairSkipped,
      config: { keys, applied: true, reboot: false, error: null }, login, apPass, apSkipped: null });
  }

  /** Sends an event (`evt`) as the app does. */
  event(kind: string, data: J) {
    this.send({ t: "evt", time: Date.now(), kind, data });
  }

  /** The simulated boards' API before 1.9 (and the parts 1.9 did not change). */
  private routes18(a: J, key: string): J {
    const which = key === "0E5EA100DD60" ? "usb" : key;
    const path = String(a["path"]);
    const json = (o: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(o) });
    if (path === "/api/status") return json(this.boardStatus(which));
    if (path === "/api/clients") return json(this.clientsOf(key));
    if (path === "/api/config" && a["method"] === "GET") {
      const c = structuredClone(this.boardConfigs[key]!) as J;
      (c["sys"] as J)["admin_pass"] = "";
      return json(c);
    }
    if (path === "/api/config" && a["method"] === "POST") {
      const c = JSON.parse(String(a["body"] ?? "{}")) as J;
      if (c["halow"] && typeof (c["halow"] as J)["channel"] === "number" && ((c["halow"] as J)["channel"] as number) > 100) {
        return json({ ok: false, error: "halow.channel out of range" }, 400);
      }
      // like the firmware: an empty admin_pass keeps the stored one
      const sys = c["sys"] as J | undefined;
      const oldSys = (this.boardConfigs[key]?.["sys"] ?? {}) as J;
      if (sys && (sys["admin_pass"] === "" || sys["admin_pass"] === undefined)) sys["admin_pass"] = oldSys["admin_pass"] ?? "";
      this.boardConfigs[key] = c;
      const apply = (a["query"] as J | undefined)?.["apply"] !== "0";
      if (apply) this.restartBoard(key);
      return json({ ok: true, msg: apply ? "saved" : "saved, applies at next reboot", reboot: apply });
    }
    if (path === "/api/ping") return json({ ok: true, sent: 3, received: 3, rtt_avg_ms: 12 });
    if (path === "/api/log") return json({ lines: ["boot", "halow: connected"] });
    if (path === "/api/reboot") {
      this.restartBoard(key);
      return json({ ok: true, msg: "rebooting", reboot: true });
    }
    const query = isObj(a["query"]) ? (a["query"] as J) : {};
    if (path === "/api/scan/halow") {
      const results = [{ bssid: "0E:5E:A1:00:DD:60", ssid: "halow-lab", rssi: -60, channel: 28 }];
      return json(query["async"] === "1" ? { state: query["start"] === "1" ? "scanning" : "done", results } : { ok: true, results });
    }
    if (path === "/api/scan/wifi") return json({ ok: true, results: [{ ssid: "SimUplink", bssid: "AA:BB:CC:00:11:22", rssi: -58, channel: 6, open: false }] });
    if (path === "/api/channels") {
      const region = typeof query["region"] === "string" ? query["region"] : "US";
      return json({ channels: (regionChannels(region) ?? []).map((c) => ({ ch: c.ch, bw: c.bw, freq_khz: 902000 + c.ch * 500, eirp: 30, duty: 0 })) });
    }
    if (path === "/api/log/clear" || path === "/api/gps/probe" || path === "/api/lora/advert" || path === "/api/lora/cmd" || path === "/api/halow/switch") return json({ ok: true });
    if (path === "/api/uplink/use") return json({ ok: true, active: String(query["iface"] ?? "auto") });
    if (path === "/api/mesh/use") return json({ ok: true, msg: `gateway ${String(query["gw"] ?? "auto")}` });
    if (path === "/api/display") return json({ ok: true, msg: "done" });
    if (path === "/api/lora/ping") return json({ ok: true, sent: Number(query["count"] ?? 1), received: Number(query["count"] ?? 1), rssi: -90 });
    if (path.startsWith("/api/fwup")) return json({ ok: true, current: "1.8.1", latest: "1.8.1" });
    return { status: 404, contentType: "text/plain", body: "not found" };
  }
}
