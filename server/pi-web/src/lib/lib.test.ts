/* The page's own rules and words. */
import { describe, expect, it } from "vitest";
import { SECRET_MASK } from "@segap/shared";
import { type PhoneConfig, readPhoneConfig } from "@web/lib/phoneConfig";
import { clients, config, platformInfo, usbStatus, worldwide } from "../../mock/world";
import { firstBand, outOfTheWay } from "../pages/StartPage";
import type { LinkStatus, Radio, Status } from "../types";
import { boardChanges, boardProblems, readBoard } from "./boardForm";
import { linkLine } from "./boards";
import { cutBy, describeChanges } from "./changes";
import { countryName } from "./countries";
import { deviceRows, findDevices, networksOf } from "./devices";
import { findEntries, parseLog } from "./logs";
import { joinCode, moveNetwork } from "./networks";
import { passwordProblem } from "./password";
import { bothBands, onlyConnection, radioFacts, radioFor, radiosIn, weakness, widthsFor } from "./radios";
import { newer } from "./versions";
import { plain, suspendedText } from "./words";

const base = readPhoneConfig(config("normal"));
const none = { country: "DE", radios: {} };
const texts = (next: PhoneConfig, platform = none) => describeChanges(base, next, none, platform).map((c) => `${c.what}: ${c.text}`);
const withGroup = (id: string, patch: object): PhoneConfig => ({ ...base, groups: base.groups.map((g) => (g.id === id ? { ...g, ...patch } : g)) });

describe("what Save & Apply shows", () => {
  it("names each change in the pages' words", () => {
    expect(texts(base)).toEqual([]);
    expect(texts(withGroup("g1", { uplinkLan: false }))).toEqual(["Family: May reach the home network: on → off"]);
    expect(texts(withGroup("g1", { uplinkLan: true }))).toEqual([]); // open is open, said or not
    expect(texts(withGroup("g1", { canReach: ["g2", "u1"] }))).toEqual(["Family: May reach: Cameras → Guests, HaLow gateway"]);
    expect(texts({ ...base, channel5: 0 })).toEqual(["Wi-Fi: Channel (5 GHz): 36 → automatic"]);
    expect(texts({ ...base, blockedMacs: [] })).toEqual(["Blocked devices: 02:00:00:00:00:99 may join again"]);
    expect(texts({ ...base, addressing: { managed: true } })).toEqual(["Other: addressing changed"]);
    expect(texts(base, { country: "AT", radios: { "5g": "02:00:00:00:01:01" } } as typeof none)).toEqual(["Wi-Fi: Country: Germany → Austria", "Wi-Fi: another radio for 5 GHz"]);
  });

  it("never shows a password", () => {
    const next = withGroup("g2", { password: "top-secret-1" });
    expect(texts(next)).toEqual(["Guests: new password: its devices have to join again with it"]);
    expect(cutBy(describeChanges(base, next, none, none))).toBe("network");
  });

  it("knows what cuts the Wi-Fi", () => {
    const cut = (next: PhoneConfig) => cutBy(describeChanges(base, next, none, none));
    expect(cut({ ...base, ssid: "New" })).toBe("name");
    expect(cut({ ...base, channel5: 40 })).toBe("all");
    expect(cut(withGroup("g1", { internet: false }))).toBeNull();
    // blocking disconnects the blocked device alone, unblocking nobody
    expect(cut({ ...base, blockedMacs: [] })).toBeNull();
    expect(cut({ ...base, blockedMacs: ["02:00:00:00:00:98"] })).toBeNull();
    // the access point starts again when its networks change, and everybody is on it
    expect(cut(withGroup("g4", { enabled: true }))).toBe("all");
    expect(cut(withGroup("g2", { enabled: false }))).toBe("all");
    expect(cut({ ...base, groups: [...base.groups, { ...base.groups[0]!, id: "g5", name: "New" }] })).toBe("all");
    expect(cut({ ...base, groups: base.groups.filter((g) => g.id !== "g2") })).toBe("all");
    expect(cut({ ...base, staticLeases: [] })).toBeNull();
    // Field is switched off, before and after
    expect(cut({ ...base, groups: base.groups.filter((g) => g.id !== "g4") })).toBeNull();
    expect(cut(withGroup("g4", { password: "another-one-1" }))).toBeNull();
    // the built-in Wi-Fi separates the devices of its one network itself
    const alone = withGroup("g2", { devicesSeeEachOther: true });
    expect(cut(alone)).toBeNull();
    expect(cutBy(describeChanges(base, alone, none, none, true))).toBe("all");
  });
});

