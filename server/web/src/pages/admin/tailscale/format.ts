/* Admin → Tailscale: how states, expiry dates, phone matches and connection paths read on the page. */
import type { MantineColor } from "@mantine/core";
import { type ExpiryLevel, type TsCredentials, type TsDevice, type TsLogoutCause, type TsState, type TsStatus, expiryLevel } from "@segap/shared";
import { DASH, formatDateTime, formatRelative } from "../../../lib/format";

const STATES: Record<TsState, { label: string; color: MantineColor }> = {
  Running: { label: "Connected", color: "teal" },
  NeedsLogin: { label: "Needs login", color: "orange" },
  NeedsMachineAuth: { label: "Waiting for approval", color: "yellow" },
  Starting: { label: "Starting", color: "blue" },
  NoState: { label: "Starting", color: "blue" },
  Stopped: { label: "Turned off", color: "red" },
  InUseOtherUser: { label: "In use by another user", color: "red" },
  unavailable: { label: "Not answering", color: "gray" },
  not_configured: { label: "Not set up", color: "gray" },
};

type KeyKind = "auth" | "client" | "api";
const KEY_WHAT: Record<KeyKind, string> = {
  auth: "an auth key (tskey-auth-…)",
  client: "an OAuth client secret (tskey-client-…)",
  api: "an API access token (tskey-api-…)",
};
/** Where a key of kind [kind] goes, seen from a field for [field]. */
const KEY_WHERE: Record<KeyKind, Record<KeyKind, string>> = {
  auth: {
    auth: "",
    client: "Add it under Tailscale API access → Add API access… → OAuth client.",
    api: "Add it under Tailscale API access → Add API access… → Access token.",
  },
  client: { auth: "Store it under Stored auth key.", client: "", api: "Choose Access token above." },
  api: { auth: "Store it under Stored auth key.", client: "Choose OAuth client above.", api: "" },
};

/**
 * When a pasted value is another kind of Tailscale key than the field takes ([field]: "auth" an auth key,
 * "client" an OAuth client secret, "api" an access token): what it is and where it goes instead. null when it
 * is not recognisably another kind (the field's own check speaks then).
 */
export function misplacedKey(value: string, field: KeyKind): string | null {
  const kind = /^\s*tskey-(auth|client|api)-/.exec(value)?.[1] as KeyKind | undefined;
  if (!kind || kind === field) return null;
  return `This is ${KEY_WHAT[kind]}. ${KEY_WHERE[field][kind]}`;
}

/** The badge for this server's state. */
export function stateBadge(state: TsState): { label: string; color: MantineColor } {
  return STATES[state] ?? { label: state, color: "gray" };
}

const CAUSES: Record<TsLogoutCause, string> = {
  "first-login": "It has never been logged in.",
  "new-volume": "Its Tailscale state is new (a new volume, or a logout from the command line).",
  "key-expired": "Its key expired.",
  "expired-early": "Its key was expired early in the Tailscale admin console.",
  removed: "Its machine was removed in the Tailscale admin console.",
  unknown: "Its key has not expired, so it was logged out some other way: log it in by hand.",
  checking: "Checking with the Tailscale API…",
};

/** Why this server is logged out, as a sentence (null when the server does not say). */
export function causeText(cause: TsLogoutCause | null): string | null {
  return cause ? (CAUSES[cause] ?? null) : null;
}

/** The text color of an expiry date: soon yellow, urgent or passed red. */
export function expiryColor(level: ExpiryLevel): MantineColor | undefined {
  return level === "soon" ? "yellow.8" : level === "urgent" || level === "expired" ? "red" : undefined;
}

/** A key expiry cell: "Off", the date, "Expired", or DASH when unknown. */
export function expiryText(at: string | null, disabled: boolean | null, now = Date.now()): string {
  if (disabled) return "Off";
  if (!at) return DASH;
  return expiryLevel(at, disabled, now) === "expired" ? "Expired" : formatDateTime(at);
}

/** "online", "3 h ago" or "Never seen". */
export function lastSeenText(d: Pick<TsDevice, "online" | "lastSeen">, now = Date.now()): string {
  if (d.online) return "online";
  return d.lastSeen ? formatRelative(d.lastSeen, now) : "Never seen";
}

export interface MatchView {
  text: string;
  /** The phone's page, or null (no phone, an ambiguous match, a removed phone). */
  deviceId: string | null;
  tooltip: string | null;
  dimmed: boolean;
}

