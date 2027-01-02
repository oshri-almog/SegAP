// @vitest-environment jsdom
/*
 * Everything that can be set on an ESP32 device can be set here (chapter 5.4 of the 0.3 design): each key of
 * shared/src/esp32Config.ts, and the new ones of networks, profiles and links, is changed through its field in the real
 * editors over the demo's device. A key that is added to the schemas and has no field fails the first test.
 */
import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { SECRET_MASK, esp32Schema, linkHalowSchema, profileRadioSchema } from "@segap/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { existsSync, readFileSync } from "node:fs";
import { useState, type ComponentType } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { DemoBackend } from "../demo/backend";
import { p4Config } from "../demo/esp32";
import { DEVICE_P4 } from "../demo/world";
import { type EspContext, espContext } from "../lib/esp32";
import { type PhoneConfig, readPhoneConfig } from "../lib/phoneConfig";
import { parseDeviceTelemetry } from "../lib/telemetry";
import { Esp32Editor } from "../pages/devices/config/Esp32Editor";
import { NetworksEditor } from "../pages/devices/config/NetworksEditor";
import { ProfilesEditor } from "../pages/devices/config/ProfilesEditor";
import type { EditorProps } from "../pages/devices/config/shared";
import { UsbLinksEditor } from "../pages/devices/config/UsbLinksEditor";
import { installHarness, ok, pathOf } from "./harness";

const h = installHarness();
const detail = new DemoBackend().handle("GET", `/api/v1/devices/${DEVICE_P4}`).body as { device: Parameters<typeof espContext>[0]; telemetry: unknown };
const esp = espContext(detail.device, parseDeviceTelemetry(detail.telemetry), detail.telemetry)!;

let now: PhoneConfig;
function show(Editor: ComponentType<EditorProps & { esp: EspContext }>, change: (c: PhoneConfig) => void = () => {}, ctx: EspContext = esp) {
  const start = readPhoneConfig(p4Config());
  change(start);
  now = start;
  function Host() {
    const [c, setC] = useState(start);
    return <Editor config={c} readOnly={false} router esp={ctx} uplinks={ctx.tel.uplinks} onChange={(x) => { now = x; setC(x); }} />;
  }
  return render(
    <MantineProvider env="test">
      <QueryClientProvider client={new QueryClient()}>
        <ModalsProvider><MemoryRouter><Host /></MemoryRouter></ModalsProvider>
      </QueryClientProvider>
    </MantineProvider>,
  );
}
type Scope = ReturnType<typeof within>;
const page = screen as unknown as Scope;
const part = (title: string) => within(screen.getByRole("region", { name: title }));
const field = (s: Scope, label: string | RegExp) => s.getAllByLabelText(label).find((x: HTMLElement) => x.tagName === "INPUT") as HTMLInputElement;
const type = (s: Scope, label: string | RegExp, value: string) => fireEvent.change(field(s, label), { target: { value } });
const flip = (s: Scope, label: string | RegExp) => fireEvent.click(field(s, label));
/** A Mantine select: open it, take the option. */
function choose(s: Scope, label: string | RegExp, option: string | RegExp) {
  const input = field(s, label);
  fireEvent.click(input);
  const list = document.getElementById(input.getAttribute("aria-controls") ?? "");
  const found = within(list!).getAllByRole("option", { hidden: true }).find((o) => (typeof option === "string" ? o.textContent === option : option.test(o.textContent ?? "")));
  if (!found) throw new Error(`${String(label)}: no option ${String(option)}`);
  fireEvent.click(found);
}
const at = (path: string): unknown => path.split("/").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], now);

