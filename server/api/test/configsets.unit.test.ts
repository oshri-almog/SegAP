/*
 * Config sets, pure parts (shared configsets/*): the merge into a device's configuration (CONFIG-SETS.md 1.3), leaving
 * a set, the schedules' window math, a set's document normalised and its own problems.
 */
import { describe, expect, it } from "vitest";
import {
  EMPTY_CONFIG_SET_DOC, EMPTY_MANAGED, SECRET_MASK, allProblems, applySet, canonicalJson, fillSsid, isValidTimeZone, lastEdge, leaveSet, maskSetDoc,
  newFleetId, nextEdge, normalizeSetDoc, readPhoneConfig, scheduleEffect, setDocProblems, windowOpenAt,
  type ConfigSetDoc, type ConfigSetDocInput, type SetDevice,
} from "@segap/shared";

type J = Record<string, any>;

const group = (id: string, name: string, third: number, extra: J = {}) => ({
  id, name, password: `${name.toLowerCase()}-pass-1`, gateway: `192.168.${third}.1`, prefix: 24, dhcpStart: `192.168.${third}.100`,
  dhcpEnd: `192.168.${third}.200`, leaseHours: 12, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", tailscale: false,
  canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, ...extra,
});
const settings = { ssid: "FieldNet", channel: 6, hidden: false, maxClients: 10, bssid: "0e:5e:a1:00:7c:31", iface: "swlan0", wifiMode: "KEEP",
  strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false, macMode: "RANDOM", engineMode: "AUTO" };

/** A valid phone configuration (no validator problem). */
function phone(): J {
  return {
    ...settings,
    groups: [group("g1", "Home", 44), group("g2", "Guests", 45, { canReach: ["g1"] })],
    staticLeases: [{ mac: "0E:5E:A1:00:7C:40", groupId: "g1", ip: "192.168.44.10", label: "printer" }],
    blockedMacs: [],
    profiles: [{ id: "p1", name: "Default", ...settings }, { id: "p2", name: "Night", ...settings, ssid: "FieldNight", channel: 11 }],
    activeProfile: "p1",
    usbLinks: [{ id: "u1", name: "RC32 7C50", serial: "0E5EA1007C50", mode: "PHONE_ROUTER", enabled: true, gateway: "10.48.2.1", prefix: 24,
      peerIp: "10.48.2.2", dns1: "1.1.1.1", dns2: "8.8.8.8", internet: true, tailscale: false, canReach: ["g1"], remoteSubnets: ["192.168.150.0/24"],
      internetSource: false, otherAppsMayReach: false }],
  };
}

/** A router's configuration (router fields, no Android ones). */
function router(): J {
  const c = phone();
  delete c["usbLinks"];
  for (const k of ["bssid", "iface", "wifiMode", "macMode", "engineMode"]) delete c[k];
  c["profiles"] = (c["profiles"] as J[]).map((p) => {
    const q = { ...p, bands: ["2g", "5g"], width5: 80 };
    for (const k of ["bssid", "iface", "wifiMode", "macMode", "engineMode"]) delete q[k];
    return q;
  });
  return { ...c, bands: ["2g", "5g"], width5: 80 };
}

const net = (over: J = {}) => ({
  id: "fnet000001", name: "Crew", password: "crew-pass-1", internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", leaseHours: 12,
  tailscale: false, canReach: [] as string[], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true,
  platforms: ["android", "openwrt"] as ("android" | "openwrt")[], ...over,
});
const prof = (over: J = {}) => ({
  id: "fprof00001", name: "Ops", ssid: "Ops-{device}", channel: 1, hidden: false, maxClients: 8, strictIsolation: true, band5: false, channel5: 0,
  txPower: 0, bandwidth40: false, ...over,
});
const doc = (over: Partial<ConfigSetDoc> = {}): ConfigSetDoc => ({ ...structuredClone(EMPTY_CONFIG_SET_DOC), ...over } as ConfigSetDoc);
const dev: SetDevice = { platform: "android", name: "Van 3", mac4: "7c31", site: "North yard" };
const rdev: SetDevice = { platform: "openwrt", name: "Depot", mac4: "7c32", site: null };
const merge = (config: J, d: ConfigSetDoc, extra: Partial<Parameters<typeof applySet>[0]> = {}) =>
  applySet({ config, doc: d, device: dev, managed: EMPTY_MANAGED, ...extra });
const groupsOf = (c: J) => c["groups"] as J[];
const g = (c: J, id: string) => groupsOf(c).find((x) => x["id"] === id);

describe("the fixtures", () => {
  it("are valid configurations", () => {
    expect(allProblems(readPhoneConfig(phone()), "android")).toEqual([]);
    expect(allProblems(readPhoneConfig(router()), "openwrt")).toEqual([]);
  });
});

