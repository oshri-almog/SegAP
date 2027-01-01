/*
 * Admin → Tailscale in the demo: this server connected to a fictional tailnet (example.org), fifteen machines
 * (phones matched to enrolled phones, laptops, servers, one waiting for approval, an expired key, a key that
 * expires soon, one shared in from another tailnet; SegAP's own machines: a router node to rename, a network node named
 * right, a stale one, an old one of the demo account), API access through an OAuth client (which may also write the
 * tailnet policy file), and that policy file with the access policy's SegAP block.
 */
import { SECRET_MASK, type TsCredentials, type TsDevice, type TsDevicesResponse, type TsStatus } from "@segap/shared";
import { DEVICE_P4, PHONE_CAR, PHONE_FIELD, PHONE_SPARE, PHONE_VAN, ROUTER_DEPOT, type World } from "./world";

export const TAILNET_SUFFIX = "tail0e1d2c.ts.net";
const HOUR = 3_600_000;
const DAY = 86_400_000;

export interface Tailnet {
  status: TsStatus;
  devices: TsDevice[];
  credentials: TsCredentials;
  /** The tailnet policy file (HuJSON), with the access policy's SegAP block in its grants. */
  policyFile: string;
}

/**
 * The demo tailnet's policy file, made up: a group, the tags' owners, its own grants, and the SegAP block (as the
 * access policy's revision 2 wrote it; demo/policy.ts writes it again on Apply).
 */
export const DEMO_POLICY_FILE = `{
	// The demo tailnet's access policy (fictional).
	"groups": {
		"group:ops": ["demo@example.org", "olga@example.org"],
	},
	"tagOwners": {
		"tag:segap-mgmt": ["autogroup:admin"],
		"tag:segap-node": ["tag:segap-mgmt"],
		"tag:infra":      ["autogroup:admin"],
		"tag:exit":       ["autogroup:admin"],
		"tag:ci":         ["autogroup:admin"],
	},
	"grants": [
		// >>> SegAP access policy rev 2 (managed by the SegAP server: changes here are replaced)
		{"src":["group:ops"],"dst":["10.192.9.0/24"],"ip":["tcp:554","tcp:80"]}, // Ops reach the depot cameras
		// <<< SegAP access policy
		{"src": ["autogroup:member"], "dst": ["autogroup:self"], "ip": ["*"]},
		{"src": ["group:ops"], "dst": ["tag:infra", "tag:segap-node", "tag:segap-mgmt"], "ip": ["*"]},
		{"src": ["tag:ci"], "dst": ["tag:infra"], "ip": ["tcp:22"]},
	],
}
`;

