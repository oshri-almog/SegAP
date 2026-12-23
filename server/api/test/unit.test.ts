import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { RETENTION_MIN, retentionProblem, SECRET_MASK } from "@segap/shared";
import {
  canonicalJson, decrypt, decryptSecrets, deviceRevisionId, encrypt, encryptSecrets, maskSecrets, newEnrollmentCode, nodeRevision,
  normalizeCode, NODE_SECRET_PATHS, revisionId, SEGAP_SECRET_PATHS, sha256hex, unmaskSecrets, type KeyRing,
} from "../src/crypto.js";
import { endDevices, gpsPosition, halowRole, normMac, parseClients, parseStatus, readUnitDetails, unitDetails, unitLinks } from "../src/halow.js";
import { splitStatements } from "../src/migrate.js";
import { clientMetricMac, pickBucket, seriesPlan } from "../src/services/series.js";
import { sameUnit } from "../src/services/nodes.js";
import { boardLoginAfter, changedBoardLogin, phoneConfigProblem, summarize } from "../src/services/configs.js";
import { isTailnetAddress } from "../src/app.js";
import { SIM_PHONE_USB_MAC, SimAgent } from "../../tools/agent-sim/src/sim.js";

const ring = (): KeyRing => ({ current: { id: "k1", key: randomBytes(32) }, old: [] });

