import { esp32Problems } from "@segap/shared";
import { describe, expect, it } from "vitest";
import { P4_SERIALS, p4Config } from "../demo/esp32";
import { DemoBackend } from "../demo/backend";
import { DEVICE_P4 } from "../demo/world";
import { carriersOf, channelWarnings, enableConflict, espContext, formOf, formProblems, freeChannels, jobOf, jobText, movesAddresses, networkOn, ownsPath, replaceBoard, setCarrier, setEsp32, setJob, setPort, setUplinks, type JobForm } from "./esp32";
import { type PhoneConfig, readPhoneConfig, withoutLink } from "./phoneConfig";
import { parseDeviceTelemetry } from "./telemetry";

const detail = new DemoBackend().handle("GET", `/api/v1/devices/${DEVICE_P4}`).body as { device: Parameters<typeof espContext>[0]; telemetry: unknown };
const tel = parseDeviceTelemetry(detail.telemetry);
const esp = espContext(detail.device, tel, detail.telemetry)!;
const config = () => readPhoneConfig(p4Config());
const link = (c: PhoneConfig, id: string) => c.usbLinks.find((l) => l.id === id)!;
const on = (c: PhoneConfig, id: string) => carriersOf(c.groups.find((g) => g.id === id)!);
const problems = (c: PhoneConfig) => esp32Problems(c, esp.facts);
const form = (c: PhoneConfig, id: string, patch: Partial<JobForm>): JobForm => ({ ...formOf(c, link(c, id), tel), ...patch });

