/*
 * What the server would answer, worked out from the demo world: phone and unit summaries and details (with the
 * boards' raw /api/status and /api/clients, as the phones relay them), the topology, the dashboard numbers and the
 * map's positions. The shapes follow @segap/shared and API.md.
 */
import type {
  DeviceDetail,
  DeviceSummary,
  GeoMap,
  NodeSummary,
  Overview,
  Topology,
  TopologyEdge,
  TopologyNode,
  UnitDetails,
  UpdateTelemetry,
} from "@segap/shared";
import { CAP_CONSOLE, CAP_COREDUMP, CAP_INSTALL, CAP_TRIAL, FLEET_ID_RE, SECRET_MASK, esp32BoardOf, maskEsp32Secrets, unmaskEsp32Secrets } from "@segap/shared";
import { type PhoneModel, type Revision, type UnitModel, type World, clone } from "./world";

const iso = (ms: number | null | undefined): string | null => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

/* ---------------------------------------------------------------- phones */

export function profileOf(p: PhoneModel): { id: string; name: string; ssid: string; channel: number } | null {
  const id = String(p.config["activeProfile"] ?? "");
  const list = Array.isArray(p.config["profiles"]) ? (p.config["profiles"] as Record<string, unknown>[]) : [];
  const pr = list.find((x) => x["id"] === id) ?? list[0];
  if (!pr) return null;
  return { id: String(pr["id"]), name: String(pr["name"]), ssid: String(pr["ssid"]), channel: Number(pr["channel"]) };
}

const isRouter = (p: PhoneModel) => p.platform === "openwrt";

export function deviceSummary(w: World, p: PhoneModel): DeviceSummary {
  const prof = profileOf(p);
  const running = p.online && p.engine?.state === "RUNNING";
  const router = isRouter(p);
  return {
    id: p.id,
    name: p.name,
    siteId: p.siteId,
    online: p.online,
    connectedAt: iso(p.connectedAt),
    lastSeenAt: iso(p.lastSeenAt),
    appVersion: p.appVersion,
    model: p.model,
    android: router ? null : p.android,
    root: router ? null : p.root,
    platform: p.platform ?? "android",
    os: p.os ?? null,
    arch: p.arch ?? null,
    // routers only (on when enrolled); never for phones
    tsAutoLogin: router && (p.tsAutoLogin ?? true),
    tsLoginPaused: [...(p.tsLoginPaused ?? [])],
    engine: p.engine
      ? { state: p.engine.state, backend: p.engine.backend, profileId: prof?.id ?? null, profileName: prof?.name ?? null, ssid: prof?.ssid ?? null, channel: prof?.channel ?? null }
      : null,
    profiles: (Array.isArray(p.config["profiles"]) ? (p.config["profiles"] as Record<string, unknown>[]) : []).map((x) => ({
      id: String(x["id"]), name: String(x["name"]), fromSet: FLEET_ID_RE.test(String(x["id"])),
    })),
    activeProfileId: prof?.id ?? null,
    configSet: w.configSetOf?.(p) ?? null,
    auto24: true,
    board: esp32BoardOf(p.esp32?.caps ?? [], p.router?.radios[0]?.chip ?? null),
    remote: ([[CAP_CONSOLE, "console"], [CAP_COREDUMP, "crash"], [CAP_INSTALL, "install"], [CAP_TRIAL, "trial"]] as const).filter(([cap]) => p.esp32?.caps.includes(cap)).map(([, f]) => f),
    pageUrl: p.platform === "openwrt" && p.tailnetIp ? `http://${p.tailnetIp}/` : null,
    boardLogins: p.esp32?.boardLogins ?? p.boardLogins ?? false,
    loginRequests: (p.esp32?.loginRequests ?? []).map((r) => ({ ...r })),
    clientCount: running ? p.clients.length : 0,
    rc32Count: p.online ? p.usb.length : 0,
    battery: p.battery ? { ...p.battery } : null,
    location: p.location
      ? { lat: p.location.lat, lon: p.location.lon, accM: router && !p.location.source ? null : p.location.accM, at: iso(p.location.at)!,
        source: p.location.source ?? (router ? "fixed" : null), from: p.location.from ?? null }
      : null,
    configRev: p.history[0]?.rev ?? null,
    enrolledAt: iso(p.enrolledAt)!,
    notes: p.notes,
  };
}