describe("secrets at rest", () => {
  it("round-trips and refuses tampering", () => {
    const r = ring();
    const v = encrypt(r, "hunter2-ü");
    expect(v.startsWith("v1:k1:")).toBe(true);
    expect(decrypt(r, v)).toBe("hunter2-ü");
    const parts = v.split(":");
    parts[4] = Buffer.from("x").toString("base64url");
    expect(() => decrypt(r, parts.join(":"))).toThrow();
  });

  it("reads values made with an old key", () => {
    const old = { id: "k0", key: randomBytes(32) };
    const v = encrypt({ current: old, old: [] }, "s");
    expect(decrypt({ current: { id: "k1", key: randomBytes(32) }, old: [old] }, v)).toBe("s");
  });

  it("encrypts, masks and unmasks the SegAP network passwords by network id", () => {
    const r = ring();
    const cfg = { ssid: "x", groups: [{ id: "a", password: "pass-aaaa" }, { id: "b", password: "pass-bbbb" }, { id: "c", password: "" }] };
    const enc = encryptSecrets(r, cfg, SEGAP_SECRET_PATHS) as typeof cfg;
    expect(JSON.stringify(enc)).not.toContain("pass-aaaa");
    expect((enc.groups[2] as { password: string }).password).toBe("");
    expect(decryptSecrets(r, enc, SEGAP_SECRET_PATHS)).toEqual(cfg);
    const masked = maskSecrets(enc, SEGAP_SECRET_PATHS) as typeof cfg;
    expect(masked.groups.map((g) => g.password)).toEqual([SECRET_MASK, SECRET_MASK, ""]);
    // the UI reorders, deletes one, adds one, changes one: masked values follow their network id
    const edited = { ssid: "x", groups: [{ id: "b", password: SECRET_MASK }, { id: "d", password: "new-pass-d" }, { id: "a", password: "changed-a" }] };
    expect(unmaskSecrets(edited, cfg, SEGAP_SECRET_PATHS)).toEqual({
      ssid: "x", groups: [{ id: "b", password: "pass-bbbb" }, { id: "d", password: "new-pass-d" }, { id: "a", password: "changed-a" }],
    });
    // a masked value without a stored one is refused
    expect(() => unmaskSecrets({ groups: [{ id: "z", password: SECRET_MASK }] }, cfg, SEGAP_SECRET_PATHS)).toThrow(/masked secret/);
  });

  it("covers the HaLowRouter secret fields, the LoRa link key where the firmware puts it", () => {
    // HaLowRouter config.cpp: lora.link.key (the key that signs link packets and remote commands)
    const cfg = { sys: { admin_pass: "a1" }, halow: { pass: "h1" }, wifi: { ap_pass: "w1", sta_pass: "" },
      lora: { enabled: true, link: { modem: "flrc", key: "link-key-1", beacon_s: 30 } } };
    const m = maskSecrets(cfg, NODE_SECRET_PATHS) as { sys: Record<string, string>; halow: Record<string, string>; wifi: Record<string, string>; lora: { link: Record<string, unknown> } };
    expect(m.sys["admin_pass"]).toBe(SECRET_MASK);
    expect(m.halow["pass"]).toBe(SECRET_MASK);
    expect(m.wifi["sta_pass"]).toBe("");
    expect(m.lora.link["key"]).toBe(SECRET_MASK);
    expect(m.lora.link["beacon_s"]).toBe(30);
    const r = ring();
    const enc = encryptSecrets(r, cfg, NODE_SECRET_PATHS);
    expect(JSON.stringify(enc)).not.toContain("link-key-1");
    expect(decryptSecrets(r, enc, NODE_SECRET_PATHS)).toEqual(cfg);
    // a masked link key sent back means "unchanged"
    const back = unmaskSecrets(m, cfg, NODE_SECRET_PATHS) as typeof cfg;
    expect(back.lora.link.key).toBe("link-key-1");
    // early firmware's lora.key stays covered
    expect((maskSecrets({ lora: { key: "k0" } }, NODE_SECRET_PATHS) as { lora: { key: string } }).lora.key).toBe(SECRET_MASK);
  });

  it("makes opaque revision ids: keyed, not a plain hash of the config", () => {
    const r = ring();
    const cfg = { sys: { admin_pass: "admin" }, halow: { pass: "halowsetup" } };
    const id = nodeRevision(r, cfg);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).not.toBe(sha256hex(canonicalJson(cfg)));
    expect(nodeRevision(r, structuredClone(cfg))).toBe(id);
    expect(nodeRevision(r, { ...cfg, halow: { pass: "other" } })).not.toBe(id);
    expect(nodeRevision(ring(), cfg)).not.toBe(id); // another server key
    const phone = sha256hex("{}");
    expect(deviceRevisionId(r, phone)).not.toBe(phone);
    expect(deviceRevisionId(r, phone)).toBe(revisionId(r, "device", phone));
    expect(revisionId(r, "node", phone)).not.toBe(revisionId(r, "device", phone));
  });

  it("knows when a pushed unit config changes the board's admin login", () => {
    const prev = { sys: { admin_user: "admin", admin_pass: "" } };
    // empty = unchanged on the board; the same values = no change
    expect(changedBoardLogin(prev, { sys: { admin_user: "admin", admin_pass: "" } }, undefined)).toBeNull();
    expect(changedBoardLogin(prev, { sys: { admin_user: "admin", admin_pass: "pw-1" } }, { user: "admin", pass: "pw-1" })).toBeNull();
    // a new password: known or not before
    expect(changedBoardLogin(prev, { sys: { admin_user: "admin", admin_pass: "pw-2" } }, undefined)).toEqual({ user: "admin", pass: "pw-2" });
    expect(changedBoardLogin(prev, { sys: { admin_user: "admin", admin_pass: "pw-2" } }, { user: "admin", pass: "pw-1" })).toEqual({ user: "admin", pass: "pw-2" });
    // a new user with the password kept: only when the password is known
    expect(changedBoardLogin(prev, { sys: { admin_user: "boss", admin_pass: "" } }, { user: "admin", pass: "pw-1" })).toEqual({ user: "boss", pass: "pw-1" });
    expect(changedBoardLogin(prev, { sys: { admin_user: "boss", admin_pass: "" } }, undefined)).toBeNull();
    expect(changedBoardLogin({ sys: { admin_user: "admin", admin_pass: "pw-1" } }, { sys: { admin_user: "boss", admin_pass: "pw-1" } }, undefined))
      .toEqual({ user: "boss", pass: "pw-1" });
    expect(changedBoardLogin(prev, { halow: {} }, undefined)).toBeNull();
  });

  it("knows the login a unit's saved config holds after a push, with a login pending for its next restart", () => {
    const prev = { sys: { admin_user: "admin", admin_pass: "p1" } };
    const p1 = { user: "admin", pass: "p1" };
    const p2 = { user: "admin", pass: "p2" };
    const cfg = (pass: string) => ({ sys: { admin_user: "admin", admin_pass: pass } });
    // nothing pending: a new password, or the same one
    expect(boardLoginAfter(prev, cfg("p2"), p1, undefined)).toEqual({ saved: p2, changed: true });
    expect(boardLoginAfter(prev, cfg("p1"), p1, undefined)).toEqual({ saved: p1, changed: false });
    expect(boardLoginAfter(prev, cfg(""), p1, undefined)).toEqual({ saved: p1, changed: false });
    // p2 pending: an empty password keeps p2 saved; setting p1 again saves the running one; p3 replaces p2
    expect(boardLoginAfter(prev, cfg(""), p1, p2)).toEqual({ saved: p2, changed: true });
    expect(boardLoginAfter(prev, cfg("p2"), p1, p2)).toEqual({ saved: p2, changed: true });
    expect(boardLoginAfter(prev, cfg("p1"), p1, p2)).toEqual({ saved: p1, changed: false });
    expect(boardLoginAfter(prev, cfg("p3"), p1, p2)).toEqual({ saved: { user: "admin", pass: "p3" }, changed: true });
    // no login known for the node (the phone's own is used): a new one is a change, an empty one unknown
    expect(boardLoginAfter({ sys: { admin_user: "admin", admin_pass: "" } }, cfg("p2"), undefined, undefined)).toEqual({ saved: p2, changed: true });
    expect(boardLoginAfter({ sys: { admin_user: "admin", admin_pass: "" } }, cfg(""), undefined, undefined)).toEqual({ saved: undefined, changed: false });
  });

  it("makes readable enrollment codes", () => {
    const c = newEnrollmentCode();
    expect(c).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{2}$/);
    expect(normalizeCode(c.toLowerCase().replace(/-/g, " "))).toBe(normalizeCode(c));
    expect(normalizeCode("o1-iL")).toBe("0111");
  });

  it("canonical JSON sorts keys at every level", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"x":2,"y":1}]},"b":1}');
  });
});

