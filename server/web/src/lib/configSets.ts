/*
 * Global configuration (CONFIG-SETS.md): the config set editor's pure helpers. The draft is the API's own document
 * (`ConfigSetDocInput`): every item gets its `f…` id here when it is made, so the set's references (a network's
 * `canReach`, a fixed client's network, a schedule's target, the profile in use) work before the first save; the
 * server keeps ids it is given. Network passwords are a value, the mask (keep the stored one) or `{ generate: true }`.
 *
 * Also: SSID fill-ins and their preview, schedule texts, the sync status words, what a set sets, the HaLow key paths a
 * set may not set, and bulk action result counts.
 */
import {
  BULK_ACTION_LABELS,
  FLEET_ID_RE,
  HLR_FIELDS,
  SECRET_MASK,
  TEMPLATE_SECRET_PATHS,
  configSetDocSchema,
  leafPaths,
  setHalowPathProblem,
  templatePathProblem,
  type BulkAction,
  type BulkResult,
  type ConfigSetDoc,
  type ConfigSetDocInput,
  type ConfigSetStatusCounts,
  type ConfigSetSummary,
  type ConfigSetVia,
  type FleetDefaults,
  type FleetNetwork,
  type FleetProfile,
  type HlrField,
  type Schedule,
  type ScheduleState,
  type SetSyncStatus,
} from "@segap/shared";
import { formatRelative } from "./format";
import { normalizeMac } from "./ipv4";

export type SetDraft = ConfigSetDocInput;
export type DraftProfile = SetDraft["profiles"][number];
export type DraftNetwork = SetDraft["networks"][number];
export type DraftSchedule = SetDraft["schedules"][number];
export type NetworkPassword = FleetNetwork["password"];

/* ---------------------------------------------------------------- ids */

const ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** A new item id ("f" + 9 of [0-9a-z]) not in [taken]. */
export function newFleetId(taken: Iterable<string> = []): string {
  const used = new Set(taken);
  for (;;) {
    const b = new Uint8Array(9);
    crypto.getRandomValues(b);
    const id = `f${[...b].map((x) => ID_CHARS[x % 36]).join("")}`;
    if (!used.has(id)) return id;
  }
}

/** Every id the draft uses (profiles, networks, schedules). */
export function draftIds(d: SetDraft): string[] {
  return [...d.profiles, ...d.networks, ...d.schedules].map((x) => x.id).filter((x): x is string => !!x);
}

/* ---------------------------------------------------------------- draft and document */

/** The set's document (as the server sends it, secrets masked) as an editable draft. */
export function docToDraft(doc: ConfigSetDoc): SetDraft {
  return structuredClone({
    profiles: doc.profiles,
    activeProfile: doc.activeProfile,
    networks: doc.networks,
    clients: { blocked: doc.clients.blocked, fixed: doc.clients.fixed },
    defaults: doc.defaults,
    schedules: doc.schedules,
    halow: { config: doc.halow.config ?? {} },
  }) as SetDraft;
}

/** [v] without keys whose value is undefined (the API's strict schemas refuse nothing else, but JSON keeps the draft tidy). */
function compact<T extends object>(v: T): T {
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)) as T;
}

/**
 * The draft as the API takes it: names trimmed, optional fields left out when unset, references to items the draft
 * no longer has dropped (a network's `canReach`).
 */
export function draftToDoc(d: SetDraft): ConfigSetDocInput {
  const netIds = new Set(d.networks.map((n) => n.id));
  return {
    profiles: d.profiles.map((p) => compact({ ...p, name: p.name.trim() })),
    activeProfile: d.activeProfile && d.profiles.some((p) => p.id === d.activeProfile) ? d.activeProfile : null,
    networks: d.networks.map((n) =>
      compact({ ...n, name: n.name.trim(), dns1: n.dns1.trim(), dns2: n.dns2.trim(), canReach: n.canReach.filter((r) => r !== n.id && netIds.has(r)) }),
    ),
    clients: {
      blocked: d.clients.blocked.map((b) => ({ mac: b.mac.trim(), label: b.label.trim() })),
      fixed: d.clients.fixed.map((f) => ({ ...f, mac: f.mac.trim(), label: f.label.trim() })),
    },
    defaults: compact({ ...d.defaults }),
    schedules: d.schedules.map((s) => ({ ...s, name: s.name.trim(), days: [...new Set(s.days)].sort((a, b) => a - b) })),
    halow: { config: d.halow.config },
  };
}

