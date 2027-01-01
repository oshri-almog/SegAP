/*
 * What segapd answers, as its Go code writes it (openwrt/segapd/internal: status, apply, linux/api, linux/platform,
 * linux/facts, usb, ts, mgmt, remoteup). shapes.test.ts holds the pretend Pi's answers against that code. Go leaves out
 * empty values where a field is optional here, and may write null for an empty list.
 */

/** The methods this page may call: PI-DESIGN.md 9.2, and the USB port's (the page's own allow-list is segapd's). */
export const METHODS = {
  // read
  status: [],
  config_get: [],
  logs: ["lines"],
  logs_before: ["lines"],
  usb_status: [],
  board_get: ["id", "what"],
  watch: ["on", "seconds"],
  ts_info: [],
  ts_exit_nodes: ["id"],
  mgmt_status: [],
  upgrade_status: [],
  upgrade_releases: [],
  net_info: [],
  platform_get: [],
  secret_get: ["kind", "id"],
  // write
  validate: ["config", "platform"],
  apply: ["config", "platform", "baseRev", "rollbackS"],
  rollback: [],
  start: [],
  stop: [],
  usb_link_save: ["link", "reachFrom"],
  usb_link_delete: ["id"],
  usb_direction: ["id", "mode"],
  usb_enable_networking: ["serial", "mode"],
  usb_move_subnet: ["id"],
  board_set: ["id", "changes"],
  board_reboot: ["id"],
  board_fw: ["id", "action", "version"],
  board_login: ["id", "serial", "user", "pass", "test"],
  board_password_reset: ["id", "serial", "password"],
  ts_install: ["version"],
  ts_login: ["id"],
  ts_logout: ["id"],
  ts_auth_key: ["id", "key"],
  ts_restart: ["id"],
  ts_gc: [],
  mgmt_enroll: ["serverUrl", "code", "link", "publicUrl"],
  mgmt_connect: [],
  mgmt_disconnect: [],
  mgmt_remove: [],
  upgrade_release: ["version"],
  // the board's USB port (pages/usbport)
  usb_port_get: [],
  usb_port_set: ["config"],
  usb_port_keep: [],
  usb_port_revert: [],
} as const satisfies Record<string, readonly string[]>;
export type Method = keyof typeof METHODS;

/** GET /api/session. */
export interface Session {
  state: "setup" | "login" | "ok";
  version: string;
  /** Only when logged in. */
  hostname?: string;
  /** The certificate's SHA-256 fingerprint; only when logged in. */
  fingerprint?: string;
}

export type Json = Record<string, unknown>;
/** "2026-12-29 10:00:00 what happened". */
export type LogLine = string;
export type Band = "2g" | "5g";

/** config_get: passwords are masked; `rev` goes back as apply's `baseRev`. */
export interface ConfigGet {
  config: Json;
  rev: string;
  applied: boolean;
}

export interface Problem {
  path: string;
  message: string;
}

/** The answer of validate and apply. */
export interface Checked {
  ok: boolean;
  problems?: Problem[] | null;
  warnings?: string[] | null;
}

/* ---------------------------------------------------------------- status */

export interface Status {
  /** segapd answers. */
  running: boolean;
  state: "stopped" | "running" | "error";
  /** Why it doesn't run; while it runs: why the last change was undone. */
  error?: string;
  applied: string;
  pendingApply: boolean;
  groups: NetworkStatus[];
  clients: Client[];
  radios: RadioStatus[];
  warnings: string[];
  usb?: UsbStatus;
  tailscale?: TsInfo;
  platform?: string;
  pending?: Pending | null;
  /** Networks that can't run at the moment, by id, and why. */
  suspended?: Record<string, string>;
}

/** A change that can still be undone: until it is kept, then until the Pi's own connection check ends. */
export interface Pending {
  id: string;
  secondsLeft: number;
  confirmed: boolean;
}

export interface NetworkStatus {
  id: string;
  name: string;
  bridge: string;
  up: boolean;
  clients: number;
  subnet: string;
  uplink: string;
  uplinkUp: boolean;
  tailnet?: boolean;
  ts?: TsNode;
}