/** The Phone cell: which enrolled phone a tailnet machine is, and how that was found. */
export function matchText(d: Pick<TsDevice, "phone" | "phoneCandidates">): MatchView {
  if (d.phoneCandidates.length > 0) {
    const nets = [...new Set(d.phoneCandidates.map((c) => c.network))].join("', '");
    return {
      text: `Network '${nets}' on one of: ${d.phoneCandidates.map((c) => c.name).join(", ")}`,
      deviceId: null,
      tooltip: "Several phones have a SegAP network with this Tailscale name",
      dimmed: false,
    };
  }
  const p = d.phone;
  if (!p) return { text: DASH, deviceId: null, tooltip: null, dimmed: true };
  const name = p.deleted ? `${p.name} (removed)` : p.name;
  const text = p.match === "network" ? `Network '${p.network ?? "?"}' on ${name}` : name;
  const tooltip =
    p.match === "node"
      ? "Matched by its tailnet machine"
      : p.match === "ip"
        ? "Matched by its Tailscale IP"
        : "The Tailscale instance SegAP runs for this network on the phone";
  return { text, deviceId: p.deleted ? null : p.deviceId, tooltip, dimmed: p.deleted };
}

/** This server's connection to a machine. */
export function pathText(d: Pick<TsDevice, "path" | "online" | "isSelf">): string {
  if (d.isSelf) return DASH;
  const p = d.path;
  if (!p) return d.online ? "Idle" : DASH;
  if (p.kind === "direct") return "Direct";
  if (p.kind === "peer-relay") return "Peer relay";
  return p.via ? `Relay (${p.via})` : "Relay";
}

/** The first IPv4 address, else the first address. */
export function firstIp(ips: string[]): string | null {
  return ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) ?? ips[0] ?? null;
}

/** The tailnet's DNS suffix from a MagicDNS name: "segap-mgmt.tail1234.ts.net." -> "tail1234.ts.net". */
export function dnsSuffix(fqdn: string | null | undefined): string | null {
  const parts = (fqdn ?? "").replace(/\.$/, "").split(".");
  return parts.length > 1 ? parts.slice(1).join(".") : null;
}

/** A stored auth key the server would log in with (not refused before, not expired). */
export function storedKeyUsable(creds: TsCredentials | undefined, now = Date.now()): boolean {
  const k = creds?.authKey;
  return !!k && !k.failed && expiryLevel(k.expiresAt, false, now) !== "expired";
}

/** What can log this server back in: the OAuth client (it mints keys) or a usable stored key. */
export function hasReloginMethod(status: TsStatus | undefined, creds: TsCredentials | undefined): boolean {
  return !!status?.api.canMint || storedKeyUsable(creds);
}

/** Sorted for the table: machines waiting for approval first, then online ones, then by name. */
export function deviceOrder(list: readonly TsDevice[]): TsDevice[] {
  const rank = (d: TsDevice) => (d.authorized === false ? 0 : d.online ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

/* ---------------------------------------------------------------- the device table's filters */

/** The Status column's values, in the order its filter lists them. */
export const STATUS_ORDER = ["Online", "Offline", "Waiting for approval", "Key expired", "Never seen"] as const;

/** What the Status cell says (the badge's text). */
export function statusLabel(d: Pick<TsDevice, "authorized" | "expired" | "online" | "lastSeen">): (typeof STATUS_ORDER)[number] {
  if (d.authorized === false) return "Waiting for approval";
  if (d.expired) return "Key expired";
  if (!d.online && !d.lastSeen) return "Never seen";
  return d.online ? "Online" : "Offline";
}

/** The Key expiry filter's groups, in order. */
export const EXPIRY_ORDER = ["Off", "Expired", "Within 3 days", "Within 14 days", "Later"] as const;

/** A machine's key expiry as a filter group; null when unknown. */
export function expiryGroup(at: string | null, disabled: boolean | null, now = Date.now()): (typeof EXPIRY_ORDER)[number] | null {
  if (disabled) return "Off";
  switch (expiryLevel(at, disabled, now)) {
    case "expired":
      return "Expired";
    case "urgent":
      return "Within 3 days";
    case "soon":
      return "Within 14 days";
    case "ok":
      return "Later";
    default:
      return null;
  }
}

/** The Last seen filter's groups, in order. */
export const SEEN_ORDER = ["Online now", "Last 24 hours", "Last 7 days", "Last 30 days", "Older", "Never"] as const;

const DAY_MS = 86_400_000;
/** When a machine was last seen, as a filter group. */
export function lastSeenGroup(d: Pick<TsDevice, "online" | "lastSeen">, now = Date.now()): (typeof SEEN_ORDER)[number] {
  if (d.online) return "Online now";
  const t = d.lastSeen ? Date.parse(d.lastSeen) : Number.NaN;
  if (Number.isNaN(t)) return "Never";
  const age = now - t;
  return age < DAY_MS ? "Last 24 hours" : age < 7 * DAY_MS ? "Last 7 days" : age < 30 * DAY_MS ? "Last 30 days" : "Older";
}

/** The month a machine was added ("2026-12", local time); null when unknown. */
export function monthOf(at: string | null): string | null {
  const t = at ? Date.parse(at) : Number.NaN;
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** The first IPv6 address. */
export function ipv6Of(ips: string[]): string | null {
  return ips.find((ip) => ip.includes(":")) ?? null;
}

/** A cell's text as a filter value: DASH (nothing to show) is "(Blank)". */
export function orBlank(text: string | null | undefined): string | null {
  return !text || text === DASH ? null : text;
}
