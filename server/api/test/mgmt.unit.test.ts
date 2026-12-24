/*
 * Signed management, the pure parts: how admin calls go (manageOf), guard rules, key-path diffs and partial documents,
 * secret fields (carried over, encrypted), the firmware schema's checks, the regulatory table, and parsing what 1.9
 * units report.
 */
import { describe, expect, it } from "vitest";
import {
  diffConfig, fieldShown, guardHits, partialDocument, regionChannels, schemaFor, sendablePath, unacknowledged, validateUnitConfig, GUARD_RULES,
} from "@segap/shared";
import { decField } from "@segap/shared/mgmt";
import { parseClients, parseFwup, parseMgmtAnswer, parseStatus, versionCmp } from "../src/halow.js";
import { carrySecrets, splitUnitRev, stripUnitKeys } from "../src/services/configs.js";
import { keyMismatch, manageOf, mgmtCapable, type ManageRow } from "../src/services/manage.js";
import { encryptSecretFields, orderedArgs } from "../src/services/mgmt.js";

const row = (o: Partial<ManageRow> = {}): ManageRow => ({
  via_device_id: "d1", via_device_online: true, via_serial: null, via_caps: ["node.http"], manageable: false, fw: "1.8.1", caps: null, mgmt: null,
  mgmt_hint: null, mgmt_key_enc: null, mgmt_kid: null, mgmt_paired_at: null, restart_pending: false, pending: null, ...o,
});
const caps19 = { mgmt: { api: 1, sign: true, enc: true, confirm: true, check: true, rev: true, mask: true, fw_verify: true, tunnel: false } };

describe("how admin calls go (manageOf)", () => {
  it("without a phone, or with its phone offline", () => {
    expect(manageOf(row({ via_device_id: null }))).toMatchObject({ path: null, reason: "no_phone" });
    expect(manageOf(row({ via_device_online: false }))).toMatchObject({ path: null, reason: "phone_offline" });
  });

  it("firmware before 1.9: Basic over USB or with remote admin, else read-only with the reason", () => {
    expect(manageOf(row({ via_serial: "X" }))).toMatchObject({ path: "basic", reason: null });
    expect(manageOf(row({ manageable: true }))).toMatchObject({ path: "basic", reason: null });
    expect(manageOf(row())).toMatchObject({ path: null, reason: "fw_unsupported" });
    expect(manageOf(row({ fw: null }))).toMatchObject({ path: null, reason: "no_admin" });
    expect(manageOf(row()).message).toMatch(/1\.9/);
  });

  it("1.9 not paired: Basic over USB (pair it), read-only beyond", () => {
    expect(manageOf(row({ caps: caps19, via_serial: "X" }))).toMatchObject({ path: "basic", reason: "unpaired" });
    expect(manageOf(row({ fw: "1.9.0" }))).toMatchObject({ path: null, reason: "unpaired" });
    expect(manageOf(row({ mgmt_hint: 1, fw: null }))).toMatchObject({ path: null, reason: "unpaired" });
  });

  it("1.9 paired: signed through a phone that signs; else Basic over USB, read-only beyond", () => {
    const paired = { caps: caps19, mgmt_key_enc: "v1:k", mgmt_kid: "aaaaaaaaaaaaaaaa", mgmt_paired_at: new Date(1000) };
    expect(manageOf(row({ ...paired, via_caps: ["node.http", "node.sign"] }))).toMatchObject({ path: "signed", reason: null });
    expect(manageOf(row({ ...paired }))).toMatchObject({ path: null, reason: "agent_unsigned" });
    expect(manageOf(row({ ...paired, via_serial: "X" }))).toMatchObject({ path: "basic", reason: "agent_unsigned" });
  });

  it("a unit that says it lost the key (after the pairing) is a mismatch; what it said before does not count", () => {
    const paired = { caps: caps19, mgmt_key_enc: "v1:k", mgmt_kid: "aaaaaaaaaaaaaaaa", mgmt_paired_at: new Date("2026-12-23T10:00:00Z"), via_caps: ["node.sign"] };
    const after = (u: unknown) => row({ ...paired, mgmt: { unit: u } });
    expect(keyMismatch(after({ paired: false, kid: null, at: "2026-12-23T10:05:00Z" }))).toBe(true);
    expect(keyMismatch(after({ paired: true, kid: "bbbbbbbbbbbbbbbb", at: "2026-12-23T10:05:00Z" }))).toBe(true);
    expect(keyMismatch(after({ paired: true, kid: "aaaaaaaaaaaaaaaa", at: "2026-12-23T10:05:00Z" }))).toBe(false);
    expect(keyMismatch(after({ paired: false, kid: null, at: "2026-12-23T09:00:00Z" }))).toBe(false);
    expect(manageOf(after({ paired: false, kid: null, at: "2026-12-23T10:05:00Z" }))).toMatchObject({ path: null, reason: "key_mismatch" });
  });

  it("capability: the status says so, the open endpoint answered, the sharing hints it, or the version is 1.9+", () => {
    expect(mgmtCapable(row())).toBe(false);
    expect(mgmtCapable(row({ caps: caps19 }))).toBe(true);
    expect(mgmtCapable(row({ caps: { mgmt: { ...caps19.mgmt, sign: false } }, fw: "1.9.0" }))).toBe(false);
    expect(mgmtCapable(row({ mgmt: { api: 1 } }))).toBe(true);
    expect(mgmtCapable(row({ mgmt_hint: 2 }))).toBe(true);
    expect(mgmtCapable(row({ fw: "1.10.0" }))).toBe(true);
  });
});