/** A connected device. Rates are kbit/s; tx is Pi to device. */
export interface Client {
  mac: string;
  group: string;
  ip: string;
  hostname: string;
  band: string;
  rssi: number | null;
  txRate: number | null;
  rxRate: number | null;
  txBytes: number | null;
  rxBytes: number | null;
  connectedSec: number;
}

export interface RadioStatus {
  radio: string;
  band: string;
  channel: number;
  sharedWithUplink: boolean;
  up: boolean;
  mode?: string;
  segmented?: boolean;
  clientLimit?: number;
}

/* ---------------------------------------------------------------- the Pi */

/** net_info: the Pi's own connections, the one in use first. */
export interface NetInfo {
  hostname: string;
  uplinks: Uplink[];
  subnets: string[];
}

export interface Uplink {
  name: string;
  up: boolean;
  device?: string;
  gateway?: string;
  default?: boolean;
  addrs?: string[];
  metric?: number;
}

/** platform.json: changed and rolled back together with the config. */
export interface PlatformSettings {
  country: string;
  /** Band to the radio's own MAC; missing: SegAP picks. */
  radios: Partial<Record<Band, string>>;
}

export interface Radio {
  netdev: string;
  phy: string;
  driver: string;
  permMac: string;
  bus: string;
  /** Band to the channels an access point may use now. */
  bands: Partial<Record<Band, number[]>>;
  apVlan: boolean;
  clientLimit: number;
  twoChannels: boolean;
  /** Empty, or the Pi's own connection that uses it. */
  inUse: string;
  ap: boolean;
  hwBands: Band[] | null;
  /** Band to the channel widths in MHz the driver has and the country allows; absent: not known. */
  widths?: Partial<Record<Band, number[]>>;
  /** The channel it is connected on now, as a client. */
  channel?: number;
  /** What is wrong with it as an access point: the end of a sentence about it. Absent: nothing known. */
  weak?: string;
}

export interface UsbTrouble {
  dev: string;
  id: string;
  name: string;
  kind: "no-power" | "not-ready" | "driver-cd" | "bus-power";
  needMa?: number;
  text: string;
}

export interface PlatformInfo {
  platform: PlatformSettings;
  radios: Radio[];
  countries: string[];
  warnings: string[];
  systemCountry: string;
  usb: UsbTrouble[];
}

/* ---------------------------------------------------------------- HaLow boards */

export interface UsbStatus {
  running: boolean;
  links: LinkStatus[];
  boards: UsbBoard[];
  devices: HalowDevice[];
  watching: boolean;
}

export interface LinkStatus {
  id: string;
  name: string;
  serial: string;
  mode: string;
  enabled: boolean;
  state: "stopped" | "absent" | "starting" | "up" | "noaddr" | "error";
  reason?: string;
  iface?: string;
  ip?: string;
  prefix?: number;
  peer?: string;
  subnet?: string;
  remotes?: string[];
  skippedRemotes?: string[];
  /** An internet source: whether the board reaches the internet; null: not one. */
  inet: boolean | null;
  fw?: string;
  board?: BoardView;
  /** What is being done with the board at the moment. */
  op?: string;
  opError?: string;
}

export interface BoardView {
  summary?: BoardSummary;
  units?: HalowUnit[];
  devices: number;
  error?: string;
  wrongPassword?: boolean;
  statusAt?: number;
}

export interface BoardSummary {
  hostname?: string;
  fw?: string;
  board?: string;
  usbMode?: string;
  uplinkMode: boolean;
  paused?: boolean;
  defaultPass?: boolean;
  halowMode?: string;
  halowSsid?: string;
  halowConnected: boolean;
  halowRssi?: number;
  lanSubnets: string[] | null;
  halowModes?: string[];
  regions?: string[];
  uptimeS?: number;
}

/** A board on USB, with a link or without. */
export interface UsbBoard {
  serial: string;
  product: string;
  fw?: string;
  iface?: string;
  mac?: string;
  tty?: string;
  dev: string;
  /** It is the Pi's own internet connection: SegAP leaves it alone. */
  foreign?: boolean;
  networking: boolean;
  linkId?: string;
  probe?: { summary?: BoardSummary; error?: string; busy?: boolean };
  op?: string;
  opError?: string;
}