describe("applySet: a board with one Wi-Fi network (cap esp32)", () => {
  const board: SetDevice = { ...rdev, oneNetwork: true };
  const own = (name: string): J => ({ ...router(), groups: [group("g1", name, 44)] });
  it("keeps its own network and gets no second one", () => {
    const r = applySet({ config: own("Home"), doc: doc({ networks: [net({ shareSubnet: true, tailscale: true })] }), device: board, managed: EMPTY_MANAGED });
    expect(r.problems).toEqual([]);
    expect(groupsOf(r.config).map((x) => [x["id"], x["name"], x["enabled"]])).toEqual([["g1", "Home", true]]);
    expect(r.managed.networks).toEqual([]);
  });
  it("follows the set's network with the name of its own, without what it can't do, and stays on it", () => {
    const d = doc({ networks: [net({ id: "fnet000002", name: "Other" }), net({ shareSubnet: true, tailscale: true, exitNodeIp: "100.64.0.9", exitNodeName: "gate" })] });
    const r = applySet({ config: own("crew"), doc: d, device: board, managed: EMPTY_MANAGED });
    expect(groupsOf(r.config)).toHaveLength(1);
    expect(groupsOf(r.config)[0]).toMatchObject({ id: "fnet000001", password: "crew-pass-1", gateway: "192.168.44.1", tailscale: true, shareSubnet: false, exitNodeIp: "", exitNodeName: "" });
    const again = applySet({ config: r.config, doc: d, device: board, managed: r.managed });
    expect(again.changed).toBe(false);
  });
  it("keeps the set's other networks while it can do one only: a board back on an older version for a while", () => {
    const d = doc({ networks: [net({ id: "fnet000001", name: "Crew", password: "crew-pass-1", canReach: ["fnet000002"] }),
      net({ id: "fnet000002", name: "Guests", password: "guest-pass-1", shareSubnet: true }), net({ id: "fnet000003", name: "Cams", password: "cams-pass-1", enabled: false })],
    clients: { blocked: [], fixed: [{ mac: "0e:5e:a1:00:7c:41", network: "fnet000002", host: 20, label: "door" }] } });
    const all = applySet({ config: own("Home"), doc: d, device: { ...board, oneNetwork: false }, managed: EMPTY_MANAGED });
    expect(groupsOf(all.config)).toHaveLength(4);
    // the device's own choice per network: which radios it is on
    for (const x of groupsOf(all.config)) x["on"] = ["radio0"];
    const old = applySet({ config: all.config, doc: d, device: board, managed: all.managed });
    expect([old.problems, old.changed, old.summary]).toEqual([[], false, []]);
    expect(old.managed.networks.sort()).toEqual(["fnet000001", "fnet000002", "fnet000003"]);
    // a change of the set reaches the network it runs; the others wait
    const d2 = doc({ ...d, networks: d.networks.map((n) => ({ ...n, leaseHours: 3 })) });
    const edited = applySet({ config: old.config, doc: d2, device: board, managed: old.managed });
    expect(groupsOf(edited.config).map((x) => [x["id"], x["leaseHours"]])).toEqual([["g1", 12], ["fnet000001", 3], ["fnet000002", 12], ["fnet000003", 12]]);
    expect(g(edited.config, "fnet000001")!["canReach"]).toEqual(["fnet000002"]);
    // and back on the newer version everything follows
    const back = applySet({ config: edited.config, doc: d2, device: { ...board, oneNetwork: false }, managed: edited.managed });
    expect(groupsOf(back.config).map((x) => [x["leaseHours"], x["on"]])).toEqual([[12, ["radio0"]], [3, ["radio0"]], [3, ["radio0"]], [3, ["radio0"]]]);
    // what the set no longer has still goes
    const less = applySet({ config: old.config, doc: doc({ networks: d.networks.slice(0, 2) }), device: board, managed: old.managed });
    expect(groupsOf(less.config).map((x) => x["id"])).toEqual(["g1", "fnet000001", "fnet000002"]);
    expect(less.summary).toContain('network "Cams" removed');
  });
  it("other routers get all of the set's networks as before", () => {
    const r = applySet({ config: own("Home"), doc: doc({ networks: [net()] }), device: rdev, managed: EMPTY_MANAGED });
    expect(groupsOf(r.config)).toHaveLength(2);
  });
});

describe("applySet: a set that sets nothing", () => {
  it("changes nothing on any device", () => {
    for (const [c, d] of [[phone(), dev], [router(), rdev], [{}, dev], [{ ssid: "x", groups: "junk" }, dev]] as [J, SetDevice][]) {
      const r = applySet({ config: c, doc: doc(), device: d, managed: EMPTY_MANAGED });
      expect(r.changed).toBe(false);
      expect(canonicalJson(r.config)).toBe(canonicalJson(c));
      expect(r.summary).toEqual([]);
      expect(r.problems).toEqual([]);
    }
  });
  it("keeps unknown keys", () => {
    const c = { ...phone(), futureKey: { a: 1 } };
    (c["groups"] as J[])[0]!["futureField"] = 7;
    const r = merge(c, doc({ networks: [net({ id: "fnet000001", name: "Home" })] }));
    expect(r.config["futureKey"]).toEqual({ a: 1 });
    expect(g(r.config, "fnet000001")!["futureField"]).toBe(7);
  });
});

