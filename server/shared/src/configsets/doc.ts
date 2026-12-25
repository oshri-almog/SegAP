/*
 * A config set's document as the server keeps it (CONFIG-SETS.md 1.1): new item ids, an edited document normalised
 * (ids given, passwords resolved: the mask keeps the stored one, `{ generate: true }` makes one), and the problems of
 * the set itself (nothing is saved while there is one). Pure.
 */
import { SECRET_MASK } from "../api.js";
import {
  EMPTY_CONFIG_SET_DOC, FLEET_ID_RE, setHalowPathProblem,
  type ConfigSetDoc, type ConfigSetDocInput, type FleetNetwork,
} from "../configsets.js";
import { getPath, leafPaths, setPath } from "../hlr/partial.js";
import { CHANNELS_5GHZ, validateGroup, validatePassword, type PhoneGroup } from "../segapConfig.js";
import { generatePassword, normalizeMac } from "../segapIpv4.js";
import { isValidTimeZone, hhmmMinutes } from "./schedule.js";

type Json = Record<string, unknown>;

/** Secrets a set's `halow.config` may carry (CONFIG-SETS.md 1.1), by key path inside it. */
export const SET_HALOW_SECRET_PATHS = ["wifi.sta_pass", "lora.link.key"] as const;

/** The secrets of a set's document, as path steps ("*": every element): what the server stores encrypted. */
export const SET_SECRET_PATHS: string[][] = [
  ["networks", "*", "password"],
  ...SET_HALOW_SECRET_PATHS.map((p) => ["halow", "config", ...p.split(".")]),
];

const ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** A new item id: "f" + 9 of [0-9a-z] (FLEET_ID_RE), not in [taken]. */
export function newFleetId(taken: ReadonlySet<string> = new Set()): string {
  for (;;) {
    const b = new Uint8Array(9);
    globalThis.crypto.getRandomValues(b);
    const id = `f${[...b].map((x) => ID_CHARS[x % 36]).join("")}`;
    if (!taken.has(id)) return id;
  }
}

/** A stored document read leniently: every part present (an older or damaged one gets the empty parts). */
export function readSetDoc(v: unknown): ConfigSetDoc {
  const d = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Partial<ConfigSetDoc>;
  const e = EMPTY_CONFIG_SET_DOC;
  return {
    profiles: Array.isArray(d.profiles) ? d.profiles : [],
    activeProfile: typeof d.activeProfile === "string" ? d.activeProfile : null,
    networks: Array.isArray(d.networks) ? d.networks : [],
    clients: {
      blocked: Array.isArray(d.clients?.blocked) ? d.clients!.blocked : [],
      fixed: Array.isArray(d.clients?.fixed) ? d.clients!.fixed : [],
    },
    defaults: d.defaults && typeof d.defaults === "object" ? d.defaults : { ...e.defaults },
    schedules: Array.isArray(d.schedules) ? d.schedules : [],
    halow: { config: d.halow?.config && typeof d.halow.config === "object" ? d.halow.config : {} },
  };
}

export interface NormalizeOptions {
  /** Makes a password for `{ generate: true }` (default: like the app, 12 characters). */
  generatePassword?: () => string;
  /** Makes an item id (default newFleetId). */
  newId?: (taken: ReadonlySet<string>) => string;
}

/**
 * [input] (as the API takes it) as the server keeps it: each profile, network and schedule has its id, each network
 * password is a string (the mask keeps [stored]'s, by the network's id; `{ generate: true }` makes one), each secret of
 * `halow.config` sent as the mask keeps the stored one, MACs are written 0E:5E:A1:00:7C:31. `problems`: a mask with no
 * stored value.
 */
