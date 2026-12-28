// @vitest-environment jsdom
/* The card against the pretend port (mock/usbPort.ts): roles, checks, Keep, Go back, lost answers, other boards. */
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPi } from "../../../mock/pi";
import { type Board, type UsbPortMock, createUsbPort, usbPortConfig } from "../../../mock/usbPort";
import type { UsbPortConfig } from "./usbPort";
import { UsbPortCard } from "./UsbPortCard";

let port: UsbPortMock;
let calls: string[];
/** The next request to each of these breaks: before it reaches the board, or the board's answer to it. */
let broken: Record<string, "request" | "answer">;
/** No answer at all, as after the cable got another address. */
let gone: boolean;
/** Seconds the board's clock is ahead: its 3 minutes pass at once. */
let ahead: number;

beforeAll(() => {
  configure({ asyncUtilTimeout: 10_000 });
  // what jsdom lacks and Mantine uses
  const media = { matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ ...media, media: query }) });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const pi = createPi();
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const name = path.replace("/api/rpc/", "");
    calls.push(name);
    const how = gone ? "request" : broken[name];
    delete broken[name];
    if (how === "request") throw new TypeError("Failed to fetch");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const a = port.rpc(name, body) ?? pi.handle("POST", path, body, new Headers(init?.headers).get("x-requested-with"));
    if (how === "answer") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(a.body), { status: a.status });
  });
});

beforeEach(() => {
  calls = [];
  broken = {};
  gone = false;
  ahead = 0;
});
afterEach(cleanup);

function show({ config, board, host = "192.168.1.50" }: { config?: UsbPortConfig; board?: Board; host?: string } = {}) {
  port = createUsbPort({ config, board, now: () => Date.now() + ahead * 1000 });
  open(host);
}
function open(host = "192.168.1.50") {
  render(
    <MantineProvider>
      <QueryClientProvider client={new QueryClient()}>
        <UsbPortCard pageHost={host} />
      </QueryClientProvider>
    </MantineProvider>,
  );
}

const LAN = "LAN: give the connected device internet";
const WAN = "WAN: get internet from the connected device";
const OFF = "Off: only for managing this board";
const choose = async (label: string) => fireEvent.click(await screen.findByRole("radio", { name: label }));
const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
const flip = (name: string) => fireEvent.click(screen.getByRole("switch", { name }));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const sent = (name: string) => calls.filter((c) => c === `usb_port_${name}`).length;