/** Canonical JSON (sorted keys): the same document always gives the same text. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Whether two drafts say the same thing (what Save would send). */
export function sameDraft(a: SetDraft, b: SetDraft): boolean {
  return canonical(draftToDoc(a)) === canonical(draftToDoc(b));
}

/* ---------------------------------------------------------------- new items */

export const DEFAULT_PROFILE: Omit<FleetProfile, "id" | "name" | "ssid"> = {
  channel: 6,
  hidden: false,
  maxClients: 10,
  strictIsolation: true,
  band5: false,
  channel5: 0,
  txPower: 0,
  bandwidth40: false,
};

export function newProfile(d: SetDraft, name: string): DraftProfile {
  return { id: newFleetId(draftIds(d)), name, ssid: "{device}", ...DEFAULT_PROFILE };
}

export function newNetwork(d: SetDraft, name: string): DraftNetwork {
  return {
    id: newFleetId(draftIds(d)),
    name,
    password: { generate: true },
    internet: true,
    devicesSeeEachOther: true,
    dns1: "1.1.1.1",
    dns2: "",
    leaseHours: 12,
    tailscale: false,
    canReach: [],
    exitNodeIp: "",
    exitNodeName: "",
    shareSubnet: false,
    enabled: true,
    platforms: ["android", "openwrt"],
  };
}

export function newSchedule(d: SetDraft, timezone: string): DraftSchedule {
  return {
    id: newFleetId(draftIds(d)),
    name: "",
    enabled: true,
    target: { kind: "hotspot" },
    days: [1, 2, 3, 4, 5],
    start: "08:00",
    end: "18:00",
    timezone,
  };
}

/** The draft without network [id]: its fixed clients, the reach to it and the schedules for it go too. */
export function withoutNetwork(d: SetDraft, id: string): SetDraft {
  return {
    ...d,
    networks: d.networks.filter((n) => n.id !== id).map((n) => ({ ...n, canReach: n.canReach.filter((r) => r !== id) })),
    clients: { ...d.clients, fixed: d.clients.fixed.filter((f) => f.network !== id) },
    schedules: d.schedules.filter((s) => !(s.target.kind === "network" && s.target.network === id)),
  };
}

/** The draft without profile [id]: no longer the profile in use, and its schedules go. */
export function withoutProfile(d: SetDraft, id: string): SetDraft {
  return {
    ...d,
    profiles: d.profiles.filter((p) => p.id !== id),
    activeProfile: d.activeProfile === id ? null : d.activeProfile,
    schedules: d.schedules.filter((s) => !(s.target.kind === "profile" && s.target.profile === id)),
  };
}

/** What removing network [id] also takes with it, for the confirm dialog. */
export function networkDependents(d: SetDraft, id: string): { fixed: number; schedules: number; reachedFrom: string[] } {
  return {
    fixed: d.clients.fixed.filter((f) => f.network === id).length,
    schedules: d.schedules.filter((s) => s.target.kind === "network" && s.target.network === id).length,
    reachedFrom: d.networks.filter((n) => n.id !== id && n.canReach.includes(id)).map((n) => n.name),
  };
}

/* ---------------------------------------------------------------- SSID fill-ins */

export interface FillIns {
  device: string;
  mac4: string;
  site: string;
}

/** An example device for the preview when the set has no member yet (fictional). */
export const EXAMPLE_FILLINS: FillIns = { device: "Field S10", mac4: "7c31", site: "North field" };

/** [ssid] with {device}, {mac4} and {site} filled in for one device. */
export function fillSsid(ssid: string, f: FillIns): string {
  return ssid.replaceAll("{device}", f.device).replaceAll("{mac4}", f.mac4).replaceAll("{site}", f.site);
}