describe("an ESP32 device's configuration", () => {
  it("names each board's job", () => {
    const c = config();
    expect(problems(c)).toEqual([]);
    expect(c.usbLinks.map((l) => jobOf(c, l))).toEqual(["internet", "ap", "gateway", "ap"]);
    expect(jobText(c, link(c, "u1"))).toBe("Internet over HaLow, from DEPOT-HALOW");
    expect(jobText(c, link(c, "u3"))).toBe("Mesh gateway: Home on Wi-Fi 2.4 GHz, Home in the mesh");
  });

  it("gives every form back unchanged when nothing is touched", () => {
    for (const l of config().usbLinks) {
      const c = config();
      expect(formProblems(l, formOf(c, l, tel))).toEqual([]);
      const next = setJob(c, l.id, formOf(c, l, tel));
      expect(link(next, l.id).halow?.mode).toBe(l.halow?.mode);
      expect(problems(next)).toEqual([]);
      expect(next.esp32).toEqual(c.esp32);
      expect(next.groups).toEqual(c.groups);
    }
  });

  it("makes an access point an internet source in one change", () => {
    const c = config();
    const next = setJob(c, "u2", form(c, "u2", { job: "internet", over: "halow", halow: { ssid: "Field", password: "field-secret-1", bases: ["0E:5E:A1:00:00:77"] } }));
    expect(link(next, "u2")).toMatchObject({ mode: "RC32_ROUTER", internetSource: true, tailscale: false, halow: { mode: "sta", ssid: "Field", bases: ["0E:5E:A1:00:00:77"] } });
    expect(on(next, "g1")).toEqual(["radio0", "wifi:u3", "halow:u3"]);
    expect(next.esp32!.uplinks).toEqual(["usb:u1", "usb:u2", "eth", "wifi"]);
    expect(problems(next)).toEqual([]);
    expect(c).toEqual(config());
  });

  it("makes an internet source an access point, and frees what used it", () => {
    const c = config();
    c.groups[0]!.uplink = "usb:u1";
    c.groups[0]!.uplinkStrict = true;
    const next = setJob(c, "u1", form(c, "u1", { job: "ap", wifiNet: "g2", wifiChannel: 6, halowNet: "g2", ownName: true, halow: {} }));
    expect(link(next, "u1")).toMatchObject({ mode: "PHONE_ROUTER", internetSource: false, halow: { mode: "ap" } });
    expect(link(next, "u1").halow).toEqual({ mode: "ap" });
    expect(next.esp32!.uplinks).toEqual(["eth", "wifi"]);
    expect(next.groups[0]).toMatchObject({ uplink: "auto" });
    expect(next.groups[0]!.uplinkStrict).toBeUndefined();
    expect(on(next, "g2")).toEqual(["halow:u4", "wifi:u1", "halow:u1"]);
    expect(next.profiles[0]!.radios!["wifi:u1"]).toEqual({ channel: 6 });
  });

  it("switches an unused board's radios off and keeps its link", () => {
    const c = config();
    const next = setJob(c, "u2", form(c, "u2", { job: "none" }));
    expect(link(next, "u2").halow).toEqual({ mode: "off" });
    expect(on(next, "g1")).toEqual(["radio0", "wifi:u3", "halow:u3"]);
    expect(jobOf(next, link(next, "u2"))).toBe("none");
  });

  it("asks for what a job needs", () => {
    const c = config();
    const l = link(c, "u2");
    expect(formProblems(l, form(c, "u2", { wifiNet: "", halowNet: "" }))).toHaveLength(1);
    expect(formProblems(l, form(c, "u2", { job: "gateway", halowNet: "" }))[0]).toContain("mesh");
    expect(formProblems(l, form(c, "u2", { job: "internet", over: "halow", halow: {} }))).toHaveLength(2);
    // the hidden password belongs to the network it was stored for
    const u1 = { ...link(c, "u1"), halow: { mode: "sta" as const, ssid: "A", password: "••••••" } };
    expect(formProblems(u1, form(c, "u1", { halow: { ssid: "B", password: "••••••" } }))[0]).toContain("type its password");
  });

  it("puts one network on a radio, and says when addresses move", () => {
    const c = config();
    const next = setCarrier(c, "radio0", "g2");
    expect(networkOn(next, "radio0")?.id).toBe("g2");
    expect(on(next, "g1")).not.toContain("radio0");
    expect(movesAddresses(c, next, "g1")).toContain("RC32 A · Wi-Fi 2.4 GHz");
    const off = { ...next, groups: next.groups.map((g) => (g.id === "g1" ? { ...g, enabled: false, on: ["radio0"] } : g)) };
    expect(enableConflict(off, off.groups[0]!, false)).toContain("Yard cams is on SegAP's own radio");
    expect(enableConflict(off, off.groups[0]!, true)).toBeNull();
  });

  it("gives a port one role", () => {
    const lan = setPort(config(), "eth", "lan", "g2");
    expect(on(lan, "g2")).toContain("eth");
    expect(lan.esp32!.uplinks).toEqual(["usb:u1", "wifi"]);
    expect(lan.esp32!.uplinkCheck).toEqual({});
    const wan = setPort(lan, "eth", "wan");
    expect(on(wan, "g2")).not.toContain("eth");
    expect(wan.esp32!.uplinks).toEqual(["usb:u1", "wifi", "eth"]);
    expect(setUplinks(wan, []).esp32!.uplinks).toEqual(["wifi"]);
  });

  it("keeps absent keys absent", () => {
    const c = setEsp32(config(), "gps.precisionM", 100);
    expect(setEsp32(c, "gps.precisionM", undefined).esp32!.gps).not.toHaveProperty("precisionM");
    expect(setEsp32(config(), "eth.pins.cs", 10).esp32!.eth).toEqual({ module: "w5500", pins: { cs: 10 } });
  });

  it("lets a board take another one's place, and forgets one", () => {
    const c = config();
    const next = replaceBoard(c, "u2", P4_SERIALS[3]);
    expect(next.usbLinks.map((l) => l.id)).toEqual(["u1", "u2", "u3"]);
    expect(link(next, "u2").serial).toBe(P4_SERIALS[3]);
    expect(problems(withoutLink(c, "u1"))).toEqual([]);
  });

  it("knows which channels disturb each other, and proposes free ones", () => {
    const c = config();
    expect(channelWarnings(c, tel)).toEqual([expect.stringContaining("channel 3) and SegAP's own radio (channel 1)")]);
    expect(freeChannels(c, tel, 1)).toEqual([6]);
    const alone = setCarrier(setCarrier(setCarrier(c, "radio0", ""), "wifi:u2", ""), "wifi:u3", "");
    expect(freeChannels(alone, tel, 2)).toEqual([3, 9]);
  });

  it("locks what the device sets on a unit", () => {
    expect(ownsPath(["usb", "wan.ifs.usb"], "wan.ifs.usb.dns1")).toBe(true);
    expect(ownsPath(["usb", "halow"], "halow_x")).toBe(false);
  });
});
