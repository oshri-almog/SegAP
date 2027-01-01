/*
 * ESP32 devices, pure parts (shared protocol.ts and esp32Config.ts): what a 0.3 device sends parses with its new keys
 * and a 0.2 one's as before; names of radios, ports and uplinks; defaults; secrets.
 */
import { describe, expect, it } from "vitest";
import {
  CAP_CARRIERS, CAP_ESP32, CAP_RADIO_5G, ESP32_OPS, ESP32_OP_INFO, ESP32_TEXTS, SECRET_MASK, carriersIn, carriersOf, coredumpResultSchema, esp32BoardOf,
  esp32Schema, firstCarrier, linkHalowSchema, maskEsp32Secrets, parseCarrier, rc32LoginWantedSchema, readEsp32, roleOf, settingsSchema, storageListQuerySchema,
  telSchema, unmaskEsp32Secrets, uplinkName,
} from "@segap/shared";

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
    expect(storageListQuerySchema.parse({})).toEqual({ dir: "/" });
    for (const dir of ["/log/", "track/2027"]) expect(storageListQuerySchema.safeParse({ dir }).success).toBe(true);
    for (const dir of ["../x", "/log/../..", "/log//x"]) expect(storageListQuerySchema.safeParse({ dir }).success).toBe(false);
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
