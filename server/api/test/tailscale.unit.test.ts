/*
 * Admin -> Tailscale without a database: the pure decisions (src/tailscale/logic.ts) as tables, and the
 * Tailscale API client (src/tailscale/tsapi.ts) against the fake API (fakes/tsapi.ts). All keys and secrets
 * here are synthetic and made at run time.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NetworkInterfaceInfo } from "node:os";
import { isTailnetAddress } from "../src/app.js";
import {
  apiAbility, backoffMs, classifyNeedsLogin, decideRelogin, deviceFromApi, deviceFromPeer, hasScope, hasTags, interfaceAddresses,
  isSelfDevice, lookupFromDevice, looksDeauthorized, mapStatus, matchPhones, mayAutoApprove, ms, newTsRow, normalizeIp, ownNodeStep,
  pathOf, PAUSE_DEAUTHORIZED, PAUSE_EXPIRED_EARLY, PAUSE_REMOVED, prefsDrift, reclaimDone, reclaimFailed, reclaimGiveUp,
  reclaimStillOnline, redactSecrets, reloginMethod, segapNetworks, segapTailscaleHostname, selfIds, shouldUnpause,
  UNKNOWN_LOGOUT, type NeedsLoginClass, type NodeLookup, type OwnSelf, type PhoneRow, type ReloginInput, type StatusInput, type TsRow,
} from "../src/tailscale/logic.js";
import { CONNECT_RETRY_MS, mintLoginKey, TailscaleApi, TsApiError, type ApiDevice, type TsCred } from "../src/tailscale/tsapi.js";
import type { IpnStatus, PeerStatus } from "../src/tailscale/types.js";
import http from "node:http";
import { listenFetchable } from "./fakes/ports.js";
import { fakeSecret, startFakeTsApi, type FakeTsApi } from "./fakes/tsapi.js";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (offsetMs: number) => new Date(NOW + offsetMs);
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const TAG = "tag:segap-mgmt";

/* ---------------------------------------------------------------- SegAP phones */

describe("segapTailscaleHostname (Group.tailscaleHostname in the app)", () => {
  it.each([
    ["Car Wi-Fi", "g1", "segap-car-wi-fi"],
    ["--Car__Wi--Fi--", "g1", "segap-car-wi-fi"],
    ["  Home  Net  ", "g1", "segap-home-net"],
    ["Café 5G", "g1", "segap-caf-5g"],
    ["Car 🚗", "g1", "segap-car"],
    ["!!!", "abc", "segap-abc"],
    ["", "x1", "segap-x1"],
    ["רכב", "kids", "segap-kids"],
    ["a".repeat(60), "g1", "segap-" + "a".repeat(50)],
    // character 50 is the dash between the words: trimmed after truncating
    ["a".repeat(49) + " bcd", "g1", "segap-" + "a".repeat(49)],
    ["-".repeat(10) + "b".repeat(55), "g1", "segap-" + "b".repeat(50)],
  ])("%j (id %s) -> %s", (name, id, want) => {
    expect(segapTailscaleHostname(name, id)).toBe(want);
  });
});

describe("segapNetworks", () => {
  it("keeps the networks with an exit node or a shared subnet", () => {
    const groups = [
      { id: "a", name: "Car Wi-Fi", exitNodeIp: "", shareSubnet: true },
      { id: "b", name: "Via Home", exitNodeIp: "100.101.1.2", shareSubnet: false },
      { id: "c", name: "Plain", exitNodeIp: "", shareSubnet: false },
      { id: "d", name: "Blank exit", exitNodeIp: "   " },
      { id: "e", name: "", shareSubnet: true },
      null, 7, "x", { name: "Truthy string", shareSubnet: "true" }, { name: "!!!", shareSubnet: true }, { shareSubnet: true },
    ];
    expect(segapNetworks(groups)).toEqual([
      { name: "Car Wi-Fi", hostname: "segap-car-wi-fi" },
      { name: "Via Home", hostname: "segap-via-home" },
      { name: "e", hostname: "segap-e" },
    ]);
  });

  it("is empty for anything that is not a list", () => {
    for (const g of [null, undefined, {}, "groups", 3]) expect(segapNetworks(g)).toEqual([]);
  });
});

describe("matchPhones", () => {
  const phone = (id: string, o: Partial<PhoneRow> = {}): PhoneRow => ({
    id, name: `Phone ${id}`, online: true, deleted_at: null, tailnet_ip: null, tailnet_ip_at: null, tailnet_node_id: null, groups: [], ...o,
  });
  const dev = (nodeId: string, ips: string[], hostname = "pixel") => ({ nodeId, ips, hostname });
  const carNet = [{ id: "car", name: "Car Wi-Fi", shareSubnet: true }];

  it("tries the node ID, then the IP, then a network hostname", () => {
    const phones = [
      phone("A", { tailnet_node_id: "n1" }),
      phone("B", { tailnet_ip: "100.64.0.1", tailnet_ip_at: at(-MIN) }),
      phone("C", { groups: carNet }),
    ];
    const { devices } = matchPhones([
      dev("n1", ["100.64.0.1"], "segap-car-wi-fi"),
      dev("n2", ["100.64.0.1"], "segap-car-wi-fi"),
      dev("n3", ["100.64.0.3"], "segap-car-wi-fi"),
      dev("n4", ["100.64.0.4"], "laptop"),
    ], phones);
    expect(devices.map((d) => [d.phone?.deviceId ?? null, d.phone?.match ?? null, d.phone?.network ?? null])).toEqual([
      ["A", "node", null], ["B", "ip", null], ["C", "network", "Car Wi-Fi"], [null, null, null],
    ]);
    expect(devices[0]!.phone).toEqual({ deviceId: "A", name: "Phone A", online: true, deleted: false, match: "node", network: null });
    expect(devices.every((d) => d.phoneCandidates.length === 0)).toBe(true);
  });

  it("node match: a phone that is not removed beats a removed one, then the latest address", () => {
    const phones = [
      phone("old", { tailnet_node_id: "n1", deleted_at: at(-DAY), tailnet_ip_at: at(-MIN) }),
      phone("new", { tailnet_node_id: "n1", tailnet_ip_at: at(-HOUR) }),
      phone("newer", { tailnet_node_id: "n2", tailnet_ip_at: at(-MIN) }),
      phone("older", { tailnet_node_id: "n2", tailnet_ip_at: at(-HOUR) }),
    ];
    const { devices } = matchPhones([dev("n1", []), dev("n2", [])], phones);
    expect(devices.map((d) => d.phone?.deviceId)).toEqual(["new", "newer"]);
  });

  it("IP match: the latest tailnet_ip_at wins; IPv4-mapped and IPv6 case do not matter", () => {
    const phones = [
      phone("A", { tailnet_ip: "100.64.0.9", tailnet_ip_at: at(-HOUR) }),
      phone("B", { tailnet_ip: "::ffff:100.64.0.9", tailnet_ip_at: at(-MIN) }),
      phone("C", { tailnet_ip: "FD7A:115C:A1E0::9", tailnet_ip_at: at(-MIN) }),
    ];
    const { devices } = matchPhones([dev("n1", ["100.64.0.9"]), dev("n2", ["fd7a:115c:a1e0::9"])], phones);
    expect(devices.map((d) => [d.phone?.deviceId, d.phone?.match])).toEqual([["B", "ip"], ["C", "ip"]]);
  });

  it("a network hostname two phones produce gives no link, only the candidates", () => {
    const phones = [phone("A", { groups: carNet }), phone("B", { name: "Second", groups: [{ id: "x", name: "car wi fi", exitNodeIp: "100.1.1.1" }] })];
    const { devices, unmatchedPhones } = matchPhones([dev("n1", ["100.64.0.5"], "segap-car-wi-fi")], phones);
    expect(devices[0]!.phone).toBeNull();
    expect(devices[0]!.phoneCandidates).toEqual([
      { deviceId: "A", name: "Phone A", network: "Car Wi-Fi" },
      { deviceId: "B", name: "Second", network: "car wi fi" },
    ]);
    // a candidate is not a link
    expect(unmatchedPhones.map((p) => p.deviceId)).toEqual(["A", "B"]);
  });

  it("a removed phone and the same phone enrolled again: the current one gets the network link", () => {
    const phones = [phone("gone", { groups: carNet, deleted_at: at(-DAY) }), phone("now", { groups: carNet })];
    const { devices } = matchPhones([dev("n1", [], "SEGAP-CAR-WI-FI")], phones);
    expect(devices[0]!.phone).toMatchObject({ deviceId: "now", match: "network", deleted: false });
  });

  it("removed phones still match, marked deleted; unmatchedPhones lists current phones linked to nothing", () => {
    const phones = [
      phone("removed", { tailnet_node_id: "n1", deleted_at: at(-DAY), online: false }),
      phone("lost", { tailnet_ip: "100.64.9.9", online: false }),
      phone("gone-too", { deleted_at: at(-DAY) }),
      phone("linked", { tailnet_ip: "100.64.0.2" }),
    ];
    const { devices, unmatchedPhones } = matchPhones([dev("n1", []), dev("n2", ["100.64.0.2"])], phones);
    expect(devices[0]!.phone).toMatchObject({ deviceId: "removed", deleted: true, online: false });
    expect(unmatchedPhones).toEqual([{ deviceId: "lost", name: "Phone lost", online: false, tailnetIp: "100.64.9.9" }]);
  });

  it("keeps the machine's own fields", () => {
    const { devices } = matchPhones([{ nodeId: "n1", ips: [], hostname: "h", extra: 42 }], []);
    expect(devices[0]).toEqual({ nodeId: "n1", ips: [], hostname: "h", extra: 42, phone: null, phoneCandidates: [] });
  });
});

