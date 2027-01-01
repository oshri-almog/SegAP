/*
 * Merging a config set into a SegAP device's configuration (CONFIG-SETS.md 1.3), pure: `applySet`. Also leaving a set
 * (`leaveSet`: the set's items become the device's own) and what the schedules decide now (`scheduleEffect`).
 *
 * The device's configuration is handled as the raw config.json it is: only what the set decides is touched, unknown
 * keys stay, and a set that sets nothing returns the configuration unchanged (the Default set changes no device).
 */
import { FLEET_ID_RE, type ConfigSetDoc, type ConfigSetPlatform, type SetManaged } from "../configsets.js";
import { carrierLabel, carriersOf, ESP32_FACTS_UNKNOWN, parseCarrier, uplinkName } from "../esp32Config.js";
import { allProblems, nextGroupId, nextProfileId, newGroupBase, readPhoneConfig, ssidBytes } from "../segapConfig.js";
import { broadcastOf, formatIpv4, networkCidr, networkOf, normalizeMac, parseIpv4 } from "../segapIpv4.js";
import { windowOpenAt } from "./schedule.js";

type Json = Record<string, unknown>;

/** The device a set is merged into. */
export interface SetDevice {
  platform: ConfigSetPlatform;
  /** Its name ({device} in an SSID). */
  name: string;
  /** The last four hex digits of its MAC as its machine names use them ({mac4}: machineSuffix). */
  mac4: string;
  /** Its site's name ({site}), or null. */
  site: string | null;
  /** It takes an automatic 2.4 GHz channel and keepWidth24 (the cap radio.auto24); absent: yes. */
  auto24?: boolean;
  /**
   * It carries one Wi-Fi network (the cap esp32). It keeps its own: of the set's networks it takes only the one it has
   * already, or one with the name of its own, without what it can't do (exit node, shared subnet). The set's other
   * networks that it holds (it ran a version that can do several, and went back) stay as they are.
   */
  oneNetwork?: boolean;
  /* ESP32 devices (CONFIG-SETS.md 1.3): */
  /** Its own radio's bands, one at a time; absent: as the set says. */
  bands?: ("2g" | "5g")[];
  /** Cap net.carriers: its radios and ports, from its stored configuration (carriersIn). It takes every network of the set. */
  carriers?: string[];
  /** Its own radio carries several networks. */
  multinet?: boolean;
  /** It shares subnets on Tailscale. */
  routes?: boolean;
}

/** What the set's schedules decide now: networks on or off by their windows, the profile of an open profile window. */
export interface ScheduleEffect {
  networks: Record<string, boolean>;
  profile: string | null;
}

export interface ApplySetInput {
  /** The device's latest configuration, secrets in clear. */
  config: Json;
  /** The set's document, secrets in clear. */
  doc: ConfigSetDoc;
  device: SetDevice;
  /** What the server put on the device last time. */
  managed: SetManaged;
  /** The schedules' current state (scheduleEffect); absent: no schedule window is open. */
  schedules?: ScheduleEffect;
}

export interface ApplySetResult {
  /** The configuration with the set merged in (secrets in clear). */
  config: Json;
  /** Why it cannot go to the device (nothing is pushed while there is one). */
  problems: string[];
  /** The set's items now on the device. */
  managed: SetManaged;
  /** What changes, one line each (names and counts, never a secret). */
  summary: string[];
  /** The configuration differs from the input. */
  changed: boolean;
}

export const EMPTY_MANAGED: SetManaged = { profiles: [], networks: [], blocked: [], fixed: [] };

/** Settings a profile holds (Models.kt); the optional ones are left out when unset. */
const SETTING_KEYS = [
  "ssid", "channel", "hidden", "maxClients", "bssid", "iface", "wifiMode", "strictIsolation", "band5", "channel5",
  "txPower", "bandwidth40", "macMode", "engineMode", "bands", "width5", "keepWidth24",
] as const;
const OPTIONAL_KEYS = ["engineMode", "bands", "width5", "keepWidth24"] as const;
/** Radio and app defaults (fleetDefaultsSchema) that go into the settings in effect and every profile. */
const DEFAULT_KEYS = ["engineMode", "wifiMode", "macMode", "txPower", "bandwidth40", "maxClients", "strictIsolation", "hidden"] as const;
const ROUTER_DEFAULT_KEYS = ["bands", "width5"] as const;

