/*
 * Admin -> Tailscale: the pure decisions behind the service (service.ts). Nothing here reads the database, the
 * clock, the network or tailscaled: callers pass the stored row, the time and what they read, and write what
 * comes back. Table-tested in test/tailscale.unit.test.ts.
 *
 * Timestamps: the row holds Dates (pg's timestamptz); every `now` is milliseconds since the epoch.
 */
import type { NetworkInterfaceInfo } from "node:os";
import {
  machineLabel, PUBLIC_ENROLL_PATH, PUBLIC_ENROLL_PORT, TS_DEFAULT_TAG, TS_NODE_TAG, TS_STATES, type TsDevice, type TsFunnelStatus, type TsNodeKeys,
  type TsDevicePhone, type TsDevicesResponse, type TsFunnelAuto, type TsFunnelMode, type TsLogoutCause, type TsRelogin, type TsSelf, type TsState,
  type TsStatus,
} from "@segap/shared";
import { funnelAccess, funnelAccessProblem, type FunnelView } from "./funnel.js";
import type { ApiDevice } from "./tsapi.js";
import { redactSecrets, type IpnStatus, type PeerStatus } from "./types.js";

export { redactSecrets };

const MIN = 60_000;
const HOUR = 60 * MIN;

/* ---------------------------------------------------------------- the stored row */

/** What the API says a stored auth key may do (`capabilities.devices.create`); null fields: not known. */
export interface AuthKeyCaps { reusable: boolean | null; ephemeral: boolean | null; preauthorized: boolean | null; tags: string[] | null }

/** The one `tailscale_settings` row (migration 007), as pg returns it. */
export interface TsRow {
  id: number;
  // Tailscale API access
  api_kind: "oauth" | "token" | null;
  api_secret_enc: string | null;
  /** OAuth client ID, or the access token's key ID. */
  api_id: string | null;
  api_scopes: string[];
  api_tags: string[];
  /** Access tokens only. */
  api_expires_at: Date | null;
  api_saved_at: Date | null;
  api_saved_by: string | null;
  api_last_ok_at: Date | null;
  api_last_error: string | null;
  /** Not a column: set by the service when the stored API secret cannot be decrypted (MGMT_SECRET_KEY changed). */
  api_unusable?: boolean;
  // stored auth key (authkey_id is set and cleared together with authkey_enc)
  authkey_enc: string | null;
  authkey_id: string | null;
  authkey_expires_at: Date | null;
  authkey_caps: AuthKeyCaps | null;
  authkey_saved_at: Date | null;
  authkey_saved_by: string | null;
  authkey_used_at: Date | null;
  authkey_result: string | null;
  authkey_failed: boolean;
  // automatic re-login
  auto_relogin: boolean;
  reclaim_name: boolean;
  relogin_paused: boolean;
  relogin_paused_at: Date | null;
  relogin_paused_reason: string | null;
  relogin_last_at: Date | null;
  relogin_last_result: string | null;
  relogin_failures: number;
  /** A key login this server started (self-approval is allowed for 60 min after it). */
  login_started_at: Date | null;
  login_started_method: string | null;
  approve_attempts: number;
  approve_last_at: Date | null;
  // this server's machine (while Running)
  own_node_id: string | null;
  /** The machine name to keep (first DNS label). */
  own_name: string | null;
  own_tags: string[];
  own_key_expiry: Date | null;
  own_key_expiry_disabled: boolean | null;
  own_seen_at: Date | null;
  // the previous machine after a re-login as a new one, until it is removed and its name taken back
  prev_node_id: string | null;
  prev_name: string | null;
  reclaim_attempts: number;
  reclaim_next_at: Date | null;
  reclaim_since: Date | null;
  reclaim_result: string | null;
  /** The tag of login keys for SegAP network nodes (migration 010); null: the default (nodeKeyAbility). */
  node_tag: string | null;
  /** Public enrollment through Tailscale Funnel (migrations 011, 012): the mode, and who changed it last and when. */
  funnel_mode: TsFunnelMode;
  funnel_changed_at: Date | null;
  funnel_changed_by: string | null;
  /** Mode "auto": the open router code that keeps it open now (the last to expire); null while it is closed. */
  funnel_auto_code: string | null;
  funnel_auto_name: string | null;
  funnel_auto_until: Date | null;
  updated_at: Date;
}

/** The row exactly as migration 007 inserts it, with [over] applied (tests, and a missing row). */
export function newTsRow(over: Partial<TsRow> = {}): TsRow {
  return {
    id: 1,
    api_kind: null, api_secret_enc: null, api_id: null, api_scopes: [], api_tags: [], api_expires_at: null, api_saved_at: null,
    api_saved_by: null, api_last_ok_at: null, api_last_error: null,
    authkey_enc: null, authkey_id: null, authkey_expires_at: null, authkey_caps: null, authkey_saved_at: null,
    authkey_saved_by: null, authkey_used_at: null, authkey_result: null, authkey_failed: false,
    auto_relogin: true, reclaim_name: true, relogin_paused: false, relogin_paused_at: null, relogin_paused_reason: null,
    relogin_last_at: null, relogin_last_result: null, relogin_failures: 0, login_started_at: null, login_started_method: null,
    approve_attempts: 0, approve_last_at: null,
    own_node_id: null, own_name: null, own_tags: [], own_key_expiry: null, own_key_expiry_disabled: null, own_seen_at: null,
    prev_node_id: null, prev_name: null, reclaim_attempts: 0, reclaim_next_at: null, reclaim_since: null, reclaim_result: null,
    node_tag: null, funnel_mode: "auto", funnel_changed_at: null, funnel_changed_by: null, funnel_auto_code: null, funnel_auto_name: null,
    funnel_auto_until: null, updated_at: new Date(0),
    ...over,
  };
}