describe("guard rules", () => {
  const ap = { halow: { mode: "ap" }, wifi: { mode: "ap" }, eth: { mode: "off" } };
  const sta = { halow: { mode: "sta" }, wifi: { mode: "ap" }, eth: { mode: "lan" } };
  const rules = (paths: string[], before: unknown = ap, after: unknown = before, board: string | null = "rc32") =>
    guardHits(paths, { board, before, after }).map((h) => h.rule);

  it("each rule, with the paths it covers", () => {
    expect(rules(["halow.channel", "halow.ssid", "halow.open"])).toEqual(["halow-radio"]);
    expect(rules(["halow.bases", "halow.fail_s"], sta)).toEqual(["halow-bases"]);
    expect(rules(["halow.mesh_peers", "halow.mesh_prio"])).toEqual(["halow-mesh"]);
    expect(rules(["halow.lan.nat", "halow.max_stas", "halow.beacon_tu"])).toEqual(["halow-ap"]);
    expect(rules(["halow.lan.nat"], sta)).toEqual([]);
    expect(rules(["wan.order", "wan.ifs.halow.dhcp", "wan.ifs.eth.dhcp"])).toEqual(["uplinks"]);
    expect(rules(["wifi.mode"], ap, { ...ap, wifi: { mode: "apsta" } })).toEqual(["wifi-uplink"]);
    expect(rules(["wifi.sta_ssid"], ap, { ...ap, wifi: { mode: "sta" } })).toEqual(["wifi-uplink"]);
    expect(rules(["wifi.sta_ssid"])).toEqual([]);
    expect(rules(["eth.mode"], ap, { ...ap, eth: { mode: "wan" } })).toEqual(["eth-uplink"]);
    expect(rules(["eth.mode"], sta, { ...sta, eth: { mode: "off" } })).toEqual([]);
    expect(rules(["sys.share_clients", "sys.hostname", "sys.admin_pass", "sys.remote_admin", "usb.mode"]))
      .toEqual(["sharing", "hostname", "login", "remote-admin", "usb"]);
    expect(rules(["lora.mode"], ap, ap, "xiao")).toEqual(["lora-xiao"]);
    expect(rules(["lora.mode"])).toEqual([]);
    expect(rules(["sys.ntp", "display.brightness", "wifi.ap_ssid"])).toEqual([]);
  });

  it("acknowledgements", () => {
    const hits = guardHits(["halow.channel", "sys.hostname"], { board: "rc32", before: ap, after: ap });
    expect(unacknowledged(hits, ["halow-radio"]).map((h) => h.rule)).toEqual(["hostname"]);
    expect(unacknowledged(hits, [...GUARD_RULES])).toEqual([]);
    expect(hits[0]!.reason).toMatch(/HaLow/);
  });
});

