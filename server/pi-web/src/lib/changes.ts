/*
 * What Save & Apply is about to change, in the words of the pages: one line per setting ("Guests: Internet access: on →
 * off"), and what each part of it does to the Wi-Fi. A password is never shown.
 */
import { isObj, jsonEqual } from "@web/lib/json";
import { type PhoneConfig, type PhoneGroup, effectiveBands, networkName, syncedProfiles } from "@web/lib/phoneConfig";
import type { PlatformSettings } from "../types";
import { bandName } from "./words";
import { countryName } from "./countries";

export interface Change {
  /** The network, "Wi-Fi", … */
  what: string;
  text: string;
  /**
   * Devices lose the Wi-Fi for a moment: of one network, or all. A new password reaches a running access point; its list
   * of networks and that of blocked devices are read only when it starts (linux/compile).
   */
  cuts?: Cut;
}
/** "name": all, and they don't come back by themselves. */
type Cut = "network" | "all" | "name";

const yes = (v: unknown) => (v ? "on" : "off");
const shown = (v: unknown): string => (typeof v === "boolean" ? yes(v) : v === "" || v === null || v === undefined ? "none" : String(v));
const from = (label: string, a: unknown, b: unknown, show: (v: unknown) => string = shown) => `${label}: ${show(a)} → ${show(b)}`;

const auto = (v: unknown) => (v === 0 ? "automatic" : shown(v));
type Row = [key: string, label: string, show?: (v: unknown) => string];

/** Of the whole Wi-Fi: changing one starts the access point again. */
const WIFI: Row[] = [
  ["ssid", "Name", (v) => `"${String(v)}"`],
  ["hidden", "Name hidden"],
  ["channel", "Channel (2.4 GHz)", auto],
  ["channel5", "Channel (5 GHz)", auto],
  ["bandwidth40", "40 MHz wide (2.4 GHz)"],
  ["width5", "Width (5 GHz)", (v) => (v === undefined ? "as wide as possible" : `${String(v)} MHz`)],
  ["txPower", "Transmit power", (v) => (v === 0 ? "maximum" : `${String(v)} dBm`)],
  ["maxClients", "Devices at most"],
  ["strictIsolation", "Keep networks apart"],
];

const NETWORK: Row[] = [
  ["name", "Name"],
  ["internet", "Internet access"],
  ["uplink", "Internet connection", (v) => (v === undefined || v === "" || v === "auto" ? "automatic" : String(v))],
  ["uplinkStrict", "Only this connection", (v) => yes(v === true)],
  ["uplinkLan", "May reach the home network", (v) => yes(v !== false)],
  ["devicesSeeEachOther", "Devices can see each other"],
  ["tailscale", "May reach your Tailscale network"],
  ["exitNodeIp", "Tailscale exit node"],
  ["shareSubnet", "Shared with your tailnet"],
  ["leaseHours", "A device keeps its address for", (v) => `${String(v)} h`],
  ["dns1", "DNS server 1"],
  ["dns2", "DNS server 2"],
];

function rows(list: Row[], a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  return list.flatMap(([key, label, show]) => {
    const [x, y] = [(show ?? shown)(a[key]), (show ?? shown)(b[key])];
    return x === y ? [] : [from(label, a[key], b[key], show)];
  });
}

const range = (g: PhoneGroup) => `${g.gateway}/${g.prefix}, devices ${g.dhcpStart} to ${g.dhcpEnd}`;

function networkChanges(a: PhoneConfig, b: PhoneConfig, x: PhoneGroup, y: PhoneGroup, single: boolean): Change[] {
  const what = y.name;
  const out: Change[] = [];
  // what is off, before and after, cuts nobody
  const cuts = (cut: Cut) => (x.enabled || y.enabled ? { cuts: cut } : {});
  if (x.enabled !== y.enabled) out.push({ what, text: y.enabled ? "switched on" : "switched off: its devices can't join any more", cuts: "all" });
  if (x.password !== y.password) out.push({ what, text: "new password: its devices have to join again with it", ...cuts("network") });
  if (range(x) !== range(y)) out.push({ what, text: from("Addresses", range(x), range(y)), ...cuts("network") });
  // an access point for one network separates its devices itself
  const apart = single && x.devicesSeeEachOther !== y.devicesSeeEachOther ? cuts("all") : {};
  for (const text of rows(NETWORK, x, y)) out.push({ what, text, ...(text.startsWith("Devices can see") ? apart : {}) });
  const names = (c: PhoneConfig, g: PhoneGroup) => g.canReach.map((id) => networkName(c, id) ?? id).join(", ");
  if (!jsonEqual([...x.canReach].sort(), [...y.canReach].sort())) out.push({ what, text: from("May reach", names(a, x), names(b, y)) });
  return out;
}