/** Milliseconds of a stored or reported time; null for none, a zero time ("0001-...") or one that does not parse. */
export function ms(t: Date | string | null | undefined): number | null {
  if (t == null || t === "") return null;
  if (typeof t === "string" && t.startsWith("0001-")) return null;
  const v = t instanceof Date ? t.getTime() : Date.parse(t);
  return Number.isNaN(v) ? null : v;
}
const isoOf = (t: Date | string | number | null | undefined): string | null => {
  const v = typeof t === "number" ? t : ms(t);
  return v == null ? null : new Date(v).toISOString();
};
/** A reported time, or null for none and Go's zero time. */
const realTime = (s: string | null | undefined): string | null => (s && !s.startsWith("0001-") ? s : null);

/* ---------------------------------------------------------------- small helpers */

/** Backoff after [failures] failed attempts: 1, 5, 15, then 60 min (0 before the first failure). */
export function backoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return ([1, 5, 15][failures - 1] ?? 60) * MIN;
}

/**
 * Whether a credential's scopes allow [need]. Accepts the current scopes and the legacy ones:
 * read = list and read devices; act = approve, rename, key expiry, tags, delete; mint = create auth keys;
 * readKeys = read an auth key's settings.
 */
export function hasScope(scopes: readonly string[], need: "read" | "act" | "mint" | "readKeys" | "policyRead" | "policyWrite"): boolean {
  const ok: Record<typeof need, string[]> = {
    read: ["devices:core:read", "devices:core", "devices", "devices:read", "all", "all:read"],
    act: ["devices:core", "devices", "all"],
    mint: ["auth_keys", "devices", "all"],
    readKeys: ["auth_keys:read", "auth_keys", "devices", "devices:read", "all", "all:read"],
    // the tailnet policy file (the access policy's SegAP block)
    policyRead: ["policy_file:read", "policy_file", "acl:read", "acl", "all", "all:read"],
    policyWrite: ["policy_file", "acl", "all"],
  };
  return scopes.some((s) => ok[need].includes(s.trim()));
}

/** Whether [have] carries every tag in [need]. */
export function hasTags(have: readonly string[], need: readonly string[]): boolean {
  return need.every((t) => have.includes(t));
}

/** An IP as compared here: without the IPv4-mapped prefix, lowercase. */
export function normalizeIp(ip: string): string {
  const v = ip.trim().toLowerCase();
  return v.startsWith("::ffff:") && v.includes(".") ? v.slice(7) : v;
}

/** The addresses on this container's interfaces that [keep] accepts (service.ts passes isTailnetAddress). */
export function interfaceAddresses(ifaces: NodeJS.Dict<NetworkInterfaceInfo[]>, keep: (ip: string) => boolean): string[] {
  const out: string[] = [];
  for (const list of Object.values(ifaces)) for (const a of list ?? []) if (keep(a.address)) out.push(normalizeIp(a.address));
  return [...new Set(out)];
}

/** What the stored API credential can do now. A token with no known scopes has its user's rights ("all"). */
export interface ApiAbility {
  configured: boolean; kind: "oauth" | "token" | null; expired: boolean;
  canRead: boolean; canAct: boolean; canMint: boolean; canReadKeys: boolean; tags: string[];
  /** Reads / writes the tailnet policy file (scope policy_file, or an access token). */
  canReadPolicy: boolean; canWritePolicy: boolean;
}
export function apiAbility(row: Pick<TsRow, "api_kind" | "api_scopes" | "api_tags" | "api_expires_at" | "api_unusable">, now: number): ApiAbility {
  const kind = row.api_kind;
  if (!kind) {
    return { configured: false, kind: null, expired: false, canRead: false, canAct: false, canMint: false, canReadKeys: false, tags: [], canReadPolicy: false, canWritePolicy: false };
  }
  const exp = ms(row.api_expires_at);
  const expired = kind === "token" && exp != null && exp <= now;
  const scopes = kind === "token" && row.api_scopes.length === 0 ? ["all"] : row.api_scopes;
  const tags = kind === "oauth" ? row.api_tags : [];
  const live = !expired && !row.api_unusable;
  return {
    configured: true, kind, expired, tags,
    canRead: live && hasScope(scopes, "read"),
    canAct: live && hasScope(scopes, "act"),
    // minting for re-login needs tags: only an OAuth client has them
    canMint: live && kind === "oauth" && tags.length > 0 && hasScope(scopes, "mint"),
    canReadKeys: live && hasScope(scopes, "readKeys"),
    canReadPolicy: live && hasScope(scopes, "policyRead"),
    canWritePolicy: live && hasScope(scopes, "policyWrite"),
  };
}

/**
 * Login keys for SegAP network nodes (a router's per-network Tailscale, one-off keys): whether the stored API access
 * can create them, and their tag: the setting, else tag:segap-node when the OAuth client carries it, else none (never
 * silently the client's other tags, such as this server's own tag:segap-mgmt: router nodes would then share the
 * server's identity in the access policy). Without a tag no key is created. An OAuth client creates keys only with tags
 * it carries or owns (tagOwners), so a chosen tag it does not carry is allowed with a warning; so is one of this
 * server's own tags, with a warning that the nodes then share its identity.
 */
