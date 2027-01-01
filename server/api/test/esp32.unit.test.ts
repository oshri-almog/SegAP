/*
 * ESP32 devices, pure parts (shared protocol.ts and esp32Config.ts): what a 0.3 device sends parses with its new keys
 * and a 0.2 one's as before; names of radios, ports and uplinks; defaults; secrets; the device's rules (esp32Problems). And what
 * the server makes of its networks on several radios: sets, address plan, access policy, routes.
 */
import { ownerPasswords } from "../src/services/configs.js";
import { describe, expect, it } from "vitest";
import {
  EMPTY_CONFIG_SET_DOC, EMPTY_MANAGED, ESP32_FACTS_UNKNOWN, allProblems, applySet, channels5g, esp32FactsOf, esp32Problems, esp32Warnings, isTrackPath, ownsPath,
  readPhoneConfig, wifiNames, withoutLink, type ConfigSetDoc, type Policy, type SetDevice,
  CAP_CARRIERS, CAP_ESP32, CAP_RADIO_5G, ESP32_OPS, ESP32_OP_INFO, ESP32_TEXTS, SECRET_MASK, carriersIn, carriersOf, coredumpResultSchema, esp32BoardOf,
  esp32Schema, firstCarrier, linkHalowSchema, maskEsp32Secrets, parseCarrier, rc32LoginWantedSchema, readEsp32, roleOf, settingsSchema, storageListQuerySchema,
  telSchema, unmaskEsp32Secrets, uplinkName,
} from "@segap/shared";
import { defaultP4Config } from "../../tools/agent-sim/src/esp32.js";
import { fleetIssues, nextFreeSubnet, renumber, soundSegments } from "../src/addressing/plan.js";
import { clearSecretsSql, encryptSecrets, maskSecrets, SEGAP_SECRET_PATHS, unmaskSecrets, type KeyRing } from "../src/crypto.js";
import { parseClients } from "../src/halow.js";
import { compile, type Fleet, type FleetDevice } from "../src/policy/compile.js";
import { planMachines } from "../src/tailscale/machines.js";

type J = Record<string, any>;

const doc = (): J => ({
  groups: [
    { id: "g1", name: "Home", on: ["halow:u2", "wifi:u3", "wifi:u2"] },
    { id: "g2", name: "Bench", on: ["usbeth"] },
    { id: "g3", name: "Old" },
  ],
  usbLinks: [
    { id: "u1", mode: "RC32_ROUTER", halow: { mode: "sta", ssid: "Field", password: "field-pass" } },
    { id: "u2", mode: "PHONE_ROUTER", halow: { mode: "ap", password: "" } },
    { id: "u3", mode: "PHONE_ROUTER", halow: null },
  ],
  esp32: { uplinks: ["usb:u1", "eth"], wifi: [{ ssid: "Office", password: "office-pass" }, { ssid: "Cafe" }], gps: { mode: "uart", rx: 33 } },
});

describe("ESP32 telemetry and requests", () => {
  const tel = (router: J, rest: J = {}) => telSchema.parse({ t: "tel", time: 1, seq: 1, phone: {}, router, ...rest });

  it("keeps the new keys of 0.3 and needs none of them", () => {
    const old = { uptimeS: 5, radios: [{ name: "radio0", band: "2g", channel: 1 }], warnings: [] };
    expect(tel(old).router).toEqual(old);
    const segment = { group: "g1", on: "wifi:u2", cidr: "10.192.15.128/26", gateway: "10.192.15.129", up: true, first: false, clients: 1 };
    const t = tel(
      { ...old, segments: [segment], ports: [{ name: "eth", present: true, role: "wan" }], gps: { state: "fix", sats: 8 }, storage: { path: "/sd", state: "READY", totalMB: 29_000 }, safeMode: 1 },
      {
        phone: { location: { lat: 1, lon: 2, source: "board", from: "0E5EA1000002", sats: 8 }, clients: [{ mac: "0e:5e:a1:00:00:01", on: "radio0" }] },
        rc32: [{ linkId: "u2", where: "hub 2", owns: ["usb", "wifi"], login: "asked", pending: true }],
        uplinks: [{ name: "usb.u1", link: "u1", up: true, state: "ACTIVE", current: true }],
      },
    );
    expect(t.router).toMatchObject({ segments: [segment], ports: [{ name: "eth", role: "wan" }], gps: { state: "fix" }, storage: { state: "READY" }, safeMode: 1 });
    expect(t.phone.location).toMatchObject({ source: "board", from: "0E5EA1000002" });
    expect(t.phone.clients[0]!.on).toBe("radio0");
    expect(t.rc32[0]).toMatchObject({ where: "hub 2", owns: ["usb", "wifi"], login: "asked", pending: true });
    expect(t.uplinks![0]).toMatchObject({ link: "u1", current: true });
  });

  it("has a role and a cap for every request", () => {
    expect(Object.keys(ESP32_OP_INFO).sort()).toEqual([...ESP32_OPS].sort());
    expect(coredumpResultSchema.parse({ size: 0 })).toEqual({ size: 0 });
    expect(rc32LoginWantedSchema.safeParse({ serial: "0E5EA1000002", tried: "stored" }).success).toBe(true);
  });

  it("takes the stored settings of a server from before, and no path out of the card", () => {
    const before = { retention: { rawDays: 30, fiveMinDays: 180, hourDays: 1095 }, telemetry: { intervalS: 60, watchIntervalS: 5, location: true } };
    expect(settingsSchema.parse(before)).toEqual(before);
    expect(storageListQuerySchema.parse({})).toEqual({ dir: "" });
    // the device takes no "/" at the ends
    for (const [dir, sent] of [["/log/", "log"], ["/", ""], ["track/2027", "track/2027"]]) expect(storageListQuerySchema.parse({ dir }).dir).toBe(sent);
    for (const dir of ["../x", "/log/../..", "/log//x", "/./track", "track.", "a\\b", "/track /x"]) expect(storageListQuerySchema.safeParse({ dir }).success).toBe(false);
  });
});