describe("applySet: networks", () => {
  it("adds a network in the next free 192.168.N.0/24 without the address plan", () => {
    const r = merge(phone(), doc({ networks: [net()] }));
    expect(r.problems).toEqual([]);
    expect(g(r.config, "fnet000001")).toMatchObject({
      name: "Crew", password: "crew-pass-1", gateway: "192.168.10.1", prefix: 24, dhcpStart: "192.168.10.100", dhcpEnd: "192.168.10.200",
    });
    expect(r.summary).toContain('network "Crew" added: 192.168.10.0/24');
    expect(r.managed.networks).toEqual(["fnet000001"]);
    // 192.168.10 taken: the next ten
    const c = phone();
    groupsOf(c).push(group("g3", "Lab", 10));
    expect(g(merge(c, doc({ networks: [net()] })).config, "fnet000001")!["gateway"]).toBe("192.168.20.1");
  });

  it("keeps clear of USB links, boards' subnets and the RC32 default subnets", () => {
    const c = phone();
    // every ten taken by a network or a link but 110 (RC32) and 150 (behind the board)
    groupsOf(c).splice(0, 2, ...[10, 20, 30, 40, 50, 60, 70].map((t, i) => group(`g${i + 1}`, `N${t}`, t)));
    (c["usbLinks"] as J[])[0]!["remoteSubnets"] = ["192.168.80.0/24", "192.168.90.0/23"];
    (c["usbLinks"] as J[])[0]!["canReach"] = [];
    c["staticLeases"] = [];
    const r = merge(c, doc({ networks: [net()] }));
    // 80 and 90 are behind the board, 100 is free (110 and 150 never)
    expect(g(r.config, "fnet000001")!["gateway"]).toBe("192.168.100.1");
  });

  it("takes the lowest free /24 of the device's block with the address plan", () => {
    const c = { ...phone(), addressing: { managed: true, block: "10.192.8.0/21", prefix: 24 } };
    c.groups = [group("g1", "Home", 44, { gateway: "10.192.8.1", dhcpStart: "10.192.8.100", dhcpEnd: "10.192.8.200" })];
    c.staticLeases = [];
    (c.usbLinks as J[])[0]!["canReach"] = [];
    const r = merge(c, doc({ networks: [net()] }));
    expect(g(r.config, "fnet000001")).toMatchObject({ gateway: "10.192.9.1", dhcpStart: "10.192.9.100", dhcpEnd: "10.192.9.200" });
    expect(r.config["addressing"]).toEqual(c.addressing);
  });

  it("takes over a device's own network of the same name: its subnet stays, references follow its new id", () => {
    const r = merge(phone(), doc({ networks: [net({ id: "fhome00001", name: "home", password: "set-home-pass", dns1: "9.9.9.9" })] }));
    expect(r.problems).toEqual([]);
    expect(g(r.config, "g1")).toBeUndefined();
    expect(g(r.config, "fhome00001")).toMatchObject({ name: "home", password: "set-home-pass", dns1: "9.9.9.9", gateway: "192.168.44.1" });
    expect(g(r.config, "g2")!["canReach"]).toEqual(["fhome00001"]);
    expect((r.config["staticLeases"] as J[])[0]!["groupId"]).toBe("fhome00001");
    expect((r.config["usbLinks"] as J[])[0]!["canReach"]).toEqual(["fhome00001"]);
    expect(r.summary.find((l) => l.startsWith('network "home" taken over by the set (keeps 192.168.44.0/24)'))).toBeTruthy();
    expect(r.summary.join(";")).not.toContain("set-home-pass");
  });

  it("keeps a network it put there before by id, with its subnet, and changes the rest", () => {
    const first = merge(phone(), doc({ networks: [net()] })).config;
    const r = merge(first, doc({ networks: [net({ name: "Crew B", leaseHours: 4, enabled: false })] }), { managed: { ...EMPTY_MANAGED, networks: ["fnet000001"] } });
    expect(g(r.config, "fnet000001")).toMatchObject({ name: "Crew B", leaseHours: 4, enabled: false, gateway: "192.168.10.1" });
    expect(r.summary).toEqual(['network "Crew B" changed: name, lease time, on/off']);
  });

  it("removes a set's network it no longer has, with its fixed clients and every canReach to it", () => {
    const first = merge(phone(), doc({
      networks: [net(), net({ id: "fnet000002", name: "Cams", password: "cams-pass-1", canReach: ["fnet000001"] })],
      clients: { blocked: [], fixed: [{ mac: "0E:5E:A1:00:7C:41", network: "fnet000001", host: 20, label: "camera" }] },
    })).config;
    groupsOf(first).find((x) => x["id"] === "g2")!["canReach"] = ["g1", "fnet000001"];
    const r = merge(first, doc({ networks: [net({ id: "fnet000002", name: "Cams", password: "cams-pass-1" })] }), { managed: { ...EMPTY_MANAGED, fixed: ["0e:5e:a1:00:7c:41"] } });
    expect(g(r.config, "fnet000001")).toBeUndefined();
    expect(g(r.config, "fnet000002")!["canReach"]).toEqual([]);
    expect(g(r.config, "g2")!["canReach"]).toEqual(["g1"]);
    expect((r.config["staticLeases"] as J[]).map((l) => l["mac"])).toEqual(["0E:5E:A1:00:7C:40"]);
    expect(r.summary).toContain('network "Crew" removed');
  });

  it("maps canReach to the set's networks on this device, and keeps a device's own choice to reach a set's network", () => {
    const d = doc({ networks: [
      net({ canReach: ["fnet000002", "fnet000003"] }),
      net({ id: "fnet000002", name: "Cams", password: "cams-pass-1" }),
      net({ id: "fnet000003", name: "Phones only", password: "only-pass-1", platforms: ["android"] }),
    ] });
    const p = merge(phone(), d).config;
    expect(g(p, "fnet000001")!["canReach"]).toEqual(["fnet000002", "fnet000003"]);
    const r = applySet({ config: router(), doc: d, device: rdev, managed: EMPTY_MANAGED });
    expect(g(r.config, "fnet000003")).toBeUndefined();
    expect(g(r.config, "fnet000001")!["canReach"]).toEqual(["fnet000002"]);
    // the device's own Guests may reach the set's Crew
    groupsOf(p).find((x) => x["id"] === "g2")!["canReach"] = ["g1", "fnet000001"];
    expect(g(merge(p, d).config, "g2")!["canReach"]).toEqual(["g1", "fnet000001"]);
  });

  it("gives routers their uplink, never phones", () => {
    const d = doc({ networks: [net({ uplink: "wwan", uplinkStrict: true })] });
    expect(g(applySet({ config: router(), doc: d, device: rdev, managed: EMPTY_MANAGED }).config, "fnet000001")).toMatchObject({ uplink: "wwan", uplinkStrict: true });
    const p = g(merge(phone(), d).config, "fnet000001")!;
    expect(p["uplink"]).toBeUndefined();
    expect(p["uplinkStrict"]).toBeUndefined();
  });

  it("turns a network on or off by its schedule", () => {
    const d = doc({ networks: [net()] });
    expect(g(merge(phone(), d, { schedules: { networks: { fnet000001: false }, profile: null } }).config, "fnet000001")!["enabled"]).toBe(false);
    const off = doc({ networks: [net({ enabled: false })] });
    expect(g(merge(phone(), off, { schedules: { networks: { fnet000001: true }, profile: null } }).config, "fnet000001")!["enabled"]).toBe(true);
  });
});