export function nodeKeyAbility(row: Pick<TsRow, "api_kind" | "api_scopes" | "api_tags" | "api_expires_at" | "api_unusable" | "node_tag" | "own_tags">,
  now: number): TsNodeKeys {
  const a = apiAbility(row, now);
  const fallback = a.tags.includes(TS_NODE_TAG) ? TS_NODE_TAG : null;
  const tag = row.node_tag ?? fallback;
  const source = row.node_tag ? "setting" : fallback ? "default" : null;
  const no = (reason: string): TsNodeKeys => ({ tag, source, canMint: false, reason });
  if (!a.configured) return no("Needs Tailscale API access: an OAuth client with Keys → Auth Keys (write) and a tag (Admin → Tailscale → Tailscale API access)");
  if (row.api_unusable) return no("The stored Tailscale API credential cannot be decrypted (MGMT_SECRET_KEY changed?): store it again");
  if (a.expired) return no("The stored Tailscale access token expired: store an OAuth client with Keys → Auth Keys (write)");
  if (a.kind !== "oauth") return no("Creating tagged login keys needs an OAuth client with Keys → Auth Keys (write) and a tag; the stored credential is an access token");
  if (a.tags.length === 0) return no("The OAuth client has no tags: keys it creates must carry one of them");
  if (!a.canMint) return no("The OAuth client lacks the scope Keys → Auth Keys (write): add it to the client in the admin console and store it again");
  if (!tag) {
    return no(`No tag for SegAP network nodes: add ${TS_NODE_TAG} to the OAuth client's tags (and to tagOwners in the access policy), or choose a tag in Admin → Tailscale → SegAP network nodes. The server does not give router nodes its own tag (${a.tags.join(", ")}) by itself`);
  }
  const warnings: string[] = [];
  if ((row.own_tags ?? []).includes(tag) || tag === TS_DEFAULT_TAG) {
    warnings.push(`Router nodes then carry this server's own tag (${tag}): they share its identity in the access policy, so whatever may reach the server may reach them and they may reach what the server may`);
  }
  if (row.node_tag && !a.tags.includes(row.node_tag)) {
    warnings.push(`${row.node_tag} is not one of the OAuth client's tags (${a.tags.join(", ")}): Tailscale accepts it only when one of them owns it (tagOwners in the access policy)`);
  }
  return { tag, source, canMint: true, reason: warnings.length ? warnings.join(". ") : null };
}

/**
 * The settings in tailscaled's prefs that differ from what containerboot's `tailscale up --reset
 * --accept-dns=false --hostname=<hostname>` sets, i.e. what someone changed by hand (tscheck prints them; the
 * next login resets them). A missing field counts as unchanged. [hostname] null: not compared.
 */
export function prefsDrift(prefs: Record<string, unknown>, hostname: string | null): string[] {
  const off = (k: string) => prefs[k] !== undefined && prefs[k] !== null && prefs[k] !== false;
  const nonEmpty = (k: string) => typeof prefs[k] === "string" && prefs[k] !== "";
  const listed = (k: string) => Array.isArray(prefs[k]) && (prefs[k] as unknown[]).length > 0;
  const out: string[] = [];
  if (off("ShieldsUp")) out.push("ShieldsUp");
  if (nonEmpty("ExitNodeID")) out.push("ExitNodeID");
  if (nonEmpty("ExitNodeIP")) out.push("ExitNodeIP");
  if (listed("AdvertiseRoutes")) out.push("AdvertiseRoutes");
  if (off("RouteAll")) out.push("RouteAll");
  if (off("RunSSH")) out.push("RunSSH");
  if (off("RunWebClient")) out.push("RunWebClient");
  if (listed("AdvertiseTags")) out.push("AdvertiseTags");
  if (off("CorpDNS")) out.push("CorpDNS");
  if (nonEmpty("OperatorUser")) out.push("OperatorUser");
  if (hostname && typeof prefs.Hostname === "string" && prefs.Hostname !== hostname) out.push("Hostname");
  return out;
}

/* ---------------------------------------------------------------- SegAP phones */

/**
 * The tailnet hostname SegAP gives a network's own Tailscale instance: a port of Group.tailscaleHostname in the
 * Android app (model/Models.kt). Keep the two in step.
 */
export function segapTailscaleHostname(name: string, id: string): string {
  // trim after truncating: a DNS label cannot end with '-'
  const slug = name.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, 50).replace(/^-+|-+$/g, "");
  return "segap-" + (slug || id);
}

/** The networks in a phone's stored config (`config->'groups'`) that run their own Tailscale instance. */
export function segapNetworks(groups: unknown): { name: string; hostname: string }[] {
  if (!Array.isArray(groups)) return [];
  const out: { name: string; hostname: string }[] = [];
  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    const o = g as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    const name = typeof o.name === "string" ? o.name : "";
    const exit = typeof o.exitNodeIp === "string" && o.exitNodeIp.trim() !== "";
    if (!exit && o.shareSubnet !== true) continue;
    const hostname = segapTailscaleHostname(name, id);
    if (hostname === "segap-") continue;
    out.push({ name: name || id, hostname });
  }
  return out;
}

/** An enrolled phone as matchPhones needs it (devices + its latest config's groups). */
export interface PhoneRow {
  id: string; name: string; online: boolean; deleted_at: Date | string | null;
  tailnet_ip: string | null; tailnet_ip_at: Date | string | null; tailnet_node_id: string | null;
  /** The latest stored config's `groups` (any JSON). */
  groups: unknown;
}
export interface PhoneMatch { phone: TsDevicePhone | null; phoneCandidates: TsDevice["phoneCandidates"] }

/**
 * Links tailnet machines to enrolled phones: by the node ID the phone's agent connection resolved, then by its
 * tailnet IP, then by the hostname of one of its SegAP networks' Tailscale instances. Ties: a phone that is not
 * removed beats a removed one, then the latest tailnet_ip_at. A network hostname that two or more phones produce
 * gives no link, only the candidates. unmatchedPhones: phones (not removed) linked to no machine.
 */