describe("key paths and partial documents", () => {
  const before = { rev: "x", sys: { hostname: "a", admin_pass: "p" }, halow: { channel: 28, pass: "", pass_set: true, bases: ["", ""], base_names: ["", ""] },
    wan: { ip: "1.2.3.4", order: ["eth", "halow"], ifs: { eth: { dhcp: true } } } };

  it("diffs by leaf, arrays as leaves, and lists what a partial document cannot remove", () => {
    const after = structuredClone(before) as any;
    after.halow.channel = 44;
    after.halow.bases[1] = "AA:BB:CC:DD:EE:FF";
    after.wan.ifs.eth.dhcp = false;
    after.sys.mdns = true;
    delete after.sys.hostname;
    expect(diffConfig(before, after)).toEqual({ changed: ["halow.bases", "halow.channel", "sys.mdns", "wan.ifs.eth.dhcp"], removed: ["sys.hostname"] });
  });

  it("sends arrays whole, a BASE with its name, never the unit's own keys or the legacy wan keys", () => {
    const after = structuredClone(before) as any;
    after.halow.bases[0] = "AA:BB:CC:DD:EE:FF";
    after.wan.ip = "5.6.7.8";
    after.rev = "y";
    after.halow.pass_set = false;
    const { changed } = diffConfig(before, after);
    const { doc, paths } = partialDocument(after, changed);
    expect(paths).toEqual(["halow.base_names", "halow.bases"]);
    expect(doc).toEqual({ halow: { bases: ["AA:BB:CC:DD:EE:FF", ""], base_names: ["", ""] } });
    expect(sendablePath("wan.order")).toBe(true);
    expect(sendablePath("wan.dns1")).toBe(false);
    expect(sendablePath("lora.link.key_set")).toBe(false);
  });

  it("orders a signed query byte-wise and refuses keys that cannot be signed", () => {
    expect(orderedArgs({ version: "1.9.0", force: "1", confirm_s: "300" })).toEqual([["confirm_s", "300"], ["force", "1"], ["version", "1.9.0"]]);
    expect(() => orderedArgs({ plain: "x" })).toThrow(/plain/);
    expect(() => orderedArgs({ "a b": "x" })).toThrow();
  });
});

describe("secret fields", () => {
  const key = Buffer.alloc(32, 7);

  it("are encrypted under the unit's key with the path as the AAD; a blank one is left out", () => {
    const { doc, secrets } = encryptSecretFields(key, { sys: { admin_pass: "new-pass-123", hostname: "x" }, halow: { pass: "" }, wifi: { ap_pass: "ap-pass-123" } });
    expect(secrets).toEqual(["sys.admin_pass", "wifi.ap_pass"]);
    expect(JSON.stringify(doc)).not.toContain("new-pass-123");
    expect(decField(key, "sys.admin_pass", (doc as any).sys.admin_pass)).toBe("new-pass-123");
    expect((doc as any).halow).toEqual({});
    expect((doc as any).sys.hostname).toBe("x");
  });

  it("masked on read back: carried from what the server knows, unless the unit says none is set", () => {
    const known = { sys: { admin_pass: "a1" }, halow: { pass: "h1" }, wifi: { ap_pass: "w1", sta_pass: "s1" }, lora: { link: { key: "k1" } } };
    const read = { rev: "abcd", sys: { admin_pass: "" }, halow: { pass: "", pass_set: true }, wifi: { ap_pass: "", ap_pass_set: false, sta_pass: "" },
      lora: { link: { key: "", key_set: true } } };
    const { config, unitRev } = splitUnitRev(structuredClone(read));
    expect(unitRev).toBe("abcd");
    expect(carrySecrets(config, known)).toEqual({ sys: { admin_pass: "a1" }, halow: { pass: "h1", pass_set: true },
      wifi: { ap_pass: "", ap_pass_set: false, sta_pass: "" }, lora: { link: { key: "k1", key_set: true } } });
    // 1.8: an empty HaLow password is an open network, not a masked one
    expect(carrySecrets({ halow: { pass: "" } }, known)).toEqual({ halow: { pass: "" } });
    expect(stripUnitKeys({ rev: "x", halow: { pass: "p", pass_set: true, open: false } })).toEqual({ halow: { pass: "p", open: false } });
  });
});