function groupNames(p: PhoneModel): Record<string, string> {
  const out: Record<string, string> = {};
  for (const g of Array.isArray(p.config["groups"]) ? (p.config["groups"] as Record<string, unknown>[]) : []) out[String(g["id"])] = String(g["name"]);
  return out;
}

/** `router.update` of its reports: the short form of what it says about its updates. */
function updateTelemetry({ esp32 }: PhoneModel): UpdateTelemetry | undefined {
  const u = esp32?.updates;
  return u && {
    board: u.running.board, radio: u.radio && { chip: u.radio.chip, build: u.radio.running, wanted: u.radio.wanted, needed: u.radio.needed, problem: u.radio.problem },
    auto: u.auto.mode, serverAllowed: u.server.allowed, blocked: u.auto.blocked, newer: u.github.newer, last: u.last,
  };
}

/** The board of link [linkId] is the router (an internet source). */
const givesInternet = (p: PhoneModel, linkId: string) =>
  (Array.isArray(p.config["usbLinks"]) ? (p.config["usbLinks"] as Record<string, unknown>[]) : []).some((l) => l["id"] === linkId && l["mode"] === "RC32_ROUTER");

/** The phone's latest telemetry, normalized as GET /devices/:id gives it (null while it never reported). */
export function deviceTelemetry(w: World, p: PhoneModel, now = Date.now()): unknown {
  const prof = profileOf(p);
  const running = p.engine?.state === "RUNNING";
  return {
    phone: {
      profileName: prof?.name ?? null,
      groupNames: groupNames(p),
      configRev: p.history[0]?.rev ?? null,
      engine: p.engine
        ? { state: p.engine.state, backend: p.engine.backend, profileId: prof?.id ?? null, ssid: prof?.ssid ?? null, channel: prof?.channel ?? null, frequencyMhz: prof ? 2407 + 5 * prof.channel : null, iface: p.engine.iface, upstream: p.engine.upstream, reason: "" }
        : null,
      clients: running ? p.clients.map((c) => ({ ...c })) : [],
      battery: p.battery ? { ...p.battery } : null,
      location: p.location
        ? p.location.source
          ? { lat: p.location.lat, lon: p.location.lon, accM: p.location.accM, time: p.location.at, source: p.location.source, from: p.location.from ?? null }
          : isRouter(p)
          ? { lat: p.location.lat, lon: p.location.lon, source: "fixed" }
          : { lat: p.location.lat, lon: p.location.lon, accM: p.location.accM, altM: 4, time: p.location.at }
        : null,
    },
    // a router's own parts (P5)
    ...(isRouter(p) && p.router
      ? {
          router: {
            uptimeS: Math.max(0, Math.round(((p.online ? now : p.lastSeenAt) - p.router.bootAt) / 1000)),
            memAvailMB: p.router.memAvailMB,
            flashFreeKB: p.router.flashFreeKB,
            storage: p.router.storage,
            radios: p.router.radios.map((r) => ({ ...r })),
            ...(p.esp32 && { segments: clone(p.esp32.segments), ports: clone(p.esp32.ports), gps: { ...p.esp32.gps }, safeMode: p.esp32.safeMode, crash: p.esp32.crash,
              update: updateTelemetry(p), things: clone(p.esp32.things) }),
          },
          uplinks: (p.uplinks ?? []).map((u) => ({ ...u })),
          // never a login link: the server keeps those in memory and serves them on GET /devices/:id/ts (admins)
          ts: (p.ts ?? []).map((n) => ({ ...n, authUrl: null, exit: n.exit && { ...n.exit }, subnet: n.subnet && { ...n.subnet } })),
        }
      : {}),
    rc32: p.usb.map((l) => {
      const u = w.units.find((x) => x.id === l.nodeId);
      const at = p.online ? now - 2000 : p.lastSeenAt;
      return {
        linkId: l.linkId,
        serial: l.serial,
        name: l.name,
        mode: givesInternet(p, l.linkId) ? "RC32_ROUTER" : "PHONE_ROUTER",
        iface: "usb0",
        ip: l.boardIp,
        phoneIp: l.phoneIp,
        up: p.online,
        error: null,
        nodeId: l.nodeId,
        statusAt: iso(at),
        status: u ? boardStatus(w, u, now) : null,
        clientsAt: iso(at),
        clients: u ? boardClients(w, u, now) : null,
        ...p.esp32?.boards[l.linkId],
      };
    }),
  };
}