export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** The fill-ins [ssid] uses, and braces that are not one of them. */
export function ssidFillInsUsed(ssid: string): { used: string[]; unknown: string[] } {
  const all = ssid.match(/\{[^{}]*\}/g) ?? [];
  const known = ["{device}", "{mac4}", "{site}"];
  return { used: [...new Set(all.filter((x) => known.includes(x)))], unknown: [...new Set(all.filter((x) => !known.includes(x)))] };
}

/** The SSID for each example device, with its length and whether it is too long (32 bytes). */
export function ssidPreview(ssid: string, devices: FillIns[]): { device: string; ssid: string; bytes: number; tooLong: boolean }[] {
  return devices.map((f) => {
    const s = fillSsid(ssid, f);
    const bytes = utf8Bytes(s);
    return { device: f.device, ssid: s, bytes, tooLong: bytes > 32 || s.trim() === "" };
  });
}

/* ---------------------------------------------------------------- checks before sending */

const SECTION_NAMES: Record<string, string> = {
  profiles: "Profile",
  networks: "Network",
  schedules: "Schedule",
};

/** One zod issue of the draft in words: "Network Guests: password: 8-63 printable characters". */
function issueText(d: SetDraft, path: readonly PropertyKey[], message: string): string {
  const [section, index, ...rest] = path.map((p) => (typeof p === "symbol" ? String(p) : p));
  const field = rest.join(".");
  if (typeof section === "string" && typeof index === "number" && SECTION_NAMES[section]) {
    const list = (d as unknown as Record<string, { name?: string }[]>)[section] ?? [];
    const item = list[index];
    const name = item?.name?.trim() ? `"${item.name.trim()}"` : `${index + 1}`;
    return `${SECTION_NAMES[section]} ${name}${field ? `, ${field}` : ""}: ${message}`;
  }
  if (section === "clients" && typeof rest[0] === "number") {
    const kind = index === "blocked" ? "Blocked client" : "Fixed address";
    const list = index === "blocked" ? d.clients.blocked : d.clients.fixed;
    const mac = list[rest[0]]?.mac ?? `${rest[0] + 1}`;
    return `${kind} ${mac}${rest.length > 1 ? `, ${rest.slice(1).join(".")}` : ""}: ${message}`;
  }
  const where = path.map(String).join(".");
  return where ? `${where}: ${message}` : message;
}

/**
 * What is wrong with the draft before it goes to the server: the API's own schema (the shared zod schema), and the
 * rules across items the server checks too (CONFIG-SETS.md 1.3, 1.1). Empty: it may be sent.
 */