export function matchPhones<T extends { nodeId: string; ips: string[]; hostname: string }>(devices: T[], phones: PhoneRow[]):
  { devices: (T & PhoneMatch)[]; unmatchedPhones: TsDevicesResponse["unmatchedPhones"] } {
  const at = (p: PhoneRow) => ms(p.tailnet_ip_at) ?? -Infinity;
  const best = (list: PhoneRow[]) => [...list].sort((a, b) =>
    Number(a.deleted_at != null) - Number(b.deleted_at != null) || at(b) - at(a))[0] ?? null;
  const view = (p: PhoneRow, match: TsDevicePhone["match"], network: string | null): TsDevicePhone =>
    ({ deviceId: p.id, name: p.name, online: p.online, deleted: p.deleted_at != null, match, network });
  const networks = phones.map((p) => ({ p, nets: segapNetworks(p.groups) }));
  const linked = new Set<string>();

  const out = devices.map((d) => {
    const ips = new Set(d.ips.map(normalizeIp));
    const byNode = best(phones.filter((p) => p.tailnet_node_id != null && p.tailnet_node_id === d.nodeId));
    if (byNode) {
      linked.add(byNode.id);
      return { ...d, phone: view(byNode, "node", null), phoneCandidates: [] };
    }
    const byIp = phones.filter((p) => p.tailnet_ip != null && ips.has(normalizeIp(p.tailnet_ip))).sort((a, b) => at(b) - at(a))[0];
    if (byIp) {
      linked.add(byIp.id);
      return { ...d, phone: view(byIp, "ip", null), phoneCandidates: [] };
    }
    const host = d.hostname.toLowerCase();
    let claims = networks.flatMap(({ p, nets }) => nets.filter((n) => n.hostname === host).slice(0, 1).map((n) => ({ p, network: n.name })));
    // a removed phone and the same phone enrolled again carry the same networks: the current one wins
    if (claims.length > 1 && claims.some((c) => c.p.deleted_at == null)) claims = claims.filter((c) => c.p.deleted_at == null);
    if (claims.length === 1) {
      linked.add(claims[0]!.p.id);
      return { ...d, phone: view(claims[0]!.p, "network", claims[0]!.network), phoneCandidates: [] };
    }
    return { ...d, phone: null, phoneCandidates: claims.map((c) => ({ deviceId: c.p.id, name: c.p.name, network: c.network })) };
  });
  const unmatchedPhones = phones.filter((p) => p.deleted_at == null && !linked.has(p.id))
    .map((p) => ({ deviceId: p.id, name: p.name, online: p.online, tailnetIp: p.tailnet_ip }));
  return { devices: out, unmatchedPhones };
}

/* ---------------------------------------------------------------- machines */

/** The route this server's traffic to a peer takes, from LocalAPI: direct, a peer relay, a DERP relay, or idle. */
export function pathOf(peer: Pick<PeerStatus, "CurAddr" | "PeerRelay" | "Active" | "Relay">): TsDevice["path"] {
  if (peer.CurAddr) return { kind: "direct", via: null };
  // "ip:port:vni:N" -> "ip:port"
  if (peer.PeerRelay) return { kind: "peer-relay", via: peer.PeerRelay.replace(/:vni:\d+$/, "") };
  if (peer.Active && peer.Relay) return { kind: "derp", via: peer.Relay };
  return null;
}

/** The fields the service fills in after mapping a machine. */
const unlinked = (): Pick<TsDevice, "isSelf" | "isYou" | "path" | "phone" | "phoneCandidates"> =>
  ({ isSelf: false, isYou: false, path: null, phone: null, phoneCandidates: [] });

/** A machine from the Tailscale API as the UI shows it (isSelf, isYou, path and phone are filled in later). */
export function deviceFromApi(d: ApiDevice, now: number): TsDevice {
  const disabled = d.keyExpiryDisabled === true;
  const original = realTime(d.expires);
  const keyExpiry = disabled ? null : original;
  const tags = d.tags ?? [];
  const online = d.connectedToControl === true;
  return {
    nodeId: d.nodeId, name: machineLabel(d.name) || d.hostname, fqdn: d.name || null, hostname: d.hostname, os: d.os || null,
    ips: d.addresses ?? [], online, lastSeen: online ? null : realTime(d.lastSeen), createdAt: realTime(d.created),
    authorized: d.authorized ?? null,
    keyExpiry, keyExpiryOriginal: original, keyExpiryDisabled: disabled,
    expired: keyExpiry !== null && (ms(keyExpiry) ?? Infinity) < now,
    tags, owner: tags.length ? null : d.user || null, external: d.isExternal === true, ephemeral: d.isEphemeral === true,
    clientVersion: d.clientVersion || null, updateAvailable: d.updateAvailable ?? null,
    ...unlinked(),
  };
}

/**
 * A machine from LocalAPI status (a peer, or Self) as the UI shows it. Only authorized machines are in the
 * netmap, so authorized is true. KeyExpiry absent means key expiry is off.
 */
export function deviceFromPeer(p: PeerStatus, users: IpnStatus["User"], now: number, isSelfEntry = false): TsDevice {
  const keyExpiry = realTime(p.KeyExpiry);
  const tags = p.Tags ?? [];
  const fqdn = p.DNSName ? p.DNSName.replace(/\.$/, "") : null;
  const user = p.UserID != null ? users?.[String(p.UserID)]?.LoginName ?? null : null;
  return {
    nodeId: p.ID, name: machineLabel(p.DNSName) || p.HostName, fqdn, hostname: p.HostName, os: p.OS || null,
    ips: p.TailscaleIPs ?? [], online: p.Online, lastSeen: p.Online ? null : realTime(p.LastSeen), createdAt: realTime(p.Created),
    authorized: true,
    keyExpiry, keyExpiryOriginal: keyExpiry, keyExpiryDisabled: keyExpiry === null,
    expired: p.Expired ?? (keyExpiry !== null && (ms(keyExpiry) ?? Infinity) < now),
    tags, owner: tags.length ? null : user, external: p.ShareeNode === true, ephemeral: false,
    clientVersion: null, updateAvailable: null,
    ...unlinked(), path: isSelfEntry ? null : pathOf(p),
  };
}

/** What identifies this server's own machine: node IDs and the tailnet addresses on its interfaces. */
export interface SelfIds { ids: string[]; ips: string[] }

/** Self.ID counts only from a status at most 60 s old; own_node_id is the stored one. */
export function selfIds(o: { snapshotSelfId: string | null | undefined; snapshotAt: number | null; ownNodeId: string | null;
  ifaceIps: string[]; now: number }): SelfIds {
  const ids = new Set<string>();
  if (o.snapshotSelfId && o.snapshotAt != null && o.now - o.snapshotAt <= MIN) ids.add(o.snapshotSelfId);
  if (o.ownNodeId) ids.add(o.ownNodeId);
  return { ids: [...ids], ips: [...new Set(o.ifaceIps.map(normalizeIp))] };
}