export function deviceDetail(w: World, p: PhoneModel, now = Date.now()): DeviceDetail {
  return { device: deviceSummary(w, p), telemetry: deviceTelemetry(w, p, now), telemetryAt: iso(p.online ? now - 2000 : p.lastSeenAt) };
}

/* ---------------------------------------------------------------- units */

export function unitDetails(u: UnitModel): UnitDetails | null {
  if (!u.ifs) return null;
  return {
    ifs: u.ifs.map(([iface, role, up]) => ({ iface, role, up })),
    batteryPct: u.battery?.pct ?? null,
    gps: u.gps ? { ...u.gps } : null,
    uptimeS: Math.max(0, Math.round((u.detailsAt - u.bootAt) / 1000)),
    at: iso(u.detailsAt)!,
  };
}

export function nodeSummary(w: World, u: UnitModel): NodeSummary {
  const phone = w.phones.find((p) => p.id === u.phoneId);
  const usbAttached = !!u.serial && !!phone?.online;
  const owned = phone?.esp32?.boards[phone.usb.find((l) => l.nodeId === u.id)?.linkId ?? ""]?.owns;
  return {
    id: u.id,
    name: u.name,
    factoryMac: u.factoryMac,
    halowMac: u.halowMac,
    board: u.board,
    backend: u.backend,
    fw: u.fw,
    halowMode: u.halowMode,
    siteId: u.siteId,
    online: u.online,
    lastSeenAt: iso(u.lastSeenAt),
    via: phone ? { deviceId: phone.id, deviceName: phone.name, serial: u.serial, approved: u.approved, adminApproved: u.approved, signs: true, usbPair: phone.platform !== "openwrt" } : null,
    usbAttached,
    manageable: u.manageable && !!phone?.online,
    parentId: u.parentId,
    ip: u.ip,
    link: u.link ? { kind: u.link.kind, upRssi: u.link.upRssi, apRssi: u.link.apRssi, rttMs: u.link.rttMs, loss: u.link.loss, at: iso(u.link.at)! } : null,
    battery: u.battery ? { ...u.battery } : null,
    temperatureC: u.temperatureC,
    position: u.position ? { lat: u.position.lat, lon: u.position.lon, source: u.position.source, at: iso(u.position.at)!, from: u.position.from ?? null } : null,
    fixedPosition: u.fixedPosition ? { ...u.fixedPosition } : null,
    details: unitDetails(u),
    manage: manageOf(u, phone?.online ?? null),
    mgmt: mgmtOf(u),
    relay: null,
    job: w.jobOf?.(u.id) ?? null,
    owns: phone && owned?.length ? { deviceId: phone.id, deviceName: phone.name, parts: [...owned] } : null,
  };
}

const UNPAIRED = "This unit has signed management (HaLowRouter 1.9) but is not paired with this server yet: an admin pairs it on its page (through a phone an admin approved for it).";

/** As the server's manageOf (services/manage.ts) for the demo's units. [phoneOnline]: null without a phone. */
function manageOf(u: UnitModel, phoneOnline: boolean | null): NodeSummary["manage"] {
  if (phoneOnline === null) return { path: null, reason: "no_phone", message: "No phone reaches this unit, so the server can't make admin calls to it." };
  if (!phoneOnline) return { path: null, reason: "phone_offline", message: "The phone this unit is reached through is not connected." };
  if (u.mgmt?.paired) return { path: "signed", reason: null, message: null };
  if (u.mgmt) return u.manageable || u.serial ? { path: "basic", reason: "unpaired", message: UNPAIRED } : { path: null, reason: "unpaired", message: UNPAIRED };
  if (u.manageable) return { path: "basic", reason: null, message: null };
  return { path: null, reason: "fw_unsupported", message: "This unit runs firmware before HaLowRouter 1.9, which accepts admin calls from its uplink side only with remote admin on (meant for bench units). Update it to 1.9 (signed management) to manage it from here." };
}