describe("the firmware's schema", () => {
  it("per version and board", () => {
    const v18 = schemaFor("1.8.1", "rc32");
    const v19 = schemaFor("1.9.0", "xiao");
    expect(v18.version).toBe("1.8");
    expect(v18.fields.some((f) => f.path === "halow.open")).toBe(false);
    expect(v19.fields.some((f) => f.path === "halow.open")).toBe(true);
    expect(v19.fields.some((f) => f.path === "wifi.ap_ssid")).toBe(false);
    const sta = { halow: { mode: "sta" } };
    expect(fieldShown(v18.fields.find((f) => f.path === "halow.bases.0")!, sta)).toBe(true);
    expect(fieldShown(v18.fields.find((f) => f.path === "halow.max_stas")!, sta)).toBe(false);
  });

  it("checks ranges, choices, formats and the channel against the region", () => {
    const cfg = { halow: { mode: "ap", region: "EU", channel: 44, bw: 8, max_stas: 12, tx_power_dbm: 3, pass: "short", lan: { ip: "10.0.0.300" } },
      sys: { hostname: "-bad", admin_user: "admin" }, wifi: { mode: "ap", ap_pass: "1234" } };
    const p = validateUnitConfig(cfg, { fw: "1.8.1", board: "rc32" });
    expect(p).toEqual(expect.arrayContaining([
      expect.stringMatching(/^halow\.max_stas: 12 is outside 1-8/),
      expect.stringMatching(/^halow\.tx_power_dbm: 3 is not one of/),
      expect.stringMatching(/^halow\.lan\.ip: .* not an IPv4/),
      expect.stringMatching(/^halow\.pass: at least 8/),
      expect.stringMatching(/^halow\.channel: channel 44 at 8 MHz is not in region EU/),
      expect.stringMatching(/^sys\.hostname/),
      expect.stringMatching(/^wifi\.ap_pass: 8-63/),
    ]));
    expect(validateUnitConfig({ halow: { mode: "ap", region: "US", channel: 44, bw: 8, pass: "long-enough" } }, { fw: "1.9.0", masked: true })).toEqual([]);
    expect(validateUnitConfig({ halow: { mode: "sta", region: "EU" } }, { board: "xiao" })).toEqual(["halow.region: the XIAO supports US, CA and AU"]);
  });

  it("1.10's remote admin networks: a list of at most 8 CIDRs, shown with remote admin on, guarded like remote admin", () => {
    const cfg = (from: unknown) => ({ sys: { remote_admin: true, remote_admin_from: from } });
    expect(validateUnitConfig(cfg(["10.0.0.0/8", "192.168.1.7", "0.0.0.0/0"]), { fw: "1.10.0" })).toEqual([]);
    expect(validateUnitConfig(cfg(["10.0.0.0/33", "10.0.0/8", 7]), { fw: "1.10.0" })).toEqual([
      'sys.remote_admin_from: "10.0.0.0/33" is not a network (a.b.c.d/n) or an address',
      'sys.remote_admin_from: "10.0.0/8" is not a network (a.b.c.d/n) or an address',
      "sys.remote_admin_from: 7 is not a network (a.b.c.d/n) or an address",
    ]);
    expect(validateUnitConfig(cfg(Array.from({ length: 9 }, (_, i) => `10.0.${i}.0/24`)), { fw: "1.10.0" })).toEqual(["sys.remote_admin_from: at most 8 networks"]);
    expect(validateUnitConfig(cfg("10.0.0.0/8"), { fw: "1.10.0" })).toEqual(["sys.remote_admin_from: must be a list of networks (a.b.c.d/n)"]);
    // not on 1.9, and not while remote admin is off
    expect(schemaFor("1.9.0", "rc32").fields.some((f) => f.path === "sys.remote_admin_from")).toBe(false);
    expect(schemaFor("1.10.0", "rc32").fields.some((f) => f.path === "sys.remote_admin_from")).toBe(true);
    const field = schemaFor("1.10.0", "rc32").fields.find((f) => f.path === "sys.remote_admin_from")!;
    expect(fieldShown(field, { sys: { remote_admin: false } })).toBe(false);
    expect(guardHits(["sys.remote_admin_from"], { board: "rc32", before: {}, after: {} }).map((h) => h.rule)).toEqual(["remote-admin"]);
  });

  it("has the firmware's regulatory table", () => {
    expect(regionChannels("EU")).toEqual([{ ch: 1, bw: 1 }, { ch: 3, bw: 1 }, { ch: 5, bw: 1 }, { ch: 7, bw: 1 }, { ch: 9, bw: 1 }, { ch: 2, bw: 2 }, { ch: 6, bw: 2 }]);
    expect(regionChannels("US")!.filter((c) => c.bw === 8).map((c) => c.ch)).toEqual([12, 28, 44]);
    expect(regionChannels("XX")).toBeNull();
  });
});

