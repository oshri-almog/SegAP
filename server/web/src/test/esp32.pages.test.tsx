// @vitest-environment jsdom
/*
 * An ESP32 device's pages over the demo's server: the overview with "Use now" and the boards' logins, a save through the
 * configuration tab, the card's files, and the locks on the page of a unit it sets.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { DemoBackend } from "../demo/backend";
import { SET_PARK } from "../demo/configsets";
import { DEVICE_P4, UNIT_P4_A } from "../demo/world";
import { installHarness, renderAt } from "./harness";

const h = installHarness();
let demo: DemoBackend;
beforeEach(() => {
  demo = new DemoBackend();
  h.read = (url) => demo.handle("GET", url);
  h.write = (method, url, body) => demo.handle(method, url, body);
});
const sent = (method: string, end: string) => h.requests.filter((r) => r.method === method && r.url.endsWith(end));
const WAIT = { timeout: 60_000 };

describe("an ESP32 device", () => {
  it("shows its uplinks, radios and parts that are off; an uplink can be chosen and a login given", async () => {
    await renderAt(`/devices/${DEVICE_P4}`);
    fireEvent.click(await screen.findByLabelText("Use Ethernet now", {}, WAIT));
    expect(await screen.findByText("chosen by hand", {}, WAIT)).toBeTruthy();
    expect(sent("POST", "/uplink")[0]!.body).toEqual({ name: "eth" });
    fireEvent.click(screen.getByText("Back to automatic"));
    await waitFor(() => expect(screen.queryByText("chosen by hand")).toBeNull(), WAIT);
    expect(screen.getAllByText("RC32 A · Wi-Fi 2.4 GHz").length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Switch on: GPS receiver")).toBeTruthy();
    expect(screen.queryByText(/\(fixed\)/)).toBeNull();
    expect(screen.getAllByText("RC32 B has other settings until SegAP has its login")).toHaveLength(2);
    fireEvent.click(screen.getByText("Give it"));
    await waitFor(() => expect(screen.queryByText("RC32 B has other settings until SegAP has its login")).toBeNull(), WAIT);
    expect(h.errors).toEqual([]);
  }, 300_000);

  it("says which shared subnets wait for the tailnet's approval, and of the others only that they are offered", async () => {
    const p4 = demo.world.phones.find((p) => p.id === DEVICE_P4)!;
    const node = { group: "router", groupName: "router", state: "Running", hostname: "segap-workshop-p4", ip: "100.64.0.15", nodeId: "nP4", authUrl: null, exit: null, subnet: null, version: "1", memMB: null, error: null,
      routes: [{ cidr: "10.192.40.0/24" }, { cidr: "10.48.11.2/32" }] };
    h.read = (url) => {
      const r = demo.handle("GET", url);
      if (url.endsWith(`/devices/${DEVICE_P4}`)) Object.assign((r.body as { telemetry: object }).telemetry, { ts: [node] });
      if (url.endsWith("/segap-machines")) (r.body as { rows: unknown[] }).rows.push({ nodeId: "nP4", name: "segap-workshop-p4", expectedName: "segap-workshop-p4", deviceId: p4.id, deviceName: p4.name, network: null, kind: "device", online: true,
        lastSeen: null, owner: null, tagged: true, status: "ok", unapproved: ["10.48.11.2/32"] });
      return r;
    };
    await renderAt(`/devices/${DEVICE_P4}`);
    expect(await screen.findByText("waiting for approval", {}, WAIT)).toBeTruthy();
    expect(screen.getAllByText("offered")).toHaveLength(1);
  }, 300_000);

  it("lists Ethernet as not switched on while it has no module", async () => {
    const p4 = demo.world.phones.find((p) => p.id === DEVICE_P4)!;
    h.read = (url) => {
      const r = demo.handle("GET", url);
      if (url.endsWith(`/devices/${DEVICE_P4}/config`)) delete (r.body as { config: { esp32: Record<string, unknown> } }).config.esp32["eth"];
      return r;
    };
    Object.assign(p4.esp32!.ports.find((p) => p.name === "eth")!, { present: false, up: false, role: "wan" });
    await renderAt(`/devices/${DEVICE_P4}`);
    expect(await screen.findByLabelText("Switch on: Ethernet", {}, WAIT)).toBeTruthy();
  }, 300_000);

  it("shows its firmware: who installs new releases by itself, this server's last automatic try, and installs one by hand", async () => {
    await renderAt(`/devices/${DEVICE_P4}`);
    expect(await screen.findByText("from this server (02:00-05:00 UTC)", {}, WAIT)).toBeTruthy();
    expect(screen.getByText(/: 0\.3\.0-1 → 0\.3\.1-1 went back: SegAP 0\.3\.1-1 did not prove itself: 0\.3\.0-1 runs again$/)).toBeTruthy();
    expect(screen.getByText(/this server doesn't install it by itself again: 0\.3\.1-1\./)).toBeTruthy();
    expect(screen.getByText("went back")).toBeTruthy();
    fireEvent.click(screen.getByText("Install 0.3.2-1"));
    fireEvent.click(await screen.findByText("Upgrade to 0.3.2-1", {}, WAIT));
    await waitFor(() => expect(sent("POST", "/software/upgrade")[0]?.body).toEqual({ version: "0.3.2-1" }), WAIT);
    expect(h.errors).toEqual([]);
  }, 300_000);

  it("says that it crashed", async () => {
    Object.assign(demo.world.phones.find((p) => p.id === DEVICE_P4)!.esp32!, { safeMode: 2, crash: "LoadProhibited in sg_usb" });
    await renderAt(`/devices/${DEVICE_P4}`);
    expect(await screen.findByText("SegAP runs in safe mode", {}, WAIT)).toBeTruthy();
    expect(screen.getByText("Last crash: LoadProhibited in sg_usb")).toBeTruthy();
  }, 300_000);

  it("saves a change of its hardware, and shows the device's own refusal before it is sent", async () => {
    await renderAt(`/devices/${DEVICE_P4}/config?tab=hardware`);
    const radio = within(await screen.findByRole("region", { name: "Radio" }, WAIT));
    fireEvent.change(radio.getByLabelText("Country"), { target: { value: "D" } });
    expect(await screen.findByText("1 problem", {}, WAIT)).toBeTruthy();
    fireEvent.change(radio.getByLabelText("Country"), { target: { value: "DE" } });
    fireEvent.click(screen.getByText("Review and save"));
    fireEvent.click(await screen.findByText("Save to router", {}, WAIT));
    await waitFor(() => expect(sent("PUT", "/config")).toHaveLength(1), WAIT);
    const config = (sent("PUT", "/config")[0]!.body as { config: { esp32: Record<string, unknown> } }).config;
    // only what was changed: no default is written out, the passwords stay hidden
    expect(config.esp32).toMatchObject({ country: "DE", eth: { module: "w5500" }, wifi: [{ ssid: "Office", password: "••••••" }] });
    expect(config.esp32).not.toHaveProperty("uplinkProbe");
  }, 300_000);

  it("lists, deletes and formats on its card", async () => {
    await renderAt(`/devices/${DEVICE_P4}/card`);
    expect(await screen.findAllByLabelText(/^Download /, {}, WAIT)).toHaveLength(8);
    fireEvent.click(screen.getByText("More files"));
    await waitFor(() => expect(screen.getAllByLabelText(/^Download /)).toHaveLength(12), WAIT);
    const first = screen.getAllByLabelText(/^Delete /)[0]!;
    fireEvent.click(first);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }, WAIT));
    await waitFor(() => expect(h.requests.some((r) => r.method === "DELETE" && decodeURIComponent(r.url).includes("path=logs/"))).toBe(true), WAIT);
    fireEvent.click(screen.getByText("Format…"));
    const ask = within(await screen.findByRole("dialog", {}, WAIT));
    expect((ask.getByRole("button", { name: "Format the card" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(ask.getByLabelText("Type FORMAT to confirm"), { target: { value: "FORMAT" } });
    fireEvent.click(ask.getByRole("button", { name: "Format the card" }));
    expect(await screen.findByText("No files", {}, WAIT)).toBeTruthy();
  }, 300_000);

  it("locks on a unit's page what it sets there, and names who knows its login", async () => {
    await renderAt(`/nodes/${UNIT_P4_A}/config`);
    expect(await screen.findByText("Workshop P4 sets a part of this unit's configuration", {}, WAIT)).toBeTruthy();
    expect(screen.getAllByText("set by Workshop P4").length).toBeGreaterThan(0);
    expect((screen.getByText("Change the HaLow network…").closest("button") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    expect(await screen.findByText("Who knows its login", {}, WAIT)).toBeTruthy();
  }, 300_000);

  it("has its settings in the config sets: the boards' channels, and a network on every free radio", async () => {
    await renderAt(`/config/sets/${SET_PARK}`);
    fireEvent.click(await screen.findByRole("tab", { name: /^Profiles|^Hotspot profiles/ }, WAIT));
    fireEvent.click((await screen.findAllByLabelText(/^Edit /, {}, WAIT))[0]!);
    const pick = (label: string, option: string) => {
      const input = screen.getAllByLabelText(label).find((x) => x.tagName === "INPUT")!;
      fireEvent.click(input);
      fireEvent.click(within(document.getElementById(input.getAttribute("aria-controls")!)!).getAllByRole("option", { hidden: true }).find((o) => o.textContent === option)!);
    };
    await screen.findAllByLabelText("Channel of board 1", {}, WAIT);
    expect((screen.getAllByLabelText("Channel of board 2").find((x) => x.tagName === "INPUT") as HTMLInputElement).disabled).toBe(true);
    pick("Channel of board 1", "3");
    pick("Channel of board 2", "9");
    fireEvent.click(screen.getByText("Apply"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), WAIT);
    fireEvent.click(screen.getByRole("tab", { name: /^Networks/ }));
    fireEvent.click((await screen.findAllByLabelText(/^Edit /, {}, WAIT))[0]!);
    fireEvent.click(await screen.findByLabelText("On every free radio of HaLow boards (ESP32)", {}, WAIT));
    fireEvent.click(screen.getByText("Apply"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), WAIT);
    fireEvent.click(screen.getByText("Review changes"));
    const save = await screen.findByRole("button", { name: "Save and apply" }, WAIT);
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false), WAIT);
    fireEvent.click(save);
    await waitFor(() => {
      const put = h.requests.find((r) => r.method === "PUT" && r.url.includes("/config-sets/"));
      const text = JSON.stringify(put?.body ?? null);
      expect(text).toContain('"boardChannels":[3,9]');
      expect(text).toContain('"everyRadio":true');
    }, WAIT);
  }, 300_000);
});