/** [key of `esp32`, the change through the page, the value that it stores (default: another one than before)] */
const ESP32: [string, () => void, unknown][] = [
  ["uplinks", () => fireEvent.click(part("WAN / Uplinks").getByLabelText("Ethernet up")), ["eth", "usb:u1", "wifi"]],
  ["uplinkCheck", () => choose(part("WAN / Uplinks"), "Check of Wi-Fi", "Its gateway must answer"), { eth: "gateway", wifi: "gateway" }],
  ["uplinkFailbackS", () => type(part("WAN / Uplinks"), "Go back after (seconds)", "120"), 120],
  ["uplinkProbe.hosts", () => type(part("WAN / Uplinks"), "Address 2", "9.9.9.9"), ["1.1.1.1", "9.9.9.9"]],
  ["uplinkProbe.everyS", () => type(part("WAN / Uplinks"), "Every (seconds)", "7"), 7],
  ["uplinkProbe.failN", () => type(part("WAN / Uplinks"), "Failed after (rounds)", "4"), 4],
  ["uplinkProbe.okN", () => type(part("WAN / Uplinks"), "Works again after (rounds)", "3"), 3],
  ["wifi.ssid", () => type(part("Wi-Fi to join"), "Wi-Fi network 1: name", "Attic"), undefined],
  ["wifi.password", () => type(part("Wi-Fi to join"), /^Password/, "attic-secret"), undefined],
  ["eth.address.ip", () => { fireEvent.click(part("Ethernet").getByLabelText("Fixed")); type(part("Ethernet"), "Address", "192.168.1.9"); }, "192.168.1.9"],
  ["eth.address.prefix", () => type(part("Ethernet"), "Prefix /", "25"), 25],
  ["eth.address.gateway", () => type(part("Ethernet"), "Gateway", "192.168.1.1"), "192.168.1.1"],
  ["eth.address.dns1", () => type(part("Ethernet"), "DNS 1", "9.9.9.9"), "9.9.9.9"],
  ["eth.address.dns2", () => type(part("Ethernet"), "DNS 2 (optional)", "8.8.4.4"), "8.8.4.4"],
  ["eth.module", () => choose(part("Ethernet"), "Module", "W6100"), "w6100"],
  ...(["sclk", "mosi", "miso", "cs", "int", "rst"] as const).map((k, i): [string, () => void, unknown] => [`eth.pins.${k}`, () => type(part("Ethernet"), `GPIO of ${k.toUpperCase()}`, String(2 + i)), 2 + i]),
  ["usbeth.mac", () => type(part("USB Ethernet"), "Only the adapter with this MAC address", "0E:5E:A1:00:01:22"), "0E:5E:A1:00:01:22"],
  ["usbeth.address.ip", () => { choose(part("USB Ethernet"), "USB Ethernet is", /^WAN/); fireEvent.click(part("USB Ethernet").getByLabelText("Fixed")); type(part("USB Ethernet"), "Address", "10.1.1.2"); }, "10.1.1.2"],
  ["usbPort.use", () => choose(part("Main USB port"), "What is this port for?", /^WAN/), "network"],
  ["usbPort.address.ip", () => { fireEvent.click(part("Main USB port").getByLabelText("Fixed")); type(part("Main USB port"), "Address", "10.2.2.2"); }, "10.2.2.2"],
  ["usbPort.offerGateway", () => {
    choose(part("Main USB port"), "What is this port for?", /^LAN/);
    // nothing is stored before its network is chosen
    expect(now.esp32!.uplinks).toContain("usbport");
    choose(part("Main USB port"), "Network on Main USB port", "Yard cams");
    expect(now.groups[1]!.on).toEqual(["halow:u4", "usbport"]);
    expect(now.esp32!.uplinks).not.toContain("usbport");
    flip(part("Main USB port"), "The connected device uses this internet");
  }, false],
  ["country", () => type(part("Radio"), "Country", "de"), "DE"],
  ["security", () => choose(part("Radio"), "Security", "WPA2 and WPA3"), "wpa2wpa3"],
  ["hotspotFallback", () => flip(part("Radio"), "Own hotspot only while SegAP is offline"), true],
  ["gps.share", () => flip(part("Location (GPS)"), "Share my position"), false],
  ["gps.precisionM", () => choose(part("Location (GPS)"), "How exact", "About 1 km"), 1000],
  ["gps.mode", () => choose(part("Location (GPS)"), "GPS receiver on SegAP", "On the pins below"), "uart"],
  ["gps.useBoards", () => flip(part("Location (GPS)"), "Use the position of HaLow boards"), false],
  ["gps.giveBoards", () => flip(part("Location (GPS)"), "Give the position to HaLow boards without GPS"), false],
  ["gps.setClock", () => flip(part("Location (GPS)"), "Set the clock from GPS"), false],
  ["gps.prefer", () => choose(part("Location (GPS)"), "What counts", "Always the typed one"), "fixed"],
  ["gps.rx", () => type(part("Location (GPS)"), "GPIO from the receiver's TX", "32"), 32],
  ["gps.tx", () => type(part("Location (GPS)"), "GPIO to the receiver's RX", "33"), 33],
  ["gps.baud", () => type(part("Location (GPS)"), "Bit rate (0 = found)", "9600"), 9600],
  ["storage.logs", () => flip(part("SD card"), "Logs"), false],
  ["storage.logDays", () => type(part("SD card"), "Keep logs for (days)", "7"), 7],
  ["storage.reports", () => flip(part("SD card"), "Reports while this server is away"), false],
  ["storage.traffic", () => flip(part("SD card"), "Traffic counts"), false],
  ["storage.backups", () => flip(part("SD card"), "A copy of the settings after each change"), false],
  ["storage.track", () => flip(part("SD card"), "Track of the position"), true],
  ["storage.enabled", () => flip(part("SD card"), "Use the SD card"), false],
  ["mqtt.host", () => type(part("MQTT / Home Assistant"), "Broker", "broker.lan"), "broker.lan"],
  ["mqtt.port", () => type(part("MQTT / Home Assistant"), "Port", "8883"), 8883],
  ["mqtt.tls", () => flip(part("MQTT / Home Assistant"), "TLS"), true],
  ["mqtt.username", () => type(part("MQTT / Home Assistant"), "User name", "ha"), "ha"],
  ["mqtt.password", () => type(part("MQTT / Home Assistant"), /^Password/, "broker-secret"), "broker-secret"],
  ["mqtt.clientId", () => type(part("MQTT / Home Assistant"), "Client ID", "p4-bench"), "p4-bench"],
  ["mqtt.topic", () => type(part("MQTT / Home Assistant"), "Base topic", "segap/bench"), "segap/bench"],
  ["mqtt.discoveryPrefix", () => type(part("MQTT / Home Assistant"), "Discovery prefix", "ha"), "ha"],
  ["mqtt.location", () => flip(part("MQTT / Home Assistant"), "Position for Home Assistant"), false],
  ["mqtt.commands", () => {
    expect(part("MQTT / Home Assistant").queryByText("Whoever can write to the broker can act on this device")).toBeNull();
    flip(part("MQTT / Home Assistant"), "Take commands from the broker");
    expect(part("MQTT / Home Assistant").getByText("Whoever can write to the broker can act on this device")).toBeTruthy();
  }, true],
  ["rtl433.mqtt.events", () => flip(part("MQTT / Home Assistant"), "Each decoded message"), false],
  ["rtl433.mqtt.undecoded", () => flip(part("MQTT / Home Assistant"), "Also signals that didn't decode"), true],
  ["rtl433.mqtt.discovery", () => flip(part("MQTT / Home Assistant"), "Home Assistant entities for sensors"), false],
  ["rtl433.mqtt.minSeen", () => type(part("MQTT / Home Assistant"), "Heard before it shows", "3"), 3],
  ["rtl433.mqtt.maxDevices", () => type(part("MQTT / Home Assistant"), "Sensors at most", "20"), 20],
  ["mqtt.discovery", () => flip(part("MQTT / Home Assistant"), "Home Assistant discovery"), false],
  ["mqtt.enabled", () => flip(part("MQTT / Home Assistant"), "Connect to a broker"), false],
];
/* the section Updates (esp32.update) */
ESP32.push(
  ["update.window.from", () => type(part("Updates"), "From", "01:30"), "01:30"],
  ["update.window.to", () => type(part("Updates"), "To", "04:30"), "04:30"],
  ["update.pre", () => flip(part("Updates"), "Pre-releases too"), true],
  ["update.auto", () => choose(part("Updates"), "Install new releases by itself", "Yes: the device checks GitHub"), "github"],
  ["update.checkH", () => type(part("Updates"), "Check every (hours)", "12"), 12],
);
/** Set on another tab, or the same fields for each port. */
const ELSEWHERE = ["halowRegion"];
const PORT_ADDRESS = /^(usbeth|usbPort)\.address\.(prefix|gateway|dns1|dns2)$/;
const HALOW = ["mode", "ssid", "password", "open", "region", "channel", "bw", "txPower", "maxStations", "bases"];
const RADIO = ["on", "channel", "txPower", "hidden", "maxClients"];