export function draftProblems(d: SetDraft): string[] {
  const doc = draftToDoc(d);
  const out: string[] = [];
  const parsed = configSetDocSchema.safeParse(doc);
  if (!parsed.success) for (const i of parsed.error.issues) out.push(issueText(doc, i.path, i.message));

  const dup = (names: string[], what: string) => {
    const seen = new Set<string>();
    for (const n of names.map((x) => x.trim().toLowerCase()).filter(Boolean)) {
      if (seen.has(n)) out.push(`Two ${what} are called "${n}"`);
      seen.add(n);
    }
  };
  dup(doc.profiles.map((p) => p.name), "profiles");
  dup(doc.networks.map((n) => n.name), "networks");
  dup(doc.schedules.map((s) => s.name), "schedules");

  const pw = new Map<string, string>();
  for (const n of doc.networks) {
    if (typeof n.password !== "string" || n.password === SECRET_MASK) continue;
    const other = pw.get(n.password);
    if (other) out.push(`Networks "${other}" and "${n.name}" have the same password: each network needs its own`);
    pw.set(n.password, n.name);
  }

  const netIds = new Set(doc.networks.map((n) => n.id));
  const profIds = new Set(doc.profiles.map((p) => p.id));
  for (const s of doc.schedules) {
    if (s.target.kind === "network" && !netIds.has(s.target.network)) out.push(`Schedule "${s.name}": pick one of the set's networks`);
    if (s.target.kind === "profile" && !profIds.has(s.target.profile)) out.push(`Schedule "${s.name}": pick one of the set's profiles`);
  }

  const blocked = new Set<string>();
  for (const b of doc.clients.blocked) {
    const m = normalizeMac(b.mac);
    if (m && blocked.has(m)) out.push(`${b.mac} is blocked twice`);
    if (m) blocked.add(m);
  }
  const fixedMacs = new Set<string>();
  const hosts = new Map<string, string>();
  for (const f of doc.clients.fixed) {
    const m = normalizeMac(f.mac);
    if (m && fixedMacs.has(m)) out.push(`${f.mac} has two fixed addresses`);
    if (m) fixedMacs.add(m);
    if (!netIds.has(f.network)) out.push(`Fixed address ${f.mac}: pick one of the set's networks`);
    const key = `${f.network}/${f.host}`;
    const other = hosts.get(key);
    if (other) out.push(`Fixed addresses ${other} and ${f.mac} use the same host number .${f.host}`);
    hosts.set(key, f.mac);
    if (m && blocked.has(m)) out.push(`${f.mac} is both blocked and given a fixed address`);
  }

  for (const path of leafPaths(doc.halow.config).keys()) {
    const p = setHalowProblem(path);
    if (p) out.push(`HaLow units, ${path}: ${p}`);
  }
  return out;
}

/* ---------------------------------------------------------------- HaLow unit defaults */

/** Why a set may not set HaLow key [path] (the template rules, and a mesh's keys), or null. */
export function setHalowProblem(path: string): string | null {
  return setHalowPathProblem(path) ?? templatePathProblem(path);
}

/** Secrets a set may carry for HaLow units (kept encrypted, shown masked). */
export const SET_HALOW_SECRETS: readonly string[] = TEMPLATE_SECRET_PATHS;

/** The HaLowRouter fields a set may set, and those it may not with why (pins and wiring left out). */
export function setHalowFields(): { allowed: HlrField[]; forbidden: { field: HlrField; why: string }[] } {
  const allowed: HlrField[] = [];
  const forbidden: { field: HlrField; why: string }[] = [];
  for (const f of HLR_FIELDS) {
    if (f.advanced) continue;
    const why = setHalowProblem(f.path);
    if (why) forbidden.push({ field: f, why });
    else allowed.push(f);
  }
  return { allowed, forbidden };
}

/** A field's starting value when it is added to the set. */
export function halowDefaultValue(f: HlrField): unknown {
  switch (f.kind) {
    case "bool":
      return false;
    case "int":
    case "number":
      return f.min !== undefined && f.min > 0 ? f.min : 0;
    case "enum":
      return f.options?.[0]?.value ?? "";
    case "cidrs":
      return [];
    default:
      return "";
  }
}

/** [config] without [path] (and without objects left empty). */
export function withoutPath(config: Record<string, unknown>, path: string): Record<string, unknown> {
  const steps = path.split(".");
  const go = (cur: unknown, i: number): unknown => {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return cur;
    const o = { ...(cur as Record<string, unknown>) };
    const k = steps[i]!;
    if (i === steps.length - 1) delete o[k];
    else {
      const next = go(o[k], i + 1);
      if (next && typeof next === "object" && !Array.isArray(next) && Object.keys(next).length === 0) delete o[k];
      else o[k] = next;
    }
    return o;
  };
  return go(config, 0) as Record<string, unknown>;
}

/* ---------------------------------------------------------------- radio and app defaults */

export interface DefaultField {
  key: keyof FleetDefaults;
  label: string;
  help: string;
  options: { value: string; label: string }[];
  /** Phones only, routers only, or both. */
  platforms: "android" | "openwrt" | "both";
}

const yesNo = (yes: string, no: string) => [
  { value: "true", label: yes },
  { value: "false", label: no },
];