describe("applySet: profiles and defaults", () => {
  it("adds a profile with the fill-ins, keeping the device's radio interface and BSSID", () => {
    const r = merge(phone(), doc({ profiles: [prof({ ssid: "{site} {device} {mac4}" })] }));
    const p = (r.config["profiles"] as J[]).find((x) => x["id"] === "fprof00001")!;
    expect(p).toMatchObject({ name: "Ops", ssid: "North yard Van 3 7c31", channel: 1, iface: "swlan0", bssid: "0e:5e:a1:00:7c:31", macMode: "RANDOM", wifiMode: "KEEP", engineMode: "AUTO" });
    expect(r.config["activeProfile"]).toBe("p1");
    expect(fillSsid("{site}-x", { name: "a", mac4: "b", site: null })).toBe("-x");
  });

  it("leaves a phone's USB Wi-Fi adapter as it is, also with a forced Wi-Fi mode", () => {
    for (const iface of ["usb", "usb:0e:5e:a1:00:7c:44"]) {
      const c = { ...phone(), iface };
      c["profiles"] = (c["profiles"] as J[]).map((p) => ({ ...p, iface }));
      expect(allProblems(readPhoneConfig(c), "android")).toEqual([]);
      for (const wifiMode of ["KEEP", "OFF"] as const) {
        const r = merge(c, doc({ profiles: [prof()], activeProfile: "fprof00001", defaults: { wifiMode } }));
        expect(r.problems).toEqual([]);
        expect(r.config).toMatchObject({ iface, wifiMode, activeProfile: "fprof00001" });
        expect((r.config["profiles"] as J[]).map((p) => p["iface"])).toEqual([iface, iface, iface]);
      }
    }
  });

  it("switches to a profile on the USB Wi-Fi adapter", () => {
    const c = phone();
    (c["profiles"] as J[])[1]!["iface"] = "usb";
    const r = merge(c, doc({ profiles: [prof({ id: "fnight0001", name: "Night" })], activeProfile: "fnight0001" }));
    expect(r.problems).toEqual([]);
    expect(r.config).toMatchObject({ iface: "usb", activeProfile: "fnight0001" });
  });

  it("takes over a profile of the same name, and the profile in use follows", () => {
    const c = phone();
    c["activeProfile"] = "p2";
    const r = merge(c, doc({ profiles: [prof({ id: "fnight0001", name: "NIGHT", ssid: "Night-{mac4}", macMode: "HARDWARE" })] }));
    expect((r.config["profiles"] as J[]).map((p) => p["id"])).toEqual(["p1", "fnight0001"]);
    expect(r.config["activeProfile"]).toBe("fnight0001");
    // the settings in effect are that profile's
    expect(r.config).toMatchObject({ ssid: "Night-7c31", channel: 1, macMode: "HARDWARE", iface: "swlan0" });
  });

  it("puts the defaults on the settings in effect and every profile; bands and width only on routers", () => {
    const d = doc({ profiles: [prof()], defaults: { txPower: 11, hidden: true, maxClients: 5, bands: ["2g"], width5: 40, tsAutoLogin: true } });
    const r = merge(phone(), d);
    for (const o of [r.config, ...(r.config["profiles"] as J[])]) expect(o).toMatchObject({ txPower: 11, hidden: true, maxClients: 5 });
    expect(r.config["bands"]).toBeUndefined();
    expect(r.config["tsAutoLogin"]).toBeUndefined();
    const rr = applySet({ config: router(), doc: d, device: rdev, managed: EMPTY_MANAGED });
    for (const o of [rr.config, ...(rr.config["profiles"] as J[])]) expect(o).toMatchObject({ txPower: 11, bands: ["2g"], width5: 40 });
  });

  it("the device's own values are back when the set drops a default, or another set follows", () => {
    const start = phone();
    const forced = merge(start, doc({ defaults: { txPower: 14, maxClients: 5, bandwidth40: true } }));
    const again = merge(forced.config, doc({ defaults: { txPower: 14, maxClients: 5, bandwidth40: true } }), { managed: forced.managed });
    expect(again.changed).toBe(false);
    expect(again.managed).toEqual(forced.managed);
    // one default dropped: only that one comes back
    const some = merge(again.config, doc({ defaults: { txPower: 14 } }), { managed: again.managed });
    for (const o of [some.config, ...(some.config["profiles"] as J[])]) expect(o).toMatchObject({ txPower: 14, maxClients: 10, bandwidth40: false });
    const none = merge(some.config, doc(), { managed: some.managed });
    expect(none.config).toEqual(start);
    expect(none.managed).toEqual(EMPTY_MANAGED);
    // changed on the device since: the change stays
    const edited = structuredClone(forced.config);
    (edited["profiles"] as J[])[1]!["txPower"] = 9;
    const kept = merge(edited, doc(), { managed: forced.managed });
    expect((kept.config["profiles"] as J[]).map((p) => p["txPower"])).toEqual([0, 9]);
  });

  it("the profile in use before the set's is back when the set's is removed", () => {
    const start = { ...phone(), ssid: "FieldNight", channel: 11, activeProfile: "p2" };
    const on = merge(start, doc({ profiles: [prof()], activeProfile: "fprof00001" }));
    expect(on.config["activeProfile"]).toBe("fprof00001");
    const other = merge(on.config, doc({ profiles: [prof({ id: "fprof00002", name: "Ops 2" })], activeProfile: "fprof00002" }), { managed: on.managed });
    const off = merge(other.config, doc(), { managed: other.managed });
    expect(off.config).toMatchObject({ activeProfile: "p2", ssid: "FieldNight" });
    expect(off.managed).toEqual(EMPTY_MANAGED);
  });

  it("an automatic 2.4 GHz channel and the radio's own width: only where the device takes them", () => {
    const d = doc({ profiles: [prof({ channel: 0, keepWidth24: true })], activeProfile: "fprof00001" });
    const r = merge(phone(), d);
    expect(r.config).toMatchObject({ channel: 0, keepWidth24: true });
    expect(allProblems(readPhoneConfig(r.config), "android")).toEqual([]);
    // an older version refuses channel 0: it keeps the channel it has
    const old = merge(phone(), d, { device: { ...dev, auto24: false } });
    expect(old.problems).toEqual([]);
    expect(old.config).toMatchObject({ channel: 6, bandwidth40: false });
    expect(old.config["keepWidth24"]).toBeUndefined();
    // the same set after its update, then with a fixed width again
    expect(merge(old.config, d).config).toMatchObject({ channel: 0, keepWidth24: true });
    const back = merge(r.config, doc({ profiles: [prof({ channel: 11, bandwidth40: true })], activeProfile: "fprof00001" }), { managed: r.managed });
    expect(back.config).toMatchObject({ channel: 11, bandwidth40: true });
    expect(back.config["keepWidth24"]).toBeUndefined();
  });

  it("the default 2.4 GHz width: as the radio is set, or a width that ends it", () => {
    const own = merge(phone(), doc({ defaults: { bandwidth40: false, keepWidth24: true } }));
    for (const o of [own.config, ...(own.config["profiles"] as J[])]) expect(o).toMatchObject({ keepWidth24: true });
    const fixed = merge(own.config, doc({ defaults: { bandwidth40: true } }));
    for (const o of [fixed.config, ...(fixed.config["profiles"] as J[])]) {
      expect(o["bandwidth40"]).toBe(true);
      expect(o["keepWidth24"]).toBeUndefined();
    }
  });

  it("uses the set's profile everywhere, or a schedule's while its window is open", () => {
    const d = doc({ profiles: [prof(), prof({ id: "fprof00002", name: "Late", ssid: "Late" })], activeProfile: "fprof00001" });
    const r = merge(phone(), d);
    expect(r.config["activeProfile"]).toBe("fprof00001");
    expect(r.config["ssid"]).toBe("Ops-Van 3");
    expect(r.summary).toContain('profile in use: "Default" → "Ops"');
    const s = merge(phone(), d, { schedules: { networks: {}, profile: "fprof00002" } });
    expect(s.config["activeProfile"]).toBe("fprof00002");
    expect(s.config["ssid"]).toBe("Late");
  });

  it("falls back to the first profile when the one in use goes with the set", () => {
    const first = merge(phone(), doc({ profiles: [prof()], activeProfile: "fprof00001" })).config;
    const r = merge(first, doc(), { managed: { ...EMPTY_MANAGED, profiles: ["fprof00001"] } });
    expect(r.config["activeProfile"]).toBe("p1");
    expect(r.config["ssid"]).toBe("FieldNet");
    expect((r.config["profiles"] as J[]).map((p) => p["id"])).toEqual(["p1", "p2"]);
    expect(r.summary).toContain('profile "Ops" removed');
  });

  it("keeps the device's own choice when the set names no profile", () => {
    const c = phone();
    c["activeProfile"] = "p2";
    Object.assign(c, { ssid: "FieldNight", channel: 11 });
    const r = merge(c, doc({ profiles: [prof()] }));
    expect(r.config["activeProfile"]).toBe("p2");
    expect(r.config["ssid"]).toBe("FieldNight");
  });
});