/* ---------------------------------------------------------------- small helpers */

describe("hasScope", () => {
  it.each([
    // [scopes, read, act, mint, readKeys]
    [["devices:core:read"], true, false, false, false],
    [["devices:core"], true, true, false, false],
    [["auth_keys"], false, false, true, true],
    [["auth_keys:read"], false, false, false, true],
    [["devices:core", "auth_keys"], true, true, true, true],
    [["devices"], true, true, true, true],
    [["devices:read"], true, false, false, true],
    [["all"], true, true, true, true],
    [["all:read"], true, false, false, true],
    [["dns", "acl", "logs:read"], false, false, false, false],
    [[], false, false, false, false],
  ] as [string[], boolean, boolean, boolean, boolean][])("%j", (scopes, read, act, mint, readKeys) => {
    expect([hasScope(scopes, "read"), hasScope(scopes, "act"), hasScope(scopes, "mint"), hasScope(scopes, "readKeys")])
      .toEqual([read, act, mint, readKeys]);
  });
});

describe("apiAbility", () => {
  it("nothing stored", () => {
    expect(apiAbility(newTsRow(), NOW)).toMatchObject({ configured: false, canRead: false, canAct: false, canMint: false, tags: [] });
  });
  it("an OAuth client: its scopes and tags", () => {
    const row = newTsRow({ api_kind: "oauth", api_scopes: ["devices:core", "auth_keys"], api_tags: [TAG] });
    expect(apiAbility(row, NOW)).toEqual({ configured: true, kind: "oauth", expired: false, canRead: true, canAct: true, canMint: true, canReadKeys: true, tags: [TAG],
      canReadPolicy: false, canWritePolicy: false });
    expect(apiAbility({ ...row, api_scopes: ["devices:core:read"] }, NOW)).toMatchObject({ canRead: true, canAct: false, canMint: false });
    // the access policy's tailnet block: the policy file scope (read, or write)
    expect(apiAbility({ ...row, api_scopes: ["devices:core", "policy_file:read"] }, NOW)).toMatchObject({ canReadPolicy: true, canWritePolicy: false });
    expect(apiAbility({ ...row, api_scopes: ["devices:core", "policy_file"] }, NOW)).toMatchObject({ canReadPolicy: true, canWritePolicy: true });
    // minting for re-login needs the client's tags
    expect(apiAbility({ ...row, api_tags: [] }, NOW).canMint).toBe(false);
  });
  it("an access token: its user's rights when no scopes are known; nothing once expired; never mints for re-login", () => {
    const row = newTsRow({ api_kind: "token", api_scopes: [], api_tags: [TAG], api_expires_at: at(DAY) });
    expect(apiAbility(row, NOW)).toMatchObject({ canRead: true, canAct: true, canMint: false, canReadKeys: true, tags: [], expired: false,
      canReadPolicy: true, canWritePolicy: true });
    expect(apiAbility({ ...row, api_expires_at: at(-1) }, NOW)).toMatchObject({ expired: true, canRead: false, canAct: false, canReadKeys: false });
  });
});

describe("backoffMs", () => {
  it.each([[0, 0], [1, MIN], [2, 5 * MIN], [3, 15 * MIN], [4, HOUR], [10, HOUR]])("%i failures -> %i ms", (f, want) => {
    expect(backoffMs(f)).toBe(want);
  });
});

describe("redactSecrets", () => {
  it("hides keys, secrets and login links", () => {
    const auth = fakeSecret("auth");
    const client = fakeSecret("client");
    const api = fakeSecret("api");
    const text = `bad key ${auth}, client ${client}; token=${api} at https://login.tailscale.com/a/1a2b3c4d5e6f`;
    const out = redactSecrets(text);
    for (const s of [auth, client, api, "1a2b3c4d5e6f"]) expect(out).not.toContain(s);
    expect(out).toBe("bad key tskey-…, client tskey-…; token=tskey-… at https://login.tailscale.com/a/…");
    expect(redactSecrets("no secret here: tskey prefix alone")).toBe("no secret here: tskey prefix alone");
  });
});

describe("ms and normalizeIp", () => {
  it("reads times; Go's zero time and junk are null", () => {
    expect(ms(at(5))).toBe(NOW + 5);
    expect(ms(iso(5))).toBe(NOW + 5);
    for (const v of [null, undefined, "", "0001-01-01T00:00:00Z", "soon"]) expect(ms(v)).toBeNull();
  });
  it("strips the IPv4-mapped prefix and lowercases", () => {
    expect(normalizeIp("::ffff:100.64.0.1")).toBe("100.64.0.1");
    expect(normalizeIp("FD7A:115C:A1E0::1")).toBe("fd7a:115c:a1e0::1");
    expect(normalizeIp("::ffff:1")).toBe("::ffff:1");
  });
});

describe("prefsDrift", () => {
  // what containerboot's `tailscale up --reset --accept-dns=false --hostname=segap-mgmt` leaves (1.104.7)
  const clean = {
    ControlURL: "https://controlplane.tailscale.com", RouteAll: false, ExitNodeID: "", ExitNodeIP: "", InternalExitNodePrior: "",
    ExitNodeAllowLANAccess: false, CorpDNS: false, RunSSH: false, RunWebClient: false, WantRunning: true, LoggedOut: false,
    ShieldsUp: false, AdvertiseTags: null, Hostname: "segap-mgmt", NotepadURLs: false, AdvertiseRoutes: null, NoSNAT: false,
    NetfilterMode: 2, OperatorUser: "", Config: null,
  };
  it("nothing for the settings containerboot makes", () => {
    expect(prefsDrift(clean, "segap-mgmt")).toEqual([]);
    expect(prefsDrift({}, "segap-mgmt")).toEqual([]);
  });
  it("lists every setting changed by hand, in a fixed order", () => {
    const changed = {
      ...clean, ShieldsUp: true, ExitNodeID: "nEXIT", ExitNodeIP: "100.64.1.1", AdvertiseRoutes: ["10.0.0.0/24"], RouteAll: true,
      RunSSH: true, RunWebClient: true, AdvertiseTags: [TAG], CorpDNS: true, OperatorUser: "segap", Hostname: "renamed",
    };
    expect(prefsDrift(changed, "segap-mgmt")).toEqual([
      "ShieldsUp", "ExitNodeID", "ExitNodeIP", "AdvertiseRoutes", "RouteAll", "RunSSH", "RunWebClient", "AdvertiseTags", "CorpDNS",
      "OperatorUser", "Hostname",
    ]);
    expect(prefsDrift({ ...clean, Hostname: "renamed" }, null)).toEqual([]);
    expect(prefsDrift({ ...clean, AdvertiseRoutes: [], AdvertiseTags: [] }, "segap-mgmt")).toEqual([]);
  });
});

/* ---------------------------------------------------------------- machines */

describe("pathOf", () => {
  it.each([
    [{ CurAddr: "203.0.113.5:41641", Relay: "fra", Active: true }, { kind: "direct", via: null }],
    [{ PeerRelay: "198.51.100.7:40000:vni:7", Relay: "fra", Active: true }, { kind: "peer-relay", via: "198.51.100.7:40000" }],
    [{ PeerRelay: "[2001:db8::1]:40000:vni:12" }, { kind: "peer-relay", via: "[2001:db8::1]:40000" }],
    [{ Relay: "fra", Active: true }, { kind: "derp", via: "fra" }],
    [{ Relay: "fra", Active: false }, null],
    [{ CurAddr: "", PeerRelay: "", Relay: "" }, null],
  ] as [Pick<PeerStatus, "CurAddr" | "PeerRelay" | "Active" | "Relay">, unknown][])("%j", (peer, want) => {
    expect(pathOf(peer)).toEqual(want);
  });
});

describe("deviceFromApi", () => {
  const api = (o: Partial<ApiDevice> = {}): ApiDevice => ({
    id: "123", nodeId: "nCAR", name: "car-headunit.tail1234.ts.net", hostname: "localhost", os: "android",
    addresses: ["100.64.0.7", "fd7a:115c:a1e0::7"], user: "owner@example.com", clientVersion: "1.90.1", updateAvailable: true,
    created: iso(-30 * DAY), connectedToControl: false, lastSeen: iso(-3 * HOUR), keyExpiryDisabled: false, expires: iso(100 * DAY),
    authorized: true, isExternal: false, isEphemeral: false, nodeKey: "nodekey:abc", tags: [], ...o,
  });

  it("maps every field", () => {
    expect(deviceFromApi(api(), NOW)).toEqual({
      nodeId: "nCAR", name: "car-headunit", fqdn: "car-headunit.tail1234.ts.net", hostname: "localhost", os: "android",
      ips: ["100.64.0.7", "fd7a:115c:a1e0::7"], online: false, lastSeen: iso(-3 * HOUR), createdAt: iso(-30 * DAY), authorized: true,
      keyExpiry: iso(100 * DAY), keyExpiryOriginal: iso(100 * DAY), keyExpiryDisabled: false, expired: false,
      tags: [], owner: "owner@example.com", external: false, ephemeral: false, clientVersion: "1.90.1", updateAvailable: true,
      isSelf: false, isYou: false, path: null, phone: null, phoneCandidates: [],
    });
  });

  it("expiry off keeps the original date; a zero time is no date; a past one is expired", () => {
    expect(deviceFromApi(api({ keyExpiryDisabled: true, expires: iso(-DAY) }), NOW))
      .toMatchObject({ keyExpiry: null, keyExpiryOriginal: iso(-DAY), keyExpiryDisabled: true, expired: false });
    expect(deviceFromApi(api({ keyExpiryDisabled: true, expires: "0001-01-01T00:00:00Z" }), NOW))
      .toMatchObject({ keyExpiry: null, keyExpiryOriginal: null });
    expect(deviceFromApi(api({ expires: iso(-1) }), NOW)).toMatchObject({ keyExpiry: iso(-1), expired: true });
  });

  it("online: no last seen; tagged: no owner; shared in: no created time", () => {
    expect(deviceFromApi(api({ connectedToControl: true }), NOW).lastSeen).toBeNull();
    expect(deviceFromApi(api({ tags: [TAG] }), NOW)).toMatchObject({ owner: null, tags: [TAG] });
    expect(deviceFromApi(api({ isExternal: true, created: "", clientVersion: "" }), NOW))
      .toMatchObject({ external: true, createdAt: null, clientVersion: null });
  });
});