describe("ESP32 configuration", () => {
  it("reads the names of radios, ports and uplinks", () => {
    expect(parseCarrier("halow:u2")).toEqual({ kind: "halow", linkId: "u2" });
    expect(parseCarrier("eth")).toEqual({ kind: "eth", linkId: null });
    for (const x of ["usb:u2", "wifi:", "radio1", "wifi"]) expect(parseCarrier(x)).toBeNull();
    expect(["usb.u1", "usb:u1", "usb", "usbport", "lan", "auto"].map(uplinkName)).toEqual(["usb:u1", "usb:u1", "usb", "usbport", null, null]);
  });

  it("gives a network's own addresses to the same radio whatever the order of `on`", () => {
    const c = doc();
    expect(carriersIn(c)).toEqual(["radio0", "eth", "usbeth", "usbport", "wifi:u2", "wifi:u3", "halow:u2", "halow:u3"]);
    expect(firstCarrier(c, c.groups[0].on)).toBe("wifi:u2");
    expect(firstCarrier(c, [])).toBeNull();
    expect(carriersOf(c.groups[2])).toEqual(["radio0"]);
  });

  it("takes a port's role from where it is named", () => {
    expect([roleOf(doc(), "eth"), roleOf(doc(), "usbeth"), roleOf(doc(), "usbport")]).toEqual(["wan", "lan", "off"]);
    // a 0.2 document: Ethernet is in the default uplinks
    expect(roleOf({ groups: [] }, "eth")).toBe("wan");
  });

  it("fills in defaults for showing, and keeps what it doesn't know", () => {
    const e = readEsp32({ esp32: { gps: { mode: "uart", rx: 33, later: 1 }, uplinkFailbackS: "60", eth: null, usbPort: { address: { ip: "10.0.0.2" } } } });
    expect(e.gps).toMatchObject({ mode: "uart", rx: 33, tx: -1, setClock: true, later: 1 });
    expect([e.uplinks, e.uplinkFailbackS, e.security, e.storage.enabled, e.usbPort.use]).toEqual([["usb", "wifi", "eth"], 60, "wpa2", false, "console"]);
    expect([e.eth.module, e.eth.address, e.usbPort.address]).toEqual([undefined, null, { ip: "10.0.0.2" }]);
    readEsp32({}).uplinks.push("x");
    expect(readEsp32({}).uplinks).toHaveLength(3);
    expect(esp32Schema.parse({ ...doc().esp32, later: true })).toEqual({ ...doc().esp32, later: true });
    expect(esp32Schema.safeParse({ uplinks: [] }).success).toBe(false);
    expect(linkHalowSchema.safeParse({ mode: "ap", bw: 3 }).success).toBe(false);
  });

  it("masks and keeps the Wi-Fi and HaLow passwords", () => {
    const c = doc();
    maskEsp32Secrets(c);
    expect([c.esp32.wifi[0].password, c.usbLinks[0].halow.password, c.usbLinks[1].halow.password]).toEqual([SECRET_MASK, SECRET_MASK, ""]);
    expect("password" in c.esp32.wifi[1]).toBe(false);
    c.esp32.wifi.reverse();
    c.usbLinks.reverse();
    unmaskEsp32Secrets(c, doc());
    expect([c.esp32.wifi[1].password, c.usbLinks[2].halow.password]).toEqual(["office-pass", "field-pass"]);
  });

  it("knows a device by its caps", () => {
    expect(esp32BoardOf(["openwrt"])).toBeNull();
    expect(esp32BoardOf([CAP_ESP32])).toMatchObject({ carriers: false, bands: ["2g"], remote: false });
    expect(esp32BoardOf([CAP_ESP32, CAP_CARRIERS, CAP_RADIO_5G], "ESP32-C5")).toMatchObject({ carriers: true, bands: ["2g", "5g"], chip: "ESP32-C5" });
    expect(ESP32_TEXTS.carrierShared("Home", "Bench", "eth")).toBe("Home and Bench are both on eth: one radio or port carries one network");
  });
});