describe("applySet: clients", () => {
  it("adds the set's blocked clients and removes the ones it no longer has, keeping the device's own", () => {
    const c = { ...phone(), blockedMacs: ["0E:5E:A1:00:7C:50", "0e:5e:a1:00:7c:51"] };
    const r = merge(c, doc({ clients: { blocked: [{ mac: "0e-5e-a1-00-7c-52", label: "lost tablet" }, { mac: "0E:5E:A1:00:7C:50", label: "" }], fixed: [] } }),
      { managed: { ...EMPTY_MANAGED, blocked: ["0e:5e:a1:00:7c:51"] } });
    expect(r.config["blockedMacs"]).toEqual(["0E:5E:A1:00:7C:50", "0E:5E:A1:00:7C:52"]);
    expect(r.managed.blocked).toEqual(["0e:5e:a1:00:7c:52", "0e:5e:a1:00:7c:50"]);
    expect(r.summary).toContain("blocked clients: +1 −1");
  });

  it("gives fixed clients the same host number in each device's subnet, replacing a fixed address of the same MAC", () => {
    const d = doc({ networks: [net({ id: "fhome00001", name: "Home" })], clients: { blocked: [], fixed: [
      { mac: "0e:5e:a1:00:7c:40", network: "fhome00001", host: 30, label: "printer" },
      { mac: "0E:5E:A1:00:7C:60", network: "fhome00001", host: 31, label: "nas" },
    ] } });
    const r = merge(phone(), d);
    expect(r.problems).toEqual([]);
    expect(r.config["staticLeases"]).toEqual([
      { mac: "0E:5E:A1:00:7C:40", groupId: "fhome00001", ip: "192.168.44.30", label: "printer" },
      { mac: "0E:5E:A1:00:7C:60", groupId: "fhome00001", ip: "192.168.44.31", label: "nas" },
    ]);
    expect(r.managed.fixed).toEqual(["0e:5e:a1:00:7c:40", "0e:5e:a1:00:7c:60"]);
    // the same set on a router whose Home is elsewhere: the same host number there
    const c = router();
    groupsOf(c)[0] = group("g1", "Home", 77);
    c["staticLeases"] = [];
    expect((applySet({ config: c, doc: d, device: rdev, managed: EMPTY_MANAGED }).config["staticLeases"] as J[]).map((l) => l["ip"])).toEqual(["192.168.77.30", "192.168.77.31"]);
  });
});