describe("words", () => {
  it("puts segapd's messages into the page's", () => {
    expect(plain("start failed: segap-5g: its network interface disappeared")).toBe("Start failed: Wi-Fi on 5 GHz: its network interface disappeared.");
    expect(plain("Set the Wi-Fi country in the Raspberry Pi's web page")).toBe("Set the Wi-Fi country in the page Wi-Fi.");
    expect(plain("Set the Wi-Fi country in the device's web page")).toBe("Set the Wi-Fi country in the page Wi-Fi.");
    expect(plain("wlan0 is down")).toBe("wlan0 is down.");
    expect(suspendedText("its subnet 10.77.3.0/24 overlaps the network on eth0 (10.77.3.7/24)")).toContain("(10.77.3.0/24) are also used in the network the Pi is connected to (eth0)");
    expect(suspendedText("something new")).toBe("Something new.");
    expect(countryName("DE")).toBe("Germany");
    expect(countryName("?")).toBe("?");
  });

  it("explains a board's state", () => {
    const l = usbStatus("normal", base.usbLinks, true).links[0]!;
    expect(linkLine(l)).toEqual({ text: "Connected, with internet", tone: "ok" });
    expect(linkLine({ ...l, inet: false }).tone).toBe("problem");
    expect(linkLine({ ...l, reason: "no_peer_wrong_mode" }).fix).toBe("setup");
    expect(linkLine({ ...l, state: "error", reason: "subnet_conflict" }).fix).toBe("move");
    expect(linkLine({ ...l, op: "Switching the board to LAN mode... (about 15 s)" } as LinkStatus).text).toBe("Switching the board to LAN mode, about 15 seconds.");
  });
});

