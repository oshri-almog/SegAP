/*
 * The agent protocol's P5 additions (shared/src/protocol.ts, PROTOCOL.md "Routers"): optional fields only, so the
 * Android app's messages parse as before, and a router's (segapd) parse with its own parts.
 */
import { describe, expect, it } from "vitest";
import { agentMessageSchema, enrollRequestSchema, helloSchema, ROUTER_CAPS, statusSnapshotSchema, telBatchSchema, telSchema,
  tsNodeResultSchema } from "@segap/shared";
import { HttpError } from "../src/http.js";
import { nodeKeyAbility, newTsRow } from "../src/tailscale/logic.js";
import { cleanAgentError } from "../src/tsnodes.js";

const phoneTel = {
  t: "tel", time: 1765300060000, seq: 42, watch: false,
  phone: {
    configRev: "9f2c", engine: { state: "RUNNING", backend: "ROOT", profileId: "p1", ssid: "WH", channel: 1 },
    clients: [{ mac: "AA:BB:CC:DD:EE:FF", groupId: "g1", ip: "192.168.44.23", rssi: -52 }],
    battery: { pct: 87, charging: true, tempC: 31.2 },
    location: { lat: 32.1, lon: 34.8, accM: 12, altM: 40, time: 1765300055000 },
  },
  rc32: [],
};

const routerTel = {
  ...phoneTel,
  phone: {
    ...phoneTel.phone,
    engine: { state: "RUNNING", backend: "segapd", profileId: "p1", ssid: "DepotNet", channel: 6 },
    battery: null,
    location: { lat: 32.0861, lon: 34.7795, source: "fixed" },
  },
  router: {
    uptimeS: 86400, memAvailMB: 142, flashFreeKB: 3112, storage: { path: "/mnt/sda1", freeMB: 28904 },
    radios: [{ name: "radio0", band: "2g", channel: 6, sharedWithUplink: false, up: true }, { name: "radio1", band: "5g", channel: 36, sharedWithUplink: true }],
    warnings: ["Guest: its devices are not kept apart"],
  },
  uplinks: [{ name: "wan", device: "eth0.2", up: true, gateway: "192.168.1.1", metric: 10, internet: true }, { name: "wwan", up: false }],
  ts: [{ group: "g2", state: "NeedsLogin", hostname: "segap-guests", ip: null, authUrl: "https://login.tailscale.com/a/abc",
    exit: { ip: "100.64.0.9", name: "exit-1", online: true, active: false }, subnet: { cidr: "192.168.45.0/24", approved: false }, version: "1.106.6" }],
};

describe("protocol P5: routers", () => {
  it("enrolls a phone as before and a router with its platform, OS and architecture", () => {
    const phone = enrollRequestSchema.parse({ code: "K7Q2-M9XD-4H", device: { name: "Field S10", model: "SM-G973F", android: "12", appVersion: "1.5", appCode: 6, root: true } });
    expect(phone.device.platform).toBeUndefined();
    const router = enrollRequestSchema.parse({ code: "K7Q2-M9XD-4H", device: { name: "Depot router", model: "GL.iNet GL-MT1300", appVersion: "0.5.0", appCode: 0,
      platform: "openwrt", os: "OpenWrt 22.03.4 r20123 / GL 4.3.31", arch: "mipsel_24kc" } });
    expect(router.device).toMatchObject({ platform: "openwrt", os: "OpenWrt 22.03.4 r20123 / GL 4.3.31", arch: "mipsel_24kc" });
    expect(router.device.android).toBeUndefined();
    expect(enrollRequestSchema.safeParse({ code: "K7Q2-M9XD-4H", device: { platform: "ios" } }).success).toBe(false);
    expect(enrollRequestSchema.safeParse({ code: "K7Q2-M9XD-4H", device: { platform: "openwrt", os: "x".repeat(121) } }).success).toBe(false);
  });

  it("takes a router's hello with its caps and platform fields", () => {
    const h = helloSchema.parse({ t: "hello", proto: 1, app: { version: "0.5.0", code: 0 },
      device: { model: "GL.iNet GL-MT1300", name: "Depot router", platform: "openwrt", os: "OpenWrt 22.03.4", arch: "mipsel_24kc" },
      caps: ["config", "hotspot", "watch", ...ROUTER_CAPS], configRev: "ab12" });
    expect(h.device.platform).toBe("openwrt");
    expect(h.caps).toContain("tailscale-nodes");
    // the app's hello is unchanged
    expect(helloSchema.parse({ t: "hello", proto: 1, app: { version: "1.5" } }).device).toEqual({});
  });

  it("parses a phone's tel unchanged: no router parts appear", () => {
    const t = telSchema.parse(phoneTel);
    expect(t.router).toBeUndefined();
    expect(t.uplinks).toBeUndefined();
    expect(t.ts).toBeUndefined();
    expect(t.phone.battery?.pct).toBe(87);
  });

  it("parses a router's tel: no battery, a fixed position, the router, its uplinks and Tailscale nodes", () => {
    const t = telSchema.parse(routerTel);
    expect(t.phone.battery).toBeNull();
    expect(t.phone.location).toMatchObject({ lat: 32.0861, lon: 34.7795, source: "fixed" });
    expect(t.router?.radios).toHaveLength(2);
    expect(t.router?.storage).toEqual({ path: "/mnt/sda1", freeMB: 28904 });
    expect(t.router?.warnings).toEqual(["Guest: its devices are not kept apart"]);
    expect(t.uplinks?.map((u) => u.name)).toEqual(["wan", "wwan"]);
    expect(t.ts?.[0]).toMatchObject({ group: "g2", state: "NeedsLogin", subnet: { cidr: "192.168.45.0/24", approved: false } });
    // as status.get's answer and buffered in tel.batch too
    expect(statusSnapshotSchema.parse({ ...routerTel, t: undefined, seq: undefined }).ts).toHaveLength(1);
    expect(telBatchSchema.parse({ t: "tel.batch", items: [{ ...routerTel, t: undefined }] }).items[0]!.uplinks).toHaveLength(2);
  });

  it("drops unknown keys and refuses a malformed router part", () => {
    const t = agentMessageSchema.parse({ ...routerTel, router: { ...routerTel.router, future: 1 } });
    expect(t.t === "tel" && "future" in (t.router ?? {})).toBe(false);
    expect(telSchema.safeParse({ ...routerTel, uplinks: [{ name: "wan" }] }).success).toBe(false);
    expect(telSchema.safeParse({ ...routerTel, ts: [{ state: "Running" }] }).success).toBe(false);
  });

  it("reads ts.authkey and ts.logout answers, with or without a state", () => {
    expect(tsNodeResultSchema.parse({ state: "Running" }).state).toBe("Running");
    expect(tsNodeResultSchema.parse({}).state).toBeUndefined();
  });
});