/** As the server's mgmtSummary for the demo's units. */
export function mgmtOf(u: UnitModel): NodeSummary["mgmt"] {
  const m = u.mgmt;
  if (!m) {
    return { capable: false, caps: null, paired: false, kid: null, pairedAt: null, unit: null, parentPair: null, authFail: null, defaultPass: null,
      restartPending: false, pending: null, fwup: null };
  }
  const p = m.pending;
  return {
    capable: true,
    caps: { api: 1, sign: true, enc: true, confirm: true, check: true, rev: true, mask: true, fwVerify: true, tunnel: false, ota: false },
    paired: m.paired,
    kid: m.paired ? m.kid : null,
    pairedAt: m.paired ? iso(m.pairedAt) : null,
    unit: { paired: m.paired, kid: m.kid, at: iso(u.lastSeenAt)! },
    parentPair: m.paired ? null : { enabled: true, open: m.parentOpen, remainingS: m.parentOpen ? 1260 : 0 },
    authFail: 0,
    defaultPass: false,
    restartPending: m.restartPending,
    pending: p ? {
      id: p.id, kind: "config", state: p.state, autoConfirm: p.autoConfirm, confirmS: p.confirmS, deadline: iso(p.deadline)!,
      remainingS: p.finishedAt ? null : Math.max(0, Math.round((p.deadline - Date.now()) / 1000)), reboot: false, paths: p.paths, fwVersion: null, fwBefore: null,
      verified: p.verified, reboots: 0, message: p.message, createdAt: iso(p.createdAt)!, finishedAt: iso(p.finishedAt), user: { id: "demo", username: "demo" },
    } : null,
    fwup: null,
  };
}

const HALOW_FREQ = (ch: number) => 902_000 + 500 * ch;

