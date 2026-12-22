/* Admin → Tailscale: how states, expiry, phone matches and paths read (format.ts). */
import { SECRET_MASK, TS_STATES, type TsCredentials, type TsDevice } from "@segap/shared";
import { describe, expect, it } from "vitest";
import { DASH } from "../../../lib/format";
import { causeText, deviceOrder, dnsSuffix, expiryColor, expiryText, firstIp, lastSeenText, matchText, misplacedKey, pathText, stateBadge, storedKeyUsable } from "./format";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const DAY = 86_400_000;
const at = (ms: number) => new Date(NOW + ms).toISOString();

const dev = (over: Partial<TsDevice>): TsDevice => ({
  nodeId: "n1",
  name: "m",
  fqdn: null,
  hostname: "m",
  os: null,
  ips: [],
  online: true,
  lastSeen: null,
  createdAt: null,
  authorized: true,
  keyExpiry: null,
  keyExpiryOriginal: null,
  keyExpiryDisabled: false,
  expired: false,
  tags: [],
  owner: null,
  external: false,
  ephemeral: false,
  clientVersion: null,
  updateAvailable: null,
  isSelf: false,
  isYou: false,
  path: null,
  phone: null,
  phoneCandidates: [],
  ...over,
});

describe("Tailscale formatting", () => {
  it("labels every state with the plan's badge", () => {
    for (const s of TS_STATES) expect(stateBadge(s).label).not.toBe("");
    expect(stateBadge("Running")).toEqual({ label: "Connected", color: "teal" });
    expect(stateBadge("NeedsLogin")).toEqual({ label: "Needs login", color: "orange" });
    expect(stateBadge("NeedsMachineAuth")).toEqual({ label: "Waiting for approval", color: "yellow" });
    expect(stateBadge("NoState").label).toBe("Starting");
    expect(stateBadge("Stopped")).toEqual({ label: "Turned off", color: "red" });
    expect(stateBadge("unavailable")).toEqual({ label: "Not answering", color: "gray" });
    expect(stateBadge("not_configured")).toEqual({ label: "Not set up", color: "gray" });
  });

  it("says why the server is logged out", () => {
    expect(causeText("removed")).toBe("Its machine was removed in the Tailscale admin console.");
    expect(causeText("unknown")).toMatch(/log it in by hand/);
    expect(causeText(null)).toBeNull();
  });

  it("reads key expiry as Off, a date, or Expired, colored by how soon", () => {
    expect(expiryText(at(DAY), true, NOW)).toBe("Off");
    expect(expiryText(null, false, NOW)).toBe(DASH);
    expect(expiryText(at(-DAY), false, NOW)).toBe("Expired");
    expect(expiryText(at(30 * DAY), false, NOW)).not.toBe("Expired");
    expect(expiryColor("soon")).toBe("yellow.8");
    expect(expiryColor("urgent")).toBe("red");
    expect(expiryColor("expired")).toBe("red");
    expect(expiryColor("ok")).toBeUndefined();
  });

  it("reads last seen", () => {
    expect(lastSeenText({ online: true, lastSeen: null }, NOW)).toBe("online");
    expect(lastSeenText({ online: false, lastSeen: null }, NOW)).toBe("Never seen");
    expect(lastSeenText({ online: false, lastSeen: at(-3 * 3_600_000) }, NOW)).toBe("3 h ago");
  });

  it("words phone matches; an ambiguous one and a removed phone link nowhere", () => {
    const phone = { deviceId: "d1", name: "Field S10", online: true, deleted: false, network: null };
    expect(matchText(dev({ phone: { ...phone, match: "node" } }))).toEqual({ text: "Field S10", deviceId: "d1", tooltip: "Matched by its tailnet machine", dimmed: false });
    expect(matchText(dev({ phone: { ...phone, match: "ip" } })).tooltip).toBe("Matched by its Tailscale IP");
    expect(matchText(dev({ phone: { ...phone, match: "network", network: "Car Wi-Fi" } })).text).toBe("Network 'Car Wi-Fi' on Field S10");
    expect(matchText(dev({ phone: { ...phone, match: "node", deleted: true } }))).toMatchObject({ text: "Field S10 (removed)", deviceId: null, dimmed: true });
    const amb = matchText(
      dev({
        phoneCandidates: [
          { deviceId: "d1", name: "Field S10", network: "Guest" },
          { deviceId: "d2", name: "Spare A52", network: "Guest" },
        ],
      }),
    );
    expect(amb).toMatchObject({ text: "Network 'Guest' on one of: Field S10, Spare A52", deviceId: null });
    expect(matchText(dev({})).text).toBe(DASH);
  });

  it("reads this server's connection to a machine", () => {
    expect(pathText(dev({ path: { kind: "direct", via: null } }))).toBe("Direct");
    expect(pathText(dev({ path: { kind: "peer-relay", via: "100.64.0.9:41641" } }))).toBe("Peer relay");
    expect(pathText(dev({ path: { kind: "derp", via: "fra" } }))).toBe("Relay (fra)");
    expect(pathText(dev({ path: null }))).toBe("Idle");
    expect(pathText(dev({ path: null, online: false }))).toBe(DASH);
    expect(pathText(dev({ isSelf: true, path: { kind: "direct", via: null } }))).toBe(DASH);
  });

  it("picks the first IPv4 and the tailnet's DNS suffix", () => {
    expect(firstIp(["fd7a:115c:a1e0::1", "100.64.0.1"])).toBe("100.64.0.1");
    expect(firstIp(["fd7a:115c:a1e0::1"])).toBe("fd7a:115c:a1e0::1");
    expect(firstIp([])).toBeNull();
    expect(dnsSuffix("segap-mgmt.tail0e1d2c.ts.net.")).toBe("tail0e1d2c.ts.net");
    expect(dnsSuffix("segap-mgmt")).toBeNull();
    expect(dnsSuffix(null)).toBeNull();
  });

  it("uses a stored key only while it was not refused and has not expired", () => {
    const key = {
      keyId: "k1",
      key: SECRET_MASK,
      expiresAt: at(10 * DAY),
      reusable: true,
      ephemeral: false,
      preauthorized: true,
      tags: ["tag:segap-mgmt"],
      savedAt: at(-DAY),
      savedBy: "admin",
      lastUsedAt: null,
      lastResult: null,
      failed: false,
      warnings: [],
    } satisfies TsCredentials["authKey"];
    const creds = (k: TsCredentials["authKey"]): TsCredentials => ({ api: null, authKey: k, settings: { autoRelogin: true, reclaimName: true, nodeTag: null },
      nodeKeys: { tag: null, source: null, canMint: false, reason: null } });
    expect(storedKeyUsable(creds(key), NOW)).toBe(true);
    expect(storedKeyUsable(creds({ ...key, expiresAt: null }), NOW)).toBe(true);
    expect(storedKeyUsable(creds({ ...key, failed: true }), NOW)).toBe(false);
    expect(storedKeyUsable(creds({ ...key, expiresAt: at(-1) }), NOW)).toBe(false);
    expect(storedKeyUsable(creds(null), NOW)).toBe(false);
    expect(storedKeyUsable(undefined, NOW)).toBe(false);
  });

  it("orders machines waiting for approval first, then online ones, then by name", () => {
    const list = [
      dev({ nodeId: "a", name: "zeta", online: false }),
      dev({ nodeId: "b", name: "beta" }),
      dev({ nodeId: "c", name: "new-2", authorized: false, online: false }),
      dev({ nodeId: "d", name: "alpha" }),
      dev({ nodeId: "e", name: "new-10", authorized: false }),
    ];
    expect(deviceOrder(list).map((d) => d.name)).toEqual(["new-2", "new-10", "alpha", "beta", "zeta"]);
  });
});