/**
 * Whether a machine is this server: true or false, or null when nothing identifies this server right now
 * (it cannot be ruled out: removing is refused, renaming and turning key expiry on need the self confirmation).
 */
export function isSelfDevice(d: { nodeId: string; ips: string[] }, self: SelfIds): boolean | null {
  if (self.ids.length === 0 && self.ips.length === 0) return null;
  if (self.ids.includes(d.nodeId)) return true;
  const ips = new Set(self.ips);
  return d.ips.some((ip) => ips.has(normalizeIp(ip)));
}

/* ---------------------------------------------------------------- this server's machine */

/** The parts of the status snapshot ownNodeStep reads (TsStatus.self while Running). */
export type OwnSelf = Pick<TsSelf, "nodeId" | "machineName" | "tags" | "keyExpiry" | "keyExpiryDisabled">;

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && hasTags(a, b) && hasTags(b, a);

/**
 * The row fields to write after a Running status (an empty object: nothing to write). Decides from the stored row:
 * - first sight: remember the machine and its name;
 * - the same machine: follow its name (a rename in the admin console), tags and key expiry, except that the name
 *   stays frozen while a reclaim is pending; writes only on a change or every 10 min;
 * - a new machine: with [canReclaim], remember the previous one (and its name) to remove it and take the name
 *   back, keeping own_name; a pending reclaim keeps its older machine. Otherwise accept the new machine and name.
 */
export function ownNodeStep(row: TsRow, self: OwnSelf, canReclaim: boolean, now: number): Partial<TsRow> {
  if (!self.nodeId) return {};
  const name = self.machineName || null;
  const facts = {
    own_tags: [...self.tags],
    own_key_expiry: self.keyExpiry && ms(self.keyExpiry) != null ? new Date(ms(self.keyExpiry)!) : null,
    own_key_expiry_disabled: self.keyExpiryDisabled,
    own_seen_at: new Date(now),
  };
  if (!row.own_node_id) return { own_node_id: self.nodeId, own_name: name, ...facts };
  if (row.own_node_id === self.nodeId) {
    const keepName = row.prev_node_id != null;
    const changed = (!keepName && row.own_name !== name) || !sameSet(row.own_tags, facts.own_tags)
      || ms(row.own_key_expiry) !== ms(facts.own_key_expiry) || row.own_key_expiry_disabled !== facts.own_key_expiry_disabled;
    if (changed) return keepName ? facts : { own_name: name, ...facts };
    const seen = ms(row.own_seen_at);
    return seen == null || now - seen >= 10 * MIN ? { own_seen_at: facts.own_seen_at } : {};
  }
  if (canReclaim && (row.own_name ?? row.prev_name)) {
    return {
      prev_node_id: row.prev_node_id ?? row.own_node_id,
      prev_name: row.prev_name ?? row.own_name,
      own_node_id: self.nodeId,
      own_name: row.own_name ?? row.prev_name,
      reclaim_attempts: 0, reclaim_since: new Date(now), reclaim_next_at: new Date(now), reclaim_result: null,
      ...facts,
    };
  }
  return {
    own_node_id: self.nodeId, own_name: name,
    prev_node_id: null, prev_name: null, reclaim_attempts: 0, reclaim_since: null, reclaim_next_at: null,
    ...facts,
  };
}

/** A reclaim finished: the previous machine is gone and the name is back. */
export function reclaimDone(): Partial<TsRow> {
  return { prev_node_id: null, prev_name: null, reclaim_attempts: 0, reclaim_next_at: null, reclaim_since: null, reclaim_result: "ok" };
}
/** Giving up a reclaim: keep the name the server has now ([currentName], the label of Self.DNSName). */
export function reclaimGiveUp(currentName: string, reason: string): Partial<TsRow> {
  return {
    prev_node_id: null, prev_name: null, reclaim_attempts: 0, reclaim_next_at: null, reclaim_since: null,
    own_name: currentName, reclaim_result: `gave up: ${reason}`,
  };
}
/** The previous machine is still online: leave it, look again in 15 min, give up after 24 h. */
export function reclaimStillOnline(row: Pick<TsRow, "reclaim_since">, now: number, currentName: string): Partial<TsRow> {
  const since = ms(row.reclaim_since) ?? now;
  if (now - since >= 24 * HOUR) return reclaimGiveUp(currentName, "the previous machine stayed online for 24 hours");
  return { reclaim_next_at: new Date(now + 15 * MIN), reclaim_result: "the previous machine is still online" };
}
/** A Tailscale API call of the reclaim failed: back off, give up after 10 attempts. */
export function reclaimFailed(row: Pick<TsRow, "reclaim_attempts">, now: number, message: string, currentName: string): Partial<TsRow> {
  const attempts = row.reclaim_attempts + 1;
  if (attempts >= 10) return reclaimGiveUp(currentName, `the Tailscale API failed 10 times (${message})`);
  return { reclaim_attempts: attempts, reclaim_next_at: new Date(now + backoffMs(attempts)), reclaim_result: message };
}

/* ---------------------------------------------------------------- logged out: why, and logging back in */

/** Why automatic re-login is paused (shown and audited as is). A UI logout uses logoutPauseReason. */
export const PAUSE_REMOVED = "this server's machine was removed in the Tailscale admin console";
export const PAUSE_EXPIRED_EARLY = "its key was expired early in the Tailscale admin console";
export const PAUSE_DEAUTHORIZED = "de-authorized in the Tailscale admin console";
export const logoutPauseReason = (username: string) => `logged out by ${username}`;
export const UNKNOWN_LOGOUT = "logged out, but its key has not expired: log it in by hand";