describe("deviceFromPeer", () => {
  const users: IpnStatus["User"] = { "77": { LoginName: "owner@example.com", DisplayName: "Owner" } };
  const peer = (o: Partial<PeerStatus> = {}): PeerStatus => ({
    ID: "nPHONE", PublicKey: "nodekey:p", HostName: "pixel-8", DNSName: "pixel-8.tail1234.ts.net.", OS: "android",
    TailscaleIPs: ["100.64.0.8"], Online: true, LastSeen: "0001-01-01T00:00:00Z", KeyExpiry: iso(50 * DAY), UserID: 77,
    Created: iso(-DAY), CurAddr: "203.0.113.9:41641", ...o,
  });

  it("maps a peer: authorized, owner from the user map, path from its addresses", () => {
    expect(deviceFromPeer(peer(), users, NOW)).toEqual({
      nodeId: "nPHONE", name: "pixel-8", fqdn: "pixel-8.tail1234.ts.net", hostname: "pixel-8", os: "android", ips: ["100.64.0.8"],
      online: true, lastSeen: null, createdAt: iso(-DAY), authorized: true, keyExpiry: iso(50 * DAY), keyExpiryOriginal: iso(50 * DAY),
      keyExpiryDisabled: false, expired: false, tags: [], owner: "owner@example.com", external: false, ephemeral: false,
      clientVersion: null, updateAvailable: null, isSelf: false, isYou: false, path: { kind: "direct", via: null }, phone: null, phoneCandidates: [],
    });
  });

  it("KeyExpiry absent means expiry off; offline shows last seen; shared in; Self has no path", () => {
    expect(deviceFromPeer(peer({ KeyExpiry: undefined }), users, NOW))
      .toMatchObject({ keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: true, expired: false });
    expect(deviceFromPeer(peer({ Online: false, LastSeen: iso(-HOUR) }), users, NOW).lastSeen).toBe(iso(-HOUR));
    expect(deviceFromPeer(peer({ ShareeNode: true, Tags: [TAG] }), users, NOW)).toMatchObject({ external: true, owner: null });
    expect(deviceFromPeer(peer({ KeyExpiry: iso(-1) }), users, NOW).expired).toBe(true);
    expect(deviceFromPeer(peer({ KeyExpiry: iso(-1), Expired: false }), users, NOW).expired).toBe(false);
    expect(deviceFromPeer(peer(), users, NOW, true).path).toBeNull();
    expect(deviceFromPeer(peer({ DNSName: "" }), null, NOW)).toMatchObject({ name: "pixel-8", fqdn: null, owner: null });
  });
});

describe("selfIds and isSelfDevice", () => {
  const ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
    lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    eth0: [{ address: "172.18.0.3", netmask: "255.255.0.0", family: "IPv4", mac: "02:42:ac:12:00:03", internal: false, cidr: "172.18.0.3/16" }],
    tailscale0: [
      { address: "100.64.0.5", netmask: "255.255.255.255", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.64.0.5/32" },
      { address: "FD7A:115C:A1E0::5", netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", family: "IPv6", mac: "00:00:00:00:00:00",
        internal: false, cidr: "fd7a:115c:a1e0::5/128", scopeid: 0 },
    ],
  };

  it("takes the tailnet addresses from the interfaces", () => {
    expect(interfaceAddresses(ifaces, isTailnetAddress)).toEqual(["100.64.0.5", "fd7a:115c:a1e0::5"]);
    expect(interfaceAddresses({}, isTailnetAddress)).toEqual([]);
  });

  it("Self.ID counts only from a status at most 60 s old", () => {
    const base = { ownNodeId: null, ifaceIps: [], now: NOW };
    expect(selfIds({ ...base, snapshotSelfId: "nSELF", snapshotAt: NOW - 60_000 }).ids).toEqual(["nSELF"]);
    expect(selfIds({ ...base, snapshotSelfId: "nSELF", snapshotAt: NOW - 60_001 }).ids).toEqual([]);
    expect(selfIds({ ...base, snapshotSelfId: "nSELF", snapshotAt: NOW, ownNodeId: "nSELF" }).ids).toEqual(["nSELF"]);
  });

  it.each([
    ["by Self.ID", { ids: ["nSELF"], ips: [] }, { nodeId: "nSELF", ips: [] }, true],
    ["by own_node_id", selfIds({ snapshotSelfId: null, snapshotAt: null, ownNodeId: "nOWN", ifaceIps: [], now: NOW }), { nodeId: "nOWN", ips: [] }, true],
    ["by interface address", { ids: [], ips: ["100.64.0.5"] }, { nodeId: "nX", ips: ["100.64.0.5"] }, true],
    ["by IPv6, any case", { ids: [], ips: ["fd7a:115c:a1e0::5"] }, { nodeId: "nX", ips: ["FD7A:115C:A1E0::5"] }, true],
    ["another machine", { ids: ["nSELF"], ips: ["100.64.0.5"] }, { nodeId: "nX", ips: ["100.64.0.6"] }, false],
    ["nothing known", { ids: [], ips: [] }, { nodeId: "nX", ips: ["100.64.0.6"] }, null],
  ] as const)("%s", (_label, self, d, want) => {
    expect(isSelfDevice({ nodeId: d.nodeId, ips: [...d.ips] }, { ids: [...self.ids], ips: [...self.ips] })).toBe(want);
  });
});

/* ---------------------------------------------------------------- this server's machine */

describe("ownNodeStep", () => {
  const self = (o: Partial<OwnSelf> = {}): OwnSelf =>
    ({ nodeId: "nB", machineName: "segap-mgmt", tags: [TAG], keyExpiry: null, keyExpiryDisabled: true, ...o });
  const known = (o: Partial<TsRow> = {}) => newTsRow({
    own_node_id: "nB", own_name: "segap-mgmt", own_tags: [TAG], own_key_expiry: null, own_key_expiry_disabled: true, own_seen_at: at(-2 * MIN), ...o,
  });

  it("first sight: remembers the machine and its name", () => {
    expect(ownNodeStep(newTsRow(), self({ keyExpiry: iso(DAY), keyExpiryDisabled: false }), true, NOW)).toEqual({
      own_node_id: "nB", own_name: "segap-mgmt", own_tags: [TAG], own_key_expiry: at(DAY), own_key_expiry_disabled: false, own_seen_at: at(0),
    });
  });

  it("the same machine: writes nothing new within 10 min, own_seen_at after", () => {
    expect(ownNodeStep(known(), self(), true, NOW)).toEqual({});
    expect(ownNodeStep(known({ own_tags: [TAG] }), self({ tags: [TAG] }), true, NOW)).toEqual({});
    expect(ownNodeStep(known({ own_seen_at: at(-10 * MIN) }), self(), true, NOW)).toEqual({ own_seen_at: at(0) });
  });

  it("the same machine: follows a rename in the admin console, tags and key expiry", () => {
    expect(ownNodeStep(known(), self({ machineName: "renamed" }), true, NOW)).toMatchObject({ own_name: "renamed", own_seen_at: at(0) });
    expect(ownNodeStep(known(), self({ tags: [] }), true, NOW)).toMatchObject({ own_name: "segap-mgmt", own_tags: [] });
    expect(ownNodeStep(known(), self({ keyExpiry: iso(DAY), keyExpiryDisabled: false }), true, NOW))
      .toMatchObject({ own_key_expiry: at(DAY), own_key_expiry_disabled: false });
  });

  it("the same machine with a reclaim pending: own_name stays frozen", () => {
    const row = known({ prev_node_id: "nA", prev_name: "segap-mgmt", own_tags: [] });
    const out = ownNodeStep(row, self({ machineName: "segap-mgmt-1" }), true, NOW);
    expect(out).not.toHaveProperty("own_name");
    expect(out).toMatchObject({ own_tags: [TAG], own_seen_at: at(0) });
    expect(ownNodeStep(known({ prev_node_id: "nA" }), self({ machineName: "segap-mgmt-1" }), true, NOW)).toEqual({});
  });

  it("a new machine with reclaim: remembers the previous one, keeps own_name", () => {
    const out = ownNodeStep(known({ own_node_id: "nA" }), self({ machineName: "segap-mgmt-1" }), true, NOW);
    expect(out).toMatchObject({
      prev_node_id: "nA", prev_name: "segap-mgmt", own_node_id: "nB", own_name: "segap-mgmt",
      reclaim_attempts: 0, reclaim_since: at(0), reclaim_next_at: at(0), reclaim_result: null, own_seen_at: at(0),
    });
  });

  it("a new machine without reclaim: accepts the new machine and name", () => {
    const out = ownNodeStep(known({ own_node_id: "nA", prev_node_id: "nOld", prev_name: "x" }), self({ machineName: "segap-mgmt-1" }), false, NOW);
    expect(out).toMatchObject({ own_node_id: "nB", own_name: "segap-mgmt-1", prev_node_id: null, prev_name: null, reclaim_next_at: null });
  });

  it("a second new machine while a reclaim is pending keeps the older machine and the name", () => {
    const row = known({ own_node_id: "nB", own_name: "segap-mgmt", prev_node_id: "nA", prev_name: "segap-mgmt" });
    const out = ownNodeStep(row, self({ nodeId: "nC", machineName: "segap-mgmt-2" }), true, NOW);
    expect(out).toMatchObject({ prev_node_id: "nA", prev_name: "segap-mgmt", own_node_id: "nC", own_name: "segap-mgmt" });
  });

  it("no node ID: nothing to write", () => {
    expect(ownNodeStep(known(), self({ nodeId: null }), true, NOW)).toEqual({});
  });
});