describe("what 1.9 units report", () => {
  it("their status: caps.mgmt, sys.mgmt, the pending change, the factory password", () => {
    const st = parseStatus({ sys: { hostname: "u", default_pass: true,
      caps: { halow_modes: ["ap"], mgmt: { api: 1, sign: true, enc: true, confirm: true, check: false, rev: true, mask: true, fw_verify: true, tunnel: false } },
      mgmt: { paired: true, kid: "ba7d4e6aec199216", auth_fail: 2, last_ok_s: 12 }, config_pending: { rev: "r2", prev_rev: "r1", remaining_s: 40, boots: 1 } } })!;
    expect(st.mgmtCaps).toMatchObject({ api: 1, sign: true, check: false, fwVerify: true });
    expect(st.mgmt).toEqual({ paired: true, kid: "ba7d4e6aec199216", authFail: 2, lastOkS: 12 });
    expect(st.configPending).toEqual({ rev: "r2", prevRev: "r1", remainingS: 40, boots: 1 });
    expect(st.defaultPass).toBe(true);
    const old = parseStatus({ sys: { hostname: "u" } })!;
    expect([old.mgmtCaps, old.mgmt, old.configPending]).toEqual([null, null, undefined]);
    expect(parseStatus({ sys: { hostname: "u", config_pending: null } })!.configPending).toBeNull();
  });

  it("the open GET /api/mgmt, the firmware update state, the sharing's fm and mg", () => {
    expect(parseMgmtAnswer({ api: 1, fw: "1.9.0", board: "rc32", fm: "0E5EA1000042", paired: false, kid: null, boot: "1a2b3c4d", nonce: "00112233445566778899aabb",
      parent_pair: { enabled: true, open: true, remaining_s: 1200 } })).toEqual({ api: 1, fw: "1.9.0", board: "rc32", fm: "0E5EA1000042", paired: false, kid: null,
      boot: "1a2b3c4d", nonce: "00112233445566778899aabb", parentPair: { enabled: true, open: true, remainingS: 1200 } });
    expect(parseMgmtAnswer({ ok: true })).toBeNull();
    expect(parseFwup({ installed: "1.9.0", state: "idle", pending_verify: true, remaining_s: 30 })).toMatchObject({ installed: "1.9.0", pendingVerify: true, remainingS: 30 });
    const c = parseClients({ units: [{ name: "a", fm: "0e5ea100ddc4", mg: 2 }, { name: "b", fm: "nope", mg: 7 }] })!;
    expect(c.units.map((u) => [u.fm, u.mg])).toEqual([["0E:5E:A1:00:DD:C4", 2], [null, null]]);
    expect(versionCmp("1.9.0", "1.8.12")).toBe(1);
    expect(versionCmp("1.9.0-rc1", "1.9.0")).toBe(0);
  });
});