/** Entries of a list that came, went or changed, by [key]. */
function listChanges<T>(a: readonly T[], b: readonly T[], key: (x: T) => string) {
  const [before, after] = [new Map(a.map((x) => [key(x), x])), new Map(b.map((x) => [key(x), x]))];
  return {
    added: b.filter((x) => !before.has(key(x))),
    removed: a.filter((x) => !after.has(key(x))),
    changed: b.flatMap((x) => {
      const old = before.get(key(x));
      return old !== undefined && !jsonEqual(old, x) ? [[old, x] as const] : [];
    }),
  };
}

/** [single]: the access point runs one network only (the built-in Wi-Fi). */
export function describeChanges(a: PhoneConfig, b: PhoneConfig, pa: PlatformSettings, pb: PlatformSettings, single = false): Change[] {
  const out: Change[] = [];
  if (pa.country !== pb.country) out.push({ what: "Wi-Fi", text: from("Country", pa.country, pb.country, (v) => (v ? countryName(String(v)) : "none")), cuts: "all" });
  for (const band of ["2g", "5g"] as const) {
    if ((pa.radios[band] ?? "") !== (pb.radios[band] ?? "")) out.push({ what: "Wi-Fi", text: `another radio for ${bandName(band)}`, cuts: "all" });
  }
  const bands = (c: PhoneConfig) => effectiveBands(c).map(bandName).join(" and ");
  if (bands(a) !== bands(b)) out.push({ what: "Wi-Fi", text: from("Band", bands(a), bands(b)), cuts: "all" });
  for (const text of rows(WIFI, a, b)) out.push({ what: "Wi-Fi", text, cuts: text.startsWith("Name:") ? "name" : "all" });

  const nets = listChanges(a.groups, b.groups, (g) => g.id);
  const cut = (g: PhoneGroup) => (g.enabled ? { cuts: "all" as const } : {});
  for (const g of nets.added) out.push({ what: g.name, text: "new network", ...cut(g) });
  for (const g of nets.removed) out.push({ what: g.name, text: "deleted: its devices can't join any more", ...cut(g) });
  for (const [x, y] of nets.changed) out.push(...networkChanges(a, b, x, y, single));

  const leases = listChanges(a.staticLeases, b.staticLeases, (l) => l.mac.toLowerCase());
  const lease = (l: { label: string; mac: string }) => l.label || l.mac;
  for (const l of leases.added) out.push({ what: "Fixed IPs", text: `${lease(l)} gets ${l.ip}` });
  for (const l of leases.removed) out.push({ what: "Fixed IPs", text: `${lease(l)} no longer has ${l.ip}` });
  for (const [x, y] of leases.changed) out.push({ what: "Fixed IPs", text: x.ip === y.ip ? `${lease(y)}: changed` : `${lease(y)}: ${x.ip} → ${y.ip}` });
  const blocked = listChanges(a.blockedMacs, b.blockedMacs, (m) => m.toLowerCase());
  for (const m of blocked.added) out.push({ what: "Blocked devices", text: `${m} can't join any more`, cuts: "all" });
  for (const m of blocked.removed) out.push({ what: "Blocked devices", text: `${m} may join again`, cuts: "all" });

  const [sa, sb] = [syncedProfiles(a), syncedProfiles(b)];
  const profiles = listChanges(sa.profiles, sb.profiles, (p) => p.id);
  for (const p of profiles.added) out.push({ what: "Profiles", text: `new profile "${p.name}"` });
  for (const p of profiles.removed) out.push({ what: "Profiles", text: `"${p.name}" deleted` });
  for (const [x, y] of profiles.changed) {
    if (x.name !== y.name) out.push({ what: "Profiles", text: `"${x.name}" is now "${y.name}"` });
    else if (y.id !== sb.activeProfile) out.push({ what: "Profiles", text: `"${y.name}" changed` });
  }
  if (a.profiles.length > 0 && sa.activeProfile !== sb.activeProfile) {
    out.push({ what: "Profiles", text: `"${sb.profiles.find((p) => p.id === sb.activeProfile)?.name ?? ""}" is used` });
  }

  // anything the pages don't know by name (from a newer SegAP, say) still shows that it changes
  const known = new Set(["groups", "staticLeases", "blockedMacs", "profiles", "activeProfile", "bands", "band5", "keepWidth24", ...WIFI.map(([k]) => k)]);
  const more = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !known.has(k) && !jsonEqual(a[k], b[k]) && !(isObj(a[k]) && isObj(b[k]) && jsonEqual(a[k], b[k])));
  for (const k of more) out.push({ what: "Other", text: `${k} changed` });
  return out;
}

/** The worst that the changes do to the Wi-Fi. */
export const cutBy = (changes: readonly Change[]): Cut | null => (["name", "all", "network"] as const).find((cut) => changes.some((c) => c.cuts === cut)) ?? null;