describe("radios", () => {
  const { radios } = platformInfo("normal");
  const [own, adapter] = radios as [Radio, Radio];

  it("picks a free USB adapter for several networks, the built-in one only when chosen", () => {
    expect(radioFor("2g", radios, none)).toBe(adapter);
    expect(radioFor("2g", [own], none)).toBeNull();
    expect(radioFor("2g", [{ ...own, inUse: "" }], none)).toBeNull();
    expect(radioFor("2g", radios, { country: "DE", radios: { "2g": own.permMac } })).toBe(own);
    expect(radioFor("5g", radios, { country: "DE", radios: { "5g": "02:00:00:00:09:09" } })).toBeNull();
    // an adapter given to one band is not free for the other
    expect(radioFor("2g", radios, { country: "DE", radios: { "5g": adapter.permMac } })).toBeNull();
    expect(bothBands(radios)).toBe(true);
    expect(bothBands([adapter])).toBe(false);
  });

  it("takes a weak adapter by itself only when there is no other", () => {
    const weak = { ...adapter, permMac: "02:00:00:00:01:00", driver: "rtl8192cu", weak: "often starts badly", bands: { "2g": [1, 6, 11] } } as Radio;
    const more = { ...adapter, permMac: "02:00:00:00:01:09" };
    expect(radioFor("2g", [weak, adapter], none)).toBe(adapter);
    expect(radioFor("2g", [weak], none)).toBe(weak);
    expect(radioFor("2g", [weak, adapter], { country: "DE", radios: { "2g": weak.permMac } })).toBe(weak);
    // both bands: one radio each, as segapd chooses them
    const pair = (list: Radio[]) => (["2g", "5g"] as const).map((b) => radioFor(b, list, none, ["2g", "5g"]));
    expect(pair([weak, adapter])).toEqual([weak, adapter]);
    expect(pair([weak, adapter, more])).toEqual([adapter, more]);
    expect(pair([adapter])).toEqual([adapter, adapter]);
    expect(weakness(weak)).toBe("This Wi-Fi often starts badly.");
    expect(weakness(adapter)).toBeNull();
  });

  it("begins with 5 GHz beside the Pi's own Wi-Fi on 2.4 GHz", () => {
    expect(firstBand(platformInfo("first"))).toBe("5g");
    expect(firstBand({ ...platformInfo("first"), radios: [{ ...own, inUse: "" }, adapter] })).toBe("2g");
    expect(firstBand(platformInfo("firstradio"))).toBe("2g");
    // a chip with both bands: what counts is where it is connected
    const both = { ...own, bands: { "2g": [1, 6, 11], "5g": [36] }, hwBands: ["2g", "5g"] } as Radio;
    expect(firstBand({ ...platformInfo("first"), radios: [{ ...both, channel: 6 }, adapter] })).toBe("5g");
    expect(firstBand({ ...platformInfo("first"), radios: [{ ...both, channel: 44 }, adapter] })).toBe("2g");
  });

  it("knows the widths of the radio that runs a band, but not those of another country", () => {
    expect(widthsFor(radios, none)).toEqual({ "2g": [20, 40], "5g": [20, 40, 80] });
    expect(widthsFor(radios, { country: "DE", radios: { "2g": own.permMac } })).toEqual({ "2g": [20], "5g": [20, 40, 80] });
    expect(widthsFor([own, { ...adapter, widths: undefined }], none)).toEqual({});
    expect(widthsFor(radiosIn(platformInfo("normal"), "US"), none)).toEqual({});
  });

  it("knows that another country can allow what the present one doesn't", () => {
    const fresh = platformInfo("nocountry");
    const info = { ...fresh, radios: worldwide(fresh.radios) };
    expect(firstBand(info)).toBe("2g"); // what the Pi may use without a country
    expect(firstBand({ radios: radiosIn(info, "DE") })).toBe("5g");
    expect(radioFor("5g", radiosIn(info, "DE"), none)?.permMac).toBe(adapter.permMac);
    expect(radioFacts(radiosIn(info, "DE")[1]!)).toEqual(["2.4 GHz and 5 GHz", "several networks"]);
    expect(radioFor("5g", [radiosIn(info, "DE")[0]!], none)).toBeNull(); // it has none in any country
    // the country in force: exactly what the Pi says
    expect(radiosIn(info, "")).toBe(info.radios);
    expect(radiosIn(platformInfo("normal"), "DE")[1]!.bands["5g"]).toEqual([36, 40, 44, 48]);
    expect(radiosIn(platformInfo("normal"), "US")[1]!.bands["5g"]).toContain(149);
    expect(radiosIn(platformInfo("firstradio"), "US").some((r) => Object.keys(r.bands).length > 0)).toBe(false);
  });

  it("says what a radio can do and who uses it", () => {
    expect(radioFacts(own)).toEqual(["2.4 GHz", "one network only", "about 7 devices at a time", "used by the Pi itself: HomeNet"]);
    expect(radioFacts({ ...adapter, bands: { "2g": [1] }, inUse: "unknown: NetworkManager doesn't answer" })).toEqual([
      "2.4 GHz", "5 GHz is not allowed for an access point in this country", "several networks", "used by the Pi itself: maybe a connection of its own",
    ]);
    const up = (name: string) => ({ name, up: true, default: true });
    expect(onlyConnection(own, { hostname: "", subnets: [], uplinks: [up("wlan0")] })).toBe(true);
    expect(onlyConnection(own, { hostname: "", subnets: [], uplinks: [up("eth0"), up("wlan0")] })).toBe(false);
  });
});