describe("reclaim results", () => {
  it("done clears the previous machine", () => {
    expect(reclaimDone()).toEqual({ prev_node_id: null, prev_name: null, reclaim_attempts: 0, reclaim_next_at: null, reclaim_since: null, reclaim_result: "ok" });
  });
  it("still online: looks again in 15 min, gives up after 24 h keeping the current name", () => {
    expect(reclaimStillOnline({ reclaim_since: at(-HOUR) }, NOW, "segap-mgmt-1"))
      .toEqual({ reclaim_next_at: at(15 * MIN), reclaim_result: "the previous machine is still online" });
    expect(reclaimStillOnline({ reclaim_since: at(-DAY) }, NOW, "segap-mgmt-1"))
      .toMatchObject({ prev_node_id: null, prev_name: null, own_name: "segap-mgmt-1", reclaim_result: expect.stringMatching(/^gave up: .*24 hours/) });
  });
  it("an API failure backs off; the 10th gives up", () => {
    expect(reclaimFailed({ reclaim_attempts: 0 }, NOW, "rate limited", "x")).toEqual({ reclaim_attempts: 1, reclaim_next_at: at(MIN), reclaim_result: "rate limited" });
    expect(reclaimFailed({ reclaim_attempts: 3 }, NOW, "e", "x")).toMatchObject({ reclaim_attempts: 4, reclaim_next_at: at(HOUR) });
    expect(reclaimFailed({ reclaim_attempts: 9 }, NOW, "e", "segap-mgmt-1")).toMatchObject({ prev_node_id: null, own_name: "segap-mgmt-1" });
    expect(reclaimGiveUp("n", "why").reclaim_result).toBe("gave up: why");
  });
});

/* ---------------------------------------------------------------- logged out */

describe("classifyNeedsLogin (every row of the plan's table)", () => {
  const row = (o: Partial<TsRow> = {}) => newTsRow({ own_node_id: "nSELF", own_key_expiry: at(-2 * HOUR), own_key_expiry_disabled: false, ...o });
  const found = (expires: string | null, keyExpiryDisabled = false): NodeLookup => ({ kind: "found", expires, keyExpiryDisabled });
  const yes = (cause: string) => ({ cause, relogin: true, pauseReason: null });
  const no = (cause: string, pauseReason: string | null = null) => ({ cause, relogin: false, pauseReason });

  it.each([
    ["no node key, never logged in", false, row({ own_node_id: null }), { kind: "none" }, yes("first-login")],
    ["no node key, logged in before", false, row(), { kind: "found", expires: iso(DAY), keyExpiryDisabled: false }, yes("new-volume")],
    ["machine gone", true, row(), { kind: "gone" }, no("removed", PAUSE_REMOVED)],
    ["expired more than 1 h before the stored expiry", true, row({ own_key_expiry: at(DAY) }), found(iso(-HOUR)), no("expired-early", PAUSE_EXPIRED_EARLY)],
    ["expired at the stored expiry", true, row({ own_key_expiry: at(-HOUR) }), found(iso(-HOUR)), yes("key-expired")],
    ["expired within 1 h of the stored expiry", true, row({ own_key_expiry: at(-HOUR + 59 * MIN) }), found(iso(-HOUR)), yes("key-expired")],
    ["expired, no stored expiry", true, row({ own_key_expiry: null }), found(iso(-HOUR)), yes("key-expired")],
    ["not expired", true, row(), found(iso(DAY)), no("unknown")],
    ["expiry off", true, row(), found(iso(-DAY), true), no("unknown")],
    ["no expiry date", true, row(), found(null), no("unknown")],
    ["API error", true, row(), { kind: "error" }, no("checking")],
    ["no API, stored expiry passed", true, row(), { kind: "none" }, yes("key-expired")],
    ["no API, stored expiry ahead", true, row({ own_key_expiry: at(DAY) }), { kind: "none" }, no("unknown")],
    ["no API, expiry off", true, row({ own_key_expiry_disabled: true }), { kind: "none" }, no("unknown")],
    ["no API, nothing stored", true, row({ own_key_expiry: null }), { kind: "none" }, no("unknown")],
  ] as [string, boolean, TsRow, NodeLookup, NeedsLoginClass][])("%s", (_label, haveNodeKey, r, lookup, want) => {
    expect(classifyNeedsLogin({ haveNodeKey, row: r, lookup, now: NOW })).toEqual(want);
  });

  it("lookupFromDevice", () => {
    expect(lookupFromDevice(null)).toEqual({ kind: "gone" });
    expect(lookupFromDevice({ expires: iso(DAY), keyExpiryDisabled: false })).toEqual({ kind: "found", expires: iso(DAY), keyExpiryDisabled: false });
    expect(lookupFromDevice({ expires: "0001-01-01T00:00:00Z", keyExpiryDisabled: true })).toEqual({ kind: "found", expires: null, keyExpiryDisabled: true });
  });
});