export function createTailnet(w: World, now = w.t0): Tailnet {
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const later = (ms: number) => new Date(now + ms).toISOString();
  const machine = (over: Partial<TsDevice> & Pick<TsDevice, "nodeId" | "name">): TsDevice => ({
    fqdn: `${over.name}.${TAILNET_SUFFIX}.`,
    hostname: over.name,
    os: "linux",
    ips: [],
    online: true,
    lastSeen: null,
    createdAt: iso(40 * DAY),
    authorized: true,
    keyExpiry: later(140 * DAY),
    keyExpiryOriginal: later(140 * DAY),
    keyExpiryDisabled: false,
    expired: false,
    tags: [],
    owner: "demo@example.org",
    external: false,
    ephemeral: false,
    clientVersion: "1.90.6",
    updateAvailable: false,
    isSelf: false,
    isYou: false,
    path: { kind: "direct", via: null },
    phone: null,
    phoneCandidates: [],
    ...over,
  });
  const v6 = (n: number) => `fd7a:115c:a1e0::${n.toString(16)}`;

  const status: TsStatus = {
    state: "Running",
    checkedAt: iso(2000),
    version: "1.90.6",
    unavailable: null,
    loginUrl: null,
    self: {
      nodeId: "nSelf1CNTRL",
      machineName: "segap-mgmt",
      dnsName: `segap-mgmt.${TAILNET_SUFFIX}.`,
      hostName: "segap-mgmt",
      httpsUrl: `https://segap-mgmt.${TAILNET_SUFFIX}`,
      ips: ["100.64.0.1", v6(1)],
      keyExpiry: null,
      keyExpiryDisabled: true,
      online: true,
      tags: ["tag:segap-mgmt"],
      createdAt: iso(40 * DAY),
    },
    tailnet: "example.org",
    health: [],
    restartLoop: false,
    publicUrl: `https://segap-mgmt.${TAILNET_SUFFIX}`,
    publicUrlMatches: true,
    api: { configured: true, canRead: true, canAct: true, canMint: true, tags: ["tag:segap-mgmt"] },
    selfTagged: true,
    deauthorized: false,
    reclaim: null,
    relogin: { enabled: true, paused: null, method: "oauth", cause: null, lastAttemptAt: iso(9 * DAY), lastResult: "logged in with a key from the OAuth client", nextAttemptAt: null, blocked: null, holdUntil: null },
  };

  const phone = (id: string) => w.phones.find((p) => p.id === id)!;
  const ph = (id: string, match: "node" | "ip" | "network", network: string | null = null) => {
    const p = phone(id);
    return { deviceId: p.id, name: p.name, online: p.online, deleted: false, match, network };
  };

  const devices: TsDevice[] = [
    machine({ nodeId: "nSelf1CNTRL", name: "segap-mgmt", ips: ["100.64.0.1", v6(1)], keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: true, tags: ["tag:segap-mgmt"], owner: null, isSelf: true, path: null, createdAt: iso(40 * DAY) }),
    machine({ nodeId: "nField1CNTRL", name: "field-s10", hostname: "SM-G973F", os: "android", ips: ["100.64.0.10", v6(10)], phone: ph(PHONE_FIELD, "node"), createdAt: iso(38 * DAY) }),
    machine({ nodeId: "nVan1CNTRL", name: "van-tab-s8", hostname: "SM-X906B", os: "android", ips: ["100.64.0.11", v6(11)], path: { kind: "derp", via: "ams" }, phone: ph(PHONE_VAN, "node"), createdAt: iso(21 * DAY) }),
    machine({ nodeId: "nCar1CNTRL", name: "car-headunit", hostname: "T10-Pro", os: "android", ips: ["100.64.0.12", v6(12)], clientVersion: "1.88.3", updateAvailable: true, phone: ph(PHONE_CAR, "ip"), createdAt: iso(12 * DAY) }),
    machine({ nodeId: "nDepot1CNTRL", name: "depot-router", hostname: "GL-MT1300", os: "linux", ips: ["100.64.0.14", v6(14)], tags: ["tag:segap-node"], owner: null, keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: true, phone: ph(ROUTER_DEPOT, "node"), createdAt: iso(9 * DAY) }),
    machine({ nodeId: "nP41CNTRL", name: "segap-workshop-p4-0109", hostname: "segap-workshop-p4-0109", os: "linux", ips: ["100.64.0.15", v6(15)], tags: ["tag:segap-node"], owner: null, keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: true, phone: ph(DEVICE_P4, "node"), createdAt: iso(2 * DAY) }),
    // SegAP's names (NODE-NAMING.md): the depot router's own node still has its old name (renamed at the next tidy)
    machine({ nodeId: "nDepotNet1CNTRL", name: "segap-depot-router-0e5e-cameras", hostname: "segap-depot-router-0e5e-cameras", os: "linux", ips: ["100.64.0.21", v6(21)], tags: ["tag:segap-node"], owner: null, keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: true, path: { kind: "direct", via: null }, phone: ph(ROUTER_DEPOT, "network", "Cameras"), createdAt: iso(2 * DAY) }),
    // the Staff network's node from when Staff shared its subnet: no device uses it, offline for three days
    machine({ nodeId: "nDepotNet2CNTRL", name: "segap-depot-router-0e5e-staff", hostname: "segap-depot-router-0e5e-staff", os: "linux", ips: ["100.64.0.22", v6(22)], tags: ["tag:segap-node"], owner: null, online: false, lastSeen: iso(3 * DAY), keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: true, path: null, createdAt: iso(8 * DAY) }),
    // an old network node of the demo account (before phones joined with SegAP's tagged keys)
    machine({ nodeId: "nFieldNet1CNTRL", name: "segap-field-crew", hostname: "segap-field-crew", os: "android", ips: ["100.64.0.20", v6(20)], path: { kind: "peer-relay", via: "field-s10" }, phone: ph(PHONE_FIELD, "network", "Crew"), createdAt: iso(6 * DAY) }),
    machine({ nodeId: "nLaptop1CNTRL", name: "demo-laptop", hostname: "DEMO-LAPTOP", os: "windows", ips: ["100.64.0.30", v6(30)], isYou: true, createdAt: iso(39 * DAY) }),
    machine({ nodeId: "nMac1CNTRL", name: "olga-macbook", hostname: "Olgas-MacBook-Air", os: "macOS", ips: ["100.64.0.31", v6(31)], owner: "olga@example.org", online: false, lastSeen: iso(5 * HOUR), keyExpiry: later(9 * DAY), keyExpiryOriginal: later(9 * DAY), createdAt: iso(171 * DAY) }),
    machine({ nodeId: "nPhone2CNTRL", name: "olga-iphone", hostname: "Olgas-iPhone", os: "iOS", ips: ["100.64.0.32", v6(32)], owner: "olga@example.org", path: { kind: "derp", via: "fra" }, createdAt: iso(30 * DAY) }),
    machine({ nodeId: "nLaptop7CNTRL", name: "ops-laptop-new", hostname: "OPS-LAPTOP-NEW", os: "windows", ips: ["100.64.0.33", v6(33)], owner: "victor@example.org", createdAt: iso(20 * HOUR), clientVersion: "1.90.6" }),
    machine({ nodeId: "nPending1CNTRL", name: "victor-thinkpad", hostname: "victor-thinkpad", os: "linux", ips: ["100.64.0.34", v6(34)], owner: "victor@example.org", authorized: false, createdAt: iso(14 * 60_000), path: null }),
    machine({ nodeId: "nPi1CNTRL", name: "depot-pi", hostname: "depot-pi", os: "linux", ips: ["100.64.0.40", v6(40)], tags: ["tag:infra"], owner: null, keyExpiry: null, keyExpiryOriginal: later(80 * DAY), keyExpiryDisabled: true, clientVersion: "1.86.2", updateAvailable: true, createdAt: iso(95 * DAY) }),
    machine({ nodeId: "nExit1CNTRL", name: "exit-ams", hostname: "exit-ams", os: "linux", ips: ["100.64.0.41", v6(41)], tags: ["tag:exit"], owner: null, keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: true, createdAt: iso(200 * DAY) }),
    machine({ nodeId: "nNas1CNTRL", name: "backup-nas", hostname: "backup-nas", os: "linux", ips: ["100.64.0.42", v6(42)], online: false, lastSeen: iso(16 * DAY), expired: true, keyExpiry: iso(16 * DAY), keyExpiryOriginal: iso(16 * DAY), path: null, createdAt: iso(196 * DAY) }),
    machine({ nodeId: "nCi1CNTRL", name: "ci-runner-7f3a", hostname: "ci-runner-7f3a", os: "linux", ips: ["100.64.0.50", v6(50)], tags: ["tag:ci"], owner: null, ephemeral: true, keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: true, createdAt: iso(40 * 60_000) }),
    machine({ nodeId: "nShared1CNTRL", name: "partner-gateway", fqdn: "partner-gateway.tail9f8e7d.ts.net.", hostname: "partner-gateway", os: "linux", ips: ["100.101.7.9"], owner: "ops@partner.example", external: true, keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: null, clientVersion: null, updateAvailable: null, createdAt: null, path: { kind: "derp", via: "lhr" } }),
  ];

  const credentials: TsCredentials = {
    api: {
      kind: "oauth",
      id: "kOauth1CNTRL",
      secret: SECRET_MASK,
      scopes: ["devices:core", "auth_keys", "policy_file"],
      // tag:segap-node: the router nodes' own tag (never the server's)
      tags: ["tag:segap-mgmt", "tag:segap-node"],
      expiresAt: null,
      savedAt: iso(30 * DAY),
      savedBy: "demo",
      lastOkAt: iso(60_000),
      lastError: null,
      canRead: true,
      canAct: true,
      canMint: true,
      canReadKeys: true,
      canReadPolicy: true,
      canWritePolicy: true,
    },
    authKey: null,
    settings: { autoRelogin: true, reclaimName: true, nodeTag: null },
    nodeKeys: { tag: "tag:segap-node", source: "default", canMint: true, reason: null },
  };

  return { status, devices, credentials, policyFile: DEMO_POLICY_FILE };
}

/** GET /tailscale/devices: the machines, with the enrolled phone not on the tailnet. */
export function tailnetDevices(w: World, t: Tailnet): TsDevicesResponse {
  const now = Date.now();
  // phones that went on or off line since: their match follows
  for (const d of t.devices) {
    if (d.phone) {
      const p = w.phones.find((x) => x.id === d.phone!.deviceId);
      if (p) d.phone = { ...d.phone, name: p.name, online: p.online };
    }
  }
  const spare = w.phones.find((p) => p.id === PHONE_SPARE);
  return {
    source: "api",
    fetchedAt: new Date(now - 4000).toISOString(),
    devices: t.devices.map((d) => ({ ...d })),
    apiError: null,
    selfKnown: true,
    unmatchedPhones: spare ? [{ deviceId: spare.id, name: spare.name, online: spare.online, tailnetIp: null }] : [],
  };
}

export function tailnetStatus(t: Tailnet): TsStatus {
  return { ...t.status, checkedAt: new Date(Date.now() - 2000).toISOString() };
}
