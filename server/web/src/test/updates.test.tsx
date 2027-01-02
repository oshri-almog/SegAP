// @vitest-environment jsdom
/*
 * Firmware for ESP32 devices and their sensors, over the demo's server: the Software card of a 0.4 device (GitHub, this server with and
 * without the device's permission, a radio that needs firmware, who may install), the tab Devices & sensors, and the page with the files,
 * the version on offer and the default for automatic updates.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { DemoBackend } from "../demo/backend";
import { DEVICE_P4 } from "../demo/world";
import { DASH } from "../lib/format";
import { autoText } from "../pages/devices/UpdatesCard";
import { thingIdOf, valueText } from "../pages/devices/DeviceSensors";
import { segapBoardLabel } from "../pages/firmware/SegapFirmware";
import { installHarness, ok, renderAt } from "./harness";

const h = installHarness();
let demo: DemoBackend;
beforeEach(() => {
  demo = new DemoBackend();
  h.read = (url) => demo.handle("GET", url);
  h.write = (method, url, body) => (url.endsWith("/updates/install") ? ok({}) : demo.handle(method, url, body));
});
const p4 = () => demo.world.phones.find((p) => p.id === DEVICE_P4)!;
const sent = (method: string, end: string) => h.requests.filter((r) => r.method === method && r.url.endsWith(end)).map((r) => r.body);
const WAIT = { timeout: 60_000 };
const section = async (name: string) => within(await screen.findByLabelText(name, { selector: "section" }, WAIT));

describe("words", () => {
  it("says when new versions come, what a value is, and which board a file is for", () => {
    expect(autoText({ mode: "off", hour: 4, test: false, zone: "utc" })).toBe("Only when somebody installs it");
    expect(autoText({ mode: "server", hour: 4, test: true, zone: "server" })).toBe("By itself from this server after 04:00 (this server's time zone), test versions too");
    expect(autoText({ mode: "github", hour: 23, test: false, zone: "utc" })).toBe("By itself from GitHub after 23:00 (UTC), no test versions");
    expect([valueText({ name: "t", value: 21.50001, unit: "°C" }), valueText({ name: "d", value: true }), valueText({ name: "x", value: null })]).toEqual(["21.5 °C", "on", DASH]);
    expect(["0E:5E:A1:00:00:51", "0e5ea1000051", "n:0e5ea1000051", "0e:5e", "x"].map(thingIdOf)).toEqual(["n:0e5ea1000051", "n:0e5ea1000051", "n:0e5ea1000051", null, null]);
    expect(segapBoardLabel("osptek-p4c5-rev1")).toBe("OSPTEK ESP32-P4C5, chip before v3.0");
  });
});

describe("the Software card", () => {
  it("shows what runs, looks for updates and installs a version from GitHub", async () => {
    await renderAt(`/devices/${DEVICE_P4}`);
    const gh = await section("From GitHub");
    expect(gh.getByText("installed")).toBeTruthy();
    expect(screen.getByText(/^By itself from GitHub after 04:00/)).toBeTruthy();
    expect(screen.getByText("ESP32-C6, firmware 2.13.1, build 1")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Look for updates: GitHub"));
    await waitFor(() => expect(sent("POST", "/updates/check")).toEqual([{ source: "github" }]), WAIT);
    fireEvent.click(screen.getByLabelText("Install 0.3.0-1 from GitHub"));
    const ask = within(await screen.findByRole("dialog", {}, WAIT));
    expect(ask.getByText(/older than the one it runs/)).toBeTruthy();
    fireEvent.click(ask.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(sent("POST", "/updates/install")).toEqual([{ source: "github", what: "device", version: "0.3.0-1" }]), WAIT);
    expect(h.errors).toEqual([]);
  }, 300_000);

  it("installs from this server only where the device allows it", async () => {
    const u = p4().esp32!.updates;
    Object.assign(u.server.device!, { version: "0.4.1-1", newer: true });
    await renderAt(`/devices/${DEVICE_P4}`);
    const own = await section("From this server");
    expect(own.getByText(/doesn't take firmware from this server/)).toBeTruthy();
    expect(screen.queryByLabelText("Install 0.4.1-1 from this server")).toBeNull();
    u.server.allowed = true;
    fireEvent.click(screen.getByLabelText("Look for updates: this server"));
    fireEvent.click(await screen.findByLabelText("Install 0.4.1-1 from this server", {}, WAIT));
    fireEvent.click(within(await screen.findByRole("dialog", {}, WAIT)).getByRole("button", { name: "Install" }));
    await waitFor(() => expect(sent("POST", "/updates/install")).toEqual([{ source: "server", what: "device" }]), WAIT);
  }, 300_000);

  it("offers the radio's firmware when it is needed, and nothing while a firmware is on trial", async () => {
    const u = p4().esp32!.updates;
    Object.assign(u.radio!, { running: 0, needed: true });
    u.running.trial = true;
    await renderAt(`/devices/${DEVICE_P4}`);
    expect(await screen.findByText("Its radio needs new firmware", {}, WAIT)).toBeTruthy();
    expect(screen.getByText(/without SegAP's own functions/)).toBeTruthy();
    expect((await screen.findByLabelText("Load the radio's firmware from GitHub", {}, WAIT) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("on trial")).toBeTruthy();
  }, 300_000);
});

describe("Devices & sensors", () => {
  it("lists values, switches what may be switched, finds and names a new one", async () => {
    await renderAt(`/devices/${DEVICE_P4}/sensors`);
    expect(await screen.findByText("24.6 °C", {}, WAIT)).toBeTruthy();
    expect(screen.getByText("Silent: Water tank")).toBeTruthy();
    expect(screen.getByText("can be forged")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Greenhouse: valve"));
    await waitFor(() => expect(sent("POST", "/things/send")).toEqual([{ id: "n:0e5ea1000151", name: "valve", value: true }]), WAIT);
    fireEvent.click(screen.getByText("Look for new sensors"));
    fireEvent.click(await screen.findByLabelText("Add 0e:5e:a1:00:01:53", {}, WAIT));
    const form = within(await screen.findByRole("dialog", {}, WAIT));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Gate" } });
    fireEvent.click(form.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(sent("POST", "/things/add")).toEqual([{ id: "n:0e5ea1000153", name: "Gate", format: "json" }]), WAIT);
    expect(await screen.findByText("Gate", {}, WAIT)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Forget Water tank"));
    fireEvent.click(within(await screen.findByRole("dialog", {}, WAIT)).getByRole("button", { name: "Forget" }));
    await waitFor(() => expect(screen.queryByText("Water tank")).toBeNull(), WAIT);
    expect(h.errors).toEqual([]);
  }, 300_000);
});

describe("the files on the server", () => {
  it("lists them; an admin chooses what is offered and the default", async () => {
    await renderAt("/firmware?tab=segap");
    expect(await screen.findByText("segap-radio_1_esp32c6.bin", {}, WAIT)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/^A default for automatic updates/));
    fireEvent.click(screen.getByLabelText("Also test versions"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent("PUT", "/segap-updates")).toEqual([{ offer: "newest", version: null, timezone: "Asia/Jerusalem", defaults: { auto: "server", hour: 4, test: true } }]), WAIT);
    await waitFor(() => expect((screen.getByText("Write it to every device…").closest("button") as HTMLButtonElement).disabled).toBe(false), WAIT);
    fireEvent.click(screen.getByText("Write it to every device…"));
    fireEvent.click(await screen.findByRole("button", { name: "Write it" }, WAIT));
    await waitFor(() => expect(sent("POST", "/segap-updates/default")).toHaveLength(1), WAIT);
    fireEvent.click(screen.getByText("No test version"));
    await waitFor(() => expect(h.requests.some((r) => r.method === "PATCH" && (r.body as { test: boolean }).test === false)).toBe(true), WAIT);
    expect(h.errors).toEqual([]);
  }, 300_000);
});