/** A valid configuration of the simulated device with [change] made. */
const p4 = (change: (c: J) => void = () => {}): J => {
  const c = defaultP4Config() as J;
  change(c);
  return c;
};
const facts = { ...ESP32_FACTS_UNKNOWN, chip: "ESP32-C6", boards: [
  { serial: "0E5EA1000001", wifi: false, halowAp: false, mesh: false, client: true }, { serial: "0E5EA1000002", wifi: true, halowAp: true, mesh: true, client: true }] };

describe("the device's rules (esp32Problems)", () => {
  const says = (change: (c: J) => void, f = facts) => esp32Problems(p4(change), f);

  it("accepts the simulated device's configuration, and what 0.2 wrote", () => {
    expect(allProblems(readPhoneConfig(p4()), "openwrt", facts)).toEqual([]);
    const old = p4((c) => {
      c.groups = [c.groups[0]];
      delete c.groups[0].on;
      for (const k of ["halow", "shareBoard"]) for (const l of c.usbLinks) delete l[k];
      for (const p of c.profiles) delete p.radios;
      c.esp32 = { uplinks: ["usb", "wifi", "eth"], wifi: [{ ssid: "Office", password: SECRET_MASK }], security: "wpa2wpa3" };
    });
    expect(allProblems(readPhoneConfig(old), "openwrt", facts)).toEqual([]);
  });

  it("names every refusal in the device's words", () => {
    const cases: [(c: J) => void, string][] = [
      [(c) => { c.groups[0].on = ["radio0", "usb:u2"]; }, "Home: 'usb:u2' is not a radio or port of this device"],
      [(c) => { c.groups[0].on = ["radio0", "radio0"]; }, "Home: this device's own radio is named twice"],
      [(c) => { c.groups[1].on = ["halow:u2"]; }, "Home and Yard cams are both on HaLow of RC32 A: one radio or port carries one network"],
      [(c) => { c.groups[1].on = ["radio0"]; }, "Home and Yard cams are both on this device's own radio: it carries one network (several come with version 0.3.1)"],
      [(c) => { c.groups[0].on = ["wifi:u1"]; }, "Home: Wi-Fi of XIAO needs the USB link XIAO to get its internet from this device"],
      [(c) => { c.groups[0].on = ["eth"]; c.esp32.uplinks = ["eth"]; }, "Home: Ethernet is an uplink: take it out of the uplinks first"],
      [(c) => { c.groups[0].on = ["halow:u1"]; c.usbLinks[0] = { ...c.usbLinks[0], mode: "PHONE_ROUTER", internetSource: false, halow: { mode: "ap" } }; }, "Home: XIAO can't be an access point: this XIAO has HaLow client only"],
      [(c) => { c.groups[0].ssid = "Same"; c.groups[1].ssid = "Same"; }, "Home and Yard cams have the same Wi-Fi name on different radios: give one of them its own"],
      [(c) => { c.groups[0].uplink = "wan"; }, "Home: 'wan' is not an uplink of this device"],
      [(c) => { c.groups[0].uplink = "usb.u2"; }, "Home: the USB link RC32 A is not an internet source"],
      [(c) => { c.groups[0].devicesSeeEachOther = false; }, "Home: devices on Wi-Fi of RC32 A can always reach each other - switch \"Devices see each other\" on"],
      [(c) => { c.esp32.security = "wpa3"; }, "Home: RC32 boards can do WPA2 only: set security to WPA2 + WPA3, or take Wi-Fi of RC32 A out"],
      [(c) => { c.bands = ["5g"]; }, "The own radio (ESP32-C6) has 2.4 GHz only"],
      [(c) => { c.profiles[0].radios["wifi:u2"].channel = 13; }, "Profile Default: channel of Wi-Fi of RC32 A must be 1-11, or 0 for automatic"],
      [(c) => { c.profiles[0].radios["halow:u2"] = {}; }, "Profile Default: 'halow:u2' is not a HaLow board's radio"],
      [(c) => { c.usbLinks[1].halow.mode = "sta"; }, "RC32 A: as a HaLow client the board gives internet to this device: change the direction first"],
      [(c) => { c.usbLinks[0].halow.password = ""; }, "XIAO: HaLow password is missing: type it, or switch \"open network\" on"],
      [(c) => { c.usbLinks[0].halow.bases = ["here"]; }, "XIAO: 'here' is not a HaLow address (BSSID)"],
      [(c) => { for (const i of [1, 3]) c.usbLinks[i].halow = { mode: "mesh_gw", ssid: "M", password: "mesh-pass-1" }; }, "RC32 A and RC32 C are gateways of the same mesh: give them different mesh names"],
      [(c) => { c.esp32.uplinks = ["usb:u1", "usb.u1"]; }, "Uplinks: usb.u1 is named twice"],
      [(c) => { c.esp32.uplinks = []; }, "Uplinks: name at least one"],
      [(c) => { c.esp32.uplinkProbe = { hosts: ["10.0.0.1"] }; }, "Uplinks: '10.0.0.1' is not a public address"],
      [(c) => { c.esp32.uplinkProbe = { hosts: ["1.1.1.1", "8.8.8.8", "9.9.9.9"] }; }, "Uplinks: at most 2 addresses for the internet check"],
      [(c) => { c.usbLinks[1].halow.channel = 999; }, "RC32 A: HaLow channel must be 1-255, or 0 for automatic"],
      [(c) => { c.usbLinks[1].halow.txPower = 31; }, "RC32 A: HaLow power must be 1-30 dBm, or 0 to leave it"],
      [(c) => { c.usbLinks[1].halow.maxStations = 9; }, "RC32 A: HaLow devices must be 1-8, or 0 to leave it"],
      [(c) => { c.esp32.usbPort.use = "console"; c.groups[0].on = ["usbport"]; }, "USB port: Home needs it as a network port"],
      [(c) => { c.esp32.eth = { module: "w5500", pins: { cs: 20, int: 20 } }; }, "GPIO20 is used by Ethernet and Ethernet"],
      [(c) => { c.esp32.gps = { mode: "on" }; }, "GPS: mode must be off, auto or uart"],
      [(c) => { c.esp32.storage.logDays = 0; }, "SD card: days must be 1-365"],
      [(c) => { c.groups[0].on = ["wifi:u2"]; c.staticLeases = [{ mac: "0E:5E:A1:00:00:40", groupId: "g1", ip: "192.168.44.9", label: "" }]; },
        "Fixed IP for 0E:5E:A1:00:00:40: Home is only on HaLow boards now, which can't give fixed IPs"],
    ];
    for (const [change, text] of cases) expect(says(change)).toContain(text);
  });

  it("refuses nothing because of a board or link it doesn't know", () => {
    const gone = (c: J) => { c.groups[0].on.push("wifi:u9"); };
    expect(says(gone)).toEqual([]);
    expect(esp32Warnings(p4(gone))).toEqual(["Home: the USB link of 'wifi:u9' no longer exists, so the network isn't on that board"]);
    const nowhere = (c: J) => { c.groups[1].on = []; c.usbLinks[3].halow = null; };
    expect(says(nowhere)).toEqual([]);
    // switched off for the night, or gone from the board: the device leaves that HaLow off and says so
    expect(says((c) => { c.groups[1].enabled = false; })).toEqual([]);
    expect(says((c) => { c.groups[1].on = []; })).toEqual([]);
    expect(esp32Warnings(p4(nowhere))).toEqual(['Yard cams is on no radio or port: choose one under "Radios and ports"']);
    expect(says((c) => { nowhere(c); c.groups[1].on = ["radio0"]; c.groups[0].on = ["radio0"]; c.usbLinks[1].halow = null; }, { ...facts, nets: 8 })).toEqual([]);
  });

  it("knows the 5 GHz channels of a C5 by country", () => {
    const c5 = { ...facts, bands: ["2g", "5g"] as ("2g" | "5g")[] };
    const on = (channel5: number, country: string) => says((c) => Object.assign(c, { bands: ["5g"], channel5, width5: 40, esp32: { ...c.esp32, country } }), c5);
    expect([on(149, "US"), on(36, "")]).toEqual([[], []]);
    expect(on(149, "")).toEqual(["Channels 149 to 165 (5.8 GHz) need a country: choose it first"]);
    expect(on(149, "JP")).toEqual(["Channel 149 is not allowed in JP"]);
    expect(on(100, "US")).toEqual(["Channel 100 is reserved for radar: this device may not open a hotspot on it"]);
    expect([channels5g("YE"), channels5g("ID").includes(165)]).toEqual([[], false]);
  });

  it("names a network that shares the profile's name with an earlier one on another radio, once", () => {
    expect([...wifiNames(p4())]).toEqual([["g1", "SimP4"], ["g2", "SimP4 Yard cams"]]);
    expect([...wifiNames(p4((c) => { c.groups[1].name = "x".repeat(40); })).values()][1]).toHaveLength(32);
    // without `on` nobody asked for it: 0.2's documents stay
    expect([...wifiNames(p4((c) => { for (const g of c.groups) delete g.on; })).values()]).toEqual(["SimP4", "SimP4"]);
  });

  it("takes what the boards can from their last status", () => {
    const f = esp32FactsOf(esp32BoardOf([CAP_ESP32, CAP_RADIO_5G], "ESP32-C5"), [
      { serial: "0e5ea1000001", status: { sys: { caps: { wifi: false } } } }, { serial: "0E5EA1000002", status: { sys: { caps: { halow_modes: ["off", "ap", "sta", "mesh_gw"] } } } },
      { serial: "0E5EA1000003", status: null }]);
    expect(f.boards).toEqual([{ serial: "0E5EA1000001", wifi: false, halowAp: false, mesh: false, client: true }, { serial: "0E5EA1000002", wifi: true, halowAp: true, mesh: true, client: true }]);
    expect([f.bands, f.chip]).toEqual([["2g", "5g"], "ESP32-C5"]);
    expect([ownsPath(["wifi", "wan.ifs.usb"], "wifi.ap_ssid"), ownsPath(["wifi"], "wifi_x"), ownsPath(["wan.ifs.usb"], "wan.ifs.eth.dhcp")]).toEqual([true, false, false]);
  });

  it("forgets a deleted link everywhere", () => {
    const c = withoutLink(readPhoneConfig(p4((x) => { x.esp32.uplinkCheck = { "usb:u1": "gateway" }; x.groups[0].uplink = "usb:u1"; })), "u1") as J;
    expect([c.esp32.uplinks, c.esp32.uplinkCheck, c.groups[0].uplink]).toEqual([["wifi"], {}, "auto"]);
    const d = withoutLink(readPhoneConfig(p4()), "u2") as J;
    expect([d.groups[0].on, d.profiles[0].radios, d.groups[0].canReach]).toEqual([["radio0"], {}, []]);
  });
});