describe("decideRelogin", () => {
  const oauthRow = (o: Partial<TsRow> = {}) => newTsRow({
    api_kind: "oauth", api_scopes: ["devices:core", "auth_keys"], api_tags: [TAG], own_node_id: "nSELF", own_tags: [TAG], ...o,
  });
  const keyRow = (o: Partial<TsRow> = {}) => newTsRow({
    authkey_id: "kKEY", authkey_expires_at: at(30 * DAY), authkey_caps: { reusable: true, ephemeral: false, preauthorized: true, tags: [TAG] },
    own_node_id: "nSELF", own_tags: [TAG], ...o,
  });
  const expired: NeedsLoginClass = { cause: "key-expired", relogin: true, pauseReason: null };
  const input = (row: TsRow, o: Partial<ReloginInput> = {}): ReloginInput =>
    ({ state: "NeedsLogin", authUrl: true, needsLoginSince: NOW - MIN, now: NOW, row, cause: expired, holdUntil: null, ...o });
  const tagText = /^this server is not tagged tag:segap-mgmt yet/;

  it("logs back in with the OAuth client", () => {
    expect(decideRelogin(input(oauthRow()))).toEqual({ method: "oauth", planned: "oauth", blocked: null, nextAt: null });
  });

  it("nothing while not NeedsLogin, but says what it would use", () => {
    expect(decideRelogin(input(oauthRow(), { state: "Running", cause: null }))).toEqual({ method: "none", planned: "oauth", blocked: null, nextAt: null });
    expect(decideRelogin(input(newTsRow(), { state: "Running", cause: null })).planned).toBeNull();
  });

  it("waits for containerboot's own login: an AuthURL and 15 s", () => {
    expect(decideRelogin(input(oauthRow(), { authUrl: false }))).toMatchObject({ method: "none", planned: "oauth", nextAt: null });
    expect(decideRelogin(input(oauthRow(), { needsLoginSince: NOW - 14_999 }))).toMatchObject({ method: "none", nextAt: NOW + 1 });
    expect(decideRelogin(input(oauthRow(), { needsLoginSince: null })).method).toBe("none");
    expect(decideRelogin(input(oauthRow(), { needsLoginSince: NOW - 15_000 })).method).toBe("oauth");
  });

  it("off or paused: none, with the reason", () => {
    expect(decideRelogin(input(oauthRow({ auto_relogin: false })))).toEqual({ method: "none", planned: null, blocked: "Automatic re-login is off", nextAt: null });
    expect(decideRelogin(input(oauthRow({ relogin_paused: true, relogin_paused_reason: "logged out by admin" }))))
      .toEqual({ method: "none", planned: null, blocked: "Paused: logged out by admin", nextAt: null });
  });

  it("a cause that does not allow it: none", () => {
    expect(decideRelogin(input(oauthRow(), { cause: { cause: "removed", relogin: false, pauseReason: PAUSE_REMOVED } })))
      .toEqual({ method: "none", planned: null, blocked: PAUSE_REMOVED, nextAt: null });
    expect(decideRelogin(input(oauthRow(), { cause: { cause: "unknown", relogin: false, pauseReason: null } })).blocked).toBe(UNKNOWN_LOGOUT);
    expect(decideRelogin(input(oauthRow(), { cause: { cause: "checking", relogin: false, pauseReason: null } })))
      .toMatchObject({ method: "none", planned: "oauth", blocked: expect.stringMatching(/checking/) });
  });

  it("someone has the login link open: none until the hold ends", () => {
    expect(decideRelogin(input(oauthRow(), { holdUntil: NOW + MIN })))
      .toEqual({ method: "none", planned: "oauth", blocked: "Waiting: someone has the login link open", nextAt: NOW + MIN });
    expect(decideRelogin(input(oauthRow(), { holdUntil: NOW })).method).toBe("oauth");
  });

  it("prefers the OAuth client over the stored key", () => {
    expect(decideRelogin(input(oauthRow({ ...keyRow(), api_kind: "oauth", api_scopes: ["auth_keys"], api_tags: [TAG] }))).method).toBe("oauth");
  });

  it("the tag rule: an untagged server falls through to the stored key, or gets none", () => {
    const untagged = { own_tags: [] as string[] };
    const both = oauthRow({ ...untagged, authkey_id: "kKEY", authkey_caps: { reusable: true, ephemeral: false, preauthorized: true, tags: [] } });
    expect(decideRelogin(input(both))).toMatchObject({ method: "authkey", planned: "authkey", blocked: expect.stringMatching(tagText) });
    // capabilities unknown: allowed
    expect(decideRelogin(input(oauthRow({ ...untagged, authkey_id: "kKEY" }))).method).toBe("authkey");
    expect(decideRelogin(input(oauthRow(untagged)))).toMatchObject({ method: "none", planned: null, blocked: expect.stringMatching(tagText) });
    // a tagged stored key on an untagged server: same rule
    expect(decideRelogin(input(keyRow(untagged)))).toMatchObject({ method: "none", blocked: expect.stringMatching(tagText) });
  });

  it("a server that was never logged in may use the OAuth client untagged", () => {
    expect(decideRelogin(input(oauthRow({ own_node_id: null, own_tags: [] }), { cause: { cause: "first-login", relogin: true, pauseReason: null } })).method).toBe("oauth");
  });

  it("backs off 1, 5, 15, then 60 min after failures and stops after 5", () => {
    for (const [failures, wait] of [[1, MIN], [2, 5 * MIN], [3, 15 * MIN], [4, HOUR]] as const) {
      const row = oauthRow({ relogin_failures: failures, relogin_last_at: at(-10_000) });
      expect(decideRelogin(input(row))).toEqual({ method: "none", planned: "oauth", blocked: null, nextAt: NOW - 10_000 + wait });
      expect(decideRelogin(input(row, { now: NOW - 10_000 + wait })).method).toBe("oauth");
    }
    expect(decideRelogin(input(oauthRow({ relogin_failures: 5, relogin_last_at: at(-DAY) }))))
      .toEqual({ method: "none", planned: null, blocked: "stopped after 5 failed attempts", nextAt: null });
  });

  it("a stored key is the fallback while the OAuth client backs off", () => {
    const row = oauthRow({ ...keyRow(), api_kind: "oauth", api_scopes: ["auth_keys"], api_tags: [TAG], relogin_failures: 1, relogin_last_at: at(-1000) });
    expect(decideRelogin(input(row)).method).toBe("authkey");
  });

  it("the stored key: used once; failed or expired gives none with the reason", () => {
    expect(decideRelogin(input(keyRow()))).toEqual({ method: "authkey", planned: "authkey", blocked: null, nextAt: null });
    expect(decideRelogin(input(keyRow({ authkey_failed: true, authkey_result: "invalid key" }))))
      .toEqual({ method: "none", planned: null, blocked: "the stored auth key failed: invalid key", nextAt: null });
    expect(decideRelogin(input(keyRow({ authkey_expires_at: at(-1) }))).blocked).toBe("the stored auth key has expired");
    expect(decideRelogin(input(keyRow({ authkey_expires_at: null }))).method).toBe("authkey");
  });

  it("no usable credential", () => {
    expect(decideRelogin(input(newTsRow({ own_node_id: "nSELF" }))).blocked).toBe("No OAuth client or auth key stored");
    expect(decideRelogin(input(newTsRow({ api_kind: "token", own_node_id: "nSELF" }))).blocked).toBe("No OAuth client or auth key stored");
    expect(decideRelogin(input(oauthRow({ api_scopes: ["devices:core"] })))).toMatchObject({ method: "none", blocked: expect.stringMatching(/cannot create auth keys/) });
  });

  it("reloginMethod alone ignores the state and timing", () => {
    expect(reloginMethod(oauthRow(), NOW)).toEqual({ method: "oauth", blocked: null, nextAt: null });
    expect(reloginMethod(newTsRow(), NOW)).toEqual({ method: null, blocked: "No OAuth client or auth key stored", nextAt: null });
  });
});

describe("mayAutoApprove", () => {
  const row = (o: Partial<TsRow> = {}) => newTsRow({ login_started_at: at(-10 * MIN), login_started_method: "oauth", ...o });
  it.each([
    ["right after a key login the server started", row(), true, true],
    ["after a stored-key login", row({ login_started_method: "authkey" }), true, true],
    ["after a one-off key", row({ login_started_method: "key" }), true, true],
    ["no key login started", row({ login_started_at: null }), true, false],
    ["60 min after it", row({ login_started_at: at(-60 * MIN) }), true, true],
    ["more than 60 min after it", row({ login_started_at: at(-60 * MIN - 1) }), true, false],
    ["after a link login", row({ login_started_method: "link" }), true, false],
    ["3 attempts made", row({ approve_attempts: 3 }), true, false],
    ["2 attempts made", row({ approve_attempts: 2, approve_last_at: at(-6 * MIN) }), true, true],
    ["last attempt 4 min ago", row({ approve_attempts: 1, approve_last_at: at(-4 * MIN) }), true, false],
    ["last attempt exactly 5 min ago", row({ approve_attempts: 1, approve_last_at: at(-5 * MIN) }), true, false],
    ["no API action", row(), false, false],
    ["re-login off", row({ auto_relogin: false }), true, false],
    ["paused", row({ relogin_paused: true }), true, false],
  ] as [string, TsRow, boolean, boolean][])("%s", (_label, r, canAct, want) => {
    expect(mayAutoApprove(r, canAct, NOW)).toBe(want);
  });
});

describe("looksDeauthorized and shouldUnpause", () => {
  it("NeedsMachineAuth after Running is a de-authorization; without memory, a recent Running and no own login", () => {
    const row = newTsRow({ own_seen_at: at(-2 * MIN) });
    expect(looksDeauthorized("Running", newTsRow(), NOW)).toBe(true);
    expect(looksDeauthorized("NeedsLogin", row, NOW)).toBe(false);
    expect(looksDeauthorized(null, row, NOW)).toBe(true);
    expect(looksDeauthorized(null, { ...row, own_seen_at: at(-5 * MIN) }, NOW)).toBe(false);
    expect(looksDeauthorized(null, { ...row, login_started_at: at(-30 * MIN) }, NOW)).toBe(false);
    expect(looksDeauthorized(null, { ...row, login_started_at: at(-61 * MIN) }, NOW)).toBe(true);
    expect(looksDeauthorized(null, newTsRow(), NOW)).toBe(false);
  });

  it("a pause ends only on Running after a non-Running state seen in a later round", () => {
    const row = newTsRow({ relogin_paused: true, relogin_paused_at: at(0) });
    expect(shouldUnpause(row, "Running", NOW + 10_000)).toBe(true);
    // a round that saw Running before the logout's pause
    expect(shouldUnpause(row, "Running", NOW - 10_000)).toBe(false);
    expect(shouldUnpause(row, "Running", NOW)).toBe(false);
    expect(shouldUnpause(row, "Running", null)).toBe(false);
    expect(shouldUnpause(row, "NeedsLogin", NOW + 10_000)).toBe(false);
    expect(shouldUnpause(newTsRow(), "Running", NOW + 10_000)).toBe(false);
  });

  it("hasTags", () => {
    expect(hasTags([TAG, "tag:x"], [TAG])).toBe(true);
    expect(hasTags([], [TAG])).toBe(false);
    expect(hasTags([], [])).toBe(true);
  });
});

/* ---------------------------------------------------------------- the status snapshot */