export function normalizeSetDoc(input: ConfigSetDocInput, stored: ConfigSetDoc | null, opts: NormalizeOptions = {}): { doc: ConfigSetDoc; problems: string[] } {
  const problems: string[] = [];
  const gen = opts.generatePassword ?? (() => generatePassword());
  const taken = new Set<string>();
  for (const x of [...input.profiles, ...input.networks, ...input.schedules]) if (x.id) taken.add(x.id);
  const idOf = (id: string | undefined): string => {
    if (id) return id;
    const made = (opts.newId ?? newFleetId)(taken);
    taken.add(made);
    return made;
  };
  const mac = (m: string) => normalizeMac(m)?.toUpperCase() ?? m;
  const networks = input.networks.map((n) => {
    const id = idOf(n.id);
    let password: string;
    if (typeof n.password === "string" && n.password !== SECRET_MASK) password = n.password;
    else if (n.password === SECRET_MASK) {
      const prev = stored?.networks.find((x) => x.id === id)?.password;
      if (typeof prev === "string" && prev !== "") password = prev;
      else {
        problems.push(`network "${n.name}": there is no stored password to keep: type one or generate one`);
        password = "";
      }
    } else password = gen();
    const out: Omit<FleetNetwork, "password"> & { id: string; password: string } = { ...structuredClone(n), id, password };
    return out;
  });
  // nested form first: a dotted key ({"wifi.sta_pass": …}) is the same setting, and the secrets' paths only see nested ones
  const halow: Json = {};
  for (const [path, v] of leafPaths(input.halow.config)) setPath(halow, path, structuredClone(v));
  for (const p of SET_HALOW_SECRET_PATHS) {
    if (getPath(halow, p) !== SECRET_MASK) continue;
    const prev = stored ? getPath(stored.halow.config, p) : undefined;
    if (typeof prev === "string" && prev !== "") setPath(halow, p, prev);
    else problems.push(`halow.config.${p}: there is no stored value to keep: type it`);
  }
  const doc: ConfigSetDoc = {
    profiles: input.profiles.map((p) => ({ ...structuredClone(p), id: idOf(p.id) })),
    activeProfile: input.activeProfile,
    networks,
    clients: {
      blocked: input.clients.blocked.map((b) => ({ ...b, mac: mac(b.mac) })),
      fixed: input.clients.fixed.map((f) => ({ ...f, mac: mac(f.mac) })),
    },
    defaults: structuredClone(input.defaults),
    schedules: input.schedules.map((s) => ({ ...structuredClone(s), id: idOf(s.id), days: [...new Set(s.days)].sort((a, b) => a - b) })),
    halow: { config: halow },
  };
  return { doc, problems };
}

/** [doc] with every secret shown as the mask (the API's view). */
export function maskSetDoc(doc: ConfigSetDoc): ConfigSetDoc {
  const out = structuredClone(doc);
  for (const n of out.networks) if (n.password) n.password = SECRET_MASK;
  for (const p of SET_HALOW_SECRET_PATHS) {
    const v = getPath(out.halow.config, p);
    if (typeof v === "string" && v !== "") setPath(out.halow.config as Json, p, SECRET_MASK);
  }
  return out;
}

const UPLINK_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;

/**
 * The problems of the set itself (nothing is saved while there is one), and warnings: duplicate ids and names, a
 * reference (canReach, activeProfile, a schedule's target, a fixed client's network) to an item the set doesn't have,
 * two networks with one password, a field a device would refuse, a schedule's time zone or window, the HaLow keys a set
 * may not set. The HaLow template rules are the server's (setunits.halowConfigProblems).
 */