describe("HaLowRouter JSON", () => {
  const sim = new SimAgent({ server: "http://x" });

  it("parses a board status", () => {
    const st = parseStatus(sim.boardStatus("usb"))!;
    expect(st.hostname).toBe("halow-router-dd60");
    expect(st.factoryMac).toBe("28:84:85:9D:DD:60");
    expect(st.halow.mode).toBe("ap");
    expect(st.halow.clients[0]!.mac).toBe("0C:5E:A1:00:DD:C4");
    expect(gpsPosition(st)).not.toBeNull();
    expect(parseStatus("nope")).toBeNull();
    expect(parseStatus({})!.hostname).toBeNull();
  });

  it("refuses stale or empty GPS fixes", () => {
    expect(gpsPosition(parseStatus({ gps: { enabled: true, fix: true, lat: 0, lon: 0 } }))).toBeNull();
    expect(gpsPosition(parseStatus({ gps: { enabled: true, fix: true, lat: 32, lon: 34, fix_age_s: 900 } }))).toBeNull();
    expect(gpsPosition(parseStatus({ gps: { enabled: true, fix: false, lat: 32, lon: 34 } }))).toBeNull();
  });

  it("derives unit links from both ends and keeps end devices apart", () => {
    const cv = parseClients(sim.boardClients())!;
    const links = unitLinks(cv);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ child: "halow-router-ddc4", parent: "halow-router-dd60", kind: "halow" });
    expect(links[0]!.upRssi).toBeTypeOf("number");
    expect(links[0]!.apRssi).toBe(links[0]!.upRssi! - 2);
    // the router (the station, kind "router") is not an end device; the phone's end of the USB link is one here
    // (the topology leaves it out: it is the phone)
    expect(endDevices(cv).map((d) => d.name ?? d.mac).sort()).toEqual([SIM_PHONE_USB_MAC, "camera", "tablet"]);
  });

  it("tells routers from end devices by kind (1.8+) or the older router flag", () => {
    const cv = parseClients({ units: [{ name: "ap", mac: "7A:00:00:00:00:01" }], devices: [
      { mac: "78:00:00:00:00:02", iface: "halow", unit: "ap", kind: "router" },
      { mac: "78:00:00:00:00:03", iface: "halow", unit: "ap", router: true },
      { mac: "02:00:00:00:00:04", iface: "eth", unit: "ap", kind: "client" },
      { mac: "02:00:00:00:00:05", iface: "wifi", unit: "ap", router: false },
      { mac: "7A:00:00:00:00:01", iface: "halow", unit: "ap" },
    ] })!;
    expect(cv.devices.map((d) => d.router)).toEqual([true, true, false, false, false]);
    expect(endDevices(cv).map((d) => d.mac)).toEqual(["02:00:00:00:00:04", "02:00:00:00:00:05"]);
  });

  it("keeps a 1.8.1 unit's details, and none for older firmware", () => {
    const at = new Date("2026-12-22T10:00:00.000Z");
    const cv = parseClients({ units: [
      { name: "rc32-ed28", gps: { sats: 7, state: "fix" }, battery: 93, uptime_s: 4719, ifs: [["halow", "gate", true], ["usb", "wan", false]] },
      { name: "xiao-44f8", gps: null, battery: null, uptime_s: 5036, ifs: [] },
      { name: "odd-gps", gps: { state: "off", sats: 0 }, ifs: [["halow", "sta", true]] },
      { name: "old-unit", battery: 50 },
    ], devices: [] })!;
    const d = cv.units.map((u) => unitDetails(u, at));
    expect(d[0]).toEqual({ ifs: [{ iface: "halow", role: "gate", up: true }, { iface: "usb", role: "wan", up: false }], batteryPct: 93,
      gps: { state: "fix", sats: 7 }, uptimeS: 4719, at: "2026-12-22T10:00:00.000Z" });
    // every interface switched off still reports (an empty list)
    expect(d[1]).toEqual({ ifs: [], batteryPct: null, gps: null, uptimeS: 5036, at: "2026-12-22T10:00:00.000Z" });
    expect(d[2]!.gps).toBeNull();
    expect(d[3]).toBeNull();
    // what is stored reads back the same; anything malformed reads as null
    for (const x of d.slice(0, 3)) expect(readUnitDetails(JSON.parse(JSON.stringify(x)))).toEqual(x);
    const ok = d[0]!;
    for (const bad of [null, "x", [], {}, { ...ok, at: "never" }, { ...ok, at: undefined }, { ...ok, ifs: "halow" },
      { ...ok, ifs: [{ iface: "halow", role: "ap" }] }, { ...ok, ifs: [["halow", "ap", true]] }, { ...ok, gps: "fix" },
      { ...ok, gps: { state: "lost", sats: 1 } }]) {
      expect(readUnitDetails(bad), JSON.stringify(bad)).toBeNull();
    }
    // numbers that are not numbers are unknown, not an error
    expect(readUnitDetails({ ...ok, batteryPct: "93", uptimeS: null, gps: { state: "no fix", sats: "x" } }))
      .toMatchObject({ batteryPct: null, uptimeS: null, gps: { state: "no fix", sats: null } });
  });

  it("reads the 1.8.1 unit extras (battery, GPS state, interfaces)", () => {
    const cv = parseClients({ units: [
      { name: "rc32-ed28", mac: "", gps: { sats: 0, state: "no fix" }, battery: 93, uptime_s: 4719, ifs: [["halow", "ap", true], ["usb", "wan", true]] },
      { name: "xiao-44f8", mac: "0C:5E:A1:00:44:F8", gps: null, battery: null, uptime_s: 5036, ifs: [["halow", "sta", true], ["usb", "lan", true]] },
      { name: "old-unit" },
    ], devices: [] })!;
    expect(cv.units[0]).toMatchObject({ battery: 93, gpsState: "no fix", gpsSats: 0, uptimeS: 4719 });
    expect(halowRole(cv.units[0]!)).toBe("ap");
    expect(halowRole(cv.units[1]!)).toBe("sta");
    expect(halowRole(cv.units[2]!)).toBeNull();
    expect(cv.units[2]!.ifs).toEqual([]);
  });

  it("normalises MACs", () => {
    expect(normMac("28-84-85-9d-dd-60")).toBe("28:84:85:9D:DD:60");
    expect(normMac("00:00:00:00:00:00")).toBeNull();
    expect(normMac("")).toBeNull();
  });

  it("accepts a polled status only from the unit it was meant for", () => {
    const row = { hostname: "relay", factory_mac: null, halow_mac: "78:00:00:00:00:01" };
    const st = (hostname: string | null, factoryMac: string | null, halowMac: string | null) => ({ hostname, factoryMac, halow: { mac: halowMac } });
    expect(sameUnit(row, st("Relay", "28:84:85:00:00:01", "78:00:00:00:00:01"))).toBe(true);
    expect(sameUnit(row, st("relay", null, null))).toBe(true);
    expect(sameUnit(row, st("other", null, "78:00:00:00:00:01"))).toBe(false);
    expect(sameUnit(row, st(null, null, "78:00:00:00:00:01"))).toBe(false);
    expect(sameUnit(row, st("relay", null, "78:00:00:00:00:02"))).toBe(false);
    const known = { ...row, factory_mac: "28:84:85:00:00:01" };
    expect(sameUnit(known, st("relay", "28:84:85:00:00:01", "78:00:00:00:00:09"))).toBe(true);
    expect(sameUnit(known, st("relay", "28:84:85:00:00:02", "78:00:00:00:00:01"))).toBe(false);
    expect(sameUnit({ ...known, halow_mac: null }, st("relay", null, "78:00:00:00:00:05"))).toBe(true);
  });
});