/** What the Tailscale API says about this server's stored machine (own_node_id), read once per logout. */
export type NodeLookup =
  | { kind: "found"; expires: string | null; keyExpiryDisabled: boolean }
  | { kind: "gone" }
  | { kind: "error" }
  | { kind: "none" };   // no API read (no credential, or nothing to look up)

/** The lookup from getDevice(own_node_id)'s answer (null: 404). */
export function lookupFromDevice(d: Pick<ApiDevice, "expires" | "keyExpiryDisabled"> | null): NodeLookup {
  return d ? { kind: "found", expires: realTime(d.expires), keyExpiryDisabled: d.keyExpiryDisabled === true } : { kind: "gone" };
}

export interface NeedsLoginClass {
  cause: TsLogoutCause;
  /** Whether an automatic re-login may run for this cause. */
  relogin: boolean;
  /** Pause automatic re-login with this reason (an admin's decision in the console). */
  pauseReason: string | null;
}

/** Why a NeedsLogin server is logged out, and whether that allows an automatic re-login. */
export function classifyNeedsLogin(i: { haveNodeKey: boolean; row: Pick<TsRow, "own_node_id" | "own_key_expiry" | "own_key_expiry_disabled">;
  lookup: NodeLookup; now: number }): NeedsLoginClass {
  const yes = (cause: TsLogoutCause): NeedsLoginClass => ({ cause, relogin: true, pauseReason: null });
  const no = (cause: TsLogoutCause, pauseReason: string | null = null): NeedsLoginClass => ({ cause, relogin: false, pauseReason });
  if (!i.haveNodeKey) return yes(i.row.own_node_id ? "new-volume" : "first-login");
  const stored = ms(i.row.own_key_expiry);
  switch (i.lookup.kind) {
    case "gone":
      return no("removed", PAUSE_REMOVED);
    case "found": {
      const exp = ms(i.lookup.expires);
      if (i.lookup.keyExpiryDisabled || exp == null || exp >= i.now) return no("unknown");
      if (stored != null && exp < stored - HOUR) return no("expired-early", PAUSE_EXPIRED_EARLY);
      return yes("key-expired");
    }
    case "error":
      return no("checking");
    case "none":
      return i.row.own_key_expiry_disabled !== true && stored != null && stored <= i.now ? yes("key-expired") : no("unknown");
  }
}

/** The row fields decideRelogin and mayAutoApprove read. */
export type ReloginRow = Pick<TsRow, "auto_relogin" | "relogin_paused" | "relogin_paused_reason" | "relogin_failures" | "relogin_last_at"
  | "own_tags" | "own_node_id" | "authkey_id" | "authkey_failed" | "authkey_result" | "authkey_expires_at" | "authkey_caps"
  | "api_kind" | "api_scopes" | "api_tags" | "api_expires_at" | "api_unusable">;

const tagRule = (tags: readonly string[]) =>
  `this server is not tagged ${tags.join(", ")} yet: tag it first (This server → Tag this server), or log it in by hand`;

/**
 * The method an automatic re-login would use, from the credentials alone: the OAuth client (needs minting, tags,
 * and the server already carrying them or never logged in; backs off 1, 5, 15, 60 min after failures and stops
 * after 5), else the stored auth key (not failed, not expired, its tags already on the server). An OAuth client
 * that is blocked or backing off falls through to the stored key. nextAt: the OAuth client is backing off.
 */
export function reloginMethod(row: ReloginRow, now: number): { method: "oauth" | "authkey" | null; blocked: string | null; nextAt: number | null } {
  const api = apiAbility(row, now);
  const fresh = !row.own_node_id;
  let blocked: string | null = null;
  let oauthAt: number | null = null;
  if (api.canMint) {
    if (!fresh && !hasTags(row.own_tags, api.tags)) blocked = tagRule(api.tags);
    else if (row.relogin_failures >= 5) blocked = "stopped after 5 failed attempts";
    else {
      const last = ms(row.relogin_last_at);
      const due = row.relogin_failures > 0 && last != null ? last + backoffMs(row.relogin_failures) : null;
      if (due == null || now >= due) return { method: "oauth", blocked: null, nextAt: null };
      oauthAt = due;
    }
  } else if (api.kind === "oauth") {
    blocked = "the OAuth client cannot create auth keys (it needs Keys: Auth Keys, write)";
  }
  if (row.authkey_id) {
    const keyTags = row.authkey_caps?.tags;
    const exp = ms(row.authkey_expires_at);
    let problem: string | null = null;
    if (row.authkey_failed) problem = "the stored auth key failed" + (row.authkey_result ? `: ${row.authkey_result}` : "");
    else if (exp != null && exp <= now) problem = "the stored auth key has expired";
    else if (keyTags && !fresh && !hasTags(row.own_tags, keyTags)) problem = tagRule(keyTags);
    if (!problem) return { method: "authkey", blocked, nextAt: null };
    blocked ??= problem;
  }
  if (oauthAt != null) return { method: "oauth", blocked: null, nextAt: oauthAt };
  return { method: null, blocked: blocked ?? "No OAuth client or auth key stored", nextAt: null };
}

export interface ReloginInput {
  /** The snapshot's state. */
  state: string;
  /** The status has an AuthURL (containerboot's own `tailscale up` is waiting), or nothing else logs in here (the package). */
  authUrl: boolean;
  /** When this NeedsLogin episode was first seen. */
  needsLoginSince: number | null;
  now: number;
  row: ReloginRow;
  /** classifyNeedsLogin's answer (NeedsLogin only). */
  cause: NeedsLoginClass | null;
  /** Someone has the login link open until then. */
  holdUntil: number | null;
}
export interface ReloginDecision {
  /** Run this now; "none": nothing to run now. */
  method: "oauth" | "authkey" | "none";
  /** The method an automatic re-login uses now or at nextAt (TsRelogin.method); null when none will. */
  planned: "oauth" | "authkey" | null;
  /** Why no automatic attempt runs now, or (with a method) why the OAuth client was passed over. */
  blocked: string | null;
  /** When the next attempt is due, if known. */
  nextAt: number | null;
}

