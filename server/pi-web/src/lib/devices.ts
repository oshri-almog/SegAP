/* Every device SegAP knows of, as rows: those on its Wi-Fi, and those in the HaLow networks behind the boards. */
import { parseIpv4 } from "@web/lib/ipv4";
import { type PhoneConfig, networkName } from "@web/lib/phoneConfig";
import { matchesQuery } from "@web/lib/sort";
import type { Status } from "../types";
import { bandName } from "./words";

export interface DeviceRow {
  key: string;
  kind: "wifi" | "halow";
  name: string;
  mac: string;
  ip: string;
  /** What the filter goes by: a network's or a link's id. */
  networkId: string;
  network: string;
  /** How it is connected. */
  via: string;
  /** HaLow: the unit it is attached to. */
  unit?: string;
  rssi: number | null;
  /** kbit/s and bytes, to and from the device. */
  down: number | null;
  up: number | null;
  downBytes: number | null;
  upBytes: number | null;
  /** Seconds connected; negative: seconds since it was last seen. */
  since: number | null;
  active: boolean;
}

export function deviceRows(status: Status | undefined, config: PhoneConfig | null): DeviceRow[] {
  if (!status) return [];
  const running = new Map(status.groups.map((g) => [g.id, g.name]));
  const wifi = (status.clients ?? []).map((c): DeviceRow => ({
    key: `w ${c.mac}`, kind: "wifi", name: c.hostname, mac: c.mac, ip: c.ip, networkId: c.group,
    network: running.get(c.group) ?? (config && networkName(config, c.group)) ?? (c.group || "?"),
    via: `Wi-Fi ${bandName(c.band)}`, rssi: c.rssi, down: c.txRate, up: c.rxRate, downBytes: c.txBytes, upBytes: c.rxBytes, since: c.connectedSec, active: true,
  }));
  const links = new Map((status.usb?.links ?? []).map((l) => [l.id, l.name || l.id]));
  const halow = (status.usb?.devices ?? []).filter((d) => !d.router).map((d): DeviceRow => ({
    key: `h ${d.linkId} ${d.mac}`, kind: "halow", name: d.host ?? "", mac: d.mac, ip: d.ip ?? "", networkId: d.linkId,
    network: links.get(d.linkId) ?? d.linkId, via: `HaLow, at ${d.unit || "?"}`, unit: d.unit, rssi: d.rssi ?? null,
    down: null, up: null, downBytes: null, upBytes: null, since: d.active ? null : -(d.lastSeenS ?? 0), active: d.active,
  }));
  return [...wifi, ...halow];
}

/** The networks and links that rows are in, for the filter. */
export function networksOf(rows: readonly DeviceRow[]): { value: string; label: string }[] {
  const seen = new Map<string, { label: string; n: number }>();
  for (const r of rows) seen.set(r.networkId, { label: r.network, n: (seen.get(r.networkId)?.n ?? 0) + 1 });
  return [...seen].map(([value, { label, n }]) => ({ value, label: `${label} (${n})` })).sort((a, b) => a.label.localeCompare(b.label));
}

export const findDevices = (rows: readonly DeviceRow[], query: string, network: string | null): DeviceRow[] =>
  rows.filter((r) => (!network || r.networkId === network) && matchesQuery(query, r.name, r.mac, r.ip, r.network, r.via));

/** What rows can be sorted by; the names are those of the columns. */
export const SORTS = {
  name: { label: "Name", value: (r: DeviceRow) => r.name },
  ip: { label: "IP address", value: (r: DeviceRow) => parseIpv4(r.ip) },
  network: { label: "Network", value: (r: DeviceRow) => r.network },
  rssi: { label: "Signal", value: (r: DeviceRow) => r.rssi },
  rate: { label: "Speed", value: (r: DeviceRow) => (r.down === null && r.up === null ? null : (r.down ?? 0) + (r.up ?? 0)) },
  bytes: { label: "Data", value: (r: DeviceRow) => (r.downBytes === null && r.upBytes === null ? null : (r.downBytes ?? 0) + (r.upBytes ?? 0)) },
  since: { label: "Connected", value: (r: DeviceRow) => r.since },
} as const;
export type SortKey = keyof typeof SORTS;

/** A signal in words, for people who don't know dBm. */
export function signalWord(rssi: number): string {
  if (rssi >= -60) return "very good";
  if (rssi >= -70) return "good";
  if (rssi >= -80) return "weak";
  return "very weak";
}