const NETWORK_LABELS: Record<string, string> = {
  name: "name", password: "password", internet: "internet", devicesSeeEachOther: "clients see each other", dns1: "DNS", dns2: "DNS",
  leaseHours: "lease time", tailscale: "Tailscale", canReach: "reaches", exitNodeIp: "exit node", exitNodeName: "exit node",
  shareSubnet: "share subnet", enabled: "on/off", on: "radios and ports", ssid: "Wi-Fi name", uplink: "uplink", uplinkStrict: "uplink", gateway: "subnet", prefix: "subnet",
  dhcpStart: "DHCP range", dhcpEnd: "DHCP range",
};

export const isFleetId = (id: unknown): id is string => typeof id === "string" && FLEET_ID_RE.test(id);
const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);
const objs = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => !!x && typeof x === "object" && !Array.isArray(x)) : []);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
const sameName = (a: unknown, b: string) => str(a).trim().toLowerCase() === b.trim().toLowerCase();

/** Canonical JSON (sorted keys): two configurations with the same content give the same text. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Json;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

/** "0e-5e-a1-00-7c-31" → "0E:5E:A1:00:7C:31"; null if not a MAC. */
export function macUpper(mac: string): string | null {
  return normalizeMac(mac)?.toUpperCase() ?? null;
}

/** {device}, {mac4} and {site} in [ssid] filled in for [d]. */
export function fillSsid(ssid: string, d: Pick<SetDevice, "name" | "mac4" | "site">): string {
  return ssid.replaceAll("{device}", d.name).replaceAll("{mac4}", d.mac4).replaceAll("{site}", d.site ?? "");
}

/** What [doc]'s schedules decide at [at]: each network with an enabled schedule is on while one of its windows is open. */
export function scheduleEffect(doc: Pick<ConfigSetDoc, "schedules">, at: Date | number): ScheduleEffect {
  const networks: Record<string, boolean> = {};
  let profile: string | null = null;
  for (const s of doc.schedules) {
    if (!s.enabled) continue;
    const open = windowOpenAt(s, at);
    if (s.target.kind === "network") networks[s.target.network] = (networks[s.target.network] ?? false) || open;
    else if (s.target.kind === "profile" && open && profile === null) profile = s.target.profile;
  }
  return { networks, profile };
}

/** A network id renamed everywhere it is named: networks' and links' canReach, fixed addresses. */
function renameGroup(groups: Json[], leases: Json[], links: Json[], from: string, to: string) {
  const map = (ids: unknown) => strs(ids).map((x) => (x === from ? to : x));
  for (const g of groups) if (Array.isArray(g["canReach"])) g["canReach"] = map(g["canReach"]);
  for (const l of links) if (Array.isArray(l["canReach"])) l["canReach"] = map(l["canReach"]);
  for (const l of leases) if (l["groupId"] === from) l["groupId"] = to;
}

/** The changed fields of two objects, as labels (deduplicated, in [labels]' words and order, then the others by name). */
function changedFields(a: Json, b: Json, labels: Record<string, string>, skip: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (skip.includes(k) || canonicalJson(a[k]) === canonicalJson(b[k])) continue;
    const l = labels[k] ?? k;
    if (!out.includes(l)) out.push(l);
  }
  const order = [...new Set(Object.values(labels))];
  const rank = (l: string) => (order.includes(l) ? order.indexOf(l) : order.length);
  return out.sort((x, y) => rank(x) - rank(y) || x.localeCompare(y));
}

/** An ESP32 device's own radio serves one band at a time, and only what its chip can: [o]'s bands and width cut to that. */
function cutBands(o: Json, can: readonly string[] | undefined): void {
  if (!can) return;
  const want = Array.isArray(o["bands"]) ? strs(o["bands"]) : o["band5"] === true ? ["5g"] : ["2g"];
  const band = want.includes("5g") && can.includes("5g") ? "5g" : "2g";
  if (o["bands"] !== undefined || want[0] !== band) o["bands"] = [band];
  if (o["band5"] === true && band === "2g") o["band5"] = false;
  if (typeof o["width5"] === "number" && (o["width5"] as number) > 40) o["width5"] = 40;
}