/** Every setting a schema has: "gps.mode", "wifi.ssid"… */
function leaves(s: unknown, path = ""): string[] {
  let x = s as { def: { type: string; innerType?: unknown; element?: unknown }; shape?: Record<string, unknown> };
  while (x.def.innerType) x = x.def.innerType as typeof x;
  if (x.def.type === "array" && (x.def.element as typeof x).def.type === "object") x = x.def.element as typeof x;
  return x.shape ? Object.entries(x.shape).flatMap(([k, v]) => leaves(v, path ? `${path}.${k}` : k)) : [path];
}

describe("every setting of an ESP32 device has its field", () => {
  it("leaves no key of the schemas out", () => {
    const covered = new Set([...ESP32.map((r) => r[0]), ...ELSEWHERE]);
    expect(leaves(esp32Schema).filter((k) => !covered.has(k) && !PORT_ADDRESS.test(k))).toEqual([]);
    expect(leaves(linkHalowSchema).filter((k) => !HALOW.includes(k))).toEqual([]);
    expect(leaves(profileRadioSchema).filter((k) => !RADIO.includes(k))).toEqual([]);
    // the contract with the device's own page, once it is in the tree
    const doc = "../../esp32/components/segap_web/SETTINGS.md";
    if (!existsSync(doc)) return;
    const named = [...readFileSync(doc, "utf8").matchAll(/`esp32\.([A-Za-z0-9.]+)(\[\]|\.\*)?`/g)].map((m) => m[1]!);
    for (const k of named) expect([...covered].some((x) => x === k || x.startsWith(`${k}.`)), k).toBe(true);
  });

  it("Hardware: uplinks, Wi-Fi to join, Ethernet, the USB ports, radio, GPS, SD card", () => {
    show(Esp32Editor);
    for (const [key, act, want] of ESP32) {
      act();
      if (want !== undefined) expect(at(`esp32/${key.replace(/\./g, "/")}`), key).toEqual(want);
    }
    // another name asks for its password; the old one never goes along
    expect(now.esp32!.wifi).toEqual([{ ssid: "Attic", password: "attic-secret" }]);
    type(page, "Latitude", "52.1");
    type(page, "Longitude", "4.9");
    expect(now.location).toEqual({ lat: 52.1, lon: 4.9 });
  }, 300_000);

  it("Networks: radios and ports by network, name, uplink; what can't be is grey with its reason", async () => {
    show(NetworksEditor);
    const table = part("Radios and ports");
    choose(table, "Network on RC32 C · Wi-Fi 2.4 GHz", "Yard cams");
    expect(now.groups[1]!.on).toEqual(["halow:u4", "wifi:u4"]);
    fireEvent.click(table.getByText("Not possible now (5)"));
    expect(table.getByText(/XIAO · HaLow: This board has HaLow client only/)).toBeTruthy();

    fireEvent.click(page.getAllByLabelText("Edit")[1]!);
    const form = within(await screen.findByRole("dialog"));
    type(form, "Wi-Fi name", "CAMS");
    flip(form, "Internet access");
    choose(form, "Uplink", "Ethernet");
    flip(form, "Only this uplink");
    flip(form, "Share this network with your tailnet");
    expect(field(form, "Use a Tailscale exit node").disabled).toBe(true);
    expect(field(form, "Devices can see each other").disabled).toBe(true);
    fireEvent.click(form.getByRole("checkbox", { name: /^RC32 A · Wi-Fi 2.4 GHz/ }));
    fireEvent.click(form.getByText("Apply"));
    await waitFor(() => expect(now.groups[1]).toMatchObject({ ssid: "CAMS", uplink: "eth", uplinkStrict: true, shareSubnet: true, on: ["halow:u4", "wifi:u4", "wifi:u2"] }));
    // the radio left the network it carried
    expect(now.groups[0]!.on).toEqual(["radio0", "wifi:u3", "halow:u2", "halow:u3"]);
  }, 300_000);

  it("Networks: a switch that can't be on names the network in its way", () => {
    show(NetworksEditor, (c) => Object.assign(c.groups[1]!, { enabled: false, on: ["radio0"] }));
    expect((screen.getByLabelText("Switch Yard cams") as HTMLInputElement).disabled).toBe(true);
  }, 300_000);

  it("Profiles: a row per board; a C6 has no 5 GHz, a C5 one band at a time", async () => {
    show(ProfilesEditor);
    expect((screen.getByLabelText("5 GHz") as HTMLInputElement).disabled).toBe(true);
    flip(page, "RC32 A: on the air");
    choose(page, "RC32 A: channel", "11");
    choose(page, "RC32 A: power", "8 dBm");
    type(page, "RC32 A: max devices", "6");
    flip(page, "RC32 A: hidden name");
    const want = { on: false, channel: 11, txPower: 8, maxClients: 6, hidden: true };
    expect(now.profiles[0]!.radios!["wifi:u2"]).toEqual(want);
    expect(Object.keys(want).sort()).toEqual([...RADIO].sort());
    // never at the top level, where an old server's copy would lose it
    expect(now["radios"]).toBeUndefined();
    h.write = () => ok({ channels: [{ channel: 6, networks: 3, strongest: -60, best: null }, { channel: 11, networks: 0, strongest: null, best: true }] });
    fireEvent.click(screen.getByText("Measure channels"));
    expect(await screen.findByText("best")).toBeTruthy();
    expect(h.requests.at(-1)).toMatchObject({ method: "POST", body: { band: "2g" } });
  }, 300_000);

  it("Profiles: 5 GHz on a C5", () => {
    show(ProfilesEditor, () => {}, { ...esp, board: { ...esp.board, chip: "ESP32-C5", bands: ["2g", "5g"] } });
    fireEvent.click(screen.getByLabelText("5 GHz"));
    expect(now.bands).toEqual(["5g"]);
    choose(page, "Channel (5 GHz)", "149 (5.8 GHz)");
    choose(page, "Channel width (5 GHz)", "40 MHz");
    expect(now).toMatchObject({ channel5: 149, width5: 40 });
  }, 300_000);

  it("USB links: what a board is for, its HaLow settings, login and refused settings", async () => {
    h.read = (url) => (pathOf(url).endsWith("/halow-channels") ? ok({ region: "US", source: "unit", channels: [{ ch: 12, bw: 2, freqKhz: 908000, eirpDbm: null }] }) : null);
    h.write = (_m, url) => ok(url.endsWith("/halow-scan") ? { results: [{ ssid: "Field", bssid: "0E:5E:A1:00:00:77", channel: 12, rssi: -60 }] } : {});
    show(UsbLinksEditor);
    type(page, "HaLow region of all boards", "us");
    expect(now.esp32!.halowRegion).toBe("US");
    expect(screen.getByText(/^Settings not taken: HaLow power/)).toBeTruthy();
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() => expect(h.requests.some((r) => r.url.endsWith("/usb/apply") && (r.body as { serial: string }).serial === "0E5EA1000004")).toBe(true));

    // RC32 C: its own HaLow network, channel from the board's list
    fireEvent.click(page.getAllByLabelText("Edit")[3]!);
    let form = within(await screen.findByRole("dialog"));
    flip(form, /^The network's own name and password/);
    type(form, "HaLow network", "CAMS-LONG");
    type(form, "HaLow password", "long-secret-1");
    await waitFor(() => choose(form, "HaLow channel", /^Channel 12/));
    type(form, "HaLow region", "us");
    type(form, "HaLow power (dBm)", "20");
    type(form, "HaLow devices at most", "4");
    flip(form, "Reachable from the tailnet");
    fireEvent.click(form.getByText("Apply"));
    await waitFor(() => expect(now.usbLinks[3]).toMatchObject({ shareBoard: true,
      halow: { mode: "ap", ssid: "CAMS-LONG", password: "long-secret-1", channel: 12, bw: 2, region: "US", txPower: 20, maxStations: 4 } }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // RC32 A becomes an internet source over an open network it found, by one access point only
    fireEvent.click(page.getAllByLabelText("Edit")[1]!);
    form = within(await screen.findByRole("dialog"));
    flip(form, /^Internet/);
    fireEvent.click(form.getByText("Search for HaLow networks"));
    fireEvent.click(await form.findByLabelText("Choose Field"));
    fireEvent.click(form.getByLabelText(/^0E:5E:A1:00:00:77/));
    fireEvent.click(form.getByText("Apply"));
    expect(form.getByText(/Type the HaLow password/)).toBeTruthy();
    flip(form, "Open network, without a password");
    fireEvent.click(form.getByText("Apply"));
    await waitFor(() => expect(now.usbLinks[1]).toMatchObject({ internetSource: true, mode: "RC32_ROUTER", halow: { mode: "sta", ssid: "Field", open: true, bases: ["0E:5E:A1:00:00:77"] } }));
    expect(now.esp32!.uplinks).toContain("usb:u2");
    expect(now.groups[0]!.on).toEqual(["radio0", "wifi:u3", "halow:u3"]);
  }, 300_000);

  it("USB links: a new board asks for its job, or takes another one's place", async () => {
    show(UsbLinksEditor, (c) => { c.usbLinks = [{ ...c.usbLinks[0]!, id: "u9", name: "Old XIAO", serial: "0E5EA1000099" }, ...c.usbLinks.slice(1)]; c.esp32!.uplinks = ["usb:u9", "wifi"]; });
    expect(screen.getByText("XIAO is new: what is this board for?")).toBeTruthy();
    fireEvent.click(screen.getByText("Use in place of Old XIAO"));
    expect(now.usbLinks[0]).toMatchObject({ id: "u9", name: "Old XIAO", serial: "0E5EA1000001" });
  }, 300_000);

  it("USB links: as the device reports them: a board that isn't plugged in, and new ones with and without a link", async () => {
    const tel = parseDeviceTelemetry({ rc32: [
      { linkId: "u1", serial: "0E5EA1000001", name: "XIAO", mode: "RC32_ROUTER", up: false, error: "not plugged in" },
      { linkId: "u2", serial: "0E5EA1000002", name: "RC32 0002", mode: "RC32_ROUTER", up: true, where: "hub 1", login: "ok" },
      { linkId: "", serial: "0E5EA1000009", name: "RC32 0009", up: false, where: "hub 2" },
    ] });
    show(UsbLinksEditor, (c) => {
      c.usbLinks = readPhoneConfig({ usbLinks: [c.usbLinks[0], { id: "u2", name: "RC32 0002", serial: "0E5EA1000002", mode: "RC32_ROUTER", enabled: true, internetSource: false, canReach: [], remoteSubnets: [] }] }).usbLinks;
      c.groups.forEach((g, i) => { g.on = i ? [] : ["radio0"]; });
    }, { ...esp, tel });
    expect(screen.getByText("Not plugged in")).toBeTruthy();
    expect(screen.queryByText("not plugged in")).toBeNull();
    expect(screen.getByText("RC32 0009 is new: what is this board for?")).toBeTruthy();
    expect(screen.getAllByText("Use in place of XIAO")).toHaveLength(2);
    // the first one becomes an access point: SegAP chooses its addresses
    fireEvent.click(within(screen.getByText("RC32 0002 is new: what is this board for?").closest<HTMLElement>("[role=alert]")!).getByText("Choose"));
    const form = within(await screen.findByRole("dialog"));
    flip(form, /^Access point/);
    choose(form, "Network on Wi-Fi 2.4 GHz", "Home");
    choose(form, "Network on HaLow", "Home");
    fireEvent.click(form.getByText("Apply"));
    await waitFor(() => expect(now.usbLinks[1]).toMatchObject({ mode: "PHONE_ROUTER", gateway: "10.48.2.1", peerIp: "10.48.2.2", prefix: 24, halow: { mode: "ap" } }));
    // the other one takes the place of the one that is gone
    fireEvent.click(await screen.findByText("Use in place of XIAO"));
    expect(now.usbLinks[0]).toMatchObject({ id: "u1", name: "XIAO", serial: "0E5EA1000009" });
    expect(screen.queryByText("Use in place of XIAO")).toBeNull();
  }, 300_000);

  it("Hardware: Ethernet without a module is off, and WAN looks for one", async () => {
    const tel = { ...esp.tel, router: { ...esp.tel.router!, ports: esp.tel.router!.ports.map((p) => (p.name === "eth" ? { ...p, present: false, up: false, model: null } : p)) } };
    h.write = () => ok({ state: "OFF", model: null, error: "Ethernet isn't in use: name it in a network or in the uplinks first" });
    show(Esp32Editor, (c) => { delete c.esp32!.eth; }, { ...esp, tel });
    expect(at("esp32/uplinks")).toContain("eth");
    expect(field(part("Ethernet"), "Ethernet is").value).toBe("Off");
    fireEvent.click(part("Ethernet").getByText("Look again"));
    await waitFor(() => expect(h.requests.at(-1)!.url).toContain("/port/look"));
    choose(part("Ethernet"), "Ethernet is", /^WAN/);
    expect(at("esp32/eth/module")).toBe("auto");
    expect(at("esp32/uplinks")).toEqual(["usb:u1", "eth", "wifi"]);
  }, 300_000);

  it("MQTT / Home Assistant: a hidden password stays with its broker, and what the device would refuse is said there", () => {
    show(Esp32Editor, (c) => { c.esp32!.mqtt = { ...c.esp32!.mqtt, password: SECRET_MASK }; });
    const mqtt = () => part("MQTT / Home Assistant");
    expect(field(mqtt(), /^Password/).placeholder).toBe("•••••• (unchanged)");
    expect(mqtt().getByText("Hidden: the current password is kept unless you type a new one.")).toBeTruthy();
    // typing nothing keeps it; another broker asks for its own
    type(mqtt(), "Base topic", "segap/bench");
    expect(now.esp32!.mqtt!.password).toBe(SECRET_MASK);
    type(mqtt(), "Broker", "other-broker.lan");
    expect(now.esp32!.mqtt!.password).toBe("");
    type(mqtt(), "Base topic", "/segap");
    expect(mqtt().getByText("1-64 letters, digits, - _ or /, not / at its start or end")).toBeTruthy();
    expect(within(mqtt().getByRole("alert", { name: "Problems" })).getByText("MQTT: the topic must be 1-64 letters, digits, - _ or /, and can't begin or end with /")).toBeTruthy();
    type(mqtt(), "Broker", "broker..lan");
    expect(within(mqtt().getByRole("alert", { name: "Problems" })).getByText("MQTT: 'broker..lan' is not a name or an address")).toBeTruthy();
    type(mqtt(), "Broker", "");
    expect(mqtt().getByText("Type the broker's name or address")).toBeTruthy();
    // the position goes out only while it is shared
    flip(part("Location (GPS)"), "Share my position");
    expect(mqtt().getByText(/no position goes to the broker either/)).toBeTruthy();
  }, 300_000);

  it("Updates: a window or any time, and this server only for a device that fetches releases", () => {
    show(Esp32Editor);
    const updates = () => part("Updates");
    expect(field(updates(), "From").value).toBe("02:00");
    expect(updates().getByText(/UTC: this server doesn't know the device's time zone/)).toBeTruthy();
    fireEvent.click(updates().getByLabelText("Any time"));
    expect(now.esp32!.update).toEqual({ auto: "server", pre: false });
    fireEvent.click(updates().getByLabelText("Only between"));
    expect(now.esp32!.update!.window).toEqual({ from: "02:00", to: "05:00" });
    type(updates(), "To", "");
    expect(within(updates().getByRole("alert", { name: "Problems" })).getByText("Updates: the window needs from and to as times like 02:00")).toBeTruthy();
    type(updates(), "To", "02:00");
    expect(within(updates().getByRole("alert", { name: "Problems" })).getByText("Updates: the window's from and to can't be the same")).toBeTruthy();
    cleanup();
    show(Esp32Editor, (c) => { c.esp32!.update = { auto: "off" }; }, { ...esp, board: { ...esp.board, upgrade: false } });
    fireEvent.click(field(updates(), "Install new releases by itself"));
    expect(screen.queryByRole("option", { name: "Yes: this server installs them", hidden: true })).toBeNull();
    expect(updates().getByText(/doesn't fetch releases yet/)).toBeTruthy();
    expect(screen.queryByLabelText("Check every (hours)")).toBeNull();
  }, 300_000);

  it("MQTT / Home Assistant only on a device with the MQTT client, the rtl433 part only with its receivers", () => {
    show(Esp32Editor, () => {}, { ...esp, board: { ...esp.board, rtl433: false } });
    expect(part("MQTT / Home Assistant").queryByLabelText("Each decoded message")).toBeNull();
    cleanup();
    show(Esp32Editor, () => {}, { ...esp, board: { ...esp.board, mqtt: false } });
    expect(screen.queryByRole("region", { name: "MQTT / Home Assistant" })).toBeNull();
  }, 300_000);

  it("a device from before 0.3 is offered only what it knows", () => {
    show(Esp32Editor, (c) => { c.esp32 = { uplinks: ["usb", "wifi", "eth"] }; }, { ...esp, board: { ...esp.board, carriers: false, gps: false, storage: false } });
    for (const t of ["Ethernet", "USB Ethernet", "Main USB port", "SD card"]) expect(screen.queryByRole("region", { name: t })).toBeNull();
    expect(part("WAN / Uplinks").queryByLabelText("Check of Wi-Fi")).toBeNull();
    expect(part("Location (GPS)").queryByLabelText("Share my position")).toBeNull();
  }, 300_000);
});