/**
 * Whether the monitor logs the server back in now, and how. Never while not NeedsLogin, while off or paused, for a
 * cause that does not allow it, before containerboot's own login is waiting (an AuthURL and 15 s), while someone
 * has the login link open, or before the OAuth backoff ends.
 */
export function decideRelogin(i: ReloginInput): ReloginDecision {
  const { row, now } = i;
  const choice = reloginMethod(row, now);
  const planned = row.auto_relogin && !row.relogin_paused ? choice.method : null;
  const none = (blocked: string | null, nextAt: number | null = null, p = planned): ReloginDecision =>
    ({ method: "none", planned: p, blocked, nextAt });
  if (i.state !== "NeedsLogin") return none(null);
  if (!row.auto_relogin) return none("Automatic re-login is off");
  if (row.relogin_paused) return none(`Paused: ${row.relogin_paused_reason ?? "no reason recorded"}`);
  if (i.cause && !i.cause.relogin) {
    if (i.cause.cause === "checking") return none("checking with the Tailscale API first");
    return none(i.cause.pauseReason ?? UNKNOWN_LOGOUT, null, null);
  }
  if (!choice.method) return none(choice.blocked, null, null);
  const since = i.needsLoginSince;
  if (!i.authUrl || since == null || now - since < 15_000) {
    return none("waiting for Tailscale's own login to start", i.authUrl && since != null ? since + 15_000 : null);
  }
  if (i.holdUntil != null && now < i.holdUntil) return none("Waiting: someone has the login link open", i.holdUntil);
  if (choice.nextAt != null && now < choice.nextAt) return none(null, choice.nextAt);
  return { method: choice.method, planned: choice.method, blocked: choice.blocked, nextAt: null };
}

/** Methods of a key login this server started ("key": a one-off key an admin pasted). */
const KEY_LOGINS = ["oauth", "authkey", "key"];

/**
 * Whether the server may approve its own machine now: automatic re-login on and not paused, API access that can
 * act, within 60 min of a key login it started, fewer than 3 attempts, the last more than 5 min ago.
 */
export function mayAutoApprove(row: Pick<TsRow, "auto_relogin" | "relogin_paused" | "login_started_at" | "login_started_method"
  | "approve_attempts" | "approve_last_at">, apiCanAct: boolean, now: number): boolean {
  const started = ms(row.login_started_at);
  const last = ms(row.approve_last_at);
  return row.auto_relogin && !row.relogin_paused && apiCanAct
    && started != null && now - started <= 60 * MIN && KEY_LOGINS.includes(row.login_started_method ?? "")
    && row.approve_attempts < 3 && (last == null || now - last > 5 * MIN);
}

/**
 * NeedsMachineAuth after being Running means an admin de-authorized the machine. With no memory (the server just
 * started): when the machine was seen Running in the last 5 min and the server started no key login in the last
 * 60 min.
 */
export function looksDeauthorized(lastReachableState: string | null, row: Pick<TsRow, "own_seen_at" | "login_started_at">, now: number): boolean {
  if (lastReachableState === "Running") return true;
  if (lastReachableState != null) return false;
  const seen = ms(row.own_seen_at);
  const started = ms(row.login_started_at);
  return seen != null && now - seen < 5 * MIN && (started == null || now - started > 60 * MIN);
}

/**
 * Whether a pause ends: the state is Running again after a non-Running state seen in a later round than the pause
 * ([nonRunningSeenAt]: that round's start). A round that saw Running before a logout's pause cannot clear it.
 */
export function shouldUnpause(row: Pick<TsRow, "relogin_paused" | "relogin_paused_at">, state: string, nonRunningSeenAt: number | null): boolean {
  const at = ms(row.relogin_paused_at);
  return row.relogin_paused && state === "Running" && nonRunningSeenAt != null && (at == null || nonRunningSeenAt > at);
}

/* ---------------------------------------------------------------- the status snapshot */

export interface StatusInput {
  /** LocalAPI status through the helper; null when not configured or unavailable. */
  raw: IpnStatus | null;
  /** No helper configured (MGMT_TS_HELPER empty). */
  configured: boolean;
  /** The helper or tailscaled did not answer. */
  unavailable: { reason: "helper" | "tailscaled"; detail: string } | null;
  publicUrl: string;
  row: TsRow;
  now: number;
  /** When [raw] was read (default: now). */
  checkedAt?: number;
  restartLoop: boolean;
  needsLoginSince: number | null;
  holdUntil: number | null;
  /** This NeedsLogin episode's API lookup ({kind: "none"} when none was made). */
  lookup: NodeLookup;
  /** The Tailscale API's record of this server, when read: its key-expiry setting overrides LocalAPI's. */
  apiSelf?: Pick<ApiDevice, "keyExpiryDisabled"> | null;
  /** No containerboot logs in by itself (service.ts TailscaleDeps). */
  plainTailscaled?: boolean;
}

const isTsState = (s: string): s is TsState => (TS_STATES as readonly string[]).includes(s);

