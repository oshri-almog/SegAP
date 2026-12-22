/*
 * The device detail's `telemetry` (API.md "Normalized telemetry"): the phone's part of the latest `tel` with the
 * profile and network names added, and one entry per RC32 link with the board's raw status and client list.
 */
import { arr, bool, isObj, num, obj, str, strOf } from "./json";
import { type BoardClients, type BoardStatus, parseBoardClients, parseBoardStatus } from "./halowStatus";

export interface HotspotClient {
  mac: string;
  groupId: string | null;
  groupName: string | null;
  ip: string | null;
  hostname: string | null;
  rssi: number | null;
  linkDownKbps: number | null;
  linkUpKbps: number | null;
  uploadBytes: number | null;
  downloadBytes: number | null;
  uploadRate: number | null;
  downloadRate: number | null;
  connectedSince: number | null;
}

export interface PhoneEngine {
  state: string;
  backend: string | null;
  profileId: string | null;
  profileName: string | null;
  ssid: string | null;
  channel: number | null;
  frequencyMhz: number | null;
  iface: string | null;
  upstream: string | null;
  reason: string | null;
}

export interface Rc32Link {
  linkId: string;
  serial: string | null;
  name: string | null;
  mode: string | null;
  iface: string | null;
  /** The board's address on the USB link. */
  ip: string | null;
  /** The phone's own address on the link (null with older apps). */
  phoneIp: string | null;
  up: boolean | null;
  error: string | null;
  nodeId: string | null;
  statusAt: number | null;
  clientsAt: number | null;
  status: BoardStatus | null;
  clients: BoardClients | null;
}

export interface DeviceTelemetry {
  engine: PhoneEngine | null;
  profileName: string | null;
  clients: HotspotClient[];
  battery: { pct: number | null; charging: boolean | null; tempC: number | null } | null;
  location: { lat: number; lon: number; accM: number | null; altM: number | null; time: number | null } | null;
  configRev: string | null;
  rc32: Rc32Link[];
}

/** ISO string or epoch ms → epoch ms. */
function time(o: unknown, key: string): number | null {
  if (!isObj(o)) return null;
  const v = o[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/**
 * Names of the phone's networks by id. The server adds them to the phone part; accepted as a `groupNames` map
 * or a `groups` list of `{ id, name }` (and a client's own `groupName` wins over both).
 */
function groupNames(phone: unknown): Map<string, string> {
  const names = new Map<string, string>();
  const m = obj(phone, "groupNames");
  if (m) for (const [k, v] of Object.entries(m)) if (typeof v === "string") names.set(k, v);
  for (const g of arr(phone, "groups")) {
    const id = str(g, "id");
    const name = str(g, "name");
    if (id && name) names.set(id, name);
  }
  return names;
}

export function parseDeviceTelemetry(raw: unknown): DeviceTelemetry {
  const phone = obj(raw, "phone");
  const names = groupNames(phone);
  const e = obj(phone, "engine");
  const b = obj(phone, "battery");
  const loc = obj(phone, "location");
  const lat = num(loc, "lat");
  const lon = num(loc, "lon");

  return {
    engine: e && {
      state: str(e, "state") ?? "UNKNOWN",
      backend: strOf(e, "backend"),
      profileId: strOf(e, "profileId"),
      profileName: strOf(e, "profileName") ?? strOf(phone, "profileName"),
      ssid: strOf(e, "ssid"),
      channel: num(e, "channel"),
      frequencyMhz: num(e, "frequencyMhz"),
      iface: strOf(e, "iface"),
      upstream: strOf(e, "upstream"),
      reason: strOf(e, "reason"),
    },
    profileName: strOf(phone, "profileName") ?? strOf(e, "profileName"),
    clients: arr(phone, "clients")
      .filter(isObj)
      .map((c) => {
        const groupId = strOf(c, "groupId");
        return {
          mac: str(c, "mac") ?? "?",
          groupId,
          groupName: strOf(c, "groupName") ?? (groupId ? (names.get(groupId) ?? null) : null),
          ip: strOf(c, "ip"),
          hostname: strOf(c, "hostname"),
          rssi: num(c, "rssi"),
          linkDownKbps: num(c, "linkDownKbps"),
          linkUpKbps: num(c, "linkUpKbps"),
          uploadBytes: num(c, "uploadBytes"),
          downloadBytes: num(c, "downloadBytes"),
          uploadRate: num(c, "uploadRate"),
          downloadRate: num(c, "downloadRate"),
          connectedSince: time(c, "connectedSince"),
        };
      }),
    battery: b && { pct: num(b, "pct"), charging: bool(b, "charging"), tempC: num(b, "tempC") },
    location:
      lat !== null && lon !== null
        ? { lat, lon, accM: num(loc, "accM"), altM: num(loc, "altM"), time: time(loc, "time") ?? time(loc, "at") }
        : null,
    configRev: strOf(phone, "configRev"),
    rc32: arr(raw, "rc32")
      .filter(isObj)
      .map((r) => ({
        linkId: str(r, "linkId") ?? "?",
        serial: strOf(r, "serial"),
        name: strOf(r, "name"),
        mode: strOf(r, "mode"),
        iface: strOf(r, "iface"),
        ip: strOf(r, "ip"),
        phoneIp: strOf(r, "phoneIp"),
        up: bool(r, "up"),
        error: strOf(r, "error"),
        nodeId: strOf(r, "nodeId"),
        statusAt: time(r, "statusAt"),
        clientsAt: time(r, "clientsAt"),
        status: parseBoardStatus(r["status"]),
        clients: parseBoardClients(r["clients"]),
      })),
  };
}

export const USB_MODE_LABELS: Record<string, string> = {
  PHONE_ROUTER: "Phone is the router (RC32 uplink)",
  RC32_ROUTER: "RC32 is the router",
};
