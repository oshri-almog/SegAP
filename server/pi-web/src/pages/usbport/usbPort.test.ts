import { describe, expect, it } from "vitest";
import { usbPortConfig } from "../../../mock/usbPort";
import { type Network, type UsbPortConfig, type UsbPortState, type Watch, clock, fieldProblems, internetRisk, needsKeep, openNow, outcomeOf, overCable, pageAfter, pageUrl, toSend } from "./usbPort";

const NETWORKS: Network[] = [
  { id: "g1", name: "Family", gateway: "10.77.1.1", prefix: 24 },
  { id: "g2", name: "Guests", gateway: "10.77.2.1", prefix: 24 },
];
const lan = (patch: Partial<UsbPortConfig["lan"]> = {}): UsbPortConfig => ({ ...usbPortConfig("lan"), lan: { ...usbPortConfig().lan, ...patch } });
const wan = (patch: Partial<UsbPortConfig["wan"]> = {}): UsbPortConfig => ({ ...usbPortConfig("wan"), wan: { ...usbPortConfig().wan, ...patch } });
const fixed = (patch: Partial<UsbPortConfig["wan"]> = {}) => wan({ dhcp: false, ip: "10.48.1.2", gateway: "10.48.1.1", ...patch });
const state = (patch: Partial<UsbPortState> = {}): UsbPortState => ({
  role: "lan", address: "192.168.201.1", prefix: 24, hostName: "", hostAddress: "", link: "seen", sshOnly: false, internet: "on", notice: "", ...patch,
});

describe("toSend", () => {
  it("leaves the settings of the other roles as they are stored", () => {
    const stored = usbPortConfig("lan");
    const edit = { ...lan({ ip: "192.168." }), role: "off" as const, manage: false };
    expect(toSend(edit, stored, NETWORKS)).toEqual({ ...stored, role: "off" });
    // the hidden fixed address of WAN with DHCP
    expect(toSend(wan({ ip: "10.4", prefer: "first" }), stored, NETWORKS).wan).toEqual({ ...stored.wan, prefer: "first" });
  });

  it("leaves no DNS server of a fixed address in force with DHCP", () => {
    const stored = fixed({ dns1: "10.48.1.1" });
    expect(toSend({ ...stored, wan: { ...stored.wan, dhcp: true } }, stored, NETWORKS).wan).toEqual({ ...stored.wan, dhcp: true, dns1: "" });
    expect(toSend(stored, stored, NETWORKS)).toEqual(stored);
  });

  it("trims addresses, and drops networks that no longer exist only with another choice", () => {
    expect(toSend(lan({ ip: " 192.168.50.1 " }), usbPortConfig(), NETWORKS).lan.ip).toBe("192.168.50.1");
    const stored = lan({ canReach: ["gone", "g2"] });
    expect(toSend(stored, stored, NETWORKS)).toEqual(stored);
    expect(toSend(lan({ canReach: ["gone", "g2", "g1"] }), stored, NETWORKS).lan.canReach).toEqual(["g1", "g2"]);
    expect(toSend(lan({ canReach: ["gone"] }), stored, null).lan.canReach).toEqual(["gone"]);
  });
});

describe("needsKeep", () => {
  it.each([
    ["another role", lan(), wan(), true],
    ["the switches in LAN", lan(), { ...lan({ homeNetwork: false, canReach: ["g1"] }), hostMaySwitch: false }, false],
    ["the way to the home network", lan({ internet: false }), lan({ internet: false, homeRoute: true }), true],
    ["that way with internet", lan(), lan({ homeRoute: true }), false],
    ["a network without internet", lan({ internet: false }), lan({ internet: false, canReach: ["g1"] }), true],
    ["the home network without a route to it", lan({ internet: false }), lan({ internet: false, homeNetwork: false }), false],
    ["internet in LAN", lan(), lan({ internet: false }), true],
    ["no gateway in either way", lan({ offerGateway: false }), lan({ offerGateway: false, internet: false }), false],
    ["the address in LAN", lan(), lan({ ip: "192.168.50.1" }), true],
    ["the gateway in LAN", lan(), lan({ offerGateway: false }), true],
    ["management in LAN", lan(), { ...lan(), manage: false }, true],
    ["management in Off", usbPortConfig(), { ...usbPortConfig(), manage: false }, false],
    ["the priority in WAN", wan(), wan({ prefer: "first" }), true],
    ["DHCP in WAN", fixed(), wan(), true],
    ["the address in WAN", fixed(), fixed({ ip: "10.48.1.3" }), true],
    ["DNS in WAN", fixed(), fixed({ dns1: "1.1.1.1" }), true],
    ["what DHCP leaves unused", wan(), wan({ ip: "10.48.1.3", prefix: 28, gateway: "10.48.1.4", dns1: "1.1.1.1", dns2: "8.8.8.8" }), false],
    ["the settings of LAN in WAN", wan(), { ...wan(), lan: { ...lan().lan, ip: "192.168.50.1" } }, false],
  ])("%s", (_, now, next, keep) => {
    expect(needsKeep(now, next)).toBe(keep);
  });
});