export interface HalowUnit {
  name: string;
  ip?: string;
  mac?: string;
  parent?: string;
  fw?: string;
  self: boolean;
  ageS?: number;
  upRssi?: number;
  upRttMs?: number;
  upLoss?: number;
  battery?: number;
  gps?: { state: string; sats?: number };
  uptimeS?: number;
  hasIfs: boolean;
}

/** A device in a HaLow network. */
export interface HalowDevice {
  linkId: string;
  mac: string;
  ip?: string;
  host?: string;
  iface?: string;
  unit?: string;
  rssi?: number;
  /** Another unit's own connection, not a device. */
  router: boolean;
  active: boolean;
  lastSeenS?: number;
  local: boolean;
}

/** board_get. */
export interface BoardAnswer {
  data: Json;
  user: string;
  pendingPassword: boolean;
}

/** usb_link_save and usb_link_delete. */
export interface LinkSaved {
  ok: boolean;
  id?: string;
  problems?: Problem[] | null;
  warnings?: string[] | null;
  op?: string;
}

/* ---------------------------------------------------------------- Tailscale */

/** A network's own Tailscale node. */
export interface TsNode {
  /** tailscaled's state, or: starting, down, refused, error, notInstalled. */
  state: string;
  hostname: string;
  dnsName?: string;
  ip?: string;
  authUrl?: string;
  /** blocked: this device can't run Tailscale for a network, so the network has no internet while the exit node isn't active. */
  exit?: { ip: string; name?: string; online: boolean; active: boolean; blocked?: boolean };
  subnet?: { cidr: string; approved: boolean };
  version?: string;
  memMB?: number;
  error?: string;
  health?: string[];
  signingOut?: boolean;
  onSwap?: boolean;
}

export interface TsInfo {
  pinned: string;
  arch: string;
  binary: { source: string; version?: string; error?: string } | null;
  storage: { path: string; freeMB?: number; error?: string } | null;
  install?: { state: string; version: string; step?: string; error?: string; percent?: number };
  /** The Pi's own Tailscale is up. */
  routerUp: boolean;
  memAvailableMB: number;
  swapFreeMB: number;
  swapCreditMB: number;
  memEffectiveMB: number;
  nodeMB: number;
  reserveMB: number;
  canStartNode: boolean;
  nodes: number;
  routerNode?: RouterNode;
}

/** The Tailscale SegAP runs for the connection to the management server. */
export interface RouterNode {
  state: string;
  hostname?: string;
  dnsName?: string;
  ip?: string;
  authUrl?: string;
  error?: string;
  startedBy: string;
  own?: string;
}

export interface ExitNode {
  name: string;
  ip: string;
  online: boolean;
  os?: string;
  inUse?: boolean;
}

/* ---------------------------------------------------------------- management server, upgrade */

export interface MgmtStatus {
  enrolled: boolean;
  serverUrl?: string;
  serverName?: string;
  deviceId?: string;
  deviceName?: string;
  enabled: boolean;
  removed?: boolean;
  phase: "off" | "paused" | "connecting" | "connected" | "waiting" | "removed";
  message?: string;
  /** Times in ms. */
  retryAt?: number;
  since?: number;
  buffered: number;
  lastTelAt?: number;
  watched?: boolean;
  running: boolean;
  routerNode?: RouterNode;
}

export interface Enrolled {
  ok: boolean;
  serverUrl: string;
  serverName: string;
  deviceId: string;
  via: string;
  routerNode?: boolean;
  message?: string;
}

export interface UpgradeStatus {
  running: boolean;
  current: string;
  edition: string;
  fetch?: { phase: string; version: string; from: string; files: unknown[] | null; done: number; message?: string };
  result?: { ok?: boolean; from?: string; to?: string; message?: string };
  log?: string[];
}

export interface Releases {
  current: string;
  edition: string;
  releases: { version: string; name: string; prerelease: boolean; published: string; url: string }[];
  newer?: string;
}