export function setDocProblems(doc: ConfigSetDoc): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const add = (p: string) => {
    if (!problems.includes(p)) problems.push(p);
  };

  const ids = new Map<string, number>();
  for (const x of [...doc.profiles, ...doc.networks, ...doc.schedules]) ids.set(x.id, (ids.get(x.id) ?? 0) + 1);
  for (const [id, n] of ids) {
    if (n > 1) add(`two items have the id ${id}`);
    if (!FLEET_ID_RE.test(id)) add(`${id} is not an item id (f + 9 of 0-9, a-z)`);
  }
  const dupNames = (what: string, names: string[]) => {
    const seen = new Set<string>();
    for (const n of names) {
      const k = n.trim().toLowerCase();
      if (seen.has(k)) add(`two ${what} are named "${n.trim()}"`);
      seen.add(k);
    }
  };
  dupNames("profiles", doc.profiles.map((p) => p.name));
  dupNames("networks", doc.networks.map((n) => n.name));
  dupNames("schedules", doc.schedules.map((s) => s.name));

  const netIds = new Set(doc.networks.map((n) => n.id));
  const profIds = new Set(doc.profiles.map((p) => p.id));
  const netName = (id: string) => doc.networks.find((n) => n.id === id)?.name ?? id;

  for (const p of doc.profiles) {
    if (p.channel5 !== 0 && !CHANNELS_5GHZ.includes(p.channel5)) add(`profile "${p.name}": 5 GHz channel ${p.channel5} isn't supported`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(p.ssid)) add(`profile "${p.name}": the network name can't contain control characters`);
    if (!/\{(device|mac4|site)\}/.test(p.ssid) && new TextEncoder().encode(p.ssid).length > 32) add(`profile "${p.name}": the network name is longer than 32 bytes`);
    const unknown = (p.ssid.match(/\{[a-z0-9]+\}/gi) ?? []).filter((t) => !["{device}", "{mac4}", "{site}"].includes(t));
    if (unknown.length) warnings.push(`profile "${p.name}": ${unknown.join(", ")} is not filled in (only {device}, {mac4} and {site} are)`);
    if (p.width5 !== undefined && !p.band5 && !(p.bands ?? []).includes("5g")) warnings.push(`profile "${p.name}": the 5 GHz width applies only with 5 GHz on`);
  }
  if (doc.activeProfile !== null && !profIds.has(doc.activeProfile)) add(`the profile every device uses (${doc.activeProfile}) is not a profile of the set`);

  const byPw = new Map<string, string[]>();
  for (const n of doc.networks) {
    for (const id of n.canReach) {
      if (id === n.id) add(`network "${n.name}" can't reach itself`);
      else if (!netIds.has(id)) add(`network "${n.name}" reaches a network the set doesn't have (${id})`);
      else {
        const o = doc.networks.find((x) => x.id === id)!;
        if (!n.platforms.some((p) => o.platforms.includes(p))) warnings.push(`network "${n.name}" reaches "${o.name}", which no device of its kind gets`);
      }
    }
    const pw = validatePassword(n.password);
    if (pw) add(`network "${n.name}": ${pw}`);
    if (n.password) byPw.set(n.password, [...(byPw.get(n.password) ?? []), n.name]);
    // the field checks a device makes (its subnet aside: each device numbers the network itself)
    const probe: PhoneGroup = {
      ...n, password: n.password || "placeholder-1", gateway: "192.168.250.1", prefix: 24, dhcpStart: "192.168.250.100", dhcpEnd: "192.168.250.200",
      uplink: n.uplink, uplinkStrict: n.uplinkStrict,
    };
    for (const e of validateGroup(probe)) if (!/^Password/.test(e) && !/plain ASCII|start or end with a space/.test(e)) add(`network "${n.name}": ${e}`);
    if (n.uplink !== undefined && n.uplink !== "" && n.uplink !== "auto") {
      if (n.uplink.startsWith("usb:")) {
        if (!/^usb:[a-z0-9]{1,16}$/.test(n.uplink)) add(`network "${n.name}": uplink '${n.uplink}' is not usb:<link id>`);
      } else if (!UPLINK_RE.test(n.uplink)) add(`network "${n.name}": uplink '${n.uplink}' is not an interface name`);
      else if (n.uplink === "lan" || n.uplink === "loopback" || n.uplink.startsWith("segap")) add(`network "${n.name}": ${n.uplink} can't be an uplink`);
    }
    if ((n.uplink !== undefined || n.uplinkStrict !== undefined) && !n.platforms.includes("openwrt")) {
      warnings.push(`network "${n.name}": the uplink applies only to routers, and it goes to phones only`);
    }
  }
  for (const names of byPw.values()) if (names.length > 1) add(`${names.map((x) => `"${x}"`).join(" and ")} have the same password: each network needs its own`);

  const fixedMacs = new Map<string, number>();
  const hosts = new Map<string, number>();
  for (const f of doc.clients.fixed) {
    const m = normalizeMac(f.mac) ?? f.mac;
    fixedMacs.set(m, (fixedMacs.get(m) ?? 0) + 1);
    if (!netIds.has(f.network)) add(`fixed address of ${f.mac}: the set has no network ${f.network}`);
    const k = `${f.network}/${f.host}`;
    hosts.set(k, (hosts.get(k) ?? 0) + 1);
  }
  for (const [m, n] of fixedMacs) if (n > 1) add(`${m.toUpperCase()} has more than one fixed address`);
  for (const [k, n] of hosts) {
    if (n < 2) continue;
    const [net, host] = k.split("/");
    add(`host ${host} on "${netName(net!)}" is the fixed address of ${n} clients`);
  }
  const blocked = new Set<string>();
  for (const b of doc.clients.blocked) {
    const m = normalizeMac(b.mac) ?? b.mac;
    if (blocked.has(m)) warnings.push(`${m.toUpperCase()} is blocked twice`);
    blocked.add(m);
    if (fixedMacs.has(m)) warnings.push(`${m.toUpperCase()} is blocked and has a fixed address`);
  }

  for (const s of doc.schedules) {
    if (!isValidTimeZone(s.timezone)) add(`schedule "${s.name}": ${s.timezone} is not a time zone (such as Asia/Jerusalem or UTC)`);
    if (hhmmMinutes(s.start) === hhmmMinutes(s.end)) add(`schedule "${s.name}": its window has no length (it starts and ends at ${s.start})`);
    if (s.target.kind === "network" && !netIds.has(s.target.network)) add(`schedule "${s.name}": the set has no network ${s.target.network}`);
    if (s.target.kind === "profile" && !profIds.has(s.target.profile)) add(`schedule "${s.name}": the set has no profile ${s.target.profile}`);
  }
  const profileScheds = doc.schedules.filter((s) => s.enabled && s.target.kind === "profile");
  if (profileScheds.length > 1) warnings.push("with several profile schedules, the first one whose window is open decides the profile");

  for (const path of leafPaths(doc.halow.config).keys()) {
    const why = setHalowPathProblem(path);
    if (why) add(`halow.config.${path}: ${why}`);
  }
  return { problems, warnings };
}