describe("mapStatus", () => {
  const selfPeer = (o: Partial<PeerStatus> = {}): PeerStatus => ({
    ID: "nSELF", PublicKey: "nodekey:s", HostName: "segap-mgmt", DNSName: "segap-mgmt.tail1234.ts.net.", OS: "linux",
    TailscaleIPs: ["100.64.0.5", "fd7a:115c:a1e0::5"], Online: true, Tags: [TAG], Created: iso(-DAY), ...o,
  });
  const running = (o: Partial<IpnStatus> = {}): IpnStatus => ({
    Version: "1.104.7-tcbc74fe48", BackendState: "Running", HaveNodeKey: true, TailscaleIPs: ["100.64.0.5"], Self: selfPeer(),
    Health: [], CertDomains: ["segap-mgmt.tail1234.ts.net"], CurrentTailnet: { Name: "example.org", MagicDNSSuffix: "tail1234.ts.net" }, ...o,
  });
  const oauth = { api_kind: "oauth" as const, api_scopes: ["devices:core", "auth_keys"], api_tags: [TAG] };
  const input = (o: Partial<StatusInput> = {}): StatusInput => ({
    raw: running(), configured: true, unavailable: null, publicUrl: "https://segap-mgmt.tail1234.ts.net", row: newTsRow(), now: NOW,
    restartLoop: false, needsLoginSince: null, holdUntil: null, lookup: { kind: "none" }, ...o,
  });

  it("no helper: not_configured", () => {
    const s = mapStatus(input({ configured: false, raw: null }));
    expect(s).toMatchObject({ state: "not_configured", self: null, unavailable: null, loginUrl: null, version: null, publicUrlMatches: null });
  });

  it("the helper or tailscaled not answering: unavailable with the reason", () => {
    expect(mapStatus(input({ raw: null, unavailable: { reason: "helper", detail: "ECONNREFUSED" } })))
      .toMatchObject({ state: "unavailable", unavailable: { reason: "helper", detail: "ECONNREFUSED" }, self: null });
    expect(mapStatus(input({ raw: running(), unavailable: { reason: "tailscaled", detail: "ENOENT" } })))
      .toMatchObject({ state: "unavailable", unavailable: { reason: "tailscaled", detail: "ENOENT" }, self: null, version: null });
  });

  it("Running: this server, its address and the tailnet", () => {
    const s = mapStatus(input({ restartLoop: true }));
    expect(s).toMatchObject({
      state: "Running", checkedAt: iso(0), version: "1.104.7-tcbc74fe48", unavailable: null, loginUrl: null, tailnet: "example.org",
      restartLoop: true, publicUrl: "https://segap-mgmt.tail1234.ts.net", publicUrlMatches: true, deauthorized: false, reclaim: null,
      api: { configured: false, canRead: false, canAct: false, canMint: false, tags: [] }, selfTagged: null,
    });
    expect(s.self).toEqual({
      nodeId: "nSELF", machineName: "segap-mgmt", dnsName: "segap-mgmt.tail1234.ts.net", hostName: "segap-mgmt",
      httpsUrl: "https://segap-mgmt.tail1234.ts.net", ips: ["100.64.0.5", "fd7a:115c:a1e0::5"], keyExpiry: null, keyExpiryDisabled: true,
      online: true, tags: [TAG], createdAt: iso(-DAY),
    });
  });

  it("key expiry: absent while Running is off; present is on; the API's value wins", () => {
    expect(mapStatus(input()).self!.keyExpiryDisabled).toBe(true);
    const withExpiry = running({ Self: selfPeer({ KeyExpiry: iso(10 * DAY) }) });
    expect(mapStatus(input({ raw: withExpiry })).self).toMatchObject({ keyExpiry: iso(10 * DAY), keyExpiryDisabled: false });
    expect(mapStatus(input({ raw: withExpiry, apiSelf: { keyExpiryDisabled: true } })).self!.keyExpiryDisabled).toBe(true);
    expect(mapStatus(input({ apiSelf: { keyExpiryDisabled: false } })).self!.keyExpiryDisabled).toBe(false);
    // not Running: unknown
    expect(mapStatus(input({ raw: running({ BackendState: "NeedsLogin" }) })).self!.keyExpiryDisabled).toBeNull();
  });

  it("publicUrlMatches: true, false, or null without a certificate domain", () => {
    expect(mapStatus(input({ publicUrl: "https://SEGAP-MGMT.tail1234.ts.net/" })).publicUrlMatches).toBe(true);
    expect(mapStatus(input({ publicUrl: "https://old-name.tail1234.ts.net" })).publicUrlMatches).toBe(false);
    expect(mapStatus(input({ publicUrl: "https://segap-mgmt.tail1234.ts.net:8443" })).publicUrlMatches).toBe(false);
    expect(mapStatus(input({ publicUrl: "not a url" })).publicUrlMatches).toBe(false);
    expect(mapStatus(input({ raw: running({ CertDomains: null }) }))).toMatchObject({ publicUrlMatches: null, self: { httpsUrl: null } });
  });

  it("health messages are redacted", () => {
    const key = fakeSecret("auth");
    const s = mapStatus(input({ raw: running({ Health: [`The last login error was: invalid key ${key}`] }) }));
    expect(s.health).toEqual(["The last login error was: invalid key tskey-…"]);
  });

  it("selfTagged: Running with an OAuth client only", () => {
    expect(mapStatus(input({ row: newTsRow(oauth) })).selfTagged).toBe(true);
    expect(mapStatus(input({ row: newTsRow(oauth), raw: running({ Self: selfPeer({ Tags: undefined }) }) })).selfTagged).toBe(false);
    expect(mapStatus(input({ row: newTsRow({ api_kind: "token" }) })).selfTagged).toBeNull();
    expect(mapStatus(input({ row: newTsRow(oauth), raw: running({ BackendState: "NeedsLogin" }) })).selfTagged).toBeNull();
    expect(mapStatus(input({ row: newTsRow(oauth) })).api).toEqual({ configured: true, canRead: true, canAct: true, canMint: true, tags: [TAG] });
  });

  it("an unknown BackendState reads as NoState", () => {
    expect(mapStatus(input({ raw: running({ BackendState: "Exploded" }) })).state).toBe("NoState");
  });

  it("NeedsLogin: the login link, the cause and the re-login plan", () => {
    const url = "https://login.tailscale.com/a/abc123def";
    const raw = running({ BackendState: "NeedsLogin", AuthURL: url, Self: selfPeer({ DNSName: "", Online: false }), CertDomains: null });
    const row = newTsRow({ ...oauth, own_node_id: "nSELF", own_tags: [TAG], own_key_expiry: at(-HOUR), own_key_expiry_disabled: false });
    const s = mapStatus(input({ raw, row, needsLoginSince: NOW - MIN, lookup: { kind: "found", expires: iso(-HOUR), keyExpiryDisabled: false } }));
    expect(s).toMatchObject({ state: "NeedsLogin", loginUrl: url, self: { machineName: null, dnsName: null } });
    expect(s.relogin).toEqual({
      enabled: true, paused: null, method: "oauth", cause: "key-expired", lastAttemptAt: null, lastResult: null, nextAttemptAt: null,
      blocked: null, holdUntil: null,
    });
    const held = mapStatus(input({ raw, row, needsLoginSince: NOW - MIN, holdUntil: NOW + 15 * MIN, lookup: { kind: "none" } }));
    expect(held.relogin).toMatchObject({ holdUntil: iso(15 * MIN), blocked: "Waiting: someone has the login link open", nextAttemptAt: iso(15 * MIN) });
    const failed = mapStatus(input({ raw, row: { ...row, relogin_failures: 2, relogin_last_at: at(-MIN), relogin_last_result: "mint failed" },
      needsLoginSince: NOW - HOUR, lookup: { kind: "none" } }));
    expect(failed.relogin).toMatchObject({ lastAttemptAt: iso(-MIN), lastResult: "mint failed", nextAttemptAt: iso(4 * MIN), method: "oauth" });
  });

  it("a pause, a de-authorization and a pending reclaim", () => {
    const paused = newTsRow({ relogin_paused: true, relogin_paused_at: at(-MIN), relogin_paused_reason: PAUSE_DEAUTHORIZED, prev_node_id: "nA", prev_name: "segap-mgmt", reclaim_result: "the previous machine is still online" });
    const s = mapStatus(input({ raw: running({ BackendState: "NeedsMachineAuth" }), row: paused }));
    expect(s).toMatchObject({
      state: "NeedsMachineAuth", deauthorized: true, reclaim: { previousName: "segap-mgmt", result: "the previous machine is still online" },
      relogin: { paused: { reason: PAUSE_DEAUTHORIZED, at: iso(-MIN) }, method: null, cause: null },
    });
    expect(mapStatus(input({ raw: running({ BackendState: "NeedsMachineAuth" }), row: { ...paused, relogin_paused_reason: "logged out by admin" } })).deauthorized).toBe(false);
    expect(mapStatus(input({ row: paused })).deauthorized).toBe(false);
  });
});

/* ---------------------------------------------------------------- the API client */