describe("applySet: problems", () => {
  it("more than 8 networks", () => {
    const nets = Array.from({ length: 7 }, (_, i) => net({ id: `fnet00000${i + 1}`, name: `N${i}`, password: `net-pass-${i}x` }));
    const r = merge(phone(), doc({ networks: nets }));
    expect(r.problems).toEqual(["9 networks: a device has at most 8 (the set adds 7)"]);
  });

  it("not for networks the set doesn't bring (a set without networks here never blocks the device's own)", () => {
    const c = phone();
    for (let i = 0; i < 7; i++) groupsOf(c).push(group(`g${i + 3}`, `Own ${i}`, 60 + i));
    expect(merge(c, doc({ profiles: [prof()] })).problems).toEqual([]);
    expect(merge(c, doc({ networks: [net({ platforms: ["openwrt"] })] })).problems).toEqual([]);
  });

  it("a set's network with the password of the device's own", () => {
    const r = merge(phone(), doc({ networks: [net({ password: "home-pass-1" })] }));
    expect(r.problems).toEqual(['"Crew" (from the set) and the device\'s own "Home" have the same password: each network needs its own']);
  });

  it("an SSID longer than 32 bytes once filled in", () => {
    const r = applySet({ config: phone(), doc: doc({ profiles: [prof({ ssid: "Operations network {device}" })] }), device: { ...dev, name: "Field van number 12" }, managed: EMPTY_MANAGED });
    expect(r.problems).toEqual(['profile "Ops": the network name "Operations network Field van number 12" is longer than 32 bytes once filled in']);
  });

  it("a fixed host in the device's DHCP range, on the gateway, or used twice", () => {
    const fixed = (host: number, mac: string) => ({ mac, network: "fhome00001", host, label: "" });
    const c = phone();
    groupsOf(c)[0]!["dhcpStart"] = "192.168.44.20";
    const r = merge(c, doc({ networks: [net({ id: "fhome00001", name: "Home" })], clients: { blocked: [], fixed: [fixed(25, "0E:5E:A1:00:7C:61"), fixed(10, "0E:5E:A1:00:7C:62")] } }));
    expect(r.problems).toContain('fixed address of 0E:5E:A1:00:7C:61: 192.168.44.25 is in the DHCP range of "Home" on this device (192.168.44.20-192.168.44.200)');
    // .10 is the printer's (the device's own fixed address)
    expect(r.problems).toContain("Fixed IP 192.168.44.10 is used twice");
  });

  it("the device's own validator problems only when the set brings them", () => {
    // an exit node without internet: the device would refuse it
    const r = merge(phone(), doc({ networks: [net({ exitNodeIp: "100.64.0.9", internet: false })] }));
    expect(r.problems).toEqual(["Crew: An exit node needs Internet access turned on"]);
    // a configuration the validator already complains about (the simulated phone's: no BSSID) is not the set's problem
    const c = { ...phone(), bssid: "" };
    expect(merge(c, doc({ networks: [net()] })).problems).toEqual([]);
  });
});

describe("leaving a set", () => {
  it("keeps the set's items as the device's own, with new ids and every reference", () => {
    const d = doc({ networks: [net({ id: "fhome00001", name: "Home", password: "home-set-pass" }), net()], profiles: [prof()], activeProfile: "fprof00001" });
    const on = merge(phone(), d).config;
    const l = leaveSet(on);
    expect(l.changed).toBe(true);
    // the app's own rule for new ids (nextGroupId, nextProfileId: from the count + 1)
    expect(groupsOf(l.config).map((x) => x["id"])).toEqual(["g4", "g2", "g5"]);
    expect(g(l.config, "g2")!["canReach"]).toEqual(["g4"]);
    expect((l.config["staticLeases"] as J[])[0]!["groupId"]).toBe("g4");
    expect((l.config["usbLinks"] as J[])[0]!["canReach"]).toEqual(["g4"]);
    expect(l.config["activeProfile"]).toBe("p4");
    expect(allProblems(readPhoneConfig(l.config), "android")).toEqual([]);
    expect(leaveSet(l.config).changed).toBe(false);
  });
});