/**
 * The radios and ports of a network that is new on an ESP32 device: its own radio when no other network is on it (or it
 * carries several), and with [every] the free Wi-Fi radios of the boards that are access points already. A board's radio
 * is never taken otherwise: what a board is for, its owner decides.
 */
function newCarriers(groups: Json[], links: Json[], device: SetDevice, every: boolean): string[] {
  const held = new Set(groups.flatMap((g) => carriersOf(g)));
  const isAp = (id: string) => held.has(`halow:${id}`) || held.has(`wifi:${id}`)
    || links.some((l) => l["id"] === id && ["ap", "mesh_gw"].includes(str((l["halow"] as Json | null | undefined)?.["mode"])));
  return (device.carriers ?? []).filter((x) => {
    if (x === "radio0") return device.multinet || !held.has(x);
    const c = parseCarrier(x);
    return every && c?.kind === "wifi" && !held.has(x) && isAp(c.linkId);
  });
}

/**
 * The set merged into the device's configuration (CONFIG-SETS.md 1.3): stale items removed, the set's networks
 * (kept by id, taken over by name, or in a new subnet), its profiles, the defaults, the profile in use, its client
 * controls, then the problems.
 */
export function applySet(input: ApplySetInput): ApplySetResult {
  const { doc, device } = input;
  const router = device.platform === "openwrt";
  const auto24 = device.auto24 !== false;
  const fx = input.schedules ?? { networks: {}, profile: null };
  const before = clone(input.config) ?? {};
  const c: Json = clone(input.config) ?? {};
  const summary: string[] = [];
  const problems: string[] = [];
  /** What the set asks and an ESP32 device can't do: said beside what changes. */
  const notes: string[] = [];
  const esp32 = !!device.oneNetwork || !!device.carriers;
  let groups = objs(c["groups"]);
  let profiles = objs(c["profiles"]);
  let leases = objs(c["staticLeases"]);
  const links = objs(c["usbLinks"]);
  const prevGroups = new Map(objs(before["groups"]).map((g) => [str(g["id"]), g]));
  const prevProfiles = new Map(objs(before["profiles"]).map((p) => [str(p["id"]), p]));
  const nameOfProfile = (id: string) => str((prevProfiles.get(id) ?? profiles.find((p) => p["id"] === id))?.["name"], id || "none");

  let setNets = doc.networks.filter((n) => n.platforms.includes(device.platform));
  const kept = new Set<string>();
  if (device.oneNetwork) {
    for (const n of setNets) if (groups.some((g) => g["id"] === n.id)) kept.add(n.id);
    // of several it runs the first one that is on
    const runs = groups.find((g) => kept.has(str(g["id"])) && g["enabled"] !== false)?.["id"];
    const own = setNets.find((n) => n.id === runs)
      ?? setNets.find((n) => kept.has(n.id))
      ?? setNets.find((n) => groups.some((g) => !isFleetId(g["id"]) && sameName(g["name"], n.name)));
    setNets = own ? [own] : [];
    if (own) kept.delete(own.id);
  }
  if (esp32) {
    setNets = setNets.map((n) => {
      const up = uplinkName(n.uplink ?? "");
      const has = !!device.carriers && !!up && (!up.startsWith("usb:") || links.some((l) => `usb:${str(l["id"])}` === up && l["internetSource"] === true));
      const auto = n.uplink === undefined || n.uplink === "" || n.uplink === "auto";
      if (n.exitNodeIp) notes.push(`network "${n.name}": this device can't use an exit node`);
      if (n.shareSubnet && !device.routes) notes.push(`network "${n.name}": this device can't share its network on Tailscale`);
      if (!auto && !has) notes.push(`network "${n.name}": this device has no uplink "${n.uplink}": automatic`);
      return { ...n, exitNodeIp: "", exitNodeName: "", shareSubnet: n.shareSubnet && !!device.routes,
        ...(auto || has ? {} : { uplink: "auto" }) };
    });
  }
  const setNetIds = new Set(setNets.map((n) => n.id));
  const setProfIds = new Set(doc.profiles.map((p) => p.id));

  /* 1. stale items: the set's earlier ones (f… ids) it no longer has, with their fixed clients and every canReach to them */
  const removedProfiles = new Set<string>();
  for (const g of [...groups]) {
    const id = str(g["id"]);
    if (!isFleetId(id) || setNetIds.has(id) || kept.has(id)) continue;
    groups = groups.filter((x) => x !== g);
    for (const o of groups) if (Array.isArray(o["canReach"])) o["canReach"] = strs(o["canReach"]).filter((x) => x !== id);
    for (const l of links) if (Array.isArray(l["canReach"])) l["canReach"] = strs(l["canReach"]).filter((x) => x !== id);
    leases = leases.filter((l) => l["groupId"] !== id);
    summary.push(`network "${str(g["name"], id)}" removed`);
  }
  for (const p of [...profiles]) {
    const id = str(p["id"]);
    if (!isFleetId(id) || setProfIds.has(id)) continue;
    profiles = profiles.filter((x) => x !== p);
    removedProfiles.add(id);
    summary.push(`profile "${str(p["name"], id)}" removed`);
  }

  /* 2. networks */
  const how = new Map<string, { kind: "kept" | "taken" | "new"; from?: string }>();
  for (const n of setNets) {
    let idx = groups.findIndex((g) => g["id"] === n.id);
    if (idx >= 0) how.set(n.id, { kind: "kept" });
    else {
      idx = groups.findIndex((g) => !isFleetId(g["id"]) && sameName(g["name"], n.name));
      if (idx >= 0) {
        const from = str(groups[idx]!["id"]);
        renameGroup(groups, leases, links, from, n.id);
        groups[idx]!["id"] = n.id;
        how.set(n.id, { kind: "taken", from });
      } else {
        const base = newGroupBase(readPhoneConfig({ ...c, groups, usbLinks: links }));
        const on = device.carriers ? newCarriers(groups, links, device, n.everyRadio === true) : null;
        if (on && !on.length) notes.push(`network "${n.name}" is on no radio yet: choose one on the device`);
        groups.push({ id: n.id, gateway: `${base}.1`, prefix: 24, dhcpStart: `${base}.100`, dhcpEnd: `${base}.200`, ...(on ? { on } : {}) });
        idx = groups.length - 1;
        how.set(n.id, { kind: "new" });
      }
    }
    const prev = groups[idx]!;
    const next: Json = {
      ...prev, id: n.id, name: n.name, password: n.password, leaseHours: n.leaseHours, internet: n.internet,
      devicesSeeEachOther: n.devicesSeeEachOther, dns1: n.dns1, dns2: n.dns2, tailscale: n.tailscale, canReach: [],
      exitNodeIp: n.exitNodeIp, exitNodeName: n.exitNodeName, shareSubnet: n.shareSubnet, enabled: fx.networks[n.id] ?? n.enabled,
    };
    if (router) {
      if (n.uplink !== undefined) next["uplink"] = n.uplink;
      else delete next["uplink"];
      if (n.uplinkStrict !== undefined) next["uplinkStrict"] = n.uplinkStrict;
      else delete next["uplinkStrict"];
    }
    groups[idx] = next;
  }
  // what a set's network reaches: the set's choice, among the set's networks on this device
  for (const n of setNets) {
    const g = groups.find((x) => x["id"] === n.id)!;
    g["canReach"] = n.canReach.filter((id) => id !== n.id && (setNetIds.has(id) || kept.has(id)));
  }

  /* 3. profiles: the device keeps its radio interface and BSSID */
  const profHow = new Map<string, { kind: "kept" | "taken" | "new"; from?: string }>();
  for (const sp of doc.profiles) {
    let idx = profiles.findIndex((p) => p["id"] === sp.id);
    if (idx >= 0) profHow.set(sp.id, { kind: "kept" });
    else {
      idx = profiles.findIndex((p) => !isFleetId(p["id"]) && sameName(p["name"], sp.name));
      if (idx >= 0) {
        const from = str(profiles[idx]!["id"]);
        if (c["activeProfile"] === from) c["activeProfile"] = sp.id;
        profHow.set(sp.id, { kind: "taken", from });
      } else profHow.set(sp.id, { kind: "new" });
    }
    const prev = idx >= 0 ? profiles[idx]! : null;
    const ssid = fillSsid(sp.ssid, device);
    if (ssidBytes(ssid) > 32) problems.push(`profile "${sp.name}": the network name "${ssid}" is longer than 32 bytes once filled in`);
    // an older version refuses an automatic 2.4 GHz channel: it keeps the channel it has until it is updated
    const had = prev?.["channel"] ?? c["channel"];
    const channel = sp.channel !== 0 || auto24 ? sp.channel : typeof had === "number" && had >= 1 && had <= 13 ? had : 6;
    const next: Json = {
      ...(prev ?? {}), id: sp.id, name: sp.name, ssid, channel, hidden: sp.hidden, maxClients: sp.maxClients,
      strictIsolation: sp.strictIsolation, band5: sp.band5, channel5: sp.channel5, txPower: sp.txPower, bandwidth40: sp.bandwidth40,
    };
    if (sp.keepWidth24 && auto24) next["keepWidth24"] = true;
    else delete next["keepWidth24"];
    if (!prev) {
      for (const k of ["iface", "bssid"] as const) if (c[k] !== undefined) next[k] = clone(c[k]);
    }
    for (const k of ["macMode", "wifiMode", "engineMode"] as const) {
      if (sp[k] !== undefined) next[k] = sp[k];
      else if (!prev && c[k] !== undefined) next[k] = clone(c[k]);
    }
    if (router) {
      if (sp.bands !== undefined) next["bands"] = [...sp.bands];
      else delete next["bands"];
      if (sp.width5 !== undefined) next["width5"] = sp.width5;
      else delete next["width5"];
    }
    if (sp.boardChannels && device.carriers) {
      // the boards' Wi-Fi radios in the order of the links
      const radios: Json = { ...(next["radios"] as Json | undefined) };
      device.carriers.filter((x) => x.startsWith("wifi:")).forEach((x, i) => {
        const ch = sp.boardChannels![i];
        if (ch !== undefined) radios[x] = { ...(radios[x] as Json | undefined), channel: ch };
      });
      if (Object.keys(radios).length) next["radios"] = radios;
    }
    cutBands(next, device.bands);
    if (idx >= 0) profiles[idx] = next;
    else profiles.push(next);
  }

  /* 4. defaults on the settings in effect and every profile */
  const defaults = doc.defaults as Record<string, unknown>;
  const dkeys = [...DEFAULT_KEYS, ...(router ? ROUTER_DEFAULT_KEYS : [])].filter((k) => defaults[k] !== undefined);
  const applyDefaults = (o: Json) => {
    for (const k of dkeys) o[k] = clone(defaults[k]);
    if (defaults["keepWidth24"] === true && auto24) o["keepWidth24"] = true;
    else if (defaults["bandwidth40"] !== undefined) delete o["keepWidth24"];
    if (dkeys.includes("bands") || dkeys.includes("width5")) cutBands(o, device.bands);
  };
  // The device's own values under a default are kept in `managed`: they come back when the set drops the default
  // (unless the setting was changed on the device since).
  const overridden: NonNullable<SetManaged["overridden"]> = {};
  const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);
  let restored = 0;
  const withDefaults = (o: Json, key: string) => {
    const was = input.managed.overridden?.[key] ?? {};
    for (const [k, v] of Object.entries(was)) {
      if (!same(o[k], v.forced)) continue;
      if (same(v.own, v.forced)) continue;
      if (v.own === null || v.own === undefined) delete o[k];
      else o[k] = clone(v.own);
    }
    const own: Json = { ...o };
    applyDefaults(o);
    const kept: Record<string, { own: unknown; forced: unknown }> = {};
    for (const k of [...dkeys, "keepWidth24"]) if (!same(own[k], o[k])) kept[k] = { own: clone(own[k]) ?? null, forced: clone(o[k]) ?? null };
    if (Object.keys(kept).length > 0) overridden[key] = kept;
    restored += Object.keys(was).filter((k) => !(k in kept)).length;
  };
  withDefaults(c, "");
  for (const p of profiles) {
    if (isFleetId(p["id"])) applyDefaults(p);
    else withDefaults(p, str(p["id"]));
  }
  if (restored > 0) summary.push("the device's own settings are back where the set no longer has a default");

  /* 5. the profile in use (a schedule's, the set's, else the device's own; the first one when its choice was removed) */
  const cur = str(c["activeProfile"]);
  const ids = profiles.map((p) => str(p["id"]));
  if (profiles.length === 0 && removedProfiles.size > 0) {
    // the app keeps at least one profile: the settings in effect become "Default"
    const p: Json = { id: "p1", name: "Default" };
    for (const k of SETTING_KEYS) if (c[k] !== undefined) p[k] = clone(c[k]);
    profiles.push(p);
    ids.push("p1");
  }
  const own = input.managed.ownProfile;
  let target: string | null = null;
  if (fx.profile && ids.includes(fx.profile)) target = fx.profile;
  else if (doc.activeProfile && ids.includes(doc.activeProfile)) target = doc.activeProfile;
  else if (ids.includes(cur)) target = cur;
  else if (removedProfiles.has(cur) || (cur === "" && removedProfiles.size > 0)) target = own && ids.includes(own) ? own : ids[0] ?? null;
  const inUse = target ?? cur;
  const ownProfile = !isFleetId(inUse) ? undefined : !isFleetId(cur) && ids.includes(cur) ? cur : own && ids.includes(own) ? own : undefined;
  if (target !== null && (target !== cur || isFleetId(target))) {
    const p = profiles.find((x) => x["id"] === target)!;
    for (const k of SETTING_KEYS) if (p[k] !== undefined) c[k] = clone(p[k]);
    for (const k of OPTIONAL_KEYS) if (p[k] === undefined) delete c[k];
    c["activeProfile"] = target;
    if (target !== cur) summary.push(`profile in use: ${removedProfiles.has(cur) ? `"${nameOfProfile(cur)}" (removed)` : `"${nameOfProfile(cur)}"`} → "${str(p["name"], target)}"`);
  }

  /* 6. client controls */
  const prevBlocked = new Set(input.managed.blocked.map((m) => normalizeMac(m)).filter((m): m is string => !!m));
  const setBlocked = [...new Set(doc.clients.blocked.map((b) => normalizeMac(b.mac)).filter((m): m is string => !!m))];
  const setBlockedSet = new Set(setBlocked);
  const ownBlocked = strs(c["blockedMacs"]);
  const blocked = ownBlocked.filter((m) => {
    const k = normalizeMac(m);
    return !(k && prevBlocked.has(k) && !setBlockedSet.has(k));
  });
  const blockedRemoved = ownBlocked.length - blocked.length;
  const haveBlocked = new Set(blocked.map((m) => normalizeMac(m)));
  let blockedAdded = 0;
  for (const m of setBlocked) {
    if (haveBlocked.has(m)) continue;
    blocked.push(m.toUpperCase());
    blockedAdded++;
  }
  if (Array.isArray(c["blockedMacs"]) || blocked.length > 0) c["blockedMacs"] = blocked;
  if (blockedAdded || blockedRemoved) summary.push(`blocked clients: ${[blockedAdded && `+${blockedAdded}`, blockedRemoved && `−${blockedRemoved}`].filter(Boolean).join(" ")}`);

  const prevFixed = new Set(input.managed.fixed.map((m) => normalizeMac(m)).filter((m): m is string => !!m));
  const fixedHere = doc.clients.fixed.filter((f) => {
    const g = groups.find((x) => x["id"] === f.network);
    if (!g || !device.carriers) return !!g;
    // only the radio or port with the network's own addresses gives fixed ones, and a HaLow board can't
    const on = carriersOf(g);
    if (!on.length || on.some((x) => !x.includes(":"))) return true;
    const note = `network "${str(g["name"])}" is only on ${on.map((x) => carrierLabel(c, x)).join(", ")}, which can't give fixed addresses`;
    if (!notes.includes(note)) notes.push(note);
    return false;
  });
  const fixedHereMacs = new Set(fixedHere.map((f) => normalizeMac(f.mac)));
  const leasesBefore = leases.length;
  leases = leases.filter((l) => {
    const k = normalizeMac(str(l["mac"]));
    return !(k && prevFixed.has(k) && !fixedHereMacs.has(k));
  });
  const fixedRemoved = leasesBefore - leases.length;
  const appliedFixed: string[] = [];
  let fixedAdded = 0;
  let fixedChanged = 0;
  for (const f of fixedHere) {
    const mac = normalizeMac(f.mac);
    if (!mac) continue;
    const g = groups.find((x) => x["id"] === f.network)!;
    const gname = str(g["name"], f.network);
    const gw = parseIpv4(str(g["gateway"]));
    const prefix = typeof g["prefix"] === "number" ? (g["prefix"] as number) : 24;
    if (gw === null || !(prefix >= 16 && prefix <= 30)) {
      problems.push(`fixed address of ${mac.toUpperCase()}: "${gname}" has no valid subnet`);
      continue;
    }
    const net = networkOf(gw, prefix);
    const ip = (net + f.host) >>> 0;
    const ipText = formatIpv4(ip);
    const ds = parseIpv4(str(g["dhcpStart"]));
    const de = parseIpv4(str(g["dhcpEnd"]));
    if (ip >= broadcastOf(gw, prefix)) problems.push(`fixed address of ${mac.toUpperCase()}: host ${f.host} is outside "${gname}" (${networkCidr(str(g["gateway"]), prefix)})`);
    else if (ip === gw) problems.push(`fixed address of ${mac.toUpperCase()}: ${ipText} is the gateway of "${gname}"`);
    else if (ds !== null && de !== null && ip >= ds && ip <= de) {
      problems.push(`fixed address of ${mac.toUpperCase()}: ${ipText} is in the DHCP range of "${gname}" on this device (${str(g["dhcpStart"])}-${str(g["dhcpEnd"])})`);
    }
    const i = leases.findIndex((l) => normalizeMac(str(l["mac"])) === mac);
    const next: Json = { ...(i >= 0 ? leases[i]! : {}), mac: mac.toUpperCase(), groupId: f.network, ip: ipText, label: f.label };
    if (i >= 0) {
      if (canonicalJson(leases[i]) !== canonicalJson(next)) fixedChanged++;
      leases[i] = next;
    } else {
      leases.push(next);
      fixedAdded++;
    }
    appliedFixed.push(mac);
  }
  if (fixedAdded || fixedRemoved || fixedChanged) {
    summary.push(`fixed addresses: ${[fixedAdded && `+${fixedAdded}`, fixedRemoved && `−${fixedRemoved}`, fixedChanged && `~${fixedChanged}`].filter(Boolean).join(" ")}`);
  }

  // the lists back (a list the configuration did not have stays absent while it is empty)
  const put = (k: string, v: Json[]) => {
    if (Array.isArray(before[k]) || v.length > 0) c[k] = v;
  };
  put("groups", groups);
  put("profiles", profiles);
  put("staticLeases", leases);
  if (Array.isArray(before["usbLinks"])) c["usbLinks"] = links;

  /* summary of networks and profiles */
  for (const n of setNets) {
    const h = how.get(n.id)!;
    const g = groups.find((x) => x["id"] === n.id)!;
    const cidr = networkCidr(str(g["gateway"]), typeof g["prefix"] === "number" ? (g["prefix"] as number) : 24);
    if (h.kind === "new") summary.push(`network "${n.name}" added: ${cidr}`);
    else {
      const prev = prevGroups.get(h.kind === "taken" ? h.from! : n.id) ?? {};
      const fields = changedFields(prev, g, NETWORK_LABELS, ["id"]);
      if (h.kind === "taken") summary.push(`network "${n.name}" taken over by the set (keeps ${cidr})${fields.length ? `: ${fields.join(", ")}` : ""}`);
      else if (fields.length) summary.push(`network "${n.name}" changed: ${fields.join(", ")}`);
    }
  }
  for (const sp of doc.profiles) {
    const h = profHow.get(sp.id)!;
    const p = profiles.find((x) => x["id"] === sp.id)!;
    if (h.kind === "new") summary.push(`profile "${sp.name}" added`);
    else {
      const prev = prevProfiles.get(h.kind === "taken" ? h.from! : sp.id) ?? {};
      const fields = changedFields(prev, p, {}, ["id"]);
      if (h.kind === "taken") summary.push(`profile "${sp.name}" taken over by the set${fields.length ? `: ${fields.join(", ")}` : ""}`);
      else if (fields.length) summary.push(`profile "${sp.name}" changed: ${fields.join(", ")}`);
    }
  }
  const settings = changedFields(
    Object.fromEntries(SETTING_KEYS.map((k) => [k, before[k]])), Object.fromEntries(SETTING_KEYS.map((k) => [k, c[k]])), {});
  if (settings.length) summary.push(`hotspot settings in effect: ${settings.join(", ")}`);

  /* 7. problems */
  const added = setNets.filter((n) => how.get(n.id)?.kind === "new").length;
  if (groups.length > 8 && setNets.length > 0) problems.push(`${groups.length} networks: a device has at most 8${added ? ` (the set adds ${added})` : ""}`);
  for (const n of setNets) {
    for (const g of groups) {
      if (g["id"] === n.id || isFleetId(g["id"]) || str(g["password"]) !== n.password) continue;
      problems.push(`"${n.name}" (from the set) and the device's own "${str(g["name"])}" have the same password: each network needs its own`);
    }
  }
  const facts = device.carriers
    ? { ...ESP32_FACTS_UNKNOWN, bands: device.bands ?? ESP32_FACTS_UNKNOWN.bands, nets: device.multinet ? 8 : 1, isolate: !!device.multinet } : null;
  const was = new Set(allProblems(readPhoneConfig(before), device.platform, facts));
  // said above in the set's words
  const dup = (p: string) => p === "At most 8 networks" || (/use the same password - each network needs its own$/.test(p) && setNets.some((n) => p.includes(n.name)));
  for (const p of allProblems(readPhoneConfig(c), device.platform, facts)) if (!was.has(p) && !dup(p) && !problems.includes(p)) problems.push(p);

  const managed: SetManaged = {
    profiles: doc.profiles.map((p) => p.id).filter((id) => profiles.some((p) => p["id"] === id)),
    networks: [...setNets.map((n) => n.id), ...kept].filter((id) => groups.some((g) => g["id"] === id)),
    blocked: setBlocked,
    fixed: appliedFixed,
    ...(ownProfile ? { ownProfile } : {}),
    ...(Object.keys(overridden).length > 0 ? { overridden } : {}),
  };
  const changed = canonicalJson(before) !== canonicalJson(c);
  return { config: c, problems, managed, summary: changed ? [...summary, ...notes] : [], changed };
}