describe("config sets on a device with several radios", () => {
  const net = (id: string, name: string, over: J = {}): J => ({ id, name, password: `${name.toLowerCase()}-set-1`, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "",
    leaseHours: 12, tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["openwrt"], ...over });
  const prof = (over: J = {}): J => ({ id: "fprof00001", name: "Ops", ssid: "Ops", channel: 1, hidden: false, maxClients: 8, strictIsolation: true, band5: false, channel5: 0, txPower: 0,
    bandwidth40: false, ...over });
  const set = (over: Partial<ConfigSetDoc>): ConfigSetDoc => ({ ...structuredClone(EMPTY_CONFIG_SET_DOC), ...over });
  const dev = (c: J, over: Partial<SetDevice> = {}): SetDevice => ({ platform: "openwrt", name: "P4", mac4: "00f4", site: null, bands: ["2g"], carriers: carriersIn(c), routes: true, ...over });
  const merge = (c: J, doc: ConfigSetDoc, over: Partial<SetDevice> = {}) => applySet({ config: c, doc, device: dev(c, over), managed: EMPTY_MANAGED });
  const on = (c: J, id: string) => c.groups.find((g: J) => g.id === id)?.on;
  const three = [net("fnet000001", "Home"), net("fnet000002", "Crew"), net("fnet000003", "Guests")] as never[];

  it("brings every network, and never takes a board's radio by itself", () => {
    const r = merge(p4(), set({ networks: three }));
    expect(r.problems).toEqual([]);
    // Home is taken over with its radios; the own radio is held, so the others wait for somebody to choose
    expect([on(r.config, "fnet000001"), on(r.config, "fnet000002"), on(r.config, "fnet000003")]).toEqual([["radio0", "wifi:u2", "halow:u2"], [], []]);
    expect(r.summary).toContain('network "Crew" is on no radio yet: choose one on the device');
    expect(merge(r.config as J, set({ networks: three })).changed).toBe(false);
  });

  it("gives a new network the own radio when it is free, or always when it carries several", () => {
    const free = p4((c) => { c.groups[0].on = ["wifi:u2"]; });
    expect(on(merge(free, set({ networks: [three[1]!] })).config, "fnet000002")).toEqual(["radio0"]);
    const many = merge(p4(), set({ networks: three }), { multinet: true });
    expect([many.problems, on(many.config, "fnet000002"), on(many.config, "fnet000003")]).toEqual([[], ["radio0"], ["radio0"]]);
  });

  it("everyRadio takes the free Wi-Fi radios of access points, and no other board's", () => {
    const c = p4((x) => { x.groups[0].on = ["radio0", "halow:u2"]; });
    // u2 and u4 are access points; u3 is only connected
    expect(on(merge(c, set({ networks: [{ ...net("fnet000002", "Crew"), everyRadio: true }] as never[] })).config, "fnet000002")).toEqual(["wifi:u2", "wifi:u4"]);
  });

  it("cuts what the device can't do and says so", () => {
    const r = merge(p4(), set({ networks: [net("fnet000001", "Home", { exitNodeIp: "100.64.0.9", exitNodeName: "gate", shareSubnet: true, uplink: "wwan" })] as never[],
      profiles: [prof({ band5: true, bands: ["2g", "5g"], width5: 80, channel5: 36, boardChannels: [3, 9] })] as never[], defaults: { bands: ["5g"] } }), { routes: false });
    expect(r.problems).toEqual([]);
    expect((r.config as J).groups[0]).toMatchObject({ exitNodeIp: "", shareSubnet: false, uplink: "auto" });
    expect((r.config as J).profiles.find((p: J) => p.id === "fprof00001")).toMatchObject({ bands: ["2g"], band5: false, width5: 40, radios: { "wifi:u2": { channel: 3 }, "wifi:u3": { channel: 9 } } });
    expect((r.config as J).bands).toEqual(["2g"]);
    expect(r.summary.filter((l) => /this device/.test(l))).toHaveLength(3);
    // a C5 serves one band at a time
    const c5 = merge(p4(), set({ profiles: [prof({ bands: ["2g", "5g"] })] as never[] }), { bands: ["2g", "5g"] });
    expect((c5.config as J).profiles.at(-1).bands).toEqual(["5g"]);
  });

  it("keeps the networks of a device that goes back to 0.2.1 and comes again", () => {
    const doc = set({ networks: three });
    const first = merge(p4((c) => { c.groups.pop(); }), doc);
    (first.config as J).groups[1].on = ["wifi:u4"];
    const old: SetDevice = { platform: "openwrt", name: "P4", mac4: "00f4", site: null, bands: ["2g"], oneNetwork: true };
    const visit = applySet({ config: first.config, doc, device: old, managed: first.managed });
    expect([visit.changed, visit.problems]).toEqual([false, []]);
    const back = applySet({ config: visit.config, doc, device: dev(visit.config as J), managed: visit.managed });
    expect([back.changed, on(back.config, "fnet000002")]).toEqual([false, ["wifi:u4"]]);
  });

  it("leaves fixed addresses out where only HaLow boards carry the network", () => {
    const c = p4((x) => { x.groups[0].on = ["wifi:u2"]; });
    const clients = { blocked: [], fixed: [{ mac: "0e:5e:a1:00:00:40", network: "fnet000001", host: 20, label: "door" }] };
    const r = merge(c, set({ networks: [three[0]!], clients }));
    expect([r.problems, (r.config as J).staticLeases]).toEqual([[], []]);
    expect(r.summary.at(-1)).toBe('network "Home" is only on Wi-Fi of RC32 A, which can\'t give fixed addresses');
    expect((merge(p4(), set({ networks: [three[0]!], clients })).config as J).staticLeases).toHaveLength(1);
  });
});

