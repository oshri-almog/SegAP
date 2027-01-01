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
/** How long the board takes for each of these (ms). */
let slow: Record<string, number>;
/** The session ended: every request is refused. */
let loggedOut: boolean;
/** Seconds the board's clock is ahead: its 3 minutes pass at once. */
let ahead: number;

beforeAll(() => {
  configure({ asyncUtilTimeout: 10_000 });
  // what jsdom lacks and Mantine uses
  const media = { matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ ...media, media: query }) });
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const pi = createPi();
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const name = path.replace("/api/rpc/", "");
    calls.push(name);
    const how = gone ? "request" : broken[name];
    delete broken[name];
    if (how === "request") throw new TypeError("Failed to fetch");
    if (loggedOut) return new Response(JSON.stringify({ error: "Log in again." }), { status: 401 });
    if (slow[name]) {
      await new Promise((done, abort) => {
        setTimeout(done, slow[name]);
        init?.signal?.addEventListener("abort", () => abort(new TypeError("Failed to fetch")));
      });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const a = port.rpc(name, body) ?? pi.handle("POST", path, body, new Headers(init?.headers).get("x-requested-with"));
    if (how === "answer") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(a.body), { status: a.status });
  });
});

beforeEach(() => {
  calls = [];
  broken = {};
  slow = {};
  gone = false;
  loggedOut = false;
  ahead = 0;
  vi.mocked(Element.prototype.scrollIntoView).mockClear();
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
/** Presses Keep once the port is plugged in again. */
const keep = async () => {
  await screen.findByRole("button", { name: "Keep" });
  ahead += 5;
  await press("Keep");
};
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
    await keep();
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
    await keep();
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
    await keep();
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
    await keep();
    expect(await screen.findByText("The change is kept.")).toBeTruthy();
    expect(port.stored().role).toBe("lan");
  });

  it.each([
    ["Keep", "The change is kept.", "192.168.50.1"],
    ["Go back", "The board went back to the old setting.", ""],
  ])("tells the truth after %s on a page opened before a new address is on the cable", async (button, text, ip) => {
    const lan = usbPortConfig("lan");
    port = createUsbPort({ config: lan, now: () => Date.now() + ahead * 1000 });
    port.rpc("usb_port_set", { config: { ...lan, lan: { ...lan.lan, ip: "192.168.50.1" } } });
    open();
    expect(await screen.findByText("USB port: new LAN settings")).toBeTruthy();
    expect(screen.getByLabelText("Board's address")).toHaveProperty("value", "");
    ahead = 5;
    await waitFor(() => expect(screen.getByLabelText("Board's address")).toHaveProperty("value", "192.168.50.1"));
    await press(button);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(port.stored().lan.ip).toBe(ip);
  });

  it("stores at once what leaves the cable alone, without Keep", async () => {
    const lan = usbPortConfig("lan");
    show({ config: { ...lan, lan: { ...lan.lan, internet: false } } });
    await screen.findByText("192.168.201.1/24");
    expect(screen.getByText("Switched off")).toBeTruthy();
    flip("May reach the home network");
    expect(await screen.findByText("Takes effect at once; the cable stays connected.")).toBeTruthy();
    expect(screen.queryByText(/press Keep/)).toBeNull();
    await press("Apply");
    expect(await screen.findByText("Saved.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
    expect(port.stored().lan.homeNetwork).toBe(false);
    // the same when the answer is lost
    broken = { usb_port_set: "answer" };
    flip("May reach the home network");
    await press("Apply");
    expect(await screen.findByText("Saved.")).toBeTruthy();
    expect(port.stored().lan.homeNetwork).toBe(true);
    // the edit is over: a change made elsewhere shows, and is not taken for one made here
    port.rpc("usb_port_set", { config: { ...port.stored(), hostMaySwitch: false } });
    await waitFor(() => expect(screen.getByRole("switch", { name: "The connected device may switch the role" })).toHaveProperty("checked", false));
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("offers the way to the home network only to a device without a gateway from the board", async () => {
    const way = "Tell it the way to the home network";
    const lan = usbPortConfig("lan");
    show({ config: lan });
    await screen.findByText("192.168.201.1/24");
    expect(screen.queryByRole("switch", { name: way })).toBeNull();
    flip("Internet access");
    expect(screen.getByRole("switch", { name: way })).toHaveProperty("checked", false);
    flip("May reach the home network");
    expect(screen.queryByRole("switch", { name: way })).toBeNull();
    cleanup();
    show({ config: { ...lan, lan: { ...lan.lan, internet: false } } });
    await screen.findByText("192.168.201.1/24");
    flip(way);
    await press("Apply");
    await keep();
    expect(await screen.findByText("The change is kept.")).toBeTruthy();
    expect(port.stored().lan.homeRoute).toBe(true);
  });

  it("waits with Keep until the port is plugged in again", async () => {
    show();
    await choose(LAN);
    await press("Apply");
    await press("Keep");
    await waitFor(() => expect(sent("keep")).toBe(1));
    expect(screen.queryByText("That did not work")).toBeNull();
    expect(await screen.findByText("The change is kept.")).toBeTruthy();
    expect(sent("keep")).toBeGreaterThan(1);
    expect(screen.queryByText("That did not work")).toBeNull();
  });

  it("brings what became of Apply on the screen, in the place of the button", async () => {
    show();
    await choose(LAN);
    await press("Apply");
    const button = await screen.findByRole("button", { name: "Keep" });
    const last = screen.getByRole("switch", { name: "The connected device may switch the role" });
    expect(last.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const shown = vi.mocked(Element.prototype.scrollIntoView).mock.contexts as Element[];
    expect(shown.some((e) => e.contains(button))).toBe(true);
  });

  it("goes to the field that is wrong, and says so at the button", async () => {
    show();
    await choose(LAN);
    type("Board's address", "192.168.50.150");
    await press("Apply");
    expect(await screen.findByText("Check the marked fields.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Board's address"));
    expect(sent("set")).toBe(0);
    type("Board's address", "192.168.50.1");
    expect(screen.queryByText("Check the marked fields.")).toBeNull();
  });

  it("waits for a slow board instead of calling the change lost", async () => {
    show();
    await choose(LAN);
    slow = { usb_port_set: 6000 };
    await press("Apply");
    expect(await screen.findByText("USB port: Off → LAN")).toBeTruthy();
    expect(screen.queryByText(/the board still has the old setting/)).toBeNull();
    expect(sent("set")).toBe(1);
  });

  it("drops the result of an earlier change when a new one shows up", async () => {
    show();
    await choose(LAN);
    broken = { usb_port_set: "request" };
    await press("Apply");
    expect(await screen.findByText(/the board still has the old setting/)).toBeTruthy();
    port.rpc("usb_port_set", { config: usbPortConfig("wan") });
    expect(await screen.findByText("USB port: Off → WAN")).toBeTruthy();
    expect(screen.queryByText(/the board still has the old setting/)).toBeNull();
  });

  it("shows soon that the port runs again after going back", async () => {
    show();
    await choose(LAN);
    await press("Apply");
    await screen.findByRole("button", { name: "Keep" });
    ahead = 5;
    await press("Go back");
    await screen.findByText("The board went back to the old setting.");
    ahead += 1; // the next look, 2 seconds later, is in the middle of the re-plug
    expect(await screen.findByText("The USB port is not running.")).toBeTruthy();
    expect(await screen.findByText("10.55.0.1/28", {}, { timeout: 6000 })).toBeTruthy();
  });

  it("says when the board no longer lets this page ask", async () => {
    show();
    await choose(LAN);
    await press("Apply");
    await screen.findByRole("button", { name: "Keep" });
    loggedOut = true;
    expect(await screen.findByText("Log in again.")).toBeTruthy();
    expect(screen.getByText(/can't be asked how the change stands/)).toBeTruthy();
    // Keep is not tried again and again then
    await press("Keep");
    expect(await screen.findByText("That did not work")).toBeTruthy();
    expect(sent("keep")).toBe(1);
  });

  it("keeps the time left out of what a screen reader announces", async () => {
    show();
    await choose(LAN);
    await press("Apply");
    const left = await screen.findByRole("timer");
    expect(left.getAttribute("aria-live")).toBe("off");
    expect(left.closest("[role=alert], [role=status]")).toBeNull();
    expect(screen.getByRole("group", { name: "Change of the USB port" }).contains(left)).toBe(true);
    expect(screen.getByText("USB port: Off → LAN").closest("[role=status]")).toBeTruthy();
  });

  it("warns when the board gives up the internet it gets over the cable", async () => {
    show({ config: usbPortConfig("wan"), host: "100.64.0.9" });
    await screen.findByText("From the connected device");
    await choose(OFF);
    expect(screen.getByText(/stops working when opened through Tailscale. Open it another way first/)).toBeTruthy();
    await choose(WAN);
    fireEvent.click(screen.getByRole("radio", { name: "Use USB first" }));
    expect(screen.queryByText(/through Tailscale/)).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Fixed address" }));
    expect(screen.getByText(/If the new address does not work/)).toBeTruthy();
  });

  it("says that only the console is left without management over USB", async () => {
    show({ config: usbPortConfig("lan") });
    await screen.findByText("192.168.201.1/24");
    flip("Allow management over USB");
    expect(screen.getByText(/only the console on the cable can manage the board/)).toBeTruthy();
    cleanup();
    show({ config: { ...usbPortConfig("lan"), manage: false } });
    expect(await screen.findByText("Only the console on the cable")).toBeTruthy();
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
    expect(await screen.findByText("No internet over USB while SegAP is stopped.")).toBeTruthy();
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