export const DEFAULT_FIELDS: DefaultField[] = [
  { key: "engineMode", label: "Engine", platforms: "android", help: "How the phone runs the hotspot.",
    options: [{ value: "AUTO", label: "Automatic" }, { value: "ROOT", label: "Root only" }, { value: "SHIZUKU", label: "Shizuku only" }] },
  { key: "wifiMode", label: "Phone's own Wi-Fi while the hotspot runs", platforms: "android", help: "Keep the phone's Wi-Fi as it is, or turn it off.",
    options: [{ value: "KEEP", label: "Keep as is" }, { value: "OFF", label: "Turn Wi-Fi off" }] },
  { key: "macMode", label: "Access point MAC address", platforms: "android", help: "A random address SegAP keeps, or the Wi-Fi chip's own.",
    options: [{ value: "RANDOM", label: "Random" }, { value: "HARDWARE", label: "Hardware" }] },
  { key: "txPower", label: "Transmit power", platforms: "both", help: "Lower: shorter range and less interference.",
    options: [{ value: "0", label: "Maximum" }, ...[17, 14, 11, 8, 5].map((p) => ({ value: String(p), label: `${p} dBm` }))] },
  { key: "bandwidth40", label: "Channel width (2.4 GHz)", platforms: "both", help: "40 MHz only where no neighbouring network overlaps.",
    options: [{ value: "radio", label: "As the radio is set" }, { value: "false", label: "20 MHz" }, { value: "true", label: "40 MHz" }] },
  { key: "bands", label: "Bands (routers)", platforms: "openwrt", help: "The bands a router runs the Wi-Fi name on.",
    options: [{ value: "2g", label: "2.4 GHz" }, { value: "5g", label: "5 GHz" }, { value: "2g,5g", label: "Both" }] },
  { key: "width5", label: "Channel width (5 GHz, routers)", platforms: "openwrt", help: "The 5 GHz radio's width.",
    options: [{ value: "20", label: "20 MHz" }, { value: "40", label: "40 MHz" }, { value: "80", label: "80 MHz" }] },
  { key: "maxClients", label: "Max devices", platforms: "both", help: "Devices that may join at once.",
    options: Array.from({ length: 10 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) })) },
  { key: "strictIsolation", label: "Strict isolation", platforms: "both", help: "Traffic between devices passes through the firewall.",
    options: yesNo("On (recommended)", "Off") },
  { key: "hidden", label: "Hidden network", platforms: "both", help: "Don't broadcast the Wi-Fi name.", options: yesNo("Hidden", "Broadcast") },
  { key: "tsAutoLogin", label: "Tailscale auto-login (routers)", platforms: "openwrt",
    help: "The server logs in a router's per-network Tailscale nodes by itself.", options: yesNo("On", "Off") },
];

/** A default's value as the select shows it ("" = the device's own). */
export function defaultToText(d: FleetDefaults, key: keyof FleetDefaults): string {
  if (key === "bandwidth40" && d.keepWidth24) return "radio";
  const v = d[key];
  if (v === undefined) return "";
  return Array.isArray(v) ? v.join(",") : String(v);
}

/** The defaults with [key] set from the select's [text] ("" removes it: the device's own). */
export function defaultFromText(d: FleetDefaults, key: keyof FleetDefaults, text: string): FleetDefaults {
  const next = { ...d } as Record<string, unknown>;
  // the 2.4 GHz width is one choice in two keys
  if (key === "bandwidth40") {
    delete next["keepWidth24"];
    if (text === "radio") next["keepWidth24"] = true;
  }
  if (text === "") {
    delete next[key];
    return next as FleetDefaults;
  }
  switch (key) {
    case "txPower":
    case "maxClients":
    case "width5":
      next[key] = Number(text);
      break;
    case "bandwidth40":
    case "strictIsolation":
    case "hidden":
    case "tsAutoLogin":
      next[key] = text === "true";
      break;
    case "bands":
      next[key] = text.split(",");
      break;
    default:
      next[key] = text;
  }
  return next as FleetDefaults;
}

/* ---------------------------------------------------------------- schedules */