describe("its secrets on the server", () => {
  const ring = { current: { id: "a", key: Buffer.alloc(32, 7) }, old: [] } as KeyRing;
  it("are stored encrypted, shown masked, and found again by id or Wi-Fi name", () => {
    const c = p4();
    const enc = encryptSecrets(ring, c, SEGAP_SECRET_PATHS);
    expect(JSON.stringify(enc)).not.toMatch(/office-pass|depot-halow-pass|home-pass/);
    const shown = maskSecrets(enc, SEGAP_SECRET_PATHS) as J;
    expect([shown.esp32.wifi[0].password, shown.usbLinks[0].halow.password]).toEqual([SECRET_MASK, SECRET_MASK]);
    shown.esp32.wifi.unshift({ ssid: "New", password: SECRET_MASK });
    shown.usbLinks.reverse();
    const back = unmaskSecrets(shown, c, SEGAP_SECRET_PATHS) as J;
    // a name nobody has a password for stays masked: the device says what it lacks
    expect(back.esp32.wifi.map((w: J) => w.password)).toEqual([SECRET_MASK, "office-pass-1"]);
    expect(back.usbLinks[3].halow.password).toBe("depot-halow-pass");
    expect(() => unmaskSecrets({ groups: [{ id: "g9", password: SECRET_MASK }] }, c, SEGAP_SECRET_PATHS)).toThrow(/masked secret/);
    expect(clearSecretsSql("config", SEGAP_SECRET_PATHS)).toContain("'{halow,password}'");
  });
});