/** The board's raw GET /api/status (HaLowRouter 1.8.1 field names); null for a read-only unit. */
export function boardStatus(w: World, u: UnitModel, now = Date.now()): Record<string, unknown> | null {
  if (!u.manageable) return null;
  const at = u.online ? now : u.lastSeenAt;
  const parent = u.parentId ? w.units.find((x) => x.id === u.parentId) : undefined;
  const children = w.units.filter((x) => x.parentId === u.id && x.online && x.link?.kind === "halow");
  const isAp = u.halowMode === "ap" || u.halowMode === "mesh_gw";
  const mesh = u.halowMode.startsWith("mesh");
  const wanIface = u.ifs?.find(([, role]) => role === "wan")?.[0] ?? (u.serial && u.halowMode !== "sta" ? "usb" : "halow");
  const phone = w.phones.find((p) => p.id === u.phoneId);
  const usb = u.serial ? phone?.usb.find((l) => l.nodeId === u.id) : undefined;
  const usbWan = wanIface === "usb" ? usb : undefined;
  const wifiClients = u.devices.filter((d) => d.iface === "wifi" && d.active).map((d) => ({ mac: d.mac, rssi: d.rssi }));
  const status: Record<string, unknown> = {
    sys: {
      hostname: u.hostname,
      fw: u.fw,
      board: u.board ?? "rc32",
      halow_backend: u.backend ?? "heltec",
      uptime: Math.max(0, Math.round((at - u.bootAt) / 1000)),
      time: Math.round(at / 1000),
      heap_free: 96_000 + (u.hostname.length % 7) * 1700,
      heap_min: 61_000,
      psram_free: 3_900_000,
      temp_c: u.temperatureC,
      reset_reason: "poweron",
      mac: u.factoryMac,
      // what the board can do, from HaLowRouter 1.11 on
      ...(u.fw?.startsWith("1.11") && { caps: u.board === "xiao" ? { wifi: false, halow_modes: ["sta"] } : { wifi: true, halow_modes: ["off", "ap", "sta", "mesh_gw", "mesh_point"] } }),
    },
    wan: {
      iface: wanIface,
      up: u.online,
      ip: usbWan ? usbWan.boardIp : wanIface === "eth" ? "192.168.151.2" : u.ip,
      mask: "255.255.255.0",
      gw: usbWan ? usbWan.phoneIp : parent ? parent.ip : null,
      dns1: "1.1.1.1",
      dns2: "9.9.9.9",
      proto: usbWan ? "static" : "dhcp",
      down_s: 0,
    },
    halow: {
      mode: u.halowMode,
      started: true,
      connected: u.online,
      ssid: u.halowSsid,
      channel: u.halowChannel,
      bw: 2,
      freq_khz: HALOW_FREQ(u.halowChannel),
      rssi: isAp ? null : (u.link?.upRssi ?? null),
      noise: -96,
      bssid: isAp ? u.halowMac : parent?.halowMac ?? null,
      ip: u.ip,
      region: "US",
      mac: u.halowMac,
      ...(mesh
        ? { peers: [...children, ...(parent ? [parent] : [])].map((c) => ({ mac: c.halowMac, rssi: c.link?.apRssi ?? null })) }
        : isAp
          ? { clients: children.map((c) => ({ mac: c.halowMac, rssi: c.link?.apRssi ?? null, state: "authorized" })) }
          : {}),
      backend_state: "running",
    },
    wifi: u.wifiSsid
      ? { mode: "ap", ap_ssid: u.wifiSsid, ap_ip: lanIp(u, "wifi") ?? "192.168.4.1", ap_channel: 6, clients: wifiClients }
      : { mode: "off" },
    lans: (u.config && Array.isArray(u.config["lans"]) ? (u.config["lans"] as Record<string, unknown>[]) : []).map((l) => ({
      iface: l["iface"],
      ip: l["ip"],
      mask: l["mask"],
      up: !(l["iface"] === "eth" && u.ifs?.some(([i, , up]) => i === "eth" && !up)),
      dhcp: l["dhcp"],
      nat: l["nat"],
    })),
  };
  if (u.ifs?.some(([i]) => i === "eth")) {
    const up = u.ifs.find(([i]) => i === "eth")?.[2] ?? false;
    status["eth"] = { mode: u.ifs.find(([i]) => i === "eth")?.[1] ?? "lan", present: true, link: up, speed: up ? 100 : 0, ip: lanIp(u, "eth"), mac: u.factoryMac };
  }
  if (usb) status["usb"] = { mode: usbWan ? "wan" : "lan", ip: usb.boardIp, link: true, error: null, paused: null };
  if (u.battery) status["battery"] = { enabled: true, state: u.battery.pct < 10 ? "low" : u.battery.pct >= 100 ? "full" : "ok", percent: u.battery.pct, voltage: u.battery.voltage };
  else status["battery"] = { enabled: false };
  if (u.gps) {
    const fix = u.gps.state === "fix";
    const pos = u.position;
    status["gps"] = {
      enabled: u.gps.state !== "no receiver",
      state: u.gps.state === "no receiver" ? "no receiver" : fix ? "fix" : "searching",
      fix,
      fix_type: fix ? "3d" : null,
      lat: pos && u.position?.source === "gps" ? round6(pos.lat) : null,
      lon: pos && u.position?.source === "gps" ? round6(pos.lon) : null,
      alt_m: fix ? 3 : null,
      speed_kmh: u.moving ? 14.5 : 0,
      sats_used: u.gps.sats,
      sats_view: (u.gps.sats ?? 2) + 4,
      fix_age_s: fix ? 1 : pos ? Math.round((at - pos.at) / 1000) : null,
    };
  } else status["gps"] = { enabled: false };
  return status;
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function lanIp(u: UnitModel, iface: string): string | null {
  const lans = u.config && Array.isArray(u.config["lans"]) ? (u.config["lans"] as Record<string, unknown>[]) : [];
  const l = lans.find((x) => x["iface"] === iface);
  return l ? String(l["ip"]) : null;
}

/** The units of [root]'s network: [root] and every online unit below it. */
function networkOf(w: World, root: UnitModel): UnitModel[] {
  const out: UnitModel[] = [root];
  for (let i = 0; i < out.length; i++) {
    for (const c of w.units) if (c.parentId === out[i]!.id && c.online && !out.includes(c)) out.push(c);
  }
  return out;
}

/** A raw device row of /api/clients (the firmware's `name`, and `host` as older lists had it). */
export function deviceRow(u: UnitModel, d: UnitModel["devices"][number]): Record<string, unknown> {
  return {
    mac: d.mac,
    ip: d.ip,
    name: d.name,
    host: d.name,
    iface: d.iface,
    unit: u.hostname,
    rssi: d.rssi,
    kind: d.kind,
    active: d.active,
    last_seen_s: d.lastSeenS,
    rtt_ms: d.rttMs,
    loss: d.loss,
  };
}

/** The raw GET /api/clients of the unit on a phone's USB: its network's units and devices. */
export function boardClients(w: World, root: UnitModel, now = Date.now()): Record<string, unknown> {
  const net = networkOf(w, root);
  return {
    self: root.hostname,
    share: true,
    units: net.map((u) => {
      const parent = u.parentId ? w.units.find((x) => x.id === u.parentId) : undefined;
      const self = u.id === root.id;
      const base: Record<string, unknown> = {
        name: u.hostname,
        ip: self && u.serial ? (w.phones.find((p) => p.id === u.phoneId)?.usb.find((l) => l.nodeId === u.id)?.boardIp ?? u.ip) : u.ip,
        mac: self ? "" : u.halowMac,
        parent: parent?.hostname ?? "",
        gw: parent?.ip ?? "",
        fw: u.fw,
        self,
        age_s: self ? 0 : Math.max(1, Math.round((now - u.lastSeenAt) / 1000)),
        up_rssi: u.link?.upRssi ?? null,
        up_rtt_ms: self ? 2 : (u.link?.rttMs ?? null),
        up_loss: self ? 0 : (u.link?.loss ?? null),
        up_age_s: 2,
      };
      // HaLowRouter 1.8.1+ also reports its interfaces, battery, GPS and uptime
      if (u.ifs) {
        base["ifs"] = u.ifs;
        base["battery"] = u.battery?.pct ?? null;
        base["gps"] = u.gps;
        base["uptime_s"] = Math.max(0, Math.round((now - u.bootAt) / 1000));
      }
      return base;
    }),
    devices: net.flatMap((u) => u.devices.map((d) => deviceRow(u, d))),
  };
}

/** The ESP32 device the unit is plugged into has its login. */
function phoneHolds(w: World, u: UnitModel): boolean {
  const p = w.phones.find((x) => x.id === u.phoneId);
  return p?.esp32?.boards[p.usb.find((l) => l.nodeId === u.id)?.linkId ?? ""]?.login === "ok";
}

export function nodeDetail(w: World, u: UnitModel, now = Date.now()) {
  return {
    node: nodeSummary(w, u),
    status: boardStatus(w, u, now),
    ...(u.serial && phoneHolds(w, u) ? { loginHolders: [{ deviceId: u.phoneId!, deviceName: w.phones.find((p) => p.id === u.phoneId)!.name, removed: false, how: "marked" as const, since: iso(now - 30 * 3600_000)!, renewedAt: null }] } : {}),
    statusAt: u.manageable ? iso(u.online ? now - 2000 : u.lastSeenAt) : null,
    devices: u.online ? u.devices.map((d) => deviceRow(u, d)) : [],
  };
}

/* ---------------------------------------------------------------- configurations */

const PHONE_SECRETS = (c: Record<string, unknown>, fn: (v: unknown) => unknown) => {
  for (const g of Array.isArray(c["groups"]) ? (c["groups"] as Record<string, unknown>[]) : []) g["password"] = fn(g["password"]);
};
const NODE_SECRETS: [string, string][] = [
  ["sys", "admin_pass"],
  ["halow", "pass"],
  ["wifi", "ap_pass"],
  ["wifi", "sta_pass"],
];

/** [config] with its passwords masked (as the server answers without `secrets=1`). */
export function masked(kind: "device" | "node", config: Record<string, unknown>): Record<string, unknown> {
  const c = clone(config);
  const mask = (v: unknown) => (typeof v === "string" && v !== "" ? SECRET_MASK : v);
  if (kind === "device") {
    PHONE_SECRETS(c, mask);
    maskEsp32Secrets(c);
  }
  else
    for (const [a, b] of NODE_SECRETS) {
      const o = c[a];
      if (o && typeof o === "object" && !Array.isArray(o)) (o as Record<string, unknown>)[b] = mask((o as Record<string, unknown>)[b]);
    }
  return c;
}

/** [incoming] with every masked password put back from [prev] (what a save of a masked config means). */
export function unmasked(kind: "device" | "node", incoming: Record<string, unknown>, prev: Record<string, unknown>): Record<string, unknown> {
  const c = clone(incoming);
  if (kind === "device") {
    const old = new Map((Array.isArray(prev["groups"]) ? (prev["groups"] as Record<string, unknown>[]) : []).map((g) => [g["id"], g["password"]]));
    for (const g of Array.isArray(c["groups"]) ? (c["groups"] as Record<string, unknown>[]) : []) if (g["password"] === SECRET_MASK) g["password"] = old.get(g["id"]) ?? "";
    unmaskEsp32Secrets(c, prev);
  } else {
    for (const [a, b] of NODE_SECRETS) {
      const o = c[a] as Record<string, unknown> | undefined;
      const p = prev[a] as Record<string, unknown> | undefined;
      if (o && typeof o === "object" && o[b] === SECRET_MASK) o[b] = p?.[b] ?? "";
    }
  }
  return c;
}

export function revisionView(kind: "device" | "node", r: Revision, secrets: boolean) {
  return {
    id: r.id,
    rev: r.rev,
    config: secrets ? clone(r.config) : masked(kind, r.config),
    source: r.source,
    createdAt: iso(r.createdAt)!,
    user: r.user,
    comment: r.comment,
  };
}

export function revisionSummary(r: Revision) {
  return { id: r.id, rev: r.rev, source: r.source, createdAt: iso(r.createdAt)!, user: r.user, comment: r.comment, summary: r.summary };
}

/* ---------------------------------------------------------------- topology, overview, map */

const BLANK = { online: null, ip: null, mac: null, siteId: null, lastSeenAt: null, viaPhone: null, unit: null, phone: null, device: null };
const NO_LINK = { upRssi: null, apRssi: null, rttMs: null, loss: null, at: null };

export function topology(w: World, filter: { siteId?: string | null; deviceId?: string | null }, now = Date.now()): Topology {
  const phones = w.phones
    .filter((p) => (!filter.deviceId || p.id === filter.deviceId) && (!filter.siteId || p.siteId === filter.siteId))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const nodes: TopologyNode[] = [{ id: "internet", kind: "internet", label: "Internet", sub: null, refId: null, ...BLANK }];
  const edges: TopologyEdge[] = [];
  const second: TopologyEdge[] = [];
  for (const ph of phones) {
    const pid = `phone:${ph.id}`;
    const telAt = iso(ph.online ? now - 2000 : ph.lastSeenAt);
    nodes.push({
      id: pid,
      kind: "phone",
      label: ph.name,
      sub: ph.online ? "online" : "offline",
      refId: ph.id,
      ...BLANK,
      online: ph.online,
      ip: ph.tailnetIp,
      siteId: ph.siteId,
      lastSeenAt: iso(ph.lastSeenAt),
      phone: { batteryPct: ph.battery?.pct ?? null, charging: ph.battery?.charging ?? null, appVersion: ph.appVersion, model: ph.model, platform: ph.platform ?? "android",
        ...(ph.esp32 && { uplinks: clone(ph.uplinks ?? []), segments: clone(ph.esp32.segments), ports: clone(ph.esp32.ports) }) },
    });
    edges.push({ from: "internet", to: pid, kind: "uplink", ...NO_LINK });
    if (ph.engine?.state === "RUNNING") {
      for (const c of ph.clients) {
        const cid = `client:${ph.id}:${c.mac}`;
        nodes.push({
          id: cid,
          kind: "device",
          label: c.hostname || c.mac,
          sub: c.ip,
          refId: null,
          ...BLANK,
          online: ph.online,
          ip: c.ip,
          mac: c.mac,
          siteId: ph.siteId,
          lastSeenAt: telAt,
          viaPhone: ph.name,
          device: { iface: "wifi", on: ph.name, lastSeenS: null },
        });
        edges.push({ from: pid, to: cid, kind: "wifi", ...NO_LINK, apRssi: c.rssi, at: telAt });
      }
    }
    const units = w.units.filter((u) => u.phoneId === ph.id).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    for (const u of units) {
      const n = nodeSummary(w, u);
      const nid = `node:${u.id}`;
      nodes.push({
        id: nid,
        kind: "unit",
        label: u.name,
        sub: u.ip,
        refId: u.id,
        ...BLANK,
        online: u.online,
        ip: u.ip,
        mac: u.halowMac,
        siteId: u.siteId,
        lastSeenAt: iso(u.lastSeenAt),
        viaPhone: ph.name,
        unit: { halowMode: u.halowMode, fw: u.fw, board: u.board, usbAttached: n.usbAttached, details: n.details, batteryPct: u.battery?.pct ?? null, hasPosition: u.position !== null },
      });
      const parent = u.parentId ? units.find((x) => x.id === u.parentId) : undefined;
      if (u.serial) {
        const linkId = ph.usb.find((l) => l.nodeId === u.id)?.linkId ?? "";
        edges.push({ from: pid, to: nid, kind: "usb", upRssi: null, apRssi: null, rttMs: ph.online ? 2 : null, loss: ph.online ? 0 : null, at: ph.online ? telAt : null,
          role: givesInternet(ph, linkId) ? "wan" : "lan" });
        // also in a HaLow network, maybe another device's
        if (u.parentId && u.link) {
          second.push({ from: `node:${u.parentId}`, to: nid, kind: u.link.kind, upRssi: u.link.upRssi, apRssi: u.link.apRssi, rttMs: u.link.rttMs, loss: u.link.loss,
            at: iso(u.link.at), extra: true });
        }
      }
      else if (parent) {
        const kind = u.link?.kind ?? "halow";
        const inMesh = (x: UnitModel) => x.halowMode.startsWith("mesh") || x.halowMode === "gate";
        edges.push({
          from: `node:${parent.id}`,
          to: nid,
          kind: kind === "halow" && (inMesh(u) || inMesh(parent)) ? "mesh" : kind,
          upRssi: u.link?.upRssi ?? null,
          apRssi: u.link?.apRssi ?? null,
          rttMs: u.link?.rttMs ?? null,
          loss: u.link?.loss ?? null,
          at: iso(u.link?.at),
        });
      } else edges.push({ from: pid, to: nid, kind: "unknown", ...NO_LINK });
    }
    // the devices in the lists of the boards on its USB (only units that are online are in them)
    for (const l of ph.usb) {
      const root = w.units.find((x) => x.id === l.nodeId);
      if (!root) continue;
      for (const u of networkOf(w, root)) {
        for (const d of u.devices) {
          const did = `dev:${d.mac}`;
          const seen = now - 2000 - d.lastSeenS * 1000;
          nodes.push({
            id: did,
            kind: "device",
            label: d.name || d.mac,
            sub: d.ip,
            refId: null,
            ...BLANK,
            online: ph.online && d.active,
            ip: d.ip,
            mac: d.mac,
            siteId: u.siteId,
            lastSeenAt: iso(seen),
            viaPhone: ph.name,
            device: { iface: d.iface, on: u.name, lastSeenS: d.lastSeenS },
          });
          edges.push({ from: `node:${u.id}`, to: did, kind: d.iface, upRssi: null, apRssi: d.rssi, rttMs: d.rttMs, loss: d.loss, at: telAt });
        }
      }
    }
  }
  const shown = new Set(nodes.map((n) => n.id));
  return { nodes, edges: [...edges, ...second.filter((e) => shown.has(e.from))] };
}

export function overview(w: World): Overview {
  const nodes = w.units.map((u) => nodeSummary(w, u));
  const weak = nodes
    .filter((n) => n.online && n.link && ((n.link.upRssi ?? 0) < -75 || (n.link.apRssi ?? 0) < -75 || (n.link.loss ?? 0) > 0 || (n.link.rttMs ?? 0) >= 200))
    .map((n) => ({ nodeId: n.id, name: n.name, upRssi: n.link!.upRssi, apRssi: n.link!.apRssi, rttMs: n.link!.rttMs, loss: n.link!.loss }))
    .sort((a, b) => Math.min(a.upRssi ?? 0, a.apRssi ?? 0) - Math.min(b.upRssi ?? 0, b.apRssi ?? 0))
    .slice(0, 10);
  return {
    devices: { total: w.phones.length, online: w.phones.filter((p) => p.online).length },
    nodes: { total: nodes.length, online: nodes.filter((n) => n.online).length },
    clients: w.phones.reduce((s, p) => s + (p.online && p.engine?.state === "RUNNING" ? p.clients.length : 0), 0),
    weakLinks: weak,
    recentEvents: w.audit.slice(0, 10),
  };
}

export function geoMap(w: World): GeoMap {
  return {
    nodes: w.units
      .filter((u) => u.position)
      .map((u) => ({
        id: u.id,
        name: u.name,
        lat: u.position!.lat,
        lon: u.position!.lon,
        source: u.position!.source,
        parentId: u.parentId,
        link: nodeSummary(w, u).link,
        halowMode: u.halowMode,
        online: u.online,
        fixed: u.fixedPosition !== null,
      })),
    phones: w.phones
      .filter((p) => p.location)
      .map((p) => ({ id: p.id, name: p.name, lat: p.location!.lat, lon: p.location!.lon, online: p.online, at: iso(p.location!.at), platform: p.platform ?? "android" })),
  };
}

export { iso };