describe("helpers", () => {
  it("splits SQL on top-level semicolons only", () => {
    const s = splitStatements("-- c;\nSELECT 'a;b'; CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql;\nSELECT 2");
    expect(s).toEqual(["SELECT 'a;b'", "CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql", "SELECT 2"]);
  });

  it("reads chart series from a table that still holds the range, in whole buckets of it", () => {
    const day = 86400_000;
    const now = Date.UTC(2026, 11, 21);
    const ret = { rawDays: 30, fiveMinDays: 180, hourDays: 1095 };
    // recent: by bucket size
    expect(seriesPlan(now - 3600_000, now, undefined, ret, now)).toEqual({ bucketS: 10, source: "raw" });
    expect(seriesPlan(now - day, now, undefined, ret, now)).toEqual({ bucketS: 300, source: "5m" });
    expect(seriesPlan(now - 30 * day, now, undefined, ret, now)).toEqual({ bucketS: 3 * 3600, source: "1h" });
    // a short range older than the raw samples are kept: the 5-minute averages, whole 5-minute buckets
    expect(seriesPlan(now - 45 * day, now - 45 * day + 2 * 3600_000, "1m", ret, now)).toEqual({ bucketS: 300, source: "5m" });
    // older than the 5-minute averages are kept: the hourly ones
    expect(seriesPlan(now - 200 * day, now - 199 * day, "5m", ret, now)).toEqual({ bucketS: 3600, source: "1h" });
    expect(seriesPlan(now - 200 * day, now - 199 * day, "1m", ret, now)).toEqual({ bucketS: 3600, source: "1h" });
    // buckets that are not whole aggregate buckets are rounded up
    expect(seriesPlan(now - day, now, "7m", ret, now)).toEqual({ bucketS: 600, source: "5m" });
    expect(seriesPlan(now - 10 * day, now, "90m", ret, now)).toEqual({ bucketS: 7200, source: "1h" });
    expect(seriesPlan(now - day, now, "1h", ret, now)).toEqual({ bucketS: 3600, source: "1h" });
    // shorter retention moves the boundary
    expect(seriesPlan(now - 10 * day, now - 10 * day + 3600_000, "1m", { ...ret, rawDays: 7 }, now).source).toBe("5m");
    expect(seriesPlan(now - 10 * day, now - 10 * day + 3600_000, "1m", ret, now)).toEqual({ bucketS: 60, source: "raw" });
  });

  it("accepts a client's MAC with colons or dashes in a series metric", () => {
    expect(clientMetricMac("client:aa-bb-cc-dd-ee-0f")).toBe("AA:BB:CC:DD:EE:0F");
    expect(clientMetricMac("client:AA:BB:CC:DD:EE:0F")).toBe("AA:BB:CC:DD:EE:0F");
    expect(clientMetricMac("client: aa:bb:cc:dd:ee:0f ")).toBe("AA:BB:CC:DD:EE:0F");
    for (const bad of ["client:", "client:aabbccddeeff", "client:GG:BB:CC:DD:EE:FF", "client:00:00:00:00:00:00", "client:AA:BB:CC:DD:EE"]) {
      expect(() => clientMetricMac(bad)).toThrow(/client:<MAC>/);
    }
  });

  it("refuses retention settings that would wipe aggregates being refreshed", () => {
    expect(RETENTION_MIN).toEqual({ rawDays: 2, fiveMinDays: 4, hourDays: 30 });
    expect(retentionProblem({ rawDays: 30, fiveMinDays: 180, hourDays: 1095 })).toBeNull();
    expect(retentionProblem({ rawDays: 2, fiveMinDays: 4, hourDays: 30 })).toBeNull();
    expect(retentionProblem({ rawDays: 1, fiveMinDays: 4, hourDays: 30 })).toMatch(/raw samples at least 2 days/);
    expect(retentionProblem({ rawDays: 2, fiveMinDays: 3, hourDays: 30 })).toMatch(/5-minute averages at least 4 days/);
    expect(retentionProblem({ rawDays: 2, fiveMinDays: 4, hourDays: 29 })).toMatch(/hourly averages at least 30 days/);
    expect(retentionProblem({ rawDays: 10, fiveMinDays: 5, hourDays: 30 })).toMatch(/raw ≤ 5-minute ≤ hourly/);
    expect(retentionProblem({ rawDays: 2, fiveMinDays: 40, hourDays: 30 })).toMatch(/raw ≤ 5-minute ≤ hourly/);
  });

  it("picks chart buckets", () => {
    expect(pickBucket(0, 3600_000)).toBe(10);
    expect(pickBucket(0, 24 * 3600_000)).toBe(300);
    expect(pickBucket(0, 30 * 24 * 3600_000)).toBe(3 * 3600);
    expect(pickBucket(0, 3600_000, "1m")).toBe(60);
    expect(() => pickBucket(0, 3600_000, "1s")).toThrow();
  });

  it("refuses phone configs whose lists the server could not read", () => {
    expect(phoneConfigProblem(new SimAgent({ server: "http://x" }).config)).toBeNull();
    expect(phoneConfigProblem({ ssid: "x" })).toBeNull();
    expect(phoneConfigProblem({ groups: null })).toBeNull();
    for (const bad of [null, "x", 1, [], [{ groups: [] }]]) expect(phoneConfigProblem(bad)).toBe("the configuration is not an object");
    expect(phoneConfigProblem({ profiles: {} })).toBe("profiles is not a list");
    expect(phoneConfigProblem({ groups: "x" })).toBe("groups is not a list");
    expect(phoneConfigProblem({ groups: [{ id: "g1" }, 7] })).toBe("groups holds an entry that is not an object");
    expect(phoneConfigProblem({ usbLinks: [[]] })).toBe("usbLinks holds an entry that is not an object");
    expect(phoneConfigProblem({ blockedMacs: ["AA:BB:CC:DD:EE:FF", {}] })).toBe("blockedMacs holds an entry that is not a string");
  });

  it("summarises SegAP config changes", () => {
    const a = { ssid: "x", groups: [{ id: "a" }], profiles: [{ id: "p", name: "P" }], activeProfile: "p" };
    const b = { ssid: "y", groups: [{ id: "a" }, { id: "b" }], profiles: [{ id: "p", name: "Q" }], activeProfile: "p" };
    expect(summarize("device", a, b)).toBe("networks +1; profiles ~1; hotspot settings (ssid)");
    expect(summarize("device", a, a)).toBe("no change");
  });

  it("knows tailnet addresses", () => {
    expect(isTailnetAddress("100.101.102.103")).toBe(true);
    expect(isTailnetAddress("::ffff:100.64.0.1")).toBe(true);
    expect(isTailnetAddress("100.128.0.1")).toBe(false);
    expect(isTailnetAddress("192.168.8.1")).toBe(false);
    expect(isTailnetAddress("fd7a:115c:a1e0::1")).toBe(true);
  });
});

describe("parseClients: an AP's address from its stations", () => {
  it("gives a unit without an address the gateway its stations agree on", () => {
    const v = parseClients({ self: "sta-1", units: [
      { name: "sta-1", ip: "192.168.160.102", parent: "ap-1", gw: "192.168.160.1", self: true },
      { name: "ap-1", ip: "", parent: "" },
      { name: "sta-2", ip: "192.168.160.101", parent: "ap-1", gw: "192.168.160.1" },
    ] })!;
    expect(v.units.find((u) => u.name === "ap-1")!.ip).toBe("192.168.160.1");
    // its own address wins; stations that disagree give none
    const w = parseClients({ units: [
      { name: "ap-2", ip: "" }, { name: "s1", parent: "ap-2", gw: "10.0.0.1" }, { name: "s2", parent: "AP-2", gw: "10.0.0.9" },
      { name: "ap-3", ip: "192.168.150.1" }, { name: "s3", parent: "ap-3", gw: "192.168.150.254" },
    ] })!;
    expect(w.units.find((u) => u.name === "ap-2")!.ip).toBeNull();
    expect(w.units.find((u) => u.name === "ap-3")!.ip).toBe("192.168.150.1");
  });
});