describe("misplacedKey", () => {
  const key = (kind: string) => ["tskey", kind, "kX1CNTRL", "Q7".repeat(12)].join("-");
  it("says what a key of another kind is, and where it goes", () => {
    expect(misplacedKey(key("api"), "auth")).toBe("This is an API access token (tskey-api-…). Add it under Tailscale API access → Add API access… → Access token.");
    expect(misplacedKey(key("client"), "auth")).toBe("This is an OAuth client secret (tskey-client-…). Add it under Tailscale API access → Add API access… → OAuth client.");
    expect(misplacedKey(key("api"), "client")).toBe("This is an API access token (tskey-api-…). Choose Access token above.");
    expect(misplacedKey(key("auth"), "client")).toBe("This is an auth key (tskey-auth-…). Store it under Stored auth key.");
    expect(misplacedKey(key("client"), "api")).toBe("This is an OAuth client secret (tskey-client-…). Choose OAuth client above.");
    expect(misplacedKey(`  ${key("auth")} `, "api")).toBe("This is an auth key (tskey-auth-…). Store it under Stored auth key.");
  });
  it("is null for the field's own kind and for anything else", () => {
    for (const k of ["auth", "client", "api"] as const) expect(misplacedKey(key(k), k)).toBeNull();
    for (const v of ["", "tskey-", "tskey-other-x-y", "nonsense", "TSKEY-API-x-y"]) expect(misplacedKey(v, "auth")).toBeNull();
  });
});