export const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
/** Monday first, as the day picker shows them. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

/** "every day", "Mon–Fri", "weekends", "Mon, Wed–Fri". */
export function daysText(days: readonly number[]): string {
  const set = new Set(days);
  if (set.size === 7) return "every day";
  if (set.size === 0) return "no days";
  if (set.size === 5 && [1, 2, 3, 4, 5].every((x) => set.has(x))) return "Mon–Fri";
  if (set.size === 2 && set.has(0) && set.has(6)) return "weekends";
  const order = WEEK_ORDER.filter((x) => set.has(x));
  const runs: number[][] = [];
  for (const x of order) {
    const last = runs[runs.length - 1];
    const prev = last?.[last.length - 1];
    if (last && prev !== undefined && WEEK_ORDER.indexOf(x as (typeof WEEK_ORDER)[number]) === WEEK_ORDER.indexOf(prev as (typeof WEEK_ORDER)[number]) + 1) last.push(x);
    else runs.push([x]);
  }
  return runs.map((r) => (r.length >= 3 ? `${DAY_SHORT[r[0]!]}–${DAY_SHORT[r[r.length - 1]!]}` : r.map((x) => DAY_SHORT[x]).join(", "))).join(", ");
}

/** The window ends the next day (an end before the start). */
export function pastMidnight(start: string, end: string): boolean {
  return end < start;
}

/** What the schedule switches, in words. */
export function scheduleTargetText(s: Pick<Schedule, "target">, d: Pick<SetDraft, "profiles" | "networks">): string {
  switch (s.target.kind) {
    case "hotspot":
      return "Hotspot on";
    case "network": {
      const id = s.target.network;
      return `Network "${d.networks.find((n) => n.id === id)?.name ?? "deleted"}" on`;
    }
    case "profile": {
      const id = s.target.profile;
      return `Profile "${d.profiles.find((p) => p.id === id)?.name ?? "deleted"}" in use`;
    }
  }
}

/** "Hotspot on Mon–Fri 08:00–18:00", "… 22:00–06:00 (until the next day)". */
export function scheduleText(s: Pick<Schedule, "target" | "days" | "start" | "end">, d: Pick<SetDraft, "profiles" | "networks">): string {
  return `${scheduleTargetText(s, d)} ${daysText(s.days)} ${s.start}–${s.end}${pastMidnight(s.start, s.end) ? " (until the next day)" : ""}`;
}

/** The browser's time zone (the default for a new schedule). */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Time zones for the picker: the browser's list, else a few common ones. */
export function timeZones(): string[] {
  try {
    const list = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone");
    if (list && list.length) return list.includes("UTC") ? list : ["UTC", ...list];
  } catch {
    // older browsers
  }
  return ["UTC", "Europe/London", "Europe/Amsterdam", "Europe/Berlin", "Asia/Jerusalem", "America/New_York", "America/Los_Angeles", "Asia/Tokyo", "Australia/Sydney"];
}

/** A schedule's state now: "Open now · closes in 3 h", "Closed · opens in 9 h", "Off". */
export function scheduleStateText(s: Pick<ScheduleState, "enabled" | "open" | "nextEdgeAt">, now = Date.now()): { text: string; color: string } {
  if (!s.enabled) return { text: "Off", color: "gray" };
  const next = s.nextEdgeAt ? formatRelative(s.nextEdgeAt, now) : null;
  if (s.open) return { text: `Open now${next ? ` · closes ${next}` : ""}`, color: "teal" };
  return { text: `Closed${next ? ` · opens ${next}` : ""}`, color: "gray" };
}

/* ---------------------------------------------------------------- sync status */

export const SET_STATUS_LABELS: Record<SetSyncStatus, string> = {
  "in-sync": "in sync",
  pending: "pending",
  syncing: "syncing",
  drift: "drift",
  failed: "failed",
  none: "no set",
};

export const SET_STATUS_COLORS: Record<SetSyncStatus, string> = {
  "in-sync": "teal",
  pending: "blue",
  syncing: "cyan",
  drift: "orange",
  failed: "red",
  none: "gray",
};