describe("schedule windows", () => {
  const w = (start: string, end: string, days: number[], timezone = "UTC") => ({ start, end, days, timezone });
  const at = (s: string) => new Date(s);

  it("open on their days between start and end", () => {
    // 2026-12-25 is a Friday (5)
    expect(at("2026-12-25T12:00:00Z").getUTCDay()).toBe(5);
    const day = w("08:00", "18:00", [5]);
    expect(windowOpenAt(day, at("2026-12-25T07:59:59Z"))).toBe(false);
    expect(windowOpenAt(day, at("2026-12-25T08:00:00Z"))).toBe(true);
    expect(windowOpenAt(day, at("2026-12-25T17:59:00Z"))).toBe(true);
    expect(windowOpenAt(day, at("2026-12-25T18:00:00Z"))).toBe(false);
    expect(windowOpenAt(day, at("2026-12-26T12:00:00Z"))).toBe(false);
  });

  it("run past midnight when the end is before the start", () => {
    const night = w("22:00", "06:00", [5]);
    expect(windowOpenAt(night, at("2026-12-25T23:00:00Z"))).toBe(true);
    expect(windowOpenAt(night, at("2026-12-26T05:59:00Z"))).toBe(true);
    expect(windowOpenAt(night, at("2026-12-26T06:00:00Z"))).toBe(false);
    expect(windowOpenAt(night, at("2026-12-26T23:00:00Z"))).toBe(false);
    expect(windowOpenAt(night, at("2026-12-25T05:00:00Z"))).toBe(false);
    expect(nextEdge(night, at("2026-12-25T12:00:00Z"))).toEqual({ at: at("2026-12-25T22:00:00Z"), open: true });
    expect(nextEdge(night, at("2026-12-25T22:00:00Z"))).toEqual({ at: at("2026-12-26T06:00:00Z"), open: false });
    expect(lastEdge(night, at("2026-12-26T03:10:00Z"))).toEqual({ at: at("2026-12-25T22:00:00Z"), open: true });
  });

  it("follow the wall clock of their time zone", () => {
    // Asia/Jerusalem is UTC+2 in December
    const tlv = w("08:00", "09:00", [5], "Asia/Jerusalem");
    expect(windowOpenAt(tlv, at("2026-12-25T06:30:00Z"))).toBe(true);
    expect(windowOpenAt(tlv, at("2026-12-25T08:30:00Z"))).toBe(false);
    expect(nextEdge(tlv, at("2026-12-25T00:00:00Z"))!.at).toEqual(at("2026-12-25T06:00:00Z"));
    // Nepal is UTC+5:45
    expect(nextEdge(w("10:00", "11:00", [0, 1, 2, 3, 4, 5, 6], "Asia/Kathmandu"), at("2026-12-25T00:00:00Z"))!.at).toEqual(at("2026-12-25T04:15:00Z"));
  });

  it("open when the clock jumps past a start in the skipped hour, and twice in the repeated one", () => {
    // Europe/Berlin: 2026-03-29 02:00 CET becomes 03:00 CEST (01:00 UTC); 2026-10-25 03:00 CEST becomes 02:00 CET (01:00 UTC)
    const spring = w("02:30", "04:00", [0], "Europe/Berlin");
    expect(windowOpenAt(spring, at("2026-03-29T00:59:00Z"))).toBe(false);
    expect(windowOpenAt(spring, at("2026-03-29T01:00:00Z"))).toBe(true);
    expect(nextEdge(spring, at("2026-03-29T00:00:00Z"))).toEqual({ at: at("2026-03-29T01:00:00Z"), open: true });
    expect(nextEdge(spring, at("2026-03-29T01:00:00Z"))).toEqual({ at: at("2026-03-29T02:00:00Z"), open: false });
    const autumn = w("02:15", "02:45", [0], "Europe/Berlin");
    expect(windowOpenAt(autumn, at("2026-10-25T00:20:00Z"))).toBe(true);
    expect(windowOpenAt(autumn, at("2026-10-25T00:50:00Z"))).toBe(false);
    expect(windowOpenAt(autumn, at("2026-10-25T01:20:00Z"))).toBe(true);
    expect(nextEdge(autumn, at("2026-10-25T00:50:00Z"))).toEqual({ at: at("2026-10-25T01:15:00Z"), open: true });
  });

  it("never open with no length or an unknown time zone", () => {
    expect(windowOpenAt(w("08:00", "08:00", [5]), at("2026-12-25T08:00:00Z"))).toBe(false);
    expect(windowOpenAt(w("08:00", "18:00", [5], "Mars/Olympus"), at("2026-12-25T12:00:00Z"))).toBe(false);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("Asia/Jerusalem")).toBe(true);
    expect(nextEdge(w("08:00", "08:00", [5]), at("2026-12-25T00:00:00Z"))).toBeNull();
  });

  it("decide the networks and the profile now", () => {
    const sched = (id: string, target: J, start: string, end: string, enabled = true) => ({ id, name: id, enabled, target, days: [5], start, end, timezone: "UTC" }) as never;
    const d = doc({ schedules: [
      sched("fsch000001", { kind: "network", network: "fnet000001" }, "08:00", "10:00"),
      sched("fsch000002", { kind: "network", network: "fnet000001" }, "12:00", "14:00"),
      sched("fsch000003", { kind: "profile", profile: "fprof00002" }, "09:00", "11:00"),
      sched("fsch000004", { kind: "network", network: "fnet000002" }, "00:00", "23:59", false),
    ] });
    expect(scheduleEffect(d, at("2026-12-25T09:30:00Z"))).toEqual({ networks: { fnet000001: true }, profile: "fprof00002" });
    expect(scheduleEffect(d, at("2026-12-25T11:30:00Z"))).toEqual({ networks: { fnet000001: false }, profile: null });
    expect(scheduleEffect(d, at("2026-12-25T13:00:00Z")).networks).toEqual({ fnet000001: true });
  });
});