/** The status the UI shows (GET /tailscale/status), from what the monitor read and the stored row. */
export function mapStatus(i: StatusInput): TsStatus {
  const { raw, row, now } = i;
  const state: TsState = !i.configured ? "not_configured" : i.unavailable || !raw ? "unavailable"
    : isTsState(raw.BackendState) ? raw.BackendState : "NoState";
  const live = state !== "not_configured" && state !== "unavailable" ? raw : null;
  const certDomain = live?.CertDomains?.[0] || null;
  const api = apiAbility(row, now);

  let self: TsSelf | null = null;
  const s = live?.Self;
  if (s) {
    const keyExpiry = realTime(s.KeyExpiry);
    const keyExpiryDisabled = i.apiSelf ? i.apiSelf.keyExpiryDisabled === true : state === "Running" ? keyExpiry === null : null;
    self = {
      nodeId: s.ID || null, machineName: machineLabel(s.DNSName) || null, dnsName: s.DNSName ? s.DNSName.replace(/\.$/, "") : null,
      hostName: s.HostName, httpsUrl: certDomain ? `https://${certDomain}` : null,
      ips: s.TailscaleIPs ?? live?.TailscaleIPs ?? [], keyExpiry, keyExpiryDisabled, online: s.Online, tags: s.Tags ?? [],
      createdAt: realTime(s.Created),
    };
  }

  let publicUrlMatches: boolean | null = null;
  if (certDomain) {
    try {
      publicUrlMatches = new URL(i.publicUrl).host === certDomain.toLowerCase();
    } catch {
      publicUrlMatches = false;
    }
  }

  const cause = state === "NeedsLogin"
    ? classifyNeedsLogin({ haveNodeKey: live?.HaveNodeKey === true, row, lookup: i.lookup, now })
    : null;
  const d = decideRelogin({ state, authUrl: !!live?.AuthURL || i.plainTailscaled === true, needsLoginSince: i.needsLoginSince, now, row, cause, holdUntil: i.holdUntil });
  const relogin: TsRelogin = {
    enabled: row.auto_relogin,
    paused: row.relogin_paused ? { reason: row.relogin_paused_reason ?? "", at: isoOf(row.relogin_paused_at) ?? isoOf(now)! } : null,
    method: d.planned,
    cause: cause?.cause ?? null,
    lastAttemptAt: isoOf(row.relogin_last_at), lastResult: row.relogin_last_result, nextAttemptAt: isoOf(d.nextAt),
    blocked: d.blocked,
    holdUntil: state === "NeedsLogin" && i.holdUntil != null && i.holdUntil > now ? isoOf(i.holdUntil) : null,
  };

  return {
    state, checkedAt: isoOf(i.checkedAt ?? now)!, version: live?.Version || null,
    unavailable: state === "unavailable" ? i.unavailable ?? { reason: "helper", detail: "no status" } : null,
    loginUrl: live?.AuthURL || null, self, tailnet: live?.CurrentTailnet?.Name || null,
    health: (live?.Health ?? []).map(redactSecrets),
    restartLoop: i.restartLoop, publicUrl: i.publicUrl, publicUrlMatches,
    api: { configured: api.configured, canRead: api.canRead, canAct: api.canAct, canMint: api.canMint, tags: api.tags },
    selfTagged: state === "Running" && api.kind === "oauth" && self ? hasTags(self.tags, api.tags) : null,
    deauthorized: state === "NeedsMachineAuth" && row.relogin_paused && row.relogin_paused_reason === PAUSE_DEAUTHORIZED,
    reclaim: row.prev_node_id ? { previousName: row.prev_name ?? "", result: row.reclaim_result } : null,
    relogin,
  };
}

/* ---------------------------------------------------------------- public enrollment (Tailscale Funnel) */

export interface FunnelInput {
  row: Pick<TsRow, "funnel_mode" | "funnel_changed_at">;
  /** Whether it should be published now: mode "on", or "auto" with an open router code. */
  want: boolean;
  /** Mode "auto": the open router code keeping it open (null: none); ignored in the other modes. */
  auto: TsFunnelAuto | null;
  /** The username of funnel_changed_by. */
  changedBy: string | null;
  /** tshelper is set up (MGMT_TS_HELPER). */
  configured: boolean;
  /** tailscaled's status (null: not answering, with [unavailable]). */
  raw: IpnStatus | null;
  unavailable: string | null;
  /** What tshelper says tailscaled has, or why it could not say. */
  view: FunnelView | null;
  viewError: string | null;
  /** The last failed attempt to put it as the setting says (null after one that worked). */
  actionError: string | null;
  checkedAt: number | null;
}

/** The Funnel as GET /tailscale/funnel shows it (without the request counts, which the route adds). */
export function funnelStatusOf(i: FunnelInput): Omit<TsFunnelStatus, "stats"> {
  const enabled = i.want;
  const base = {
    mode: i.row.funnel_mode, enabled, auto: i.row.funnel_mode === "auto" ? i.auto ?? { open: false, until: null, code: null } : null,
    publicUrl: null as string | null, checkedAt: i.checkedAt != null ? new Date(i.checkedAt).toISOString() : null,
    changedAt: isoOf(i.row.funnel_changed_at), changedBy: i.changedBy, port: PUBLIC_ENROLL_PORT, path: PUBLIC_ENROLL_PATH,
  };
  const out = (state: TsFunnelStatus["state"], error: string | null, publicUrl: string | null = null) => ({ ...base, state, error, publicUrl });
  if (!i.configured) return out("unavailable", enabled ? "Tailscale control is not set up on this server (no tshelper: see README, Tailscale settings)" : null);
  if (!i.raw) return out("unavailable", i.unavailable ?? "Tailscale is not answering");
  if (i.raw.BackendState !== "Running") {
    return enabled ? out("unavailable", `Not published while Tailscale is ${i.raw.BackendState}: it is published once this server is logged in`) : out("off", null);
  }
  if (!i.view) return out("unavailable", i.viewError ?? "could not read Tailscale's serve configuration");
  if (!enabled) {
    if (i.view.state === "off") return out("off", null);
    return out("error", i.actionError
      ? `Still published: ${i.actionError}`
      : `Tailscale has a Funnel or a port ${PUBLIC_ENROLL_PORT} entry the setting does not allow (${i.view.funneled.join(", ") || "port " + PUBLIC_ENROLL_PORT}): it is removed at the next check`);
  }
  const tag = i.raw.Self?.Tags?.[0] ?? TS_DEFAULT_TAG;
  const problem = funnelAccessProblem(funnelAccess(i.raw.Self), tag);
  if (problem) return out("error", problem);
  if (i.view.state === "on" && i.view.url) return out("on", null, i.view.url);
  return out("error", i.actionError ?? (i.view.state === "other"
    ? "Tailscale's serve configuration differs from the one SegAP sets: it is set again at the next check"
    : "Not published yet: it is set up at the next check (within 10 s)"));
}