describe("the USB port card", { timeout: 60_000 }, () => {
  it("shows the port in Off, and only the settings of the chosen role", async () => {
    show();
    expect(await screen.findByText("10.55.0.1/28")).toBeTruthy();
    expect(screen.getByText("example-laptop · 10.55.0.2")).toBeTruthy();
    expect(screen.getByText("Only SSH and the console over the cable, not this page")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Allow management over USB" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    await choose(LAN);
    expect(screen.getByRole("switch", { name: "Offer the board as gateway" })).toBeTruthy();
    expect(await screen.findByRole("checkbox", { name: /Guests/ })).toBeTruthy();
    await choose(WAN);
    expect(screen.queryByRole("switch", { name: "Offer the board as gateway" })).toBeNull();
    expect(screen.getByRole("radio", { name: "Use USB last" })).toBeTruthy();
    await choose(OFF);
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("changes to LAN with its switches, shows the new address, and keeps it", async () => {
    show();
    await choose(LAN);
    flip("Internet access");
    flip("May reach the home network");
    flip("The connected device may switch the role");
    fireEvent.click(await screen.findByRole("checkbox", { name: /Guests/ }));
    await press("Apply");
    expect(await screen.findByText("USB port: Off → LAN")).toBeTruthy();
    expect(screen.getByRole("link", { name: "192.168.201.1" })).toBeTruthy();
    expect(screen.getByText(/The old setting returns in [23]:\d\d/)).toBeTruthy();
    expect(screen.getByRole("radio", { name: WAN })).toHaveProperty("disabled", true);
    await press("Keep");
    expect(await screen.findByText("The change is kept.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
    const before = usbPortConfig();
    expect(port.stored()).toEqual({ ...before, role: "lan", hostMaySwitch: false, lan: { ...before.lan, internet: false, homeNetwork: false, canReach: ["g2"] } });
  });

  it("goes back at once when asked, and the form shows the old role", async () => {
    show();
    await choose(LAN);
    await press("Apply");
    await press("Go back");
    expect(await screen.findByText("The board went back to the old setting.")).toBeTruthy();
    expect(port.stored()).toEqual(usbPortConfig());
    expect(screen.getByRole("radio", { name: OFF, checked: true })).toBeTruthy();
  });

  it("says so when the time ran out, and still has the edits", async () => {
    show();
    await choose(LAN);
    await press("Apply");
    await screen.findByRole("button", { name: "Keep" });
    ahead = 181;
    expect(await screen.findByText("The board went back to the old setting.")).toBeTruthy();
    expect(port.stored()).toEqual(usbPortConfig());
    expect(screen.getByRole("radio", { name: LAN, checked: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
  });

  it("sends a fixed WAN address only when it is right", async () => {
    show();
    await choose(WAN);
    fireEvent.click(screen.getByRole("radio", { name: "Fixed address" }));
    fireEvent.click(screen.getByRole("radio", { name: "Use USB first" }));
    type("Board's address", "10.48.1.2");
    type("Gateway (the connected device)", "10.48.2.1");
    await press("Apply");
    expect(await screen.findByText("Must be inside 10.48.1.0/24")).toBeTruthy();
    expect(sent("set")).toBe(0);
    type("Gateway (the connected device)", "10.48.1.1");
    await press("Apply");
    await press("Keep");
    await screen.findByText("The change is kept.");
    expect(port.stored().wan).toEqual({ dhcp: false, ip: "10.48.1.2", prefix: 24, gateway: "10.48.1.1", dns1: "", dns2: "", prefer: "first" });
  });

  it.each([
    ["the board took the change, but the answer is lost", { usb_port_set: "answer" }, 1],
    ["the request to keep it is lost", { usb_port_keep: "request" }, 2],
    ["it was kept, but the answer is lost", { usb_port_keep: "answer" }, 1],
    ["the board is silent once", { usb_port_get: "request" }, 1],
  ] as const)("keeps a good change when %s", async (_, requests, keeps) => {
    show();
    await choose(LAN);
    broken = { ...requests };
    await press("Apply");
    await press("Keep");
    expect(await screen.findByText("The change is kept.")).toBeTruthy();
    expect(port.stored().role).toBe("lan");
    expect([sent("set"), sent("keep")]).toEqual([1, keeps]);
  });

  it("says so when the change did not reach the board, and changes at the next try", async () => {
    show();
    await choose(LAN);
    broken = { usb_port_set: "request" };
    await press("Apply");
    expect(await screen.findByText(/the board still has the old setting/)).toBeTruthy();
    await press("Apply");
    expect(await screen.findByText("USB port: Off → LAN")).toBeTruthy();
    expect(screen.queryByText(/the board still has the old setting/)).toBeNull();
  });

  it("shows why the board refuses", async () => {
    show();
    await choose(LAN);
    await screen.findByRole("button", { name: "Apply" });
    // the connected device changes the role at the same moment
    port.rpc("usb_port_set", { config: usbPortConfig("wan") });
    await press("Apply");
    expect(await screen.findByText("another change of the USB port waits to be kept")).toBeTruthy();
    // and that change shows, to be kept here too
    expect(await screen.findByText("USB port: Off → WAN")).toBeTruthy();
  });

  it("can keep a change on a page opened meanwhile", async () => {
    show();
    await choose(LAN);
    await press("Apply");
    await screen.findByRole("button", { name: "Keep" });
    cleanup();
    open("192.168.201.1");
    expect(await screen.findByText("USB port: Off → LAN")).toBeTruthy();
    await press("Keep");
    expect(await screen.findByText("The change is kept.")).toBeTruthy();
    expect(port.stored().role).toBe("lan");
  });

  it("warns on a page opened over the cable, and points to the new address while the board is silent", async () => {
    show({ config: usbPortConfig("lan"), host: "192.168.201.1" });
    await screen.findByText("192.168.201.1/24");
    type("Board's address", "192.168.50.1");
    expect(await screen.findByText("This page was opened over the USB cable.")).toBeTruthy();
    expect(screen.getByText(/Afterwards open http:\/\/192\.168\.50\.1.* and press Keep there/)).toBeTruthy();
    await choose(WAN);
    expect(screen.getByText(/isn't known in advance/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Fixed address" }));
    expect(screen.getByText(/Afterwards open it at the new address/)).toBeTruthy();
    await choose(OFF);
    expect(screen.getByText(/can't be opened over the cable/)).toBeTruthy();
    await choose(LAN);
    await press("Apply");
    await screen.findByRole("button", { name: "Keep" });
    gone = true;
    expect(await screen.findByText(/does not answer here at the moment/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "192.168.50.1" }).getAttribute("href")).toContain("//192.168.50.1");
  });

  it("shows no cable warning on a page from the home network, but the new address", async () => {
    show();
    await choose(LAN);
    expect(screen.queryByText(/over the USB cable/)).toBeNull();
    type("Board's address", "192.168.50.1");
    expect(screen.getByText(/New address of the board on the cable/).textContent).toContain("192.168.50.1");
  });

  it("names the reason on a board without a device port, and what to do about it", async () => {
    show({ board: "zero2w" });
    expect(await screen.findByText(/dtoverlay=dwc2/)).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    cleanup();
    show({ board: "pi3" });
    expect(await screen.findByText("A Raspberry Pi 3 has no USB port that can act as a device.")).toBeTruthy();
  });

  it("says that internet over USB needs SegAP, and that no device was seen", async () => {
    show({ board: "stopped", config: usbPortConfig("lan") });
    expect(await screen.findByText("No internet over USB while SegAP is stopped")).toBeTruthy();
    cleanup();
    show({ board: "alone" });
    expect(await screen.findByText("None seen yet")).toBeTruthy();
  });

  it("shows an error when the port can't be read", async () => {
    port = createUsbPort();
    gone = true;
    open();
    expect(await screen.findByText("The USB port can't be read")).toBeTruthy();
    await waitFor(() => expect(sent("get")).toBe(1));
  });
});