describe("TailscaleApi against the fake API", () => {
  let fake: FakeTsApi;
  let clock = NOW;
  let oauth: Extract<TsCred, { kind: "oauth" }>;
  const newApi = (o: { timeoutMs?: number } = {}) => new TailscaleApi({ baseUrl: fake.url, now: () => clock, ...o });

  beforeAll(async () => {
    fake = await startFakeTsApi({ now: () => clock });
  });
  afterAll(async () => {
    await fake.close();
  });
  beforeEach(() => {
    clock = NOW;
    fake.requests.length = 0;
    fake.exchanges = 0;
    fake.devices.clear();
    fake.keys.clear();
    fake.refuse3600 = false;
    fake.tokenLifetimeS = 3600;
    const c = fake.addOAuthClient();
    oauth = { kind: "oauth", clientId: c.clientId, secret: c.secret, tags: c.tags };
  });

  it("exchange: a form body; scopes and expiry", async () => {
    const api = newApi();
    expect(await api.exchange(oauth)).toEqual({ scopes: ["devices:core", "auth_keys"], expiresAt: NOW + 3_600_000 });
    const [r] = fake.calls("POST /oauth/token");
    expect(r!.contentType).toBe("application/x-www-form-urlencoded");
    expect(r!.body).toEqual({ grant_type: "client_credentials", client_id: oauth.clientId, client_secret: oauth.secret });
    expect(r!.authorization).toBeNull();
  });

  it("one exchange for 5 calls, also when they run at once", async () => {
    fake.addDevice({ nodeId: "nA" });
    const api = newApi();
    for (let i = 0; i < 3; i++) await api.listDevices(oauth);
    await Promise.all([api.listDevices(oauth), api.getDevice(oauth, "nA")]);
    expect(fake.exchanges).toBe(1);
    const auth = new Set(fake.calls("GET /tailnet/-/devices").map((r) => r.authorization));
    expect(auth.size).toBe(1);
    expect([...auth][0]).toMatch(/^Bearer tskey-api-/);
    const fresh = newApi();
    await Promise.all(Array.from({ length: 5 }, () => fresh.listDevices(oauth)));
    expect(fake.exchanges).toBe(2);
  });

  it("exchanges again 5 min before the token expires, and after forget()", async () => {
    const api = newApi();
    await api.listDevices(oauth);
    clock = NOW + 3_299_000;
    await api.listDevices(oauth);
    expect(fake.exchanges).toBe(1);
    clock = NOW + 3_300_000;
    await api.listDevices(oauth);
    expect(fake.exchanges).toBe(2);
    api.forget();
    await api.listDevices(oauth);
    expect(fake.exchanges).toBe(3);
  });

  it("a 401: drops the token, exchanges once and retries once; a second 401 is the error", async () => {
    const api = newApi();
    await api.listDevices(oauth);
    fake.revokeTokens();
    expect(await api.listDevices(oauth)).toEqual([]);
    expect(fake.exchanges).toBe(2);
    fake.fail("GET /tailnet/-/devices", 401, { times: 2, message: "API token invalid" });
    const err = await api.listDevices(oauth).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TsApiError);
    expect(err).toMatchObject({ status: 401, message: "API token invalid", stage: "call" });
    expect(fake.exchanges).toBe(3);
    expect(fake.calls("GET /tailnet/-/devices")).toHaveLength(5);
  });

  it("a refused OAuth client fails at the exchange, without retrying", async () => {
    const api = newApi();
    const bad = { ...oauth, secret: fakeSecret("client", oauth.clientId) };
    const err = await api.listDevices(bad).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, stage: "exchange", message: "API token invalid", requestId: expect.stringMatching(/^REQ-/) });
    expect(fake.calls("POST /oauth/token")).toHaveLength(1);
    expect(fake.calls("GET /tailnet/-/devices")).toHaveLength(0);
    expect(String((err as Error).message)).not.toContain(bad.secret);
  });

  it("an access token is sent as is, without an exchange", async () => {
    const token = fakeSecret("api");
    fake.addToken(token);
    const api = newApi();
    await api.listDevices({ kind: "token", token });
    expect(fake.exchanges).toBe(0);
    const [r] = fake.calls("GET /tailnet/-/devices");
    expect(r!.authorization).toBe(`Bearer ${token}`);
    expect(r!.userAgent).toBe("segap-mgmt");
    // a token gets no second chance on a 401
    fake.fail("GET /tailnet/-/devices", 401);
    await expect(api.listDevices({ kind: "token", token })).rejects.toMatchObject({ status: 401 });
    expect(fake.calls("GET /tailnet/-/devices")).toHaveLength(2);
  });

  it("encodes IDs in paths; 404 on a read is null", async () => {
    const api = newApi();
    expect(await api.getDevice(oauth, "a/b c?")).toBeNull();
    expect(await api.getKey(oauth, "k/1")).toBeNull();
    expect(fake.requests.filter((r) => r.route && r.route !== "POST /oauth/token").map((r) => r.path))
      .toEqual(["/device/a%2Fb%20c%3F", "/tailnet/-/keys/k%2F1"]);
    expect(fake.calls("GET /device/:id")[0]!.id).toBe("a/b c?");
  });

  it("reads devices, filters by node key, and reads one", async () => {
    const a = fake.addDevice({ nodeId: "nA", hostname: "car-headunit" });
    fake.addDevice({ nodeId: "nB" });
    const api = newApi();
    expect((await api.listDevices(oauth)).map((d) => d.nodeId)).toEqual(["nA", "nB"]);
    expect(await api.listDevices(oauth, { nodeKey: a.nodeKey })).toEqual([a]);
    expect(fake.calls("GET /tailnet/-/devices")[1]!.path).toBe(`/tailnet/-/devices?nodeKey=${encodeURIComponent(a.nodeKey)}`);
    expect(await api.getDevice(oauth, "nA")).toEqual(a);
  });

  it("actions send the documented bodies; a 2xx with an empty body is fine", async () => {
    fake.addDevice({ nodeId: "nA", authorized: false });
    const api = newApi();
    await api.authorize(oauth, "nA", true);
    await api.setKeyExpiryDisabled(oauth, "nA", true);
    await api.rename(oauth, "nA", "car-headunit");
    await api.setTags(oauth, "nA", [TAG]);
    const bodies = fake.requests.filter((r) => r.route && r.route !== "POST /oauth/token").map((r) => [r.route, r.contentType, r.body]);
    expect(bodies).toEqual([
      ["POST /device/:id/authorized", "application/json", { authorized: true }],
      ["POST /device/:id/key", "application/json", { keyExpiryDisabled: true }],
      ["POST /device/:id/name", "application/json", { name: "car-headunit" }],
      ["POST /device/:id/tags", "application/json", { tags: [TAG] }],
    ]);
    expect(fake.devices.get("nA")).toMatchObject({ authorized: true, keyExpiryDisabled: true, name: "car-headunit.tail1234.ts.net", tags: [TAG] });
    await api.deleteDevice(oauth, "nA");
    expect(fake.devices.has("nA")).toBe(false);
  });

  it("deleting something already gone is fine; a 404 on another write is an error", async () => {
    const api = newApi();
    await api.deleteDevice(oauth, "nGONE");
    await api.deleteKey(oauth, "kGONE");
    await expect(api.authorize(oauth, "nGONE", true)).rejects.toMatchObject({ status: 404 });
  });

  it("errors carry the status, the message and the request ID, never a secret", async () => {
    const api = newApi();
    const key = fakeSecret("auth");
    fake.fail("GET /tailnet/-/devices", 500, { message: `internal error near ${key}` });
    const err = (await api.listDevices(oauth).catch((e: unknown) => e)) as TsApiError;
    expect(err).toBeInstanceOf(TsApiError);
    expect(err.status).toBe(500);
    expect(err.message).toBe("internal error near tskey-…");
    expect(err.requestId).toBe(fake.calls("GET /tailnet/-/devices")[0]!.requestId);
    for (const status of [403, 429]) {
      fake.fail("GET /tailnet/-/devices", status);
      await expect(api.listDevices(oauth)).rejects.toMatchObject({ status, message: `forced ${status}` });
    }
  });

  it("scopes are the fake's too: a read-only client cannot act", async () => {
    const c = fake.addOAuthClient({ scope: "devices:core:read" });
    fake.addDevice({ nodeId: "nA" });
    const api = newApi();
    const ro: TsCred = { kind: "oauth", clientId: c.clientId, secret: c.secret, tags: [] };
    expect(await api.listDevices(ro)).toHaveLength(1);
    await expect(api.authorize(ro, "nA", true)).rejects.toMatchObject({ status: 403 });
  });

  it("createAuthKey: a single-use, pre-approved, tagged key; getKey has no secret", async () => {
    const api = newApi();
    const key = await api.createAuthKey(oauth, { tags: [TAG], expirySeconds: 3600, description: "segap-mgmt relogin" });
    expect(key.key).toMatch(/^tskey-auth-/);
    expect(fake.calls("POST /tailnet/-/keys")[0]!.body).toEqual({
      capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: [TAG] } } },
      expirySeconds: 3600,
      description: "segap-mgmt relogin",
    });
    const read = await api.getKey(oauth, key.id);
    expect(read).toMatchObject({ id: key.id, invalid: false, capabilities: { devices: { create: { preauthorized: true, tags: [TAG] } } } });
    expect(read).not.toHaveProperty("key");
    await api.createAuthKey(oauth, { tags: [TAG], expirySeconds: 3600, description: "SegAP: test_mint/über" });
    expect((fake.calls("POST /tailnet/-/keys")[1]!.body as { description: string }).description).toBe("SegAP- test-mint--ber");
  });

  it("mintLoginKey: 1 h, then 24 h if the API refuses 1 h with a 400", async () => {
    const api = newApi();
    const one = await mintLoginKey(api, oauth, [TAG], "segap-mgmt relogin");
    expect(one.key).toMatch(/^tskey-auth-/);
    fake.refuse3600 = true;
    const day = await mintLoginKey(api, oauth, [TAG], "segap-mgmt relogin");
    expect(day.key).toMatch(/^tskey-auth-/);
    expect(fake.calls("POST /tailnet/-/keys").map((r) => (r.body as { expirySeconds: number }).expirySeconds)).toEqual([3600, 3600, 86_400]);
    expect(Date.parse(day.expires) - NOW).toBe(86_400_000);
  });

  it("mintLoginKey: other errors are not retried", async () => {
    const api = newApi();
    fake.fail("POST /tailnet/-/keys", 403);
    await expect(mintLoginKey(api, oauth, [TAG], "x")).rejects.toMatchObject({ status: 403 });
    await expect(mintLoginKey(api, oauth, ["tag:other"], "x")).rejects.toMatchObject({ status: 400 });
    // the 400 for tags is retried once with 24 h, then given up
    expect(fake.calls("POST /tailnet/-/keys")).toHaveLength(3);
  });

  it("two concurrent writes run in order", async () => {
    fake.addDevice({ nodeId: "nA" });
    fake.addDevice({ nodeId: "nB" });
    const api = newApi();
    await api.listDevices(oauth); // the token first, so only the writes queue
    const hold = fake.hold("POST /device/:id/authorized");
    const first = api.authorize(oauth, "nA", true);
    const second = api.rename(oauth, "nB", "renamed");
    await hold.reached;
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.calls("POST /device/:id/name")).toHaveLength(0);
    hold.release();
    await Promise.all([first, second]);
    expect(fake.requests.filter((r) => r.route?.startsWith("POST /device")).map((r) => r.route))
      .toEqual(["POST /device/:id/authorized", "POST /device/:id/name"]);
  });

  it("a failed write does not block the next one", async () => {
    fake.addDevice({ nodeId: "nA" });
    const api = newApi();
    fake.fail("POST /device/:id/key", 500);
    await expect(api.setKeyExpiryDisabled(oauth, "nA", true)).rejects.toMatchObject({ status: 500 });
    await api.setKeyExpiryDisabled(oauth, "nA", true);
    expect(fake.devices.get("nA")!.keyExpiryDisabled).toBe(true);
  });

  it("no answer: status 0 with the reason", async () => {
    const api = newApi({ timeoutMs: 300 });
    const hold = fake.hold("GET /tailnet/-/devices");
    await expect(api.listDevices(oauth)).rejects.toMatchObject({ status: 0, message: "the Tailscale API did not answer within 0.3 s", requestId: null });
    hold.release();
    const closed = new TailscaleApi({ baseUrl: "http://127.0.0.1:1", timeoutMs: 2000 });
    await expect(closed.listDevices({ kind: "token", token: "t" })).rejects.toMatchObject({ status: 0, message: expect.stringMatching(/^could not reach the Tailscale API/) });
  });

  it("a connection that could not be opened is tried once more, after a short pause: nothing was sent", async () => {
    const tries: string[] = [];
    /** fetch, but the first [n] connections fail before anything is sent, as a refused one or a local port clash does. */
    const connectFails = (code: string, n = 1): typeof fetch => async (input, init) => {
      tries.push(`${init?.method} ${new URL(String(input)).pathname}`);
      if (tries.length <= n) {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${code} 127.0.0.1:1`), { code, syscall: "connect" }) });
      }
      return fetch(input, init);
    };
    // the token exchange of a credential being checked
    const t0 = Date.now();
    const api = new TailscaleApi({ baseUrl: fake.url, now: () => clock, fetchImpl: connectFails("EADDRINUSE") });
    expect((await api.exchange(oauth)).scopes).toEqual(["devices:core", "auth_keys"]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(CONNECT_RETRY_MS - 20);
    expect(tries).toEqual(["POST /api/v2/oauth/token", "POST /api/v2/oauth/token"]);
    expect(fake.exchanges).toBe(1);
    // also a request that must not run twice: the first one never left
    tries.length = 0;
    fake.addToken("tok-connect");
    const token: TsCred = { kind: "token", token: "tok-connect" };
    const minting = new TailscaleApi({ baseUrl: fake.url, now: () => clock, fetchImpl: connectFails("ECONNREFUSED") });
    await minting.createAuthKey(token, { tags: [], expirySeconds: 3600, description: "x" });
    expect(tries).toEqual(["POST /api/v2/tailnet/-/keys", "POST /api/v2/tailnet/-/keys"]);
    expect(fake.keys.size).toBe(1);
    // only once more
    tries.length = 0;
    const down = new TailscaleApi({ baseUrl: fake.url, now: () => clock, fetchImpl: connectFails("ECONNREFUSED", 5) });
    await expect(down.listDevices(token)).rejects.toMatchObject({ status: 0, message: "could not reach the Tailscale API (ECONNREFUSED)" });
    expect(tries).toHaveLength(2);
    // and the same with a real refused connection (a port that was just free)
    const { fetchablePort } = await import("./fakes/ports.js");
    const port = await fetchablePort();
    let real = 0;
    const closed = new TailscaleApi({ baseUrl: `http://127.0.0.1:${port}`, fetchImpl: (input, init) => (real++, fetch(input, init)) });
    await expect(closed.listDevices(token)).rejects.toMatchObject({ status: 0, message: "could not reach the Tailscale API (ECONNREFUSED)" });
    expect(real).toBe(2);
  });

  it("a request that may have reached the API is not tried again", async () => {
    let n = 0;
    const fails = (cause: object): typeof fetch => async () => {
      n += 1;
      throw new TypeError("fetch failed", { cause });
    };
    const token: TsCred = { kind: "token", token: "t" };
    for (const cause of [
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }),
      Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    ]) {
      n = 0;
      const api = new TailscaleApi({ baseUrl: "http://fake.invalid", fetchImpl: fails(cause) });
      await expect(api.createAuthKey(token, { tags: [], expirySeconds: 3600, description: "x" })).rejects.toMatchObject({ status: 0 });
      expect(n).toBe(1);
    }
    // nor one that ran out of time
    n = 0;
    const slow = new TailscaleApi({
      baseUrl: "http://fake.invalid", timeoutMs: 100,
      fetchImpl: (_input, init) => new Promise((_ok, fail) => {
        n += 1;
        init!.signal!.addEventListener("abort", () => fail(Object.assign(new Error("aborted"), { name: "TimeoutError" })));
      }),
    });
    await expect(slow.listDevices(token)).rejects.toMatchObject({ status: 0, message: "the Tailscale API did not answer within 0.1 s" });
    expect(n).toBe(1);
  });

  it("an answer that is not what the API sends is an error, never an empty list or a removed machine", async () => {
    const respond = (body: string, status = 200): typeof fetch => async () => new Response(body, { status, headers: { "Content-Type": "application/json" } });
    const token: TsCred = { kind: "token", token: "t" };
    await expect(new TailscaleApi({ fetchImpl: respond("") }).listDevices(token)).rejects.toMatchObject({ status: 0 });
    await expect(new TailscaleApi({ fetchImpl: respond("<html>") }).listDevices(token)).rejects.toMatchObject({ status: 0, message: expect.stringMatching(/not JSON/) });
    await expect(new TailscaleApi({ fetchImpl: respond("") }).getDevice(token, "nA")).rejects.toMatchObject({ status: 0 });
    await expect(new TailscaleApi({ fetchImpl: respond("{}") }).getKey(token, "k")).rejects.toMatchObject({ status: 0 });
    await expect(new TailscaleApi({ fetchImpl: respond("{}") }).createAuthKey(token, { tags: [], expirySeconds: 60, description: "" })).rejects.toMatchObject({ status: 0 });
    await expect(new TailscaleApi({ fetchImpl: respond("oops", 502) }).listDevices(token)).rejects.toMatchObject({ status: 502, message: "HTTP 502" });
    const noToken = new TailscaleApi({ fetchImpl: respond(JSON.stringify({ token_type: "Bearer" })) });
    await expect(noToken.exchange(oauth)).rejects.toMatchObject({ status: 0, stage: "exchange" });
  });

  it("mintLoginKey revokes a key that came back without its secret", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(`${init?.method} ${String(input)}`);
      return init?.method === "POST"
        ? new Response(JSON.stringify({ id: "kNOSECRET", expires: iso(HOUR) }), { status: 200 })
        : new Response("", { status: 200 });
    };
    const api = new TailscaleApi({ baseUrl: "http://fake.invalid", fetchImpl });
    await expect(mintLoginKey(api, { kind: "token", token: "t" }, [], "x")).rejects.toMatchObject({ status: 0 });
    expect(calls).toEqual(["POST http://fake.invalid/api/v2/tailnet/-/keys", "DELETE http://fake.invalid/api/v2/tailnet/-/keys/kNOSECRET"]);
  });
});