it("knows when a change costs the board the internet over the cable", () => {
  const now = { config: fixed(), state: state({ role: "wan", address: "10.48.1.2" }) };
  expect(internetRisk(lan(), now)).toBe("ends");
  expect(internetRisk(usbPortConfig(), now)).toBe("ends");
  expect(internetRisk(fixed({ gateway: "10.48.1.9" }), now)).toBe("address");
  expect(internetRisk(wan(), now)).toBe("address");
  expect(internetRisk(fixed({ prefer: "first" }), now)).toBeNull();
  expect(internetRisk(lan(), { ...now, state: state({ role: "wan", internet: "none" }) })).toBeNull();
  expect(internetRisk(usbPortConfig(), { config: lan(), state: state() })).toBeNull();
});

describe("fieldProblems", () => {
  it.each([
    ["", undefined],
    ["192.168.50.1", undefined],
    ["192.168.50", "Not a valid IPv4 address"],
    ["8.8.8.8", "Use a private address (10.x, 172.16-31.x, 192.168.x)"],
    ["192.168.50.0", "That is the network or broadcast address"],
    ["192.168.50.150", "The board hands out .100 to .199: pick an address outside"],
    ["10.77.2.5", "Overlaps the network Guests (10.77.2.0/24)"],
  ])("LAN address %s", (ip, problem) => {
    expect(fieldProblems(lan({ ip }), NETWORKS)["lan.ip"]).toBe(problem);
  });

  it.each([
    [{}, {}],
    [{ dhcp: true, ip: "x" }, {}],
    [{ ip: "" }, { "wan.ip": "Not a valid IPv4 address" }],
    [{ ip: "10.48.1.255" }, { "wan.ip": "That is the network or broadcast address" }],
    [{ ip: "127.0.0.5", gateway: "127.0.0.1" }, { "wan.ip": "A device can't use this address", "wan.gateway": "A device can't use this address" }],
    [{ ip: "0.0.0.5", gateway: "0.0.0.1" }, { "wan.ip": "A device can't use this address", "wan.gateway": "A device can't use this address" }],
    [{ ip: "224.0.0.5", gateway: "224.0.0.1" }, { "wan.ip": "A device can't use this address", "wan.gateway": "A device can't use this address" }],
    [{ ip: "250.1.1.5", gateway: "250.1.1.1" }, { "wan.ip": "A device can't use this address", "wan.gateway": "A device can't use this address" }],
    [{ ip: "223.1.1.5", gateway: "223.1.1.1" }, { "wan.ip": "Use a private address (10.x, 172.16-31.x, 192.168.x)" }],
    [{ ip: "100.64.1.5", gateway: "100.64.1.1" }, {}],
    [{ ip: "100.128.1.5", gateway: "100.128.1.1" }, { "wan.ip": "Use a private address (10.x, 172.16-31.x, 192.168.x)" }],
    [{ ip: "169.254.1.5", gateway: "169.254.1.1" }, {}],
    [{ prefix: 31 }, { "wan.prefix": "16 to 30" }],
    [{ prefix: 15 }, { "wan.prefix": "16 to 30" }],
    [{ gateway: "10.48.1.2" }, { "wan.gateway": "That is the board's own address" }],
    [{ gateway: "10.48.2.1" }, { "wan.gateway": "Must be inside 10.48.1.0/24" }],
    [{ dns1: "1.1.1.1", dns2: "1.1" }, { "wan.dns2": "Not a valid IPv4 address" }],
  ])("WAN %o", (patch, problems) => {
    expect(fieldProblems(fixed(patch), NETWORKS)).toEqual(problems);
  });

  it("does not look at the addresses of another role", () => {
    expect(fieldProblems({ ...fixed({ ip: "x" }), role: "off", lan: { ...lan().lan, ip: "x" } }, NETWORKS)).toEqual({});
  });
});