describe("a set's document", () => {
  const input = (over: Partial<ConfigSetDocInput> = {}): ConfigSetDocInput => ({ ...structuredClone(EMPTY_CONFIG_SET_DOC), ...over } as ConfigSetDocInput);

  it("gets ids for new items and its passwords resolved", () => {
    expect(newFleetId()).toMatch(/^f[0-9a-z]{9}$/);
    const stored = doc({ networks: [net({ password: "stored-pass-1" })], halow: { config: { wifi: { sta_pass: "uplink-secret" }, lora: { link: { key: "link-key-1" } } } } });
    const n = normalizeSetDoc(input({
      networks: [
        { ...net(), password: SECRET_MASK },
        { ...net({ name: "New", id: undefined }), password: { generate: true } },
        { ...net({ name: "Typed", id: undefined }), password: "typed-pass-1" },
      ],
      profiles: [{ ...prof(), id: undefined }],
      clients: { blocked: [{ mac: "0e-5e-a1-00-7c-70", label: "" }], fixed: [] },
      schedules: [{ name: "s", enabled: true, target: { kind: "hotspot" }, days: [5, 1, 5], start: "08:00", end: "09:00", timezone: "UTC" }],
      halow: { config: { wifi: { sta_pass: SECRET_MASK }, lora: { link: { key: "new-key-2" } } } },
    }), stored, { generatePassword: () => "made-pass-9" });
    expect(n.problems).toEqual([]);
    expect(n.doc.networks.map((x) => x.password)).toEqual(["stored-pass-1", "made-pass-9", "typed-pass-1"]);
    expect(n.doc.networks.every((x) => /^f[0-9a-z]{9}$/.test(x.id))).toBe(true);
    expect(new Set(n.doc.networks.map((x) => x.id)).size).toBe(3);
    expect(n.doc.profiles[0]!.id).toMatch(/^f[0-9a-z]{9}$/);
    expect(n.doc.schedules[0]!.days).toEqual([1, 5]);
    expect(n.doc.clients.blocked[0]!.mac).toBe("0E:5E:A1:00:7C:70");
    expect(n.doc.halow.config).toEqual({ wifi: { sta_pass: "uplink-secret" }, lora: { link: { key: "new-key-2" } } });
    const masked = maskSetDoc(n.doc);
    expect(masked.networks.map((x) => x.password)).toEqual([SECRET_MASK, SECRET_MASK, SECRET_MASK]);
    expect(masked.halow.config).toEqual({ wifi: { sta_pass: SECRET_MASK }, lora: { link: { key: SECRET_MASK } } });
  });

  it("takes HaLow keys written with dots as the nested settings they are: their secrets masked and kept", () => {
    const n = normalizeSetDoc(input({ halow: { config: { "wifi.sta_pass": "dotted-secret", lora: { "link.key": "dotted-key-1" }, "sys.tz": "UTC" } } }), null);
    expect(n.problems).toEqual([]);
    expect(n.doc.halow.config).toEqual({ wifi: { sta_pass: "dotted-secret" }, lora: { link: { key: "dotted-key-1" } }, sys: { tz: "UTC" } });
    expect(maskSetDoc(n.doc).halow.config).toEqual({ wifi: { sta_pass: SECRET_MASK }, lora: { link: { key: SECRET_MASK } }, sys: { tz: "UTC" } });
    // the mask sent back with dots keeps the stored value
    const again = normalizeSetDoc(input({ halow: { config: { "wifi.sta_pass": SECRET_MASK, "lora.link.key": SECRET_MASK, "sys.tz": "UTC" } } }), n.doc);
    expect(again.doc.halow.config).toEqual(n.doc.halow.config);
  });

  it("refuses a mask with nothing stored", () => {
    const n = normalizeSetDoc(input({ networks: [{ ...net({ id: "fnew000001" }), password: SECRET_MASK }], halow: { config: { wifi: { sta_pass: SECRET_MASK } } } }), null);
    expect(n.problems).toEqual(['network "Crew": there is no stored password to keep: type one or generate one', "halow.config.wifi.sta_pass: there is no stored value to keep: type it"]);
  });

  it("has problems: names, references, passwords, schedules, HaLow keys", () => {
    const sched = (over: J) => ({ id: "fsch000001", name: "Nights", enabled: true, target: { kind: "hotspot" }, days: [1], start: "22:00", end: "06:00", timezone: "UTC", ...over });
    const p = setDocProblems(doc({
      profiles: [prof(), prof({ id: "fprof00002", name: "ops", channel5: 52 })],
      activeProfile: "fmissing01",
      networks: [net({ canReach: ["fnet000001", "fghost0001"] }), net({ id: "fnet000002", name: "Cams", password: "crew-pass-1", exitNodeIp: "8.8.8.8" })],
      clients: { blocked: [], fixed: [
        { mac: "0E:5E:A1:00:7C:71", network: "fnet000009", host: 20, label: "" },
        { mac: "0E:5E:A1:00:7C:72", network: "fnet000001", host: 21, label: "" },
        { mac: "0E:5E:A1:00:7C:73", network: "fnet000001", host: 21, label: "" },
      ] },
      schedules: [
        sched({}) as never, sched({ id: "fsch000002", name: "Zone", timezone: "Mars/Olympus" }) as never,
        sched({ id: "fsch000003", name: "Empty", start: "07:00", end: "07:00" }) as never,
        sched({ id: "fsch000004", name: "Net", target: { kind: "network", network: "fghost0001" } }) as never,
      ],
      halow: { config: { halow: { mesh_gw_id: 2 }, sys: { tz: "UTC" } } },
    }));
    expect(p.problems).toEqual(expect.arrayContaining([
      'two profiles are named "ops"',
      'profile "ops": 5 GHz channel 52 isn\'t supported',
      "the profile every device uses (fmissing01) is not a profile of the set",
      'network "Crew" can\'t reach itself',
      'network "Crew" reaches a network the set doesn\'t have (fghost0001)',
      'network "Cams": Exit node must be a Tailscale address (100.64.0.0/10)',
      '"Crew" and "Cams" have the same password: each network needs its own',
      "fixed address of 0E:5E:A1:00:7C:71: the set has no network fnet000009",
      'host 21 on "Crew" is the fixed address of 2 clients',
      'schedule "Zone": Mars/Olympus is not a time zone (such as Asia/Jerusalem or UTC)',
      'schedule "Empty": its window has no length (it starts and ends at 07:00)',
      'schedule "Net": the set has no network fghost0001',
    ]));
    expect(p.problems.some((x) => x.startsWith("halow.config.halow.mesh_gw_id:"))).toBe(true);
    expect(p.problems.some((x) => x.startsWith("halow.config.sys.tz"))).toBe(false);
    expect(setDocProblems(doc({ networks: [net()], profiles: [prof()], activeProfile: "fprof00001" })).problems).toEqual([]);
  });
});