describe("TailscaleApi: redirects and stalled answers", () => {
  it("never follows a redirect: neither the OAuth form nor a token is sent anywhere else", async () => {
    const seen: string[] = [];
    const other = http.createServer((q, res) => {
      seen.push(q.url ?? "");
      q.resume();
      res.end("{}");
    });
    const otherPort = await listenFetchable(other);
    const api0 = http.createServer((q, res) => {
      q.resume();
      res.writeHead(307, { location: `http://localhost:${otherPort}${q.url ?? ""}` });
      res.end();
    });
    const port = await listenFetchable(api0);
    try {
      const api = new TailscaleApi({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 2000 });
      await expect(api.exchange({ kind: "oauth", clientId: "kX", secret: fakeSecret("client"), tags: [TAG] }))
        .rejects.toMatchObject({ status: 0, stage: "exchange" });
      const e = await api.listDevices({ kind: "token", token: fakeSecret("api") }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(TsApiError);
      expect(seen).toEqual([]);
    } finally {
      other.close();
      api0.close();
    }
  });

  it("an answer whose body stalls past the time limit is a TsApiError (status 0), not a raw timeout", async () => {
    const srv = http.createServer((_q, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"devices":[');
    });
    const port = await listenFetchable(srv);
    try {
      const api = new TailscaleApi({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 300 });
      const e = await api.listDevices({ kind: "token", token: fakeSecret("api") }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(TsApiError);
      expect(e).toMatchObject({ status: 0, message: "the Tailscale API did not finish its answer in time" });
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });
});

describe("apiAbility with a secret that cannot be decrypted", () => {
  it("can do nothing", () => {
    const row = newTsRow({ api_kind: "oauth", api_scopes: ["devices:core", "auth_keys"], api_tags: [TAG], api_unusable: true });
    expect(apiAbility(row, NOW)).toMatchObject({ configured: true, canRead: false, canAct: false, canMint: false, canReadKeys: false });
    expect(apiAbility({ ...row, api_unusable: false }, NOW)).toMatchObject({ canRead: true, canAct: true, canMint: true });
  });
});