describe("the page's own way", () => {
  it("knows whether it came over the cable only by an address", () => {
    const now = { config: lan(), state: state() };
    expect(overCable("192.168.201.1", now)).toBe("yes");
    expect(overCable("192.168.1.50", now)).toBe("no");
    expect(overCable("raspberrypi.local", now)).toBe("unknown");
    expect(overCable("127.0.0.1", now)).toBe("unknown");
    expect(overCable("raspberrypi.local", { ...now, config: { ...lan(), manage: false } })).toBe("no");
    // in Off the page can't be opened over the cable, except through an SSH tunnel
    const off = { config: usbPortConfig(), state: state({ role: "off", address: "10.55.0.1", sshOnly: true }) };
    expect(overCable("raspberrypi.local", off)).toBe("no");
    expect(overCable("localhost", off)).toBe("unknown");
    expect(overCable("", { config: wan(), state: state({ role: "wan", address: "" }) })).toBe("unknown");
  });

  it("knows what of the board is open over the cable", () => {
    const off = state({ role: "off", sshOnly: true });
    expect(openNow({ config: lan(), state: state() })).toBe("page");
    expect(openNow({ config: { ...lan(), manage: false }, state: state() })).toBe("console");
    // SSH always is open in Off, also when the port works as Off instead of a LAN that can't
    expect(openNow({ config: { ...lan(), manage: false }, state: off })).toBe("ssh");
  });

  it("says where it can be opened after the change", () => {
    const now = { config: usbPortConfig(), state: state({ role: "off", address: "10.55.0.1" }) };
    expect(pageAfter(lan(), now)).toBe("picked");
    expect(pageAfter(lan({ ip: "192.168.50.1" }), now)).toEqual({ address: "192.168.50.1" });
    expect(pageAfter(lan({ internet: false }), { config: lan(), state: state() })).toEqual({ address: "192.168.201.1" });
    // a fixed address that is given up: the board picks a new one
    expect(pageAfter(lan(), { config: lan({ ip: "192.168.201.1" }), state: state() })).toBe("picked");
    expect(pageAfter(wan(), now)).toBe("given");
    expect(pageAfter(fixed(), now)).toEqual({ address: "10.48.1.2" });
    expect(pageAfter(usbPortConfig(), now)).toBe("closed");
    expect(pageAfter({ ...lan(), manage: false }, now)).toBe("closed");
  });

  it("keeps the port and the page in the address", () => {
    expect(pageUrl("192.168.50.1", { protocol: "https:", port: "8443", hash: "#/boards" })).toBe("https://192.168.50.1:8443/#/boards");
  });
});

describe("outcomeOf", () => {
  const w = (patch: Partial<Watch>): Watch => ({ before: usbPortConfig(), taken: true, seen: null, goBack: false, ...patch });
  const seen = (from: string, to: string, config: UsbPortConfig) => ({ before: null, seen: { pending: { from, to, secondsLeft: 9, newAddress: "" }, config } });

  it("compares with the settings from before the change", () => {
    expect(outcomeOf(w({}), lan())).toBe("kept");
    expect(outcomeOf(w({}), usbPortConfig())).toBe("back");
    expect(outcomeOf(w({ taken: false }), usbPortConfig())).toBe("not-taken");
  });

  it("calls a change saved that did not have to be kept", () => {
    expect(outcomeOf(w({ taken: false }), { ...usbPortConfig(), hostMaySwitch: false })).toBe("saved");
  });

  it("does not take an undone change for a kept one when the board never made it", () => {
    expect(outcomeOf(w({ ...seen("lan", "lan", lan()), goBack: true }), lan())).toBe("back");
  });

  it("goes by the role, or the settings, when the page was opened during the change", () => {
    expect(outcomeOf(w(seen("off", "lan", lan())), lan())).toBe("kept");
    expect(outcomeOf(w(seen("off", "lan", lan())), usbPortConfig())).toBe("back");
    expect(outcomeOf(w(seen("lan", "lan", lan({ internet: false }))), lan({ internet: false }))).toBe("kept");
    expect(outcomeOf(w(seen("lan", "lan", lan({ internet: false }))), lan())).toBe("back");
  });
});

it("writes the time left", () => {
  expect([180, 161, 9, 0].map(clock)).toEqual(["3:00", "2:41", "0:09", "0:00"]);
});