describe("its networks' further subnets", () => {
  const seg = "10.192.15.192/26";
  const device = (over: Partial<FleetDevice> = {}): FleetDevice => ({
    id: "00000000-0000-4000-8000-0000000000f4", name: "P4", platform: "openwrt", caps: ["esp32"], online: true, engine: null, staticLeases: [], clients: [], tailnetIp: "100.64.0.4", aclRev: null, status: null,
    groups: [{ id: "g1", name: "Home", gateway: "10.192.8.1", prefix: 24, enabled: true, internet: true, tailscale: true, shareSubnet: true, devicesSeeEachOther: true, canReach: [], more: [seg] }],
    usbLinks: [{ id: "u2", serial: "0E5EA1000002", enabled: true, remoteSubnets: [], sharedIp: "10.48.12.2" }, { id: "u3", serial: "0E5EA1000003", enabled: true, remoteSubnets: [], sharedIp: null }], ...over });
  const fleet = (d: FleetDevice): Fleet => ({ devices: [d], tailnet: { machines: [], groups: {} } });
  const policy = (dst: string): Policy => ({ version: 1, sets: {}, tailnet: { manage: true },
    rules: [{ id: "r1", name: "admins", enabled: true, action: "allow", src: ["autogroup:admin"], dst: [dst], ports: ["tcp:80"] }] }) as unknown as Policy;
  const dstOf = (dst: string) => compile(policy(dst), fleet(device())).grants.flatMap((g) => g.dst).sort();

  it("belong to their network in the tailnet's grants, and a shared board to its device", () => {
    expect(dstOf("network:Home")).toEqual(["10.192.15.192/26", "10.192.8.0/24"]);
    expect(dstOf("segap:00000000-0000-4000-8000-0000000000f4")).toEqual(["10.48.12.2", "100.64.0.4"]);
    expect([dstOf("board:0E5EA1000002"), dstOf("board:0E5EA1000003")]).toEqual([["10.48.12.2"], []]);
  });

  it("are left alone by the address plan while there is room, and count in its overlaps", () => {
    const c = { groups: [{ id: "g1", gateway: "10.192.8.1", prefix: 24 }] };
    expect(nextFreeSubnet(c, "10.192.8.0/22", 24, ["10.192.9.0/26"])).toBe("10.192.10.0/24");
    expect(nextFreeSubnet(c, "10.192.8.0/23", 24, ["10.192.9.0/26"])).toBe("10.192.9.0/24");
    expect(renumber({ groups: [{ id: "g2", name: "n", gateway: "192.168.1.1", prefix: 24 }] }, "10.192.8.0/23", 24, ["10.192.8.0/26"]).moves[0]!.to).toBe("10.192.9.0/24");
    const nets = [{ deviceId: "a", name: "P4", block: null, networks: [{ id: "g1", name: "Home", cidr: "10.192.8.0/24", enabled: true, segments: [{ on: "wifi:u2", cidr: seg }] }] },
      { deviceId: "b", name: "Van", block: null, networks: [{ id: "g1", name: "Crew", cidr: "10.192.15.0/24", enabled: true }] }];
    expect(fleetIssues(nets).map((i) => i.message)).toEqual([`Home on P4 (${seg}) overlaps Crew on Van (10.192.15.0/24)`, `Crew on Van (10.192.15.0/24) overlaps Home on P4 (${seg})`]);
  });

  it("count in the tailnet's rules only where a device may have them", () => {
    const at = (cidr: string) => ({ cidr });
    const a = { id: "a", block: "10.192.8.0/21", networks: ["10.192.8.0/24"], segments: ["0.0.0.0/0", "10.192.8.0/21", "10.192.15.192/26", "10.49.130.0/26", "172.29.130.0/26", "192.168.1.0/26", "100.64.0.0/26", "10.192.17.0/26", "10.49.131.0/26"].map(at) };
    const b = { id: "b", block: "10.192.16.0/21", networks: ["10.192.17.0/24"], segments: [at("10.49.131.0/26")] };
    const r = soundSegments([a, b]);
    expect(r.get("a")!.map((x) => x.cidr)).toEqual(["10.192.15.192/26", "10.49.130.0/26", "172.29.130.0/26"]);
    expect(r.get("b")).toEqual([]);                     // who is right can't be told
    expect(soundSegments([{ ...a, block: null }]).get("a")!.map((x) => x.cidr)).toEqual(["10.49.130.0/26", "172.29.130.0/26", "10.49.131.0/26"]);
  });

  it("aren't approved for a board's address that two devices share, and that is named", () => {
    const m = (n: string, enabledRoutes: string[] = []) => ({ nodeId: n, name: n, tags: ["tag:segap-node"], online: true, lastSeen: null, owner: null, enabledRoutes, advertisedRoutes: ["10.48.1.2/32", "10.192.8.0/21"] });
    const c = (n: string, deviceId = n) => ({ nodeId: n, deviceId, deviceName: n, kind: "device" as const, network: null, name: n, boards: ["10.48.1.2/32"] });
    expect(planMachines([c("p1"), c("p2")], [m("p1"), m("p2")], "10.192.0.0/12", 0).approvals.map((x) => x.routes)).toEqual([["10.192.8.0/21"], ["10.192.8.0/21"]]);
    expect(planMachines([c("p1"), c("p2")], [m("p1"), m("p2")], null, 0).approvals).toEqual([]);
    expect(planMachines([c("p1", "d"), c("p2", "d")], [m("p1"), m("p2")], null, 0).approvals).toHaveLength(2);         // an old and a new machine of one device
    const dev = (id: string, ip: string) => ({ deviceId: id, name: id, block: null, networks: [], boards: [{ name: `RC32 ${id}`, ip }] });
    expect(fleetIssues([dev("A", "10.48.1.2"), dev("B", "10.48.1.2"), dev("C", "10.48.3.2")]).map((i) => [i.deviceId, i.kind, i.message])).toEqual([
      ["A", "same-board", "RC32 A on A and RC32 B on B are both shared with the tailnet as 10.48.1.2: give one of the two USB links other addresses"],
      ["B", "same-board", "RC32 B on B and RC32 A on A are both shared with the tailnet as 10.48.1.2: give one of the two USB links other addresses"]]);
  });

  it("are approved as routes, with the boards it shares", () => {
    const m = { nodeId: "n1", name: "segap-p4-00f4", tags: ["tag:segap-node"], online: true, lastSeen: null, owner: null, enabledRoutes: [], advertisedRoutes: ["10.192.8.0/21", "10.48.12.2/32", "192.168.1.0/24"] };
    const claim = { nodeId: "n1", deviceId: "d", deviceName: "P4", kind: "device" as const, network: null, name: "segap-p4-00f4", boards: ["10.48.12.2/32"] };
    expect(planMachines([claim], [m], "10.192.0.0/12", 0).approvals[0]!.routes).toEqual(["10.192.8.0/21", "10.48.12.2/32"]);
    expect(planMachines([claim], [m], null, 0).approvals[0]!.routes).toEqual(["10.48.12.2/32"]);
  });
});