export const SET_STATUS_HELP: Record<SetSyncStatus, string> = {
  "in-sync": "It has the set's newest revision.",
  pending: "Offline or busy: it gets the set when it can.",
  syncing: "The server is sending the set to it now.",
  drift: "Something was changed on it: the set is put back at the next sync.",
  failed: "It refused the set, or the set doesn't fit it: the message says why. Sync now retries.",
  none: "It follows no set.",
};

export const VIA_LABELS: Record<ConfigSetVia, string> = {
  device: "chosen for the device",
  unit: "chosen for the unit",
  site: "its site's set",
  default: "the default set",
  none: "no set",
};

/** The counts as "3 in sync · 1 pending · 1 failed" parts (zero ones left out). */
export function statusParts(c: ConfigSetStatusCounts): { status: SetSyncStatus; count: number }[] {
  const parts: { status: SetSyncStatus; count: number }[] = [
    { status: "in-sync", count: c.inSync },
    { status: "pending", count: c.pending },
    { status: "syncing", count: c.syncing },
    { status: "drift", count: c.drift },
    { status: "failed", count: c.failed },
  ];
  return parts.filter((p) => p.count > 0);
}

/** The status counts of a member list. */
export function countStatuses(list: { status: SetSyncStatus }[]): ConfigSetStatusCounts {
  const c: ConfigSetStatusCounts = { inSync: 0, pending: 0, syncing: 0, drift: 0, failed: 0 };
  for (const m of list) {
    if (m.status === "in-sync") c.inSync++;
    else if (m.status === "pending") c.pending++;
    else if (m.status === "syncing") c.syncing++;
    else if (m.status === "drift") c.drift++;
    else if (m.status === "failed") c.failed++;
  }
  return c;
}

/** What a set sets, for the list: "2 profiles · 1 network · 3 blocked clients". */
export function setsText(c: ConfigSetSummary["counts"]): string[] {
  const n = (k: number, one: string, many = `${one}s`) => (k > 0 ? `${k} ${k === 1 ? one : many}` : null);
  return [
    n(c.profiles, "profile"),
    n(c.networks, "network"),
    n(c.blocked, "blocked client"),
    n(c.fixed, "fixed address", "fixed addresses"),
    n(c.schedules, "schedule"),
    n(c.defaults, "default"),
    n(c.halowPaths, "HaLow setting"),
  ].filter((x): x is string => x !== null);
}

/** The same counts from a document (the set page's draft). */
export function docCounts(d: SetDraft): ConfigSetSummary["counts"] {
  return {
    profiles: d.profiles.length,
    networks: d.networks.length,
    blocked: d.clients.blocked.length,
    fixed: d.clients.fixed.length,
    schedules: d.schedules.length,
    defaults: Object.values(d.defaults).filter((v) => v !== undefined).length,
    halowPaths: leafPaths(d.halow.config).size,
  };
}

/* ---------------------------------------------------------------- bulk actions */

export const BULK_RESULT_COLORS: Record<BulkResult["results"][number]["result"], string> = {
  done: "teal",
  skipped: "gray",
  offline: "blue",
  failed: "red",
};

export function bulkResultCounts(r: BulkResult): Record<BulkResult["results"][number]["result"], number> {
  const c = { done: 0, skipped: 0, offline: 0, failed: 0 };
  for (const x of r.results) c[x.result]++;
  return c;
}

/** "Start the hotspot: 4 done, 1 offline". */
export function bulkResultText(r: BulkResult): string {
  const c = bulkResultCounts(r);
  const parts = (["done", "skipped", "offline", "failed"] as const).filter((k) => c[k] > 0).map((k) => `${c[k]} ${k}`);
  return `${BULK_ACTION_LABELS[r.action as BulkAction] ?? r.action}: ${parts.join(", ") || "nothing to do"}`;
}

/** Whether [id] is an item of a set on a device (the set's ids, CONFIG-SETS.md 1.1). */
export const isFleetId = (id: string): boolean => FLEET_ID_RE.test(id);