describe("networks", () => {
  it("moves one to free addresses with its fixed IPs", () => {
    const next = moveNetwork(base, "g3", ["192.168.10.0/24"]);
    expect(next.groups.find((g) => g.id === "g3")).toMatchObject({ gateway: "192.168.20.1", dhcpStart: "192.168.20.100", dns1: "192.168.20.1" });
    expect(next.staticLeases[0]!.ip).toBe("192.168.20.20");
    expect(moveNetwork(base, "nobody", [])).toBe(base);
  });

  it("begins with networks that are not the home network's", () => {
    const first = readPhoneConfig(config("first"));
    expect(outOfTheWay(first, ["192.168.1.0/24"])).toEqual(first);
    const moved = outOfTheWay(first, ["192.168.10.0/24", "10.0.0.0/8"]);
    expect(moved.groups.map((g) => g.gateway)).toEqual(["192.168.30.1", "192.168.20.1"]);
  });

  it("escapes the QR code", () => {
    expect(joinCode('My;"Net"', "a:b,c\\d", false)).toBe('WIFI:T:WPA;S:My\\;\\"Net\\";P:a\\:b\\,c\\\\d;;');
    expect(joinCode("x", "y", true)).toBe("WIFI:T:WPA;S:x;P:y;H:true;;");
  });
});

describe("devices", () => {
  const status = { groups: [{ id: "g1", name: "Family" }], clients: clients(60, [["g1", "10.77.1"], ["g9", "10.77.9"]], true, "5g"), usb: usbStatus("normal", base.usbLinks, true) } as unknown as Status;
  const rows = deviceRows(status, base);

  it("lists Wi-Fi and HaLow, and finds by any of its texts", () => {
    expect(rows).toHaveLength(62);
    expect(networksOf(rows).map((n) => n.label)).toEqual(["Family (30)", "g9 (30)", "HaLow gateway (2)"]);
    expect(findDevices(rows, "192.168.150.20", null).map((r) => r.name)).toEqual(["water-sensor"]);
    expect(findDevices(rows, "GRANDMOTHER", "g1").length).toBe(6);
  });
});

describe("a board's settings", () => {
  const before = readBoard({ sys: { hostname: "gateway" }, halow: { mode: "ap", ssid: "H", pass: SECRET_MASK, region: "EU" }, wifi: { mode: "off" } });

  it("sends only what changed, and never the mask", () => {
    expect(boardChanges(before, before)).toEqual({});
    expect(boardChanges(before, { ...before, hostname: "barn ", halowPass: "new-password", admin: "abcd" })).toEqual({ sys: { hostname: "barn", admin_pass: "abcd" }, halow: { pass: "new-password" } });
    expect(boardChanges(before, { ...before, halowOpen: true })).toEqual({ halow: { pass: "" } });
  });

  it("doesn't open a network because a field is empty", () => {
    expect(boardProblems(before, before)).toEqual([]);
    expect(boardProblems(before, { ...before, halowPass: "" })).toEqual(["HaLow password: 8 to 63 characters"]);
    expect(boardProblems(before, { ...before, admin: "abcd" })).toEqual(["The two passwords of the board's page are not the same"]);
  });
});

describe("small rules", () => {
  it("checks a new password as the Pi does", () => {
    expect(passwordProblem("short", "short")).toMatch(/at least 10/);
    expect(passwordProblem("pässword-long", "pässword-long")).toMatch(/English letters/);
    expect(passwordProblem("x".repeat(129), "x".repeat(129))).toMatch(/at most 128/);
    expect(passwordProblem("long enough 1", "long enough 2")).toMatch(/not the same/);
    expect(passwordProblem("long enough 1", "long enough 1")).toBeNull();
  });

  it("compares versions", () => {
    expect([newer("1.0.10-1", "1.0.9-2"), newer("1.0.0-2", "1.0.0-12"), newer("1.0.0-1", "1.0.0-1"), newer("1.0.0-1", "1.0.0")]).toEqual([true, false, false, true]);
  });

  it("reads the log", () => {
    const log = parseLog(["2026-12-29 10:00:00 apply failed: x", "2026-12-29 10:00:01 network g3 is no longer suspended", "  a second line"]);
    expect(log.map((e) => [e.time, e.problem])).toEqual([["2026-12-29 10:00:00", true], ["2026-12-29 10:00:01", false], ["", false]]);
    expect(findEntries(log, "g3", false)).toHaveLength(1);
    const run = ["run: systemctl reset-failed segap-hostapd@2g.service", "run: systemctl reset-failed x: exit status 1: failed"];
    expect(parseLog(run.map((t) => `2026-12-29 10:00:00 ${t}`)).map((e) => e.problem)).toEqual([false, true]);
  });
});