describe("a device's error for a ts.* op", () => {
  it("is passed on redacted, with only problem strings or the agent's code as details", () => {
    const key = "tskey-auth-kAbC123CNTRL-0123456789abcdef";
    const e = cleanAgentError(new HttpError(502, "device_error", `tailscale up --authkey=${key} failed`,
      { agentCode: "failed", details: { key, url: "https://login.tailscale.com/a/abcdef" } })) as HttpError;
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(502);
    expect(e.message).not.toContain(key);
    expect(e.details).toEqual({ agentCode: "failed" });
    const list = cleanAgentError(new HttpError(400, "invalid", "refused", [`bad ${key}`, 7, "no node"])) as HttpError;
    expect(list.details).toEqual(["bad tskey-…", "no node"]);
    expect((cleanAgentError(new HttpError(504, "device_timeout", "no answer", { other: key })) as HttpError).details).toBeUndefined();
  });
});

describe("login keys for SegAP network nodes", () => {
  const oauth = { api_kind: "oauth" as const, api_scopes: ["all"], api_tags: ["tag:segap-mgmt"] };
  it("uses the setting, else tag:segap-node when the client carries it, else none: never silently the client's other tags", () => {
    const none = nodeKeyAbility(newTsRow(oauth), 0);
    expect(none).toMatchObject({ tag: null, source: null, canMint: false });
    expect(none.reason).toMatch(/add tag:segap-node to the OAuth client's tags/);
    expect(nodeKeyAbility(newTsRow({ ...oauth, api_tags: ["tag:segap-mgmt", "tag:segap-node"] }), 0))
      .toEqual({ tag: "tag:segap-node", source: "default", canMint: true, reason: null });
    const set = nodeKeyAbility(newTsRow({ ...oauth, node_tag: "tag:field" }), 0);
    expect(set).toMatchObject({ tag: "tag:field", source: "setting", canMint: true });
    expect(set.reason).toMatch(/not one of the OAuth client's tags/);
    // the server's own tag, chosen on purpose: allowed, with a warning (also for a tag the server's machine carries)
    const own = nodeKeyAbility(newTsRow({ ...oauth, node_tag: "tag:segap-mgmt" }), 0);
    expect(own).toMatchObject({ tag: "tag:segap-mgmt", canMint: true });
    expect(own.reason).toMatch(/this server's own tag/);
    expect(nodeKeyAbility(newTsRow({ ...oauth, api_tags: ["tag:infra"], own_tags: ["tag:infra"], node_tag: "tag:infra" }), 0).reason)
      .toMatch(/this server's own tag/);
  });

  it("says what is missing when the server cannot create keys", () => {
    expect(nodeKeyAbility(newTsRow(), 0)).toMatchObject({ canMint: false, tag: null, reason: expect.stringMatching(/Needs Tailscale API access/) });
    expect(nodeKeyAbility(newTsRow({ api_kind: "token", api_scopes: [] }), 0).reason).toMatch(/access token/);
    expect(nodeKeyAbility(newTsRow({ ...oauth, api_scopes: ["devices:core"] }), 0).reason).toMatch(/Keys → Auth Keys/);
    expect(nodeKeyAbility(newTsRow({ ...oauth, api_tags: [] }), 0).reason).toMatch(/no tags/);
    expect(nodeKeyAbility(newTsRow({ ...oauth, api_unusable: true }), 0).reason).toMatch(/cannot be decrypted/);
  });
});