/**
 * The device stops following any set (CONFIG-SETS.md 1.2): the set's profiles and networks stay as its own, with new
 * `g<n>` / `p<n>` ids (every reference follows); its blocked and fixed clients stay.
 */
export function leaveSet(config: Json): { config: Json; summary: string[]; changed: boolean } {
  const c: Json = clone(config) ?? {};
  const groups = objs(c["groups"]);
  const profiles = objs(c["profiles"]);
  const leases = objs(c["staticLeases"]);
  const links = objs(c["usbLinks"]);
  const summary: string[] = [];
  for (const g of groups) {
    const id = str(g["id"]);
    if (!isFleetId(id)) continue;
    const next = nextGroupId(readPhoneConfig({ ...c, groups, usbLinks: links }));
    renameGroup(groups, leases, links, id, next);
    g["id"] = next;
    summary.push(`network "${str(g["name"], id)}" kept as the device's own`);
  }
  for (const p of profiles) {
    const id = str(p["id"]);
    if (!isFleetId(id)) continue;
    const next = nextProfileId(readPhoneConfig({ ...c, profiles }));
    if (c["activeProfile"] === id) c["activeProfile"] = next;
    p["id"] = next;
    summary.push(`profile "${str(p["name"], id)}" kept as the device's own`);
  }
  if (Array.isArray(config["groups"])) c["groups"] = groups;
  if (Array.isArray(config["profiles"])) c["profiles"] = profiles;
  if (Array.isArray(config["staticLeases"])) c["staticLeases"] = leases;
  if (Array.isArray(config["usbLinks"])) c["usbLinks"] = links;
  return { config: c, summary, changed: summary.length > 0 };
}