describe("positions in a clients list", () => {
  it("count when they are the unit's own", () => {
    const unit = (over: J) => parseClients({ units: [{ name: "u", ...over }] })!.units[0]!.pos;
    expect(unit({ lat: 32.1, lon: 34.8, fix_s: 20 })).toEqual({ lat: 32.1, lon: 34.8, fixS: 20 });
    expect([unit({}), unit({ lat: 32.1, lon: 34.8, ps: 1 }), unit({ lat: 0, lon: 0 }), unit({ lat: 95, lon: 1 })]).toEqual([null, null, null, null]);
    expect([isTrackPath("/track/x.csv"), isTrackPath("TRACK"), isTrackPath("//Track/x"), isTrackPath("/logs/track")]).toEqual([true, true, true, false]);
  });
});

describe("the passwords a device gives its HaLow boards", () => {
  const device = (halow: unknown, g: Record<string, unknown> = {}) => ({
    usbLinks: [{ id: "u9", serial: "02005E100009" }, { id: "u1", serial: "02005E100001", halow }],
    groups: [{ id: "g2", on: ["radio0"], password: "another-one" }, { id: "g1", on: ["radio0", "wifi:u1", "halow:u1"], password: "network-pass", ...g }],
  });
  const of = (d: Record<string, unknown>, parts = ["usb", "wifi", "halow"]) => ownerPasswords(d, "02005E100001", parts);

  it("are its network's, or the HaLow network's own", () => {
    expect(of(device({ mode: "ap" }))).toEqual({ halow: "network-pass", wifi: "network-pass" });
    expect(of(device({ mode: "ap", ssid: "Yard", password: "yard-password" }))).toEqual({ halow: "yard-password", wifi: "network-pass" });
    expect(of(device({ mode: "sta", ssid: "Field", password: "field-password" }, { on: ["radio0"] }))).toEqual({ halow: "field-password" });
  });
  it("are unknown, not the ones from before, when the device keeps them to itself", () => {
    expect(of(device({ mode: "ap", password: SECRET_MASK }))).toEqual({ halow: null, wifi: "network-pass" });
    expect(of(device({ mode: "ap" }, { password: SECRET_MASK }))).toEqual({ halow: null, wifi: null });
  });
  it("are left alone where the device sets nothing", () => {
    expect(of(device({ mode: "ap" }), ["usb", "wan.ifs.usb"])).toEqual({});
    expect(of(device({ mode: "off" }, { on: ["radio0"] }))).toEqual({});
    expect(of(device({ mode: "ap", open: true }, { on: ["radio0"] }))).toEqual({});
    expect(of(device(null, { on: ["radio0"] }))).toEqual({});
    expect(ownerPasswords(device({ mode: "ap" }), "02005E100002", ["wifi", "halow"])).toEqual({});
  });
});
